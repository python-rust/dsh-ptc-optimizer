import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOUNDED_MARK, DEFAULT_INTERACTIVE_TOOLS } from '../lib/deadline.js';
import { ENVIRONMENT_INITIALIZER } from '../lib/ptc-noargs.js';
import { installRuntime } from '../lib/runtime.js';
import { SERVICE_ORIGINAL } from '../lib/service-patch.js';

const POLICY_MESSAGE = 'persistent PTC: release the retained environment before changing its sandbox policy';

function policyConflict() {
  return Object.assign(new Error(POLICY_MESSAGE), { code: 'PTC_RUNTIME_CONFLICT' });
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function createContext(runtime) {
  const state = {
    runtime, gets: [], handlers: [], warnings: [], readError: undefined,
  };
  const ctx = {
    logger: { warn(message) { state.warnings.push(String(message)); } },
    get(name) {
      state.gets.push(name);
      if (state.readError !== undefined) throw state.readError;
      if (name === 'ptcRuntime') return state.runtime;
      if (name === 'subagents') return state.subagents;
      return undefined;
    },
    on(event, handler, options) {
      const entry = {
        event, handler, active: true,
        options: options === true ? { prepend: true } : options,
      };
      state.handlers.push(entry);
      return () => { entry.active = false; };
    },
  };
  return { ctx, state };
}

let callSequence = 0;
function rootExec(agent = {}, overrides = {}) {
  callSequence += 1;
  return {
    name: 'run_code', callId: 'call-' + callSequence, parent: undefined, agent,
    arguments: { code: 'await tools.ask_user_question({ questions: [] })' },
    ...overrides,
  };
}

function observer(state) {
  const entry = state.handlers.find(handler => handler.event === 'tools/execute' && handler.active);
  assert.ok(entry, 'runtime registered a tools/execute observer');
  return entry.handler;
}

function dispatch(state, exec, next) {
  return observer(state)(exec, next);
}

function approvalObserver(state) {
  const entry = state.handlers.find(handler => handler.event === 'approval/request' && handler.active);
  assert.ok(entry, 'runtime registered an approval/request watcher');
  return entry;
}

function dispatchChain(states, exec, next) {
  const handlers = states.map(state => observer(state));
  const invoke = index => (index >= handlers.length ? next() : handlers[index](exec, () => invoke(index + 1)));
  return invoke(0);
}

function interactiveBindings(extra = {}) {
  const fn = async () => ({});
  return [{
    global: 'tools',
    functions: {
      ask_user_question: fn, wait_agent: fn, bash: fn, job_output: fn, ...extra,
    },
  }];
}

function interactiveRequest(program = 'await tools.ask_user_question({ questions: [] })', extra = {}) {
  return { program, bindings: interactiveBindings(), ...extra };
}

function hostRunCodeRequest(program, {
  owner, timeoutMs = 500, errorClass = true, discardCompletion = true, global = 'tools',
} = {}) {
  const namespace = { global, functions: interactiveBindings()[0].functions };
  if (errorClass) namespace.errorClass = { name: 'ToolCallError', memberNameProperty: 'toolName' };
  const request = { program, bindings: [namespace], timeoutMs };
  if (owner !== undefined) request.stateOwner = owner;
  if (discardCompletion !== undefined) request.discardCompletion = discardCompletion;
  return request;
}

function budgetRuntime({ maxMs = 900000, defaultMs = 120000, timeout = true } = {}) {
  const runtime = {
    language: 'typescript',
    programFormat: 'function-body',
    resolve(request) {
      const base = { ...request, cwd: '/workspace' };
      if (request?.timeoutMs === null) return { ...base, timeoutMs: null };
      if (typeof request?.timeoutMs === 'number') return { ...base, timeoutMs: request.timeoutMs };
      return { ...base, timeoutMs: defaultMs };
    },
    async run() { return { output: [] }; },
  };
  if (timeout) runtime.timeout = { defaultMs, maxMs };
  return runtime;
}

function observedRuntime() {
  const runtime = budgetRuntime();
  runtime.seen = [];
  runtime.run = async function (spec) {
    runtime.seen.push(spec);
    return { output: [] };
  };
  return runtime;
}

function budgetProbeRuntime() {
  const runtime = budgetRuntime();
  runtime.seen = [];
  runtime.run = async function (spec) {
    runtime.seen.push(spec);
    const started = Date.now();
    const budget = await new Promise(resolve => {
      let settled = false;
      let nativeTimer;
      let safetyTimer;
      const onAbort = () => finish('signal');
      const cleanup = () => {
        clearTimeout(nativeTimer);
        clearTimeout(safetyTimer);
        spec.signal?.removeEventListener?.('abort', onAbort);
      };
      const finish = kind => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(kind);
      };
      if (spec.signal?.aborted === true) {
        finish('signal');
        return;
      }
      spec.signal?.addEventListener?.('abort', onAbort, { once: true });
      safetyTimer = setTimeout(() => finish('safety'), 1500);
      if (typeof spec.timeoutMs === 'number' && spec.timeoutMs > 0) {
        nativeTimer = setTimeout(() => finish('native'), spec.timeoutMs);
      }
    });
    return { output: [], budget, elapsed: Date.now() - started };
  };
  return runtime;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForAbort(signal) {
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
}

function initializerRuntime(options = {}) {
  const { format = 'scoped-repl', language = 'typescript', failCleanup = 0, formatAsFunction = false } = options;
  const control = {
    slot: undefined,
    registrations: [],
    cleanupCalls: 0,
    cleanupFailures: failCleanup,
    admitted: false,
    format,
    language,
  };
  const runtime = {
    language,
    get programFormat() { return formatAsFunction ? () => control.format : control.format; },
    get hasInitializer() { return control.slot !== undefined; },
    admit() { control.admitted = true; },
    registerEnvironmentInitializer(program) {
      if (control.admitted) throw new Error('ptc-runtime-node: register initialization before the first run');
      if (control.slot !== undefined) throw new Error('ptc-runtime-node: environment initializer is already registered');
      const registration = { program };
      control.slot = registration;
      control.registrations.push(program);
      return () => {
        control.cleanupCalls += 1;
        if (control.cleanupFailures > 0) {
          control.cleanupFailures -= 1;
          return Promise.reject(new Error('cleanup failed'));
        }
        return Promise.resolve().then(() => { if (control.slot === registration) control.slot = undefined; });
      };
    },
    resolve(request) {
      return { ...request, cwd: '/workspace', timeoutMs: typeof request?.timeoutMs === 'number' ? request.timeoutMs : 120000 };
    },
    async run() { return { output: [] }; },
  };
  return { runtime, control };
}

async function resolveInRoot(state, runtime, request, exec) {
  const code = typeof request?.program === 'string' ? request.program : 'inspect(42)';
  const args = { code };
  if (request !== null && typeof request === 'object' && request.timeoutMs !== undefined) args.timeoutMs = request.timeoutMs;
  const actualExec = exec ?? rootExec(request?.stateOwner ?? undefined, { arguments: args });
  let spec;
  const result = await dispatch(state, actualExec, async () => {
    spec = runtime.resolve(request);
    return { isError: false };
  });
  assert.equal(result.isError, false);
  return spec;
}

describe('installRuntime defaults', () => {
  it('stays completely inert without an explicit opt-in', async () => {
    const { runtime, control } = initializerRuntime();
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, undefined);
    assert.equal(state.gets.length, 0, 'the runtime must not be read');
    assert.equal(state.handlers.length, 0, 'no hook may be registered');
    assert.equal(state.warnings.length, 0);
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
    assert.equal(control.registrations.length, 0);
    for (const value of [null, undefined, 0, 'exec', Symbol('s'), {}, rootExec()]) {
      assert.equal(installed.takeRecovery(value), false);
    }
    await installed.dispose();
    assert.equal(state.gets.length, 0);
    assert.equal(state.handlers.length, 0);
  });

  it('stays inert with the resolved all-off configuration', async () => {
    const runtime = budgetRuntime();
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, {
      tools: ['bash'], argRepair: true, syntaxCheck: true, syntaxRepair: true,
      ptcNoArgs: false, unboundedInteractive: false, recoverEnvironment: false,
      interactiveTools: [...DEFAULT_INTERACTIVE_TOOLS],
      approvalFields: ['sandbox_permissions'], blockingFields: ['timeoutMs', 'wait'],
    });
    assert.equal(state.gets.length, 0);
    assert.equal(state.handlers.length, 0);
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
    assert.equal(installed.takeRecovery(rootExec()), false);
    await installed.dispose();
  });

  it('never reads or hooks the runtime when nothing is enabled, even if those sources throw', async () => {
    const ctx = {
      logger: { warn() { throw new Error('logger must not be touched'); } },
      get() { throw new Error('runtime must not be read'); },
      on() { throw new Error('no hook may be registered'); },
    };
    const installed = installRuntime(ctx, { interactiveTools: ['ask_user_question'] });
    assert.equal(installed.takeRecovery({}), false);
    await installed.dispose();
  });
});

describe('ptcNoArgs environment initializer', () => {
  it('registers the existing initializer once and owns its disposer', async () => {
    const { runtime, control } = initializerRuntime();
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { ptcNoArgs: true });
    assert.equal(control.registrations.length, 1);
    assert.equal(control.registrations[0], ENVIRONMENT_INITIALIZER);
    assert.equal(state.gets.length, 1);
    assert.equal(state.handlers.length, 1);
    assert.equal(runtime.resolve, originalResolve, 'program resolve is not patched');
    assert.equal(runtime.run, originalRun, 'program run is not patched');

    const exec = rootExec({ id: 'a' }, { arguments: { code: 'const x = 1' } });
    const argsRef = exec.arguments;
    let nextCalls = 0;
    const result = await dispatch(state, exec, async () => {
      nextCalls += 1;
      return { isError: false, value: 7 };
    });
    assert.deepEqual(result, { isError: false, value: 7 });
    assert.equal(nextCalls, 1);
    assert.equal(exec.arguments, argsRef, 'the execution arguments are not rewritten');
    assert.deepEqual(exec.arguments, { code: 'const x = 1' });

    await dispatch(state, rootExec({ id: 'b' }), async () => ({ isError: false }));
    assert.equal(control.registrations.length, 1, 'a second dispatch must not register again');
    assert.equal(control.cleanupCalls, 0);

    const disposing = installed.dispose();
    assert.equal(state.handlers[0].active, false, 'dispose removes the observer synchronously');
    await disposing;
    assert.equal(control.cleanupCalls, 1);
    assert.equal(runtime.hasInitializer, false);
  });

  it('accepts a programFormat getter that returns a function', async () => {
    const { runtime, control } = initializerRuntime({ formatAsFunction: true });
    const { ctx } = createContext(runtime);
    const installed = installRuntime(ctx, { ptcNoArgs: true });
    assert.equal(control.registrations.length, 1);
    await installed.dispose();
    assert.equal(control.cleanupCalls, 1);
  });

  it('skips runtimes that do not support scoped-repl environment initialization', async () => {
    for (const options of [
      { format: 'function-body' }, { format: 'repl' }, { format: 'script' }, { format: null },
      { language: 'javascript' },
    ]) {
      const { runtime, control } = initializerRuntime(options);
      const { ctx, state } = createContext(runtime);
      const installed = installRuntime(ctx, { ptcNoArgs: true });
      assert.equal(control.registrations.length, 0, JSON.stringify(options));
      assert.equal(state.warnings.some(warning => warning.includes('environment initializer')), true);
      await installed.dispose();
    }
    const runtime = { language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {} };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { ptcNoArgs: true });
    assert.equal(state.warnings.length, 1);
    await installed.dispose();
  });

  it('contains registration errors and does not retry a rejected provider on every dispatch', async () => {
    let attempts = 0;
    const runtime = {
      language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {},
      registerEnvironmentInitializer() {
        attempts += 1;
        throw new Error('ptc-runtime-node: environment initializer is already registered');
      },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { ptcNoArgs: true });
    assert.equal(attempts, 1);
    assert.equal(state.warnings.some(warning => warning.includes('environment initializer')), true);
    let nextCalls = 0;
    await dispatch(state, rootExec(), async () => { nextCalls += 1; return { isError: false }; });
    await dispatch(state, rootExec(), async () => { nextCalls += 1; return { isError: false }; });
    assert.equal(attempts, 1);
    assert.equal(nextCalls, 2);
    await installed.dispose();
  });

  it('warns when no disposer is returned and never throws', async () => {
    const runtime = {
      language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {},
      registerEnvironmentInitializer() { return undefined; },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { ptcNoArgs: true });
    assert.equal(state.warnings.some(warning => warning.includes('disposer')), true);
    await installed.dispose();
  });

  it('does not register when ptcNoArgs is off even if other options are on', async () => {
    const { runtime, control } = initializerRuntime();
    const { ctx } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true, recoverEnvironment: true });
    assert.equal(control.registrations.length, 0);
    await installed.dispose();
  });

  it('drains the old provider and registers once on a replaced provider', async () => {
    const first = initializerRuntime();
    const second = initializerRuntime();
    const { ctx, state } = createContext(first.runtime);
    const installed = installRuntime(ctx, { ptcNoArgs: true });
    assert.equal(first.control.registrations.length, 1);
    state.runtime = second.runtime;
    await dispatch(state, rootExec(), async () => ({ isError: false }));
    await flush();
    assert.equal(first.control.cleanupCalls, 1);
    assert.equal(second.control.registrations.length, 1);
    assert.equal(second.runtime.hasInitializer, true);

    state.runtime = first.runtime;
    await dispatch(state, rootExec(), async () => ({ isError: false }));
    await flush();
    assert.equal(second.control.cleanupCalls, 1);
    assert.equal(first.control.registrations.length, 1, 'a provider is attempted once per plugin load');
    await installed.dispose();
    assert.equal(first.control.cleanupCalls, 1, 'a drained provider is not registered again in this load');
  });

  it('keeps a failed disposer for retry and registers again after cleanup succeeds', async () => {
    const { runtime, control } = initializerRuntime({ failCleanup: 1 });
    const { ctx, state } = createContext(runtime);
    const first = installRuntime(ctx, { ptcNoArgs: true });
    assert.equal(control.registrations.length, 1);
    await first.dispose();
    await flush();
    assert.equal(control.cleanupCalls, 1);
    assert.equal(runtime.hasInitializer, true, 'failed cleanup leaves the registration in place');
    assert.equal(state.warnings.some(warning => warning.includes('could not release')), true);

    const second = installRuntime(ctx, { ptcNoArgs: true });
    await flush();
    await flush();
    assert.equal(control.cleanupCalls, 2, 'the pending disposer is retried');
    assert.equal(control.registrations.length, 2, 'registration happens after cleanup succeeds');
    assert.equal(runtime.hasInitializer, true);
    await second.dispose();
    assert.equal(control.cleanupCalls, 3);
    assert.equal(runtime.hasInitializer, false);
  });

  it('cannot re-register on a runtime that already admitted a run', async () => {
    const { runtime, control } = initializerRuntime();
    const { ctx, state } = createContext(runtime);
    const first = installRuntime(ctx, { ptcNoArgs: true });
    runtime.admit();
    await first.dispose();
    assert.equal(runtime.hasInitializer, false);

    const next = createContext(runtime);
    const second = installRuntime(next.ctx, { ptcNoArgs: true });
    assert.equal(control.registrations.length, 1, 'registration is rejected after admission');
    assert.equal(next.state.warnings.some(warning => warning.includes('initializer')), true);
    await dispatch(next.state, rootExec(), async () => ({ isError: false }));
    const warningCount = next.state.warnings.length;
    await dispatch(next.state, rootExec(), async () => ({ isError: false }));
    assert.equal(next.state.warnings.length, warningCount, 'a rejected provider is not retried');
    await second.dispose();
  });
});

