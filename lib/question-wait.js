/**
 * Pausable execution budget for a qualified root PTC run.
 *
 * ask_user_question waits for a person and has no timer of its own; a program's
 * wait_agent wait has a timer but is extended by the runtime's wait_agent adapter
 * while a live subagent can still wake it. Every run that already passed
 * root-dispatch gating and carries a finite budget and a usable interactive
 * binding gets a private timer and AbortSignal plus a targeted runtime copy. A
 * caller may defer pausing to the real ask_user_question or wait_agent dispatch
 * through the `rootToken`/`register` options; otherwise a copied binding call
 * pauses the timer as the isolated fallback. Ordinary programs still receive the copy and
 * time out at their original deadline when no question starts. The local timer's
 * timeout wording stays neutral unless execution is confirmed (native retained
 * variables preserved, output, or a real subcall); the host's phase wording is
 * preserved when the runtime supplies it.
 *
 * Qualification is structural only: finite budget, usable binding and a valid
 * external signal. Program text is never inspected, so dynamic member access and a
 * binding saved by an earlier program still reach the current run's wrapper.
 */

const QUESTION_TOOL = 'ask_user_question';
const WAIT_AGENT_TOOL = 'wait_agent';
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MAX_TIMER_DELAY = 2147483647;

/** @param {unknown} record @param {string} key */
function ownDataDescriptor(record, key) {
  if (record === null || (typeof record !== 'object' && typeof record !== 'function')) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor !== undefined && 'value' in descriptor ? descriptor : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Find one usable interactive binding. ask_user_question is preferred; wait_agent
 * is the fallback so a program can still pause its budget when its environment
 * omits the question tool. A duplicated candidate for the chosen tool is ambiguous
 * and installs no guard.
 * @param {unknown} bindings
 */
function questionTarget(bindings) {
  if (!Array.isArray(bindings)) return undefined;
  const candidates = { [QUESTION_TOOL]: [], [WAIT_AGENT_TOOL]: [] };
  for (const namespace of bindings) {
    if (namespace === null || typeof namespace !== 'object') continue;
    const globalDescriptor = ownDataDescriptor(namespace, 'global');
    const functionsDescriptor = ownDataDescriptor(namespace, 'functions');
    if (globalDescriptor === undefined || functionsDescriptor === undefined) continue;
    const global = globalDescriptor.value;
    const functions = functionsDescriptor.value;
    if (typeof global !== 'string' || !IDENTIFIER.test(global)) continue;
    if (functions === null || typeof functions !== 'object') continue;
    for (const tool of [QUESTION_TOOL, WAIT_AGENT_TOOL]) {
      let targetDescriptor;
      try {
        targetDescriptor = Object.getOwnPropertyDescriptor(functions, tool);
      } catch {
        continue;
      }
      if (targetDescriptor === undefined || targetDescriptor.enumerable !== true
        || !('value' in targetDescriptor) || typeof targetDescriptor.value !== 'function') continue;
      candidates[tool].push({ namespace, global, functions, tool, targetDescriptor });
    }
  }
  for (const tool of [QUESTION_TOOL, WAIT_AGENT_TOOL]) {
    if (candidates[tool].length > 1) return undefined;
    if (candidates[tool].length === 1) return candidates[tool][0];
  }
  return undefined;
}

/** @param {unknown} value */
function isAbortSignal(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    return typeof value.aborted === 'boolean'
      && typeof value.addEventListener === 'function'
      && typeof value.removeEventListener === 'function';
  } catch {
    return false;
  }
}

/** @param {object} record @param {Map<PropertyKey, { value: unknown }>} replacements */
function copyRecord(record, replacements) {
  const copy = Object.create(Object.getPrototypeOf(record));
  for (const key of Reflect.ownKeys(record)) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) continue;
    const replacement = replacements.get(key);
    Object.defineProperty(copy, key, replacement === undefined ? descriptor : { ...descriptor, value: replacement.value });
  }
  return copy;
}

/** @param {unknown} bindings @param {object} target @param {Function} wrapper */
function copyBindings(bindings, target, wrapper) {
  const functions = copyRecord(target.functions, new Map([[target.tool, { value: wrapper }]]));
  const namespace = copyRecord(target.namespace, new Map([['functions', { value: functions }]]));
  return bindings.map(entry => entry === target.namespace ? namespace : entry);
}

