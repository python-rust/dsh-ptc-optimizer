/**
 * Optional runtime compatibility layer for PTC programs.
 *
 * The layer is inert unless `ptcNoArgs`, `recoverEnvironment` or
 * `unboundedInteractive` is explicitly enabled. With all three off it never reads
 * `ctx.get('ptcRuntime')`, registers no hooks or initializers, does not touch
 * `wait_agent` or any definition, and `takeRecovery` is always false.
 *
 * With an opt-in enabled it registers one read-only `tools/execute` observer. Before
 * a root `run_code` dispatch it ensures the visible runtime provider carries the
 * requested patches (restoring the previous one on recomposition) and binds that
 * dispatch's exact execution in an AsyncLocalStorage store. The observer never
 * rewrites `exec`, its arguments or any definition, and its failures only log a
 * warning; diagnostics are unaffected.
 *
 * A recovery marker is stored on the exact root `run_code` execution object, never
 * on its agent, so concurrent tasks for the same agent cannot read or inherit one
 * another's marker. Recovery is only allowed while that dispatch is active, for the
 * spec this dispatch resolved, whose program matches `exec.arguments.code` and whose
 * state owner is the calling agent; nested runtime consumers and workflows keep
 * their own behavior. `takeRecovery(exec)` reads and clears the marker.
 *
 * `ptcNoArgs` uses only the official scoped-repl
 * `registerEnvironmentInitializer` seam: the existing `ENVIRONMENT_INITIALIZER` runs
 * once per new environment before its first program. The runtime reinstalls a fresh
 * `tools` namespace before every program, so later programs in the same environment
 * are not covered; programs are never rewritten. Registration is attempted once per
 * runtime provider (the seam rejects a second registration and rejects any after the
 * first admitted run). The returned disposer is owned here and called when the plugin
 * unloads or the provider is replaced; it drains the runtime's admitted runs and
 * releases its shared retained environments, affecting every consumer of that
 * provider. A failed cleanup is kept and retried on the next lifecycle touch because
 * the provider blocks execution until disposal succeeds.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_INTERACTIVE_TOOLS, installBoundedInteractiveDeadline } from './deadline.js';
import { installRetainedEnvironmentRecovery } from './environment.js';
import { ENVIRONMENT_INITIALIZER } from './ptc-noargs.js';
import { unwrapService } from './service-patch.js';

/** The reserved PTC transport every root program call uses. */
const RUN_CODE_NAME = 'run_code';

/** The root `run_code` dispatch currently on the async call path. */
const currentRun = new AsyncLocalStorage();

/**
 * Initializer disposers whose cleanup failed, keyed by runtime provider. The host
 * keeps blocking execution until a disposer succeeds on retry, so a failed release
 * must survive the plugin instance that started it.
 */
const pendingInitializerCleanup = new WeakMap();

/** @param {unknown} error */
function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Normalize the configuration this layer consumes; the defaults stay off.
 * @param {unknown} config
 * @returns {{ ptcNoArgs: boolean, recoverEnvironment: boolean, unboundedInteractive: boolean, interactiveTools: string[] }}
 */
function readSettings(config) {
  const raw = config !== null && typeof config === 'object' ? config : {};
  const listed = Array.isArray(raw.interactiveTools)
    ? raw.interactiveTools.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean)
    : [...DEFAULT_INTERACTIVE_TOOLS];
  return {
    ptcNoArgs: raw.ptcNoArgs === true,
    recoverEnvironment: raw.recoverEnvironment === true,
    unboundedInteractive: raw.unboundedInteractive === true,
    interactiveTools: [...new Set(listed)],
  };
}