describe('recoverEnvironment', () => {
  it('retries one exact conflict inside the owning call and marks only that exec', async () => {
    const owner = { id: 'agent-a' };
    const released = [];
    let runs = 0;
    const runtime = {
      language: 'typescript',
      programFormat: 'function-body',
      retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(o) { released.push(o); },
      async run(spec) {
        runs += 1;
        if (runs === 1) throw policyConflict();
        return { output: [] };
      },
    };
    const originalRun = runtime.run;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    assert.notEqual(runtime.run, originalRun);
    const exec = rootExec(owner);
    let result;
    await dispatch(state, exec, async () => {
      const spec = runtime.resolve({ program: exec.arguments.code, bindings: [], stateOwner: owner, signal: new AbortController().signal });
      result = await runtime.run(spec);
      return { isError: false, value: result.value };
    });
    assert.deepEqual(result, { output: [] });
    assert.equal(runs, 2);
    assert.deepEqual(released, [owner]);
    assert.equal(installed.takeRecovery(exec), true);
    assert.equal(installed.takeRecovery(exec), false, 'reading clears the marker');
    assert.equal(installed.takeRecovery(rootExec(owner)), false);
    await installed.dispose();
    assert.equal(runtime.run, originalRun);
  });

  it('does not recover outside a root run_code dispatch', async () => {
    const owner = { id: 'agent-b' };
    const released = [];
    let runs = 0;
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(o) { released.push(o); },
      async run() { runs += 1; throw policyConflict(); },
    };
    const { ctx, state } = createContext(runtime);
    installRuntime(ctx, { recoverEnvironment: true });
    const direct = runtime.resolve({ program: 'workflow program', bindings: [], stateOwner: owner, signal: new AbortController().signal });
    await assert.rejects(runtime.run(direct), /release the retained environment/);
    assert.equal(runs, 1);
    assert.deepEqual(released, []);
    const bashExec = { name: 'bash', callId: 'b1', agent: owner, arguments: { command: 'ls' } };
    await assert.rejects(dispatch(state, bashExec, () => runtime.run(direct)), /release the retained environment/);
    assert.equal(runs, 2);
    assert.deepEqual(released, []);
  });

  it('leaves nested workflow-like runs alone inside a root dispatch', async () => {
    const outer = { id: 'outer-agent' };
    const inner = { id: 'inner-owner' };
    const released = [];
    const seen = [];
    let outerSpec;
    let outerAttempts = 0;
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(o) { released.push(o); },
      async run(spec) {
        seen.push(spec.stateOwner);
        if (spec !== outerSpec) throw policyConflict();
        outerAttempts += 1;
        if (outerAttempts === 1) throw policyConflict();
        return { output: [] };
      },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    const exec = rootExec(outer);
    await dispatch(state, exec, async () => {
      outerSpec = runtime.resolve({ program: exec.arguments.code, bindings: [], stateOwner: outer, signal: new AbortController().signal });
      const impostor = runtime.resolve({ program: exec.arguments.code, bindings: [], stateOwner: outer, signal: new AbortController().signal });
      const innerSpec = runtime.resolve({ program: 'workflow program', bindings: [], stateOwner: inner, signal: new AbortController().signal });
      await assert.rejects(runtime.run(impostor), /release the retained environment/);
      await assert.rejects(runtime.run(innerSpec), /release the retained environment/);
      await runtime.run(outerSpec);
      return { isError: false };
    });
    assert.deepEqual(seen, [outer, inner, outer, outer]);
    assert.deepEqual(released, [outer]);
    assert.equal(installed.takeRecovery(exec), true);
  });

  it('does not retry an aborted run or one cancelled during release', async () => {
    const owner = { id: 'agent-c' };
    const released = [];
    let runs = 0;
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(o) { released.push(o); },
      async run() { runs += 1; throw policyConflict(); },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    const aborted = new AbortController();
    aborted.abort();
    const preExec = rootExec(owner);
    await dispatch(state, preExec, async () => {
      const spec = runtime.resolve({ program: preExec.arguments.code, bindings: [], stateOwner: owner, signal: aborted.signal });
      await assert.rejects(runtime.run(spec), /release the retained environment/);
      return { isError: false };
    });
    assert.equal(runs, 1);
    assert.deepEqual(released, []);
    assert.equal(installed.takeRecovery(preExec), false);

    const controller = new AbortController();
    runtime.release = async (o) => { released.push(o); controller.abort(); };
    const midExec = rootExec(owner);
    await dispatch(state, midExec, async () => {
      const spec = runtime.resolve({ program: midExec.arguments.code, bindings: [], stateOwner: owner, signal: controller.signal });
      await assert.rejects(runtime.run(spec), /release the retained environment/);
      return { isError: false };
    });
    assert.equal(runs, 2);
    assert.deepEqual(released, [owner]);
    assert.equal(installed.takeRecovery(midExec), false);
  });

  it('keeps the original rejection when release or the retry fails, without a marker', async () => {
    const owner = { id: 'agent-d' };
    const released = [];
    let runs = 0;
    const failingRelease = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release() { throw new Error('dispose failed'); },
      async run() { runs += 1; throw policyConflict(); },
    };
    const first = createContext(failingRelease);
    const installed = installRuntime(first.ctx, { recoverEnvironment: true });
    const exec = rootExec(owner);
    await dispatch(first.state, exec, async () => {
      const spec = failingRelease.resolve({ program: exec.arguments.code, bindings: [], stateOwner: owner, signal: new AbortController().signal });
      await assert.rejects(failingRelease.run(spec), (error) => {
        assert.equal(error.code, 'PTC_RUNTIME_CONFLICT');
        assert.match(error.message, /release the retained environment/);
        return true;
      });
      return { isError: false };
    });
    assert.equal(runs, 1);
    assert.equal(installed.takeRecovery(exec), false);

    runs = 0;
    const failingRetry = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(o) { released.push(o); },
      async run() { runs += 1; throw policyConflict(); },
    };
    const second = createContext(failingRetry);
    installRuntime(second.ctx, { recoverEnvironment: true });
    const retryExec = rootExec(owner);
    await dispatch(second.state, retryExec, async () => {
      const spec = failingRetry.resolve({ program: retryExec.arguments.code, bindings: [], stateOwner: owner, signal: new AbortController().signal });
      await assert.rejects(failingRetry.run(spec), /release the retained environment/);
      return { isError: false };
    });
    assert.equal(runs, 2, 'the retry happens exactly once');
    assert.deepEqual(released, [owner]);
    assert.equal(second.state.warnings.length, 0);
  });

  it('still records a real release when the retried program itself fails', async () => {
    const owner = { id: 'agent-e' };
    let runs = 0;
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release() {},
      async run() {
        runs += 1;
        if (runs === 1) throw policyConflict();
        return { output: [], error: { kind: 'exception', message: 'ReferenceError: x' } };
      },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    const exec = rootExec(owner);
    let result;
    await dispatch(state, exec, async () => {
      const spec = runtime.resolve({ program: exec.arguments.code, bindings: [], stateOwner: owner, signal: new AbortController().signal });
      result = await runtime.run(spec);
      return { isError: true };
    });
    assert.equal(result.error.kind, 'exception');
    assert.equal(installed.takeRecovery(exec), true);
    assert.equal(installed.takeRecovery(exec), false);
  });

  it('keeps concurrent same-agent markers separate and does not leak to another call', async () => {
    const owner = { id: 'same-agent' };
    let attempts = 0;
    let started = 0;
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let bothStarted;
    const both = new Promise(resolve => { bothStarted = resolve; });
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release() {},
      async run() {
        attempts += 1;
        if (attempts <= 2) throw policyConflict();
        if (attempts <= 4) {
          started += 1;
          if (started === 2) bothStarted();
          await gate;
        }
        return { output: [] };
      },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    const execA = rootExec(owner);
    const execB = rootExec(owner);
    const pendingA = dispatch(state, execA, async () => {
      const spec = runtime.resolve({ program: execA.arguments.code, bindings: [], stateOwner: owner, signal: new AbortController().signal });
      return runtime.run(spec);
    });
    const pendingB = dispatch(state, execB, async () => {
      const spec = runtime.resolve({ program: execB.arguments.code, bindings: [], stateOwner: owner, signal: new AbortController().signal });
      return runtime.run(spec);
    });
    await both;

    const execC = rootExec(owner);
    await dispatch(state, execC, async () => {
      const spec = runtime.resolve({ program: execC.arguments.code, bindings: [], stateOwner: owner, signal: new AbortController().signal });
      return runtime.run(spec);
    });
    assert.equal(installed.takeRecovery(execC), false, 'another concurrent task is not marked');

    releaseGate();
    await Promise.all([pendingA, pendingB]);
    assert.equal(installed.takeRecovery(execA), true);
    assert.equal(installed.takeRecovery(execB), true);
    assert.equal(installed.takeRecovery(execA), false);
    assert.equal(installed.takeRecovery(execC), false);
  });

  it('leaves run unwrapped unless recoverEnvironment is enabled', async () => {
    const released = [];
    let runs = 0;
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      async release(o) { released.push(o); },
      async run() { runs += 1; throw policyConflict(); },
    };
    const originalRun = runtime.run;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    assert.equal(runtime.run, originalRun);
    const exec = rootExec({ id: 'agent-f' });
    await dispatch(state, exec, async () => {
      await assert.rejects(runtime.run({ stateOwner: exec.agent }), /release the retained environment/);
      return { isError: false };
    });
    assert.equal(runs, 1);
    assert.deepEqual(released, []);
    assert.equal(installed.takeRecovery(exec), false);
  });

  it('does not retry a provider that keeps no environment', async () => {
    let runs = 0;
    const released = [];
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: false,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(o) { released.push(o); },
      async run() { runs += 1; throw policyConflict(); },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    const exec = rootExec({ id: 'agent-g' });
    await dispatch(state, exec, async () => {
      const spec = runtime.resolve({ program: exec.arguments.code, bindings: [], stateOwner: exec.agent, signal: new AbortController().signal });
      await assert.rejects(runtime.run(spec), /release the retained environment/);
      return { isError: false };
    });
    assert.equal(runs, 1);
    assert.deepEqual(released, []);
    assert.equal(installed.takeRecovery(exec), false);
  });

  it('requires the resolved program to match the dispatched code', async () => {
    const owner = { id: 'agent-i' };
    const released = [];
    let runs = 0;
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(o) { released.push(o); },
      async run() { runs += 1; throw policyConflict(); },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    const exec = rootExec(owner);
    await dispatch(state, exec, async () => {
      const spec = runtime.resolve({ program: 'await tools.bash({ command: "ls" })', bindings: [], stateOwner: owner, signal: new AbortController().signal });
      await assert.rejects(runtime.run(spec), /release the retained environment/);
      return { isError: false };
    });
    assert.equal(runs, 1);
    assert.deepEqual(released, []);
    assert.equal(installed.takeRecovery(exec), false);
  });

  it('does not recover after the root dispatch has settled', async () => {
    const owner = { id: 'agent-h' };
    const released = [];
    let runs = 0;
    let late;
    const runtime = {
      language: 'typescript', programFormat: 'function-body', retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(o) { released.push(o); },
      async run() { runs += 1; throw policyConflict(); },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    const exec = rootExec(owner);
    await dispatch(state, exec, async () => {
      const spec = runtime.resolve({ program: exec.arguments.code, bindings: [], stateOwner: owner, signal: new AbortController().signal });
      late = new Promise((resolveLate) => {
        setTimeout(() => { runtime.run(spec).then(value => resolveLate(value), error => resolveLate(error)); }, 0);
      });
      return { isError: false };
    });
    const outcome = await late;
    assert.equal(outcome.code, 'PTC_RUNTIME_CONFLICT');
    assert.equal(runs, 1);
    assert.deepEqual(released, []);
    assert.equal(installed.takeRecovery(exec), false);
  });
});

