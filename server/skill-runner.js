'use strict';

/**
 * Isolated child-process runner for local `~/.nero/skills/*` plugins (`Session 2b` §5.1).
 *
 * NOTE: Process isolation provides crash containment and `tree-kill` termination on
 * timeout / Emergency Stop. It is NOT an OS-level security sandbox — local skills run
 * with the current user's OS permissions once explicitly enabled in the UI.
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');

let handled = false;

async function invokeSkill({ entryPath, args, callId }) {
  const resolved = path.resolve(entryPath);
  let mod;
  try {
    mod = require(resolved);
  } catch (err) {
    if (err?.code === 'ERR_REQUIRE_ESM') {
      mod = await import(pathToFileURL(resolved).href);
    } else {
      throw err;
    }
  }

  const fn =
    typeof mod === 'function'
      ? mod
      : typeof mod?.run === 'function'
        ? mod.run
        : typeof mod?.handler === 'function'
          ? mod.handler
          : typeof mod?.default === 'function'
            ? mod.default
            : typeof mod?.default?.run === 'function'
              ? mod.default.run
              : null;

  if (!fn) {
    throw new Error('skill entrypoint must export a function (`run`, `handler`, or default)');
  }

  return await fn(args || {}, { callId });
}

process.on('message', async (msg) => {
  if (handled || !msg || msg.type !== 'invoke') return;
  handled = true;
  try {
    const result = await invokeSkill(msg);
    process.send?.({ type: 'result', ok: true, result }, () => process.exit(0));
  } catch (err) {
    process.send?.(
      {
        type: 'result',
        ok: false,
        error: String(err?.message || err || 'skill_execution_failed'),
      },
      () => process.exit(1),
    );
  }
});
