/**
 * Shared coordination for the optional PTC runtime compatibility policies.
 *
 * One wrapped provider is visible to every plugin instance in the process. The
 * provider, not an individual plugin instance, owns the resolve/run wrappers and
 * the official environment-initializer slot. This module reference-counts those
 * installations per provider and keeps only the installation layer shared: which
 * tools, budget, recovery and question-wait guard apply is decided from the observers
 * that actually joined the current root `run_code` dispatch.
 *
 * A dispatch is bound in AsyncLocalStorage for its exact root execution. Multiple
 * observers for the same execution add themselves to one dispatch record, so the
 * budget tools are the union of the unboundedInteractive observers in that dispatch
 * (never a provider-wide union), recovery requires an active recoverEnvironment
 * observer, and the question-wait guard requires an active waitForUser observer for
 * the same provider. When the root execution carries a host Symbol token, that guard
 * hands its pause/resume to the matching ask_user_question or wait_agent child
 * `tools/execute`; token-less isolated runtimes keep the binding-call fallback. A matching child
 * dispatch also enters that guard's async context for the duration of the child
 * call, so an approval requested by the child's own tool body (a widening
 * `sandbox_permissions` retry, for example) pauses the same execution budget; the
 * approval channel itself is a plain `approval/request` listener in `./runtime.js`.
 * Observers for another execution, another provider
 * or a nested call never see or consume a claim. An instance that disposes drops out
 * of live dispatch participation immediately; the last reference to a wrapper or the
 * initializer restores or releases it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { installBoundedInteractiveDeadline } from './deadline.js';
import { installRetainedEnvironmentRecovery } from './environment.js';
import { ENVIRONMENT_INITIALIZER } from './ptc-noargs.js';
import { runWithQuestionWait } from './question-wait.js';
import { restoreMethod } from './service-patch.js';

const RUN_CODE_NAME = 'run_code';
const ASK_USER_QUESTION_NAME = 'ask_user_question';
const WAIT_AGENT_NAME = 'wait_agent';

/** Active question-wait controls keyed by the host root execution token. */
const questionWaitRoots = new Map();

/** Marks the lightweight resolve wrapper that only records a root spec for dispatch identity. */
const RECOVERY_RESOLVE_MARK = Symbol.for('dsh-ptc-optimizer/recovery-resolve');

/** The root dispatch currently on the async call path, shared by all instances. */
const dispatchStorage = new AsyncLocalStorage();

/**
 * The run whose child tool dispatch is currently on the async call path. Set only
 * around a child `tools/execute` dispatch whose parent token belongs to a registered
 * root, so an approval requested while that child's tool body runs can pause the
 * run's execution budget. Nested dispatches inherit the enclosing store.
 */
const childDispatchStorage = new AsyncLocalStorage();

/** Shared state keyed by the unwrapped runtime provider. */
const providerStates = new WeakMap();

/**
 * Initializer disposers whose cleanup failed, keyed by provider. The host keeps
 * blocking execution until a disposer succeeds, so a failed cleanup survives the
 * instance that started it and is retried on the next lifecycle touch.
 */
const pendingInitializerCleanup = new WeakMap();

/** Cleanup attempts already running, keyed by disposer, so retries are not doubled. */
const releasingInitializers = new WeakMap();

/** @param {any} source @param {string} key */
function readRuntimeValue(source, key) {
  const value = source?.[key];
  if (typeof value !== 'function') return value;
  try {
    return value.call(source);
  } catch {
    return undefined;
  }
}

/** @param {object} provider */
function stateFor(provider) {
  let state = providerStates.get(provider);
  if (state === undefined) {
    state = {
      provider,
      registrations: new Set(),
      budgetRefs: 0,
      specRefs: 0,
      runRefs: 0,
      restoreResolve: undefined,
      resolveKind: undefined,
      resolveWrapper: undefined,
      resolveOriginal: undefined,
      resolveRuntimeProxy: undefined,
      resolveBlocked: false,
      restoreRun: undefined,
      currentRuntime: undefined,
      initializer: undefined,
      initializerHolders: new Set(),
      initializerCleanup: undefined,
    };
    providerStates.set(provider, state);
  }
  return state;
}

