/**
 * NERO floating UI controller (Session 4).
 *
 * Wires the browser UI to the Session 1–3 server contracts:
 * - WS JSON events exactly as `INTERFACES.md` §2, binary PCM16 framing §3;
 * - session-token REST calls for settings, memories, proposals, persona,
 *   triggers, skills and MCP;
 * - browser-only 16 kHz capture (AudioWorklet) and 24 kHz playback;
 * - Tauri window choreography with a graceful browser fallback.
 *
 * No model IDs, ports or secrets are hardcoded here: every value comes from the
 * server's `/api/settings` response.
 */

import { renderMarkdown } from './markdown.mjs';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const SESSION_TOKEN = window.__NERO_SESSION__;
const TAURI = Boolean(window.__TAURI__ && window.__TAURI__.core);
if (TAURI) document.documentElement.classList.add('tauri');

const BUBBLE_SIZE = { width: 112, height: 112 };
const DRAWER_SIZE = { width: 420, height: 700 };
const MODAL_SIZE = { width: 580, height: 820 };
const MAX_UI_TEXT_LENGTH = 32_000;

const app = $('#app');
const drawer = $('#drawer');
const bubble = $('#bubble');
const feed = $('#feed');
const suggestionList = $('#suggestion-list');
const confirmLayer = $('#confirm-layer');
const toastLayer = $('#toast-layer');
const textInput = $('#text-input');
const settingsModal = $('#settings-modal');
const onboardingModal = $('#onboarding');
let activeModal = null;
let modalReturnFocus = null;

const ui = {
  socket: null,
  reconnectTimer: null,
  authRecoveryStarted: false,
  config: null,
  apiKeys: [],
  secrets: {},
  mode: 'onboarding',
  runtime: {},
  silent: false,
  autonomy: 'assisted',
  interactionMode: 'focus',
  modeSource: 'auto',
  serverState: 'idle',
  screen: { enabled: false, streaming: false, paused: null },
  listenMode: 'ptt',
  micActive: false,
  muted: false,
  pttServer: false,
  pttServerMode: null,
  pttLocal: false,
  dictateHeld: false,
  dictateFrames: 0,
  messages: [],
  toolPills: new Map(),
  confirmations: new Map(),
  suggestions: new Map(),
  keyRows: [],
  onboarding: { step: 1, validated: new Map(), skipped: false },
  activeTab: 'general',
  editingMcpId: null,
  telemetryRefreshTimer: null,
  memorySearchTimer: null,
  memoryLoadId: 0,
};

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */

function toast(message, isError = false) {
  const el = document.createElement('div');
  el.className = `toast${isError ? ' is-error' : ''}`;
  el.textContent = String(message);
  toastLayer.append(el);
  setTimeout(() => el.remove(), 4200);
}

function setStatus(el, message, kind = '') {
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('is-ok', kind === 'ok');
  el.classList.toggle('is-error', kind === 'error');
}

function capitalize(value) {
  const text = String(value || '');
  return text ? text[0].toUpperCase() + text.slice(1) : '';
}

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function pretty(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function api(path, { method = 'GET', body = null } = {}) {
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    headers: {
      'X-Nero-Session': SESSION_TOKEN,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!response.ok) {
    const error = new Error((json && (json.error || json.message)) || `HTTP ${response.status}`);
    error.status = response.status;
    error.details = json;
    throw error;
  }
  return json;
}

function showLoadError(container, message, { tag = 'li' } = {}) {
  const note = document.createElement(tag);
  note.className = 'empty-note';
  note.textContent = message;
  container.replaceChildren(note);
}

async function runUiAction(action, after) {
  try {
    await action();
    if (after) await after();
    return true;
  } catch (error) {
    toast(error.message, true);
    return false;
  }
}

function send(type, payload = {}) {
  if (!ui.socket || ui.socket.readyState !== WebSocket.OPEN) {
    toast('Not connected to the Nero server yet.', true);
    return false;
  }
  ui.socket.send(JSON.stringify({ type, ...payload }));
  return true;
}

function invoke(command, args = {}) {
  if (!TAURI) return Promise.resolve(null);
  return window.__TAURI__.core.invoke(command, args).catch(() => null);
}

async function applyWindowSize(size) {
  if (!TAURI) return;
  await invoke('nero_resize', { width: size.width, height: size.height });
}

/* ------------------------------------------------------------------ */
/* View choreography                                                  */
/* ------------------------------------------------------------------ */

async function openDrawer({ focus = false } = {}) {
  if (app.dataset.view === 'drawer') return;
  await applyWindowSize(DRAWER_SIZE);
  app.dataset.view = 'drawer';
  drawer.setAttribute('aria-hidden', 'false');
  bubble.setAttribute('aria-expanded', 'true');
  refreshRuntime().catch(() => {});
  if (focus) setTimeout(() => textInput.focus({ preventScroll: true }), 180);
}

function collapseDrawer() {
  if (app.dataset.view === 'bubble') return;
  app.dataset.view = 'bubble';
  drawer.setAttribute('aria-hidden', 'true');
  bubble.setAttribute('aria-expanded', 'false');
  if (!TAURI) return;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    applyWindowSize(BUBBLE_SIZE);
  };
  drawer.addEventListener('transitionend', finish, { once: true });
  setTimeout(finish, 320);
}

async function openModal(modal) {
  if (app.dataset.view !== 'drawer') {
    app.dataset.view = 'drawer';
    drawer.setAttribute('aria-hidden', 'false');
    bubble.setAttribute('aria-expanded', 'true');
  }
  await applyWindowSize(MODAL_SIZE);
  if (activeModal === modal && !modal.hidden) return;
  if (activeModal && activeModal !== modal) activeModal.hidden = true;
  if (!activeModal) modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  modal.hidden = false;
  app.inert = true;
  activeModal = modal;
  const first = modal.querySelector(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
  );
  first?.focus({ preventScroll: true });
}

async function closeModal(modal) {
  const returnFocus = activeModal === modal ? modalReturnFocus : null;
  modal.hidden = true;
  if (activeModal === modal) {
    activeModal = null;
    modalReturnFocus = null;
    app.inert = false;
  }
  await applyWindowSize(app.dataset.view === 'drawer' ? DRAWER_SIZE : BUBBLE_SIZE);
  if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
}

/* ------------------------------------------------------------------ */
/* Runtime state rendering                                            */
/* ------------------------------------------------------------------ */

const STATE_LABELS = {
  idle: 'Idle',
  listening: 'Listening',
  dictating: 'Dictating',
  thinking: 'Thinking',
  talking: 'Talking',
  reconnecting: 'Reconnecting',
  hibernating: 'Hibernating',
  offline: 'Offline',
};

function setServerState(next, reason) {
  const state = STATE_LABELS[next] ? next : 'idle';
  ui.serverState = state;
  app.dataset.state = state;
  $('#state-label').textContent = STATE_LABELS[state];
  $('#bubble-state-label').textContent = STATE_LABELS[state];
  if (state !== 'talking') flushAudio();
  if (reason === 'emergency_stop') {
    ui.pttServer = false;
    ui.pttServerMode = null;
    ui.dictateHeld = false;
    ui.pttLocal = false;
    ui.muted = true;
    updateMicUI();
    flushAudio();
    toast('Emergency Stop complete.');
  }
}

function setSilent(enabled) {
  ui.silent = Boolean(enabled);
  const toggle = $('#btn-silent-toggle');
  toggle.setAttribute('aria-pressed', String(ui.silent));
  $('.toggle-text', toggle).textContent = ui.silent ? 'Silent on' : 'Silent';
  $('#silent-badge').hidden = !ui.silent;
  if (ui.silent) flushAudio();
}

function setAutonomy(mode) {
  if (!['passive', 'assisted', 'autonomous'].includes(mode)) return;
  ui.autonomy = mode;
  $$('#autonomy-modes .seg-btn').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.autonomy === mode));
  $('#autonomy-text').textContent = capitalize(mode);
}

function setInteractionMode(mode, source) {
  ui.interactionMode = mode === 'focus' ? 'focus' : 'casual';
  ui.modeSource = source === 'manual' ? 'manual' : 'auto';
  $('#mode-badge').textContent = `${capitalize(ui.interactionMode)}${ui.modeSource === 'manual' ? ' · manual' : ''}`;
}

function setScreenShare(screen) {
  ui.screen = {
    enabled: Boolean(screen.enabled),
    streaming: Boolean(screen.streaming),
    paused: screen.paused || null,
  };
  const badge = $('#privacy-badge');
  const text = $('#privacy-text');
  const button = $('#btn-screen');
  button.setAttribute('aria-pressed', String(ui.screen.enabled));

  badge.hidden = !ui.screen.enabled;
  badge.classList.remove('is-paused');
  if (!ui.screen.enabled) {
    badge.textContent = 'rec';
    text.textContent = 'Screen share off';
    text.classList.remove('is-alert', 'is-on');
    return;
  }
  if (ui.screen.paused === 'privacy') {
    badge.textContent = 'paused';
    badge.classList.add('is-paused');
    text.textContent = 'Screen paused (privacy)';
    text.classList.add('is-alert');
    text.classList.remove('is-on');
  } else if (ui.screen.streaming) {
    badge.textContent = 'rec';
    text.textContent = 'Screen streaming';
    text.classList.add('is-alert');
    text.classList.remove('is-on');
  } else {
    badge.textContent = 'on';
    badge.classList.add('is-paused');
    text.textContent = 'Screen sharing idle';
    text.classList.add('is-on');
    text.classList.remove('is-alert');
  }
}

function setListenMode(mode) {
  if (!['ptt', 'open_mic', 'dictate'].includes(mode)) return;
  ui.listenMode = mode;
  $$('#listen-modes .seg-btn').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.listen === mode));
  $('#listen-text').textContent = mode === 'open_mic' ? 'Open mic' : mode === 'dictate' ? 'Dictate' : 'PTT';
}

function updateMicUI() {
  const live = ui.micActive && !ui.muted;
  $('#btn-mic').setAttribute('aria-pressed', String(live));
  $('#mic-label').textContent = !ui.micActive ? 'Mic off' : ui.muted ? 'Muted' : 'Mic live';
  const chip = $('#mic-text');
  chip.textContent = !ui.micActive ? 'Mic off' : ui.muted ? 'Muted' : 'Mic live';
  chip.classList.toggle('is-on', live);
  chip.classList.toggle('is-alert', ui.micActive && ui.muted);
}

function setRms(rms) {
  const value = Math.max(0, Math.min(1, Number(rms) || 0));
  ui.lastRms = value;
  const scale = Math.min(1.35, 1 + value * 7);
  app.style.setProperty('--rms-scale', scale.toFixed(3));
  const width = `${Math.min(100, Math.sqrt(value) * 190)}%`;
  for (const el of [$('#meter-fill'), $('#ob-meter-fill')]) {
    if (el) el.style.width = width;
  }
}

