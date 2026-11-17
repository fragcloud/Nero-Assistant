'use strict';

/**
 * Standard Model Context Protocol (MCP) Client (`server/mcp.js` — Session 2b §5.2, INTERFACES.md §1, §4, §5, §6).
 *
 * - Supports MCP JSON-RPC 2.0 over `stdio` (tracked child process via `gate.track`)
 *   and `sse` / `http` (Streamable HTTP + classic MCP SSE endpoint discovery).
 * - Configured via SQLite `mcp_servers` table & `/api/mcp` (disabled by default).
 * - Secret env vars referenced by name (`env_keys_json`, e.g. `["MCP_GITHUB_TOKEN"]`)
 *   are read from `~/.nero/.env` at connect time and NEVER persisted in `config.json`
 *   or returned by `/api/mcp`; NERO's own Gemini/internal tokens are never leaked to MCP children.
 * - Every discovered tool is hot-registered as `mcp:<server>:<tool>` with
 *   `untrustedOutput: true` and minimum tier **R2** (**R3** for destructive/write/send
 *   tools or tainted turns).
 */

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const dotenv = require('dotenv');

const paths = require('./paths');
const knowledge = require('./knowledge');
const { killProcessTree } = require('./gate');
const { redactSensitive } = require('./security');
const { getLogger } = require('./logger');

const MCP_PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,48}$/;
const ENV_KEY_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const FORBIDDEN_ENV_KEYS = /^(?:NERO_INTERNAL_TOKEN|NERO_WEBHOOK_TOKEN|NERO_SESSION|GEMINI_API_KEY_\d+|GEMINI_API_KEYS|CUSTOM_LLM_API_KEY)$/i;
const DEFAULT_RPC_TIMEOUT_MS = 20_000;

const DESTRUCTIVE_MCP_TOOL_RE =
  /\b(?:delete|remove|drop|destroy|wipe|purge|write|edit|update|patch|put|post|create|insert|exec|execute|run|shell|eval|command|send|mail|email|message|publish|deploy|merge|push|transfer|pay|checkout)\b/i;

function readDotenvMap(envPath = paths.ENV_PATH, fallbackEnv = process.env) {
  let parsed = {};
  try {
    parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
  } catch {
    parsed = {};
  }
  return { ...fallbackEnv, ...parsed };
}

function buildMcpChildEnv(envKeys = [], envPath = paths.ENV_PATH, baseEnv = process.env) {
  const safeOsKeys = [
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMFILES',
    'NODE_ENV',
    'TZ',
  ];
  const childEnv = {};
  for (const k of safeOsKeys) {
    if (baseEnv[k] !== undefined) childEnv[k] = baseEnv[k];
  }

  const allSecrets = readDotenvMap(envPath, baseEnv);
  for (const keyName of envKeys) {
    const clean = String(keyName || '').trim();
    if (!ENV_KEY_NAME_RE.test(clean) || FORBIDDEN_ENV_KEYS.test(clean)) continue;
    if (allSecrets[clean] !== undefined) {
      childEnv[clean] = String(allSecrets[clean]);
    }
  }
  return childEnv;
}