/** @param {object} state */
function safeEnsureHolders(state) {
  for (const holder of [...state.initializerHolders]) {
    if (holder.alive !== true) continue;
    try {
      holder.ensure();
    } catch (error) {
      holder.warn('ptc-optimizer: skipped the runtime setup', error);
    }
  }
}

/**
 * Run one disposer once, keeping a failed cleanup for a later retry.
 * @param {object} provider
 * @param {() => unknown} dispose
 * @param {(message: string, error?: unknown) => void} warn
 * @returns {Promise<boolean>}
 */
function releaseDisposer(provider, dispose, warn) {
  const running = releasingInitializers.get(dispose);
  if (running !== undefined) return running;
  const attempt = Promise.resolve().then(async () => {
    try {
      await dispose();
      if (pendingInitializerCleanup.get(provider) === dispose) pendingInitializerCleanup.delete(provider);
      return true;
    } catch (error) {
      pendingInitializerCleanup.set(provider, dispose);
      warn('ptc-optimizer: could not release the environment initializer', error);
      return false;
    } finally {
      releasingInitializers.delete(dispose);
    }
  });
  releasingInitializers.set(dispose, attempt);
  return attempt;
}

/** @param {object} state @param {{ dispose: () => unknown }} entry @param {(message: string, error?: unknown) => void} warn */
function beginInitializerCleanup(state, entry, warn) {
  if (state.initializerCleanup !== undefined) return state.initializerCleanup;
  const attempt = releaseDisposer(state.provider, entry.dispose, warn).then((released) => {
    if (state.initializerCleanup === attempt) state.initializerCleanup = undefined;
    if (released) queueMicrotask(() => safeEnsureHolders(state));
    return released;
  });
  state.initializerCleanup = attempt;
  return attempt;
}

/** @param {object} state @param {(message: string, error?: unknown) => void} warn */
function retryPendingCleanup(state, warn) {
  if (state.initializerCleanup !== undefined) return state.initializerCleanup;
  const pending = pendingInitializerCleanup.get(state.provider);
  if (pending === undefined) return undefined;
  const attempt = releaseDisposer(state.provider, pending, warn).then((released) => {
    if (state.initializerCleanup === attempt) state.initializerCleanup = undefined;
    if (released) queueMicrotask(() => safeEnsureHolders(state));
    return released;
  });
  state.initializerCleanup = attempt;
  return attempt;
}

/**
 * Register the shared official initializer when this holder is the first to need
 * it. A holder that joins an existing registration only shares it; unsupported
 * runtimes and rejected registrations are not retried by the same instance.
 * @param {object} state @param {any} registration @param {any} runtimeProxy
 */
function tryRegisterInitializer(state, registration, runtimeProxy) {
  if (registration.alive !== true || !state.initializerHolders.has(registration)) return;
  if (state.initializer !== undefined || state.initializerCleanup !== undefined) return;
  if (pendingInitializerCleanup.has(state.provider)) return;
  if (registration.attemptedInitializers.has(state.provider)) return;
  registration.attemptedInitializers.add(state.provider);
  const runtime = runtimeProxy ?? state.currentRuntime;
  const host = typeof state.provider?.registerEnvironmentInitializer === 'function'
    ? state.provider
    : runtime;
  const scopedRepl = readRuntimeValue(runtime, 'language') === 'typescript'
    && readRuntimeValue(runtime, 'programFormat') === 'scoped-repl';
  if (!scopedRepl || typeof host?.registerEnvironmentInitializer !== 'function') {
    registration.warn('ptc-optimizer: skipped the no-argument environment initializer: the PTC runtime does not support scoped-repl environment initialization');
    return;
  }
  let dispose;
  try {
    dispose = host.registerEnvironmentInitializer(ENVIRONMENT_INITIALIZER);
  } catch (error) {
    registration.warn('ptc-optimizer: skipped the no-argument environment initializer', error);
    return;
  }
  if (typeof dispose !== 'function') {
    registration.warn('ptc-optimizer: the PTC runtime did not return an environment initializer disposer');
    return;
  }
  state.initializer = { dispose };
}