describe('unboundedInteractive', () => {
  it('raises only the default budget of the root resolve for a confirmed direct call', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const originalResolve = runtime.resolve;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    assert.notEqual(runtime.resolve, originalResolve);
    const request = interactiveRequest();
    assert.equal(runtime.resolve(request).timeoutMs, 120000, 'a direct caller is unchanged');
    const spec = await resolveInRoot(state, runtime, request);
    assert.equal(spec.timeoutMs, 600000);
    assert.notEqual(spec.timeoutMs, null);
    assert.equal(Object.hasOwn(request, 'timeoutMs'), false);
    await installed.dispose();
    assert.equal(runtime.resolve, originalResolve);
  });

  it('never changes an explicit call budget, including null', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    for (const explicit of [5000, 900000, 600000, null]) {
      const spec = await resolveInRoot(state, runtime, interactiveRequest(undefined, { timeoutMs: explicit }));
      assert.equal(spec.timeoutMs, explicit, String(explicit));
    }
    await installed.dispose();
  });

  it('uses the reported host cap or leaves the budget alone when there is no reliable cap', async () => {
    for (const [options, expected] of [
      [{ maxMs: 300000 }, 300000],
      [{ maxMs: 600000 }, 600000],
      [{ maxMs: 900000 }, 600000],
      [{ timeout: false }, 120000],
      [{ maxMs: 0 }, 120000],
      [{ maxMs: Number.NaN }, 120000],
      [{ maxMs: Infinity }, 120000],
    ]) {
      const runtime = budgetRuntime(options);
      const { ctx, state } = createContext(runtime);
      const installed = installRuntime(ctx, { unboundedInteractive: true });
      const spec = await resolveInRoot(state, runtime, interactiveRequest());
      assert.equal(spec.timeoutMs, expected, JSON.stringify(options));
      await installed.dispose();
    }
    const functionGetter = budgetRuntime({ timeout: false });
    functionGetter.timeout = () => ({ defaultMs: 120000, maxMs: 300000 });
    const { ctx, state } = createContext(functionGetter);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    assert.equal((await resolveInRoot(state, functionGetter, interactiveRequest())).timeoutMs, 300000);
    await installed.dispose();
  });

  it('never lowers a budget already at or above the cap', async () => {
    const runtime = budgetRuntime({ defaultMs: 700000, maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    assert.equal((await resolveInRoot(state, runtime, interactiveRequest())).timeoutMs, 700000);
    await installed.dispose();
  });

  it('does not guess from fields, aliases, text, or unexecuted branches', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    const programs = [
      'await tools.bash({ command: "ls", timeoutMs: 600000 })',
      'await tools.bash({ command: "ls", sandbox_permissions: "danger-full-access", justification: "x" })',
      'await tools.job_output({ job_id: "j", wait: true })',
      'const s = "await tools.ask_user_question({})"; await tools.bash({ command: s })',
      'const ask = tools.ask_user_question; await ask({ questions: [] })',
      'if (false) await tools.ask_user_question({ questions: [] })',
      'const run = async () => tools.ask_user_question({ questions: [] }); await tools.bash({ command: "ls" })',
      'const re = /tools[.]ask_user_question[(]/; await tools.bash({ command: "ls" })',
      'await tools.trellis_wait({ subagent_id: "x" })',
      'const tools = { ask_user_question: async () => ({}) }; await tools.ask_user_question({ questions: [] })',
    ];
    for (const program of programs) {
      const spec = await resolveInRoot(state, runtime, interactiveRequest(program));
      assert.equal(spec.timeoutMs, 120000, program);
    }
    await installed.dispose();
  });

  it('accepts a top-level declaration and respects a custom interactive tool list', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const plain = createContext(runtime);
    const defaultInstall = installRuntime(plain.ctx, { unboundedInteractive: true });
    const declared = 'const answers = await tools.ask_user_question({ questions: [] }); inspect(answers)';
    assert.equal((await resolveInRoot(plain.state, runtime, interactiveRequest(declared))).timeoutMs, 600000);
    assert.equal((await resolveInRoot(plain.state, runtime, { program: declared, bindings: [{ global: 'tools', functions: { bash: async () => ({}) } }] })).timeoutMs, 120000);
    await defaultInstall.dispose();

    const customRuntime = budgetRuntime({ maxMs: 900000 });
    const custom = createContext(customRuntime);
    const customInstall = installRuntime(custom.ctx, { unboundedInteractive: true, interactiveTools: ['bash'] });
    assert.equal((await resolveInRoot(custom.state, customRuntime, interactiveRequest('await tools.bash({ command: "ls" })'))).timeoutMs, 600000);
    assert.equal((await resolveInRoot(custom.state, customRuntime, interactiveRequest())).timeoutMs, 120000);
    await customInstall.dispose();

    const noTools = budgetRuntime({ maxMs: 900000 });
    const none = createContext(noTools);
    const noneInstall = installRuntime(none.ctx, { unboundedInteractive: true, interactiveTools: [] });
    assert.equal((await resolveInRoot(none.state, noTools, interactiveRequest())).timeoutMs, 120000);
    await noneInstall.dispose();
  });

  it('only claims the first resolve of a root dispatch and leaves nested consumers alone', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    const request = interactiveRequest();
    let specs;
    await dispatch(state, rootExec(), async () => {
      specs = [runtime.resolve(request).timeoutMs, runtime.resolve(request).timeoutMs];
      return { isError: false };
    });
    assert.deepEqual(specs, [600000, 120000]);
    await installed.dispose();
  });

  it('claims concurrently across root dispatches and leaves unrelated callers untouched', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    const request = interactiveRequest();
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let specsA;
    let specsB;
    const pendingA = dispatch(state, rootExec(), async () => {
      const first = runtime.resolve(request).timeoutMs;
      await gate;
      specsA = [first, runtime.resolve(request).timeoutMs];
      return { isError: false };
    });
    const pendingB = dispatch(state, rootExec(), async () => {
      const first = runtime.resolve(request).timeoutMs;
      await gate;
      specsB = [first, runtime.resolve(request).timeoutMs];
      return { isError: false };
    });
    assert.equal(runtime.resolve(request).timeoutMs, 120000, 'an unrelated caller keeps its budget');
    releaseGate();
    await Promise.all([pendingA, pendingB]);
    assert.deepEqual(specsA, [600000, 120000]);
    assert.deepEqual(specsB, [600000, 120000]);
    await installed.dispose();
  });

  it('restores as the live owner and re-patches a replaced provider', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const originalResolve = runtime.resolve;
    const first = createContext(runtime);
    const firstInstall = installRuntime(first.ctx, { unboundedInteractive: true });
    const wrapper = runtime.resolve;
    assert.notEqual(wrapper, originalResolve);
    const second = createContext(runtime);
    const secondInstall = installRuntime(second.ctx, { unboundedInteractive: true });
    assert.equal(runtime.resolve, wrapper, 'a second install must not stack a wrapper');
    await firstInstall.dispose();
    assert.equal(runtime.resolve, wrapper, 'a disposed earlier instance must not undo the live patch');
    assert.equal((await resolveInRoot(second.state, runtime, interactiveRequest())).timeoutMs, 600000);
    await secondInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);

    const runtimeA = budgetRuntime({ maxMs: 900000 });
    const runtimeB = budgetRuntime({ maxMs: 300000 });
    const originalA = runtimeA.resolve;
    const originalB = runtimeB.resolve;
    const replaced = createContext(runtimeA);
    const installed = installRuntime(replaced.ctx, { unboundedInteractive: true });
    replaced.state.runtime = runtimeB;
    assert.equal((await resolveInRoot(replaced.state, runtimeB, interactiveRequest())).timeoutMs, 300000);
    assert.notEqual(runtimeB.resolve, originalB);
    assert.equal(runtimeA.resolve, originalA, 'the old provider is restored before the new one is patched');
    await installed.dispose();
    assert.equal(runtimeB.resolve, originalB);
  });

  it('leaves wait_agent definitions and native waits untouched while bounding direct program calls', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    const waitDefinition = { name: 'wait_agent', async execute() { return { timedOut: true }; } };
    const executeBefore = waitDefinition.execute;
    const exec = {
      name: 'wait_agent', callId: 'w1', agent: { id: 'a' }, definition: waitDefinition,
      arguments: { timeout_ms: 60000 },
    };
    const argsRef = exec.arguments;
    let nextCalls = 0;
    const result = await dispatch(state, exec, async () => {
      nextCalls += 1;
      return { isError: false, value: { timedOut: true } };
    });
    assert.deepEqual(result, { isError: false, value: { timedOut: true } });
    assert.equal(nextCalls, 1);
    assert.equal(waitDefinition.execute, executeBefore);
    assert.equal(exec.arguments, argsRef);
    assert.equal(state.gets.length, 1, 'a non-run_code dispatch does not re-read the runtime');

    const nested = { ...exec, callId: 'w2', parent: { token: Symbol('nested') } };
    await dispatch(state, nested, async () => ({ isError: false }));
    assert.equal(waitDefinition.execute, executeBefore);
    assert.equal(state.gets.length, 1);

    const spec = await resolveInRoot(state, runtime, interactiveRequest('await tools.wait_agent({ timeout_ms: 60000 })'));
    assert.equal(spec.timeoutMs, 600000);
    await installed.dispose();
  });

  it('does not apply a bounded budget unless unboundedInteractive is enabled', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { recoverEnvironment: true });
    assert.equal((await resolveInRoot(state, runtime, interactiveRequest())).timeoutMs, 120000);
    assert.equal(runtime.resolve(interactiveRequest()).timeoutMs, 120000);
    await installed.dispose();
  });

  it('does not let an earlier wrapper resolve consume the root claim or raise a budget', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    const owner = { id: 'root-owner' };
    const other = { id: 'other-agent' };
    const exec = rootExec(owner, { arguments: { code: 'inspect(42)' } });
    let seen;
    await dispatch(state, exec, async () => {
      const foreign = runtime.resolve({
        program: 'await tools.wait_agent({})',
        bindings: [{ global: 'tools', functions: { wait_agent() {} } }],
        stateOwner: other,
      });
      const root = runtime.resolve({ program: exec.arguments.code, bindings: interactiveBindings(), stateOwner: owner });
      const late = runtime.resolve(interactiveRequest());
      seen = [foreign.timeoutMs, root.timeoutMs, late.timeoutMs];
      return { isError: false };
    });
    assert.deepEqual(seen, [20000, 20000, 20000]);
    await installed.dispose();
  });

  it('does not consume the root claim for another program or another owner', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    const owner = { id: 'owner' };
    const other = { id: 'other' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    let seen;
    await dispatch(state, rootExec(owner, { arguments: { code } }), async () => {
      const otherProgram = runtime.resolve(interactiveRequest('inspect(42)', { stateOwner: owner }));
      const otherOwner = runtime.resolve(interactiveRequest(code, { stateOwner: other }));
      const root = runtime.resolve(interactiveRequest(code, { stateOwner: owner }));
      const nested = runtime.resolve(interactiveRequest(code, { stateOwner: owner }));
      seen = [otherProgram.timeoutMs, otherOwner.timeoutMs, root.timeoutMs, nested.timeoutMs];
      return { isError: false };
    });
    assert.deepEqual(seen, [120000, 120000, 600000, 120000]);
    await installed.dispose();
  });

  it('protects an explicit timeoutMs on the dispatched run_code arguments', async () => {
    for (const explicit of [5000, null]) {
      const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
      const { ctx, state } = createContext(runtime);
      const installed = installRuntime(ctx, { unboundedInteractive: true });
      const owner = { id: 'owner-explicit' };
      const code = 'await tools.ask_user_question({ questions: [] })';
      const exec = rootExec(owner, { arguments: { code, timeoutMs: explicit } });
      let seen;
      await dispatch(state, exec, async () => {
        const dropped = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner });
        const forwarded = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner, timeoutMs: explicit });
        seen = [dropped.timeoutMs, forwarded.timeoutMs];
        return { isError: false };
      });
      assert.deepEqual(seen, [20000, explicit], 'explicit ' + String(explicit));
      await installed.dispose();
    }
  });

  it('does not claim a resolve after the root dispatch has settled', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    let late;
    await dispatch(state, rootExec(), async () => {
      late = new Promise(resolve => {
        setTimeout(() => { resolve(runtime.resolve(interactiveRequest()).timeoutMs); }, 0);
      });
      return { isError: false };
    });
    assert.equal(await late, 120000);
    await installed.dispose();
  });

  it('ignores resolves through another provider, including a captured old wrapper', async () => {
    const runtimeA = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const runtimeB = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalA = runtimeA.resolve;
    const originalB = runtimeB.resolve;
    const { ctx, state } = createContext(runtimeA);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    const oldWrapperA = runtimeA.resolve;
    state.runtime = runtimeB;
    const owner = { id: 'owner' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    let seen;
    await dispatch(state, rootExec(owner, { arguments: { code } }), async () => {
      const viaOldProvider = oldWrapperA({ program: code, bindings: interactiveBindings(), stateOwner: owner });
      const viaCurrentProvider = runtimeB.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner });
      seen = [viaOldProvider.timeoutMs, viaCurrentProvider.timeoutMs];
      return { isError: false };
    });
    assert.deepEqual(seen, [20000, 600000]);
    assert.equal(runtimeA.resolve, originalA);
    assert.notEqual(runtimeB.resolve, originalB);
    await installed.dispose();
    assert.equal(runtimeB.resolve, originalB);
  });

  it('degrades captured observer and resolve references from an unloaded instance', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const first = createContext(runtime);
    const firstInstall = installRuntime(first.ctx, { unboundedInteractive: true });
    const oldResolve = runtime.resolve;
    const oldObserver = observer(first.state);
    await firstInstall.dispose();
    const second = createContext(runtime);
    const secondInstall = installRuntime(second.ctx, { unboundedInteractive: true });
    const owner = { id: 'owner' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    let seen;
    await dispatch(second.state, rootExec(owner, { arguments: { code } }), async () => {
      const viaOld = oldResolve({ program: code, bindings: interactiveBindings(), stateOwner: owner });
      const viaCurrent = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner });
      seen = [viaOld.timeoutMs, viaCurrent.timeoutMs];
      return { isError: false };
    });
    assert.deepEqual(seen, [20000, 600000]);
    let staleBudget;
    const result = await oldObserver(rootExec(owner, { arguments: { code } }), async () => {
      staleBudget = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner }).timeoutMs;
      return { isError: false };
    });
    assert.deepEqual(result, { isError: false });
    assert.equal(staleBudget, 20000, 'an unloaded observer must not establish a claimable scope');
    await secondInstall.dispose();
  });

  it('keeps the shared policy while a surviving instance holds it', async () => {
    const runtime = budgetRuntime({ maxMs: 900000 });
    const original = runtime.resolve;
    const owner = { id: 'owner-shared' };
    const released = [];
    let runs = 0;
    const code = 'await tools.ask_user_question({ questions: [] })';
    runtime.retainsState = true;
    runtime.release = async target => { released.push(target); };
    runtime.run = async function run() {
      runs += 1;
      if (runs === 1) throw Object.assign(new Error(POLICY_MESSAGE), { code: 'PTC_RUNTIME_CONFLICT' });
      return { output: [] };
    };
    const originalRun = runtime.run;
    const first = createContext(runtime);
    const second = createContext(runtime);
    const settings = { unboundedInteractive: true, recoverEnvironment: true };
    const firstInstall = installRuntime(first.ctx, settings);
    const secondInstall = installRuntime(second.ctx, settings);
    const wrapper = runtime.resolve;
    const runWrapper = runtime.run;
    assert.notEqual(wrapper, original);
    assert.notEqual(runWrapper, originalRun);
    await secondInstall.dispose();
    assert.equal(runtime.resolve, wrapper, 'the shared resolve wrapper stays while an instance holds it');
    assert.equal(runtime.run, runWrapper, 'the shared run wrapper stays while an instance holds it');
    assert.equal(second.state.handlers[0].active, false);
    let spec;
    let result;
    await dispatch(first.state, rootExec(owner, { arguments: { code } }), async () => {
      spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner, signal: new AbortController().signal });
      result = await runtime.run(spec);
      return { isError: false, value: result };
    });
    assert.equal(spec.timeoutMs, 600000);
    assert.deepEqual(result, { output: [] });
    assert.deepEqual(released, [owner]);
    assert.equal(runs, 2);
    assert.equal(runtime.resolve, wrapper);
    assert.equal(runtime.run, runWrapper);
    await firstInstall.dispose();
    assert.equal(runtime.resolve, original);
    assert.equal(runtime.run, originalRun);
    assert.equal(first.state.handlers[0].active, false);
  });
});

