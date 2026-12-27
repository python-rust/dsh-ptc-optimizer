/**
 * Optional runtime compatibility adapter for PTC programs.
 *
 * The layer is inert unless `ptcNoArgs`, `recoverEnvironment`,
 * `unboundedInteractive` or `waitForUser` is explicitly enabled. With all four off it never reads
 * `ctx.get('ptcRuntime')`, registers no hooks or initializers, leaves every tool
 * definition untouched, and `takeRecovery` is always false.
 *
 * With at least one setting enabled this instance registers one `tools/execute`
 * observer. Before a root `run_code` dispatch it joins the provider-wide runtime
 * scope held in `./runtime-scope.js`; that module reference-counts the shared
 * resolve/run wrappers and the official environment-initializer slot per provider,
 * so another plugin instance using the same provider can neither replace the
 * budget policy nor clear another dispatch's tools or ownership. The actual policy
 * of a call comes from the observers that join that dispatch: tools are the union
 * of its unboundedInteractive observers, and recovery needs a recoverEnvironment
 * observer in the same dispatch. When `waitForUser` is enabled for a dispatch, its
 * confirmed root run is wrapped by the question-wait guard: a root spec with a finite
 * deadline and a usable ask_user_question or wait_agent binding runs with a local-timer copy even when its
 * program never asks, while other dispatches keep the native run path. When the root
 * execution carries a host token, the pause is handed to the real ask_user_question or
 * wait_agent child dispatch's `tools/execute` (matching parent token) instead of
 * happening when the binding is queued; isolated runtimes without a token keep the
 * binding fallback.
 * A matching child dispatch also carries the run's wait context, so an approval
 * requested by that child's tool body (a widening `sandbox_permissions` retry, for
 * example) pauses the same budget through one prepended `approval/request` listener
 * instead of letting the human decision consume the program's time. The same guard
 * pauses while a program's nested `wait_agent` dispatch runs. With `waitForUser`,
 * the shared wait_agent definition is also wrapped so a program call re-enters the
 * official wait after its own timeout while another live subagent can still wake
 * it; native calls keep the official timeout. The observer does not rewrite `exec`
 * or its arguments, and every failure only logs a warning.
 *
 * A recovery marker is stored on the exact root `run_code` execution object of each
 * participating recoverEnvironment instance, never on its agent, so concurrent
 * tasks or another instance cannot read or inherit it. `takeRecovery(exec)` reads
 * and clears the marker.
 *
 * `ptcNoArgs` uses only the official scoped-repl `registerEnvironmentInitializer`
 * seam: the existing `ENVIRONMENT_INITIALIZER` runs once per new environment before
 * its first program. The runtime reinstalls a fresh `tools` namespace before every
 * program, so later programs in the same environment are not covered; programs are
 * never rewritten. Multiple enabling instances share one registration; it is
 * released only when the last of them leaves, because the disposer drains the
 * runtime's admitted runs and releases shared retained environments. A failed cleanup
 * is kept and retried on the next lifecycle touch.
 */

import { DEFAULT_INTERACTIVE_TOOLS } from './deadline.js';
import {
  acquireRuntimeProvider, enterRootDispatch, observeChildDispatch, refreshRuntimeProvider, releaseRuntimeProvider,
  withApprovalWait, withChildWaitContext,
} from './runtime-scope.js';
import { unwrapService } from './service-patch.js';
import { WAIT_AGENT_NAME, createWaitAgentUnbounded, hasLiveSubagent } from './wait-agent.js';

/** The reserved PTC transport every root program call uses. */
const RUN_CODE_NAME = 'run_code';

/** @param {unknown} error */
function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Normalize the configuration this layer consumes; the defaults stay off.
 * @param {unknown} config
 * @returns {{ ptcNoArgs: boolean, recoverEnvironment: boolean, waitForUser: boolean, unboundedInteractive: boolean, interactiveTools: string[] }}
 */
function readSettings(config) {
  const raw = config !== null && typeof config === 'object' ? config : {};
  const listed = Array.isArray(raw.interactiveTools)
    ? raw.interactiveTools.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean)
    : [...DEFAULT_INTERACTIVE_TOOLS];
  return {
    ptcNoArgs: raw.ptcNoArgs === true,
    recoverEnvironment: raw.recoverEnvironment === true,
    waitForUser: raw.waitForUser === true,
    unboundedInteractive: raw.unboundedInteractive === true,
    interactiveTools: listed,
  };
}

/**
 * Install the optional runtime compatibility layer. Never throws: runtime
 * availability, registration and cleanup failures are logged as warnings and
 * degrade that capability only, leaving diagnostics and the tool call untouched.
 * @param {any} ctx - the Cordis context.
 * @param {unknown} config - the resolved plugin config (defaults are off).
 * @returns {{ dispose: () => Promise<void>, takeRecovery: (exec: any) => boolean }}
 */