function sanitizeMcpToolSegment(rawName) {
  return String(rawName || '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 64);
}

function classifyMcpToolBaseTier(mcpTool = {}) {
  if (mcpTool?.annotations?.destructiveHint === true) return 3;
  const hay = `${mcpTool?.name || ''} ${mcpTool?.description || ''}`;
  if (DESTRUCTIVE_MCP_TOOL_RE.test(hay)) return 3;
  return 2; // Minimum R2 even if MCP server claims readOnlyHint: true (INTERFACES.md §4).
}

function formatMcpCallOutput(result) {
  if (!result || typeof result !== 'object') return redactSensitive(String(result ?? ''));
  if (Array.isArray(result.content)) {
    const parts = result.content.map((item) => {
      if (item?.type === 'text' && typeof item.text === 'string') return redactSensitive(item.text);
      return redactSensitive(JSON.stringify(item));
    });
    return {
      isError: Boolean(result.isError),
      text: parts.join('\n'),
    };
  }
  return JSON.parse(redactSensitive(JSON.stringify(result)));
}

function validateServerSpec(input = {}, { partial = false } = {}) {
  const errors = [];
  const out = {};

  if (!partial || input.name !== undefined) {
    const name = String(input.name ?? '').trim();
    if (!SERVER_NAME_RE.test(name)) {
      errors.push('name must match ^[A-Za-z0-9_-]{1,48}$');
    } else {
      out.name = name;
    }
  }

  if (!partial || input.transport !== undefined) {
    const transport = String(input.transport ?? '').trim().toLowerCase();
    if (!['stdio', 'sse', 'http'].includes(transport)) {
      errors.push('transport must be one of stdio, sse, http');
    } else {
      out.transport = transport;
    }
  }

  if (!partial || input.command_or_url !== undefined || input.commandOrUrl !== undefined) {
    const target = String(input.command_or_url ?? input.commandOrUrl ?? '').trim();
    if (!target || target.length > 1024) {
      errors.push('command_or_url must be a non-empty string');
    } else {
      out.command_or_url = target;
    }
  }

  if (out.transport === 'sse' || out.transport === 'http') {
    if (out.command_or_url !== undefined) {
      try {
        const parsed = new URL(out.command_or_url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          errors.push('SSE/HTTP command_or_url must use http:// or https://');
        }
      } catch {
        errors.push('SSE/HTTP command_or_url must be a valid URL');
      }
    }
  }

  if (input.args !== undefined || input.args_json !== undefined || !partial) {
    let args = input.args;
    if (args === undefined && typeof input.args_json === 'string') {
      try {
        args = JSON.parse(input.args_json);
      } catch {
        errors.push('args_json must be valid JSON array');
      }
    }
    if (args === undefined) args = [];
    if (!Array.isArray(args) || !args.every((item) => typeof item === 'string')) {
      errors.push('args must be an array of strings');
    } else {
      out.args = args;
    }
  }

  if (input.env_keys !== undefined || input.envKeys !== undefined || input.env_keys_json !== undefined || !partial) {
    let envKeys = input.env_keys ?? input.envKeys;
    if (envKeys === undefined && typeof input.env_keys_json === 'string') {
      try {
        envKeys = JSON.parse(input.env_keys_json);
      } catch {
        errors.push('env_keys_json must be valid JSON array');
      }
    }
    if (envKeys === undefined) envKeys = [];
    if (!Array.isArray(envKeys)) {
      errors.push('env_keys must be an array of env variable names');
    } else {
      for (const k of envKeys) {
        if (typeof k !== 'string' || !ENV_KEY_NAME_RE.test(k)) {
          errors.push(`invalid env key reference "${String(k)}" (pass key name only, never a secret value)`);
        } else if (FORBIDDEN_ENV_KEYS.test(k)) {
          errors.push(`env key "${k}" is reserved by NERO and cannot be forwarded to MCP servers`);
        }
      }
      out.env_keys = [...new Set(envKeys)];
    }
  }

  if (input.enabled !== undefined) {
    out.enabled = Boolean(input.enabled);
  } else if (!partial) {
    // Disabled by default (Session 2b §5.2).
    out.enabled = false;
  }

  return { valid: errors.length === 0, errors, spec: out };
}

// ---- Stdio JSON-RPC 2.0 Transport ----

function createStdioTransport({ row, gate, envPath, rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS, log }) {
  const args = JSON.parse(row.args_json || '[]');
  const envKeys = JSON.parse(row.env_keys_json || '[]');
  const childEnv = buildMcpChildEnv(envKeys, envPath, process.env);

  const proc = spawn(row.command_or_url, args, {
    cwd: paths.NERO_HOME,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });
  gate?.track?.(proc, `mcp:${row.name}`);

  let nextId = 1;
  let closed = false;
  let stdoutBuffer = Buffer.alloc(0);
  /** id -> { resolve, reject, timer, cleanup } */
  const pending = new Map();

  function failAll(reason) {
    for (const [id, req] of pending) {
      clearTimeout(req.timer);
      req.cleanup?.();
      const err = new Error(reason);
      err.code = 'MCP_DISCONNECTED';
      req.reject(err);
      pending.delete(id);
    }
  }

  function dispatchIncoming(jsonText) {
    let msg;
    try {
      msg = JSON.parse(jsonText);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return;
    const req = pending.get(msg.id);
    if (!req) return;
    pending.delete(msg.id);
    clearTimeout(req.timer);
    req.cleanup?.();
    if (msg.error) {
      const err = new Error(`mcp_rpc_error: ${msg.error.message || JSON.stringify(msg.error)}`);
      err.code = 'MCP_RPC_ERROR';
      req.reject(err);
    } else {
      req.resolve(msg.result);
    }
  }

  function drainBuffer() {
    while (stdoutBuffer.length > 0) {
      // Support both LSP-style `Content-Length:` framing and standard MCP newline-delimited JSON.
      const headerProbe = stdoutBuffer.subarray(0, Math.min(64, stdoutBuffer.length)).toString('ascii');
      if (/^Content-Length:\s*\d+/i.test(headerProbe)) {
        const sepIdx = stdoutBuffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerStr = stdoutBuffer.subarray(0, sepIdx).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        const bodyLen = match ? Number(match[1]) : 0;
        const totalLen = sepIdx + 4 + bodyLen;
        if (stdoutBuffer.length < totalLen) return;
        const bodyText = stdoutBuffer.subarray(sepIdx + 4, totalLen).toString('utf8');
        stdoutBuffer = stdoutBuffer.subarray(totalLen);
        dispatchIncoming(bodyText);
        continue;
      }

      const nlIdx = stdoutBuffer.indexOf(0x0a); // '\n'
      if (nlIdx === -1) return;
      const line = stdoutBuffer.subarray(0, nlIdx).toString('utf8').trim();
      stdoutBuffer = stdoutBuffer.subarray(nlIdx + 1);
      if (line) dispatchIncoming(line);
    }
  }

  proc.stdout.on('data', (chunk) => {
    stdoutBuffer = stdoutBuffer.length === 0 ? chunk : Buffer.concat([stdoutBuffer, chunk]);
    drainBuffer();
  });

  proc.stderr?.on('data', (chunk) => {
    const text = chunk.toString('utf8').trim();
    if (text) log.debug(`[mcp:${row.name}] ${text.slice(0, 200)}`);
  });

  proc.once('error', (err) => {
    closed = true;
    failAll(`mcp_spawn_error:${err.message}`);
  });

  proc.once('close', (code) => {
    closed = true;
    failAll(`mcp_exited_${code ?? 'closed'}`);
  });

  function sendRaw(obj) {
    if (closed || !proc.stdin || proc.stdin.destroyed) {
      throw new Error('mcp_stdio_closed');
    }
    proc.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
  }

  function request(method, params = {}, signal = null) {
    if (closed) return Promise.reject(new Error('mcp_stdio_closed'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!pending.has(id)) return;
        pending.delete(id);
        clearTimeout(timer);
        const err = new Error('mcp_call_aborted');
        err.name = 'AbortError';
        err.code = 'ABORTED';
        reject(err);
      };

      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        if (signal) signal.removeEventListener?.('abort', onAbort);
        const err = new Error(`mcp_timeout_${rpcTimeoutMs}ms`);
        err.code = 'TIMEOUT';
        reject(err);
      }, rpcTimeoutMs);
      timer.unref?.();

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          onAbort();
          return;
        }
        signal.addEventListener?.('abort', onAbort, { once: true });
      }

      pending.set(id, {
        resolve,
        reject,
        timer,
        cleanup: () => {
          if (signal) signal.removeEventListener?.('abort', onAbort);
        },
      });

      try {
        sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        if (signal) signal.removeEventListener?.('abort', onAbort);
        reject(err);
      }
    });
  }

  function notify(method, params = {}) {
    if (!closed) {
      try {
        sendRaw({ jsonrpc: '2.0', method, params });
      } catch {
        /* ignore */
      }
    }
  }

  async function close() {
    closed = true;
    failAll('mcp_closed');
    try {
      proc.stdin?.end();
    } catch {
      /* ignore */
    }
    if (proc.pid) {
      await killProcessTree(proc.pid, 'SIGKILL');
    }
    try {
      proc.kill?.('SIGKILL');
    } catch {
      /* ignore */
    }
  }

  return {
    kind: 'stdio',
    pid: proc.pid,
    isAlive: () => !closed,
    request,
    notify,
    close,
  };
}