describe('shared provider coordination', () => {
  it('tracks recovery specs without installing the budget wrapper for a recover-only instance', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    runtime.retainsState = true;
    let runs = 0;
    runtime.release = async () => {};
    runtime.run = async function run() {
      runs += 1;
      if (runs === 1) throw policyConflict();
      return { output: [] };
    };
    const originalRun = runtime.run;
    const owner = { id: 'recovery-only-owner' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    const context = createContext(runtime);
    const installed = installRuntime(context.ctx, { recoverEnvironment: true });
    assert.equal(runtime.resolve?.[BOUNDED_MARK], undefined, 'recoverEnvironment must not install the budget wrapper');
    assert.notEqual(runtime.resolve, originalResolve, 'recovery still records its owning root resolve');
    assert.notEqual(runtime.run, originalRun);
    const exec = rootExec(owner, { arguments: { code } });
    let spec;
    await dispatch(context.state, exec, async () => {
      spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner, signal: new AbortController().signal });
      await runtime.run(spec);
      return { isError: false };
    });
    assert.equal(spec.timeoutMs, 20000);
    assert.equal(runs, 2);
    assert.equal(installed.takeRecovery(exec), true);
    await installed.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('keeps the unbounded budget when another shared instance enables only recovery', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    runtime.retainsState = true;
    const released = [];
    let runs = 0;
    runtime.release = async owner => { released.push(owner); };
    runtime.run = async function run() {
      runs += 1;
      if (runs === 1) throw policyConflict();
      return { output: [] };
    };
    const originalRun = runtime.run;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true });
    const sharedResolve = runtime.resolve;
    assert.notEqual(sharedResolve, originalResolve);
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    assert.equal(runtime.resolve, sharedResolve, 'a recover-only instance keeps the existing resolve wrapper');
    assert.notEqual(runtime.run, originalRun);

    const ownerB = { id: 'b-owner' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    const execB = rootExec(ownerB, { arguments: { code } });
    let specB;
    let resultB;
    await dispatch(b.state, execB, async () => {
      specB = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: ownerB, signal: new AbortController().signal });
      resultB = await runtime.run(specB);
      return { isError: false, value: resultB };
    });
    assert.equal(specB.timeoutMs, 20000, 'a recovery-only dispatch does not raise its budget');
    assert.deepEqual(resultB, { output: [] });
    assert.deepEqual(released, [ownerB]);
    assert.equal(runs, 2);
    assert.equal(bInstall.takeRecovery(execB), true);
    assert.equal(aInstall.takeRecovery(execB), false);

    const ownerA = { id: 'a-owner' };
    const execA = rootExec(ownerA, { arguments: { code } });
    let specA;
    await dispatch(a.state, execA, async () => {
      specA = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: ownerA, signal: new AbortController().signal });
      return { isError: false };
    });
    assert.equal(specA.timeoutMs, 600000, 'the unbounded dispatch keeps its tools after the recover instance joined');

    let secondB;
    await dispatch(b.state, rootExec(ownerB, { arguments: { code } }), async () => {
      secondB = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: ownerB });
      return { isError: false };
    });
    assert.equal(secondB.timeoutMs, 20000);
    await aInstall.dispose();
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('uses only the tools of the unbounded observers in the current dispatch', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true, interactiveTools: ['ask_user_question'] });
    const bInstall = installRuntime(b.ctx, { unboundedInteractive: true, interactiveTools: ['bash'] });
    const ask = interactiveRequest('await tools.ask_user_question({ questions: [] })');
    const bash = interactiveRequest('await tools.bash({ command: "ls" })');
    assert.equal((await resolveInRoot(a.state, runtime, ask)).timeoutMs, 600000);
    assert.equal((await resolveInRoot(a.state, runtime, bash)).timeoutMs, 20000);
    assert.equal((await resolveInRoot(b.state, runtime, bash)).timeoutMs, 600000);
    assert.equal((await resolveInRoot(b.state, runtime, ask)).timeoutMs, 20000, 'another instance\'s tools are not in this dispatch');

    const combinedAsk = rootExec({}, { arguments: { code: ask.program } });
    let combined;
    await dispatchChain([a.state, b.state], combinedAsk, async () => {
      combined = runtime.resolve({ program: combinedAsk.arguments.code, bindings: interactiveBindings() });
      return { isError: false };
    });
    assert.equal(combined.timeoutMs, 600000, 'both tools are available when both observers join one exec');

    await aInstall.dispose();
    assert.notEqual(runtime.resolve, originalResolve);
    assert.equal((await resolveInRoot(b.state, runtime, bash)).timeoutMs, 600000);
    assert.equal((await resolveInRoot(b.state, runtime, ask)).timeoutMs, 20000);
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
  });

  it('does not take budget tools from a recover-only observer in the same dispatch', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true, interactiveTools: ['ask_user_question'] });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true, interactiveTools: ['bash'] });
    const bash = interactiveRequest('await tools.bash({ command: "ls" })');
    assert.equal((await resolveInRoot(a.state, runtime, bash)).timeoutMs, 20000);
    assert.equal((await resolveInRoot(b.state, runtime, bash)).timeoutMs, 20000);
    const exec = rootExec({}, { arguments: { code: bash.program } });
    let combined;
    await dispatchChain([a.state, b.state], exec, async () => {
      combined = runtime.resolve({ program: bash.program, bindings: interactiveBindings() });
      return { isError: false };
    });
    assert.equal(combined.timeoutMs, 20000, 'a recover-only observer cannot add interactive tools to the budget');
    assert.equal((await resolveInRoot(a.state, runtime, interactiveRequest())).timeoutMs, 600000);
    await aInstall.dispose();
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
  });

  it('does not recover a shared dispatch whose own observers did not enable recovery', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    runtime.retainsState = true;
    const released = [];
    let runs = 0;
    runtime.release = async owner => { released.push(owner); };
    runtime.run = async function run() {
      runs += 1;
      if (runs <= 2) throw policyConflict();
      return { output: [] };
    };
    const originalRun = runtime.run;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    const ownerA = { id: 'no-recovery-a' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    const execA = rootExec(ownerA, { arguments: { code } });
    await assert.rejects(dispatch(a.state, execA, async () => {
      const spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: ownerA, signal: new AbortController().signal });
      await runtime.run(spec);
      return { isError: false };
    }), /release the retained environment/);
    assert.equal(runs, 1);
    assert.deepEqual(released, []);
    assert.equal(aInstall.takeRecovery(execA), false);
    assert.equal(bInstall.takeRecovery(execA), false);
    const ownerB = { id: 'recovery-b' };
    const execB = rootExec(ownerB, { arguments: { code } });
    let resultB;
    await dispatch(b.state, execB, async () => {
      const spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: ownerB, signal: new AbortController().signal });
      resultB = await runtime.run(spec);
      return { isError: false, value: resultB };
    });
    assert.deepEqual(resultB, { output: [] });
    assert.equal(runs, 3);
    assert.deepEqual(released, [ownerB]);
    assert.equal(bInstall.takeRecovery(execB), true);
    await aInstall.dispose();
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('combines observers of one exec for budget and recovery', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    runtime.retainsState = true;
    const released = [];
    let runs = 0;
    runtime.release = async owner => { released.push(owner); };
    runtime.run = async function run() {
      runs += 1;
      if (runs === 1) throw policyConflict();
      return { output: [] };
    };
    const originalRun = runtime.run;
    const owner = { id: 'combined-owner' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true, interactiveTools: ['ask_user_question'] });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    const exec = rootExec(owner, { arguments: { code } });
    let spec;
    let result;
    await dispatchChain([a.state, b.state], exec, async () => {
      spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner, signal: new AbortController().signal });
      result = await runtime.run(spec);
      return { isError: false, value: result };
    });
    assert.equal(spec.timeoutMs, 600000);
    assert.deepEqual(result, { output: [] });
    assert.equal(runs, 2);
    assert.deepEqual(released, [owner]);
    assert.equal(bInstall.takeRecovery(exec), true);
    assert.equal(aInstall.takeRecovery(exec), false);
    await aInstall.dispose();
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('preserves an explicit timeout across combined shared observers', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    runtime.retainsState = true;
    const released = [];
    let runs = 0;
    runtime.release = async owner => { released.push(owner); };
    runtime.run = async function run() {
      runs += 1;
      if (runs === 1) throw policyConflict();
      return { output: [] };
    };
    const originalRun = runtime.run;
    const owner = { id: 'explicit-owner' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    const exec = rootExec(owner, { arguments: { code, timeoutMs: 5000 } });
    let spec;
    let result;
    await dispatchChain([a.state, b.state], exec, async () => {
      spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner, signal: new AbortController().signal });
      result = await runtime.run(spec);
      return { isError: false, value: result };
    });
    assert.equal(spec.timeoutMs, 20000, 'an explicit run_code timeout blocks the raise even when the resolve request omits it');
    assert.equal(runs, 2);
    assert.deepEqual(released, [owner]);
    assert.equal(bInstall.takeRecovery(exec), true);
    await aInstall.dispose();
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('keeps recovery for a recover-only survivor after the unbounded instance leaves', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    runtime.retainsState = true;
    const released = [];
    let runs = 0;
    runtime.release = async owner => { released.push(owner); };
    runtime.run = async function run() {
      runs += 1;
      if (runs === 1) throw policyConflict();
      return { output: [] };
    };
    const originalRun = runtime.run;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    await aInstall.dispose();
    assert.notEqual(runtime.resolve, originalResolve, 'the shared resolve wrapper stays to record the root spec for recovery');
    assert.equal(runtime.resolve?.[BOUNDED_MARK], undefined, 'the budget wrapper is removed with its last unbounded instance');
    assert.notEqual(runtime.run, originalRun);
    const owner = { id: 'survivor-owner' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    const exec = rootExec(owner, { arguments: { code } });
    let spec;
    let result;
    await dispatch(b.state, exec, async () => {
      spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner, signal: new AbortController().signal });
      result = await runtime.run(spec);
      return { isError: false, value: result };
    });
    assert.equal(spec.timeoutMs, 20000, 'no unbounded observer participates, so the budget is not raised');
    assert.equal(runs, 2);
    assert.deepEqual(released, [owner]);
    assert.equal(bInstall.takeRecovery(exec), true);
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('removes only the recovery wrapper when the recover instance leaves the unbounded one', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    await bInstall.dispose();
    assert.equal(runtime.run, originalRun, 'the recovery wrapper is restored when its last reference leaves');
    assert.notEqual(runtime.resolve, originalResolve, 'the budget wrapper stays for the unbounded instance');
    assert.equal((await resolveInRoot(a.state, runtime, interactiveRequest())).timeoutMs, 600000);
    await aInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('keeps independent providers isolated', async () => {
    const runtimeA = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const runtimeB = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalA = runtimeA.resolve;
    const originalB = runtimeB.resolve;
    const a = createContext(runtimeA);
    const b = createContext(runtimeB);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true });
    const bInstall = installRuntime(b.ctx, { unboundedInteractive: true, interactiveTools: ['bash'] });
    assert.equal((await resolveInRoot(a.state, runtimeA, interactiveRequest())).timeoutMs, 600000);
    assert.equal((await resolveInRoot(b.state, runtimeB, interactiveRequest())).timeoutMs, 20000);
    assert.equal((await resolveInRoot(b.state, runtimeB, interactiveRequest('await tools.bash({ command: "ls" })'))).timeoutMs, 600000);
    let crossProvider;
    await dispatch(b.state, rootExec({}, { arguments: { code: 'await tools.ask_user_question({ questions: [] })' } }), async () => {
      crossProvider = runtimeA.resolve({ program: 'await tools.ask_user_question({ questions: [] })', bindings: interactiveBindings() });
      return { isError: false };
    });
    assert.equal(crossProvider.timeoutMs, 20000, 'a wrapper for another provider does not consume this dispatch');
    await aInstall.dispose();
    await bInstall.dispose();
    assert.equal(runtimeA.resolve, originalA);
    assert.equal(runtimeB.resolve, originalB);
  });

  it('keeps concurrent shared dispatches isolated by their own participants', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true, interactiveTools: ['ask_user_question'] });
    const bInstall = installRuntime(b.ctx, { unboundedInteractive: true, interactiveTools: ['bash'] });
    let releaseA;
    let releaseB;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    const gateB = new Promise(resolve => { releaseB = resolve; });
    const code = 'await tools.ask_user_question({ questions: [] })';
    let specA;
    let specB;
    const aDone = dispatch(a.state, rootExec({}, { arguments: { code } }), async () => {
      specA = runtime.resolve({ program: code, bindings: interactiveBindings() });
      await gateA;
      return { isError: false };
    });
    const bDone = dispatch(b.state, rootExec({}, { arguments: { code } }), async () => {
      specB = runtime.resolve({ program: code, bindings: interactiveBindings() });
      await gateB;
      return { isError: false };
    });
    assert.equal(specA.timeoutMs, 600000);
    assert.equal(specB.timeoutMs, 20000, 'the other dispatch tools do not leak into this one');
    assert.equal(runtime.resolve({ program: code, bindings: interactiveBindings() }).timeoutMs, 20000);
    releaseA();
    releaseB();
    await Promise.all([aDone, bDone]);
    await aInstall.dispose();
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
  });

  it('keeps the wrapper on the old provider for a surviving shared instance', async () => {
    const runtimeA = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const runtimeB = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalA = runtimeA.resolve;
    const originalB = runtimeB.resolve;
    const a = createContext(runtimeA);
    const b = createContext(runtimeA);
    const first = installRuntime(a.ctx, { unboundedInteractive: true });
    const second = installRuntime(b.ctx, { unboundedInteractive: true });
    const oldWrapperA = runtimeA.resolve;
    a.state.runtime = runtimeB;
    const code = 'await tools.ask_user_question({ questions: [] })';
    let specB;
    await dispatch(a.state, rootExec({}, { arguments: { code } }), async () => {
      specB = runtimeB.resolve({ program: code, bindings: interactiveBindings() });
      return { isError: false };
    });
    assert.equal(specB.timeoutMs, 600000);
    assert.equal(runtimeA.resolve, oldWrapperA, 'the old provider wrapper stays for the surviving instance');
    assert.notEqual(runtimeB.resolve, originalB);
    assert.equal((await resolveInRoot(b.state, runtimeA, interactiveRequest())).timeoutMs, 600000);
    await first.dispose();
    assert.notEqual(runtimeA.resolve, originalA, 'the old provider still has a holder');
    assert.equal(runtimeB.resolve, originalB);
    await second.dispose();
    assert.equal(runtimeA.resolve, originalA);
  });

  it('does not install the recovery resolve wrapper over a foreign replacement', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    const foreign = request => originalResolve(request);
    runtime.resolve = foreign;
    await aInstall.dispose();
    assert.equal(runtime.resolve, foreign, 'the foreign resolve wrapper is left in place');
    assert.equal(a.state.warnings.some(warning => warning.includes('replaced by another owner')), true);
    await bInstall.dispose();
    assert.equal(runtime.resolve, foreign);
  });

  it('does not refit an owned budget wrapper over a foreign replacement when the service proxy changes', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    const owned = runtime.resolve;
    assert.notEqual(owned, originalResolve);
    const foreign = request => originalResolve(request);
    runtime.resolve = foreign;
    state.runtime = { [SERVICE_ORIGINAL]: runtime };
    await dispatch(state, rootExec(), async () => ({ isError: false }));
    assert.equal(runtime.resolve, foreign, 'a foreign replacement is not wrapped again');
    assert.equal(state.warnings.some(warning => warning.includes('replaced by another owner')), true);
    await installed.dispose();
    assert.equal(runtime.resolve, foreign, 'disposing must not overwrite the foreign wrapper');
  });

  it('keeps the budget policy working when another shared instance cannot install recovery', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    const originalResolve = runtime.resolve;
    Object.defineProperty(runtime, 'run', {
      configurable: true,
      get() { throw new Error('run hidden'); },
    });
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { unboundedInteractive: true });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    assert.equal(b.state.warnings.some(warning => warning.includes('retained-environment recovery')), true);
    assert.equal((await resolveInRoot(a.state, runtime, interactiveRequest())).timeoutMs, 600000);
    await aInstall.dispose();
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
  });

  it('shares the official initializer and releases it only after the last holder disposes', async () => {
    const { runtime, control } = initializerRuntime();
    const x = createContext(runtime);
    const y = createContext(runtime);
    const xInstall = installRuntime(x.ctx, { ptcNoArgs: true });
    const yInstall = installRuntime(y.ctx, { ptcNoArgs: true });
    const on = control.registrations.length;
    const off = control.cleanupCalls;
    assert.equal(control.registrations.length, 1, 'the second instance shares one registration');
    assert.equal(runtime.hasInitializer, true);
    await xInstall.dispose();
    const afterX = control.cleanupCalls;
    assert.equal(runtime.hasInitializer, true, 'disposing one holder does not release the shared initializer');
    await yInstall.dispose();
    const afterY = control.cleanupCalls;
    await yInstall.dispose();
    const again = control.cleanupCalls;
    assert.deepEqual([on, off, afterX, afterY, again], [1, 0, 0, 1, 1]);
    assert.equal(runtime.hasInitializer, false);
    await xInstall.dispose();
    assert.equal(control.cleanupCalls, 1, 'a repeated dispose of an already released holder does nothing');
  });

  it('retries a failed shared initializer cleanup and registers again for a new lifecycle', async () => {
    const { runtime, control } = initializerRuntime({ failCleanup: 1 });
    const x = createContext(runtime);
    const y = createContext(runtime);
    const xInstall = installRuntime(x.ctx, { ptcNoArgs: true });
    const yInstall = installRuntime(y.ctx, { ptcNoArgs: true });
    await xInstall.dispose();
    assert.equal(control.cleanupCalls, 0, 'the first holder does not clean the shared initializer');
    await yInstall.dispose();
    assert.equal(control.cleanupCalls, 1);
    assert.equal(runtime.hasInitializer, true, 'a failed cleanup keeps the registration for retry');
    assert.equal(y.state.warnings.some(warning => warning.includes('could not release the environment initializer')), true);
    const z = createContext(runtime);
    const zInstall = installRuntime(z.ctx, { ptcNoArgs: true });
    await flush();
    await flush();
    assert.equal(control.cleanupCalls, 2, 'the new lifecycle retries the failed cleanup');
    assert.equal(control.registrations.length, 2);
    assert.equal(runtime.hasInitializer, true);
    await zInstall.dispose();
    assert.equal(control.cleanupCalls, 3);
    assert.equal(runtime.hasInitializer, false);
  });

  it('retries a failed initializer cleanup on the next unrelated lifecycle touch', async () => {
    const { runtime, control } = initializerRuntime({ failCleanup: 1 });
    const originalResolve = runtime.resolve;
    const a = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { ptcNoArgs: true });
    await aInstall.dispose();
    assert.equal(control.cleanupCalls, 1);
    assert.equal(runtime.hasInitializer, true);
    assert.equal(a.state.warnings.some(warning => warning.includes('could not release the environment initializer')), true);
    const b = createContext(runtime);
    const bInstall = installRuntime(b.ctx, { unboundedInteractive: true });
    await flush();
    await flush();
    assert.equal(control.cleanupCalls, 2);
    assert.equal(runtime.hasInitializer, false);
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
  });

  it('stops an in-flight shared recovery when the last participating recover instance unloads', async () => {
    const runtime = budgetRuntime({ maxMs: 900000, defaultMs: 20000 });
    runtime.retainsState = true;
    let runs = 0;
    runtime.run = async function run() {
      runs += 1;
      throw policyConflict();
    };
    const originalRun = runtime.run;
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let releaseStarted;
    const started = new Promise(resolve => { releaseStarted = resolve; });
    const released = [];
    runtime.release = async owner => {
      released.push(owner);
      releaseStarted();
      await gate;
    };
    const owner = { id: 'unloaded-owner' };
    const code = 'await tools.ask_user_question({ questions: [] })';
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { recoverEnvironment: true });
    const bInstall = installRuntime(b.ctx, { recoverEnvironment: true });
    const exec = rootExec(owner, { arguments: { code } });
    const dispatched = dispatch(a.state, exec, async () => {
      const spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner, signal: new AbortController().signal });
      await runtime.run(spec);
      return { isError: false };
    });
    await started;
    await aInstall.dispose();
    releaseGate();
    await assert.rejects(dispatched, /release the retained environment/);
    assert.equal(runs, 1, 'an unloading recover instance stops the retry even while another recover instance is installed');
    assert.deepEqual(released, [owner]);
    assert.equal(aInstall.takeRecovery(exec), false);
    await bInstall.dispose();
    assert.equal(runtime.run, originalRun);
  });
});