/** @param {object} state @param {any} request @param {any} origin */
function claimRootResolve(state, request, origin) {
  if (origin !== state.provider) return undefined;
  const store = dispatchStorage.getStore();
  if (store === undefined || store === null || store.active !== true) return undefined;
  const exec = store.exec;
  if (exec === null || typeof exec !== 'object' || exec.name !== RUN_CODE_NAME || exec.parent !== undefined) return undefined;
  const code = exec.arguments?.code;
  if (typeof code !== 'string') return undefined;
  if (request === null || typeof request !== 'object' || request.program !== code) return undefined;
  if (request.stateOwner !== undefined && (exec.agent === undefined || request.stateOwner !== exec.agent)) return undefined;
  const participants = liveParticipants(store, state.provider);
  if (participants.length === 0) return undefined;
  let claim = store.claims.get(state.provider);
  if (claim !== undefined && claim.rootResolved === true) return undefined;
  if (claim === undefined) {
    claim = { rootResolved: false, spec: undefined };
    store.claims.set(state.provider, claim);
  }
  claim.rootResolved = true;
  const unbounded = participants.filter(participant => participant.settings.unboundedInteractive === true);
  return {
    bound: exec.arguments?.timeoutMs === undefined && unbounded.length > 0,
    tools: unboundedTools(unbounded),
  };
}

/** @param {object} state @param {any} spec */
function recordRootSpec(state, spec) {
  const store = dispatchStorage.getStore();
  if (store === undefined || store === null || store.active !== true) return;
  const claim = store.claims.get(state.provider);
  if (claim === undefined || claim.rootResolved !== true) return;
  claim.spec = spec;
}

/** @param {object} state @param {any} spec */
function isRootRun(state, spec) {
  const store = dispatchStorage.getStore();
  if (store === undefined || store === null || store.active !== true) return false;
  const exec = store.exec;
  if (exec === null || typeof exec !== 'object') return false;
  if (exec.name !== RUN_CODE_NAME || exec.parent !== undefined) return false;
  if (spec === null || typeof spec !== 'object') return false;
  const recovery = liveParticipants(store, state.provider)
    .some(participant => participant.settings.recoverEnvironment === true);
  if (!recovery) return false;
  const claim = store.claims.get(state.provider);
  if (claim === undefined || claim.rootResolved !== true || claim.spec !== spec) return false;
  if (exec.arguments?.code !== spec.program) return false;
  return exec.agent !== undefined && spec.stateOwner === exec.agent;
}

/**
 * Whether the spec carries the host root run_code tools binding and one of its
 * generation markers. Only used when the host omitted stateOwner (a sandbox change
 * releases retained state), never to widen recovery or budget decisions.
 * @param {any} spec
 * @returns {boolean}
 */
function hasRunCodeToolsBinding(spec) {
  let discardCompletion = false;
  let bindings;
  try {
    discardCompletion = spec.discardCompletion === true;
    bindings = spec.bindings;
  } catch {
    return false;
  }
  if (!Array.isArray(bindings)) return false;
  let tools;
  for (const namespace of bindings) {
    if (namespace === null || typeof namespace !== 'object') continue;
    let global;
    let functions;
    let errorClass = false;
    try {
      global = namespace.global;
      functions = namespace.functions;
      errorClass = Object.prototype.hasOwnProperty.call(namespace, 'errorClass');
    } catch {
      continue;
    }
    if (global !== 'tools' || functions === null || typeof functions !== 'object') continue;
    if (tools !== undefined) return false;
    tools = { errorClass };
  }
  if (tools === undefined) return false;
  return discardCompletion || tools.errorClass;
}

/**
 * The exact root execution for a qualified waitForUser spec, or undefined.
 * @param {object} state @param {any} spec
 * @returns {any}
 */
