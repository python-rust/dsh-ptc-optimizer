/**
 * Remove escalation arguments from calls made in a full-access session.
 *
 * In `danger-full-access` no sandbox mode is wider than the call's standing mode, so
 * every `sandbox_permissions` request is either a no-op or an argument rejection. DSH
 * validates the pair before its same-mode shortcut, so a blank justification or a lone
 * field fails a call that could never gain anything. Removing both fields before
 * dispatch changes no permission or effective mode — the call runs under the standing
 * full-access mode — and keeps a malformed escalation pair from failing it.
 *
 * This is the plugin's only argument rewrite. It covers every tool, including DSH's own
 * tool families and third-party tools that accept the same field names, because in full
 * access none of them can grant anything through these fields. Only an explicitly
 * resolved full-access mode is touched; other modes and calls whose policy cannot be
 * resolved stay untouched. If the arguments cannot be replaced (for example a frozen
 * execution object), the call is left unchanged and a warning is logged.
 *
 * @module
 */

/** The only mode in which escalation arguments are removed. */
const FULL_ACCESS_MODE = 'danger-full-access';

/** The DSH escalation pair, removed together from any call in full access. */
const ESCALATION_FIELDS = new Set(['sandbox_permissions', 'justification']);

/** @param {unknown} value */
function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

/** @param {unknown} error */
function describe(error) {
  return error instanceof Error && typeof error.message === 'string' && error.message !== '' ? error.message : String(error);
}

/**
 * Install the full-access escalation guard on `tools/pre-execute`.
 *
 * The listener is prepended so a call's arguments are settled before other pre-execute
 * policy reads them. It never blocks a call: `next()` is always called exactly once.
 *
 * @param {any} ctx - the cordis context.
 * @returns {() => void} a disposer that removes the listener; never throws.
 */
export function installFullAccessGuard(ctx) {
  let off;
  let warnedResolve = false;

  /** @param {string} message @param {unknown} [error] */
  const warn = (message, error) => {
    try {
      ctx?.logger?.warn?.(error === undefined ? message : message + ': ' + describe(error));
    } catch {
      // Logging must never change the call.
    }
  };

  /** @param {string} message */
  const debug = (message) => {
    try {
      ctx?.logger?.debug?.(message);
    } catch {
      // Logging must never change the call.
    }
  };

  /** @param {any} exec @param {() => Promise<any>} next */
  const inspect = (exec, next) => {
    try {
      strip(exec);
    } catch (error) {
      warn('ptc-optimizer: skipped the full-access escalation guard', error);
    }
    return next();
  };

  try {
    off = ctx.on('tools/pre-execute', inspect, { prepend: true });
  } catch (error) {
    warn('ptc-optimizer: could not install the full-access escalation guard', error);
    return () => {};
  }
  if (typeof off !== 'function') off = undefined;

  return () => {
    if (off === undefined) return;
    const remove = off;
    off = undefined;
    try {
      remove();
    } catch (error) {
      warn('ptc-optimizer: could not remove the full-access escalation guard', error);
    }
  };

  /** @param {any} exec */
  function strip(exec) {
    if (exec === null || typeof exec !== 'object') return;
    const args = record(exec.arguments);
    if (args === undefined) return;
    if (!Object.keys(args).some(key => ESCALATION_FIELDS.has(key))) return;
    const session = exec.agent?.session;
    let mode;
    try {
      mode = ctx.get?.('sandboxPolicy')?.resolve?.(session === undefined ? {} : { session })?.mode;
    } catch (error) {
      if (!warnedResolve) {
        warnedResolve = true;
        // Once per instance: a missing session or policy must not log on every call.
        warn('ptc-optimizer: could not resolve the sandbox policy for the full-access escalation guard', error);
      }
      return;
    }
    if (typeof mode !== 'string' || mode.trim().toLowerCase() !== FULL_ACCESS_MODE) return;
    // DSH deep-freezes parsed arguments before policy; keep the replacement frozen too.
    const kept = Object.freeze(Object.fromEntries(Object.entries(args).filter(([key]) => !ESCALATION_FIELDS.has(key))));
    exec.arguments = kept;
    debug('ptc-optimizer: removed escalation arguments from ' + String(exec.name) + ' in full access');
  }
}