function updateMeterThreshold() {
  const sensitivity = num(ui.config?.audio?.mic_sensitivity, 0.02);
  const ratio = Math.log(sensitivity / 0.001) / Math.log(150);
  const percent = `${Math.min(98, Math.max(2, ratio * 100))}%`;
  for (const el of [$('#meter-threshold'), $('#ob-meter-threshold')]) {
    if (el) el.style.left = percent;
  }
}

function setConnection(label, kind) {
  const chip = $('#conn-chip');
  chip.textContent = label;
  chip.classList.toggle('is-live', kind === 'live');
  chip.classList.toggle('is-down', kind === 'down');
}

/* ------------------------------------------------------------------ */
/* REST snapshot                                                     */
/* ------------------------------------------------------------------ */

async function refreshRuntime() {
  try {
    const settings = await api('/api/settings');
    applySettings(settings);
  } catch (error) {
    if (error.status === 401) setConnection('token error', 'down');
  }
}

function applySettings(settings) {
  if (!settings) return;
  ui.config = settings.config || ui.config;
  ui.apiKeys = settings.api_keys || [];
  ui.secrets = settings.secrets || {};
  ui.mode = settings.mode || 'onboarding';
  ui.runtime = settings.runtime || {};

  $('#assistant-name').textContent = ui.config?.assistant?.name || 'Nero';
  document.title = `${ui.config?.assistant?.name || 'Nero'} — floating assistant`;

  if (ui.runtime.state) setServerState(ui.runtime.state);
  setSilent(Boolean(ui.runtime.silent_mode ?? ui.config?.live?.silent_mode));
  setAutonomy(ui.runtime.autonomy || ui.config?.autonomy?.mode || 'assisted');
  setInteractionMode(ui.runtime.mode || 'focus', ui.runtime.mode_source || 'auto');
  setListenMode(ui.runtime.listen_mode || ui.config?.live?.listen_mode || 'ptt');
  setScreenShare(ui.runtime.screen_share || { enabled: Boolean(ui.config?.screen_share?.enabled), streaming: false });
  ui.muted = Boolean(ui.runtime.muted);
  updateMicUI();
  updateMeterThreshold();
  if (settingsModal.hidden === false && ui.activeTab === 'general') fillGeneralForm();
}

/* ------------------------------------------------------------------ */
/* WebSocket                                                         */
/* ------------------------------------------------------------------ */

function recoverSession() {
  if (ui.authRecoveryStarted) return;
  ui.authRecoveryStarted = true;
  if (ui.reconnectTimer) {
    clearTimeout(ui.reconnectTimer);
    ui.reconnectTimer = null;
  }
  setConnection('refreshing', 'down');
  setServerState('offline');
  location.reload();
}

function connect() {
  if (ui.reconnectTimer) {
    clearTimeout(ui.reconnectTimer);
    ui.reconnectTimer = null;
  }
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${scheme}://${location.host}/ws`);
  socket.binaryType = 'arraybuffer';
  ui.socket = socket;

  socket.addEventListener('open', () => {
    setConnection('handshake', 'live');
    socket.send(JSON.stringify({ type: 'hello', session: SESSION_TOKEN, clientVersion: '4.0.0' }));
  });

  socket.addEventListener('message', (event) => {
    if (event.data instanceof ArrayBuffer) {
      handleBinaryFrame(event.data);
      return;
    }
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    handleEvent(message);
  });

  socket.addEventListener('close', (event) => {
    if (event.code === 4401) {
      recoverSession();
      return;
    }
    setConnection('offline', 'down');
    setServerState('offline');
    if (ui.reconnectTimer) return;
    ui.reconnectTimer = setTimeout(() => {
      ui.reconnectTimer = null;
      connect();
    }, 2000);
  });

  socket.addEventListener('error', () => setConnection('offline', 'down'));
}

function handleEvent(message) {
  switch (message.type) {
    case 'state':
      setServerState(message.state, message.reason);
      if (message.reason !== 'emergency_stop') setConnection('online', 'live');
      break;
    case 'mode':
      setInteractionMode(message.mode, message.source);
      break;
    case 'silent_mode':
      setSilent(message.enabled);
      break;
    case 'autonomy':
      setAutonomy(message.mode);
      break;
    case 'transcript':
      upsertTranscript(message);
      break;
    case 'stream_chunk':
      upsertStreamChunk(message);
      break;
    case 'tool_start':
      addToolPill(message);
      break;
    case 'tool_end':
      finishToolPill(message);
      break;
    case 'confirm_request':
      showConfirmation(message);
      break;
    case 'confirm_resolved':
      resolveConfirmationCard(message);
      break;
    case 'screen_share':
      setScreenShare(message);
      break;
    case 'ptt':
      handlePtt(message);
      break;
    case 'suggestion':
      showSuggestion(message);
      break;
    case 'telemetry_update':
      scheduleTelemetryRefresh();
      break;
    case 'config_changed':
      refreshRuntime().catch(() => {});
      if (!settingsModal.hidden) loadTab(ui.activeTab);
      break;
    case 'skills_changed':
      if (!settingsModal.hidden && ui.activeTab === 'skills') loadSkillsAndMcp();
      break;
    case 'error':
      if (message.code === 'unauthorized') {
        recoverSession();
        break;
      }
      toast(message.message || message.code || 'Server error', true);
      addSystemLine(`${message.code}: ${message.message}`, true);
      break;
    default:
      break;
  }
}

