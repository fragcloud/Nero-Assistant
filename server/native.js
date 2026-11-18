'use strict';

/**
 * Native Python Process Supervisor & `/internal` Bridge (`server/native.js` — Session 2b §2, §3).
 *
 * Supervises `native/main.py` (hotkeys, foreground window sentinel, 5 FPS screen capture,
 * and Hold-to-Paste dictation helper) over the token-authenticated `/internal` WebSocket.
 *
 * Invariants:
 * - Node keeps ZERO frame history; `getFullFrame()` is an async request with a 3s timeout.
 * - Crash recovery uses exponential backoff (`1s -> 2s -> 4s -> 8s -> 15s`).
 * - Server exit and Emergency Stop tree-kill the child process and purge any frame state.
 */

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocket } = require('ws');

const paths = require('./paths');
const knowledge = require('./knowledge');
const { decodeBinaryFrame } = require('./events');
const { killProcessTree } = require('./gate');
const { getLogger } = require('./logger');

const VALID_HOTKEYS = new Set(['ptt_down', 'ptt_up', 'dictate_down', 'dictate_up', 'interrupt', 'emergency']);
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 15_000;

function nativeRestartDelayMs(attemptIndex) {
  const exp = Math.max(0, Number(attemptIndex) || 0);
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** exp);
}

