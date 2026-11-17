'use strict';

/**
 * Native bridge stub (Session 2a).
 *
 * TODO(session-2b): supervise `native/main.py` over `/internal`, implement real
 * `pasteText` (Alt-release guard + clipboard + Ctrl+V + UIPI fallback),
 * `getFullFrame`, `setScreenShare`, `getActiveWindow` and hotkey/window events.
 */

const { getLogger } = require('./logger');

function createNativeBridge({ log = null } = {}) {
  const logger = log || getLogger().child('native');
  const pasteCalls = [];

  return {
    isStub: true,
    pasteCalls,
    async pasteText(text) {
      const clean = String(text ?? '');
      pasteCalls.push({ at: new Date().toISOString(), length: clean.length, text: clean });
      // TODO(session-2b): send `paste_text { id, text }` to `native/main.py` and await `paste_ack`.
      logger.debug(`pasteText stub invoked (${clean.length} chars)`);
      return { ok: false, stub: true, error: 'native_not_ready' };
    },
    async getFullFrame() {
      // TODO(session-2b): send `get_full_frame { id }` to `native/main.py` with 3s timeout.
      return { ok: false, code: 'screen_unavailable' };
    },
    async setScreenShare() {
      // TODO(session-2b): forward `set_enabled` to `native/main.py`.
      return { ok: false, code: 'screen_unavailable' };
    },
    getActiveWindow() {
      // TODO(session-2b): return latest foreground window sample from sentinel.
      return null;
    },
    purge() {
      // TODO(session-2b): send `purge {}` to `native/main.py`.
    },
    async close() {
      // TODO(session-2b): shut down / tree-kill child process.
    },
  };
}

let defaultBridge = null;
function getNativeBridge() {
  if (!defaultBridge) defaultBridge = createNativeBridge();
  return defaultBridge;
}

module.exports = {
  createNativeBridge,
  getNativeBridge,
};