describe('runtime error containment', () => {
  it('keeps dispatching and diagnostics working when the runtime cannot be read', async () => {
    const { runtime } = initializerRuntime();
    const { ctx, state } = createContext(runtime);
    state.readError = new Error('runtime hidden');
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    assert.equal(state.warnings.some(warning => warning.includes('could not read the PTC runtime')), true);
    let nextCalls = 0;
    const result = await dispatch(state, rootExec(), async () => {
      nextCalls += 1;
      return { isError: false, value: 1 };
    });
    assert.deepEqual(result, { isError: false, value: 1 });
    assert.equal(nextCalls, 1);
    assert.equal(installed.takeRecovery(rootExec()), false);
    await installed.dispose();
  });

  it('keeps the initializer when no hook source exists', async () => {
    const { runtime, control } = initializerRuntime();
    const warnings = [];
    const ctx = {
      logger: { warn(message) { warnings.push(String(message)); } },
      get(name) { return name === 'ptcRuntime' ? runtime : undefined; },
    };
    const installed = installRuntime(ctx, { ptcNoArgs: true });
    assert.equal(control.registrations.length, 1);
    assert.equal(warnings.some(warning => warning.includes('could not watch run_code dispatch')), true);
    await installed.dispose();
    assert.equal(control.cleanupCalls, 1);
    assert.equal(installed.takeRecovery(undefined), false);
  });

  it('contains a throwing resolve getter and still calls next once', async () => {
    const runtime = {
      language: 'typescript', programFormat: 'function-body',
      get resolve() { throw new Error('resolve unavailable'); },
      async run() { return { output: [] }; },
      timeout: { defaultMs: 120000, maxMs: 900000 },
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { unboundedInteractive: true });
    assert.equal(state.warnings.some(warning => warning.includes('resolve policy')), true);
    let nextCalls = 0;
    const result = await dispatch(state, rootExec(), async () => {
      nextCalls += 1;
      return { isError: false, value: 'kept' };
    });
    assert.deepEqual(result, { isError: false, value: 'kept' });
    assert.equal(nextCalls, 1);
    await installed.dispose();
  });

  it('never throws from takeRecovery or dispose', async () => {
    const { runtime } = initializerRuntime();
    const { ctx } = createContext(runtime);
    const installed = installRuntime(ctx, { ptcNoArgs: true, unboundedInteractive: true, recoverEnvironment: true });
    for (const value of [undefined, null, 0, 'x', Symbol('x'), {}, Object.freeze({})]) {
      assert.equal(installed.takeRecovery(value), false);
    }
    await installed.dispose();
    await installed.dispose();
  });
});

describe('combined opt-ins', () => {
  it('applies all three strategies independently on one provider and releases them together', async () => {
    const owner = { id: 'agent-combined' };
    const { runtime, control } = initializerRuntime();
    runtime.timeout = { defaultMs: 120000, maxMs: 900000 };
    runtime.retainsState = true;
    const released = [];
    runtime.resolve = (request) => {
      if (request?.timeoutMs === null) return { ...request, cwd: '/workspace', timeoutMs: null };
      if (typeof request?.timeoutMs === 'number') return { ...request, cwd: '/workspace', timeoutMs: request.timeoutMs };
      return { ...request, cwd: '/workspace', timeoutMs: 120000 };
    };
    runtime.release = async (o) => { released.push(o); };
    let runs = 0;
    runtime.run = async () => {
      runs += 1;
      if (runs === 1) throw policyConflict();
      return { output: [] };
    };
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const waitDefinition = { name: 'wait_agent', async execute() { return { timedOut: true }; } };
    const waitExecute = waitDefinition.execute;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, {
      ptcNoArgs: true, recoverEnvironment: true, unboundedInteractive: true,
      interactiveTools: ['ask_user_question', 'wait_agent'],
    });
    assert.equal(control.registrations.length, 1);
    assert.notEqual(runtime.resolve, originalResolve);
    assert.notEqual(runtime.run, originalRun);

    const exec = rootExec(owner, { arguments: { code: 'await tools.ask_user_question({ questions: [] })' } });
    const argsRef = exec.arguments;
    let spec;
    let runResult;
    await dispatch(state, exec, async () => {
      spec = runtime.resolve({
        program: exec.arguments.code, bindings: interactiveBindings(),
        stateOwner: owner, signal: new AbortController().signal,
      });
      runResult = await runtime.run(spec);
      return { isError: false, value: runResult.value };
    });
    assert.equal(spec.timeoutMs, 600000);
    assert.deepEqual(runResult, { output: [] });
    assert.equal(runs, 2);
    assert.deepEqual(released, [owner]);
    assert.equal(installed.takeRecovery(exec), true);
    assert.equal(installed.takeRecovery(exec), false);
    assert.equal(exec.arguments, argsRef);
    assert.equal(waitDefinition.execute, waitExecute);

    await installed.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
    assert.equal(control.cleanupCalls, 1);
    assert.equal(runtime.hasInitializer, false);
    assert.equal(state.handlers[0].active, false);
  });
});

