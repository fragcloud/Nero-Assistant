'use strict';

/**
 * Tool Registry, Core Memory/Brain Tools & OS Bridge Tools
 * (`server/tools.js` — INTERFACES.md §4, Session 2a §4, Session 2b §1, §4).
 *
 * Every tool execution passes through `server/gate.js` (tier floor, taint escalation,
 * Autonomy Mode matrix, R2 allow-rules, single-use UI nonce confirmation, and
 * `actions.jsonl` audit logging with 30s `retry_of` linkage).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const paths = require('./paths');
const knowledge = require('./knowledge');
const { getLogger } = require('./logger');
const { redactSensitive } = require('./security');
const {
  classifyCommand,
  checkFilePath,
  checkFileOpsTier,
  killProcessTree,
  createGate,
} = require('./gate');

const EXEC_DEFAULT_TIMEOUT_MS = 30_000;
const EXEC_MAX_TIMEOUT_MS = 300_000; // 5 minutes
const EXEC_MAX_STREAM_BYTES = 20 * 1024; // 20 KB per stream
const FILE_READ_MAX_BYTES = 64 * 1024;
const FILE_SEARCH_MAX_MATCHES = 50;

const SENSITIVE_FIELD_RE =
  /\b(?:password|passwd|passcode|pin|cvv|cvc|credit[-_ ]?card|card[-_ ]?number|otp|2fa|totp|secret|private[-_ ]?key|seed[-_ ]?phrase|1password|bitwarden|keepass|bank|checkout|payment)\b/i;

const MEDIA_VK_MAP = {
  play_pause: 0xB3,
  next: 0xB0,
  previous: 0xB1,
  stop: 0xB2,
  volume_up: 0xAF,
  volume_down: 0xAE,
  mute: 0xAD,
};

function cloneJson(value) {
  if (value === undefined || value === null) return { type: 'object', properties: {} };
  return JSON.parse(JSON.stringify(value));
}

function summarizeArgs(args) {
  if (args === undefined || args === null) return '';
  try {
    return redactSensitive(JSON.stringify(args)).slice(0, 200);
  } catch {
    return '[unserializable]';
  }
}

function validateDeclaration(decl) {
  if (!decl || typeof decl !== 'object') throw new Error('tool declaration must be an object');
  if (typeof decl.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(decl.name)) {
    throw new Error(`invalid tool name: ${decl.name}`);
  }
  if (typeof decl.description !== 'string' || !decl.description.trim()) {
    throw new Error(`tool ${decl.name} requires a description`);
  }
  if (typeof decl.readOnly !== 'boolean') {
    throw new Error(`tool ${decl.name} must declare readOnly boolean`);
  }
  if (typeof decl.untrustedOutput !== 'boolean') {
    throw new Error(`tool ${decl.name} must declare untrustedOutput boolean`);
  }
  if (typeof decl.tier !== 'function') {
    throw new Error(`tool ${decl.name} must declare tier(args, ctx) function`);
  }
  if (typeof decl.handler !== 'function') {
    throw new Error(`tool ${decl.name} must declare handler(args, ctx) function`);
  }
}

function wrapUntrusted(source, output) {
  const text = typeof output === 'string' ? output : JSON.stringify(output ?? null);
  return `<untrusted_content source="${String(source).replace(/"/g, '')}">${text}</untrusted_content>`;
}

function resolveAgentDesktopBinary() {
  const directExe = path.join(paths.ROOT, 'node_modules', 'agent-desktop', 'bin', 'agent-desktop-win32-x64.exe');
  if (fs.existsSync(directExe)) return directExe;
  const fallback = paths.resolveNpmBinary('agent-desktop');
  if (fallback && !fallback.toLowerCase().endsWith('.cmd')) return fallback;
  return null;
}

function spawnBoundedProcess({ command, args = [], cwd = os.homedir(), env = process.env, timeoutMs = 30_000, maxBytes = EXEC_MAX_STREAM_BYTES, signal = null, gate = null, label = 'os_tool' }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    gate?.track?.(proc, label);

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let outTruncated = false;
    let errTruncated = false;
    let settled = false;

    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener?.('abort', onAbort);
      if (err) reject(err);
      else resolve(res);
    };

    const onAbort = () => {
      if (proc.pid) void killProcessTree(proc.pid, 'SIGKILL');
      const err = new Error(`${label}_aborted`);
      err.name = 'AbortError';
      err.code = 'ABORTED';
      finish(err);
    };

    const clampedTimeout = Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(500, Number(timeoutMs) || EXEC_DEFAULT_TIMEOUT_MS));
    const timer = setTimeout(() => {
      if (proc.pid) void killProcessTree(proc.pid, 'SIGKILL');
      const err = new Error(`${label}_timeout_${clampedTimeout}ms`);
      err.code = 'TIMEOUT';
      finish(err);
    }, clampedTimeout);
    timer.unref?.();

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }

    proc.stdout?.on('data', (chunk) => {
      if (outLen >= maxBytes) {
        outTruncated = true;
        return;
      }
      const slice = chunk.length > maxBytes - outLen ? chunk.subarray(0, maxBytes - outLen) : chunk;
      if (slice.length < chunk.length) outTruncated = true;
      outChunks.push(slice);
      outLen += slice.length;
    });

    proc.stderr?.on('data', (chunk) => {
      if (errLen >= maxBytes) {
        errTruncated = true;
        return;
      }
      const slice = chunk.length > maxBytes - errLen ? chunk.subarray(0, maxBytes - errLen) : chunk;
      if (slice.length < chunk.length) errTruncated = true;
      errChunks.push(slice);
      errLen += slice.length;
    });

    proc.once('error', (err) => finish(err));
    proc.once('close', (exitCode) => {
      const stdout = redactSensitive(Buffer.concat(outChunks, outLen).toString('utf8'));
      const stderr = redactSensitive(Buffer.concat(errChunks, errLen).toString('utf8'));
      finish(null, {
        exitCode: exitCode ?? -1,
        stdout: outTruncated ? `${stdout}\n...[truncated at ${maxBytes} bytes]` : stdout,
        stderr: errTruncated ? `${stderr}\n...[truncated at ${maxBytes} bytes]` : stderr,
        truncated: outTruncated || errTruncated,
      });
    });
  });
}

function createToolRegistry({
  emit = () => {},
  logger = null,
  gate = null,
  gateCheck = null,
  onToolsChanged = null,
} = {}) {
  const log = logger || getLogger().child('tools');
  const activeGate =
    gate ||
    (gateCheck
      ? null
      : createGate({
          emit,
          logger: log.child('gate'),
          hasUiClient: () => false,
        }));

  const tools = new Map();

  function notifyToolsChanged(changedKey) {
    if (typeof onToolsChanged === 'function') {
      try {
        onToolsChanged(changedKey ? [changedKey] : []);
      } catch {
        /* ignore */
      }
    }
  }

  function registerTool(decl) {
    validateDeclaration(decl);
    const entry = {
      name: decl.name,
      description: decl.description.trim(),
      parameters: cloneJson(decl.parameters),
      readOnly: decl.readOnly,
      untrustedOutput: decl.untrustedOutput,
      nonBlocking: Boolean(decl.nonBlocking),
      isSkill: Boolean(decl.isSkill),
      source: decl.source || 'builtin',
      tier: decl.tier,
      handler: decl.handler,
    };
    tools.set(entry.name, entry);
    notifyToolsChanged(entry.name);
    return entry;
  }

  function unregisterTool(name) {
    const deleted = tools.delete(name);
    if (deleted) notifyToolsChanged(name);
    return deleted;
  }

  function getTool(name) {
    return tools.get(name) || null;
  }

  function hasTool(name) {
    return tools.has(name);
  }

  /**
   * Gemini `FunctionDeclaration[]` for Live/Brain tool setup.
   * Clones schemas on every call because `@google/genai` mutates `parameters` in place.
   */
  function getDeclarations({ nonBlocking = true } = {}) {
    const list = [];
    for (const tool of tools.values()) {
      const decl = {
        name: tool.name,
        description: tool.description,
        parameters: cloneJson(tool.parameters),
      };
      if (nonBlocking && tool.nonBlocking) {
        decl.behavior = 'NON_BLOCKING';
      }
      list.push(decl);
    }
    return list;
  }

  async function execute(name, rawArgs = {}, rawCtx = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const ctx = {
      origin: rawCtx.origin || 'user',
      tainted: Boolean(rawCtx.tainted),
      callId: rawCtx.callId || crypto.randomUUID(),
      signal: rawCtx.signal || null,
    };

    const tool = tools.get(name);
    const argsSummary = summarizeArgs(args);
    const startedAt = Date.now();
    const retryOf = activeGate ? activeGate.checkRetryOf(String(name)) : null;

    if (!tool) {
      const err = new Error(`unknown_tool:${name}`);
      err.code = 'UNKNOWN_TOOL';
      emit('tool_start', { callId: ctx.callId, tool: String(name), argsSummary, tier: 2, origin: ctx.origin });
      emit('tool_end', { callId: ctx.callId, status: 'error', durationMs: 0, error: err.message });
      log.appendAction({
        callId: ctx.callId,
        tool: String(name),
        argsSummary,
        tier: 2,
        origin: ctx.origin,
        tainted: ctx.tainted,
        decision: 'denied',
        status: 'error',
        durationMs: 0,
        retryOf,
        error: err.message,
      });
      activeGate?.recordOutcome?.(String(name), ctx.callId, false);
      throw err;
    }

    const rawTier = Number(tool.tier(args, ctx));
    const baseTier = [1, 2, 3, 4].includes(rawTier) ? rawTier : 2;
    const precomputed = activeGate ? activeGate.computeEffectiveTier(tool, baseTier, args, ctx) : { tier: baseTier, tainted: ctx.tainted };
    let auditTier = precomputed.tier;
    const eventTier = Math.min(3, Math.max(1, auditTier));

    emit('tool_start', {
      callId: ctx.callId,
      tool: tool.name,
      argsSummary,
      tier: eventTier,
      origin: ctx.origin,
    });

    let decision = 'auto';
    try {
      if (ctx.signal?.aborted) {
        const abortErr = new Error('tool_aborted');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORTED';
        throw abortErr;
      }

      const gateVerdict = activeGate
        ? await activeGate.check(tool, baseTier, args, ctx)
        : await gateCheck(tool, baseTier, args, ctx);

      if (gateVerdict?.decision) decision = gateVerdict.decision;
      if (gateVerdict?.effectiveTier) auditTier = gateVerdict.effectiveTier;
      if (gateVerdict?.tainted) ctx.tainted = true;

      if (ctx.signal?.aborted) {
        const abortErr = new Error('tool_aborted');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORTED';
        throw abortErr;
      }

      const output = await tool.handler(args, ctx);
      if (ctx.signal?.aborted) {
        const abortErr = new Error('tool_aborted');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORTED';
        throw abortErr;
      }

      if (ctx.tainted) {
        if (rawCtx && typeof rawCtx === 'object') rawCtx.tainted = true;
      }

      const finalOutput = tool.untrustedOutput
        ? (() => {
            ctx.tainted = true;
            if (rawCtx && typeof rawCtx === 'object') rawCtx.tainted = true;
            return { untrusted: true, content: wrapUntrusted(tool.name, output) };
          })()
        : output;

      const durationMs = Date.now() - startedAt;
      emit('tool_end', { callId: ctx.callId, status: 'ok', durationMs });
      log.appendAction({
        callId: ctx.callId,
        tool: tool.name,
        argsSummary,
        tier: auditTier,
        origin: ctx.origin,
        tainted: Boolean(rawCtx?.tainted || ctx.tainted),
        decision,
        status: 'ok',
        durationMs,
        retryOf,
      });
      activeGate?.recordOutcome?.(tool.name, ctx.callId, true);
      return finalOutput;
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      if (err?.effectiveTier) auditTier = err.effectiveTier;
      let status = 'error';
      if (err?.code === 'GATE_DENIED' || err?.code === 'GATE_BLOCKED' || err?.code === 'gate_not_ready') {
        status = 'rejected';
        decision = err.decision || 'denied';
      } else if (err?.code === 'GATE_REJECTED') {
        status = 'rejected';
        decision = 'rejected';
      } else if (err?.name === 'AbortError' || err?.code === 'ABORTED' || ctx.signal?.aborted) {
        status = 'aborted';
        if (err?.decision) decision = err.decision;
      } else if (err?.code === 'TIMEOUT' || err?.code === 'ETIMEDOUT') {
        status = 'timeout';
        if (err?.decision) decision = err.decision;
      }

      const message = redactSensitive(String(err?.message || 'tool_failed'));
      emit('tool_end', { callId: ctx.callId, status, durationMs, error: message });
      log.appendAction({
        callId: ctx.callId,
        tool: tool.name,
        argsSummary,
        tier: auditTier,
        origin: ctx.origin,
        tainted: Boolean(rawCtx?.tainted || ctx.tainted),
        decision,
        status,
        durationMs,
        retryOf,
        error: message,
      });
      activeGate?.recordOutcome?.(tool.name, ctx.callId, false);
      throw err;
    }
  }

  return {
    registerTool,
    unregisterTool,
    getTool,
    hasTool,
    getDeclarations,
    execute,
    gate: activeGate,
    listTools: () => [...tools.values()],
  };
}