/**
 * Own one root run's pausable budget. Nothing here is global or shared across
 * calls; pending binding wrappers only hold this run's state.
 * @param {number} timeoutMs @param {AbortSignal | undefined} external
 */
function createQuestionWaitState(timeoutMs, external) {
  const controller = new AbortController();
  const neutralTimeoutText = 'execution timed out (' + timeoutMs + 'ms)';
  const executedTimeoutText = 'execution timed out during execution (' + timeoutMs + 'ms)';
  const timeoutReason = new Error(neutralTimeoutText);
  let remaining = timeoutMs;
  let deadline = 0;
  let timer;
  let paused = 0;
  let closed = false;
  let timedOut = false;
  let listening = false;
  let entered = false;

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function fireTimeout() {
    if (closed || timedOut || controller.signal.aborted) return;
    timedOut = true;
    remaining = 0;
    clearTimer();
    controller.abort(timeoutReason);
  }

  function onTimer() {
    timer = undefined;
    if (closed || paused > 0 || timedOut || controller.signal.aborted) return;
    const left = deadline - performance.now();
    if (left > 0) {
      remaining = left;
      armTimer();
      return;
    }
    remaining = 0;
    fireTimeout();
  }

  function armTimer() {
    clearTimer();
    if (closed || timedOut || controller.signal.aborted || paused > 0) return;
    if (remaining <= 0) {
      fireTimeout();
      return;
    }
    deadline = performance.now() + remaining;
    timer = setTimeout(onTimer, Math.min(remaining, MAX_TIMER_DELAY));
  }

  function pause() {
    if (closed || timedOut || controller.signal.aborted) return false;
    if (paused === 0 && timer !== undefined) {
      clearTimer();
      remaining = Math.max(0, deadline - performance.now());
    }
    if (remaining <= 0) {
      fireTimeout();
      return false;
    }
    paused += 1;
    entered = true;
    return true;
  }

  function markExecuted() {
    if (closed || timedOut || controller.signal.aborted) return;
    entered = true;
  }

  function resume() {
    if (paused > 0) paused -= 1;
    if (paused !== 0 || closed || timedOut || controller.signal.aborted) return;
    if (remaining > 0) armTimer();
    else fireTimeout();
  }

  function onExternalAbort() {
    if (closed) return;
    clearTimer();
    if (!controller.signal.aborted) controller.abort(external === undefined ? undefined : external.reason);
  }

  function start() {
    if (external !== undefined) {
      external.addEventListener('abort', onExternalAbort, { once: true });
      listening = true;
      if (external.aborted === true) onExternalAbort();
    }
    if (!controller.signal.aborted) armTimer();
  }

  function dispose() {
    if (closed) return;
    closed = true;
    clearTimer();
    if (listening) {
      listening = false;
      try {
        external.removeEventListener('abort', onExternalAbort);
      } catch {
        // Cleanup must not replace a completed run or its error.
      }
    }
  }

  function wrap(original, pauseOnCall = true) {
    return async function questionWaitBinding(...args) {
      if (!pauseOnCall) return await Reflect.apply(original, this, args);
      if (!pause()) {
        const reason = controller.signal.reason;
        throw reason instanceof Error ? reason : new Error(neutralTimeoutText);
      }
      try {
        return await Reflect.apply(original, this, args);
      } finally {
        resume();
      }
    };
  }

  function normalize(result) {
    if (!timedOut || controller.signal.reason !== timeoutReason) return result;
    if (result === null || typeof result !== 'object') return result;
    try {
      const error = result.error;
      if (error === null || typeof error !== 'object' || error.kind !== 'abort') return result;
      const original = typeof error.message === 'string' ? error.message : '';
      const preserved = '; retained variables were preserved';
      const cleared = '; retained variables were cleared';
      let suffix = '';
      let base = original;
      if (original.endsWith(preserved) || original.endsWith(preserved + '.')) {
        suffix = original.endsWith(preserved + '.') ? preserved + '.' : preserved;
        base = original.slice(0, original.length - suffix.length);
      } else if (original.endsWith(cleared) || original.endsWith(cleared + '.')) {
        suffix = original.endsWith(cleared + '.') ? cleared + '.' : cleared;
        base = original.slice(0, original.length - suffix.length);
      }
      let output = false;
      try {
        output = Array.isArray(result.output) && result.output.length > 0;
      } catch {
        output = false;
      }
      const executed = suffix === preserved || suffix === preserved + '.' || entered || output;
      let message;
      if (base.includes('before code started') || base.includes('during execution')) {
        message = base + suffix;
      } else if (base.includes('timed out')) {
        message = (base === neutralTimeoutText && executed ? executedTimeoutText : base) + suffix;
      } else {
        message = (executed ? executedTimeoutText : neutralTimeoutText) + suffix;
      }
      return { ...result, error: { ...error, kind: 'timeout', message } };
    } catch {
      return result;
    }
  }

  return { signal: controller.signal, wrap, start, dispose, result: normalize, pause, resume, markExecuted };
}