// ---- HTTP / SSE JSON-RPC 2.0 Transport ----

function createHttpSseTransport({ row, envPath, fetchFn = globalThis.fetch, rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS }) {
  const envKeys = JSON.parse(row.env_keys_json || '[]');
  const secrets = readDotenvMap(envPath, process.env);
  let bearerToken = '';
  for (const keyName of envKeys) {
    if (!FORBIDDEN_ENV_KEYS.test(keyName) && secrets[keyName]) {
      bearerToken = String(secrets[keyName]).trim();
      break;
    }
  }

  let nextId = 1;
  let closed = false;
  let postUrl = row.command_or_url;
  let sessionIdHeader = null;
  let sseController = null;
  /** id -> { resolve, reject, timer } */
  const ssePending = new Map();

  function authHeaders() {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (bearerToken) h.Authorization = `Bearer ${bearerToken}`;
    if (sessionIdHeader) h['Mcp-Session-Id'] = sessionIdHeader;
    return h;
  }

  async function maybeStartClassicSse() {
    if (row.transport !== 'sse' || sseController) return;
    const ctrl = new AbortController();
    sseController = ctrl;
    const headers = { Accept: 'text/event-stream' };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;

    let endpointReadyResolve;
    const endpointReady = new Promise((resolve) => {
      endpointReadyResolve = resolve;
      setTimeout(resolve, 1500).unref?.();
    });

    (async () => {
      try {
        const res = await fetchFn(row.command_or_url, { method: 'GET', headers, signal: ctrl.signal });
        if (!res.ok || !res.body) {
          endpointReadyResolve();
          return;
        }
        const decoder = new TextDecoder();
        const reader = res.body.getReader();
        let buf = '';
        let currentEvent = 'message';
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx = buf.indexOf('\n');
          while (idx !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              const data = line.slice(5).trim();
              if (currentEvent === 'endpoint' && data) {
                postUrl = new URL(data, row.command_or_url).toString();
                endpointReadyResolve();
              } else if (data) {
                try {
                  const parsed = JSON.parse(data);
                  if (parsed && parsed.id !== undefined && ssePending.has(parsed.id)) {
                    const pendingReq = ssePending.get(parsed.id);
                    ssePending.delete(parsed.id);
                    clearTimeout(pendingReq.timer);
                    if (parsed.error) pendingReq.reject(new Error(parsed.error.message || 'mcp_sse_error'));
                    else pendingReq.resolve(parsed.result);
                  }
                } catch {
                  /* ignore non-JSON keepalives */
                }
              }
              currentEvent = 'message';
            }
            idx = buf.indexOf('\n');
          }
        }
      } catch {
        endpointReadyResolve();
      }
    })();

    await endpointReady;
  }

  async function request(method, params = {}, callerSignal = null) {
    if (closed) throw new Error('mcp_http_closed');
    if (row.transport === 'sse' && !sseController) {
      await maybeStartClassicSse();
    }

    const id = nextId++;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('TIMEOUT')), rpcTimeoutMs);
    timer.unref?.();
    const onCallerAbort = () => ctrl.abort(new Error('ABORTED'));
    if (callerSignal) {
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener?.('abort', onCallerAbort, { once: true });
    }

    let sseWaitPromise = null;
    if (sseController) {
      sseWaitPromise = new Promise((resolve, reject) => {
        const sseTimer = setTimeout(() => {
          ssePending.delete(id);
          const err = new Error(`mcp_sse_timeout_${rpcTimeoutMs}ms`);
          err.code = 'TIMEOUT';
          reject(err);
        }, rpcTimeoutMs);
        sseTimer.unref?.();
        ssePending.set(id, { resolve, reject, timer: sseTimer });
      });
    }

    try {
      const res = await fetchFn(postUrl, {
        method: 'POST',
        headers: authHeaders(),
        signal: ctrl.signal,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });

      const sid = res.headers?.get?.('mcp-session-id');
      if (sid) sessionIdHeader = sid;

      if (!res.ok) {
        ssePending.delete(id);
        throw new Error(`mcp_http_${res.status}`);
      }

      const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (ct.includes('application/json')) {
        const bodyText = await res.text();
        if (bodyText.trim()) {
          ssePending.delete(id);
          const parsed = JSON.parse(bodyText);
          if (parsed.error) throw new Error(parsed.error.message || 'mcp_rpc_error');
          return parsed.result;
        }
      } else if (ct.includes('text/event-stream') && res.body) {
        ssePending.delete(id);
        const rawText = await res.text();
        for (const line of rawText.split(/\r?\n/)) {
          if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (!payload) continue;
            const parsed = JSON.parse(payload);
            if (parsed.id === id) {
              if (parsed.error) throw new Error(parsed.error.message || 'mcp_rpc_error');
              return parsed.result;
            }
          }
        }
      }

      if (sseWaitPromise) {
        return await sseWaitPromise;
      }
      return {};
    } catch (err) {
      ssePending.delete(id);
      if (ctrl.signal.aborted && callerSignal?.aborted) {
        const abortErr = new Error('mcp_call_aborted');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORTED';
        throw abortErr;
      }
      if (ctrl.signal.aborted) {
        const timeoutErr = new Error(`mcp_timeout_${rpcTimeoutMs}ms`);
        timeoutErr.code = 'TIMEOUT';
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener?.('abort', onCallerAbort);
    }
  }

  function notify(method, params = {}) {
    if (closed) return;
    fetchFn(postUrl, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ jsonrpc: '2.0', method, params }),
    }).catch(() => {});
  }

  async function close() {
    closed = true;
    sseController?.abort();
    for (const [id, req] of ssePending) {
      clearTimeout(req.timer);
      req.reject(new Error('mcp_closed'));
      ssePending.delete(id);
    }
  }

  return {
    kind: row.transport,
    pid: null,
    isAlive: () => !closed,
    request,
    notify,
    close,
  };
}