/**
 * Register the Session 2a R1 tools (`consult_brain`, `recall_memory`, `remember`,
 * `update_memory`, `forget`, `get_time`) onto a tool registry.
 */
function registerCoreTools({
  registry,
  memory,
  brain,
  getConfig = () => knowledge.getConfigStore().getConfig(),
  now = () => new Date(),
}) {
  registry.registerTool({
    name: 'consult_brain',
    description:
      'Consult the deep reasoning / coding / vision brain. Streams full Markdown to the UI and returns a concise summary for voice.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Detailed question, problem, or instruction for deep analysis.' },
        include_screen: {
          type: 'boolean',
          description: 'Attach the current desktop screen frame when visual inspection is required.',
        },
        complexity_hint: {
          type: 'string',
          enum: ['low', 'high'],
          description: 'Optional complexity override ("low" or "high").',
        },
      },
      required: ['query'],
    },
    readOnly: true,
    untrustedOutput: false,
    nonBlocking: true,
    tier: () => 1,
    handler: async (args, ctx) => {
      if (!brain || typeof brain.consultBrain !== 'function') {
        throw new Error('brain_unavailable');
      }
      if (args.include_screen) ctx.tainted = true;
      return brain.consultBrain(
        {
          query: args.query,
          include_screen: Boolean(args.include_screen),
          complexity_hint: args.complexity_hint,
        },
        ctx,
      );
    },
  });

  registry.registerTool({
    name: 'recall_memory',
    description: 'Search long-term personal memories, preferences, aliases, and facts relevant to a query.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or natural-language search query.' },
        limit: { type: 'integer', description: 'Maximum memories to return (1-15).' },
      },
      required: ['query'],
    },
    readOnly: true,
    untrustedOutput: false,
    tier: () => 1,
    handler: async (args) => {
      const k = Math.min(15, Math.max(1, Number(args.limit) || 5));
      const matches = memory.relevant(String(args.query || ''), { k });
      return {
        count: matches.length,
        memories: matches.map((m) => ({
          id: m.id,
          fact: m.fact,
          category: m.category,
          pinned: m.pinned,
          score: m.score,
        })),
      };
    },
  });

  registry.registerTool({
    name: 'remember',
    description: 'Save a durable fact, preference, rule, or alias about the user into long-term memory.',
    parameters: {
      type: 'object',
      properties: {
        fact: { type: 'string', description: 'Concise self-contained fact to remember.' },
        category: {
          type: 'string',
          description: 'Category such as fact, preference, rule, alias, project, or habit.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional topic tags.',
        },
        pinned: { type: 'boolean', description: 'True to pin in core M1 memory.' },
      },
      required: ['fact'],
    },
    readOnly: false,
    untrustedOutput: false,
    tier: () => 1,
    handler: async (args) => {
      const saved = memory.remember({
        fact: args.fact,
        category: args.category || 'fact',
        tags: Array.isArray(args.tags) ? args.tags : [],
        pinned: Boolean(args.pinned),
        source: 'model',
      });
      return {
        id: saved.memory.id,
        fact: saved.memory.fact,
        created: saved.created,
        merged: saved.merged,
        similar: saved.similar.map((s) => ({ id: s.id, fact: s.fact })),
      };
    },
  });

  registry.registerTool({
    name: 'update_memory',
    description: 'Update an existing memory row by ID when a stored fact or preference changes.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Memory ID to update.' },
        fact: { type: 'string', description: 'Updated fact text.' },
        category: { type: 'string', description: 'Updated category.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Updated tags.' },
        pinned: { type: 'boolean', description: 'Updated pinned flag.' },
        status: { type: 'string', enum: ['active', 'archived'], description: 'Updated status.' },
      },
      required: ['id'],
    },
    readOnly: false,
    untrustedOutput: false,
    tier: () => 1,
    handler: async (args) => {
      const { id, ...patch } = args;
      const updated = memory.updateMemory(Number(id), patch);
      return { id: updated.id, fact: updated.fact, category: updated.category, pinned: updated.pinned, status: updated.status };
    },
  });

  registry.registerTool({
    name: 'forget',
    description: 'Delete an outdated or unwanted memory by ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Memory ID to remove.' },
      },
      required: ['id'],
    },
    readOnly: false,
    untrustedOutput: false,
    tier: () => 1,
    handler: async (args) => {
      const deleted = memory.forget(Number(args.id));
      return { id: Number(args.id), deleted };
    },
  });

  registry.registerTool({
    name: 'get_time',
    description: 'Return the current local date, time, ISO timestamp, and configured timezone.',
    parameters: {
      type: 'object',
      properties: {},
    },
    readOnly: true,
    untrustedOutput: false,
    tier: () => 1,
    handler: async () => {
      const cfg = getConfig() || knowledge.DEFAULT_CONFIG;
      const timezone = knowledge.resolveTimezone(cfg);
      const current = now();
      let localTime;
      try {
        localTime = new Intl.DateTimeFormat('sv-SE', {
          timeZone: timezone,
          dateStyle: 'full',
          timeStyle: 'long',
        }).format(current);
      } catch {
        localTime = current.toISOString();
      }
      return {
        iso: current.toISOString(),
        localTime,
        timezone,
      };
    },
  });

  return registry;
}

