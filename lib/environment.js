/**
 * Recover a PTC program that is refused because its retained environment was
 * launched under a different sandbox policy.
 *
 * `NodePtcRuntime.run` compares the retained worker's launch policy (mode, workspace
 * root, session id) with the policy of the call and, on a difference, rejects before
 * any program code runs:
 *
 *   persistent PTC: release the retained environment before changing its sandbox policy
 *
 * The runtime contract says the caller releases the owner, but nothing in the tool path
 * does that when `enter_worktree`/`exit_worktree` move the session's working directory.
 * A session that enters a worktree is then left with every later program failing before
 * it runs -- the same failure repeats however the model retries, and the session cannot
 * even run `exit_worktree` to move back, so only an outer restart recovers it.
 *
 * Releasing the owner and running the resolved spec once more is safe because the
 * rejection precedes execution (no side effect can repeat), and a new worker is launched
 * with the call's own policy. Retained variables are gone, which is exactly the cost the
 * runtime's own instructions attach to a sandbox change; the caller learns about it
 * through `onRecovered` and can say so in the result.
 *
 * The Node provider shipped since 0.3 no longer rejects: a live worker whose mode or
 * workspace root changed is disposed and replaced inside the same `run`. Programs run and
 * the variables are gone; that disposal notifies the owner (`worker.ts:245,263`), so the
 * session's own reminder does arrive. The `recovered` note below cannot fire there, and
 * widening the match to the message 0.3 does raise -- an environment reused from another
 * Session -- would release live state that belongs elsewhere. It stays for providers that
 * still refuse the change.
 */

/** Marks a patched `run` and carries the owner token of the live wrapper. */
import { restoreMethod, unwrapService } from './service-patch.js';

export const RECOVERY_MARK = Symbol.for('dsh-ptc-optimizer/retained-environment');

/** The exact rejection of a policy conflict; the same code also covers a busy owner. */
const POLICY_CONFLICT = 'persistent PTC: release the retained environment before changing its sandbox policy';

/**
 * Whether a rejection is the retained-environment policy conflict.
 *
 * `PTC_RUNTIME_CONFLICT` alone is not enough: the runtime uses the same code when a
 * program is already running for the owner, and retrying that one would release a busy
 * environment instead of a stale one. Only the exact message names the policy case.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isPolicyConflict(error) {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = /** @type {{ code?: unknown, message?: unknown }} */ (error);
  return candidate.code === 'PTC_RUNTIME_CONFLICT' && candidate.message === POLICY_CONFLICT;
}

/**
 * Release the owner and retry once when the runtime refuses a stale environment.
 *
 * The wrapper delegates everything else: a rejection with another code, a change of
 * policy on a spec without a state owner, or an already-aborted run is not retried.
 * Idempotent: a patched `run` is never wrapped twice; a later install only refreshes the
 * owner token and the callback the existing wrapper reads.
 *
 * Ownership decides restoration. The runtime service is a Cordis proxy that wraps
 * function properties, so the installed function is never identical to what
 * `service.run` returns; the mark is the identity, and the token decides which plugin
 * instance may undo the patch. A disposing instance that no longer owns the wrapper
 * leaves it alone.
 * @param {any} runtime - the PTC runtime service (`ctx.get('ptcRuntime')`).
 * @param {{ onRecovered?: (owner: object) => void }} [options] - called after the
 *   environment is released and before the retry.
 * @returns {(() => void) | undefined} restores the original method, or undefined when
 *   this object has no runnable `run`.
 */
export function installRetainedEnvironmentRecovery(runtime, options = {}) {
  // The patch belongs to the provider, not to the proxy this call was handed.
  const provider = unwrapService(runtime);
  const run = provider?.run;
  if (typeof run !== 'function') return undefined;
  const token = Symbol('ptc-optimizer/recovery-owner');
  const marked = run[RECOVERY_MARK];
  if (marked !== undefined && typeof marked === 'object') {
    marked.owner = token;
    marked.onRecovered = options.onRecovered;
    return () => {
      if (marked.owner !== token) return;
      marked.owner = undefined;
      restoreMethod(provider, 'run', run, marked.hadOwn === true, marked.original);
    };
  }
  const live = {
    owner: token, original: run, onRecovered: options.onRecovered,
    hadOwn: Object.hasOwn(provider, 'run'),
  };
  const wrapped = async function runAfterPolicyRelease(spec) {
    try {
      return await run.call(this, spec);
    } catch (error) {
      if (!isPolicyConflict(error)) throw error;
      const owner = spec?.stateOwner;
      if (owner === undefined || owner === null || spec?.signal?.aborted === true) throw error;
      if (runtime.retainsState !== true || typeof runtime.release !== 'function') throw error;
      try {
        await runtime.release(owner);
      } catch {
        // Without a completed release the retry would meet the same worker again.
        throw error;
      }
      try {
        live.onRecovered?.(owner);
      } catch {
        // An observer must not turn a recoverable run into a failure.
      }
      return run.call(this, spec);
    }
  };
  wrapped[RECOVERY_MARK] = live;
  provider.run = wrapped;
  return () => {
    if (live.owner !== token) return;
    live.owner = undefined;
    restoreMethod(provider, 'run', wrapped, live.hadOwn, live.original);
  };
}