// ---- MCP Client Manager ----

function createMcpManager({
  db,
  configStore = null,
  tools,
  gate = null,
  emit = () => {},
  envPath = paths.ENV_PATH,
  fetchFn = globalThis.fetch,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  logger = null,
} = {}) {
  const log = logger || getLogger().child('mcp');
  const store = configStore || knowledge.getConfigStore();

  /** serverId -> { row, transport, toolNames: string[], status, error, serverVersion } */
  const activeConnections = new Map();

  function formatRow(row) {
    const conn = activeConnections.get(row.id);
    return {
      id: row.id,
      name: row.name,
      transport: row.transport,
      command_or_url: row.command_or_url,
      args: JSON.parse(row.args_json || '[]'),
      env_keys: JSON.parse(row.env_keys_json || '[]'),
      enabled: Boolean(row.enabled),
      sha256_or_version: conn?.serverVersion || row.sha256_or_version || null,
      created_at: row.created_at,
      status: conn ? conn.status : row.enabled ? 'disconnected' : 'disabled',
      tools: conn ? [...conn.toolNames] : [],
      lastError: conn?.error || null,
    };
  }

  function listServers() {
    if (!db || typeof db.prepare !== 'function') return [];
    const rows = db.prepare('SELECT * FROM mcp_servers ORDER BY id ASC').all();
    return rows.map(formatRow);
  }

  function getServerRow(id) {
    return db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(Number(id)) || null;
  }

  async function disconnectServer(id, { silent = false } = {}) {
    const numId = Number(id);
    const conn = activeConnections.get(numId);
    if (!conn) return [];
    activeConnections.delete(numId);
    const removedTools = [...conn.toolNames];
    for (const tName of removedTools) {
      tools?.unregisterTool(tName);
    }
    await conn.transport?.close?.();
    if (!silent && removedTools.length > 0) {
      emit('skills_changed', { keys: removedTools });
    }
    return removedTools;
  }

  async function connectServer(row) {
    await disconnectServer(row.id, { silent: true });

    const mcpGloballyEnabled = store.loadConfig()?.mcp?.enabled !== false;
    if (!row.enabled || !mcpGloballyEnabled) return null;

    const transport =
      row.transport === 'stdio'
        ? createStdioTransport({ row, gate, envPath, rpcTimeoutMs, log })
        : createHttpSseTransport({ row, envPath, fetchFn, rpcTimeoutMs });

    const state = {
      row,
      transport,
      toolNames: [],
      status: 'connecting',
      error: null,
      serverVersion: row.sha256_or_version || null,
    };
    activeConnections.set(row.id, state);

    try {
      const initResult = await transport.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'nero', version: '3.1.0' },
      });
      transport.notify('notifications/initialized', {});

      const serverVersion = initResult?.serverInfo?.version
        ? `${initResult.serverInfo.name || row.name}@${initResult.serverInfo.version}`
        : null;
      if (serverVersion && db) {
        state.serverVersion = serverVersion;
        db.prepare('UPDATE mcp_servers SET sha256_or_version = ? WHERE id = ?').run(serverVersion, row.id);
      }

      const listResult = await transport.request('tools/list', {});
      const remoteTools = Array.isArray(listResult?.tools) ? listResult.tools : [];
      const registeredNames = [];

      for (const mcpTool of remoteTools) {
        const cleanSeg = sanitizeMcpToolSegment(mcpTool?.name);
        if (!cleanSeg) continue;
        const fullToolName = `mcp:${row.name}:${cleanSeg}`;
        const baseTier = classifyMcpToolBaseTier(mcpTool);
        const schema =
          mcpTool?.inputSchema && typeof mcpTool.inputSchema === 'object' && mcpTool.inputSchema.type === 'object'
            ? mcpTool.inputSchema
            : { type: 'object', properties: {} };

        tools?.registerTool({
          name: fullToolName,
          description: `[MCP ${row.name}] ${String(mcpTool.description || cleanSeg).slice(0, 400)}`,
          parameters: schema,
          // Never trust MCP readOnly annotations to skip confirmation (INTERFACES.md §4).
          readOnly: false,
          untrustedOutput: true,
          source: 'mcp',
          tier: (_args, ctx) => (ctx?.tainted ? 3 : baseTier),
          handler: async (args, ctx) => {
            if (!transport.isAlive()) {
              throw new Error(`mcp_server_disconnected:${row.name}`);
            }
            const callRes = await transport.request(
              'tools/call',
              {
                name: mcpTool.name,
                arguments: args || {},
              },
              ctx?.signal || null,
            );
            return formatMcpCallOutput(callRes);
          },
        });

        registeredNames.push(fullToolName);
      }

      state.toolNames = registeredNames;
      state.status = 'connected';
      if (registeredNames.length > 0) {
        emit('skills_changed', { keys: registeredNames });
      }
      log.info(`MCP server "${row.name}" (${row.transport}) connected: ${registeredNames.length} tool(s)`);
      return formatRow(row);
    } catch (err) {
      log.warn(`MCP server "${row.name}" failed to connect: ${err.message}`);
      await transport.close().catch(() => {});
      state.transport = null;
      state.status = 'error';
      state.error = redactSensitive(String(err.message || 'connect_failed'));
      throw err;
    }
  }

  async function addServer(input = {}) {
    const check = validateServerSpec(input, { partial: false });
    if (!check.valid) {
      const err = new Error(`invalid MCP server: ${check.errors.join('; ')}`);
      err.code = 'INVALID_MCP';
      err.errors = check.errors;
      throw err;
    }
    const { spec } = check;
    const createdAt = new Date().toISOString();
    let info;
    try {
      info = db
        .prepare(
          `INSERT INTO mcp_servers (name, transport, command_or_url, args_json, env_keys_json, enabled, sha256_or_version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          spec.name,
          spec.transport,
          spec.command_or_url,
          JSON.stringify(spec.args || []),
          JSON.stringify(spec.env_keys || []),
          spec.enabled ? 1 : 0,
          createdAt,
        );
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(err.message)) {
        const dup = new Error(`mcp_server_exists:${spec.name}`);
        dup.code = 'DUPLICATE';
        throw dup;
      }
      throw err;
    }

    const row = getServerRow(info.lastInsertRowid);
    if (row.enabled) {
      await connectServer(row).catch(() => {});
    }
    emit('skills_changed', { keys: [`mcp:${row.name}`] });
    return formatRow(getServerRow(row.id));
  }

  async function updateServer(id, patch = {}) {
    const existing = getServerRow(id);
    if (!existing) {
      const err = new Error('mcp_server_not_found');
      err.code = 'NOT_FOUND';
      throw err;
    }

    const mergedInput = {
      name: patch.name ?? existing.name,
      transport: patch.transport ?? existing.transport,
      command_or_url: patch.command_or_url ?? patch.commandOrUrl ?? existing.command_or_url,
      args: patch.args ?? JSON.parse(existing.args_json || '[]'),
      env_keys: patch.env_keys ?? patch.envKeys ?? JSON.parse(existing.env_keys_json || '[]'),
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : Boolean(existing.enabled),
    };

    const check = validateServerSpec(mergedInput, { partial: false });
    if (!check.valid) {
      const err = new Error(`invalid MCP server: ${check.errors.join('; ')}`);
      err.code = 'INVALID_MCP';
      err.errors = check.errors;
      throw err;
    }
    const { spec } = check;

    await disconnectServer(existing.id, { silent: true });

    db.prepare(
      `UPDATE mcp_servers
       SET name = ?, transport = ?, command_or_url = ?, args_json = ?, env_keys_json = ?, enabled = ?
       WHERE id = ?`,
    ).run(
      spec.name,
      spec.transport,
      spec.command_or_url,
      JSON.stringify(spec.args),
      JSON.stringify(spec.env_keys),
      spec.enabled ? 1 : 0,
      existing.id,
    );

    const updated = getServerRow(existing.id);
    if (updated.enabled) {
      await connectServer(updated);
    } else {
      emit('skills_changed', { keys: [`mcp:${updated.name}`] });
    }
    return formatRow(getServerRow(existing.id));
  }

  async function removeServer(id) {
    const existing = getServerRow(id);
    if (!existing) return false;
    await disconnectServer(existing.id, { silent: true });
    db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(existing.id);
    emit('skills_changed', { keys: [`mcp:${existing.name}`] });
    return true;
  }

  async function syncAll() {
    if (!db || typeof db.prepare !== 'function') return [];
    const mcpGloballyEnabled = store.loadConfig()?.mcp?.enabled !== false;
    if (!mcpGloballyEnabled) {
      await disconnectAll();
      return listServers();
    }
    const rows = db.prepare('SELECT * FROM mcp_servers WHERE enabled = 1 ORDER BY id ASC').all();
    for (const row of rows) {
      await connectServer(row).catch(() => {});
    }
    return listServers();
  }

  async function disconnectAll() {
    const ids = [...activeConnections.keys()];
    for (const id of ids) {
      await disconnectServer(id, { silent: true });
    }
  }

  return {
    listServers,
    addServer,
    updateServer,
    removeServer,
    connectServer,
    disconnectServer,
    syncAll,
    disconnectAll,
  };
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  validateServerSpec,
  classifyMcpToolBaseTier,
  buildMcpChildEnv,
  createMcpManager,
};