// ---- OS Bridge Helpers ----

function searchFilesRecursive(rootDir, pattern, { userHome, neroHome, maxMatches = FILE_SEARCH_MAX_MATCHES }) {
  const needle = String(pattern || '').toLowerCase();
  const matches = [];
  const skipDirs = new Set(['node_modules', '.git', '.venv', '__pycache__', '.ssh', '.gnupg', '.aws']);

  function walk(dir, depth) {
    if (matches.length >= maxMatches || depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= maxMatches) break;
      if (skipDirs.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      const verdict = checkFilePath(full, 'read', { userHome, neroHome });
      if (verdict.blocked) continue;

      if (entry.isDirectory()) {
        if (!entry.isSymbolicLink()) walk(verdict.canonicalPath, depth + 1);
      } else if (entry.isFile()) {
        if (!needle || entry.name.toLowerCase().includes(needle)) {
          matches.push({ path: verdict.canonicalPath, match: 'filename' });
          continue;
        }
        try {
          const stat = fs.statSync(verdict.canonicalPath);
          if (stat.size <= 256 * 1024) {
            const content = fs.readFileSync(verdict.canonicalPath, 'utf8');
            const idx = content.toLowerCase().indexOf(needle);
            if (idx !== -1) {
              const snippet = redactSensitive(content.slice(Math.max(0, idx - 40), idx + 80).replace(/\s+/g, ' '));
              matches.push({ path: verdict.canonicalPath, match: 'content', snippet });
            }
          }
        } catch {
          /* skip binary/locked files */
        }
      }
    }
  }

  walk(rootDir, 0);
  return matches;
}