describe('waitForUser lifecycle', () => {
  it('stays inert when waitForUser is false and the legacy opt-ins are off', async () => {
    const runtime = budgetRuntime();
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, {
      waitForUser: false, ptcNoArgs: false, unboundedInteractive: false, recoverEnvironment: false,
    });
    assert.equal(state.gets.length, 0, 'the runtime must not be read');
    assert.equal(state.handlers.length, 0, 'no hook may be registered');
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
    await installed.dispose();
  });

  it('registers its observer without a provider and removes it on dispose', async () => {
    const { ctx, state } = createContext(undefined);
    const installed = installRuntime(ctx, { waitForUser: true });
    assert.equal(state.handlers.filter(handler => handler.event === 'tools/execute' && handler.active).length, 1);
    let nextCalls = 0;
    assert.deepEqual(await dispatch(state, rootExec(), async () => { nextCalls += 1; return { isError: false, value: 7 }; }), { isError: false, value: 7 });
    assert.equal(nextCalls, 1);
    await installed.dispose();
    assert.equal(state.handlers.every(handler => handler.active === false), true);
  });

  it('installs root spec tracking and the run wrapper for waitForUser alone, then restores both', async () => {
    const runtime = budgetRuntime();
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    const wrappedResolve = runtime.resolve;
    const wrappedRun = runtime.run;
    assert.notEqual(wrappedResolve, originalResolve);
    assert.equal(wrappedResolve?.[BOUNDED_MARK], undefined, 'waitForUser alone must not install the budget policy');
    assert.notEqual(wrappedRun, originalRun);
    const code = 'inspect(42)';
    const exec = rootExec({}, { arguments: { code } });
    await dispatch(state, exec, async () => {
      const spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: exec.agent });
      assert.deepEqual(await runtime.run(spec), { output: [] });
      return { isError: false };
    });
    await installed.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('keeps the shared wrappers while another waitForUser instance holds them', async () => {
    const runtime = budgetRuntime();
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { waitForUser: true });
    const bInstall = installRuntime(b.ctx, { waitForUser: true });
    const wrappedResolve = runtime.resolve;
    const wrappedRun = runtime.run;
    assert.notEqual(wrappedResolve, originalResolve);
    assert.notEqual(wrappedRun, originalRun);
    await aInstall.dispose();
    assert.equal(runtime.resolve, wrappedResolve);
    assert.equal(runtime.run, wrappedRun);
    const code = 'inspect(42)';
    const exec = rootExec({}, { arguments: { code } });
    await dispatch(b.state, exec, async () => {
      const spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: exec.agent });
      assert.deepEqual(await runtime.run(spec), { output: [] });
      return { isError: false };
    });
    await bInstall.dispose();
    assert.equal(runtime.resolve, originalResolve);
    assert.equal(runtime.run, originalRun);
  });

  it('does not enable recovery or the budget policy for waitForUser alone', async () => {
    const runtime = budgetRuntime();
    runtime.retainsState = true;
    runtime.released = [];
    runtime.release = async owner => { runtime.released.push(owner); };
    let runs = 0;
    runtime.run = async () => { runs += 1; throw policyConflict(); };
    const owner = { id: 'wait-only-owner' };
    const code = 'inspect(42)';
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    await assert.rejects(dispatch(state, rootExec(owner, { arguments: { code } }), async () => {
      const spec = runtime.resolve({ program: code, bindings: interactiveBindings(), stateOwner: owner });
      assert.equal(spec.timeoutMs, 120000, 'the budget stays the host default');
      await runtime.run(spec);
      return { isError: false };
    }), /release the retained environment/);
    assert.equal(runs, 1);
    assert.deepEqual(runtime.released, []);
    await installed.dispose();
  });

  it('leaves a foreign run wrapper in place when a waitForUser instance disposes', async () => {
    const runtime = budgetRuntime();
    const originalResolve = runtime.resolve;
    const originalRun = runtime.run;
    const { ctx } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    assert.notEqual(runtime.run, originalRun);
    const foreign = async () => ({ foreign: true });
    runtime.run = foreign;
    await installed.dispose();
    assert.equal(runtime.run, foreign, 'disposing must not overwrite another plugin\'s run wrapper');
    assert.equal(runtime.resolve, originalResolve);
  });
});

