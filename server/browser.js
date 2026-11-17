'use strict';

/**
 * Browser Automation Tool (`server/browser.js` — Session 2b §4, INTERFACES.md §4).
 *
 * Wraps the pinned repo-local `agent-browser` binary (`./node_modules/agent-browser/...`)
 * with `shell: false`, process tracking (`gate.track`), URL scheme / SSRF protection,
 * untrusted output wrapping, and dynamic R1 / R2 / R3 / R4 tier classification.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const paths = require('./paths');
const { killProcessTree } = require('./gate');
const { redactSensitive } = require('./security');
const { getLogger } = require('./logger');

const MAX_OUTPUT_BYTES = 24 * 1024;
const DEFAULT_BROWSER_TIMEOUT_MS = 30_000;

const SENSITIVE_BROWSER_INTENT_RE =
  /\b(?:pay|payment|checkout|purchase|buy|billing|credit[-_ ]?card|cvv|iban|wire|bank|transfer|login|log[-_ ]?in|signin|sign[-_ ]?in|oauth|2fa|otp|password|passwd|passcode|send|compose|email|mail|message|dm|reply|post|tweet|publish|submit[-_ ]?(?:payment|order)|delete[-_ ]?account)\b/i;

const READ_ACTIONS = new Set(['open', 'read', 'snapshot', 'scroll', 'back', 'forward', 'reload', 'close']);
const INTERACT_ACTIONS = new Set(['click', 'dblclick', 'type', 'fill', 'press', 'select', 'check', 'uncheck', 'submit']);

function resolveAgentBrowserEntry() {
  const directJs = path.join(paths.ROOT, 'node_modules', 'agent-browser', 'bin', 'agent-browser.js');
  if (fs.existsSync(directJs)) {
    return { command: process.execPath, prefixArgs: [directJs] };
  }
  const bin = paths.resolveNpmBinary('agent-browser');
  if (bin && !bin.toLowerCase().endsWith('.cmd')) {
    return { command: bin, prefixArgs: [] };
  }
  return null;
}

/**
 * Validate a browser URL: allow only `http:` and `https:`, block `file:`, `javascript:`,
 * `data:`, cloud metadata IPs, and NERO's own local API port (anti-SSRF).
 */