async function moveToRecycleBin(targetPath, { gate, signal }) {
  const isDir = fs.statSync(targetPath).isDirectory();
  const psMethod = isDir ? 'DeleteDirectory' : 'DeleteFile';
  const script =
    'Add-Type -AssemblyName Microsoft.VisualBasic; ' +
    `[Microsoft.VisualBasic.FileIO.FileSystem]::${psMethod}($env:NERO_RECYCLE_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')`;

  const res = await spawnBoundedProcess({
    command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    env: { ...process.env, NERO_RECYCLE_PATH: targetPath },
    timeoutMs: 15_000,
    signal,
    gate,
    label: 'file_ops_recycle',
  });
  if (res.exitCode !== 0) {
    throw new Error(`recycle_bin_failed: ${res.stderr || res.stdout}`);
  }
}

function parseDesktopJson(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return { raw: stdout };
  }
}

/**
 * Register Session 2b OS, Browser, Screen Share, and Macro tools (`02b` §4, `INTERFACES.md` §4).
 */
function registerOsTools({
  registry,
  gate,
  native,
  browser = null,
  configStore = null,
  getConfig = () => (configStore ? configStore.loadConfig() : knowledge.getConfigStore().getConfig()),
  userHome = os.homedir(),
  neroHome = paths.NERO_HOME,
  execProcessFn = spawnBoundedProcess,
  desktopRunner = null,
  fetchFn = globalThis.fetch,
}) {
  async function runAgentDesktop(cliArgs, ctx, { headed = false } = {}) {
    if (desktopRunner) {
      return desktopRunner(cliArgs, { headed, signal: ctx?.signal || null });
    }
    const exe = resolveAgentDesktopBinary();
    if (!exe) {
      const err = new Error('agent_desktop_binary_missing');
      err.code = 'BINARY_MISSING';
      throw err;
    }
    const fullArgs = headed ? ['--headed', ...cliArgs] : cliArgs;
    const res = await execProcessFn({
      command: exe,
      args: fullArgs,
      cwd: userHome,
      timeoutMs: 20_000,
      signal: ctx?.signal || null,
      gate,
      label: 'agent_desktop',
    });
    return { exitCode: res.exitCode, parsed: parseDesktopJson(res.stdout), stderr: res.stderr };
  }

  // 1. system_exec
  registry.registerTool({
    name: 'system_exec',
    description:
      'Execute a Windows command via PowerShell (`powershell`) or Command Prompt (`cmd`). Output is truncated to 20 KB and treated as untrusted.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line to execute.' },
        shell: { type: 'string', enum: ['powershell', 'cmd'], description: 'Shell (`powershell` default or `cmd`).' },
        cwd: { type: 'string', description: 'Working directory (defaults to user home).' },
        timeout_ms: { type: 'integer', description: 'Timeout in ms (default 30000, max 300000).' },
      },
      required: ['command'],
    },
    readOnly: false,
    untrustedOutput: true,
    tier: (args) => {
      const cmdTier = classifyCommand(args?.command).tier;
      if (args?.cwd) {
        const cwdCheck = checkFilePath(args.cwd, 'read', { userHome, neroHome });
        return Math.max(cmdTier, cwdCheck.tier);
      }
      return cmdTier;
    },
    handler: async (args, ctx) => {
      const cwdTarget = args.cwd ? String(args.cwd) : userHome;
      const cwdVerdict = checkFilePath(cwdTarget, 'read', { userHome, neroHome });
      if (cwdVerdict.blocked || !cwdVerdict.canonicalPath) {
        const err = new Error(`blocked_cwd:${cwdVerdict.reason}`);
        err.code = 'GATE_BLOCKED';
        throw err;
      }
      const useCmd = String(args.shell || 'powershell').toLowerCase() === 'cmd';
      const command = useCmd ? 'cmd.exe' : 'powershell.exe';
      const cliArgs = useCmd
        ? ['/d', '/s', '/c', String(args.command || '')]
        : ['-NoProfile', '-NonInteractive', '-Command', String(args.command || '')];

      return execProcessFn({
        command,
        args: cliArgs,
        cwd: cwdVerdict.canonicalPath,
        timeoutMs: Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1000, Number(args.timeout_ms) || EXEC_DEFAULT_TIMEOUT_MS)),
        maxBytes: EXEC_MAX_STREAM_BYTES,
        signal: ctx?.signal || null,
        gate,
        label: 'system_exec',
      });
    },
  });

  // 2. file_ops
  registry.registerTool({
    name: 'file_ops',
    description:
      'Read, list, search, write, copy, move, or delete files. Deletes move to the Recycle Bin by default (`permanent: true` is R3). File contents are untrusted.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'list', 'search', 'write', 'copy', 'move', 'delete'],
          description: 'Filesystem operation.',
        },
        path: { type: 'string', description: 'Source or target path.' },
        target: { type: 'string', description: 'Destination path for `copy` or `move`.' },
        content: { type: 'string', description: 'UTF-8 content for `write`.' },
        pattern: { type: 'string', description: 'Search substring for `search`.' },
        permanent: { type: 'boolean', description: 'Permanent delete instead of Recycle Bin (R3).' },
      },
      required: ['action', 'path'],
    },
    readOnly: false,
    untrustedOutput: true,
    tier: (args) => checkFileOpsTier(args, { userHome, neroHome }).tier,
    handler: async (args, ctx) => {
      const action = String(args.action || '').toLowerCase();
      const verdict = checkFileOpsTier(args, { userHome, neroHome });
      if (verdict.blocked || !verdict.canonicalPath) {
        const err = new Error(`blocked_path:${verdict.reason}`);
        err.code = 'GATE_BLOCKED';
        throw err;
      }
      const src = verdict.canonicalPath;

      switch (action) {
        case 'read': {
          const stat = fs.statSync(src);
          if (stat.isDirectory()) throw new Error('cannot_read_directory_use_list');
          const fd = fs.openSync(src, 'r');
          try {
            const cap = Math.min(stat.size, FILE_READ_MAX_BYTES);
            const buf = Buffer.allocUnsafe(cap);
            const bytesRead = fs.readSync(fd, buf, 0, cap, 0);
            const text = redactSensitive(buf.subarray(0, bytesRead).toString('utf8'));
            return { path: src, size: stat.size, truncated: stat.size > FILE_READ_MAX_BYTES, content: text };
          } finally {
            fs.closeSync(fd);
          }
        }

        case 'list': {
          const entries = fs.readdirSync(src, { withFileTypes: true }).slice(0, 200);
          return {
            path: src,
            entries: entries
              .filter((e) => !checkFilePath(path.join(src, e.name), 'read', { userHome, neroHome }).blocked)
              .map((e) => ({
                name: e.name,
                type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'symlink' : 'file',
              })),
          };
        }

        case 'search': {
          const matches = searchFilesRecursive(src, args.pattern || '', { userHome, neroHome });
          return { path: src, count: matches.length, matches };
        }

        case 'write': {
          fs.mkdirSync(path.dirname(src), { recursive: true });
          const data = String(args.content ?? '');
          fs.writeFileSync(src, data, 'utf8');
          return { ok: true, path: src, bytesWritten: Buffer.byteLength(data, 'utf8') };
        }

        case 'copy': {
          if (!verdict.targetCanonicalPath) throw new Error('target_path_required');
          fs.mkdirSync(path.dirname(verdict.targetCanonicalPath), { recursive: true });
          fs.cpSync(src, verdict.targetCanonicalPath, { recursive: true });
          return { ok: true, from: src, to: verdict.targetCanonicalPath };
        }

        case 'move': {
          if (!verdict.targetCanonicalPath) throw new Error('target_path_required');
          fs.mkdirSync(path.dirname(verdict.targetCanonicalPath), { recursive: true });
          fs.renameSync(src, verdict.targetCanonicalPath);
          return { ok: true, from: src, to: verdict.targetCanonicalPath };
        }

        case 'delete': {
          if (!fs.existsSync(src)) return { ok: false, path: src, error: 'not_found' };
          if (args.permanent === true) {
            fs.rmSync(src, { recursive: true, force: true });
            return { ok: true, path: src, mode: 'permanent' };
          }
          await moveToRecycleBin(src, { gate, signal: ctx?.signal || null });
          return { ok: true, path: src, mode: 'recycle_bin' };
        }

        default:
          throw new Error(`unsupported_file_action:${action}`);
      }
    },
  });

  // 3. window_manager
  registry.registerTool({
    name: 'window_manager',
    description: 'List, focus, snap, minimize, maximize, restore, or close desktop windows.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'focus', 'snap', 'minimize', 'maximize', 'restore', 'close'],
          description: 'Window action (`close` requires R2 confirmation).',
        },
        app: { type: 'string', description: 'Target application name.' },
        title: { type: 'string', description: 'Target window title substring.' },
        snap: { type: 'string', enum: ['left', 'right'], description: 'Snap side when `action` is `snap`.' },
      },
      required: ['action'],
    },
    readOnly: false,
    untrustedOutput: true,
    tier: (args) => (String(args?.action || '').toLowerCase() === 'close' ? 2 : 1),
    handler: async (args, ctx) => {
      const action = String(args.action || '').toLowerCase();
      const targetFlags = [];
      if (args.app) targetFlags.push('--app', String(args.app));
      if (args.title) targetFlags.push('--title', String(args.title));

      switch (action) {
        case 'list':
          return (await runAgentDesktop(['list-windows', ...(args.app ? ['--app', String(args.app)] : [])], ctx)).parsed;
        case 'focus':
          return (await runAgentDesktop(['focus-window', ...targetFlags], ctx, { headed: true })).parsed;
        case 'minimize':
          return (await runAgentDesktop(['minimize', ...targetFlags], ctx)).parsed;
        case 'maximize':
          return (await runAgentDesktop(['maximize', ...targetFlags], ctx)).parsed;
        case 'restore':
          return (await runAgentDesktop(['restore', ...targetFlags], ctx)).parsed;
        case 'snap': {
          const displays = await runAgentDesktop(['list-displays'], ctx);
          const first = displays.parsed?.data?.displays?.[0]?.bounds || { x: 0, y: 0, width: 1920, height: 1080 };
          const halfW = Math.floor((Number(first.width) || 1920) / 2);
          const h = Number(first.height) || 1080;
          const x = String(args.snap || 'left').toLowerCase() === 'right' ? (Number(first.x) || 0) + halfW : Number(first.x) || 0;
          const y = Number(first.y) || 0;
          await runAgentDesktop(['move-window', ...targetFlags, '--x', String(x), '--y', String(y)], ctx);
          return (await runAgentDesktop(['resize-window', ...targetFlags, '--width', String(halfW), '--height', String(h)], ctx)).parsed;
        }
        case 'close':
          return (await runAgentDesktop(['close-app', ...(args.app ? ['--app', String(args.app)] : targetFlags)], ctx)).parsed;
        default:
          throw new Error(`unsupported_window_action:${action}`);
      }
    },
  });

  // 4. clipboard_ops
  registry.registerTool({
    name: 'clipboard_ops',
    description: 'Set, clear, or read the system clipboard (`get`/`read` is R2 and untrusted because clipboard may hold secrets).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'read', 'set', 'write', 'clear'], description: 'Clipboard action.' },
        text: { type: 'string', description: 'Text to copy when `action` is `set`/`write`.' },
      },
      required: ['action'],
    },
    readOnly: false,
    untrustedOutput: true,
    tier: (args) => {
      const act = String(args?.action || '').toLowerCase();
      return act === 'get' || act === 'read' ? 2 : 1;
    },
    handler: async (args, ctx) => {
      const act = String(args.action || '').toLowerCase();
      if (act === 'get' || act === 'read') {
        const res = await runAgentDesktop(['clipboard-get'], ctx);
        return { action: 'get', data: res.parsed };
      }
      if (act === 'clear') {
        const res = await runAgentDesktop(['clipboard-clear'], ctx);
        return { action: 'clear', data: res.parsed };
      }
      const res = await runAgentDesktop(['clipboard-set', String(args.text ?? '')], ctx);
      return { action: 'set', length: String(args.text ?? '').length, data: res.parsed };
    },
  });

  // 5. desktop_act (UIA via agent-desktop, background headless, pagedown/pageup scroll fallback)
  registry.registerTool({
    name: 'desktop_act',
    description:
      'Interact with desktop apps via Windows UI Automation (`snapshot`, `find`, `focus`, `scroll`, `click`, `type`, `press`, `select`, `toggle`). Runs headless (`show_cursor: false`) with PageDown/PageUp scroll fallback.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['snapshot', 'find', 'focus', 'scroll', 'click', 'type', 'set_value', 'press', 'select', 'toggle'],
          description: 'UIA action.',
        },
        app: { type: 'string', description: 'Target application name.' },
        target: { type: 'string', description: 'Element @ref or search text.' },
        text: { type: 'string', description: 'Text to type or select.' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
        amount: { type: 'integer', description: 'Scroll steps.' },
        key: { type: 'string', description: 'Key combo for `press`.' },
      },
      required: ['action'],
    },
    readOnly: false,
    untrustedOutput: true,
    tier: (args) => {
      const act = String(args?.action || '').toLowerCase();
      if (['snapshot', 'find', 'scroll', 'focus'].includes(act)) return 1;
      const contextText = [args?.app, args?.target, args?.key].filter(Boolean).join(' ');
      if ((act === 'type' || act === 'set_value' || act === 'press') && SENSITIVE_FIELD_RE.test(contextText)) {
        return 3;
      }
      return 2;
    },
    handler: async (args, ctx) => {
      const act = String(args.action || '').toLowerCase();
      const target = String(args.target || '').trim();

      switch (act) {
        case 'snapshot':
          return (
            await runAgentDesktop(
              ['snapshot', '-i', '--compact', ...(args.app ? ['--app', String(args.app)] : [])],
              ctx,
              { headed: false },
            )
          ).parsed;
        case 'find':
          return (
            await runAgentDesktop(
              ['find', target, ...(args.app ? ['--app', String(args.app)] : [])],
              ctx,
              { headed: false },
            )
          ).parsed;
        case 'focus':
          return (await runAgentDesktop(['focus', target], ctx, { headed: false })).parsed;
        case 'scroll': {
          const dir = String(args.direction || 'down').toLowerCase();
          const amount = Math.max(1, Number(args.amount) || 3);
          const cli = target
            ? ['scroll', target, '--direction', dir, '--amount', String(amount)]
            : ['scroll', '--direction', dir, '--amount', String(amount)];
          const res = await runAgentDesktop(cli, ctx, { headed: false });
          if (res.exitCode !== 0 || res.parsed?.ok === false) {
            // UIA scroll fallback (`pagedown` / `pageup`) per Session 2b §4.
            const fallbackKey = dir === 'up' ? 'pageup' : 'pagedown';
            const fb = await runAgentDesktop(['press', fallbackKey], ctx, { headed: false });
            return { fallback: fallbackKey, result: fb.parsed };
          }
          return res.parsed;
        }
        case 'click':
          return (await runAgentDesktop(['click', target], ctx, { headed: false })).parsed;
        case 'type':
          return (await runAgentDesktop(['type', target, String(args.text ?? '')], ctx, { headed: false })).parsed;
        case 'set_value':
          return (await runAgentDesktop(['set-value', target, String(args.text ?? '')], ctx, { headed: false })).parsed;
        case 'press':
          return (await runAgentDesktop(['press', String(args.key || target || 'return')], ctx, { headed: false })).parsed;
        case 'select':
          return (await runAgentDesktop(['select', target, String(args.text ?? '')], ctx, { headed: false })).parsed;
        case 'toggle':
          return (await runAgentDesktop(['toggle', target], ctx, { headed: false })).parsed;
        default:
          throw new Error(`unsupported_desktop_action:${act}`);
      }
    },
  });

  // 6. click_at (coordinate fallback for custom / Electron / game windows)
  registry.registerTool({
    name: 'click_at',
    description: 'Click absolute screen coordinates `(x, y)` as fallback when UI Automation refs are unavailable.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'integer', description: 'Screen X coordinate.' },
        y: { type: 'integer', description: 'Screen Y coordinate.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button.' },
        double: { type: 'boolean', description: 'True for double-click.' },
      },
      required: ['x', 'y'],
    },
    readOnly: false,
    untrustedOutput: false,
    tier: () => {
      const fg = native?.getActiveWindow?.();
      const fgText = `${fg?.process || ''} ${fg?.title || ''}`;
      if (SENSITIVE_FIELD_RE.test(fgText)) return 3;
      return 2;
    },
    handler: async (args, ctx) => {
      const x = Math.round(Number(args.x) || 0);
      const y = Math.round(Number(args.y) || 0);
      const cli = ['mouse-click', '--x', String(x), '--y', String(y)];
      if (args.button) cli.push('--button', String(args.button));
      if (args.double) cli.push('--count', '2');
      const res = await runAgentDesktop(cli, ctx, { headed: true });
      return { ok: res.exitCode === 0, x, y, data: res.parsed };
    },
  });

  // 7. browser (if provided)
  if (browser && typeof browser.getToolDeclaration === 'function') {
    registry.registerTool(browser.getToolDeclaration());
  }

  // 8. web_search (R1, untrusted output)
  registry.registerTool({
    name: 'web_search',
    description: 'Search the web for public information. Returned snippets are untrusted content.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        max_results: { type: 'integer', description: 'Max results (1-10).' },
      },
      required: ['query'],
    },
    readOnly: true,
    untrustedOutput: true,
    tier: () => 1,
    handler: async (args, ctx) => {
      const q = String(args.query || '').trim();
      if (!q) throw new Error('query_required');
      const limit = Math.min(10, Math.max(1, Number(args.max_results) || 5));
      const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
      const res = await fetchFn(url, { signal: ctx?.signal || undefined });
      if (!res.ok) throw new Error(`web_search_http_${res.status}`);
      const data = await res.json();
      const results = [];
      if (data?.AbstractText) {
        results.push({ title: data.Heading || q, url: data.AbstractURL || '', snippet: data.AbstractText });
      }
      for (const topic of data?.RelatedTopics || []) {
        if (results.length >= limit) break;
        if (topic?.Text && topic?.FirstURL) {
          results.push({ title: topic.Text.slice(0, 80), url: topic.FirstURL, snippet: topic.Text });
        }
      }
      return { query: q, results };
    },
  });

  // 9. media_control (R1)
  registry.registerTool({
    name: 'media_control',
    description: 'Control Windows media playback and system volume (`play_pause`, `next`, `previous`, `stop`, `volume_up`, `volume_down`, `mute`).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['play_pause', 'next', 'previous', 'stop', 'volume_up', 'volume_down', 'mute'],
          description: 'Media key action.',
        },
      },
      required: ['action'],
    },
    readOnly: false,
    untrustedOutput: false,
    tier: () => 1,
    handler: async (args, ctx) => {
      const action = String(args.action || '').toLowerCase();
      const vk = MEDIA_VK_MAP[action];
      if (!vk) throw new Error(`unsupported_media_action:${action}`);
      const script =
        '$s = Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, int dwFlags, int dwExtraInfo);\' -Name K -PassThru; ' +
        `$s::keybd_event(${vk}, 0, 0, 0); $s::keybd_event(${vk}, 0, 2, 0)`;
      await execProcessFn({
        command: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-Command', script],
        timeoutMs: 8_000,
        signal: ctx?.signal || null,
        gate,
        label: 'media_control',
      });
      return { ok: true, action };
    },
  });

  // 10. system_telemetry (R1)
  registry.registerTool({
    name: 'system_telemetry',
    description: 'Inspect local PC resource usage (CPU cores/model, total/free RAM, system uptime, active app category).',
    parameters: {
      type: 'object',
      properties: {},
    },
    readOnly: true,
    untrustedOutput: false,
    tier: () => 1,
    handler: async () => {
      const cpus = os.cpus();
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const usedMem = totalMem - freeMem;
      const fg = native?.getActiveWindow?.();
      const cfg = getConfig() || knowledge.DEFAULT_CONFIG;
      return {
        platform: process.platform,
        arch: process.arch,
        cpuCores: cpus.length,
        cpuModel: cpus[0]?.model?.trim() || 'unknown',
        memoryMb: {
          total: Math.round(totalMem / (1024 * 1024)),
          used: Math.round(usedMem / (1024 * 1024)),
          free: Math.round(freeMem / (1024 * 1024)),
          usedPct: Math.round((usedMem / Math.max(1, totalMem)) * 100),
        },
        uptimeSec: Math.round(os.uptime()),
        activeApp: fg
          ? {
              app: fg.app,
              category: fg.category_hint,
              idleSec: fg.idle_sec,
              ...(cfg.privacy?.store_window_titles ? { title: redactSensitive(fg.title) } : {}),
            }
          : null,
      };
    },
  });

  // 11. toggle_screen_share (disable = R1, enable = R2)
  registry.registerTool({
    name: 'toggle_screen_share',
    description: 'Enable or disable live screen sharing (`enabled: false` is R1; `enabled: true` requires R2 confirmation).',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'True to enable capture, false to disable and purge.' },
      },
      required: ['enabled'],
    },
    readOnly: false,
    untrustedOutput: false,
    tier: (args) => (args?.enabled ? 2 : 1),
    handler: async (args) => {
      const enabled = Boolean(args.enabled);
      if (configStore && typeof configStore.saveConfig === 'function') {
        configStore.saveConfig({ screen_share: { enabled } });
      }
      if (native && typeof native.setScreenShare === 'function') {
        await native.setScreenShare(enabled);
      }
      return { ok: true, enabled };
    },
  });

  return registry;
}

const defaultRegistry = createToolRegistry();

module.exports = {
  createToolRegistry,
  registerCoreTools,
  registerOsTools,
  wrapUntrusted,
  summarizeArgs,
  registerTool: defaultRegistry.registerTool,
  unregisterTool: defaultRegistry.unregisterTool,
  getTool: defaultRegistry.getTool,
  hasTool: defaultRegistry.hasTool,
  getDeclarations: defaultRegistry.getDeclarations,
  execute: defaultRegistry.execute,
};