function questionRootExec(state, spec) {
  const store = dispatchStorage.getStore();
  if (store === undefined || store === null || store.active !== true) return undefined;
  const exec = store.exec;
  if (exec === null || typeof exec !== 'object') return undefined;
  if (exec.name !== RUN_CODE_NAME || exec.parent !== undefined) return undefined;
  if (spec === null || typeof spec !== 'object') return undefined;
  const waiting = liveParticipants(store, state.provider)
    .some(participant => participant.settings.waitForUser === true);
  if (!waiting) return undefined;
  const claim = store.claims.get(state.provider);
  if (claim === undefined || claim.rootResolved !== true || claim.spec !== spec) return undefined;
  if (exec.arguments?.code !== spec.program) return undefined;
  if (spec.stateOwner !== undefined) {
    return exec.agent !== undefined && spec.stateOwner === exec.agent ? exec : undefined;
  }
  // A sandbox-policy change makes the host omit stateOwner while still using the
  // real root run_code tools binding (discardCompletion and/or errorClass). The
  // exact resolved spec, provider, active root dispatch and program were already
  // established above; these markers keep direct callers without an owner out.
  return hasRunCodeToolsBinding(spec) ? exec : undefined;
}

/**
 * Whether this exact resolved spec belongs to the current root dispatch and a
 * waitForUser observer participates in it. The question-wait module decides whether
 * the spec carries a finite deadline and a usable ask_user_question or wait_agent binding; this
 * wrapper does not inspect the program. An explicit owner must
 * match the dispatch agent; an owner omitted by the host after a sandbox change is
 * accepted only with the real run_code tools binding markers.
 * @param {object} state @param {any} spec
 */
function isQuestionRootRun(state, spec) {
  return questionRootExec(state, spec) !== undefined;
}

/**
 * Register one root run's question-wait controls so a later ask_user_question
 * tools/execute dispatch with the same root token can pause it. The map is cleaned
 * when the root run settles; duplicate tokens are ignored.
 * @param {symbol} token
 * @param {{ pause: () => boolean, resume: () => void, markExecuted?: () => void }} control
 * @returns {(() => void) | undefined}
 */
function registerQuestionWaitControl(token, control) {
  if (typeof token !== 'symbol' || control === null || typeof control !== 'object') return undefined;
  if (typeof control.pause !== 'function' || typeof control.resume !== 'function') return undefined;
  if (questionWaitRoots.has(token)) return () => {};
  const entry = { control, children: new Set() };
  questionWaitRoots.set(token, entry);
  return () => {
    if (questionWaitRoots.get(token) === entry) questionWaitRoots.delete(token);
    entry.children.clear();
  };
}

/**
 * Host-token handoff for one child subcall of a registered root run.
 *
 * A matching child `tools/execute` proves this root executed. A real
 * `ask_user_question` or `wait_agent` dispatch pauses immediately and is paused once
 * even when several instances observe it. Every other matching child is returned without an
 * immediate pause so the caller can enter {@link withChildWaitContext}: an approval
 * requested by that child's tool body then pauses the same budget through
 * {@link withApprovalWait}.
 * @param {any} exec
 * @returns {{ control: { pause: () => boolean, resume: () => void }, release: () => void } | undefined}
 */
export function observeChildDispatch(exec) {
  if (exec === null || typeof exec !== 'object') return undefined;
  let parent;
  let name;
  try {
    parent = exec.parent;
    name = exec.name;
  } catch {
    return undefined;
  }
  if (parent === null || typeof parent !== 'object') return undefined;
  let token;
  try {
    token = parent.token;
  } catch {
    return undefined;
  }
  if (typeof token !== 'symbol') return undefined;
  const entry = questionWaitRoots.get(token);
  if (entry === undefined) return undefined;
  try {
    entry.control.markExecuted?.();
  } catch {
    // Evidence for timeout wording must never fail the host dispatch.
  }
  let paused = false;
  if ((name === ASK_USER_QUESTION_NAME || name === WAIT_AGENT_NAME) && !entry.children.has(exec)) {
    try {
      paused = entry.control.pause() === true;
    } catch {
      paused = false;
    }
    if (paused) entry.children.add(exec);
  }
  let released = false;
  return {
    control: entry.control,
    release() {
      if (released) return;
      released = true;
      if (!paused) return;
      entry.children.delete(exec);
      try {
        entry.control.resume();
      } catch {
        // A closing run must not let cleanup fail a host dispatch.
      }
    },
  };
}