describe('waitForUser root-run integration', () => {
  const ASK = 'await tools.ask_user_question({ questions: [] })';

  it('guards omitted-owner root specs carrying host run_code markers', async () => {
    for (const markers of [
      { errorClass: true, discardCompletion: false },
      { errorClass: false, discardCompletion: true },
      { errorClass: true, discardCompletion: true },
    ]) {
      const runtime = observedRuntime();
      const { ctx, state } = createContext(runtime);
      const installed = installRuntime(ctx, { waitForUser: true });
      const agent = { id: 'omitted-owner-agent' };
      const exec = rootExec(agent, { arguments: { code: ASK } });
      let spec;
      await dispatch(state, exec, async () => {
        spec = runtime.resolve(hostRunCodeRequest(ASK, { ...markers, timeoutMs: 300 }));
        await runtime.run(spec);
        return { isError: false };
      });
      assert.equal(runtime.seen.length, 1);
      assert.notEqual(runtime.seen[0], spec);
      assert.equal(runtime.seen[0].timeoutMs, null);
      assert.equal(runtime.seen[0].stateOwner, undefined);
      assert.equal(spec.timeoutMs, 300);
      assert.equal(spec.stateOwner, undefined);
      await installed.dispose();
    }
  });

  it('keeps explicit owner matching separate from the omitted-owner binding check', async () => {
    const runtime = observedRuntime();
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    const agent = { id: 'matching-owner-agent' };
    const exec = rootExec(agent, { arguments: { code: ASK } });
    let spec;
    await dispatch(state, exec, async () => {
      spec = runtime.resolve(hostRunCodeRequest(ASK, {
        owner: agent, errorClass: false, discardCompletion: false, timeoutMs: 300,
      }));
      await runtime.run(spec);
      return { isError: false };
    });
    assert.notEqual(runtime.seen[0], spec, 'a matching explicit owner still qualifies without host markers');
    assert.equal(runtime.seen[0].timeoutMs, null);
    assert.equal(runtime.seen[0].stateOwner, agent);
    await installed.dispose();
  });

  it('keeps omitted-owner specs without both real binding markers, or with a wrong owner, native', async () => {
    const cases = [
      { label: 'no markers', program: ASK, owner: undefined, errorClass: false, discardCompletion: false },
      { label: 'custom tools global', program: 'await custom_tools.ask_user_question({ questions: [] })', owner: undefined, global: 'custom_tools', errorClass: true, discardCompletion: true },
      { label: 'wrong explicit owner', program: ASK, owner: { id: 'wrong-owner' }, errorClass: true, discardCompletion: true },
    ];
    for (const entry of cases) {
      const runtime = observedRuntime();
      const { ctx, state } = createContext(runtime);
      const installed = installRuntime(ctx, { waitForUser: true });
      const agent = { id: 'actual-agent' };
      const exec = rootExec(agent, { arguments: { code: entry.program } });
      let spec;
      await dispatch(state, exec, async () => {
        spec = runtime.resolve(hostRunCodeRequest(entry.program, {
          owner: entry.owner, global: entry.global, errorClass: entry.errorClass,
          discardCompletion: entry.discardCompletion, timeoutMs: 300,
        }));
        await runtime.run(spec);
        return { isError: false };
      });
      assert.equal(runtime.seen.length, 1, entry.label);
      assert.equal(runtime.seen[0], spec, entry.label + ': the native spec is untouched');
      assert.equal(spec.timeoutMs, 300, entry.label);
      await installed.dispose();
    }
  });

  it('only delegates the exact resolved root spec while its dispatch is active', async () => {
    const runtime = observedRuntime();
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    const agent = { id: 'exact-spec-agent' };
    const exec = rootExec(agent, { arguments: { code: ASK } });
    let spec;
    let equivalent;
    await dispatch(state, exec, async () => {
      spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs: 300 }));
      equivalent = { ...spec };
      await runtime.run(equivalent);
      return { isError: false };
    });
    assert.equal(runtime.seen[0], equivalent, 'an equivalent spec is not the root spec');
    assert.equal(equivalent.timeoutMs, 300);
    await runtime.run(spec);
    assert.equal(runtime.seen[1], spec, 'a run after the dispatch settled keeps its native spec');
    assert.equal(spec.timeoutMs, 300);
    await installed.dispose();
  });

  it('keeps the original finite budget for ordinary, comment, string and locally shadowed programs', async () => {
    const runtime = budgetProbeRuntime();
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    const agent = { id: 'ordinary-agent' };
    const programs = [
      'inspect(42)',
      '// await tools.ask_user_question({ questions: [] })\ninspect(42)',
      'const label = "tools.ask_user_question";\ninspect(label)',
      'const ask_user_question = async () => ({ answers: [] });\nawait ask_user_question();',
    ];
    for (const program of programs) {
      const exec = rootExec(agent, { arguments: { code: program } });
      let spec;
      let result;
      await dispatch(state, exec, async () => {
        spec = runtime.resolve(hostRunCodeRequest(program, { owner: agent, timeoutMs: 100 }));
        result = await runtime.run(spec);
        return { isError: false };
      });
      const seen = runtime.seen.at(-1);
      assert.equal(spec.timeoutMs, 100, program + ': the resolved spec keeps its finite budget');
      assert.notEqual(result.budget, 'safety', program + ': work must not be paused without an ask call');
      assert.ok(result.elapsed >= 40, program + ': the budget must last for the original deadline');
      assert.ok(result.elapsed < 1000, program + ': the budget must not be relaxed');
      if (seen.timeoutMs === null) {
        assert.equal(result.budget, 'signal', program + ': the qualified copy uses its local timer');
      } else {
        assert.equal(result.budget, 'native', program + ': native host budgets remain enforceable');
      }
    }
    await installed.dispose();
  });

  it('keeps specs without a usable interactive binding or finite deadline native', async () => {
    const cases = [
      {
        label: 'no ask binding',
        bindings: [{
          global: 'tools',
          functions: { bash: async () => ({}) },
          errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
        }],
        timeoutMs: 300,
      },
      {
        label: 'no finite deadline',
        bindings: hostRunCodeRequest(ASK).bindings,
        timeoutMs: null,
      },
    ];
    for (const entry of cases) {
      const runtime = observedRuntime();
      const { ctx, state } = createContext(runtime);
      const installed = installRuntime(ctx, { waitForUser: true });
      const agent = { id: 'native-qualification-agent' };
      const exec = rootExec(agent, { arguments: { code: ASK } });
      let spec;
      await dispatch(state, exec, async () => {
        spec = runtime.resolve({
          program: ASK, bindings: entry.bindings, timeoutMs: entry.timeoutMs,
          stateOwner: agent, discardCompletion: true,
        });
        await runtime.run(spec);
        return { isError: false };
      });
      assert.equal(runtime.seen.length, 1, entry.label);
      assert.equal(runtime.seen[0], spec, entry.label + ': the native spec is untouched');
      assert.equal(spec.timeoutMs, entry.timeoutMs, entry.label);
      await installed.dispose();
    }
  });

  it('keeps a non-root workflow-shaped run native inside an active root dispatch', async () => {
    const runtime = observedRuntime();
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    const agent = { id: 'non-root-agent' };
    let spec;
    await dispatch(state, rootExec(agent, { arguments: { code: 'inspect(outer)' } }), async () => {
      await dispatch(state, rootExec(agent, {
        arguments: { code: ASK }, parent: { name: 'workflow' },
      }), async () => {
        spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs: 300 }));
        await runtime.run(spec);
        return { isError: false };
      });
      return { isError: false };
    });
    assert.equal(runtime.seen.length, 1);
    assert.equal(runtime.seen[0], spec, 'a non-root run keeps its native spec');
    assert.equal(spec.timeoutMs, 300);
    await installed.dispose();
  });

  it('pauses for a retained ask alias resolved to the current run binding', async () => {
    const runtime = budgetRuntime();
    runtime.seen = [];
    let calls = 0;
    runtime.run = async function (spec) {
      runtime.seen.push(spec);
      calls += 1;
      if (calls === 1) return { output: [] };
      // The worker resolves a saved binding by name against the current evaluation,
      // so the next run reaches this copy's wrapper rather than the first closure.
      const current = spec.bindings[0].functions.ask_user_question;
      await current({ questions: [] });
      return { output: [], aborted: spec.signal?.aborted === true };
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    const agent = { id: 'retained-alias-agent' };
    const timeoutMs = 100;
    const saveProgram = 'const savedAsk = tools.ask_user_question;';
    const callProgram = 'await savedAsk({ questions: [] });';
    const delayMs = 250;
    function delayedRequest(program) {
      const request = hostRunCodeRequest(program, { owner: agent, timeoutMs });
      request.bindings[0].functions.ask_user_question = async () => {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        return { answers: [] };
      };
      request.signal = new AbortController().signal;
      return request;
    }
    let callSpec;
    await dispatch(state, rootExec(agent, { arguments: { code: saveProgram } }), async () => {
      await runtime.run(runtime.resolve(delayedRequest(saveProgram)));
      return { isError: false };
    });
    let result;
    await dispatch(state, rootExec(agent, { arguments: { code: callProgram } }), async () => {
      callSpec = runtime.resolve(delayedRequest(callProgram));
      result = await runtime.run(callSpec);
      return { isError: false };
    });
    assert.equal(runtime.seen.length, 2);
    assert.equal(runtime.seen[1].timeoutMs, null, 'a retained alias run receives the local-timer copy');
    assert.equal(callSpec.timeoutMs, timeoutMs, 'the resolved spec keeps its finite budget');
    assert.equal(result.aborted, false, 'the ask alias pauses the timer for longer than the budget');
    await installed.dispose();
  });

  it('pauses dynamic property access when it reaches the current ask binding', async () => {
    const runtime = budgetRuntime();
    runtime.seen = [];
    runtime.run = async function (spec) {
      runtime.seen.push(spec);
      const parts = ['ask', 'user', 'question'];
      const binding = spec.bindings[0].functions[parts.join('_')];
      await binding({ questions: [] });
      return { output: [], aborted: spec.signal?.aborted === true };
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true });
    const agent = { id: 'dynamic-access-agent' };
    const timeoutMs = 100;
    const delayMs = 250;
    const program = "const parts = ['ask', 'user', 'question'];\nawait tools[parts.join('_')]({ questions: [] });";
    const request = hostRunCodeRequest(program, { owner: agent, timeoutMs });
    request.bindings[0].functions.ask_user_question = async () => {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return { answers: [] };
    };
    request.signal = new AbortController().signal;
    let spec;
    let result;
    await dispatch(state, rootExec(agent, { arguments: { code: program } }), async () => {
      spec = runtime.resolve(request);
      result = await runtime.run(spec);
      return { isError: false };
    });
    assert.equal(runtime.seen.length, 1);
    assert.equal(runtime.seen[0].timeoutMs, null, 'dynamic access receives the local-timer copy');
    assert.equal(spec.timeoutMs, timeoutMs, 'the resolved spec keeps its finite budget');
    assert.equal(result.aborted, false, 'dynamic access to the real binding pauses the timer');
    await installed.dispose();
  });

  it('does not pause a host-token run while its ask binding is queued', async () => {
    const runtime = budgetRuntime();
    runtime.seen = [];
    const { ctx, state } = createContext(runtime);
    const agent = { id: 'token-queued-agent' };
    const rootToken = Symbol('queued-root');
    const timeoutMs = 60;
    let releaseAsk;
    runtime.run = async function (spec) {
      runtime.seen.push(spec);
      const started = Date.now();
      const pending = spec.bindings[0].functions.ask_user_question({ questions: [] });
      const outcome = await Promise.race([
        waitForAbort(spec.signal).then(() => 'abort'),
        pending.then(() => 'ask'),
        delay(500).then(() => 'safety'),
      ]);
      return {
        output: [], outcome, aborted: spec.signal.aborted === true, elapsed: Date.now() - started,
      };
    };
    const installed = installRuntime(ctx, { waitForUser: true });
    let spec;
    let result;
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: ASK } }), async () => {
      spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs }));
      spec.bindings[0].functions.ask_user_question = () => new Promise((resolve) => { releaseAsk = resolve; });
      result = await runtime.run(spec);
      return { isError: false };
    });
    releaseAsk?.({ answers: [] });
    assert.equal(runtime.seen.length, 1);
    assert.equal(runtime.seen[0].timeoutMs, null, 'a token-qualified root receives the local-timer copy');
    assert.equal(spec.timeoutMs, timeoutMs);
    assert.equal(result.outcome, 'abort', 'the queued binding must not pause the local timer');
    assert.equal(result.aborted, true);
    assert.ok(result.elapsed < 500);
    await installed.dispose();
  });

  it('pauses at the token-matched ask subcall and resumes after it', async () => {
    const runtime = budgetRuntime();
    runtime.seen = [];
    const { ctx, state } = createContext(runtime);
    const agent = { id: 'token-child-agent' };
    const rootToken = Symbol('child-root');
    const timeoutMs = 60;
    const childMs = 140;
    const childExec = {
      name: 'ask_user_question', token: Symbol('ask-child'), parent: { token: rootToken },
    };
    runtime.run = async function (spec) {
      runtime.seen.push(spec);
      const started = Date.now();
      await spec.bindings[0].functions.ask_user_question({ questions: [] });
      const abortedDuringAsk = spec.signal.aborted === true;
      const resumed = await Promise.race([
        waitForAbort(spec.signal).then(() => 'abort'),
        delay(500).then(() => 'safety'),
      ]);
      return {
        output: [], abortedDuringAsk, abortedAfter: spec.signal.aborted === true,
        resumed, elapsed: Date.now() - started,
      };
    };
    const installed = installRuntime(ctx, { waitForUser: true });
    let result;
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: ASK } }), async () => {
      const spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs }));
      spec.bindings[0].functions.ask_user_question = async () => {
        await dispatch(state, childExec, async () => {
          await delay(childMs);
          return { output: [] };
        });
        return { answers: [] };
      };
      result = await runtime.run(spec);
      return { isError: false };
    });
    assert.equal(runtime.seen.length, 1);
    assert.equal(runtime.seen[0].timeoutMs, null);
    assert.equal(result.abortedDuringAsk, false, 'the matching ask subcall must pause the timer');
    assert.equal(result.resumed, 'abort', 'the timer must resume after the ask subcall');
    assert.equal(result.abortedAfter, true);
    assert.ok(result.elapsed >= childMs);
    await installed.dispose();
  });

  it('marks a matching non-ask child dispatch as execution evidence for timeout wording', async () => {
    const runtime = budgetRuntime();
    runtime.seen = [];
    const { ctx, state } = createContext(runtime);
    const agent = { id: 'token-evidence-agent' };
    const rootToken = Symbol('evidence-root');
    const timeoutMs = 60;
    runtime.run = async function (spec) {
      runtime.seen.push(spec);
      await dispatch(state, {
        name: 'probe', token: Symbol('probe-child'), parent: { token: rootToken },
      }, async () => ({ output: [] }));
      await waitForAbort(spec.signal);
      return {
        output: [], error: { kind: 'abort', message: 'execution canceled; retained variables were cleared' },
      };
    };
    const installed = installRuntime(ctx, { waitForUser: true });
    let result;
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: ASK } }), async () => {
      const spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs }));
      result = await runtime.run(spec);
      return { isError: false };
    });
    assert.equal(result.error.kind, 'timeout');
    assert.equal(
      result.error.message,
      'execution timed out during execution (60ms); retained variables were cleared',
      'entering a real subcall proves the program executed',
    );
    await installed.dispose();
  });

  it('ignores ask subcalls whose parent token is not this root', async () => {
    const runtime = budgetRuntime();
    runtime.seen = [];
    const { ctx, state } = createContext(runtime);
    const agent = { id: 'token-mismatch-agent' };
    const rootToken = Symbol('mismatch-root');
    const timeoutMs = 60;
    runtime.run = async function (spec) {
      runtime.seen.push(spec);
      await dispatch(state, {
        name: 'ask_user_question', token: Symbol('other-child'), parent: { token: Symbol('other-root') },
      }, async () => {
        await delay(120);
        return { output: [] };
      });
      return { output: [], abortedDuringChild: spec.signal.aborted === true };
    };
    const installed = installRuntime(ctx, { waitForUser: true });
    let result;
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: ASK } }), async () => {
      const spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs }));
      result = await runtime.run(spec);
      return { isError: false };
    });
    assert.equal(result.abortedDuringChild, true, 'only the same root token may pause this run');
    await installed.dispose();
  });

  it('pauses once when several observers see the same ask subcall', async () => {
    const runtime = budgetRuntime();
    runtime.seen = [];
    const a = createContext(runtime);
    const b = createContext(runtime);
    const agent = { id: 'shared-ask-agent' };
    const rootToken = Symbol('shared-ask-root');
    const timeoutMs = 60;
    const childMs = 140;
    runtime.run = async function (spec) {
      runtime.seen.push(spec);
      await spec.bindings[0].functions.ask_user_question({ questions: [] });
      const abortedDuringAsk = spec.signal.aborted === true;
      const resumed = await Promise.race([
        waitForAbort(spec.signal).then(() => 'abort'),
        delay(500).then(() => 'safety'),
      ]);
      return { output: [], abortedDuringAsk, resumed };
    };
    const aInstall = installRuntime(a.ctx, { waitForUser: true });
    const bInstall = installRuntime(b.ctx, { waitForUser: true });
    let result;
    await dispatchChain([a.state, b.state], rootExec(agent, { token: rootToken, arguments: { code: ASK } }), async () => {
      const spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs }));
      spec.bindings[0].functions.ask_user_question = async () => {
        await dispatchChain([a.state, b.state], {
          name: 'ask_user_question', token: Symbol('shared-child'), parent: { token: rootToken },
        }, async () => {
          await delay(childMs);
          return { output: [] };
        });
        return { answers: [] };
      };
      result = await runtime.run(spec);
      return { isError: false };
    });
    assert.equal(result.abortedDuringAsk, false, 'the ask subcall must be paused despite two observers');
    assert.equal(result.resumed, 'abort', 'the timer must resume after the shared ask subcall');
    await aInstall.dispose();
    await bInstall.dispose();
  });

  it('pauses the budget while a matching subcall waits for approval', async () => {
    const runtime = budgetRuntime();
    runtime.seen = [];
    const { ctx, state } = createContext(runtime);
    const agent = { id: 'approval-child-agent' };
    const rootToken = Symbol('approval-root');
    const timeoutMs = 60;
    const approvalMs = 160;
    runtime.run = async function (spec) {
      runtime.seen.push(spec);
      const approval = approvalObserver(state).handler;
      let outcome;
      await dispatch(state, {
        name: 'bash', token: Symbol('bash-child'), parent: { token: rootToken },
      }, async () => {
        outcome = await approval({ toolName: 'bash', callId: 'call-approval:ptc:1' }, async () => {
          await delay(approvalMs);
          return 'allowed-once';
        });
        return { output: [] };
      });
      const abortedDuringApproval = spec.signal.aborted === true;
      const resumed = await Promise.race([
        waitForAbort(spec.signal).then(() => 'abort'),
        delay(500).then(() => 'safety'),
      ]);
      return { output: [], outcome, abortedDuringApproval, resumed };
    };
    const installed = installRuntime(ctx, { waitForUser: true });
    let result;
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: ASK } }), async () => {
      const spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs }));
      result = await runtime.run(spec);
      return { isError: false };
    });
    assert.equal(result.outcome, 'allowed-once', 'the approval outcome passes through unchanged');
    assert.equal(result.abortedDuringApproval, false, 'an approval inside the subcall pauses the timer');
    assert.equal(result.resumed, 'abort', 'the timer resumes after the approval settles');
    await installed.dispose();
  });

  it('leaves approvals outside a matching subcall on the ordinary budget', async () => {
    const runScenario = async (label, rootToken, invokeApproval) => {
      const runtime = budgetRuntime();
      const { ctx, state } = createContext(runtime);
      const agent = { id: 'approval-outside-agent' };
      let approval;
      let outcome;
      runtime.run = async function (spec) {
        outcome = await invokeApproval(state, approval);
        return { output: [], aborted: spec.signal.aborted === true };
      };
      const installed = installRuntime(ctx, { waitForUser: true });
      approval = approvalObserver(state).handler;
      let result;
      await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: ASK } }), async () => {
        result = await runtime.run(runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs: 60 })));
        return { isError: false };
      });
      assert.equal(outcome, 'allowed-once', label + ': the decision still passes through');
      assert.equal(result.aborted, true, label + ': an unmatched approval must not pause the timer');
      await installed.dispose();
    };
    await runScenario('outside every subcall', Symbol('outside-root'), (state, approval) =>
      approval({}, async () => { await delay(150); return 'allowed-once'; }));
    await runScenario('inside a foreign parent token', Symbol('foreign-root-owner'), (state, approval) =>
      dispatch(state, {
        name: 'bash', token: Symbol('foreign-child'), parent: { token: Symbol('foreign-root') },
      }, async () => approval({}, async () => { await delay(150); return 'allowed-once'; })));
  });

  it('holds one pause while several approvals from the same subcall are pending', async () => {
    const runtime = budgetRuntime();
    const { ctx, state } = createContext(runtime);
    const agent = { id: 'approval-concurrent-agent' };
    const rootToken = Symbol('concurrent-approval-root');
    runtime.run = async function (spec) {
      let abortedAfterFast = true;
      let abortedAfterSlow = true;
      await dispatch(state, {
        name: 'bash', token: Symbol('concurrent-child'), parent: { token: rootToken },
      }, async () => {
        const slow = approval({}, async () => { await delay(150); return 'allowed-once'; });
        const fast = approval({}, async () => { await delay(40); return 'rejected'; });
        await fast;
        abortedAfterFast = spec.signal.aborted === true;
        await slow;
        abortedAfterSlow = spec.signal.aborted === true;
        return { output: [] };
      });
      const resumed = await Promise.race([
        waitForAbort(spec.signal).then(() => 'abort'),
        delay(500).then(() => 'safety'),
      ]);
      return { output: [], abortedAfterFast, abortedAfterSlow, resumed };
    };
    const installed = installRuntime(ctx, { waitForUser: true });
    const approval = approvalObserver(state).handler;
    let result;
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: ASK } }), async () => {
      result = await runtime.run(runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs: 60 })));
      return { isError: false };
    });
    assert.equal(result.abortedAfterFast, false, 'the timer stays paused while one approval remains');
    assert.equal(result.abortedAfterSlow, false, 'the last settlement resumes the timer, not the first');
    assert.equal(result.resumed, 'abort', 'the timer resumes after every approval settles');
    await installed.dispose();
  });

  it('watches approvals only while waitForUser supplies the pausable clock', async () => {
    const enabled = createContext(budgetRuntime());
    const enabledInstall = installRuntime(enabled.ctx, { waitForUser: true });
    const entry = approvalObserver(enabled.state);
    assert.deepEqual(entry.options, { prepend: true }, 'the watcher wraps the answerer chain');
    await enabledInstall.dispose();
    assert.equal(entry.active, false, 'unloading removes the approval watcher');

    const disabled = createContext(budgetRuntime());
    const disabledInstall = installRuntime(disabled.ctx, { waitForUser: false, recoverEnvironment: true });
    assert.equal(
      disabled.state.handlers.some(handler => handler.event === 'approval/request'),
      false,
      'without a pausable clock the plugin must not listen for approvals',
    );
    await disabledInstall.dispose();
  });

  it('delegates an unclaimed approval decision and its failure unchanged', async () => {
    const { ctx, state } = createContext(budgetRuntime());
    const installed = installRuntime(ctx, { waitForUser: true });
    const approval = approvalObserver(state).handler;
    assert.equal(await approval({}, async () => 'rejected'), 'rejected');
    assert.equal(await approval({}, () => 'cancelled'), 'cancelled');
    await assert.rejects(
      approval({}, async () => { throw new Error('answerer down'); }),
      /answerer down/,
    );
    assert.throws(
      () => approval({}, () => { throw new Error('sync answerer down'); }),
      /sync answerer down/,
    );
    await installed.dispose();
  });

  it('keeps ask programs native when waitForUser is false', async () => {
    const runtime = observedRuntime();
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: false, recoverEnvironment: true });
    const agent = { id: 'disabled-wait-agent' };
    const exec = rootExec(agent, { arguments: { code: ASK } });
    let spec;
    await dispatch(state, exec, async () => {
      spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs: 300 }));
      await runtime.run(spec);
      return { isError: false };
    });
    assert.equal(runtime.seen[0], spec);
    assert.equal(spec.timeoutMs, 300);
    await installed.dispose();
  });

  it('reuses one pausable runtime copy across a recovery retry', async () => {
    const runtime = budgetRuntime();
    runtime.retainsState = true;
    runtime.released = [];
    runtime.seen = [];
    let runs = 0;
    runtime.release = async owner => { runtime.released.push(owner); };
    runtime.run = async function (spec) {
      runs += 1;
      runtime.seen.push(spec);
      if (runs === 1) throw policyConflict();
      return { output: [] };
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true, recoverEnvironment: true });
    const agent = { id: 'recovery-wait-agent' };
    const exec = rootExec(agent, { arguments: { code: ASK } });
    let spec;
    await dispatch(state, exec, async () => {
      spec = runtime.resolve(hostRunCodeRequest(ASK, { owner: agent, timeoutMs: 300 }));
      assert.deepEqual(await runtime.run(spec), { output: [] });
      return { isError: false };
    });
    assert.equal(runs, 2);
    assert.equal(runtime.seen.length, 2);
    assert.equal(runtime.seen[0], runtime.seen[1], 'the retry reuses the same runtime copy and clock');
    assert.notEqual(runtime.seen[0], spec);
    assert.equal(runtime.seen[0].timeoutMs, null);
    assert.equal(spec.timeoutMs, 300);
    assert.deepEqual(runtime.released, [agent]);
    assert.equal(installed.takeRecovery(exec), true);
    await installed.dispose();
  });

  it('never recovers an omitted-owner run even with host binding markers', async () => {
    const runtime = budgetRuntime();
    runtime.retainsState = true;
    runtime.released = [];
    runtime.seen = [];
    let runs = 0;
    runtime.release = async owner => { runtime.released.push(owner); };
    runtime.run = async function (spec) {
      runs += 1;
      runtime.seen.push(spec);
      throw policyConflict();
    };
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: true, recoverEnvironment: true });
    const agent = { id: 'omitted-owner-recovery-agent' };
    const exec = rootExec(agent, { arguments: { code: ASK } });
    await assert.rejects(dispatch(state, exec, async () => {
      const spec = runtime.resolve(hostRunCodeRequest(ASK, { timeoutMs: 300 }));
      await runtime.run(spec);
      return { isError: false };
    }), /release the retained environment/);
    assert.equal(runs, 1);
    assert.deepEqual(runtime.released, []);
    assert.equal(runtime.seen[0].timeoutMs, null, 'the question wait still applies to the omitted-owner root');
    assert.equal(installed.takeRecovery(exec), false);
    await installed.dispose();
  });

  it('keeps concurrent wait and non-wait shared dispatches isolated', async () => {
    const runtime = observedRuntime();
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { waitForUser: true });
    const bInstall = installRuntime(b.ctx, { waitForUser: false, recoverEnvironment: true });
    const ownerA = { id: 'concurrent-wait' };
    const ownerB = { id: 'concurrent-native' };
    let releaseA;
    let releaseB;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    const gateB = new Promise(resolve => { releaseB = resolve; });
    let specA;
    let specB;
    const aDone = dispatch(a.state, rootExec(ownerA, { arguments: { code: ASK } }), async () => {
      specA = runtime.resolve(hostRunCodeRequest(ASK, { owner: ownerA, timeoutMs: 300 }));
      await gateA;
      await runtime.run(specA);
      return { isError: false };
    });
    const bDone = dispatch(b.state, rootExec(ownerB, { arguments: { code: ASK } }), async () => {
      specB = runtime.resolve(hostRunCodeRequest(ASK, { owner: ownerB, timeoutMs: 300 }));
      await gateB;
      await runtime.run(specB);
      return { isError: false };
    });
    releaseA();
    releaseB();
    await Promise.all([aDone, bDone]);
    assert.equal(runtime.seen.includes(specB), true, 'the non-wait dispatch keeps its own native spec');
    const waited = runtime.seen.filter(spec => spec.timeoutMs === null);
    assert.equal(waited.length, 1);
    assert.equal(waited[0].stateOwner, ownerA);
    assert.notEqual(waited[0], specA);
    assert.equal(specA.timeoutMs, 300);
    assert.equal(specB.timeoutMs, 300);
    await aInstall.dispose();
    await bInstall.dispose();
  });

  it('activates waitForUser when it joins a provider whose run wrapper already exists', async () => {
    const runtime = observedRuntime();
    const a = createContext(runtime);
    const b = createContext(runtime);
    const aInstall = installRuntime(a.ctx, { recoverEnvironment: true });
    const bInstall = installRuntime(b.ctx, { waitForUser: true });
    const ownerA = { id: 'late-recover-owner' };
    const ownerB = { id: 'late-wait-owner' };
    let specA;
    let specB;
    await dispatch(a.state, rootExec(ownerA, { arguments: { code: ASK } }), async () => {
      specA = runtime.resolve(hostRunCodeRequest(ASK, { owner: ownerA, timeoutMs: 300 }));
      await runtime.run(specA);
      return { isError: false };
    });
    await dispatch(b.state, rootExec(ownerB, { arguments: { code: ASK } }), async () => {
      specB = runtime.resolve(hostRunCodeRequest(ASK, { owner: ownerB, timeoutMs: 300 }));
      await runtime.run(specB);
      return { isError: false };
    });
    assert.equal(runtime.seen[0], specA, 'the recover-only dispatch keeps its own native spec');
    assert.notEqual(runtime.seen[1], specB, 'the later waitForUser participant activates the existing wrapper');
    assert.equal(runtime.seen[1].timeoutMs, null);
    assert.equal(specA.timeoutMs, 300);
    assert.equal(specB.timeoutMs, 300);
    await aInstall.dispose();
    await bInstall.dispose();
  });
});