function handlePtt({ down, mode }) {
  const kind = mode === 'dictate' ? 'dictate' : 'ptt';
  ui.pttServer = Boolean(down);
  ui.pttServerMode = down ? kind : null;
  if (down) {
    ensureCapture()
      .then((ok) => {
        if (!ok) toast('Microphone is not available. Enable it in the drawer.', true);
      })
      .catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Feed                                                              */
/* ------------------------------------------------------------------ */

function addSystemLine(text, isError = false) {
  const li = document.createElement('li');
  li.className = `system-line${isError ? ' is-error' : ''}`;
  li.textContent = text;
  feed.append(li);
  scrollFeed();
}

function scrollFeed() {
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
  if (nearBottom) feed.scrollTop = feed.scrollHeight;
}

function messageElement(id, role) {
  const li = document.createElement('li');
  li.className = `msg msg--${role}`;
  const body = document.createElement('div');
  body.className = 'msg-bubble';
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  li.append(body, meta);
  feed.append(li);
  return { li, body, meta };
}

function upsertTranscript({ id, role, text, final, timelineId, provider, model }) {
  let entry = ui.messages.find((item) => item.id === id);
  if (!entry) {
    const nodes = messageElement(id, role);
    entry = { id, role, text: '', final: false, timelineId: null, nodes };
    ui.messages.push(entry);
  }
  entry.text = text;
  entry.final = Boolean(final);
  if (timelineId) entry.timelineId = timelineId;
  entry.nodes.body.innerHTML = renderMarkdown(text || '');
  const metaParts = [];
  if (role === 'dictation') metaParts.push('dictation');
  if (provider) metaParts.push(provider);
  if (model) metaParts.push(model);
  if (!final) metaParts.push('streaming…');
  entry.nodes.meta.textContent = metaParts.join(' · ');

  if (final && timelineId && role === 'user') {
    const rewind = document.createElement('button');
    rewind.type = 'button';
    rewind.className = 'link-btn';
    rewind.textContent = 'Rewind';
    rewind.title = 'Delete this turn and later, then edit your message';
    rewind.addEventListener('click', () => rewindTo(entry.id));
    entry.nodes.meta.append(rewind);
  }
  scrollFeed();
}

async function loadTimeline() {
  const data = await api('/api/timeline?limit=50');
  for (const row of data.timeline || []) {
    if (!row || !['user', 'assistant'].includes(row.role)) continue;
    upsertTranscript({
      id: `timeline:${row.id}`,
      role: row.role,
      text: String(row.text || ''),
      final: true,
      timelineId: row.id,
      provider: row.meta?.provider,
      model: row.meta?.model,
    });
  }
}

function upsertStreamChunk({ id, text, done, provider, model }) {
  let entry = ui.messages.find((item) => item.id === `stream:${id}`);
  if (!entry) {
    const nodes = messageElement(id, 'assistant');
    entry = { id: `stream:${id}`, role: 'assistant', text: '', final: false, timelineId: null, nodes, prefix: '' };
    ui.messages.push(entry);
  }
  const chunk = String(text || '');
  // Gemini deltas and OpenAI deltas are both incremental.
  entry.text += chunk;
  entry.final = Boolean(done);
  entry.nodes.body.innerHTML = renderMarkdown(entry.text);
  const meta = [provider, model].filter(Boolean);
  if (!done) meta.push('streaming…');
  entry.nodes.meta.textContent = meta.join(' · ');
  scrollFeed();
}

function rewindTo(id) {
  const index = ui.messages.findIndex((item) => item.id === id);
  if (index < 0) return;
  const message = ui.messages[index];
  if (!message.timelineId) return;
  send('rewind_timeline', { fromId: message.timelineId });
  for (const item of ui.messages.slice(index)) item.nodes.li.remove();
  ui.messages = ui.messages.slice(0, index);
  textInput.value = message.text;
  textInput.focus();
  toast('Timeline rewound. Edit your message and send again.');
}

function addToolPill({ callId, tool, argsSummary, tier, origin }) {
  const li = document.createElement('li');
  li.className = 'tool-pill';
  const spinner = document.createElement('span');
  spinner.className = 'spinner';
  const label = document.createElement('span');
  label.textContent = tool;
  const tierEl = document.createElement('span');
  tierEl.className = 'tier';
  tierEl.textContent = `R${tier}`;
  const meta = document.createElement('span');
  meta.textContent = `${origin}${argsSummary ? ` · ${argsSummary}` : ''}`;
  li.append(spinner, label, tierEl, meta);
  feed.append(li);
  ui.toolPills.set(callId, li);
  scrollFeed();
}

function finishToolPill({ callId, status, durationMs, error }) {
  const li = ui.toolPills.get(callId);
  if (!li) return;
  li.querySelector('.spinner')?.remove();
  li.classList.add(`is-${status}`);
  const meta = li.lastElementChild;
  const suffix = error ? ` · ${error}` : '';
  meta.textContent = `${status} · ${Math.round(durationMs)} ms${suffix}`;
  scrollFeed();
}

/* ------------------------------------------------------------------ */
/* Confirmation cards                                                */
/* ------------------------------------------------------------------ */

function syncConfirmationModalState() {
  const hasPending = ui.confirmations.size > 0;
  bubble.inert = hasPending;
  drawer.inert = hasPending;
  if (!hasPending && activeModal === null && textInput.isConnected) textInput.focus({ preventScroll: true });
}

function showConfirmation(request) {
  openDrawer().catch(() => {});
  if (!request || !request.id) return;
  const previous = ui.confirmations.get(request.id);
  if (previous) {
    if (previous.timer) clearInterval(previous.timer);
    if (previous.unlockTimer) clearTimeout(previous.unlockTimer);
    previous.element.remove();
    ui.confirmations.delete(request.id);
  }
  confirmLayer.classList.remove('is-empty');

  const tier = Number(request.tier) || 2;
  const card = document.createElement('div');
  card.className = `confirm-card tier-${tier}`;
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');

  const head = document.createElement('div');
  head.className = 'confirm-head';
  const tool = document.createElement('span');
  tool.className = 'confirm-tool';
  tool.id = `confirm-title-${request.id}`;
  tool.textContent = request.tool;
  card.setAttribute('aria-labelledby', tool.id);
  const tierBadge = document.createElement('span');
  tierBadge.className = `tier-badge tier-${tier}`;
  tierBadge.textContent = `R${tier}`;
  head.append(tool, tierBadge);

  const meta = document.createElement('div');
  meta.className = 'confirm-meta';
  meta.textContent = `origin: ${request.origin}${request.tainted ? ' · tainted turn' : ''}`;

  const args = document.createElement('pre');
  args.className = 'confirm-args';
  args.textContent = typeof request.fullArgs === 'string' ? request.fullArgs : pretty(request.fullArgs ?? {});

  const reason = document.createElement('div');
  reason.className = 'confirm-reason';
  reason.textContent = request.reason || '';

  const expiry = document.createElement('div');
  expiry.className = 'confirm-expiry';
  const expiryBar = document.createElement('span');
  expiry.append(expiryBar);

  const actions = document.createElement('div');
  actions.className = 'confirm-actions';

  const allowWrap = document.createElement('label');
  allowWrap.className = 'check';
  const allow = document.createElement('input');
  allow.type = 'checkbox';
  allowWrap.append(allow, document.createTextNode(' Always allow this R2 action'));
  const allowAllowed = tier === 2 && !request.tainted;
  allowWrap.hidden = !allowAllowed;

  const reject = document.createElement('button');
  reject.type = 'button';
  reject.textContent = 'Reject';
  const approve = document.createElement('button');
  approve.type = 'button';
  approve.className = `approve tier-${tier}`;
  approve.textContent = tier === 3 ? 'Approve (1s)' : 'Approve';

  actions.append(allowWrap, reject, approve);
  card.append(head, meta);
  if (request.tainted) {
    const warning = document.createElement('div');
    warning.className = 'taint-warning';
    warning.textContent =
      'This turn consumed untrusted content. The model cannot approve it; only this card can, and only if you are sure.';
    card.append(warning);
  }
  card.append(args, reason, expiry, actions);
  confirmLayer.append(card);

  const createdAt = Date.now();
  const expiresAt = num(request.expiresAt, Date.now() + 60_000);
  let r3Unlocked = tier !== 3;
  let unlockTimer = null;
  if (tier === 3) {
    approve.disabled = true;
    unlockTimer = setTimeout(() => {
      r3Unlocked = true;
      approve.disabled = false;
      approve.textContent = 'Approve';
    }, 1000);
  }

  const entry = { element: card, nonce: request.nonce, timer: null, unlockTimer };
  const cleanup = () => {
    if (entry.timer) clearInterval(entry.timer);
    if (entry.unlockTimer) clearTimeout(entry.unlockTimer);
    ui.confirmations.delete(request.id);
    card.remove();
    confirmLayer.classList.toggle('is-empty', confirmLayer.children.length === 0);
    syncConfirmationModalState();
  };

  entry.timer = setInterval(() => {
    const remaining = Math.max(0, expiresAt - Date.now());
    const total = Math.max(1, expiresAt - createdAt);
    expiryBar.style.width = `${Math.max(0, Math.min(100, (remaining / total) * 100))}%`;
    if (remaining <= 0) {
      cleanup();
      toast('Confirmation expired.', true);
    }
  }, 250);

  reject.addEventListener('click', () => {
    send('confirm_response', { id: request.id, nonce: request.nonce, decision: 'reject' });
    cleanup();
  });

  approve.addEventListener('click', () => {
    if (!r3Unlocked) return;
    send('confirm_response', {
      id: request.id,
      nonce: request.nonce,
      decision: 'approve',
      ...(allowAllowed && allow.checked ? { allowRule: true } : {}),
    });
    cleanup();
  });

  ui.confirmations.set(request.id, entry);
  syncConfirmationModalState();
  reject.focus({ preventScroll: true });
}

function resolveConfirmationCard({ id, decision }) {
  const entry = ui.confirmations.get(id);
  if (!entry) return;
  if (entry.timer) clearInterval(entry.timer);
  if (entry.unlockTimer) clearTimeout(entry.unlockTimer);
  entry.element.remove();
  ui.confirmations.delete(id);
  confirmLayer.classList.toggle('is-empty', confirmLayer.children.length === 0);
  syncConfirmationModalState();
  if (decision === 'approved') toast('Action approved.');
  if (decision === 'rejected') toast('Action rejected.');
  if (decision === 'timeout') toast('Confirmation timed out.', true);
  if (decision === 'aborted') toast('Action aborted by Emergency Stop.', true);
}

/* ------------------------------------------------------------------ */
/* Suggestion cards                                                  */
/* ------------------------------------------------------------------ */

function showSuggestion(suggestion) {
  if (!suggestion || !suggestion.id) return;
  if (ui.suggestions.has(suggestion.id)) ui.suggestions.get(suggestion.id).remove();
  openDrawer().catch(() => {});

  const card = document.createElement('div');
  card.className = 'suggestion';
  const head = document.createElement('div');
  head.className = 'suggestion-head';
  const kind = document.createElement('span');
  kind.textContent = suggestion.kind || 'routine';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'link-btn';
  close.textContent = 'Dismiss';
  close.addEventListener('click', () => {
    card.remove();
    ui.suggestions.delete(suggestion.id);
  });
  head.append(kind, close);

  const text = document.createElement('div');
  text.className = 'suggestion-text';
  text.textContent = suggestion.text;

  card.append(head, text);

  if (suggestion.diff) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'View diff';
    const pre = document.createElement('pre');
    pre.textContent = pretty(suggestion.diff);
    details.append(summary, pre);
    card.append(details);
  }

  const actions = Array.isArray(suggestion.actions) ? suggestion.actions : [];
  if (actions.includes('accept') || actions.includes('reject')) {
    const row = document.createElement('div');
    row.className = 'suggestion-actions';
    if (actions.includes('accept')) {
      const accept = document.createElement('button');
      accept.type = 'button';
      accept.className = 'accept';
      accept.textContent = 'Accept';
      accept.addEventListener('click', () => {
        send('suggestion_response', { id: suggestion.id, kind: suggestion.kind || 'routine', decision: 'accept' });
        card.remove();
        ui.suggestions.delete(suggestion.id);
        if (!settingsModal.hidden) loadTab(ui.activeTab);
      });
      row.append(accept);
    }
    if (actions.includes('reject')) {
      const reject = document.createElement('button');
      reject.type = 'button';
      reject.className = 'reject';
      reject.textContent = 'Reject';
      reject.addEventListener('click', () => {
        send('suggestion_response', { id: suggestion.id, kind: suggestion.kind || 'routine', decision: 'reject' });
        card.remove();
        ui.suggestions.delete(suggestion.id);
        if (!settingsModal.hidden) loadTab(ui.activeTab);
      });
      row.append(reject);
    }
    card.append(row);
  }

  suggestionList.append(card);
  ui.suggestions.set(suggestion.id, card);
}

/* ------------------------------------------------------------------ */
/* Binary audio                                                      */
/* ------------------------------------------------------------------ */

function handleBinaryFrame(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 4) return;
  const view = new DataView(buffer);
  const headerLength = view.getUint32(0, false);
  if (headerLength <= 0 || 4 + headerLength > buffer.byteLength) return;
  let header;
  try {
    header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength)));
  } catch {
    return;
  }
  const payload = buffer.slice(4 + headerLength);
  if (header.kind === 'audio_out') {
    if (!ui.silent) playAudio(payload, num(header.rate, 24000));
  }
}

function encodeAudioFrame(payload, header) {
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const frame = new Uint8Array(4 + headerBytes.length + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, headerBytes.length, false);
  frame.set(headerBytes, 4);
  frame.set(new Uint8Array(payload), 4 + headerBytes.length);
  return frame.buffer;
}

function sendAudioFrame(pcmBuffer, target, eof = false) {
  if (!ui.socket || ui.socket.readyState !== WebSocket.OPEN) return;
  const header = { kind: 'audio_in', rate: 16000, ...(target ? { target } : {}) };
  if (eof) header.eof = true;
  ui.socket.send(encodeAudioFrame(pcmBuffer, header));
}

function silenceFrame() {
  return new Int16Array(320).buffer;
}

/* ------------------------------------------------------------------ */
/* Capture & playback                                                */
/* ------------------------------------------------------------------ */

let captureCtx = null;
let captureStream = null;
let workletNode = null;
let captureNodes = null;

let outputCtx = null;
let outputGain = null;
let outputPlayhead = 0;
const outputSources = new Set();
const pendingPlayback = [];

function gateOptions() {
  const audio = ui.config?.audio || {};
  return {
    sensitivity: num(audio.mic_sensitivity, 0.02),
    hangoverMs: num(audio.hangover_ms, 250),
    prerollMs: num(audio.preroll_ms, 300),
  };
}

function configureWorkletGate() {
  if (!workletNode) return;
  workletNode.port.postMessage({ type: 'configure', gate: gateOptions() });
}

async function ensureCapture() {
  if (captureCtx) {
    if (captureCtx.state === 'suspended') await captureCtx.resume().catch(() => {});
    return true;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('This browser cannot access a microphone.', true);
    return false;
  }
  const audio = ui.config?.audio || {};
  const deviceId = audio.input_device_id && audio.input_device_id !== 'default' ? audio.input_device_id : null;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      },
    });
    const ctx = new AudioContext();
    await ctx.resume().catch(() => {});
    await ctx.audioWorklet.addModule('/worklets/pcm-capture.worklet.js');
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      processorOptions: {
        targetRate: 16000,
        frameSamples: 320,
        gate: gateOptions(),
      },
    });
    const sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(node);
    node.connect(sink);
    sink.connect(ctx.destination);
    node.port.onmessage = handleWorkletMessage;

    captureCtx = ctx;
    captureStream = stream;
    workletNode = node;
    captureNodes = { source, sink };
    ui.micActive = true;
    ui.muted = false;
    send('set_mute', { value: false });
    updateMicUI();
    refreshDevices().catch(() => {});
    return true;
  } catch (error) {
    toast(`Microphone unavailable: ${error.message}`, true);
    return false;
  }
}

