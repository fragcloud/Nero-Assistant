'use strict';

/**
 * Security primitives: request origin checks, session tokens, secret masking and
 * the deterministic PII/secret scrubber used before anything is persisted or
 * sent to a cloud model.
 *
 * This module must stay dependency-free of logger/events to avoid require cycles.
 */

const crypto = require('node:crypto');

const REDACTED = (type) => `[REDACTED:${type}]`;

/**
 * Deterministic secret/PII scrubber. Safe to run repeatedly (idempotent enough:
 * already-redacted placeholders never match the patterns again).
 * @param {string} input
 * @returns {string}
 */
function redactSensitive(input) {
  if (typeof input !== 'string' || input.length === 0) return input;
  let text = input;

  // PEM private key blocks first: they contain everything else.
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    REDACTED('PRIVATE_KEY'),
  );

  // Google / Gemini standard and authorization keys.
  text = text.replace(/AIza[0-9A-Za-z_-]{35}/g, REDACTED('GEMINI_KEY'));
  text = text.replace(/\bAQ\.[0-9A-Za-z_-]{40,}(?![0-9A-Za-z_-])/g, REDACTED('GEMINI_AUTH_KEY'));

  // OpenAI, Anthropic and other `sk-` style keys.
  text = text.replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g, REDACTED('OPENAI_KEY'));

  // GitHub tokens.
  text = text.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, REDACTED('GITHUB_TOKEN'));

  // Google OAuth access tokens.
  text = text.replace(/\bya29\.[0-9A-Za-z_-]{10,}/g, REDACTED('GOOGLE_OAUTH_TOKEN'));

  // Authorization headers: keep the scheme so the shape stays readable.
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (m, scheme) => `${scheme} ${REDACTED('AUTH_HEADER')}`);

  // `.env`-style secret assignments (API_KEY=..., TOKEN=..., PASSWORD=...).
  text = text.replace(
    /^([ \t]*[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)[ \t]*=[ \t]*(.+)$/gim,
    (m, name, value) => (value.includes('[REDACTED:') ? m : `${name}=${REDACTED('ENV_SECRET')}`),
  );

  // Credit-card / NIK-like long digit runs.
  text = text.replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, REDACTED('NUMBER'));

  return text;
}

/** Deep-redact every string inside a JSON-ish value. */
function redactDeep(value) {
  if (typeof value === 'string') return redactSensitive(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

/** Mask a secret for API responses: `"****abcd"`. Never returns enough to reconstruct. */
function maskSecret(secret, visible = 4) {
  if (typeof secret !== 'string' || secret.length === 0) return '';
  const tail = visible > 0 ? secret.slice(-visible) : '';
  return `****${tail}`;
}

/** Timing-safe string compare (hashing first so lengths never leak). */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function allowedHostsFor(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
}

function allowedOriginsFor(port) {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]);
}

/**
 * Host/Origin validation shared by HTTP and WS upgrade.
 * Blocks DNS rebinding (`Host`) and cross-site WebSocket hijacking (`Origin`).
 * @param {object} headers node IncomingHttpHeaders
 * @param {number} port
 * @returns {{ok: boolean, reason?: string}}
 */
function checkRequestOrigin(headers, port) {
  const host = String((headers && headers.host) || '').toLowerCase();
  if (!host || !allowedHostsFor(port).has(host)) return { ok: false, reason: 'bad_host' };
  const origin = headers && headers.origin;
  if (origin !== undefined) {
    if (!allowedOriginsFor(port).has(String(origin).toLowerCase())) {
      return { ok: false, reason: 'bad_origin' };
    }
  }
  return { ok: true };
}

/** Express middleware enforcing checkRequestOrigin. */
function hostOriginGuard(getPort) {
  return function guard(req, res, next) {
    const port = typeof getPort === 'function' ? getPort() : getPort;
    const verdict = checkRequestOrigin(req.headers, port);
    if (!verdict.ok) {
      res.status(403).json({ error: verdict.reason });
      return;
    }
    next();
  };
}

/** Express middleware requiring the UI session token in `X-Nero-Session`. */
function requireSession(getToken, { exempt = [] } = {}) {
  const exemptSet = new Set(exempt);
  return function session(req, res, next) {
    if (exemptSet.has(req.path)) {
      next();
      return;
    }
    const token = getToken();
    if (!token || !safeEqual(req.get('x-nero-session') || '', token)) {
      res.status(401).json({ error: 'missing_or_invalid_session' });
      return;
    }
    next();
  };
}

/** Fixed-window rate limiter. Returns middleware with a `.reset()` helper for tests. */
function createRateLimiter({ windowMs = 60_000, max = 60, keyFn } = {}) {
  const buckets = new Map();
  const keyOf = keyFn || ((req) => req.ip || 'unknown');
  function middleware(req, res, next) {
    const key = keyOf(req);
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.status(429).json({ error: 'rate_limited', retryAfterMs: bucket.resetAt - now });
      return;
    }
    next();
  }
  middleware.reset = () => buckets.clear();
  return middleware;
}

/** Non-cryptographic content hash used to pin skill files (S2b uses it; exported here for reuse). */
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

module.exports = {
  redactSensitive,
  redactDeep,
  maskSecret,
  safeEqual,
  checkRequestOrigin,
  hostOriginGuard,
  requireSession,
  createRateLimiter,
  sha256,
  allowedHostsFor,
  allowedOriginsFor,
};