/**
 * Run one matching child dispatch inside its root run's wait context. An approval
 * requested while that child's tool body runs then reaches {@link withApprovalWait}
 * with the root's control. The store nests: an inner dispatch of the same root reuses
 * the existing context.
 * @param {{ pause: () => boolean, resume: () => void }} control
 * @param {() => any} run
 * @returns {any}
 */
export function withChildWaitContext(control, run) {
  if (typeof run !== 'function') return undefined;
  if (control === null || typeof control !== 'object') return run();
  const store = childDispatchStorage.getStore();
  if (store !== undefined && store !== null && store.control === control) return run();
  return childDispatchStorage.run({ control }, run);
}

/**
 * Pause the enclosing run's execution budget while one approval request is pending.
 * Outside a matching child dispatch (native tool use, another run, another agent)
 * this delegates untouched, so no other budget changes. The pause is released on
 * every settlement, including a synchronous throw and an async rejection; a control
 * that already timed out is not paused.
 * @param {() => any} run
 * @returns {any}
 */
export function withApprovalWait(run) {
  if (typeof run !== 'function') return run;
  const store = childDispatchStorage.getStore();
  const control = store === undefined || store === null ? undefined : store.control;
  if (control === null || typeof control !== 'object'
    || typeof control.pause !== 'function' || typeof control.resume !== 'function') {
    return run();
  }
  let paused = false;
  try {
    paused = control.pause() === true;
  } catch {
    paused = false;
  }
  if (!paused) return run();
  const release = () => {
    try {
      control.resume();
    } catch {
      // A closing run must not let cleanup fail a host approval dispatch.
    }
  };
  let pending;
  try {
    pending = run();
  } catch (error) {
    release();
    throw error;
  }
  return Promise.resolve(pending).then(
    (value) => { release(); return value; },
    (error) => { release(); throw error; },
  );
}

/** @param {object} state @param {any} spec */
function questionWaitOptions(state, spec) {
  const exec = questionRootExec(state, spec);
  if (exec === undefined) return undefined;
  let token;
  try {
    token = exec.token;
  } catch {
    return undefined;
  }
  // Real host executions carry a non-registered Symbol token. Isolated runtimes
  // without one keep the binding-call pause fallback in question-wait.js.
  if (typeof token !== 'symbol') return undefined;
  return {
    rootToken: token,
    register: control => registerQuestionWaitControl(token, control),
  };
}

/** @param {object} state @param {object} owner */
function markRecovered(state, owner) {
  const store = dispatchStorage.getStore();
  if (store === undefined || store === null || store.active !== true) return;
  const exec = store.exec;
  if (exec === null || typeof exec !== 'object') return;
  if (exec.name !== RUN_CODE_NAME || exec.parent !== undefined) return;
  if (exec.agent === undefined || owner !== exec.agent) return;
  for (const participant of liveParticipants(store, state.provider)) {
    if (participant.settings.recoverEnvironment !== true) continue;
    try {
      participant.registration.markRecovered?.(exec);
    } catch {
      // A recovery marker must not turn a recovered run into a failure.
    }
  }
}

/**
 * Install the budget resolve wrapper, or the non-budget root-spec recorder when no
 * unboundedInteractive instance needs a budget wrapper. Recovery and the
 * waitForUser guard both need the exact root spec, but neither may install or
 * clear the budget policy. The two wrappers never stack.
 * @param {object} state
 * @param {(message: string, error?: unknown) => void} warn
 */
