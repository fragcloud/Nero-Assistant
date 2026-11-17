'use strict';

/**
 * NERO server (Session 1 skeleton): Express + ws bound to 127.0.0.1 only.
 *
 * Implements the S1 surface from INTERFACES.md §1: settings, key validation,
 * memories CRUD, telemetry summary, data wipe/export, health, UI WS (`/ws`) and
 * an authenticated, event-only `/internal` stub for the Python process (S2b).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const dotenv = require('dotenv');
const { WebSocketServer, WebSocket } = require('ws');

const paths = require('./paths');
const knowledge = require('./knowledge');
const { createLogger } = require('./logger');
const { createEventBus, validateEvent, decodeBinaryFrame, validateAudioInFrame } = require('./events');
const { createTelemetryStore } = require('./telemetry');
const security = require('./security');
const { createMemoryEngine } = require('./memory');
const { createKeyPool } = require('./keys');
const { getDb, closeDb } = require('./db');
const { createNativeBridge } = require('./native');
const { createPersona } = require('./persona');
const { createToolRegistry, registerCoreTools } = require('./tools');
const { createBrain } = require('./ai');
const { createLiveGateway } = require('./live');

const VERSION = require('../package.json').version;
const PUBLIC_DIR = path.join(paths.ROOT, 'public');
const HOST = '127.0.0.1';

function readEnvFile(file = paths.ENV_PATH) {
  try {
    return dotenv.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function toInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Build (but do not start) the server. Tests pass `port: 0`.
 */