describe('waitForUser wait_agent integration', () => {
  const WAIT_PROGRAM = 'inspect(await tools.wait_agent({ timeout_ms: 60000 }))';

  function waitAgentDefinition(results, waitMs) {
    const calls = [];
    const definition = {
      name: 'wait_agent',
      async execute(args, exec) {
        calls.push({ args, exec });
        await delay(waitMs);
        return results[Math.min(calls.length - 1, results.length - 1)];
      },
    };
    return { definition, calls };
  }

  it('re-enters wait_agent and pauses its run budget while a subagent is live', async () => {
    const runtime = budgetRuntime();
    const { ctx, state } = createContext(runtime);
    const agent = { id: 'wait-root' };
    const rootToken = Symbol('wait-root');
    state.subagents = { capacityOf: () => ({ running: 1, limit: 16 }), rootOf: caller => caller };
    const { definition, calls } = waitAgentDefinition([
      { timedOut: true }, { timedOut: true }, { timedOut: false },
    ], 70);
    const originalExecute = definition.execute;
    let spec;
    let waitResult;
    let abortedDuringWait;
    let resumed;
    runtime.run = async function (resolved) {
      spec = resolved;
      const child = {
        name: 'wait_agent', token: Symbol('wait-child'), parent: { token: rootToken },
        agent, definition,
      };
      waitResult = await dispatch(state, child, () => definition.execute({ timeout_ms: 60000 }, child));
      abortedDuringWait = resolved.signal.aborted === true;
      resumed = await Promise.race([
        waitForAbort(resolved.signal).then(() => true),
        delay(500).then(() => false),
      ]);
      return { output: [] };
    };
    const installed = installRuntime(ctx, { waitForUser: true });
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: WAIT_PROGRAM } }), async () => {
      await runtime.run(runtime.resolve(hostRunCodeRequest(WAIT_PROGRAM, { owner: agent, timeoutMs: 80 })));
      return { isError: false };
    });
    assert.deepEqual(waitResult, { timedOut: false });
    assert.equal(calls.length, 3, 'the official wait is re-entered until new input arrives');
    assert.equal(spec.timeoutMs, null, 'the waitForUser copy owns a pausable clock');
    assert.equal(abortedDuringWait, false, 'the budget must stay paused across all timed-out attempts');
    assert.notEqual(definition.execute, originalExecute, 'the definition is wrapped while the plugin is active');
    assert.equal(resumed, true, 'the budget resumes after the wait settles');
    await installed.dispose();
    assert.equal(definition.execute, originalExecute, 'disposing restores the wrapped definition');
  });

  it('leaves wait_agent on its official timeout when waitForUser is false', async () => {
    const runtime = observedRuntime();
    const { ctx, state } = createContext(runtime);
    const installed = installRuntime(ctx, { waitForUser: false, recoverEnvironment: true });
    const agent = { id: 'official-wait-agent' };
    const rootToken = Symbol('official-wait-root');
    state.subagents = { capacityOf: () => ({ running: 1, limit: 16 }), rootOf: caller => caller };
    const { definition, calls } = waitAgentDefinition([{ timedOut: true }, { timedOut: false }], 0);
    const originalExecute = definition.execute;
    let spec;
    let waitResult;
    runtime.run = async function (resolved) {
      spec = resolved;
      const child = {
        name: 'wait_agent', token: Symbol('official-child'), parent: { token: rootToken },
        agent, definition,
      };
      waitResult = await dispatch(state, child, () => definition.execute({ timeout_ms: 60000 }, child));
      return { output: [] };
    };
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: WAIT_PROGRAM } }), async () => {
      await runtime.run(runtime.resolve(hostRunCodeRequest(WAIT_PROGRAM, { owner: agent, timeoutMs: 300 })));
      return { isError: false };
    });
    assert.deepEqual(waitResult, { timedOut: true });
    assert.equal(calls.length, 1);
    assert.equal(definition.execute, originalExecute);
    assert.equal(spec.timeoutMs, 300);
    await installed.dispose();
  });

  it('qualifies a pausable clock from a wait_agent binding without ask_user_question', async () => {
    const runtime = budgetRuntime();
    const { ctx, state } = createContext(runtime);
    const agent = { id: 'wait-only-agent' };
    const rootToken = Symbol('wait-only-root');
    state.subagents = { capacityOf: () => ({ running: 1, limit: 16 }), rootOf: caller => caller };
    const { definition, calls } = waitAgentDefinition([{ timedOut: true }, { timedOut: false }], 70);
    let spec;
    let resolvedSpec;
    let waitResult;
    runtime.run = async function (resolved) {
      resolvedSpec = resolved;
      const child = {
        name: 'wait_agent', token: Symbol('wait-only-child'), parent: { token: rootToken },
        agent, definition,
      };
      waitResult = await dispatch(state, child, () => definition.execute({ timeout_ms: 60000 }, child));
      return { output: [] };
    };
    const request = {
      program: WAIT_PROGRAM,
      bindings: [{
        global: 'tools',
        functions: { wait_agent: async () => ({ timedOut: true }) },
        errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
      }],
      timeoutMs: 80,
      stateOwner: agent,
      discardCompletion: true,
    };
    const installed = installRuntime(ctx, { waitForUser: true });
    await dispatch(state, rootExec(agent, { token: rootToken, arguments: { code: WAIT_PROGRAM } }), async () => {
      spec = runtime.resolve(request);
      await runtime.run(spec);
      return { isError: false };
    });
    assert.deepEqual(waitResult, { timedOut: false });
    assert.equal(calls.length, 2);
    assert.equal(spec.timeoutMs, 80);
    assert.equal(resolvedSpec.timeoutMs, null);
    assert.equal(resolvedSpec.signal.aborted, false, 'the wait_agent-only run keeps its budget paused during the wait');
    await installed.dispose();
  });
});
