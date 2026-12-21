import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_INTERACTIVE_TOOLS } from '../lib/deadline.js';
import { ENVIRONMENT_INITIALIZER } from '../lib/ptc-noargs.js';
import { installRuntime } from '../lib/runtime.js';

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
      return name === 'ptcRuntime' ? state.runtime : undefined;
    },
    on(event, handler) {
      const entry = { event, handler, active: true };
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

  it('lets a surviving shared instance resume its policy after the other unloads', async () => {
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
    assert.notEqual(runtime.resolve, original);
    assert.notEqual(runtime.run, originalRun);
    await secondInstall.dispose();
    assert.equal(runtime.resolve, original, 'the unloading owner restores the original method');
    assert.equal(runtime.run, originalRun);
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
    assert.notEqual(runtime.resolve, original, 'the surviving instance re-installs its policy');
    assert.notEqual(runtime.run, originalRun);
    await firstInstall.dispose();
    assert.equal(runtime.resolve, original);
    assert.equal(runtime.run, originalRun);
    assert.equal(first.state.handlers[0].active, false);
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