function stopCapture() {
  try {
    workletNode?.port.postMessage({ type: 'flush' });
    captureNodes?.source?.disconnect();
    captureNodes?.sink?.disconnect();
    workletNode?.disconnect();
    captureStream?.getTracks().forEach((track) => track.stop());
    captureCtx?.close();
  } catch {
    /* ignore */
  }
  captureCtx = null;
  captureStream = null;
  workletNode = null;
  captureNodes = null;
  ui.micActive = false;
  ui.muted = true;
  setRms(0);
  updateMicUI();
}

async function restartCaptureIfActive() {
  if (!ui.micActive) return;
  stopCapture();
  await ensureCapture();
}

function handleWorkletMessage(event) {
  const message = event.data || {};
  if (message.type === 'level') {
    setRms(message.rms);
    return;
  }
  if (message.type !== 'frames') return;
  for (const frame of message.frames) {
    setRms(frame.rms);
    const target = routeFrame(Boolean(message.open));
    if (!target) continue;
    sendAudioFrame(frame.pcm, target, false);
    if (ui.dictateHeld) ui.dictateFrames += 1;
  }
}

function routeFrame(gateOpen) {
  if (!ui.micActive || ui.muted) return null;
  if (ui.pttServer) return ui.pttServerMode === 'dictate' ? 'dictate' : 'live';
  if (ui.dictateHeld) return 'dictate';
  if (ui.pttLocal) return 'live';
  if (ui.listenMode === 'open_mic' && !ui.silent && gateOpen) return 'live';
  return null;
}

async function ensureOutput() {
  if (!outputCtx) {
    outputCtx = new AudioContext();
    outputGain = outputCtx.createGain();
    outputGain.gain.value = 1;
    outputGain.connect(outputCtx.destination);
    outputCtx.addEventListener('statechange', () => {
      if (outputCtx && outputCtx.state === 'running') drainPendingPlayback();
    });
    const deviceId = ui.config?.audio?.output_device_id;
    if (deviceId && deviceId !== 'default' && typeof outputCtx.setSinkId === 'function') {
      await outputCtx.setSinkId(deviceId).catch(() => {});
    }
  }
  if (outputCtx.state === 'suspended') await outputCtx.resume().catch(() => {});
  return outputCtx;
}

function playAudio(arrayBuffer, rate) {
  if (ui.silent) return;
  if (!outputCtx || outputCtx.state !== 'running') {
    if (pendingPlayback.length < 24) pendingPlayback.push({ arrayBuffer: arrayBuffer.slice(0), rate });
    ensureOutput().catch(() => {});
    return;
  }
  schedulePcm(arrayBuffer, rate);
}

function drainPendingPlayback() {
  const queued = pendingPlayback.splice(0, pendingPlayback.length);
  for (const item of queued) schedulePcm(item.arrayBuffer, item.rate);
}

function schedulePcm(arrayBuffer, rate) {
  if (!outputCtx || ui.silent) return;
  const pcm = new Int16Array(arrayBuffer);
  if (pcm.length === 0) return;
  const sourceRate = Math.max(8000, num(rate, 24000));
  const targetRate = outputCtx.sampleRate;
  let samples = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) samples[i] = pcm[i] / 32768;

  if (sourceRate !== targetRate) {
    const ratio = sourceRate / targetRate;
    const length = Math.max(1, Math.floor(pcm.length / ratio));
    const resampled = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      const position = i * ratio;
      const index = Math.floor(position);
      const fraction = position - index;
      const a = samples[Math.min(index, samples.length - 1)];
      const b = samples[Math.min(index + 1, samples.length - 1)];
      resampled[i] = a + (b - a) * fraction;
    }
    samples = resampled;
  }

  const buffer = outputCtx.createBuffer(1, samples.length, targetRate);
  buffer.copyToChannel(samples, 0);
  const source = outputCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(outputGain);
  const startAt = Math.max(outputCtx.currentTime + 0.03, outputPlayhead);
  outputPlayhead = startAt + buffer.duration;
  outputSources.add(source);
  source.addEventListener('ended', () => outputSources.delete(source));
  source.start(startAt);
}

function flushAudio() {
  pendingPlayback.length = 0;
  for (const source of outputSources) {
    try {
      source.stop();
    } catch {
      /* already stopped */
    }
  }
  outputSources.clear();
  outputPlayhead = outputCtx ? outputCtx.currentTime : 0;
}

/* ------------------------------------------------------------------ */
/* Mic / listen / screen / autonomy controls                         */
/* ------------------------------------------------------------------ */

async function toggleMic() {
  if (!ui.micActive) {
    const ok = await ensureCapture();
    if (ok) {
      ui.muted = false;
      updateMicUI();
    }
    return;
  }
  ui.muted = !ui.muted;
  send('set_mute', { value: ui.muted });
  updateMicUI();
}

function releasePointerHandlers() {
  ui.pttLocal = false;
  if (ui.dictateHeld) {
    const hadFrames = ui.dictateFrames > 0;
    ui.dictateHeld = false;
    ui.dictateFrames = 0;
    if (hadFrames) sendAudioFrame(silenceFrame(), 'dictate', true);
  }
}

/* ------------------------------------------------------------------ */
/* Settings modal: forms                                             */
/* ------------------------------------------------------------------ */

function fillGeneralForm() {
  const cfg = ui.config || {};
  $('#set-assistant-name').value = cfg.assistant?.name || '';
  $('#set-owner-nickname').value = cfg.owner?.nickname || '';
  $('#set-voice').value = cfg.live?.voice || '';
  $('#set-language').value = cfg.assistant?.language || 'auto';
  $('#set-autonomy').value = cfg.autonomy?.mode || 'assisted';
  $('#set-hibernate').value = num(cfg.live?.idle_hibernate_ms, 90000);
  $('#set-silent').checked = Boolean(cfg.live?.silent_mode);
  $('#set-delta-memory').checked = Boolean(cfg.live?.delta_memory);
}

function fillAudioForm() {
  const cfg = ui.config || {};
  const audio = cfg.audio || {};
  const screen = cfg.screen_share || {};
  $('#set-sensitivity').value = String(Math.round(num(audio.mic_sensitivity, 0.02) * 1000));
  $('#set-hangover').value = num(audio.hangover_ms, 250);
  $('#set-preroll').value = num(audio.preroll_ms, 300);
  $('#set-listen-mode').value = cfg.live?.listen_mode || 'ptt';
  $('#set-hotkey-ptt').value = cfg.hotkeys?.ptt || '';
  $('#set-hotkey-dictate').value = cfg.hotkeys?.dictate || '';
  $('#set-hotkey-interrupt').value = cfg.hotkeys?.interrupt || '';
  $('#set-hotkey-emergency').value = cfg.hotkeys?.emergency || '';
  $('#set-dictation-enabled').checked = cfg.dictation?.enabled !== false;
  $('#set-strip-fillers').checked = cfg.dictation?.strip_fillers !== false;
  $('#set-local-fps').value = num(screen.local_fps, 5);
  $('#set-live-fps').value = num(screen.live_max_fps, 2);
  $('#set-capture-scope').value = screen.capture_scope === 'window' ? 'foreground_window' : screen.capture_scope || 'monitor';
  $('#set-process-blacklist').value = (screen.privacy?.process_blacklist || []).join('\n');
  $('#set-title-patterns').value = (screen.privacy?.title_patterns || []).join('\n');
  $('#set-mcp-enabled').checked = cfg.mcp?.enabled !== false;
}

function fillBrainForm() {
  const cfg = ui.config || {};
  const brain = cfg.brain || {};
  $('#set-brain-provider').value = brain.provider || 'gemini';
  $('#set-brain-routing').value = brain.routing || 'manual';
  $('#set-gemini-model').value = brain.gemini_model || '';
  $('#set-brain-timeout').value = num(brain.timeout_ms, 60000);
  $('#set-custom-enabled').checked = Boolean(brain.custom?.enabled);
  $('#set-custom-base').value = brain.custom?.base_url || '';
  $('#set-custom-model').value = brain.custom?.model || '';
  $('#set-custom-consent').checked = Boolean(brain.custom?.screen_consent);
}

function fillPrivacyForm() {
  const privacy = ui.config?.privacy || {};
  $('#set-observer').checked = privacy.observer_enabled !== false;
  $('#set-store-titles').checked = Boolean(privacy.store_window_titles);
  $('#set-redact-context').checked = privacy.redact_sensitive_context !== false;
  $('#set-retention-activity').value = num(privacy.activity_retention_days, 60);
  $('#set-retention-timeline').value = num(privacy.timeline_retention_days, 90);
  $('#set-retention-telemetry').value = num(privacy.telemetry_retention_days, 30);
  $('#set-miner-auto').value = ui.config?.miner?.auto_apply ? 'true' : 'false';
}