function ensureResolveWrapper(state, warn) {
  const needBudget = state.budgetRefs > 0;
  const needSpec = state.specRefs > 0;
  if (!needBudget && !needSpec) {
    state.resolveBlocked = false;
    if (state.restoreResolve !== undefined) {
      const restore = state.restoreResolve;
      state.restoreResolve = undefined;
      state.resolveKind = undefined;
      try {
        restore();
      } catch (error) {
        warn('ptc-optimizer: could not restore the runtime resolve method', error);
      }
    }
    state.resolveWrapper = undefined;
    state.resolveOriginal = undefined;
    state.resolveRuntimeProxy = undefined;
    return;
  }
  const wanted = needBudget ? 'budget' : 'recovery';
  if (state.resolveBlocked === true) return;
  if (state.resolveKind === wanted && state.restoreResolve !== undefined) {
    if (wanted === 'budget' && state.resolveRuntimeProxy !== state.currentRuntime) {
      let owned = false;
      try {
        owned = state.provider?.resolve === state.resolveWrapper;
      } catch {
        owned = false;
      }
      if (!owned) {
        state.resolveBlocked = true;
        warn('ptc-optimizer: could not refresh the runtime resolve policy: it was replaced by another owner');
        return;
      }
      try {
        const restored = installBoundedInteractiveDeadline(state.currentRuntime ?? state.provider, {
          tools: [],
          claim: (request, origin) => claimRootResolve(state, request, origin),
          record: spec => recordRootSpec(state, spec),
        });
        if (restored !== undefined) {
          state.restoreResolve = restored;
          state.resolveRuntimeProxy = state.currentRuntime;
        }
      } catch (error) {
        warn('ptc-optimizer: could not install the runtime resolve policy', error);
      }
    }
    return;
  }
  if (state.restoreResolve !== undefined) {
    let owned = state.resolveWrapper === undefined;
    let reverted = false;
    if (state.resolveWrapper !== undefined) {
      try {
        const current = state.provider?.resolve;
        owned = current === state.resolveWrapper;
        reverted = state.resolveOriginal !== undefined && current === state.resolveOriginal;
      } catch {
        owned = false;
      }
    }
    const restore = state.restoreResolve;
    state.restoreResolve = undefined;
    state.resolveKind = undefined;
    let restoreFailed = false;
    try {
      restore();
    } catch (error) {
      restoreFailed = true;
      warn('ptc-optimizer: could not restore the runtime resolve method', error);
    }
    state.resolveWrapper = undefined;
    state.resolveOriginal = undefined;
    state.resolveRuntimeProxy = undefined;
    if (restoreFailed || (!owned && !reverted)) {
      if (!restoreFailed) {
        warn('ptc-optimizer: could not restore the runtime resolve method: it was replaced by another owner');
      }
      state.resolveBlocked = true;
      return;
    }
  }
  if (wanted === 'budget') {
    try {
      const before = state.provider?.resolve;
      const restored = installBoundedInteractiveDeadline(state.currentRuntime ?? state.provider, {
        tools: [],
        claim: (request, origin) => claimRootResolve(state, request, origin),
        record: spec => recordRootSpec(state, spec),
      });
      if (restored !== undefined) {
        state.restoreResolve = restored;
        state.resolveKind = 'budget';
        state.resolveWrapper = state.provider?.resolve;
        state.resolveOriginal = before;
        state.resolveRuntimeProxy = state.currentRuntime;
      }
    } catch (error) {
      warn('ptc-optimizer: could not install the runtime resolve policy', error);
    }
    return;
  }
  try {
    const before = state.provider?.resolve;
    const restored = installRecoverySpecRecorder(state);
    if (restored !== undefined) {
      state.restoreResolve = restored;
      state.resolveKind = 'recovery';
      state.resolveWrapper = state.provider?.resolve;
      state.resolveOriginal = before;
      state.resolveRuntimeProxy = state.currentRuntime;
    }
  } catch (error) {
    warn('ptc-optimizer: could not install the retained-environment recovery', error);
  }
}

/**
 * A resolve wrapper with no budget behavior: it only records the exact spec of a
 * root dispatch with a recoverEnvironment or waitForUser observer.
 * @param {object} state
 * @returns {(() => void) | undefined}
 */