function validateBrowserUrl(rawUrl, { neroPort = 4817 } = {}) {
  const str = String(rawUrl ?? '').trim();
  if (!str) return { ok: false, reason: 'missing_url' };
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(str) ? str : `https://${str}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { ok: false, reason: `blocked_scheme_${protocol.replace(':', '')}` };
  }

  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return { ok: false, reason: 'blocked_metadata_host' };
  }

  const effectivePort = parsed.port ? Number(parsed.port) : protocol === 'https:' ? 443 : 80;
  if (
    (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') &&
    Number(neroPort) > 0 &&
    effectivePort === Number(neroPort)
  ) {
    return { ok: false, reason: 'blocked_nero_self_origin' };
  }

  return { ok: true, url: parsed.toString() };
}

/**
 * Classify `browser` tool tier per INTERFACES.md §4:
 *   - R4 (blocked): invalid/unsafe URL scheme (`file:`, `javascript:`, SSRF to NERO).
 *   - R1: `open`, `read`, `snapshot`, `scroll`, `back`, `forward`, `reload`, `close`.
 *   - R3: `submit` or actions touching payments, logins/passwords, or sending messages.
 *   - R2: standard `click`, `type`, `fill`, `press`, `select`.
 */
function classifyBrowserTier(args = {}, { neroPort = 4817 } = {}) {
  const action = String(args?.action || '').trim().toLowerCase();
  if (!READ_ACTIONS.has(action) && !INTERACT_ACTIONS.has(action)) {
    return 2;
  }

  if (args?.url !== undefined && String(args.url).trim() !== '') {
    const urlCheck = validateBrowserUrl(args.url, { neroPort });
    if (!urlCheck.ok) return 4;
  } else if (action === 'open') {
    return 4;
  }

  if (READ_ACTIONS.has(action)) {
    return 1;
  }

  const combinedContext = [args?.selector, args?.target, args?.text, args?.url, args?.intent, args?.key]
    .filter(Boolean)
    .join(' ');

  if (SENSITIVE_BROWSER_INTENT_RE.test(combinedContext)) {
    return 3;
  }

  if (action === 'submit' && args?.sensitive === true) {
    return 3;
  }

  return 2;
}

function buildCliArgs(args = {}, normalizedUrl = null) {
  const action = String(args.action || '').trim().toLowerCase();
  const selector = String(args.selector || args.target || '').trim();
  const text = String(args.text ?? '');

  switch (action) {
    case 'open':
      return ['open', normalizedUrl];
    case 'read':
      return normalizedUrl ? ['read', normalizedUrl] : ['get', 'text', selector || 'body'];
    case 'snapshot':
      return ['snapshot', '-i'];
    case 'click':
      if (!selector) throw new Error('selector_required');
      return ['click', selector];
    case 'dblclick':
      if (!selector) throw new Error('selector_required');
      return ['dblclick', selector];
    case 'type':
      if (!selector) throw new Error('selector_required');
      return ['type', selector, text];
    case 'fill':
      if (!selector) throw new Error('selector_required');
      return ['fill', selector, text];
    case 'press':
      return ['press', String(args.key || 'Enter')];
    case 'submit':
      return selector ? ['click', selector] : ['press', 'Enter'];
    case 'select':
      if (!selector) throw new Error('selector_required');
      return ['select', selector, text];
    case 'check':
      if (!selector) throw new Error('selector_required');
      return ['check', selector];
    case 'uncheck':
      if (!selector) throw new Error('selector_required');
      return ['uncheck', selector];
    case 'scroll':
      return ['scroll', String(args.direction || 'down'), String(Number(args.amount) || 400)];
    case 'back':
      return ['back'];
    case 'forward':
      return ['forward'];
    case 'reload':
      return ['reload'];
    case 'close':
      return ['close'];
    default:
      throw new Error(`unsupported_browser_action:${action}`);
  }
}

function createBrowserController({
  gate = null,
  getNeroPort = () => 4817,
  logger = null,
  execFn = null,
  timeoutMs = DEFAULT_BROWSER_TIMEOUT_MS,
} = {}) {
  const log = logger || getLogger().child('browser');

  async function defaultExec(cliArgs, signal) {
    const entry = resolveAgentBrowserEntry();
    if (!entry) {
      const err = new Error('agent_browser_binary_missing');
      err.code = 'BINARY_MISSING';
      throw err;
    }

    return new Promise((resolve, reject) => {
      const proc = spawn(entry.command, [...entry.prefixArgs, '--session', 'nero', ...cliArgs], {
        cwd: paths.NERO_HOME,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      gate?.track?.(proc, 'browser');

      let stdout = '';
      let stderr = '';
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
        const abortErr = new Error('browser_aborted');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORTED';
        finish(abortErr);
      };

      const timer = setTimeout(() => {
        if (proc.pid) void killProcessTree(proc.pid, 'SIGKILL');
        const timeoutErr = new Error(`browser_timeout_${timeoutMs}ms`);
        timeoutErr.code = 'TIMEOUT';
        finish(timeoutErr);
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener?.('abort', onAbort, { once: true });
      }

      proc.stdout?.on('data', (chunk) => {
        if (Buffer.byteLength(stdout) < MAX_OUTPUT_BYTES) {
          stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - Buffer.byteLength(stdout));
        }
      });
      proc.stderr?.on('data', (chunk) => {
        if (Buffer.byteLength(stderr) < MAX_OUTPUT_BYTES) {
          stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - Buffer.byteLength(stderr));
        }
      });

      proc.once('error', (err) => finish(err));
      proc.once('close', (code) => {
        if (code !== 0) {
          const err = new Error(`agent_browser_exit_${code}: ${(stderr || stdout).trim().slice(0, 240)}`);
          err.code = 'BROWSER_CMD_FAILED';
          finish(err);
          return;
        }
        finish(null, { stdout: redactSensitive(stdout.trim()), stderr: redactSensitive(stderr.trim()) });
      });
    });
  }

  const runCli = execFn || defaultExec;
  let sessionOpened = false;

  async function runAction(args = {}, ctx = {}) {
    let normalizedUrl = null;
    if (args.url !== undefined && String(args.url).trim() !== '') {
      const check = validateBrowserUrl(args.url, { neroPort: getNeroPort() });
      if (!check.ok) {
        const err = new Error(`invalid_browser_url:${check.reason}`);
        err.code = 'GATE_BLOCKED';
        throw err;
      }
      normalizedUrl = check.url;
    }

    const cliArgs = buildCliArgs(args, normalizedUrl);
    sessionOpened = true;
    const out = await runCli(cliArgs, ctx?.signal || null);
    if (String(args.action || '').toLowerCase() === 'close') {
      sessionOpened = false;
    }
    return {
      action: String(args.action || '').toLowerCase(),
      ...(normalizedUrl ? { url: normalizedUrl } : {}),
      output: out.stdout,
    };
  }

  async function closeAll() {
    if (!sessionOpened) return;
    sessionOpened = false;
    try {
      await runCli(['close', '--all'], null);
    } catch (err) {
      log.debug(`browser closeAll ignored: ${err.message}`);
    }
  }

  function getToolDeclaration() {
    return {
      name: 'browser',
      description:
        'Automate web browsing via CDP (`open`, `read`, `snapshot`, `click`, `type`, `fill`, `press`, `submit`, `scroll`, `back`, `close`). Page output is untrusted.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['open', 'read', 'snapshot', 'click', 'dblclick', 'type', 'fill', 'press', 'submit', 'select', 'check', 'uncheck', 'scroll', 'back', 'forward', 'reload', 'close'],
            description: 'Browser action to run.',
          },
          url: { type: 'string', description: 'Target http(s) URL for `open` or `read`.' },
          selector: { type: 'string', description: 'Element @ref or CSS selector.' },
          text: { type: 'string', description: 'Input text for `type`, `fill`, or `select`.' },
          key: { type: 'string', description: 'Key name for `press` (e.g. Enter, Tab).' },
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
          amount: { type: 'integer', description: 'Scroll pixels.' },
          intent: { type: 'string', description: 'Short description of what the action does.' },
        },
        required: ['action'],
      },
      readOnly: false,
      untrustedOutput: true,
      tier: (args) => classifyBrowserTier(args, { neroPort: getNeroPort() }),
      handler: (args, ctx) => runAction(args, ctx),
    };
  }

  return {
    runAction,
    closeAll,
    getToolDeclaration,
  };
}

module.exports = {
  validateBrowserUrl,
  classifyBrowserTier,
  buildCliArgs,
  createBrowserController,
};
