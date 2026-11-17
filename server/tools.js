'use strict';

/**
 * Tool registry & Session 2a pass-through gate stub (INTERFACES.md §4, 02a §4).
 *
 * Until Session 2b replaces the stub with `server/gate.js`, only `readOnly` tools
 * plus the R1 memory mutators (`remember`, `update_memory`, `forget`) may execute.
 * Any other non-readOnly tool is denied with `gate_not_ready`.
 */

const crypto = require('node:crypto');
const knowledge = require('./knowledge');
const { getLogger } = require('./logger');
const { redactSensitive } = require('./security');

const S2A_ALLOWED_MUTATORS = new Set(['remember', 'update_memory', 'forget']);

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

/**
 * Default S2a pass-through gate stub.
 * TODO(session-2b): replace with `server/gate.js` (taint escalation, autonomy matrix,
 * allow_rules, single-use nonce UI confirmations).
 */
async function stubGateCheck(tool, tier) {
  const allowed = (tool.readOnly === true || S2A_ALLOWED_MUTATORS.has(tool.name)) && tier === 1;
  if (!allowed) {
    const err = new Error('gate_not_ready');
    err.code = 'gate_not_ready';
    throw err;
  }
  return { decision: 'auto' };
}

function createToolRegistry({
  emit = () => {},
  logger = null,
  gateCheck = stubGateCheck,
} = {}) {
  const log = logger || getLogger().child('tools');
  const tools = new Map();

  function registerTool(decl) {
    validateDeclaration(decl);
    const entry = {
      name: decl.name,
      description: decl.description.trim(),
      parameters: cloneJson(decl.parameters),
      readOnly: decl.readOnly,
      untrustedOutput: decl.untrustedOutput,
      nonBlocking: Boolean(decl.nonBlocking),
      tier: decl.tier,
      handler: decl.handler,
    };
    tools.set(entry.name, entry);
    return entry;
  }

  function unregisterTool(name) {
    return tools.delete(name);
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
        error: err.message,
      });
      throw err;
    }

    const rawTier = Number(tool.tier(args, ctx));
    const tier = rawTier === 1 || rawTier === 2 || rawTier === 3 ? rawTier : 2;

    emit('tool_start', {
      callId: ctx.callId,
      tool: tool.name,
      argsSummary,
      tier,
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

      const gateVerdict = await gateCheck(tool, tier, args, ctx);
      if (gateVerdict && gateVerdict.decision) decision = gateVerdict.decision;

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

      if (rawCtx && typeof rawCtx === 'object' && ctx.tainted) {
        rawCtx.tainted = true;
      }

      const finalOutput = tool.untrustedOutput
        ? (() => {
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
        tier,
        origin: ctx.origin,
        tainted: Boolean(rawCtx?.tainted || ctx.tainted),
        decision,
        status: 'ok',
        durationMs,
      });
      return finalOutput;
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      let status = 'error';
      if (err?.code === 'gate_not_ready' || err?.code === 'GATE_DENIED') {
        status = 'rejected';
        decision = 'denied';
      } else if (err?.name === 'AbortError' || err?.code === 'ABORTED' || ctx.signal?.aborted) {
        status = 'aborted';
      } else if (err?.code === 'TIMEOUT' || err?.code === 'ETIMEDOUT') {
        status = 'timeout';
      }
      const message = redactSensitive(String(err?.message || 'tool_failed'));
      emit('tool_end', { callId: ctx.callId, status, durationMs, error: message });
      log.appendAction({
        callId: ctx.callId,
        tool: tool.name,
        argsSummary,
        tier,
        origin: ctx.origin,
        tainted: Boolean(rawCtx?.tainted || ctx.tainted),
        decision,
        status,
        durationMs,
        error: message,
      });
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

const defaultRegistry = createToolRegistry();

module.exports = {
  S2A_ALLOWED_MUTATORS,
  createToolRegistry,
  registerCoreTools,
  stubGateCheck,
  wrapUntrusted,
  registerTool: defaultRegistry.registerTool,
  unregisterTool: defaultRegistry.unregisterTool,
  getTool: defaultRegistry.getTool,
  hasTool: defaultRegistry.hasTool,
  getDeclarations: defaultRegistry.getDeclarations,
  execute: defaultRegistry.execute,
};