function renderKeyRows() {
  const container = $('#key-rows');
  if (!container) return;
  container.innerHTML = '';
  for (let slot = 1; slot <= 5; slot += 1) {
    const info = ui.apiKeys.find((key) => key.slot === slot) || { slot, masked: '', status: 'unconfigured', configured: false };
    const row = document.createElement('div');
    row.className = 'key-row';
    const label = document.createElement('span');
    label.className = 'key-slot';
    label.textContent = `Key ${slot}`;
    const input = document.createElement('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.dataset.slot = String(slot);
    input.placeholder = info.configured ? `${info.masked} — leave blank to keep` : 'Paste a Gemini API key';
    const status = document.createElement('span');
    status.className = 'key-state';
    status.textContent = info.status;
    status.classList.add('key-state');
    const validate = document.createElement('button');
    validate.type = 'button';
    validate.textContent = 'Validate';
    validate.addEventListener('click', async () => {
      if (!input.value.trim()) {
        status.textContent = 'enter a key first';
        return;
      }
      status.textContent = 'checking…';
      try {
        const result = await api('/api/keys/validate', { method: 'POST', body: { key: input.value.trim() } });
        status.textContent = result.valid ? 'valid' : `invalid: ${result.error || 'unknown'}`;
      } catch (error) {
        status.textContent = `error: ${error.message}`;
      }
    });
    row.append(label, input, status, validate);
    container.append(row);
  }
  const custom = $('#set-custom-key');
  if (custom) custom.placeholder = ui.secrets?.CUSTOM_LLM_API_KEY ? `${ui.secrets.CUSTOM_LLM_API_KEY} — leave blank to keep` : 'Custom LLM API key (optional)';
}

function collectConfigPatch() {
  const splitLines = (value) =>
    String(value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

  return {
    assistant: {
      name: $('#set-assistant-name').value.trim() || 'Nero',
      language: $('#set-language').value,
    },
    owner: { nickname: $('#set-owner-nickname').value.trim() || 'User' },
    live: {
      voice: $('#set-voice').value.trim(),
      silent_mode: $('#set-silent').checked,
      delta_memory: $('#set-delta-memory').checked,
      idle_hibernate_ms: num($('#set-hibernate').value, 90000),
      listen_mode: $('#set-listen-mode').value,
    },
    autonomy: { mode: $('#set-autonomy').value },
    brain: {
      provider: $('#set-brain-provider').value,
      routing: $('#set-brain-routing').value,
      gemini_model: $('#set-gemini-model').value.trim(),
      timeout_ms: num($('#set-brain-timeout').value, 60000),
      custom: {
        enabled: $('#set-custom-enabled').checked,
        base_url: $('#set-custom-base').value.trim(),
        model: $('#set-custom-model').value.trim(),
        screen_consent: $('#set-custom-consent').checked,
      },
    },
    audio: {
      input_device_id: $('#set-input-device').value || 'default',
      output_device_id: $('#set-output-device').value || 'default',
      mic_sensitivity: num($('#set-sensitivity').value, 20) / 1000,
      hangover_ms: num($('#set-hangover').value, 250),
      preroll_ms: num($('#set-preroll').value, 300),
    },
    hotkeys: {
      ptt: $('#set-hotkey-ptt').value.trim(),
      dictate: $('#set-hotkey-dictate').value.trim(),
      interrupt: $('#set-hotkey-interrupt').value.trim(),
      emergency: $('#set-hotkey-emergency').value.trim(),
    },
    dictation: {
      enabled: $('#set-dictation-enabled').checked,
      strip_fillers: $('#set-strip-fillers').checked,
    },
    screen_share: {
      local_fps: num($('#set-local-fps').value, 5),
      live_max_fps: num($('#set-live-fps').value, 2),
      capture_scope: $('#set-capture-scope').value,
      privacy: {
        process_blacklist: splitLines($('#set-process-blacklist').value),
        title_patterns: splitLines($('#set-title-patterns').value),
      },
    },
    privacy: {
      observer_enabled: $('#set-observer').checked,
      store_window_titles: $('#set-store-titles').checked,
      redact_sensitive_context: $('#set-redact-context').checked,
      activity_retention_days: num($('#set-retention-activity').value, 60),
      timeline_retention_days: num($('#set-retention-timeline').value, 90),
      telemetry_retention_days: num($('#set-retention-telemetry').value, 30),
    },
    miner: { auto_apply: $('#set-miner-auto').value === 'true' },
    mcp: { enabled: $('#set-mcp-enabled').checked },
  };
}

function collectEnvPatch() {
  const env = {};
  $$('#key-rows input[data-slot]').forEach((input) => {
    if (input.value.trim()) env[`GEMINI_API_KEY_${input.dataset.slot}`] = input.value.trim();
  });
  const custom = $('#set-custom-key').value.trim();
  if (custom) env.CUSTOM_LLM_API_KEY = custom;
  return env;
}

async function saveSettings() {
  const status = $('#settings-status');
  const saveButton = $('#settings-save');
  if (saveButton.disabled) return;
  saveButton.disabled = true;
  setStatus(status, 'Saving…');
  const beforeInput = ui.config?.audio?.input_device_id;
  const beforeOutput = ui.config?.audio?.output_device_id;
  try {
    const result = await api('/api/settings', {
      method: 'PUT',
      body: { config: collectConfigPatch(), env: collectEnvPatch() },
    });
    applySettings(result);
    applySettingsToAllForms();
    configureWorkletGate();
    if (beforeInput !== ui.config?.audio?.input_device_id) await restartCaptureIfActive();
    if (beforeOutput !== ui.config?.audio?.output_device_id) {
      const deviceId = ui.config?.audio?.output_device_id;
      if (outputCtx && deviceId && deviceId !== 'default' && typeof outputCtx.setSinkId === 'function') {
        await outputCtx.setSinkId(deviceId).catch(() => {});
      }
    }
    setStatus(status, 'Saved.', 'ok');
    toast('Settings saved.');
    renderKeyRows();
    loadTab(ui.activeTab);
  } catch (error) {
    setStatus(status, error.message, 'error');
    toast(error.message, true);
  } finally {
    saveButton.disabled = false;
  }
}

function applySettingsToAllForms() {
  fillGeneralForm();
  fillAudioForm();
  fillBrainForm();
  fillPrivacyForm();
  renderKeyRows();
  updateMeterThreshold();
}

/* ------------------------------------------------------------------ */
/* Settings modal: devices, telemetry                                */
/* ------------------------------------------------------------------ */

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  const inputs = devices.filter((device) => device.kind === 'audioinput');
  const outputs = devices.filter((device) => device.kind === 'audiooutput');
  const fill = (select, list, fallbackLabel) => {
    if (!select) return;
    const previous = select.value;
    select.innerHTML = '';
    const def = document.createElement('option');
    def.value = 'default';
    def.textContent = fallbackLabel;
    select.append(def);
    list.forEach((device, index) => {
      const option = document.createElement('option');
      option.value = device.deviceId;
      option.textContent = device.label || `Device ${index + 1}`;
      select.append(option);
    });
    const desired =
      (select.id.startsWith('ob-')
        ? ui.config?.audio?.[select.id.includes('output') ? 'output_device_id' : 'input_device_id']
        : ui.config?.audio?.[select.id.includes('output') ? 'output_device_id' : 'input_device_id']) || previous;
    if (desired && Array.from(select.options).some((option) => option.value === desired)) select.value = desired;
  };
  fill($('#set-input-device'), inputs, 'Default microphone');
  fill($('#set-output-device'), outputs, 'Default speaker');
  fill($('#ob-input-device'), inputs, 'Default microphone');
  fill($('#ob-output-device'), outputs, 'Default speaker');
}

async function loadTelemetry() {
  const days = $('#telemetry-days').value;
  const tbody = $('#telemetry-table tbody');
  try {
    const data = await api(`/api/telemetry?days=${encodeURIComponent(days)}`);
    const byKey = data.summary?.byKey || [];
    const keys = data.keys || [];
    tbody.innerHTML = '';
    const rows = [];
    for (let slot = 1; slot <= 5; slot += 1) {
      const key = keys.find((item) => item.slot === slot) || {};
      const agg = byKey.find((item) => String(item.keySlot) === String(slot)) || {};
      rows.push({
        label: `Slot ${slot}`,
        status: key.status || 'unconfigured',
        today: key.today ? `${key.today.calls} calls / ${key.today.tokens} tok` : '0 calls / 0 tok',
        requests: agg.requests || 0,
        input: agg.inputTokens || 0,
        output: agg.outputTokens || 0,
        avg: agg.avgLatencyMs || 0,
        p95: agg.p95LatencyMs || 0,
        rate: agg.rateLimitHits || 0,
      });
    }
    const custom = byKey.find((item) => item.keySlot === null || item.key === 'unassigned') || {};
    rows.push({
      label: 'Custom LLM',
      status: 'n/a',
      today: '—',
      requests: custom.requests || 0,
      input: custom.inputTokens || 0,
      output: custom.outputTokens || 0,
      avg: custom.avgLatencyMs || 0,
      p95: custom.p95LatencyMs || 0,
      rate: custom.rateLimitHits || 0,
    });

    for (const row of rows) {
      const tr = document.createElement('tr');
      const cells = [
        row.label,
        row.status,
        row.today,
        String(row.requests),
        String(row.input),
        String(row.output),
        String(row.avg),
        String(row.p95),
        String(row.rate),
      ];
      cells.forEach((value, index) => {
        const td = document.createElement('td');
        if (index === 1) {
          const badge = document.createElement('span');
          badge.className = `status-badge is-${value}`;
          badge.textContent = value;
          td.append(badge);
        } else {
          td.textContent = value;
        }
        tr.append(td);
      });
      tbody.append(tr);
    }
  } catch (error) {
    tbody.innerHTML = '';
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 9;
    td.textContent = `Telemetry unavailable: ${error.message}`;
    tr.append(td);
    tbody.append(tr);
  }
}

function scheduleTelemetryRefresh() {
  if (settingsModal.hidden || ui.activeTab !== 'keys') return;
  if (ui.telemetryRefreshTimer) return;
  ui.telemetryRefreshTimer = setTimeout(() => {
    ui.telemetryRefreshTimer = null;
    loadTelemetry().catch(() => {});
  }, 2500);
}

/* ------------------------------------------------------------------ */
/* Memory, proposals, persona                                        */
/* ------------------------------------------------------------------ */

async function loadMemories() {
  const loadId = ++ui.memoryLoadId;
  const container = $('#memory-list');
  container.innerHTML = '';
  const params = new URLSearchParams({ status: $('#memory-status').value, limit: '100' });
  const query = $('#memory-search').value.trim();
  const category = $('#memory-category').value;
  if (query) params.set('query', query);
  if (category) params.set('category', category);
  try {
    const data = await api(`/api/memories?${params.toString()}`);
    if (loadId !== ui.memoryLoadId) return;
    if (!data.memories || data.memories.length === 0) {
      container.innerHTML = '<li class="empty-note">No memories match this filter.</li>';
      return;
    }
    for (const memory of data.memories) container.append(memoryItem(memory));
  } catch (error) {
    if (loadId !== ui.memoryLoadId) return;
    showLoadError(container, `Could not load memories: ${error.message}`);
  }
}

function memoryItem(memory) {
  const li = document.createElement('li');
  li.className = 'memory-item';
  const main = document.createElement('div');
  main.className = 'memory-main';
  const fact = document.createElement('div');
  fact.className = 'memory-fact';
  fact.textContent = memory.fact;
  const actions = document.createElement('div');
  actions.className = 'memory-actions';

  const pin = document.createElement('button');
  pin.type = 'button';
  pin.textContent = memory.pinned ? 'Unpin' : 'Pin';
  pin.addEventListener('click', async () => {
    await runUiAction(
      () => api(`/api/memories/${memory.id}`, { method: 'PATCH', body: { pinned: !memory.pinned } }),
      loadMemories,
    );
  });

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.textContent = 'Edit';
  edit.addEventListener('click', () => {
    const editor = document.createElement('div');
    editor.className = 'memory-edit';
    const area = document.createElement('textarea');
    area.value = memory.fact;
    const save = document.createElement('button');
    save.type = 'button';
    save.textContent = 'Save';
    save.addEventListener('click', async () => {
      try {
        await api(`/api/memories/${memory.id}`, { method: 'PATCH', body: { fact: area.value } });
        loadMemories();
      } catch (error) {
        toast(error.message, true);
      }
    });
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => loadMemories());
    const row = document.createElement('div');
    row.className = 'memory-actions';
    row.append(save, cancel);
    editor.append(area, row);
    main.replaceChildren(editor);
  });

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'danger-btn';
  remove.textContent = 'Delete';
  remove.addEventListener('click', async () => {
    if (!window.confirm('Delete this memory permanently?')) return;
    await runUiAction(() => api(`/api/memories/${memory.id}`, { method: 'DELETE' }), loadMemories);
  });

  if (memory.status !== 'active') {
    const activate = document.createElement('button');
    activate.type = 'button';
    activate.textContent = memory.status === 'archived' ? 'Restore' : 'Activate';
    activate.addEventListener('click', async () => {
      await runUiAction(
        () => api(`/api/memories/${memory.id}`, { method: 'PATCH', body: { status: 'active' } }),
        loadMemories,
      );
    });
    actions.append(activate);
  }

  actions.append(pin, edit, remove);
  main.append(fact, actions);
  const tags = document.createElement('div');
  tags.className = 'memory-tags';
  const bits = [memory.category, memory.status, `confidence ${Math.round(num(memory.confidence, 0) * 100)}%`];
  if (Array.isArray(memory.tags) && memory.tags.length) bits.push(memory.tags.join(', '));
  tags.textContent = bits.join(' · ');
  li.append(main, tags);
  return li;
}

