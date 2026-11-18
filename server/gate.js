'use strict';

/**
 * Permission Gate, Command Classifier, Path Guard, Allow Rules & Process Tracker
 * (`server/gate.js` — Session 2b §1, INTERFACES.md §4, §6, §8).
 *
 * Tiers:
 *   R1 (1) — Auto-execute (read-only / benign local state).
 *   R2 (2) — Confirm via single-use UI nonce (60s timeout); allow-rules apply ONLY
 *            to untainted R2 calls (and in `autonomous` mode for triggers).
 *   R3 (3) — Strict lock: explicit UI confirm, 1s minimum server-enforced delay,
 *            full args shown, never bypassed by allow-rules.
 *   R4 (4) — Hard-blocked (e.g. `.ssh`, `~/.nero/.env`, browser profiles, other
 *            users' dirs, invalid schemes). Immediately denied; never confirmable.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const treeKill = require('tree-kill');

const paths = require('./paths');
const knowledge = require('./knowledge');
const { redactSensitive, redactDeep, safeEqual } = require('./security');
const { getLogger } = require('./logger');

const DEFAULT_CONFIRM_TIMEOUT_MS = 60_000;
const DEFAULT_R3_MIN_DELAY_MS = 1_000;
const RETRY_WINDOW_MS = 30_000;

// ---- Command Classifier (`system_exec`) ----

const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;

// Caret / backtick / env-slice / char-cast / invoke obfuscation patterns.
const OBFUSCATION_PATTERNS = [
  /\^[A-Za-z0-9_/-]/, // CMD caret escape e.g. d^el, i^ex, -^enc
  /[A-Za-z]`[A-Za-z]/, // PowerShell backtick inside identifier e.g. i`e`x, Invoke-`Expression
  /\[char\]/i,
  /\[convert\]::frombase64string/i,
  /\bfrombase64string\b/i,
  /\$\s*\(\s*['"][^'"]*['"]\s*\+\s*['"]/i, // $('i'+'ex')
  /&\s*\(\s*['"$]/, // & ('iex') or & ($x)
  /\.\s*\(\s*['"$]/, // . ('iex')
  /\$env:[A-Za-z0-9_]+\s*\[/i, // $env:COMSPEC[4,15,25]
  /%[A-Za-z0-9_]+:~\d+/i, // CMD %COMSPEC:~...% substring obfuscation
  /[A-Za-z0-9+/]{44,}={0,2}/, // Embedded base64 payload blob
];

// PowerShell encoded command flags (-e, -ec, -en, -enc, -encodedcommand, etc.)
const ENCODED_CMD_RE =
  /(?:^|[\s;|&])[-/](?:enc|enco[a-z]*|encodedcommand)\b|\b(?:powershell|pwsh)(?:\.exe)?\b[\s\S]*?[\s][- /](?:e|ec|en)\s+[A-Za-z0-9+/=]{4,}/i;

// Nested shells and script hosts.
const NESTED_SHELL_RE =
  /(?:^|[\s;|&(])(?:cmd|powershell|pwsh|bash|sh|wsl|mshta|wscript|cscript|rundll32|regsvr32|installutil|msbuild)(?:\.exe)?(?=[\s;|&)]|$)/i;

// Destructive / system-critical R3 command patterns (checked against both raw & de-escaped text).
const R3_DENY_PATTERNS = [
  // Recursive / forced deletion
  /\b(?:remove-item|rm|ri|rmdir|del|erase|rd)(?:\.exe)?\b[\s\S]*?(?:[-/](?:r|recurse|rf|fr|fo|force|s|q)\b)/i,
  // Disk / volume destruction
  /(?:^|[\s;|&])(?:format|diskpart|clear-disk|format-volume|cipher)(?:\.exe)?(?=[\s;|&]|$)/i,
  // Registry mutation
  /(?:^|[\s;|&])reg(?:\.exe)?\s+(?:add|delete|import|restore|load|unload|save|copy|flags)\b/i,
  /\b(?:new|set|remove|clear|rename)-itemproperty\b[\s\S]*?\b(?:hklm|hkcu|hkcr|hku|registry):/i,
  // Execution policy & dynamic code eval
  /\b(?:set-executionpolicy|iex|invoke-expression|icm|invoke-command)\b/i,
  /\bstart-process\b[\s\S]*?-verb\s+['"]?runas\b/i,
  // Download cradles / network-to-exec
  /\b(?:downloadstring|downloadfile|downloaddata|net\.webclient|start-bitstransfer)\b/i,
  /\b(?:curl|iwr|irm|invoke-webrequest|invoke-restmethod|wget)(?:\.exe)?\b[\s\S]*?\|/i,
  /\|\s*(?:iex|invoke-expression|cmd|powershell|pwsh|sh|bash)\b/i,
  /\bcertutil(?:\.exe)?\b[\s\S]*?[-/](?:urlcache|decode|encode)\b/i,
  // Users, groups, scheduled tasks, services, boot, shadow copies, ACLs, firewall, AV
  /\bnet(?:\.exe)?\s+(?:user|localgroup|accounts|share)\b/i,
  /\b(?:new-localuser|remove-localuser|add-localgroupmember|set-localuser)\b/i,
  /\bschtasks(?:\.exe)?\b[\s\S]*?[-/](?:create|change|delete|run)\b/i,
  /\b(?:register-scheduledtask|unregister-scheduledtask|set-scheduledtask)\b/i,
  /(?:^|[\s;|&])sc(?:\.exe)?\s+(?:create|config|delete|stop|start|failure|sdset)\b/i,
  /\b(?:new-service|set-service|stop-service|remove-service|suspend-service)\b/i,
  /\b(?:bcdedit|vssadmin|wbadmin|takeown|icacls|ntdsutil|mimikatz)(?:\.exe)?\b/i,
  /\b(?:set-mppreference|add-mppreference|remove-mppreference)\b/i,
  /\bnetsh(?:\.exe)?\s+(?:advfirewall|firewall|interface|wlan\s+export)\b/i,
  /\b(?:stop-computer|restart-computer|shutdown)(?:\.exe)?\b/i,
  // Signed-binary proxies / LOLBins: no unattended use is legitimate.
  /\b(?:mshta|wmic|rundll32|regsvr32|installutil|msbuild|cscript|wscript)(?:\.exe)?\b/i,
  /\bbitsadmin(?:\.exe)?\b/i,
  /\bfsutil(?:\.exe)?\b[\s\S]*?\b(?:deletejournal|set|dirty|repair|usn)\b/i,
  /\bwevtutil(?:\.exe)?\b[\s\S]*?\b(?:cl|clear-log)\b/i,
  // Piping or chaining into a destructive cmdlet/write action.
  /(?:\||;|&&)\s*(?:remove-item|rm|ri|del|erase|rd|rmdir|clear-content|set-content|out-file)(?:\.exe)?\b/i,
  // Redirecting into an executable/script and then running it is a cradle.
  /(?:^|[\s;|&])>>?\s*[^\s|&;]+\.(?:cmd|bat|ps1|vbs|js|jse|wsf|hta|exe|dll|scr)\b/i,
];

const R1_SIMPLE_COMMANDS = new Set([
  'dir',
  'get-childitem',
  'gci',
  'ls',
  'get-process',
  'gps',
  'tasklist',
  'whoami',
  'hostname',
  'ver',
  'systeminfo',
  'ipconfig',
  'get-date',
  'get-location',
  'gl',
  'pwd',
  'where',
  'get-computerinfo',
  'get-service',
]);

/**
 * Tokenize a Windows PowerShell/CMD command string while verifying balanced quotes
 * and detecting unquoted operators (`|`, `;`, `&`, `>`, `<`, `$(`, newlines).
 */