/** @param {any} runtime */
function readRuntimeValue(runtime, key) {
  const value = runtime?.[key];
  if (typeof value !== 'function') return value;
  try {
    return value.call(runtime);
  } catch {
    return undefined;
  }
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
  if (!settings.ptcNoArgs && !settings.recoverEnvironment && !settings.unboundedInteractive) {
    return {
      dispose() { return Promise.resolve(); },
      takeRecovery() { return false; },
    };
  }

  const recoveredExecs = new WeakSet();
  const attemptedProviders = new WeakSet();
  const releasing = new WeakMap();
  let disposed = false;
  let provider;
  let offExecute;
  let restoreResolve;
  let restoreRun;
  let initializer;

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

  /**
   * Claim the single root resolve of the current `run_code` dispatch. Only a resolve
   * through the tracked provider for the dispatched program is the root's own; a
   * resolve naming another state owner is not either. A mismatch leaves the claim
   * available for the real call instead of consuming it.
   * @param {any} request
   * @param {any} origin - provider whose `resolve` wrapper made the call.
   * @returns {{ bound: boolean } | undefined} whether the explicit call budget was left unset.
   */
  function claimRootResolve(request, origin) {
    if (disposed) return undefined;
    const store = currentRun.getStore();
    if (store === undefined || store === null || store.active !== true || store.rootResolved === true) return undefined;
    const exec = store.exec;
    if (exec === null || typeof exec !== 'object' || exec.name !== RUN_CODE_NAME || exec.parent !== undefined) return undefined;
    if (provider === undefined || origin !== provider) return undefined;
    if (request === null || typeof request !== 'object') return undefined;
    const code = exec.arguments?.code;
    if (typeof code !== 'string' || request.program !== code) return undefined;
    if (request.stateOwner !== undefined && (exec.agent === undefined || request.stateOwner !== exec.agent)) return undefined;
    store.rootResolved = true;
    return { bound: exec.arguments?.timeoutMs === undefined };
  }

  /**
   * Remember the exact spec the root resolve returns to the host.
   * @param {any} spec
   */
  function recordRootSpec(spec) {
    if (disposed) return;
    const store = currentRun.getStore();
    if (store === undefined || store === null || store.active !== true || store.rootResolved !== true) return;
    store.spec = spec;
  }

  /**
   * Whether this run spec is the active root `run_code` call's own spec.
   * @param {any} spec
   * @returns {boolean}
   */
  function isRootRun(spec) {
    if (disposed) return false;
    const store = currentRun.getStore();
    if (store === undefined || store === null || store.active !== true) return false;
    const exec = store.exec;
    if (exec === null || typeof exec !== 'object') return false;
    if (exec.name !== RUN_CODE_NAME || exec.parent !== undefined) return false;
    if (spec === null || typeof spec !== 'object' || store.spec !== spec) return false;
    if (exec.arguments?.code !== spec.program) return false;
    return exec.agent !== undefined && spec.stateOwner === exec.agent;
  }

  /**
   * Record a completed recovery on the exact executing call.
   * @param {object} owner - the state owner the runtime released and retried.
   */
  function markRecovered(owner) {
    if (disposed) return;
    const store = currentRun.getStore();
    if (store === undefined || store === null || store.active !== true) return;
    const exec = store.exec;
    if (exec === null || typeof exec !== 'object') return;
    if (exec.name !== RUN_CODE_NAME || exec.parent !== undefined) return;
    if (exec.agent === undefined || owner !== exec.agent) return;
    recoveredExecs.add(exec);
  }

  /**
   * Call one initializer disposer once, keeping it for a retry when cleanup fails.
   * @param {{ provider: object, dispose: () => unknown }} entry
   * @returns {Promise<boolean>} true when cleanup completed.
   */
  function releaseInitializer(entry) {
    const running = releasing.get(entry.dispose);
    if (running !== undefined) return running;
    const attempt = Promise.resolve().then(async () => {
      try {
        await entry.dispose();
        if (pendingInitializerCleanup.get(entry.provider) === entry.dispose) pendingInitializerCleanup.delete(entry.provider);
        return true;
      } catch (error) {
        pendingInitializerCleanup.set(entry.provider, entry.dispose);
        warn('ptc-optimizer: could not release the environment initializer', error);
        return false;
      } finally {
        releasing.delete(entry.dispose);
      }
    });
    releasing.set(entry.dispose, attempt);
    return attempt;
  }

  function scheduleEnsure() {
    queueMicrotask(() => {
      if (disposed) return;
      try {
        ensure();
      } catch (error) {
        warn('ptc-optimizer: skipped the runtime setup', error);
      }
    });
  }

  /** @param {object} target */
  function retryPendingCleanup(target) {
    const pending = pendingInitializerCleanup.get(target);
    if (pending === undefined) return;
    void releaseInitializer({ provider: target, dispose: pending }).then((released) => {
      if (released && !disposed) scheduleEnsure();
    });
  }

  /**
   * Register the no-argument initializer once on a scoped-repl provider.
   * @param {any} runtime
   * @param {object} target
   */
  function registerInitializer(runtime, target) {
    attemptedProviders.add(target);
    const scopedRepl = readRuntimeValue(runtime, 'language') === 'typescript'
      && readRuntimeValue(runtime, 'programFormat') === 'scoped-repl';
    const host = typeof target?.registerEnvironmentInitializer === 'function' ? target : runtime;
    if (!scopedRepl || typeof host?.registerEnvironmentInitializer !== 'function') {
      warn('ptc-optimizer: skipped the no-argument environment initializer: the PTC runtime does not support scoped-repl environment initialization');
      return;
    }
    let dispose;
    try {
      dispose = host.registerEnvironmentInitializer(ENVIRONMENT_INITIALIZER);
    } catch (error) {
      warn('ptc-optimizer: skipped the no-argument environment initializer', error);
      return;
    }
    if (typeof dispose !== 'function') {
      warn('ptc-optimizer: the PTC runtime did not return an environment initializer disposer');
      return;
    }
    initializer = { provider: target, dispose };
  }

  function restorePatches() {
    for (const [restore, method] of [[restoreResolve, 'resolve'], [restoreRun, 'run']]) {
      if (restore === undefined) continue;
      try {
        restore();
      } catch (error) {
        warn('ptc-optimizer: could not restore the runtime ' + method + ' method', error);
      }
    }
    restoreResolve = undefined;
    restoreRun = undefined;
  }

  /** @param {object} target */
  function takeInitializer(target) {
    if (initializer === undefined || initializer.provider !== target) return undefined;
    const current = initializer;
    initializer = undefined;
    return current;
  }

  /** @param {object} target */
  function releaseCurrent(target) {
    restorePatches();
    const current = takeInitializer(target);
    if (current !== undefined) void releaseInitializer(current);
  }

  /**
   * Bring the visible runtime provider in line with the enabled options. Installs
   * lazily, releases the previous provider's resources on recomposition, and leaves
   * everything untouched when no runtime is visible.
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
      if (provider !== undefined) releaseCurrent(provider);
      provider = next;
      retryPendingCleanup(next);
    }
    if (settings.unboundedInteractive || settings.recoverEnvironment) {
      try {
        const restored = installBoundedInteractiveDeadline(runtime, {
          tools: settings.unboundedInteractive ? settings.interactiveTools : [],
          claim: claimRootResolve,
          record: recordRootSpec,
        });
        if (restored !== undefined) restoreResolve = restored;
      } catch (error) {
        warn('ptc-optimizer: could not install the runtime resolve policy', error);
      }
    }
    if (settings.recoverEnvironment) {
      try {
        const restored = installRetainedEnvironmentRecovery(runtime, { onRecovered: markRecovered, isRootRun });
        if (restored !== undefined) restoreRun = restored;
      } catch (error) {
        warn('ptc-optimizer: could not install the retained-environment recovery', error);
      }
    }
    if (settings.ptcNoArgs && initializer === undefined
      && !attemptedProviders.has(next) && !pendingInitializerCleanup.has(next)) {
      registerInitializer(runtime, next);
    }
  }

  try {
    offExecute = ctx.on('tools/execute', (exec, next) => {
      if (disposed) return next();
      if (exec === null || typeof exec !== 'object' || exec.name !== RUN_CODE_NAME || exec.parent !== undefined) return next();
      try {
        ensure();
      } catch (error) {
        warn('ptc-optimizer: skipped the runtime setup', error);
      }
      if (!settings.recoverEnvironment && !settings.unboundedInteractive) return next();
      const store = { exec, active: true, rootResolved: false, spec: undefined };
      return currentRun.run(store, async () => {
        try {
          return await next();
        } finally {
          store.active = false;
          store.spec = undefined;
        }
      });
    });
  } catch (error) {
    warn('ptc-optimizer: could not watch run_code dispatch', error);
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
   * Restore runtime methods and release the initializer; never rejects.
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
    disposed = true;
    if (provider === undefined) return Promise.resolve();
    const target = provider;
    restorePatches();
    provider = undefined;
    const tasks = [];
    const current = takeInitializer(target);
    if (current !== undefined) tasks.push(releaseInitializer(current));
    const pending = pendingInitializerCleanup.get(target);
    if (pending !== undefined && pending !== current?.dispose) {
      tasks.push(releaseInitializer({ provider: target, dispose: pending }));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  return { dispose, takeRecovery };
}