async function loadProposals() {
  const container = $('#proposal-list');
  container.innerHTML = '';
  try {
    const data = await api('/api/proposals?status=pending');
    const proposals = data.proposals || {};
    const groups = [
      ['habit', proposals.habit || []],
      ['persona', proposals.persona || []],
      ['routing', proposals.routing || []],
    ];
    let count = 0;
    for (const [kind, items] of groups) {
      for (const proposal of items) {
        count += 1;
        container.append(proposalItem(kind, proposal));
      }
    }
    if (count === 0) container.innerHTML = '<div class="empty-note">No pending miner proposals.</div>';
  } catch (error) {
    showLoadError(container, `Could not load proposals: ${error.message}`);
  }
}

function proposalItem(kind, proposal) {
  const li = document.createElement('li');
  li.className = 'proposal-item';
  const head = document.createElement('div');
  head.className = 'memory-main';
  const text = document.createElement('div');
  text.className = 'memory-fact';
  if (kind === 'habit') text.textContent = proposal.fact;
  else if (kind === 'persona') text.textContent = `Persona change from ${proposal.persona?.base_tone || 'current'} · ${proposal.persona?.verbosity || ''}`;
  else text.textContent = `${proposal.pattern} → ${proposal.preferred_target}${proposal.reason ? ` (${proposal.reason})` : ''}`;

  const actions = document.createElement('div');
  actions.className = 'memory-actions';
  for (const decision of ['accept', 'reject']) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = capitalize(decision);
    if (decision === 'reject') button.className = 'danger-btn';
    button.addEventListener('click', async () => {
      try {
        await api(`/api/proposals/${kind}/${proposal.id}/decision`, { method: 'POST', body: { decision } });
        toast(`Proposal ${decision}ed.`);
        loadProposals();
        loadMemories();
      } catch (error) {
        toast(error.message, true);
      }
    });
    actions.append(button);
  }
  head.append(text, actions);
  li.append(head);

  if (kind === 'persona' && proposal.persona) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'View persona diff';
    const pre = document.createElement('pre');
    pre.className = 'code-block';
    pre.textContent = pretty(proposal.persona);
    details.append(summary, pre);
    li.append(details);
  }
  return li;
}

async function loadPersona() {
  try {
    const data = await api('/api/persona');
    $('#persona-current').textContent = pretty(data.persona || {});
    const list = $('#persona-history');
    list.innerHTML = '';
    const history = data.history || [];
    if (history.length === 0) {
      list.innerHTML = '<li class="empty-note">No persona history yet.</li>';
      return;
    }
    for (const row of history) {
      const li = document.createElement('li');
      li.className = 'memory-item';
      const main = document.createElement('div');
      main.className = 'memory-main';
      const text = document.createElement('div');
      text.className = 'memory-fact';
      text.textContent = `#${row.id} · ${row.source} · ${row.status}${row.active ? ' · active' : ''}`;
      const actions = document.createElement('div');
      actions.className = 'memory-actions';
      if (!row.active) {
        const revert = document.createElement('button');
        revert.type = 'button';
        revert.textContent = 'Revert to this';
        revert.addEventListener('click', async () => {
          try {
            await api('/api/persona/revert', { method: 'POST', body: { historyId: row.id } });
            toast('Persona reverted.');
            loadPersona();
          } catch (error) {
            toast(error.message, true);
          }
        });
        actions.append(revert);
      }
      main.append(text, actions);
      const time = document.createElement('div');
      time.className = 'memory-tags';
      time.textContent = row.at || '';
      li.append(main, time);
      list.append(li);
    }
  } catch (error) {
    $('#persona-current').textContent = `Could not load persona: ${error.message}`;
  }
}

/* ------------------------------------------------------------------ */
/* Triggers, allow rules, skills, MCP                                */
/* ------------------------------------------------------------------ */

async function loadAutomations() {
  try {
    const data = await api('/api/triggers');
    const list = $('#trigger-list');
    list.innerHTML = '';
    if (!data.triggers || data.triggers.length === 0) {
      list.innerHTML = '<li class="empty-note">No triggers configured.</li>';
    } else {
      for (const trigger of data.triggers) list.append(triggerItem(trigger));
    }
    if (data.paused) list.prepend(Object.assign(document.createElement('li'), { className: 'system-line', textContent: 'All triggers are paused (Emergency Stop).' }));
  } catch (error) {
    showLoadError($('#trigger-list'), `Could not load triggers: ${error.message}`);
  }

  try {
    const rules = await api('/api/allow-rules');
    const list = $('#allow-rule-list');
    list.innerHTML = '';
    if (!rules.rules || rules.rules.length === 0) {
      list.innerHTML = '<li class="empty-note">No allow rules.</li>';
      return;
    }
    for (const rule of rules.rules) {
      const li = document.createElement('li');
      li.className = 'memory-item';
      const main = document.createElement('div');
      main.className = 'memory-main';
      const text = document.createElement('div');
      text.className = 'memory-fact';
      text.textContent = `${rule.tool} · ${rule.arg_pattern || '*'}`;
      const actions = document.createElement('div');
      actions.className = 'memory-actions';
      const revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'danger-btn';
      revoke.textContent = 'Revoke';
      revoke.addEventListener('click', async () => {
        await runUiAction(() => api(`/api/allow-rules/${rule.id}`, { method: 'DELETE' }), loadAutomations);
      });
      actions.append(revoke);
      main.append(text, actions);
      li.append(main);
      list.append(li);
    }
  } catch (error) {
    showLoadError($('#allow-rule-list'), `Could not load allow rules: ${error.message}`);
  }
}

function triggerItem(trigger) {
  const li = document.createElement('li');
  li.className = 'memory-item';
  const main = document.createElement('div');
  main.className = 'memory-main';
  const text = document.createElement('div');
  text.className = 'memory-fact';
  text.textContent = `${trigger.type}${trigger.enabled ? '' : ' · disabled'}`;
  const spec = document.createElement('div');
  spec.className = 'memory-tags';
  spec.textContent = `${pretty(trigger.spec)}${trigger.last_run_at ? ` · last run ${trigger.last_run_at}` : ''}`;
  const actions = document.createElement('div');
  actions.className = 'memory-actions';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.textContent = trigger.enabled ? 'Disable' : 'Enable';
  toggle.addEventListener('click', async () => {
    await runUiAction(
      () => api(`/api/triggers/${trigger.id}`, { method: 'PATCH', body: { enabled: !trigger.enabled } }),
      loadAutomations,
    );
  });

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'danger-btn';
  remove.textContent = 'Delete';
  remove.addEventListener('click', async () => {
    await runUiAction(() => api(`/api/triggers/${trigger.id}`, { method: 'DELETE' }), loadAutomations);
  });

  actions.append(toggle, remove);
  main.append(text, actions);
  li.append(main, spec);
  return li;
}

async function createTrigger() {
  let spec;
  let action;
  try {
    spec = JSON.parse($('#trigger-spec').value || '{}');
    action = JSON.parse($('#trigger-action').value || '{}');
  } catch {
    toast('Spec and action must be valid JSON.', true);
    return;
  }
  try {
    await api('/api/triggers', {
      method: 'POST',
      body: {
        type: $('#trigger-type').value,
        spec,
        action,
        cooldown_sec: num($('#trigger-cooldown').value, 300),
      },
    });
    toast('Trigger created.');
    loadAutomations();
  } catch (error) {
    toast(error.message, true);
  }
}

