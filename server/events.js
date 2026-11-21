'use strict';

/**
 * Typed event bus + payload validation for every message in INTERFACES.md §2.
 * Unknown or invalid messages are dropped and logged (never forwarded).
 */

const STATES = ['idle', 'listening', 'dictating', 'thinking', 'talking', 'reconnecting', 'hibernating', 'offline'];
const MODES = ['focus', 'casual'];
const AUTONOMY_MODES = ['passive', 'assisted', 'autonomous'];
const TOOL_STATUS = ['ok', 'error', 'rejected', 'timeout', 'aborted'];
const DECISIONS = ['approved', 'rejected', 'timeout', 'aborted'];
const MAX_UI_TEXT_LENGTH = 32_000;

const isStr = (v) => typeof v === 'string';
const isBool = (v) => typeof v === 'boolean';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const oneOf = (v, list) => list.includes(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const optional = (fn) => (v) => v === undefined || v === null || fn(v);

/** Schema table. `problems(payload)` returns a list of offending field names. */
const SCHEMAS = {
  // ---- Server -> UI ----
  state: { direction: 'out', problems: (p) => (oneOf(p.state, STATES) ? [] : ['state']) },
  mode: {
    direction: 'out',
    problems: (p) => (oneOf(p.mode, MODES) && oneOf(p.source, ['auto', 'manual']) ? [] : ['mode', 'source']),
  },
  silent_mode: { direction: 'out', problems: (p) => (isBool(p.enabled) ? [] : ['enabled']) },
  autonomy: { direction: 'out', problems: (p) => (oneOf(p.mode, AUTONOMY_MODES) ? [] : ['mode']) },
  transcript: {
    direction: 'out',
    problems: (p) =>
      isStr(p.id) && oneOf(p.role, ['user', 'assistant', 'dictation']) && isStr(p.text) && isBool(p.final)
        ? []
        : ['id', 'role', 'text', 'final'],
  },
  stream_chunk: {
    direction: 'out',
    problems: (p) =>
      isStr(p.id) && isStr(p.text) && isBool(p.done) && optional(isStr)(p.provider) && optional(isStr)(p.model)
        ? []
        : ['id', 'text', 'done'],
  },
  tool_start: {
    direction: 'out',
    problems: (p) =>
      isStr(p.callId) && isStr(p.tool) && oneOf(p.tier, [1, 2, 3]) && isStr(p.origin) ? [] : ['callId', 'tool', 'tier', 'origin'],
  },
  tool_end: {
    direction: 'out',
    problems: (p) => (isStr(p.callId) && oneOf(p.status, TOOL_STATUS) && isNum(p.durationMs) ? [] : ['callId', 'status', 'durationMs']),
  },
  confirm_request: {
    direction: 'out',
    problems: (p) =>
      isStr(p.id) &&
      isStr(p.nonce) &&
      isStr(p.tool) &&
      oneOf(p.tier, [1, 2, 3]) &&
      isStr(p.origin) &&
      isBool(p.tainted) &&
      isNum(p.expiresAt)
        ? []
        : ['id', 'nonce', 'tool', 'tier', 'origin', 'tainted', 'expiresAt'],
  },
  confirm_resolved: {
    direction: 'out',
    problems: (p) => (isStr(p.id) && oneOf(p.decision, DECISIONS) ? [] : ['id', 'decision']),
  },
  screen_share: {
    direction: 'out',
    problems: (p) =>
      isBool(p.enabled) && isBool(p.streaming) && optional((v) => oneOf(v, ['privacy', 'idle', 'error']))(p.paused)
        ? []
        : ['enabled', 'streaming'],
  },
  ptt: {
    direction: 'out',
    problems: (p) => (isBool(p.down) && optional((v) => oneOf(v, ['ptt', 'dictate']))(p.mode) ? [] : ['down']),
  },
  suggestion: {
    direction: 'out',
    problems: (p) =>
      isStr(p.id) &&
      isStr(p.text) &&
      optional((v) => oneOf(v, ['routine', 'habit', 'persona', 'routing']))(p.kind) &&
      (p.actions === undefined || Array.isArray(p.actions))
        ? []
        : ['id', 'text'],
  },
  telemetry_update: {
    direction: 'out',
    problems: (p) =>
      isStr(p.provider) && isStr(p.model) && isNum(p.inputTokens) && isNum(p.outputTokens) && isNum(p.latencyMs) && isStr(p.status)
        ? []
        : ['provider', 'model', 'inputTokens', 'outputTokens', 'latencyMs', 'status'],
  },
  config_changed: { direction: 'out', problems: (p) => (Array.isArray(p.keys) ? [] : ['keys']) },
  skills_changed: { direction: 'out', problems: (p) => (Array.isArray(p.keys) ? [] : ['keys']) },
  error: { direction: 'out', problems: (p) => (isStr(p.code) && isStr(p.message) ? [] : ['code', 'message']) },

  // ---- UI -> Server ----
  hello: { direction: 'in', problems: (p) => (isStr(p.session) ? [] : ['session']) },
  text: {
    direction: 'in',
    problems: (p) => (isStr(p.text) && p.text.length > 0 && p.text.length <= MAX_UI_TEXT_LENGTH ? [] : ['text']),
  },
  confirm_response: {
    direction: 'in',
    problems: (p) =>
      isStr(p.id) && isStr(p.nonce) && oneOf(p.decision, ['approve', 'reject']) && optional(isBool)(p.allowRule)
        ? []
        : ['id', 'nonce', 'decision'],
  },
  emergency_stop: { direction: 'in', problems: () => [] },
  set_autonomy: { direction: 'in', problems: (p) => (oneOf(p.value, AUTONOMY_MODES) ? [] : ['value']) },
  set_mute: { direction: 'in', problems: (p) => (isBool(p.value) ? [] : ['value']) },
  set_silent_mode: { direction: 'in', problems: (p) => (isBool(p.value) ? [] : ['value']) },
  set_listen_mode: { direction: 'in', problems: (p) => (oneOf(p.value, ['ptt', 'open_mic', 'dictate']) ? [] : ['value']) },
  toggle_screen_share: { direction: 'in', problems: (p) => (isBool(p.value) ? [] : ['value']) },
  rewind_timeline: { direction: 'in', problems: (p) => (p.fromId !== undefined && p.fromId !== null ? [] : ['fromId']) },
  interrupt: { direction: 'in', problems: () => [] },
  suggestion_response: {
    direction: 'in',
    problems: (p) =>
      isStr(p.id) && oneOf(p.kind, ['routine', 'habit', 'persona', 'routing']) && oneOf(p.decision, ['accept', 'reject'])
        ? []
        : ['id', 'kind', 'decision'],
  },
};

/**
 * Validate one event payload.
 * @param {string} type
 * @param {object} payload
 * @param {'in'|'out'} [direction] omit to skip the direction check
 */
function validateEvent(type, payload, direction) {
  const schema = SCHEMAS[type];
  if (!schema) return { ok: false, reason: 'unknown_type' };
  if (direction && schema.direction !== direction) return { ok: false, reason: 'wrong_direction' };
  if (!isObj(payload)) return { ok: false, reason: 'payload_not_object' };
  const problems = schema.problems(payload);
  if (problems.length > 0) return { ok: false, reason: `invalid_fields:${problems.join(',')}` };
  return { ok: true };
}

/**
 * Create an event bus. Outbound events are validated on emit, inbound frames on
 * receive; anything invalid is dropped and logged.
 */
function createEventBus({ log = () => {} } = {}) {
  const outListeners = new Map();
  const inListeners = new Map();

  function notify(map, type, payload) {
    const exact = map.get(type);
    if (exact) {
      for (const fn of exact) {
        try {
          fn(payload, type);
        } catch (err) {
          log('error', `event listener for ${type} threw: ${err.message}`);
        }
      }
    }
    const all = map.get('*');
    if (all) for (const fn of all) fn(payload, type);
  }

  function subscribe(map, type, fn) {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
    return () => map.get(type).delete(fn);
  }

  return {
    /** Broadcast a server -> UI event. Returns false when the payload is invalid. */
    emit(type, payload = {}) {
      const verdict = validateEvent(type, payload, 'out');
      if (!verdict.ok) {
        log('warn', `dropped outbound event ${type}: ${verdict.reason}`);
        return false;
      }
      notify(outListeners, type, payload);
      return true;
    },
    /** Validate + dispatch one inbound UI frame. Accepts an object or raw JSON text. */
    receive(raw) {
      let message = raw;
      if (typeof raw === 'string') {
        try {
          message = JSON.parse(raw);
        } catch {
          log('warn', 'dropped inbound frame: not JSON');
          return { ok: false, reason: 'not_json' };
        }
      }
      if (!isObj(message)) return { ok: false, reason: 'not_object' };
      const verdict = validateEvent(message.type, message, 'in');
      if (!verdict.ok) {
        log('warn', `dropped inbound event ${message.type}: ${verdict.reason}`);
        return { ok: false, reason: verdict.reason };
      }
      const { type, ...payload } = message;
      notify(inListeners, type, payload);
      return { ok: true, type, payload };
    },
    on(type, fn) {
      return subscribe(outListeners, type, fn);
    },
    onClient(type, fn) {
      return subscribe(inListeners, type, fn);
    },
    listenerCount(direction = 'out') {
      const map = direction === 'in' ? inListeners : outListeners;
      let total = 0;
      for (const set of map.values()) total += set.size;
      return total;
    },
  };
}

const MAX_BINARY_HEADER_BYTES = 64 * 1024;
const MAX_AUDIO_CHUNK_BYTES = 512 * 1024;

/**
 * Pack a binary WS frame per INTERFACES.md §2:
 * `[4-byte big-endian header length][JSON header][payload bytes]`.
 * @param {object} header
 * @param {Buffer|Uint8Array} payload
 * @returns {Buffer}
 */
function encodeBinaryFrame(header, payload) {
  const headerBytes = Buffer.from(JSON.stringify(header || {}), 'utf8');
  const bodyBytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
  const frame = Buffer.allocUnsafe(4 + headerBytes.length + bodyBytes.length);
  frame.writeUInt32BE(headerBytes.length, 0);
  headerBytes.copy(frame, 4);
  bodyBytes.copy(frame, 4 + headerBytes.length);
  return frame;
}

/**
 * Unpack a binary WS frame. Never throws on malformed wire input.
 * @param {Buffer|ArrayBuffer|Buffer[]} raw
 * @returns {{ok: boolean, header?: object, payload?: Buffer, reason?: string}}
 */
function decodeBinaryFrame(raw) {
  let buf;
  if (Buffer.isBuffer(raw)) buf = raw;
  else if (Array.isArray(raw)) buf = Buffer.concat(raw);
  else if (raw instanceof ArrayBuffer) buf = Buffer.from(raw);
  else if (ArrayBuffer.isView(raw)) buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  else return { ok: false, reason: 'not_buffer' };

  if (buf.length < 4) return { ok: false, reason: 'frame_too_short' };
  const headerLen = buf.readUInt32BE(0);
  if (headerLen === 0 || headerLen > MAX_BINARY_HEADER_BYTES || 4 + headerLen > buf.length) {
    return { ok: false, reason: 'bad_header_length' };
  }
  let header;
  try {
    header = JSON.parse(buf.subarray(4, 4 + headerLen).toString('utf8'));
  } catch {
    return { ok: false, reason: 'bad_header_json' };
  }
  if (!isObj(header) || !isStr(header.kind)) return { ok: false, reason: 'invalid_header' };
  const payload = buf.subarray(4 + headerLen);
  return { ok: true, header, payload };
}

/** Validate UI -> Server `audio_in` binary frame header and payload size. */
function validateAudioInFrame(header, payload) {
  if (!isObj(header) || header.kind !== 'audio_in') return { ok: false, reason: 'expected_audio_in' };
  if (!isNum(header.rate) || header.rate <= 0) return { ok: false, reason: 'invalid_rate' };
  if (header.target !== undefined && !oneOf(header.target, ['live', 'dictate'])) {
    return { ok: false, reason: 'invalid_target' };
  }
  if (!Buffer.isBuffer(payload) || payload.length === 0 || payload.length > MAX_AUDIO_CHUNK_BYTES) {
    return { ok: false, reason: 'invalid_audio_payload' };
  }
  return { ok: true };
}

module.exports = {
  STATES,
  MODES,
  AUTONOMY_MODES,
  SCHEMAS,
  validateEvent,
  createEventBus,
  encodeBinaryFrame,
  decodeBinaryFrame,
  validateAudioInFrame,
};