function createNativeBridge({
  getConfig = () => knowledge.getConfigStore().getConfig(),
  emit = () => {},
  log = null,
  logger = null,
  pythonBin = undefined,
  mainScriptPath = path.join(paths.ROOT, 'native', 'main.py'),
  autoSpawn = false,
  spawnFn = spawn,
  killTreeFn = killProcessTree,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
  now = () => Date.now(),
} = {}) {
  const logInstance = logger || log || getLogger().child('native');
  const emitter = new EventEmitter();

  let activeSocket = null;
  let childProc = null;
  let supervisorRunning = false;
  let closing = false;
  let serverPort = null;
  let serverInternalToken = null;
  let restartAttempts = 0;
  let restartTimer = null;
  let childStartedAt = 0;

  let activeWindow = null;
  let screenShareEnabled = false;
  let screenStreaming = false;
  let screenPaused = null;

  /** reqId -> { timer, resolve } */
  const pendingFrames = new Map();
  /** reqId -> { timer, resolve } */
  const pendingPastes = new Map();
  const pasteCalls = [];

  function emitScreenShareEvent() {
    const payload = {
      enabled: Boolean(screenShareEnabled),
      streaming: Boolean(screenShareEnabled && screenStreaming && !screenPaused),
    };
    if (screenPaused) payload.paused = screenPaused;
    if (activeWindow && activeWindow.app) payload.activeApp = String(activeWindow.app);
    emit('screen_share', payload);
  }

  function sendToPython(payload) {
    if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) return false;
    try {
      activeSocket.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      logInstance.warn(`failed sending ${payload?.type} to native helper: ${err.message}`);
      return false;
    }
  }

  function clearPendingRequests(code = 'native_disconnected') {
    for (const [id, entry] of pendingFrames) {
      clearTimer(entry.timer);
      entry.resolve({ ok: false, code });
      pendingFrames.delete(id);
    }
    for (const [id, entry] of pendingPastes) {
      clearTimer(entry.timer);
      entry.resolve({ ok: false, error: code });
      pendingPastes.delete(id);
    }
  }

  function syncConfig(cfgOverride = null) {
    const cfg = cfgOverride || getConfig() || knowledge.DEFAULT_CONFIG;
    screenShareEnabled = Boolean(cfg.screen_share?.enabled);
    sendToPython({
      type: 'config',
      screen_share: cfg.screen_share,
      hotkeys: cfg.hotkeys,
      privacy: cfg.privacy,
    });
  }

  function handleJsonMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'hello': {
        if (msg.role === 'native') {
          logInstance.info(`native helper connected (v${msg.version || 'unknown'})`);
          const cfg = getConfig() || knowledge.DEFAULT_CONFIG;
          screenShareEnabled = Boolean(cfg.screen_share?.enabled);
          syncConfig(cfg);
          sendToPython({ type: 'set_enabled', value: screenShareEnabled });
          emitter.emit('connected', { version: msg.version || 'unknown' });
        }
        break;
      }

      case 'hotkey': {
        const name = String(msg.name || '');
        if (VALID_HOTKEYS.has(name)) {
          emitter.emit('hotkey', { name });
        }
        break;
      }

      case 'window': {
        activeWindow = {
          app: String(msg.app || 'unknown'),
          process: String(msg.process || ''),
          title: String(msg.title || ''),
          category_hint: String(msg.category_hint || 'other'),
          idle_sec: Number(msg.idle_sec) || 0,
          at: now(),
        };
        emitter.emit('window', { ...activeWindow });
        break;
      }

      case 'screen_status': {
        screenShareEnabled = Boolean(msg.enabled);
        const paused = ['privacy', 'idle', 'error'].includes(msg.paused) ? msg.paused : null;
        screenPaused = paused;
        if (!screenShareEnabled || paused) {
          screenStreaming = false;
        }
        emitScreenShareEvent();
        emitter.emit('screen_status', {
          enabled: screenShareEnabled,
          paused,
          reason: msg.reason || null,
        });
        break;
      }

      case 'full_frame_error': {
        const req = pendingFrames.get(String(msg.id || ''));
        if (req) {
          pendingFrames.delete(String(msg.id || ''));
          clearTimer(req.timer);
          req.resolve({ ok: false, code: String(msg.code || 'no_frame') });
        }
        break;
      }

      case 'paste_ack': {
        const req = pendingPastes.get(String(msg.id || ''));
        if (req) {
          pendingPastes.delete(String(msg.id || ''));
          clearTimer(req.timer);
          req.resolve({
            ok: Boolean(msg.ok),
            ...(msg.clipboard_only ? { clipboard_only: true } : {}),
            ...(msg.error ? { error: String(msg.error) } : {}),
          });
        }
        break;
      }

      default:
        break;
    }
  }

  function handleBinaryMessage(raw) {
    const decoded = decodeBinaryFrame(raw);
    if (!decoded.ok) {
      logInstance.warn(`malformed binary frame from native helper: ${decoded.reason}`);
      return;
    }
    const { header, payload } = decoded;

    if (header.kind === 'frame_live') {
      if (!screenShareEnabled || screenPaused) return;
      if (!screenStreaming) {
        screenStreaming = true;
        emitScreenShareEvent();
      }
      // Forward immediately without storing any frame history in Node.
      emitter.emit('frame_live', payload, header);
      return;
    }

    if (header.kind === 'full_frame') {
      const id = String(header.id || '');
      const req = pendingFrames.get(id);
      if (req) {
        pendingFrames.delete(id);
        clearTimer(req.timer);
        req.resolve({
          ok: true,
          data: Buffer.from(payload),
          mimeType: 'image/jpeg',
          width: Number(header.w) || 0,
          height: Number(header.h) || 0,
          ts: Number(header.ts) || now(),
        });
      }
    }
  }

  /**
   * Bind an authenticated `/internal` WebSocket connection from `native/main.py`.
   *
   * `options.handshake` replays the `hello { role: "native" }` frame that the
   * `/internal` router consumed while deciding whether the client was the
   * Python helper or the Tauri tray.
   */
  function attachSocket(ws, { handshake = null } = {}) {
    if (activeSocket && activeSocket !== ws) {
      try {
        activeSocket.close(1000, 'replaced');
      } catch {
        /* ignore */
      }
    }
    activeSocket = ws;

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        handleBinaryMessage(data);
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        logInstance.warn('ignored non-JSON text frame on /internal');
        return;
      }
      handleJsonMessage(parsed);
    });

    ws.on('close', () => {
      if (activeSocket === ws) {
        activeSocket = null;
        screenStreaming = false;
        clearPendingRequests('native_disconnected');
        if (screenShareEnabled) {
          emitScreenShareEvent();
        }
        emitter.emit('disconnected');
      }
    });

    if (handshake) handleJsonMessage(handshake);
  }

  // ---- Child Process Supervisor ----

  function clearRestartTimer() {
    if (restartTimer !== null) {
      clearTimer(restartTimer);
      restartTimer = null;
    }
  }

  function resolveExe() {
    if (pythonBin !== undefined) return pythonBin;
    return paths.resolvePythonBin();
  }

  function scheduleRestart(reason = 'exited') {
    if (!supervisorRunning || closing || restartTimer !== null) return;
    const delay = nativeRestartDelayMs(restartAttempts);
    restartAttempts += 1;
    logInstance.warn(`native helper ${reason}; restarting in ${delay}ms (attempt ${restartAttempts})`);
    restartTimer = setTimer(() => {
      restartTimer = null;
      if (!supervisorRunning || closing) return;
      spawnHelperProcess();
    }, delay);
    restartTimer?.unref?.();
  }

  function spawnHelperProcess() {
    if (!supervisorRunning || closing || childProc) return false;
    const py = resolveExe();
    if (!py || !mainScriptPath || !fs.existsSync(mainScriptPath)) {
      logInstance.warn('native Python binary or native/main.py missing; running without OS helper');
      return false;
    }

    childStartedAt = now();
    const env = {
      ...process.env,
      NERO_PORT: String(serverPort),
      NERO_INTERNAL_TOKEN: String(serverInternalToken),
      PYTHONUNBUFFERED: '1',
    };

    const proc = spawnFn(py, ['-u', mainScriptPath], {
      cwd: path.dirname(mainScriptPath),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    childProc = proc;

    proc.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) logInstance.debug(`[py] ${text}`);
    });
    proc.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) logInstance.warn(`[py] ${text}`);
    });

    proc.once('error', (err) => {
      if (childProc === proc) childProc = null;
      scheduleRestart(`spawn_error:${err.message}`);
    });

    proc.once('exit', (code, signal) => {
      if (childProc === proc) childProc = null;
      if (now() - childStartedAt >= 5_000) {
        restartAttempts = 0;
      }
      if (!closing && supervisorRunning) {
        scheduleRestart(`code_${code ?? signal ?? 'unknown'}`);
      }
    });

    return true;
  }

  async function killChildProcess() {
    const proc = childProc;
    childProc = null;
    if (!proc) return;
    if (proc.pid) {
      await killTreeFn(proc.pid, 'SIGKILL');
    }
    try {
      proc.kill?.('SIGKILL');
    } catch {
      /* ignore */
    }
  }

  function start({ port, internalToken } = {}) {
    serverPort = port;
    serverInternalToken = internalToken;
    closing = false;
    if (!autoSpawn) return false;
    supervisorRunning = true;
    restartAttempts = 0;
    return spawnHelperProcess();
  }

  // ---- Public RPCs ----

  async function getFullFrame({ timeoutMs = 3_000 } = {}) {
    if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
      return { ok: false, code: 'screen_unavailable' };
    }
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        pendingFrames.delete(id);
        resolve({ ok: false, code: 'timeout' });
      }, timeoutMs);
      timer?.unref?.();
      pendingFrames.set(id, { timer, resolve });
      if (!sendToPython({ type: 'get_full_frame', id })) {
        pendingFrames.delete(id);
        clearTimer(timer);
        resolve({ ok: false, code: 'screen_unavailable' });
      }
    });
  }

  async function pasteText(text, { timeoutMs = 5_000 } = {}) {
    const clean = String(text ?? '');
    pasteCalls.push({ at: new Date(now()).toISOString(), length: clean.length, text: clean });
    if (!clean) return { ok: false, skipped: true };

    if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
      return { ok: false, error: 'native_not_connected' };
    }

    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        pendingPastes.delete(id);
        resolve({ ok: false, error: 'timeout' });
      }, timeoutMs);
      timer?.unref?.();
      pendingPastes.set(id, { timer, resolve });
      if (!sendToPython({ type: 'paste_text', id, text: clean })) {
        pendingPastes.delete(id);
        clearTimer(timer);
        resolve({ ok: false, error: 'native_not_connected' });
      }
    });
  }

  async function setScreenShare(enabled) {
    const next = Boolean(enabled);
    screenShareEnabled = next;
    if (!next) {
      screenStreaming = false;
      screenPaused = null;
    }
    const sent = sendToPython({ type: 'set_enabled', value: next });
    if (!next) {
      sendToPython({ type: 'purge' });
    }
    emitScreenShareEvent();
    return { ok: true, enabled: next, nativeConnected: sent };
  }

  function purge() {
    screenStreaming = false;
    sendToPython({ type: 'purge' });
  }

  async function emergencyReset() {
    screenShareEnabled = false;
    screenStreaming = false;
    screenPaused = null;
    sendToPython({ type: 'set_enabled', value: false });
    sendToPython({ type: 'purge' });
    clearPendingRequests('emergency_stop');
    emitScreenShareEvent();
    if (childProc) {
      clearRestartTimer();
      await killChildProcess();
      if (supervisorRunning && !closing) {
        restartAttempts = 0;
        scheduleRestart('emergency_stop');
      }
    }
  }

  async function close() {
    closing = true;
    supervisorRunning = false;
    clearRestartTimer();
    clearPendingRequests('shutdown');
    sendToPython({ type: 'shutdown' });
    if (activeSocket) {
      try {
        activeSocket.close(1000, 'shutdown');
      } catch {
        /* ignore */
      }
      activeSocket = null;
    }
    await killChildProcess();
  }

  return {
    isStub: false,
    pasteCalls,
    start,
    attachSocket,
    syncConfig,
    getFullFrame,
    pasteText,
    setScreenShare,
    getActiveWindow: () => (activeWindow ? { ...activeWindow } : null),
    isScreenShareEnabled: () => Boolean(screenShareEnabled),
    getScreenShareState: () => ({
      enabled: Boolean(screenShareEnabled),
      streaming: Boolean(screenShareEnabled && screenStreaming && !screenPaused),
      paused: screenPaused,
    }),
    purge,
    emergencyReset,
    close,
    isConnected: () => Boolean(activeSocket && activeSocket.readyState === WebSocket.OPEN),
    on: (event, fn) => {
      emitter.on(event, fn);
      return () => emitter.off(event, fn);
    },
    off: (event, fn) => emitter.off(event, fn),
  };
}

let defaultBridge = null;
function getNativeBridge() {
  if (!defaultBridge) defaultBridge = createNativeBridge();
  return defaultBridge;
}

module.exports = {
  VALID_HOTKEYS,
  nativeRestartDelayMs,
  createNativeBridge,
  getNativeBridge,
};