function parseShellTokens(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  let parenDepth = 0;
  let hasCompoundOrRedirect = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1] || '';

    if (quote) {
      if (ch === quote) {
        // Handle doubled quotes inside PowerShell/CMD strings (`""` or `''`)
        if (next === quote) {
          current += ch;
          i += 1;
          continue;
        }
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (ch === '(') {
      parenDepth += 1;
      hasCompoundOrRedirect = true;
      continue;
    }
    if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) return { ok: false, reason: 'unbalanced_parens' };
      continue;
    }

    if (ch === '\r' || ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<') {
      hasCompoundOrRedirect = true;
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    if (ch === '$' && (next === '(' || next === '{')) {
      hasCompoundOrRedirect = true;
    }

    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += ch;
  }

  if (quote !== null) return { ok: false, reason: 'unbalanced_quotes' };
  if (parenDepth !== 0) return { ok: false, reason: 'unbalanced_parens' };
  if (current) tokens.push(current);

  return { ok: true, tokens, hasCompoundOrRedirect };
}

/**
 * Classify a `system_exec` command into Risk Tier 1, 2, or 3.
 * @param {string} command
 * @returns {{ tier: 1|2|3, reason: string }}
 */
function classifyCommand(command) {
  if (typeof command !== 'string') return { tier: 3, reason: 'unparseable_non_string' };
  const trimmed = command.trim();
  if (!trimmed) return { tier: 3, reason: 'empty_command' };
  if (trimmed.length > 8192) return { tier: 3, reason: 'command_too_long' };
  if (CONTROL_CHARS_RE.test(trimmed)) return { tier: 3, reason: 'control_characters' };

  for (const re of OBFUSCATION_PATTERNS) {
    if (re.test(trimmed)) return { tier: 3, reason: 'obfuscated_command' };
  }

  if (ENCODED_CMD_RE.test(trimmed)) {
    return { tier: 3, reason: 'encoded_command' };
  }

  // Strip quotes, CMD carets, and PowerShell backticks for normalized denylist scan.
  const deescaped = trimmed.replace(/[\^`'"]/g, '');

  if (ENCODED_CMD_RE.test(deescaped)) {
    return { tier: 3, reason: 'encoded_command' };
  }

  if (NESTED_SHELL_RE.test(trimmed) || NESTED_SHELL_RE.test(deescaped)) {
    return { tier: 3, reason: 'nested_shell' };
  }

  for (const re of R3_DENY_PATTERNS) {
    if (re.test(trimmed) || re.test(deescaped)) {
      return { tier: 3, reason: 'denylisted_command' };
    }
  }

  const parsed = parseShellTokens(trimmed);
  if (!parsed.ok || parsed.tokens.length === 0) {
    return { tier: 3, reason: parsed.reason || 'unparseable_command' };
  }

  if (parsed.hasCompoundOrRedirect) {
    return { tier: 2, reason: 'compound_or_redirected' };
  }

  const headRaw = parsed.tokens[0].toLowerCase();
  const head = path.basename(headRaw).replace(/\.(?:exe|cmd|bat)$/i, '');
  const rest = parsed.tokens.slice(1);

  if (R1_SIMPLE_COMMANDS.has(head)) {
    // Reject flags that redirect/output to files inside otherwise read-only cmdlets.
    const unsafeFlag = rest.some((tok) => /^[-/](?:outvariable|outfile|f\b)/i.test(tok));
    if (!unsafeFlag) {
      return { tier: 1, reason: 'allowlisted_readonly' };
    }
  }

  if (head === 'git' && rest.length >= 1) {
    const sub = rest[0].toLowerCase();
    if (['status', 'log', 'diff', 'show'].includes(sub) && !rest.some((t) => /^--(?:output|exec)\b/i.test(t))) {
      return { tier: 1, reason: 'allowlisted_git_readonly' };
    }
    if (sub === 'branch' && rest.slice(1).every((t) => ['--show-current', '-a', '-r', '-l', '--list'].includes(t))) {
      return { tier: 1, reason: 'allowlisted_git_readonly' };
    }
  }

  if ((head === 'node' || head === 'python') && rest.length === 1 && ['--version', '-v', '-V'].includes(rest[0])) {
    return { tier: 1, reason: 'allowlisted_version_check' };
  }

  return { tier: 2, reason: 'default_confirm' };
}

// ---- Path Guard (`file_ops` & `system_exec` cwd) ----

const SENSITIVE_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.azure', '.gcloud']);

const BROWSER_OR_VAULT_SUFFIXES = [
  'appdata\\local\\google\\chrome\\user data',
  'appdata\\local\\bravesoftware\\brave-browser\\user data',
  'appdata\\local\\microsoft\\edge\\user data',
  'appdata\\local\\chromium\\user data',
  'appdata\\local\\vivaldi\\user data',
  'appdata\\roaming\\mozilla\\firefox\\profiles',
  'appdata\\roaming\\opera software',
  'appdata\\local\\1password',
  'appdata\\roaming\\1password',
  'appdata\\local\\bitwarden',
  'appdata\\roaming\\bitwarden',
  'appdata\\roaming\\keepass',
  'appdata\\roaming\\keepassxc',
];

function safeRealpath(target) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Resolve `rawPath` through `fs.realpathSync` even when the leaf file/dir does
 * not exist yet by walking up to the deepest existing ancestor.
 */
function resolveCanonicalPath(rawPath, baseDir = os.homedir()) {
  let expanded = rawPath.trim();
  if (expanded === '~') {
    expanded = baseDir;
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(baseDir, expanded.slice(2));
  }

  const lexical = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);

  // Walk up until we hit an existing ancestor so symlinks/junctions in parent dirs resolve.
  const tailSegments = [];
  let cursor = lexical;
  while (true) {
    if (fs.existsSync(cursor)) {
      const realAncestor = safeRealpath(cursor);
      const joined = tailSegments.length > 0 ? path.join(realAncestor, ...tailSegments.reverse()) : realAncestor;
      return { lexical, canonical: path.resolve(joined) };
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return { lexical, canonical: lexical };
    }
    tailSegments.push(path.basename(cursor));
    cursor = parent;
  }
}

function normalizeWinPath(p) {
  return path.resolve(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function isSubpathOrSame(candidate, parent) {
  const c = normalizeWinPath(candidate);
  const p = normalizeWinPath(parent);
  return c === p || c.startsWith(`${p}\\`);
}

function isSensitiveBlockedPath(candidatePath, realHome, realNeroHome, action) {
  const norm = normalizeWinPath(candidatePath);
  const normHome = normalizeWinPath(realHome);
  const normNero = normalizeWinPath(realNeroHome);

  // 1. Block ~/.nero/.env*, ~/.nero/runtime.json for all actions; block mutating ~/.nero internal files/skills.
  if (norm === `${normNero}\\.env` || norm.startsWith(`${normNero}\\.env.`)) {
    return 'nero_env_secret';
  }
  if (norm === `${normNero}\\runtime.json` || norm.startsWith(`${normNero}\\runtime.json.`)) {
    return 'nero_runtime_token';
  }
  if (action !== 'read' && action !== 'search' && action !== 'list') {
    if (
      norm === normNero ||
      norm === `${normNero}\\config.json` ||
      norm === `${normNero}\\skills` ||
      norm.startsWith(`${normNero}\\skills\\`)
    ) {
      return 'nero_protected_config_or_skills';
    }
  }

  // 2. Sensitive credential directories (.ssh, .gnupg, .aws, etc.)
  const segments = norm.split('\\');
  for (const seg of segments) {
    if (SENSITIVE_SEGMENTS.has(seg)) {
      return `sensitive_dir_${seg}`;
    }
  }

  // 3. Browser & password vault profiles
  for (const suffix of BROWSER_OR_VAULT_SUFFIXES) {
    if (norm.includes(`\\${suffix}`) && (norm.endsWith(`\\${suffix}`) || norm.includes(`\\${suffix}\\`))) {
      return 'browser_or_vault_profile';
    }
  }

  // 4. Other users' home directories under the same users root.
    const usersRoot = path.dirname(normHome);
    const homeBase = path.basename(normHome);
    if (path.basename(usersRoot) === 'users' && norm.startsWith(`${usersRoot}\\`)) {
      const rest = norm.slice(usersRoot.length + 1);
      const targetUser = rest.split('\\')[0];
      if (targetUser && targetUser !== homeBase) {
        const targetUserDir = path.join(path.dirname(realHome), targetUser);
        if (normalizeWinPath(safeRealpath(targetUserDir)) !== normHome) {
          return 'other_user_directory';
        }
      }
    }

  return null;
}

/**
 * Evaluate a file path for `file_ops` (or `system_exec` cwd).
 * Returns Risk Tier 1, 2, 3, or 4 (blocked).
 */
function checkFilePath(
  targetPath,
  action = 'read',
  { userHome = os.homedir(), neroHome = paths.NERO_HOME, permanent = false } = {},
) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { tier: 4, blocked: true, canonicalPath: null, reason: 'empty_path' };
  }
  const raw = targetPath.trim();
  if (raw.includes('\0')) {
    return { tier: 4, blocked: true, canonicalPath: null, reason: 'null_byte_in_path' };
  }
  // Reject UNC / Win32 device paths (\\server\share, \\.\, \\?\)
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    return { tier: 4, blocked: true, canonicalPath: null, reason: 'unc_or_device_path' };
  }
  // Reject NTFS Alternate Data Streams (colon after drive prefix `C:`)
  const withoutDrive = raw.replace(/^[A-Za-z]:/, '');
  if (withoutDrive.includes(':')) {
    return { tier: 4, blocked: true, canonicalPath: null, reason: 'ntfs_ads_blocked' };
  }

  const realHome = safeRealpath(userHome);
  const realNeroHome = safeRealpath(neroHome);
  const { lexical, canonical } = resolveCanonicalPath(raw, realHome);

  // Check BOTH lexical and canonical paths so neither symlink source nor target can bypass.
  const blockedReason =
    isSensitiveBlockedPath(lexical, realHome, realNeroHome, action) ||
    isSensitiveBlockedPath(canonical, realHome, realNeroHome, action);

  if (blockedReason) {
    return { tier: 4, blocked: true, canonicalPath: canonical, reason: blockedReason };
  }

  if (!isSubpathOrSame(canonical, realHome)) {
    return { tier: 3, blocked: false, canonicalPath: canonical, reason: 'outside_user_home' };
  }

  const act = String(action || 'read').toLowerCase();
  if (act === 'read' || act === 'search' || act === 'list') {
    return { tier: 1, blocked: false, canonicalPath: canonical, reason: 'inside_home_readonly' };
  }
  if ((act === 'delete' && permanent) || act === 'delete_permanent') {
    return { tier: 3, blocked: false, canonicalPath: canonical, reason: 'permanent_delete' };
  }
  return { tier: 2, blocked: false, canonicalPath: canonical, reason: 'inside_home_mutating' };
}

function checkFileOpsTier(args = {}, opts = {}) {
  const action = String(args.action || 'read').toLowerCase();
  const primary = checkFilePath(args.path, action, { ...opts, permanent: Boolean(args.permanent) });
  if (primary.blocked) return primary;

  if ((action === 'move' || action === 'copy') && args.target !== undefined) {
    const dest = checkFilePath(args.target, 'write', opts);
    if (dest.blocked) return dest;
    return {
      tier: Math.max(primary.tier, dest.tier),
      blocked: false,
      canonicalPath: primary.canonicalPath,
      targetCanonicalPath: dest.canonicalPath,
      reason: dest.tier > primary.tier ? dest.reason : primary.reason,
    };
  }

  return primary;
}

// ---- Allow-Rule Pattern Matching (safe glob `*`, never untrusted RegExp) ----

function canonicalizeArgsForRule(args) {
  if (!args || typeof args !== 'object') return '';
  const keys = Object.keys(args).sort();
  const sorted = {};
  for (const k of keys) sorted[k] = args[k];
  return JSON.stringify(sorted);
}

function wildcardMatch(pattern, text) {
  const pat = String(pattern ?? '').trim();
  if (pat === '*') return true;
  if (!pat) return false;
  // Split on `*` and verify ordered literal segments (case-insensitive, zero regex backtracking).
  const parts = pat.toLowerCase().split('*');
  const hay = String(text ?? '').toLowerCase();
  if (parts.length === 1) return hay === parts[0];

  let pos = 0;
  if (parts[0] !== '') {
    if (!hay.startsWith(parts[0])) return false;
    pos = parts[0].length;
  }
  const last = parts[parts.length - 1];
  const endLimit = last !== '' ? hay.length - last.length : hay.length;
  if (endLimit < pos) return false;
  if (last !== '' && !hay.endsWith(last)) return false;

  for (let i = 1; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (!seg) continue;
    const found = hay.indexOf(seg, pos);
    if (found === -1 || found + seg.length > endLimit) return false;
    pos = found + seg.length;
  }
  return true;
}

function killProcessTree(pid, signal = 'SIGKILL') {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 2000);
    timer.unref?.();
    try {
      treeKill(pid, signal, (err) => {
        clearTimeout(timer);
        finish(!err);
      });
    } catch {
      clearTimeout(timer);
      finish(false);
    }
  });
}

function makeGateError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Create the permission gate instance.
 */
function createGate({
  db = null,
  getConfig = () => knowledge.getConfigStore().getConfig(),
  emit = () => {},
  hasUiClient = () => false,
  isScreenShareActive = () => Boolean(getConfig()?.screen_share?.enabled),
  logger = null,
  userHome = os.homedir(),
  neroHome = paths.NERO_HOME,
  confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
  r3MinDelayMs = DEFAULT_R3_MIN_DELAY_MS,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
  killTreeFn = killProcessTree,
  onEmergencyStop = null,
} = {}) {
  const log = logger || getLogger().child('gate');

  /** id -> { id, nonce, tool, args, tier, tainted, createdAt, expiresAt, timer, resolve, reject, cleanup } */
  const pendingConfirmations = new Map();

  /** ChildProcess -> { proc, pid, label, trackedAt } */
  const trackedProcesses = new Map();

  /** toolName -> { callId, atMs } for 30s `retry_of` linkage */
  const recentFailures = new Map();

  let turnTainted = false;

  // ---- Turn Taint Management ----

  function taintTurn(source = 'untrusted') {
    turnTainted = true;
    log.debug(`turn tainted by ${source}`);
  }

  function resetTurnTaint() {
    turnTainted = false;
  }

  function isTurnTainted(ctx = {}) {
    return Boolean(ctx?.tainted || turnTainted || ctx?.origin === 'webhook' || isScreenShareActive());
  }

  // ---- Allow Rules (`allow_rules` table, R2 untainted only) ----

  function listAllowRules({ includeRevoked = false } = {}) {
    if (!db || typeof db.prepare !== 'function') return [];
    const sql = includeRevoked
      ? 'SELECT id, tool, arg_pattern, created_at, revoked_at FROM allow_rules ORDER BY id DESC'
      : 'SELECT id, tool, arg_pattern, created_at, revoked_at FROM allow_rules WHERE revoked_at IS NULL ORDER BY id DESC';
    return db.prepare(sql).all();
  }

  function addAllowRule({ tool, argPattern = '*' } = {}) {
    if (!db || typeof db.prepare !== 'function') {
      throw makeGateError('DB_UNAVAILABLE', 'Database required for allow_rules');
    }
    const toolName = String(tool ?? '').trim();
    if (!toolName || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(toolName)) {
      throw makeGateError('INVALID_RULE', `Invalid tool name: ${toolName}`);
    }
    const pattern = String(argPattern ?? '*').trim() || '*';
    if (pattern.length > 500) {
      throw makeGateError('INVALID_RULE', 'arg_pattern exceeds 500 chars');
    }
    const createdAt = new Date(now()).toISOString();
    const info = db
      .prepare('INSERT INTO allow_rules (tool, arg_pattern, created_at, revoked_at) VALUES (?, ?, ?, NULL)')
      .run(toolName, pattern, createdAt);
    return {
      id: Number(info.lastInsertRowid),
      tool: toolName,
      arg_pattern: pattern,
      created_at: createdAt,
      revoked_at: null,
    };
  }

  function revokeAllowRule(id) {
    if (!db || typeof db.prepare !== 'function') return false;
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return false;
    const revokedAt = new Date(now()).toISOString();
    const info = db
      .prepare('UPDATE allow_rules SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(revokedAt, numId);
    return info.changes > 0;
  }

  function matchAllowRule(toolName, args) {
    if (!db || typeof db.prepare !== 'function') return null;
    const rows = db
      .prepare('SELECT id, tool, arg_pattern FROM allow_rules WHERE tool = ? AND revoked_at IS NULL')
      .all(toolName);
    if (rows.length === 0) return null;
    const serialized = canonicalizeArgsForRule(args);
    for (const row of rows) {
      if (wildcardMatch(row.arg_pattern, serialized)) return row;
    }
    return null;
  }

  // ---- Retry Trace Tracking (`retry_of` within 30s) ----

  function checkRetryOf(toolName) {
    const prev = recentFailures.get(toolName);
    if (!prev) return null;
    if (now() - prev.atMs > RETRY_WINDOW_MS) {
      recentFailures.delete(toolName);
      return null;
    }
    return prev.callId;
  }

  function recordOutcome(toolName, callId, succeeded) {
    if (succeeded) {
      recentFailures.delete(toolName);
    } else if (toolName && callId) {
      recentFailures.set(toolName, { callId, atMs: now() });
    }
  }

  // ---- Child Process Tracking & Tree-Kill ----

  function track(proc, label = 'child') {
    if (!proc || typeof proc !== 'object') return proc;
    const entry = {
      proc,
      pid: proc.pid ?? null,
      label: String(label),
      trackedAt: now(),
    };
    trackedProcesses.set(proc, entry);
    const remove = () => trackedProcesses.delete(proc);
    proc.once?.('exit', remove);
    proc.once?.('close', remove);
    proc.once?.('error', remove);
    return proc;
  }

  async function killTrackedProcesses() {
    const entries = [...trackedProcesses.values()];
    trackedProcesses.clear();
    const kills = entries.map(async ({ proc, pid }) => {
      try {
        if (pid) await killTreeFn(pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
      try {
        proc.kill?.('SIGKILL');
      } catch {
        /* ignore */
      }
    });
    await Promise.allSettled(kills);
    return entries.length;
  }

  // ---- UI Nonce Confirmation Lifecycle ----

  function requestConfirmation({ tool, args, argsSummary, tier, origin, tainted, reason, signal }) {
    if (!hasUiClient()) {
      throw makeGateError('GATE_DENIED', 'no_ui_client', {
        decision: 'denied',
        effectiveTier: tier,
      });
    }

    const id = crypto.randomUUID();
    const nonce = crypto.randomBytes(16).toString('hex');
    const createdAt = now();
    const expiresAt = createdAt + confirmTimeoutMs;

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!pendingConfirmations.has(id)) return;
        pendingConfirmations.delete(id);
        clearTimer(timer);
        emit('confirm_resolved', { id, decision: 'aborted' });
        reject(
          makeGateError('ABORTED', 'confirmation_aborted', {
            name: 'AbortError',
            decision: 'rejected',
            effectiveTier: tier,
          }),
        );
      };

      const timer = setTimer(() => {
        if (!pendingConfirmations.has(id)) return;
        pendingConfirmations.delete(id);
        if (signal) signal.removeEventListener?.('abort', onAbort);
        emit('confirm_resolved', { id, decision: 'timeout' });
        reject(
          makeGateError('TIMEOUT', 'confirmation_timeout', {
            decision: 'timeout',
            effectiveTier: tier,
          }),
        );
      }, confirmTimeoutMs);
      timer?.unref?.();

      if (signal) {
        if (signal.aborted) {
          clearTimer(timer);
          reject(
            makeGateError('ABORTED', 'confirmation_aborted', {
              name: 'AbortError',
              decision: 'rejected',
              effectiveTier: tier,
            }),
          );
          return;
        }
        signal.addEventListener?.('abort', onAbort, { once: true });
      }

      const cleanup = () => {
        clearTimer(timer);
        if (signal) signal.removeEventListener?.('abort', onAbort);
      };

      pendingConfirmations.set(id, {
        id,
        nonce,
        tool: tool.name,
        args,
        tier,
        origin,
        tainted,
        createdAt,
        expiresAt,
        cleanup,
        resolve,
        reject,
      });

      emit('confirm_request', {
        id,
        nonce,
        tool: tool.name,
        argsSummary: argsSummary || '',
        fullArgs: redactDeep(args),
        tier,
        origin,
        tainted,
        reason: reason || `tier_r${tier}`,
        expiresAt,
      });
    });
  }

  /**
   * Resolve a pending confirmation ONLY from a UI `confirm_response` WS frame.
   */
  function resolveConfirmation({ id, nonce, decision, allowRule = false } = {}) {
    const entry = pendingConfirmations.get(id);
    if (!entry) return { ok: false, reason: 'not_found_or_used' };

    if (!nonce || !safeEqual(String(nonce), entry.nonce)) {
      return { ok: false, reason: 'invalid_nonce' };
    }

    if (decision === 'approve' && entry.tier === 3) {
      const elapsed = now() - entry.createdAt;
      if (elapsed < r3MinDelayMs) {
        return { ok: false, reason: 'r3_delay_not_elapsed', remainingMs: r3MinDelayMs - elapsed };
      }
    }

    // Consume single-use nonce immediately.
    pendingConfirmations.delete(id);
    entry.cleanup();

    if (decision === 'approve') {
      let createdRule = null;
      if (allowRule === true && entry.tier === 2 && !entry.tainted && db) {
        try {
          createdRule = addAllowRule({
            tool: entry.tool,
            argPattern: canonicalizeArgsForRule(entry.args) || '*',
          });
        } catch (err) {
          log.warn(`failed to persist allow_rule for ${entry.tool}: ${err.message}`);
        }
      }
      emit('confirm_resolved', { id, decision: 'approved' });
      entry.resolve({ decision: 'approved', effectiveTier: entry.tier, allowRule: createdRule });
      return { ok: true, decision: 'approved', allowRule: createdRule };
    }

    emit('confirm_resolved', { id, decision: 'rejected' });
    entry.reject(
      makeGateError('GATE_REJECTED', 'user_rejected', {
        decision: 'rejected',
        effectiveTier: entry.tier,
      }),
    );
    return { ok: true, decision: 'rejected' };
  }

  function abortPendingConfirmations() {
    const entries = [...pendingConfirmations.values()];
    pendingConfirmations.clear();
    for (const entry of entries) {
      entry.cleanup();
      emit('confirm_resolved', { id: entry.id, decision: 'aborted' });
      entry.reject(
        makeGateError('ABORTED', 'emergency_stop', {
          name: 'AbortError',
          decision: 'rejected',
          effectiveTier: entry.tier,
        }),
      );
    }
    return entries.length;
  }

  // ---- Tier Classification & Gate Check Pipeline ----

  function computeBaselineTier(tool, declaredTier, args) {
    let tier = Number(declaredTier);
    if (![1, 2, 3, 4].includes(tier)) tier = 2;
    let reason = `tier_r${tier}`;

    // Gate may ONLY raise baseline tiers, never lower them (INTERFACES.md §4).
    if (tool.name === 'system_exec') {
      const cmdVerdict = classifyCommand(args?.command);
      if (cmdVerdict.tier > tier) {
        tier = cmdVerdict.tier;
        reason = cmdVerdict.reason;
      }
      if (args?.cwd) {
        const cwdVerdict = checkFilePath(args.cwd, 'read', { userHome, neroHome });
        if (cwdVerdict.tier > tier) {
          tier = cwdVerdict.tier;
          reason = cwdVerdict.reason;
        }
      }
    } else if (tool.name === 'file_ops') {
      const pathVerdict = checkFileOpsTier(args, { userHome, neroHome });
      if (pathVerdict.tier > tier) {
        tier = pathVerdict.tier;
        reason = pathVerdict.reason;
      }
    } else if (tool.name.startsWith('mcp:')) {
      if (tier < 2) {
        tier = 2;
        reason = 'mcp_minimum_r2';
      }
    } else if (tool.isSkill) {
      if (tier < 2) {
        tier = 2;
        reason = 'skill_minimum_r2';
      }
    }

    return { tier, reason };
  }

  function computeEffectiveTier(tool, declaredTier, args, ctx = {}) {
    const base = computeBaselineTier(tool, declaredTier, args);
    const tainted = isTurnTainted(ctx);
    if (ctx && typeof ctx === 'object' && tainted) {
      ctx.tainted = true;
    }

    if (base.tier >= 4) {
      return { tier: 4, tainted, reason: base.reason };
    }

    let effectiveTier = base.tier;
    let reason = base.reason;

    // Taint rule (INTERFACES.md §4): non-read-only tools (and all MCP tools) escalate by 1 tier.
    if (tainted && (!tool.readOnly || tool.name.startsWith('mcp:'))) {
      if (effectiveTier === 1) {
        effectiveTier = 2;
        reason = `${reason}+tainted_r1_to_r2`;
      } else if (effectiveTier === 2) {
        effectiveTier = 3;
        reason = `${reason}+tainted_r2_to_r3`;
      }
    }

    return { tier: effectiveTier, tainted, reason };
  }

  /**
   * Full gate evaluation pipeline called by `tools.execute()`.
   */
  async function check(tool, declaredTier, args = {}, ctx = {}) {
    const { tier: effectiveTier, tainted, reason } = computeEffectiveTier(tool, declaredTier, args, ctx);
    const argsSummary = redactSensitive(JSON.stringify(args ?? {})).slice(0, 200);
    const origin = ctx.origin || 'user';

    // Tier 4 (R4) = Hard Blocked (sensitive paths, bad schemes, etc.) — never confirmable.
    if (effectiveTier >= 4) {
      throw makeGateError('GATE_BLOCKED', `blocked:${reason}`, {
        decision: 'denied',
        effectiveTier: 4,
      });
    }

    // Autonomy Mode matrix applies to `trigger` and `webhook` origins (INTERFACES.md §4).
    const isAutonomousOrigin = origin === 'trigger' || origin === 'webhook';
    if (isAutonomousOrigin) {
      const mode = getConfig()?.autonomy?.mode || 'assisted';
      if (mode === 'passive') {
        emit('suggestion', {
          id: crypto.randomUUID(),
          kind: 'routine',
          text: `Suggested ${tool.name} (${argsSummary || 'no args'})`,
          actions: ['dismiss'],
        });
        throw makeGateError('GATE_DENIED', 'passive_mode_suggest_only', {
          decision: 'denied',
          effectiveTier,
        });
      }

      if (effectiveTier === 1) {
        return { decision: 'auto', effectiveTier, tainted, toast: mode === 'assisted' };
      }

      // In `autonomous` mode (and ONLY when untainted & R2), check user-created allow_rules.
      if (mode === 'autonomous' && effectiveTier === 2 && !tainted) {
        const matched = matchAllowRule(tool.name, args);
        if (matched) {
          return { decision: 'auto', effectiveTier, tainted, allowRuleId: matched.id };
        }
      }

      return requestConfirmation({
        tool,
        args,
        argsSummary,
        tier: effectiveTier,
        origin,
        tainted,
        reason,
        signal: ctx.signal,
      });
    }

    // User-initiated (or local skill) calls follow tiers directly.
    if (effectiveTier === 1) {
      return { decision: 'auto', effectiveTier, tainted };
    }

    if (effectiveTier === 2 && !tainted) {
      const matched = matchAllowRule(tool.name, args);
      if (matched) {
        return { decision: 'auto', effectiveTier, tainted, allowRuleId: matched.id };
      }
    }

    return requestConfirmation({
      tool,
      args,
      argsSummary,
      tier: effectiveTier,
      origin,
      tainted,
      reason,
      signal: ctx.signal,
    });
  }

  /**
   * Gate-level emergency stop (kills tracked child processes, aborts pending
   * confirmations, resets taint, and delegates full 9-step sequence if wired).
   */
  async function emergencyStop(reason = 'emergency_stop') {
    const killed = await killTrackedProcesses();
    const aborted = abortPendingConfirmations();
    resetTurnTaint();
    if (typeof onEmergencyStop === 'function') {
      await onEmergencyStop(reason, { killed, aborted });
    }
    return { killed, aborted };
  }

  return {
    check,
    computeEffectiveTier,
    resolveConfirmation,
    abortPendingConfirmations,
    hasPendingConfirmations: () => pendingConfirmations.size > 0,
    getPendingConfirmations: () =>
      [...pendingConfirmations.values()].map((e) => ({
        id: e.id,
        tool: e.tool,
        tier: e.tier,
        origin: e.origin,
        tainted: e.tainted,
        expiresAt: e.expiresAt,
      })),
    taintTurn,
    resetTurnTaint,
    isTurnTainted,
    listAllowRules,
    addAllowRule,
    revokeAllowRule,
    matchAllowRule,
    checkRetryOf,
    recordOutcome,
    track,
    trackedCount: () => trackedProcesses.size,
    killTrackedProcesses,
    emergencyStop,
  };
}

module.exports = {
  DEFAULT_CONFIRM_TIMEOUT_MS,
  DEFAULT_R3_MIN_DELAY_MS,
  RETRY_WINDOW_MS,
  classifyCommand,
  checkFilePath,
  checkFileOpsTier,
  resolveCanonicalPath,
  wildcardMatch,
  canonicalizeArgsForRule,
  killProcessTree,
  createGate,
};
