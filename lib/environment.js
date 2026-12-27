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
 * The runtime contract says the caller releases the owner. A provider that still
 * refuses the call leaves a session unable to run any program after a worktree move
 * or sandbox change, so `recoverEnvironment` may explicitly opt into releasing the
 * owner and retrying the same resolved spec exactly once. Releasing is safe because
 * the exact rejection precedes execution (no side effect can repeat); retained
 * variables are gone, which is the cost the runtime's own instructions attach to a
 * sandbox change. The caller learns about a completed recovery through `onRecovered`
 * and can report it truthfully.
 *
 * The wrapper is deliberately narrow:
 *
 * - it only exists when `recoverEnvironment` is explicitly enabled;
 * - it only acts inside the root `run_code` dispatch that owns the run and whose
 *   caller is the state owner, so workflows, nested runtime consumers and direct
 *   runtime callers keep their own behavior;
 * - the rejection must be the exact policy conflict; the same error code covers a
 *   busy owner or another session's environment, which must not be released;
 * - a cancellation before or during the release stops the retry, a failed release
 *   rethrows the original rejection, and the retry itself runs only once;
 * - the recovery notification fires after the retried run settles, never merely
 *   because a release was attempted.
 *
 * The Node provider shipped in DSH 0.4 no longer rejects: a live worker whose mode or
 * workspace root changed is disposed and replaced inside the same `run`, and the
 * disposal emits `ptc-runtime/state-lost`. This compatibility path therefore stays
 * for providers that still refuse the change; widening the match to the other
 * `PTC_RUNTIME_CONFLICT` message would release live state that belongs elsewhere.
 */

import { restoreMethod, unwrapService } from './service-patch.js';

/** Marks a patched `run` and carries the owner token of the live wrapper. */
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
 * Read `retainsState` from one source, whether it is a value or a getter that the
 * service proxy handed back as a function.
 * @param {any} source
 * @returns {boolean | undefined}
 */
function retainsStateOf(source) {
  if (source === null || source === undefined) return undefined;
  let value;
  try {
    value = source.retainsState;
  } catch {
    return undefined;
  }
  if (typeof value === 'function') {
    try {
      value = value.call(source);
    } catch {
      return undefined;
    }
  }
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Whether the caller's root `run_code` dispatch owns this run spec.
 * @param {unknown} isRootRun
 * @param {any} spec
 * @returns {boolean}
 */
function rootRunAllowed(isRootRun, spec) {
  if (typeof isRootRun !== 'function') return true;
  try {
    return isRootRun(spec) === true;
  } catch {
    return false;
  }
}

/**
 * Release the owner and retry once when the runtime refuses a stale environment.
 *
 * When a question-wait runner and its dispatch gate are supplied, one eligible root
 * call is delegated once to that runner around both the initial attempt and the
 * optional retry. The runner may hand the retry a runtime copy of the spec; policy
 * checks and the owner notification below still inspect the original spec, and the
 * retry reuses the same runner invocation so its clock is not reset.
 *
 * The wrapper delegates everything else: a rejection with another code, a change of
 * policy on a spec without a state owner, an already-aborted run, a caller other
 * than the owning root `run_code` dispatch, or a cancellation that arrives while the
 * release is in flight is not retried. Idempotent: a patched `run` is never wrapped
 * twice; a later install only refreshes the owner token, scope callback and observer
 * the existing wrapper reads.
 *
 * Ownership decides restoration. The runtime service is a Cordis proxy that wraps
 * function properties, so the installed function is never identical to what
 * `service.run` returns; the mark is the identity, and the token decides which plugin
 * instance may undo the patch. A disposing instance that no longer owns the wrapper
 * leaves it alone.
 * @param {any} runtime - the PTC runtime service (`ctx.get('ptcRuntime')`).
 * @param {{ onRecovered?: (owner: object) => void, isRootRun?: (spec: any) => boolean, stillInScope?: (spec: any) => boolean, questionWait?: (spec: any, invoke: (runtimeSpec: any) => any) => any, isQuestionWaitAllowed?: (spec: any) => boolean }} [options]
 *   `isRootRun` limits recovery to the owning root `run_code` dispatch; when supplied,
 *   `stillInScope` is rechecked after the release and before the retry, so a dispatch
 *   whose last eligible observer unloaded during the release does not retry. `onRecovered`
 *   is called after the retried run settles. `questionWait` is called only when
 *   `isQuestionWaitAllowed(spec)` confirms the exact root dispatch, spec, provider and
 *   switch; it receives the original spec and an invoke that runs the whole recovery
 *   path. Its runtime spec copy is used for both attempts; the original spec still
 *   decides ownership, scope, cancellation and recovery notification.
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
    marked.isRootRun = options.isRootRun;
    marked.stillInScope = options.stillInScope;
    marked.questionWait = options.questionWait;
    marked.isQuestionWaitAllowed = options.isQuestionWaitAllowed;
    return () => {
      if (marked.owner !== token) return;
      marked.owner = undefined;
      marked.retired = true;
      restoreMethod(provider, 'run', run, marked.hadOwn === true, marked.original);
    };
  }
  const live = {
    owner: token, original: run, onRecovered: options.onRecovered, isRootRun: options.isRootRun,
    stillInScope: options.stillInScope, questionWait: options.questionWait,
    isQuestionWaitAllowed: options.isQuestionWaitAllowed,
    hadOwn: Object.hasOwn(provider, 'run'), retired: false,
  };
  const wrapped = async function runAfterPolicyRelease(spec) {
    const runWithRecovery = async (runtimeSpec) => {
      try {
        return await run.call(this, runtimeSpec);
      } catch (error) {
        if (live.retired === true) throw error;
        if (!isPolicyConflict(error)) throw error;
        const owner = spec?.stateOwner;
        if (owner === undefined || owner === null) throw error;
        if (!rootRunAllowed(live.isRootRun, spec)) throw error;
        if (spec?.signal?.aborted === true) throw error;
        const retains = retainsStateOf(provider);
        if ((retains ?? retainsStateOf(runtime)) !== true) throw error;
        const release = typeof provider.release === 'function'
          ? () => provider.release(owner)
          : typeof runtime?.release === 'function' ? () => runtime.release(owner) : undefined;
        if (release === undefined) throw error;
        try {
          await release();
        } catch {
          // Without a completed release the retry would meet the same worker again.
          throw error;
        }
        // Releasing can wait for teardown; a cancellation that arrived meanwhile must
        // not start a fresh environment for a run the caller already abandoned.
        if (spec?.signal?.aborted === true) throw error;
        if (live.retired === true) throw error;
        if (live.stillInScope !== undefined && !rootRunAllowed(live.stillInScope, spec)) throw error;
        const retried = await run.call(this, runtimeSpec);
        try {
          live.onRecovered?.(owner);
        } catch {
          // An observer must not turn a recovered run into a failure.
        }
        return retried;
      }
    };
    if (live.retired !== true && typeof live.questionWait === 'function'
      && typeof live.isQuestionWaitAllowed === 'function' && rootRunAllowed(live.isQuestionWaitAllowed, spec)) {
      return await live.questionWait(spec, runWithRecovery);
    }
    return await runWithRecovery(spec);
  };
  wrapped[RECOVERY_MARK] = live;
  provider.run = wrapped;
  return () => {
    if (live.owner !== token) return;
    live.owner = undefined;
    live.retired = true;
    restoreMethod(provider, 'run', wrapped, live.hadOwn, live.original);
  };
}