function createNeroServer({
  port: portOverride = null,
  echoLogs = process.env.NERO_ECHO_LOGS !== '0',
  logger = null,
  db = null,
  configStore = null,
  envPath = paths.ENV_PATH,
  nativeBridge = null,
  brainOptions = {},
  liveOptions = {},
  listModelsFn = null,
} = {}) {
  paths.ensureHome();
  paths.ensureDir(paths.LOGS_DIR);

  const log = logger || createLogger({ echo: echoLogs });
  const ownDb = !db;
  const database = db || getDb();
  const store = configStore || knowledge.getConfigStore();
  const config = store.loadConfig();

  const bus = createEventBus({ log: (level, msg) => (log[level] || log.info)(msg) });
  const telemetry = createTelemetryStore({ db: database, emit: bus.emit });
  const memory = createMemoryEngine({ db: database, getConfig: () => store.loadConfig() });

  const sessionToken = crypto.randomBytes(32).toString('hex');
  const internalToken = crypto.randomBytes(32).toString('hex');

  dotenv.config({ path: envPath, quiet: true });
  const keyPool = createKeyPool({
    envPath,
    telemetry,
    emit: bus.emit,
    log: (level, msg) => (log[level] || log.info)(msg),
  });

  const native = nativeBridge || createNativeBridge({ log: log.child('native') });
  const persona = createPersona({ getConfig: () => store.loadConfig() });
  const brain = createBrain({
    getConfig: () => store.loadConfig(),
    keyPool,
    memory,
    telemetry,
    native,
    db: database,
    emit: bus.emit,
    logger: log.child('brain'),
    envPath,
    ...brainOptions,
  });
  const tools = createToolRegistry({
    emit: bus.emit,
    logger: log.child('tools'),
  });
  registerCoreTools({
    registry: tools,
    memory,
    brain,
    getConfig: () => store.loadConfig(),
  });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(express.json({ limit: '64kb' }));

  const uiClients = new Set();
  /** @type {Set<import('ws').WebSocket>} */
  const internalClients = new Set();

  function broadcastBinary(frame) {
    for (const client of uiClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(frame, { binary: true });
      }
    }
  }

  const live = createLiveGateway({
    getConfig: () => store.loadConfig(),
    keyPool,
    memory,
    telemetry,
    tools,
    persona,
    native,
    emit: bus.emit,
    sendBinary: broadcastBinary,
    logger: log.child('live'),
    ...liveOptions,
  });

  const requestedPort = portOverride === null || portOverride === undefined ? null : Number(portOverride);
  let boundPort = requestedPort === null ? config.server.port : requestedPort;
  const currentPort = () => {
    const addr = server.address();
    return addr && typeof addr === 'object' ? addr.port : boundPort;
  };

  // ---- Security: Host/Origin on every request (DNS rebinding / CSWSH) ----
  app.use(security.hostOriginGuard(() => currentPort()));

  // ---- Unauthenticated routes ----
  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      version: VERSION,
      mode: keyPool.hasKeys() ? 'ready' : 'onboarding',
      port: currentPort(),
      uptimeMs: Math.round(process.uptime() * 1000),
    });
  });

  // Webhook stub: token is validated here, payload handling lands in S2b.
  const webhookLimiter = security.createRateLimiter({ windowMs: 60_000, max: 30 });
  app.post('/api/agent-webhook', webhookLimiter, (req, res) => {
    const expected = readEnvFile(envPath).NERO_WEBHOOK_TOKEN || '';
    const provided = req.get('x-nero-token') || '';
    if (!expected || !security.safeEqual(provided, expected)) {
      res.status(401).json({ error: 'invalid_webhook_token' });
      return;
    }
    // TODO(session-2b): queue the webhook payload as an untrusted event.
    res.status(501).json({ error: 'not_implemented', todo: 'session-2b' });
  });

  // ---- Session-token protected API ----
  const apiLimiter = security.createRateLimiter({ windowMs: 60_000, max: 240 });
  const api = express.Router();
  api.use(apiLimiter);
  api.use(
    security.requireSession(() => sessionToken, {
      exempt: ['/health', '/agent-webhook'],
    }),
  );

  function maskedSettings() {
    const env = readEnvFile(envPath);
    const cfg = store.loadConfig();
    return {
      config_version: cfg.config_version,
      config: cfg,
      api_keys: keyPool.getKeyStatusSummary(),
      secrets: {
        CUSTOM_LLM_API_KEY: security.maskSecret(env.CUSTOM_LLM_API_KEY || ''),
        NERO_WEBHOOK_TOKEN: security.maskSecret(env.NERO_WEBHOOK_TOKEN || ''),
      },
      mode: keyPool.hasKeys() ? 'ready' : 'onboarding',
    };
  }

  api.get('/settings', (req, res) => {
    res.json(maskedSettings());
  });

  api.put('/settings', (req, res) => {
    const body = req.body || {};
    const changed = [];
    try {
      if (body.config && typeof body.config === 'object') {
        const before = store.loadConfig();
        store.saveConfig(body.config);
        const after = store.loadConfig();
        changed.push(...Object.keys(body.config));
        if (before.live.silent_mode !== after.live.silent_mode) live.setSilentMode(after.live.silent_mode);
        if (before.autonomy.mode !== after.autonomy.mode) bus.emit('autonomy', { mode: after.autonomy.mode });
      }
      if (body.env && typeof body.env === 'object') {
        const result = keyPool.saveEnvKeys(body.env);
        changed.push(...result.updated);
      }
    } catch (err) {
      const status = err.code === 'INVALID_CONFIG' ? 400 : 500;
      res.status(status).json({ error: err.message, details: err.errors || null });
      return;
    }
    res.json({ ok: true, changed: [...new Set(changed)], ...maskedSettings() });
  });

  const keyValidationLimiter = security.createRateLimiter({ windowMs: 60_000, max: 10 });
  api.post('/keys/validate', keyValidationLimiter, async (req, res) => {
    const key = req.body && req.body.key;
    const result = await keyPool.validateKey(key);
    res.json(result);
  });

  api.get('/memories', (req, res) => {
    const { query, category, status, pinned } = req.query;
    const memories = memory.listMemories({
      query,
      category: category || undefined,
      status: status || 'active',
      pinned: pinned === undefined ? undefined : pinned === 'true',
      limit: toInt(req.query.limit, 50),
      offset: toInt(req.query.offset, 0),
    });
    res.json({ memories, count: memories.length });
  });

  api.post('/memories', (req, res) => {
    const { fact, category, tags, source, pinned, confidence } = req.body || {};
    const result = memory.remember({ fact, category, tags, source, pinned, confidence });
    res.status(201).json(result);
  });

  api.patch('/memories/:id', (req, res) => {
    try {
      const updated = memory.updateMemory(toInt(req.params.id, -1), req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      res.json({ memory: updated });
    } catch (err) {
      const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'DUPLICATE' ? 409 : 400;
      res.status(status).json({ error: err.message });
    }
  });

  api.delete('/memories/:id', (req, res) => {
    const removed = memory.forget(toInt(req.params.id, -1));
    if (!removed) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ ok: true });
  });

  api.get('/telemetry', (req, res) => {
    const days = Math.min(90, Math.max(1, toInt(req.query.days, 7)));
    res.json({ summary: telemetry.getSummary({ days }), keys: keyPool.getKeyStatusSummary() });
  });

  api.post('/data/wipe', (req, res) => {
    const scope = (req.body && req.body.scope) || 'memories';
    if (scope === 'memories') {
      res.json({ ok: true, scope, deleted: memory.wipeMemories() });
      return;
    }
    // TODO(session-3): implement "activity" and "all" (activity_log + timeline).
    res.status(501).json({ error: 'not_implemented', scope, todo: 'session-3' });
  });

  api.get('/data/export', (req, res) => {
    res.setHeader('Content-Disposition', 'attachment; filename="nero-backup.json"');
    res.json(memory.exportBackupJson());
  });

  app.use('/api', api);

  // ---- Static UI with the session token injected on same-origin responses ----
  app.get(['/', '/index.html'], (req, res) => {
    const file = path.join(PUBLIC_DIR, 'index.html');
    if (!fs.existsSync(file)) {
      res.status(503).send('public/index.html missing');
      return;
    }
    const html = fs.readFileSync(file, 'utf8').replaceAll('__NERO_SESSION__', sessionToken);
    res.type('html').send(html);
  });
  app.use(express.static(PUBLIC_DIR, { index: false }));

  app.use((req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status && err.status >= 400 ? err.status : 500;
    log.error(`request failed: ${err.message}`);
    res.status(status).json({ error: status === 500 ? 'internal_error' : err.message });
  });

  // ---- WebSocket endpoints ----
  const server = http.createServer(app);
  const uiWss = new WebSocketServer({ noServer: true });
  const internalWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const verdict = security.checkRequestOrigin(req.headers, currentPort());
    if (!verdict.ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let pathname = '';
    try {
      pathname = new URL(req.url, `http://${HOST}`).pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname === '/ws') {
      uiWss.handleUpgrade(req, socket, head, (ws) => uiWss.emit('connection', ws, req));
    } else if (pathname === '/internal') {
      internalWss.handleUpgrade(req, socket, head, (ws) => internalWss.emit('connection', ws, req));
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });

  function send(ws, type, payload) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const verdict = validateEvent(type, payload, 'out');
    if (!verdict.ok) {
      log.warn(`refused to send invalid ${type}: ${verdict.reason}`);
      return;
    }
    ws.send(JSON.stringify({ type, ...payload }));
  }

  bus.on('*', (payload, type) => {
    const frame = JSON.stringify({ type, ...payload });
    for (const client of uiClients) {
      if (client.readyState === WebSocket.OPEN) client.send(frame);
    }
  });

  uiWss.on('connection', (ws) => {
    let authed = false;
    const authTimer = setTimeout(() => {
      if (!authed) ws.close(4401, 'hello_required');
    }, 5000);
    authTimer.unref?.();

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (!authed) {
          ws.close(4401, 'unauthorized');
          return;
        }
        const decoded = decodeBinaryFrame(data);
        if (!decoded.ok) {
          send(ws, 'error', { code: 'bad_binary_frame', message: decoded.reason });
          return;
        }
        const check = validateAudioInFrame(decoded.header, decoded.payload);
        if (!check.ok) {
          send(ws, 'error', { code: 'bad_binary_frame', message: check.reason });
          return;
        }
        live.handleAudioIn(decoded.payload, decoded.header);
        return;
      }
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        send(ws, 'error', { code: 'bad_json', message: 'frame is not valid JSON' });
        return;
      }
      if (!authed) {
        if (message.type === 'hello' && security.safeEqual(String(message.session || ''), sessionToken)) {
          authed = true;
          clearTimeout(authTimer);
          uiClients.add(ws);
          send(ws, 'state', { state: live.getState() });
          return;
        }
        send(ws, 'error', { code: 'unauthorized', message: 'hello with a valid session token is required' });
        ws.close(4401, 'unauthorized');
        return;
      }
      if (message.type === 'hello') return;
      const result = bus.receive(message);
      if (!result.ok) send(ws, 'error', { code: 'invalid_event', message: result.reason });
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      uiClients.delete(ws);
    });
  });

  internalWss.on('connection', (ws, req) => {
    let token = '';
    try {
      token = new URL(req.url, `http://${HOST}`).searchParams.get('token') || '';
    } catch {
      token = '';
    }
    token = token || req.headers['x-nero-internal-token'] || '';
    if (!security.safeEqual(String(token), internalToken)) {
      ws.close(4401, 'unauthorized');
      return;
    }
    internalClients.add(ws);
    log.info('native/internal client connected (stub: event ingestion lands in S2b)');
    ws.on('message', () => {
      // TODO(session-2b): hotkeys, window heartbeat, screen frames, paste_ack.
    });
    ws.on('close', () => internalClients.delete(ws));
  });

  // ---- UI -> server handlers ----
  bus.onClient('text', ({ text }) => {
    void live.sendText(text, { origin: 'user' });
  });

  bus.onClient('set_silent_mode', ({ value }) => {
    store.saveConfig({ live: { silent_mode: value } });
    live.setSilentMode(value);
  });

  bus.onClient('set_mute', ({ value }) => {
    live.setMute(value);
  });

  bus.onClient('set_autonomy', ({ value }) => {
    store.saveConfig({ autonomy: { mode: value } });
    bus.emit('autonomy', { mode: value });
  });

  bus.onClient('set_listen_mode', ({ value }) => {
    const previous = store.loadConfig().live.listen_mode;
    store.saveConfig({ live: { listen_mode: value } });
    if (value === 'dictate') {
      live.startDictation();
    } else if (previous === 'dictate') {
      void live.finishDictation('listen_mode_changed');
    }
  });

  bus.onClient('interrupt', () => {
    live.interrupt('ws_interrupt');
  });

  bus.onClient('rewind_timeline', async ({ fromId }) => {
    const id = toInt(fromId, NaN);
    if (!Number.isFinite(id)) return;
    memory.rewindTimeline(id);
  });

  bus.onClient('toggle_screen_share', ({ value }) => {
    if (value) {
      // TODO(session-2b): enable capture through native/screen_cap.py.
      bus.emit('error', { code: 'not_implemented', message: 'Screen share lands in session 2b.' });
      return;
    }
    store.saveConfig({ screen_share: { enabled: false } });
    bus.emit('screen_share', { enabled: false, streaming: false });
  });

  function emergencyStop(reason = 'manual') {
    // (1) Abort Live generation + flush audio, (7) mute mic.
    live.abortAll('emergency_stop');
    // TODO(session-2b): (2) tree-kill children, (3) reject pending confirms, (4) pause triggers (S3), (6) purge frame.
    log.warn(`emergency stop (${reason})`);
    store.saveConfig({ autonomy: { mode: 'passive' } });
    bus.emit('autonomy', { mode: 'passive' });
    bus.emit('state', { state: 'idle', reason: 'emergency_stop' });
    log.appendAction({
      tool: 'emergency_stop',
      origin: 'user',
      tier: 3,
      decision: 'auto',
      status: 'ok',
      argsSummary: reason,
    });
  }

  bus.onClient('emergency_stop', () => emergencyStop('ws'));

  function pruneNow() {
    const cfg = store.loadConfig();
    const timeline = memory.pruneTimeline(cfg.privacy.timeline_retention_days);
    const calls = telemetry.pruneTelemetry(cfg.privacy.telemetry_retention_days);
    if (timeline || calls) log.info(`retention prune: ${timeline} timeline, ${calls} telemetry rows`);
  }

  let pruneTimer = null;
  let modelCheckPromise = null;

  async function start() {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(requestedPort === null ? config.server.port : requestedPort, HOST);
    });

    boundPort = server.address().port;
    paths.writeRuntime({ port: boundPort, internalToken, sessionToken });
    try {
      const loaded = dotenv.config({ path: envPath, quiet: true });
      if (loaded.parsed) keyPool.reloadKeys();
    } catch {
      /* keys already loaded from process env */
    }
    pruneNow();
    pruneTimer = setInterval(pruneNow, 24 * 60 * 60 * 1000);
    pruneTimer.unref?.();

    if (keyPool.hasKeys()) {
      modelCheckPromise = brain.checkConfiguredModels(listModelsFn ? { listModelsFn } : {});
      if (listModelsFn) await modelCheckPromise;
      else modelCheckPromise.catch(() => {});
    }

    log.info(`NERO listening on http://${HOST}:${boundPort} (${keyPool.hasKeys() ? 'ready' : 'onboarding mode, 0 keys'})`);
    return { port: boundPort, url: `http://${HOST}:${boundPort}` };
  }

  async function close() {
    if (pruneTimer) clearInterval(pruneTimer);
    await live.close();
    await native.close();
    for (const ws of [...uiClients, ...internalClients]) {
      try {
        ws.close(1001, 'server_shutdown');
      } catch {
        /* ignore */
      }
    }
    uiClients.clear();
    internalClients.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    if (ownDb) closeDb();
  }

  return {
    app,
    server,
    bus,
    config,
    configStore: store,
    keyPool,
    memory,
    telemetry,
    persona,
    tools,
    brain,
    live,
    native,
    logger: log,
    sessionToken,
    internalToken,
    emergencyStop,
    start,
    close,
    get modelCheckPromise() {
      return modelCheckPromise;
    },
    get port() {
      return boundPort;
    },
  };
}

async function main() {
  const nero = createNeroServer();
  const { url } = await nero.start();
  const shutdown = async (signal) => {
    nero.logger.info(`shutting down (${signal})`);
    try {
      await nero.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  nero.logger.info(`UI available at ${url}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`fatal: ${err.stack || err.message}`);
    process.exit(1);
  });
}

module.exports = { createNeroServer, main };