function installRecoverySpecRecorder(state) {
  const provider = state.provider;
  const resolve = provider?.resolve;
  if (typeof resolve !== 'function') return undefined;
  const token = Symbol('ptc-optimizer/recovery-resolve-owner');
  const live = {
    owner: token, original: resolve, hadOwn: Object.hasOwn(provider, 'resolve'), retired: false,
  };
  const wrapped = function resolveForRetainedEnvironment(request) {
    const spec = resolve.call(this, request);
    if (live.retired === true) return spec;
    try {
      const outcome = claimRootResolve(state, request, provider);
      if (outcome !== undefined) recordRootSpec(state, spec);
    } catch {
      // Recording a recovery spec must never fail the host's resolve.
    }
    return spec;
  };
  wrapped[RECOVERY_RESOLVE_MARK] = live;
  provider.resolve = wrapped;
  return () => {
    if (live.owner !== token) return;
    live.owner = undefined;
    live.retired = true;
    restoreMethod(provider, 'resolve', wrapped, live.hadOwn, live.original);
  };
}

/** @param {object} state @param {(message: string, error?: unknown) => void} warn */
function ensureRunWrapper(state, warn) {
  if (state.restoreRun !== undefined) return;
  try {
    const restored = installRetainedEnvironmentRecovery(state.currentRuntime ?? state.provider, {
      onRecovered: owner => markRecovered(state, owner),
      isRootRun: spec => isRootRun(state, spec),
      stillInScope: spec => isRootRun(state, spec),
      questionWait: (spec, invoke) => runWithQuestionWait(spec, invoke, questionWaitOptions(state, spec)),
      isQuestionWaitAllowed: spec => isQuestionRootRun(state, spec),
    });
    if (restored !== undefined) state.restoreRun = restored;
  } catch (error) {
    warn('ptc-optimizer: could not install the retained-environment recovery', error);
  }
}

/** @param {any} store @param {object} provider */
function liveParticipants(store, provider) {
  const participants = [];
  for (const participant of store.participants) {
    const registration = participant.registration;
    if (participant.provider !== provider) continue;
    if (registration.alive !== true || registration.currentProvider !== provider) continue;
    participants.push(participant);
  }
  return participants;
}

/** @param {Array<{ settings: { interactiveTools: string[] } }>} participants */
function unboundedTools(participants) {
  const tools = new Set();
  for (const participant of participants) {
    for (const tool of participant.settings.interactiveTools) {
      if (typeof tool === 'string' && tool.length > 0) tools.add(tool);
    }
  }
  return [...tools];
}

/** @param {any} store @param {{ provider: object, registration: any, settings: any }} participant */
function leaveDispatch(store, participant) {
  store.participants.delete(participant);
  if (store.participants.size === 0) {
    store.active = false;
    store.claims.clear();
  }
}

/**
 * Join the shared dispatch record for this root execution, adding this observer
 * before the rest of the waterfall runs. Observers later in the same waterfall
 * join the same record; each removes itself when its `next()` settles, and the
 * record stops accepting claims when the last participant leaves.
 * @param {any} exec
 * @param {object} provider
 * @param {any} registration
 * @param {() => any} next
 * @returns {any}
 */
export function enterRootDispatch(exec, provider, registration, next) {
  const participant = { provider, registration, settings: registration.settings };
  const current = dispatchStorage.getStore();
  if (current !== undefined && current !== null && current.active === true && current.exec === exec) {
    current.participants.add(participant);
    return (async () => {
      try {
        return await next();
      } finally {
        leaveDispatch(current, participant);
      }
    })();
  }
  const store = { exec, active: true, participants: new Set([participant]), claims: new Map() };
  return dispatchStorage.run(store, async () => {
    try {
      return await next();
    } finally {
      leaveDispatch(store, participant);
    }
  });
}

/**
 * Hold the shared provider's capabilities for one plugin instance.
 * @param {object} provider - unwrapped runtime provider.
 * @param {any} registration - per-instance hook used by the coordinator.
 * @param {any} runtimeProxy - service value read from the context (may carry getters).
 */