export function installRuntime(ctx, config) {
  const settings = readSettings(config);
  if (!settings.ptcNoArgs && !settings.recoverEnvironment && !settings.unboundedInteractive && !settings.waitForUser) {
    return {
      dispose() { return Promise.resolve(); },
      takeRecovery() { return false; },
    };
  }

  const recoveredExecs = new WeakSet();
  let disposed = false;
  let provider;
  let offExecute;
  let offApproval;
  let waitAgent;

  /** @param {string} message @param {unknown} [error] */
  function warn(message, error) {
    try {
      ctx?.logger?.warn?.(error === undefined ? message : message + ': ' + describe(error));
    } catch {
      // Compatibility must never turn a logging failure into a tool failure.
    }
  }

  function readRuntime() {
    try {
      return ctx?.get?.('ptcRuntime');
    } catch (error) {
      warn('ptc-optimizer: could not read the PTC runtime', error);
      return undefined;
    }
  }

  /** Per-instance state consumed by the shared provider coordinator. */
  const registration = {
    settings,
    alive: true,
    currentProvider: undefined,
    attemptedInitializers: new WeakSet(),
    warn,
    ensure,
    markRecovered(exec) { recoveredExecs.add(exec); },
  };

  /**
   * Bring the visible runtime provider in line with the enabled options. Acquisition
   * and release are reference-counted per provider and shared with other instances.
   */
  function ensure() {
    if (disposed) return;
    const runtime = readRuntime();
    if (runtime === undefined || runtime === null) return;
    let next;
    try {
      next = unwrapService(runtime);
    } catch {
      next = runtime;
    }
    if (next === undefined || next === null) return;
    if (next !== provider) {
      if (provider !== undefined) {
        try {
          void Promise.resolve(releaseRuntimeProvider(provider, registration))
            .catch(error => warn('ptc-optimizer: skipped the runtime setup', error));
        } catch (error) {
          warn('ptc-optimizer: skipped the runtime setup', error);
        }
      }
      provider = next;
      try {
        acquireRuntimeProvider(next, registration, runtime);
      } catch (error) {
        warn('ptc-optimizer: skipped the runtime setup', error);
      }
      return;
    }
    try {
      refreshRuntimeProvider(next, registration, runtime);
    } catch (error) {
      warn('ptc-optimizer: skipped the runtime setup', error);
    }
  }

  if (settings.waitForUser) {
    try {
      waitAgent = createWaitAgentUnbounded({
        hasLiveSubagent: exec => hasLiveSubagent(ctx, exec?.agent),
      });
    } catch (error) {
      warn('ptc-optimizer: could not prepare unbounded wait_agent: ', error);
    }
  }
  try {
    offExecute = ctx.on('tools/execute', (exec, next) => {
      if (disposed) return next();
      if (exec !== null && typeof exec === 'object' && exec.parent !== undefined) {
        if (waitAgent !== undefined && exec.name === WAIT_AGENT_NAME) {
          try {
            waitAgent.wrap(exec.definition);
          } catch (error) {
            warn('ptc-optimizer: could not ignore the wait_agent timeout: ', error);
          }
        }
        let observed;
        try {
          observed = observeChildDispatch(exec);
        } catch {
          observed = undefined;
        }
        if (observed === undefined) return next();
        return withChildWaitContext(observed.control, async () => {
          try {
            return await next();
          } finally {
            observed.release();
          }
        });
      }
      if (exec === null || typeof exec !== 'object' || exec.name !== RUN_CODE_NAME) return next();
      try {
        ensure();
      } catch (error) {
        warn('ptc-optimizer: skipped the runtime setup', error);
      }
      if (!settings.recoverEnvironment && !settings.unboundedInteractive && !settings.waitForUser) return next();
      if (provider === undefined) return next();
      try {
        return enterRootDispatch(exec, provider, registration, next);
      } catch (error) {
        warn('ptc-optimizer: skipped the runtime setup', error);
        return next();
      }
    });
  } catch (error) {
    warn('ptc-optimizer: could not watch run_code dispatch', error);
  }
  if (settings.waitForUser) {
    // The question-wait clock only exists while waitForUser is enabled, so the
    // approval watcher is bound to the same switch. It is prepended and only
    // delegates: the decision an answerer returns is unchanged.
    try {
      offApproval = ctx.on(
        'approval/request',
        (request, next) => withApprovalWait(() => next()),
        { prepend: true },
      );
      if (typeof offApproval !== 'function') offApproval = undefined;
    } catch (error) {
      warn('ptc-optimizer: could not watch approval requests', error);
    }
  }
  try {
    ensure();
  } catch (error) {
    warn('ptc-optimizer: skipped the runtime setup', error);
  }

  /**
   * Read and clear the recovery marker of this exact call.
   * @param {any} exec
   * @returns {boolean}
   */
  function takeRecovery(exec) {
    if (exec === null || (typeof exec !== 'object' && typeof exec !== 'function')) return false;
    if (!recoveredExecs.has(exec)) return false;
    recoveredExecs.delete(exec);
    return true;
  }

  /**
   * Leave the provider's reference and release the initializer when this was the
   * last relevant holder; never rejects.
   * @returns {Promise<void>}
   */
  function dispose() {
    if (offExecute !== undefined) {
      try {
        offExecute();
      } catch (error) {
        warn('ptc-optimizer: could not stop watching run_code dispatch', error);
      }
      offExecute = undefined;
    }
    if (offApproval !== undefined) {
      try {
        offApproval();
      } catch (error) {
        warn('ptc-optimizer: could not stop watching approval requests', error);
      }
      offApproval = undefined;
    }
    if (waitAgent !== undefined) {
      try {
        waitAgent.dispose();
      } catch (error) {
        warn('ptc-optimizer: could not restore the wait_agent definition: ', error);
      }
      waitAgent = undefined;
    }
    if (disposed) return Promise.resolve();
    disposed = true;
    registration.alive = false;
    if (provider === undefined) return Promise.resolve();
    const target = provider;
    provider = undefined;
    try {
      return Promise.resolve(releaseRuntimeProvider(target, registration))
        .then(() => undefined, (error) => { warn('ptc-optimizer: skipped the runtime setup', error); });
    } catch (error) {
      warn('ptc-optimizer: skipped the runtime setup', error);
      return Promise.resolve();
    }
  }

  return { dispose, takeRecovery };
}