async function loadSkillsAndMcp() {
  try {
    const data = await api('/api/skills');
    const list = $('#skills-list');
    list.innerHTML = '';
    if (!data.skills || data.skills.length === 0) {
      list.innerHTML = '<li class="empty-note">No local skills found in ~/.nero/skills.</li>';
    } else {
      for (const skill of data.skills) {
        const li = document.createElement('li');
        li.className = 'memory-item';
        const main = document.createElement('div');
        main.className = 'memory-main';
        const text = document.createElement('div');
        text.className = 'memory-fact';
        text.textContent = `${skill.name}${skill.version ? ` v${skill.version}` : ''}`;
        const actions = document.createElement('div');
        actions.className = 'memory-actions';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.textContent = skill.enabled ? 'Disable' : 'Enable';
        toggle.addEventListener('click', async () => {
          if (!skill.enabled && !window.confirm('Enable this skill? It can request R2/R3 capabilities.')) return;
          await runUiAction(
            () => api(`/api/skills/${encodeURIComponent(skill.name)}/toggle`, { method: 'POST', body: { enabled: !skill.enabled } }),
            loadSkillsAndMcp,
          );
        });
        actions.append(toggle);
        main.append(text, actions);
        const meta = document.createElement('div');
        meta.className = 'memory-tags';
        meta.textContent = `R${skill.effectiveTier} · ${(skill.capabilities || []).join(', ') || 'no capabilities'} · hash ${String(skill.sha256 || '').slice(0, 12)}${
          skill.disabledReason ? ` · ${skill.disabledReason}` : ''
        }`;
        li.append(main, meta);
        if (skill.description) {
          const desc = document.createElement('div');
          desc.className = 'memory-tags';
          desc.textContent = skill.description;
          li.append(desc);
        }
        list.append(li);
      }
    }
  } catch (error) {
    showLoadError($('#skills-list'), `Could not load skills: ${error.message}`);
  }

  try {
    const data = await api('/api/mcp');
    $('#set-mcp-enabled').checked = data.enabled !== false;
    const list = $('#mcp-list');
    list.innerHTML = '';
    if (!data.servers || data.servers.length === 0) {
      list.innerHTML = '<li class="empty-note">No MCP servers configured.</li>';
      return;
    }
    for (const server of data.servers) {
      const li = document.createElement('li');
      li.className = 'memory-item';
      const main = document.createElement('div');
      main.className = 'memory-main';
      const text = document.createElement('div');
      text.className = 'memory-fact';
      text.textContent = `${server.name} · ${server.transport} · ${server.status}`;
      const actions = document.createElement('div');
      actions.className = 'memory-actions';

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.textContent = server.enabled ? 'Disable' : 'Enable';
      toggle.addEventListener('click', async () => {
        try {
          await api(`/api/mcp/${server.id}`, { method: 'PATCH', body: { enabled: !server.enabled } });
          loadSkillsAndMcp();
        } catch (error) {
          toast(error.message, true);
        }
      });

      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => {
        ui.editingMcpId = server.id;
        $('#mcp-name').value = server.name;
        $('#mcp-transport').value = server.transport;
        $('#mcp-target').value = server.command_or_url;
        $('#mcp-args').value = pretty(server.args || []);
        $('#mcp-env-keys').value = (server.env_keys || []).join(', ');
        $('#mcp-enabled').checked = Boolean(server.enabled);
        setStatus($('#mcp-status'), `Editing ${server.name}`);
      });

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger-btn';
      remove.textContent = 'Delete';
      remove.addEventListener('click', async () => {
        if (!window.confirm(`Delete MCP server ${server.name}?`)) return;
        await runUiAction(() => api(`/api/mcp/${server.id}`, { method: 'DELETE' }), loadSkillsAndMcp);
      });

      actions.append(toggle, edit, remove);
      main.append(text, actions);
      const meta = document.createElement('div');
      meta.className = 'memory-tags';
      meta.textContent = `${server.command_or_url}${server.lastError ? ` · ${server.lastError}` : ''}`;
      li.append(main, meta);

      const tools = Array.isArray(server.toolDetails) ? server.toolDetails : (server.tools || []).map((name) => ({ name, tier: 2 }));
      if (tools.length > 0) {
        const toolLine = document.createElement('div');
        toolLine.className = 'memory-tags';
        toolLine.textContent = tools.map((tool) => `${tool.name} (R${tool.tier})`).join(' · ');
        li.append(toolLine);
      }
      list.append(li);
    }
  } catch (error) {
    showLoadError($('#mcp-list'), `Could not load MCP servers: ${error.message}`);
  }
}

async function saveMcpServer() {
  const status = $('#mcp-status');
  let args;
  try {
    args = JSON.parse($('#mcp-args').value || '[]');
  } catch {
    setStatus(status, 'Args must be a JSON array.', 'error');
    return;
  }
  if (!Array.isArray(args)) {
    setStatus(status, 'Args must be a JSON array.', 'error');
    return;
  }
  const envKeys = $('#mcp-env-keys')
    .value.split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const body = {
    name: $('#mcp-name').value.trim(),
    transport: $('#mcp-transport').value,
    command_or_url: $('#mcp-target').value.trim(),
    args,
    env_keys: envKeys,
    enabled: $('#mcp-enabled').checked,
  };
  try {
    if (ui.editingMcpId) await api(`/api/mcp/${ui.editingMcpId}`, { method: 'PATCH', body });
    else await api('/api/mcp', { method: 'POST', body });
    setStatus(status, 'Saved.', 'ok');
    resetMcpForm();
    loadSkillsAndMcp();
  } catch (error) {
    setStatus(status, error.message, 'error');
  }
}

function resetMcpForm() {
  ui.editingMcpId = null;
  $('#mcp-name').value = '';
  $('#mcp-target').value = '';
  $('#mcp-args').value = '';
  $('#mcp-env-keys').value = '';
  $('#mcp-enabled').checked = false;
  setStatus($('#mcp-status'), '');
}

/* ------------------------------------------------------------------ */
/* Settings tab loading                                              */
/* ------------------------------------------------------------------ */

async function loadTab(tab) {
  ui.activeTab = tab;
  $$('#settings-tabs .tab').forEach((button) => {
    const active = button.dataset.tab === tab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
  });
  $$('.tab-panels .panel[data-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.panel !== tab;
  });
  if (tab === 'general') fillGeneralForm();
  if (tab === 'keys') {
    renderKeyRows();
    loadTelemetry().catch(() => {});
  }
  if (tab === 'brain') fillBrainForm();
  if (tab === 'audio') {
    fillAudioForm();
    await refreshDevices();
    updateMeterThreshold();
  }
  if (tab === 'memory') {
    loadMemories().catch(() => {});
    loadProposals().catch(() => {});
  }
  if (tab === 'persona') loadPersona().catch(() => {});
  if (tab === 'automations') loadAutomations().catch(() => {});
  if (tab === 'skills') loadSkillsAndMcp().catch(() => {});
  if (tab === 'privacy') fillPrivacyForm();
}

async function openSettings(tab = 'general') {
  await refreshRuntime().catch(() => {});
  applySettingsToAllForms();
  await openModal(settingsModal);
  await loadTab(tab);
}

/* ------------------------------------------------------------------ */
/* Onboarding                                                        */
/* ------------------------------------------------------------------ */

function renderOnboardingKeyRows() {
  const container = $('#ob-key-rows');
  if (!container) return;
  container.innerHTML = '';
  for (let slot = 1; slot <= 5; slot += 1) {
    const row = document.createElement('div');
    row.className = 'key-row';
    const label = document.createElement('span');
    label.className = 'key-slot';
    label.textContent = `Key ${slot}`;
    const input = document.createElement('input');
    input.type = 'password';
    input.dataset.obSlot = String(slot);
    input.autocomplete = 'off';
    input.placeholder = slot === 1 ? 'Required Gemini API key' : 'Optional spare key';
    const status = document.createElement('span');
    status.className = 'key-state';
    status.textContent = slot === 1 ? 'required' : 'optional';
    const validate = document.createElement('button');
    validate.type = 'button';
    validate.textContent = 'Validate';
    validate.addEventListener('click', async () => {
      const key = input.value.trim();
      if (!key) {
        status.textContent = 'enter a key first';
        return;
      }
      status.textContent = 'checking…';
      try {
        const result = await api('/api/keys/validate', { method: 'POST', body: { key } });
        if (result.valid) {
          ui.onboarding.validated.set(slot, key);
          status.textContent = 'valid';
          setStatus($('#ob-key-status'), 'Key validated. You can continue.', 'ok');
        } else {
          ui.onboarding.validated.delete(slot);
          status.textContent = `invalid: ${result.error || 'unknown'}`;
        }
      } catch (error) {
        status.textContent = `error: ${error.message}`;
      }
    });
    row.append(label, input, status, validate);
    container.append(row);
  }
}

function showOnboardingStep(step) {
  ui.onboarding.step = step;
  $$('#onboarding [data-ob-step]').forEach((panel) => {
    panel.hidden = Number(panel.dataset.obStep) !== step;
  });
  $$('#onboarding [data-step-dot]').forEach((dot) => {
    const index = Number(dot.dataset.stepDot);
    dot.classList.toggle('is-active', index === step);
    dot.classList.toggle('is-done', index < step);
  });
  $('#ob-progress').textContent = `Step ${step} of 4`;
  $('#ob-back').disabled = step === 1;
  $('#ob-next').textContent = step === 4 ? 'Finish' : 'Next';
  if (step === 2) renderOnboardingKeyRows();
  if (step === 3) {
    refreshDevices().catch(() => {});
    $('#ob-sensitivity').value = String(Math.round(num(ui.config?.audio?.mic_sensitivity, 0.02) * 1000));
  }
}

async function openOnboarding() {
  await openModal(onboardingModal);
  const cfg = ui.config || {};
  $('#ob-name').value = cfg.assistant?.name || 'Nero';
  $('#ob-nickname').value = cfg.owner?.nickname || '';
  $('#ob-language').value = cfg.assistant?.language || 'auto';
  $('#ob-screen').checked = Boolean(cfg.screen_share?.enabled);
  $('#ob-observer').checked = cfg.privacy?.observer_enabled !== false;
  $('#ob-redact').checked = cfg.privacy?.redact_sensitive_context !== false;
  $('#ob-consent').checked = Boolean(cfg.brain?.custom?.screen_consent);
  ui.onboarding.validated.clear();
  showOnboardingStep(1);
}

async function finishOnboarding() {
  if (!$('#ob-consent').checked) {
    toast('Please acknowledge the cloud/third-party model consent.', true);
    showOnboardingStep(4);
    return;
  }
  const env = {};
  const inputs = $$('#ob-key-rows input[data-ob-slot]');
  for (const input of inputs) {
    const slot = Number(input.dataset.obSlot);
    const value = input.value.trim() || ui.onboarding.validated.get(slot);
    if (value) env[`GEMINI_API_KEY_${slot}`] = value;
  }
  if (Object.keys(env).length === 0) {
    toast('Add at least one Gemini API key before finishing.', true);
    showOnboardingStep(2);
    return;
  }
  try {
    const result = await api('/api/settings', {
      method: 'PUT',
      body: {
        config: {
          assistant: { name: $('#ob-name').value.trim() || 'Nero', language: $('#ob-language').value },
          owner: { nickname: $('#ob-nickname').value.trim() || 'User' },
          audio: {
            input_device_id: $('#ob-input-device').value || 'default',
            output_device_id: $('#ob-output-device').value || 'default',
            mic_sensitivity: num($('#ob-sensitivity').value, 20) / 1000,
          },
          screen_share: { enabled: $('#ob-screen').checked },
          privacy: {
            observer_enabled: $('#ob-observer').checked,
            redact_sensitive_context: $('#ob-redact').checked,
            store_window_titles: false,
          },
          brain: { custom: { screen_consent: $('#ob-consent').checked } },
        },
        env,
      },
    });
    applySettings(result);
    await closeModal(onboardingModal);
    sessionStorage.removeItem('nero.onboarding.skipped');
    toast('NERO is ready.');
    if (!settingsModal.hidden) applySettingsToAllForms();
  } catch (error) {
    toast(error.message, true);
  }
}