/**
 * Run one already-qualified root run_code spec with a pausable execution budget.
 *
 * The caller owns dispatch, root eligibility, provider and waitForUser checks. This
 * function qualifies only structural fields: finite budget, a trustworthy
 * ask_user_question or wait_agent binding and a valid optional signal. An ineligible spec is
 * passed to invoke untouched. Every qualified spec gets one runtime copy even when
 * its program never calls the binding; the original spec, signal and bindings are
 * never modified.
 *
 * @param {any} spec - the exact PtcRunSpec returned by runtime.resolve
 * @param {(spec: any) => any} invoke - invokes the underlying run with the given spec
 * @param {{ rootToken?: symbol, register?: (control: { pause: () => boolean, resume: () => void, markExecuted: () => void }) => (() => void) | void }} [options]
 *   When a host root execution token is present, the caller registers the pause/resume
 *   controls and pauses only from the real ask_user_question or wait_agent tools/execute dispatch; the
 *   binding call is then not a pause point. Without this handoff the binding call is the
 *   isolated fallback.
 * @returns {any} the invoke result
 */
export function runWithQuestionWait(spec, invoke, options) {
  if (spec === null || typeof spec !== 'object') return invoke(spec);
  let timeoutMs;
  let signal;
  let bindings;
  try {
    timeoutMs = spec.timeoutMs;
    signal = spec.signal;
    bindings = spec.bindings;
  } catch {
    return invoke(spec);
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return invoke(spec);
  if (!Array.isArray(bindings)) return invoke(spec);
  const external = signal === undefined || signal === null ? undefined : signal;
  if (external !== undefined && !isAbortSignal(external)) return invoke(spec);
  if (external !== undefined) {
    try {
      if (external.aborted === true) return invoke(spec);
    } catch {
      return invoke(spec);
    }
  }
  const target = questionTarget(bindings);
  if (target === undefined) return invoke(spec);

  let state;
  let copy;
  let unregister;
  let deferred = false;
  try {
    if (options !== null && typeof options === 'object'
      && typeof options.rootToken === 'symbol' && typeof options.register === 'function') {
      deferred = true;
    }
  } catch {
    deferred = false;
  }
  const release = () => {
    if (unregister === undefined) return;
    const cleanup = unregister;
    unregister = undefined;
    try {
      cleanup();
    } catch {
      // Cleanup must not replace a completed run or its error.
    }
  };
  try {
    state = createQuestionWaitState(timeoutMs, external);
    const wrapper = state.wrap(target.targetDescriptor.value, !deferred);
    const copiedBindings = copyBindings(bindings, target, wrapper);
    copy = { ...spec, timeoutMs: null, signal: state.signal, bindings: copiedBindings };
    if (deferred) {
      const cleanup = options.register({
        pause: state.pause, resume: state.resume, markExecuted: state.markExecuted,
      });
      if (typeof cleanup === 'function') unregister = cleanup;
    }
    state.start();
  } catch {
    release();
    if (state !== undefined) state.dispose();
    return invoke(spec);
  }

  let pending;
  try {
    pending = invoke(copy);
  } catch (error) {
    release();
    state.dispose();
    throw error;
  }
  return Promise.resolve(pending).then(
    result => {
      release();
      state.dispose();
      return state.result(result);
    },
    error => {
      release();
      state.dispose();
      throw error;
    },
  );
}