export function acquireRuntimeProvider(provider, registration, runtimeProxy) {
  const state = stateFor(provider);
  if (state.registrations.has(registration)) return;
  state.registrations.add(registration);
  registration.currentProvider = provider;
  registration.currentRuntime = runtimeProxy;
  state.currentRuntime = runtimeProxy;
  if (registration.settings.unboundedInteractive) state.budgetRefs += 1;
  if (registration.settings.recoverEnvironment || registration.settings.waitForUser) state.specRefs += 1;
  if (registration.settings.unboundedInteractive || registration.settings.recoverEnvironment || registration.settings.waitForUser) {
    ensureResolveWrapper(state, registration.warn);
  }
  if (registration.settings.recoverEnvironment || registration.settings.waitForUser) {
    state.runRefs += 1;
    ensureRunWrapper(state, registration.warn);
  }
  if (pendingInitializerCleanup.has(provider) && state.initializerCleanup === undefined) {
    retryPendingCleanup(state, registration.warn);
  }
  if (registration.settings.ptcNoArgs) {
    state.initializerHolders.add(registration);
    if (state.initializer === undefined) {
      if (!pendingInitializerCleanup.has(provider) && state.initializerCleanup === undefined) {
        tryRegisterInitializer(state, registration, runtimeProxy);
      }
    }
  }
}

/**
 * Refresh the provider-visible values for an instance whose provider did not
 * change. This also lets a late initializer registration run after a retry.
 * @param {object} provider
 * @param {any} registration
 * @param {any} runtimeProxy
 */
export function refreshRuntimeProvider(provider, registration, runtimeProxy) {
  const state = providerStates.get(provider);
  if (state === undefined || !state.registrations.has(registration)) return;
  registration.currentRuntime = runtimeProxy;
  state.currentRuntime = runtimeProxy;
  if (state.budgetRefs > 0 || state.specRefs > 0) ensureResolveWrapper(state, registration.warn);
  if (state.runRefs > 0) ensureRunWrapper(state, registration.warn);
  if (registration.settings.ptcNoArgs) tryRegisterInitializer(state, registration, runtimeProxy);
}

/**
 * Release one instance's references. The last reference for a capability restores
 * its wrapper; the last initializer holder cleans the official slot. The returned
 * promise tracks a cleanup this release actually starts (or is already running).
 * @param {object} provider
 * @param {any} registration
 * @returns {Promise<unknown>}
 */
export function releaseRuntimeProvider(provider, registration) {
  const state = providerStates.get(provider);
  if (state === undefined || !state.registrations.has(registration)) return Promise.resolve();
  if (registration.currentProvider === provider) registration.currentProvider = undefined;
  state.registrations.delete(registration);
  const warn = registration.warn;
  if (state.registrations.size === 0) {
    state.currentRuntime = undefined;
  } else {
    for (const other of state.registrations) {
      if (other.currentRuntime !== undefined) {
        state.currentRuntime = other.currentRuntime;
        break;
      }
    }
  }
  if (registration.settings.unboundedInteractive) state.budgetRefs = Math.max(0, state.budgetRefs - 1);
  if (registration.settings.recoverEnvironment || registration.settings.waitForUser) state.specRefs = Math.max(0, state.specRefs - 1);
  if (registration.settings.unboundedInteractive || registration.settings.recoverEnvironment || registration.settings.waitForUser) {
    ensureResolveWrapper(state, warn);
  }
  if (registration.settings.recoverEnvironment || registration.settings.waitForUser) {
    state.runRefs = Math.max(0, state.runRefs - 1);
    if (state.runRefs === 0 && state.restoreRun !== undefined) {
      const restore = state.restoreRun;
      state.restoreRun = undefined;
      try {
        restore();
      } catch (error) {
        warn('ptc-optimizer: could not restore the runtime run method', error);
      }
    }
  }
  if (registration.settings.ptcNoArgs) state.initializerHolders.delete(registration);
  if (state.initializerHolders.size === 0) {
    if (state.initializer !== undefined) {
      const current = state.initializer;
      state.initializer = undefined;
      return beginInitializerCleanup(state, current, warn);
    }
    if (pendingInitializerCleanup.has(provider)) {
      return retryPendingCleanup(state, warn) ?? Promise.resolve();
    }
    if (state.initializerCleanup !== undefined) return state.initializerCleanup;
  }
  return Promise.resolve();
}