function maybeShowOnboarding() {
  if (ui.mode !== 'onboarding') return;
  if (sessionStorage.getItem('nero.onboarding.skipped') === '1') return;
  if (!onboardingModal.hidden) return;
  openOnboarding().catch(() => {});
}

function nextOnboarding() {
  const step = ui.onboarding.step;
  if (step === 1) {
    if (!$('#ob-name').value.trim()) {
      toast('Give your assistant a name.', true);
      return;
    }
    showOnboardingStep(2);
    return;
  }
  if (step === 2) {
    const hasValid = ui.onboarding.validated.size > 0;
    const hasTyped = $$('#ob-key-rows input[data-ob-slot]').some((input) => input.value.trim());
    if (!hasValid && !hasTyped) {
      toast('Add and validate at least one Gemini API key.', true);
      return;
    }
    showOnboardingStep(3);
    return;
  }
  if (step === 3) {
    showOnboardingStep(4);
    return;
  }
  finishOnboarding();
}

/* ------------------------------------------------------------------ */
/* Wiring                                                            */
/* ------------------------------------------------------------------ */

function wireUi() {
  bubble.addEventListener('click', () => openDrawer({ focus: false }));
  $('#btn-collapse').addEventListener('click', collapseDrawer);
  $('#btn-settings').addEventListener('click', () => openSettings('general'));
  $('#btn-memory').addEventListener('click', () => openSettings('memory'));

  $('#btn-silent-toggle').addEventListener('click', () => {
    const next = !ui.silent;
    if (send('set_silent_mode', { value: next })) setSilent(next);
  });

  $('#btn-mic').addEventListener('click', () => {
    toggleMic().catch((error) => toast(error.message, true));
  });

  for (const button of $$('#autonomy-modes .seg-btn')) {
    button.addEventListener('click', () => {
      const mode = button.dataset.autonomy;
      if (send('set_autonomy', { value: mode })) setAutonomy(mode);
    });
  }

  for (const button of $$('#listen-modes .seg-btn')) {
    const mode = button.dataset.listen;
    button.addEventListener('click', async () => {
      if (!send('set_listen_mode', { value: mode })) return;
      setListenMode(mode);
      if (mode === 'open_mic' || mode === 'ptt') {
        await ensureCapture().catch(() => {});
      }
    });
    if (mode === 'ptt' || mode === 'dictate') {
      button.addEventListener('pointerdown', async (event) => {
        event.preventDefault();
        button.setPointerCapture?.(event.pointerId);
        if (ui.listenMode !== mode) {
          if (!send('set_listen_mode', { value: mode })) return;
          setListenMode(mode);
        }
        if (mode === 'ptt') ui.pttLocal = true;
        else {
          ui.dictateHeld = true;
          ui.dictateFrames = 0;
        }
        const ok = await ensureCapture();
        if (!ok) {
          if (mode === 'ptt') ui.pttLocal = false;
          else {
            ui.dictateHeld = false;
            ui.dictateFrames = 0;
          }
        }
      });
      button.addEventListener('pointerup', releasePointerHandlers);
      button.addEventListener('pointercancel', releasePointerHandlers);
      button.addEventListener('lostpointercapture', releasePointerHandlers);
    }
  }

  $('#btn-screen').addEventListener('click', () => {
    const next = !ui.screen.enabled;
    if (send('toggle_screen_share', { value: next })) {
      setScreenShare({ enabled: next, streaming: false, paused: null });
    }
  });

  $('#btn-stop').addEventListener('click', () => send('emergency_stop', {}));

  const compose = $('#compose');
  compose.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = textInput.value.trim();
    if (!text) return;
    if (text.length > MAX_UI_TEXT_LENGTH) {
      toast(`Message is too long (${text.length.toLocaleString()} characters). Maximum is ${MAX_UI_TEXT_LENGTH.toLocaleString()}.`, true);
      return;
    }
    if (!send('text', { text })) return;
    textInput.value = '';
    textInput.style.height = 'auto';
  });
  textInput.addEventListener('input', () => {
    textInput.style.height = 'auto';
    textInput.style.height = `${Math.min(110, textInput.scrollHeight)}px`;
  });
  textInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      compose.requestSubmit();
    }
  });

  $('#settings-close').addEventListener('click', () => closeModal(settingsModal));
  $('#settings-save').addEventListener('click', () => saveSettings());
  $('#settings-tabs').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-tab]');
    if (button) loadTab(button.dataset.tab);
  });
  $('#settings-tabs').addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = $$('#settings-tabs .tab');
    const current = Math.max(0, tabs.indexOf(document.activeElement));
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault();
    loadTab(tabs[next].dataset.tab);
    tabs[next].focus();
  });

  $('#btn-telemetry-refresh').addEventListener('click', () => loadTelemetry());
  $('#telemetry-days').addEventListener('change', () => loadTelemetry());

  $('#btn-test-vision').addEventListener('click', async () => {
    const status = $('#vision-result');
    setStatus(status, 'Testing…');
    try {
      const result = await api('/api/brain/test-vision', { method: 'POST' });
      setStatus(status, result.ok ? `Vision OK: ${result.reply || result.expectedColor}` : `Failed: ${result.error || 'unknown'}`, result.ok ? 'ok' : 'error');
      await refreshRuntime();
    } catch (error) {
      setStatus(status, error.message, 'error');
    }
  });

  $('#set-sensitivity').addEventListener('input', () => {
    const value = num($('#set-sensitivity').value, 20) / 1000;
    if (ui.config?.audio) ui.config.audio.mic_sensitivity = value;
    updateMeterThreshold();
    configureWorkletGate();
  });
  $('#ob-sensitivity').addEventListener('input', () => {
    const value = num($('#ob-sensitivity').value, 20) / 1000;
    if (ui.config?.audio) ui.config.audio.mic_sensitivity = value;
    updateMeterThreshold();
    configureWorkletGate();
  });
  $('#btn-mic-test').addEventListener('click', async () => {
    const status = $('#mic-test-status');
    setStatus(status, 'starting…');
    const ok = await ensureCapture();
    setStatus(status, ok ? 'Microphone live' : 'Microphone unavailable', ok ? 'ok' : 'error');
  });
  $('#ob-mic-test').addEventListener('click', async () => {
    const status = $('#ob-mic-status');
    setStatus(status, 'starting…');
    const ok = await ensureCapture();
    setStatus(status, ok ? 'Microphone live — speak to test the meter' : 'Microphone unavailable', ok ? 'ok' : 'error');
  });

  $('#btn-memory-refresh').addEventListener('click', () => loadMemories());
  $('#memory-search').addEventListener('input', () => {
    clearTimeout(ui.memorySearchTimer);
    ui.memorySearchTimer = setTimeout(() => loadMemories(), 220);
  });
  $('#memory-status').addEventListener('change', () => loadMemories());
  $('#memory-category').addEventListener('change', () => loadMemories());

  $('#btn-trigger-create').addEventListener('click', createTrigger);
  $('#btn-trigger-resume').addEventListener('click', async () => {
    await runUiAction(() => api('/api/triggers/resume', { method: 'POST' }), loadAutomations);
  });

  $('#btn-mcp-save').addEventListener('click', saveMcpServer);
  $('#btn-mcp-reset').addEventListener('click', resetMcpForm);

  $('#btn-export').addEventListener('click', async () => {
    try {
      const response = await fetch('/api/data/export', { headers: { 'X-Nero-Session': SESSION_TOKEN } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'nero-backup.json';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (error) {
      toast(error.message, true);
    }
  });

  const wipe = async (scope, label) => {
    if (!window.confirm(`Delete ${label}? This cannot be undone.`)) return;
    try {
      await api('/api/data/wipe', { method: 'POST', body: { scope } });
      toast(`${label} deleted.`);
      refreshRuntime();
      if (ui.activeTab === 'memory') {
        loadMemories();
        loadProposals();
      }
    } catch (error) {
      toast(error.message, true);
    }
  };
  $('#btn-wipe-activity').addEventListener('click', () => wipe('activity', 'activity history'));
  $('#btn-wipe-memories').addEventListener('click', () => wipe('memories', 'memories'));
  $('#btn-wipe-all').addEventListener('click', () => wipe('all', 'all personal data'));

  $('#ob-next').addEventListener('click', nextOnboarding);
  $('#ob-back').addEventListener('click', () => showOnboardingStep(Math.max(1, ui.onboarding.step - 1)));
  const skipOnboarding = () => {
    sessionStorage.setItem('nero.onboarding.skipped', '1');
    closeModal(onboardingModal);
  };
  $('#ob-skip').addEventListener('click', skipOnboarding);
  $('#ob-close').addEventListener('click', skipOnboarding);

  document.addEventListener('keydown', (event) => {
    const confirmation = [...confirmLayer.querySelectorAll('.confirm-card')].at(-1);
    if (event.key === 'Tab' && confirmation) {
      const focusable = $$('input:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])', confirmation).filter(
        (element) => !element.closest('[hidden]'),
      );
      if (focusable.length > 0) {
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
      return;
    }
    if (event.key === 'Tab' && activeModal && !activeModal.hidden) {
      const focusable = $$(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        activeModal,
      ).filter((element) => !element.closest('[hidden]'));
      if (focusable.length > 0) {
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
      return;
    }
    if (event.key !== 'Escape') return;
    if (!settingsModal.hidden) {
      closeModal(settingsModal);
      return;
    }
    if (!onboardingModal.hidden) return;
    if (app.dataset.view === 'drawer') collapseDrawer();
  });

  document.addEventListener('pointerdown', () => {
    ensureOutput().catch(() => {});
    if (captureCtx && captureCtx.state === 'suspended') captureCtx.resume().catch(() => {});
  });

  window.addEventListener('focus', () => {
    refreshRuntime().catch(() => {});
    refreshDevices().catch(() => {});
  });

  if (TAURI) {
    const listen = window.__TAURI__.event?.listen;
    if (typeof listen === 'function') {
      listen('nero://open-settings', () => openSettings('general')).catch(() => {});
    }
  }
}

/* ------------------------------------------------------------------ */
/* Boot                                                              */
/* ------------------------------------------------------------------ */

async function boot() {
  wireUi();
  setListenMode('ptt');
  updateMicUI();
  setAutonomy('assisted');
  setSilent(false);
  setScreenShare({ enabled: false, streaming: false, paused: null });
  connect();
  try {
    const settings = await api('/api/settings');
    applySettings(settings);
    applySettingsToAllForms();
    await loadTimeline();
    refreshDevices().catch(() => {});
    maybeShowOnboarding();
  } catch (error) {
    setConnection('offline', 'down');
    toast(`Cannot reach the Nero server: ${error.message}`, true);
  }
}

boot();
