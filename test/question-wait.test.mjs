import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { runWithQuestionWait } from '../lib/question-wait.js';

const ASK_PROGRAM = 'const answer = await tools.ask_user_question({ questions: [] });';

function namespaceWith(ask = async () => ({ answers: [] }), extra = {}) {
  return {
    global: 'tools',
    functions: {
      ask_user_question: ask,
      bash: async () => ({ output: 'bash' }),
      ...extra,
    },
  };
}

function questionSpec(program = ASK_PROGRAM, overrides = {}) {
  return {
    program,
    cwd: '/workspace',
    bindings: [namespaceWith()],
    timeoutMs: 1000,
    ...overrides,
  };
}

function assertPassThrough(label, spec) {
  const sentinel = { output: [], marker: label };
  let seen;
  let calls = 0;
  const returned = runWithQuestionWait(spec, passed => {
    calls += 1;
    seen = passed;
    return sentinel;
  });
  assert.equal(returned, sentinel, label + ': invoke result must pass through as is');
  assert.equal(seen, spec, label + ': invoke must receive the original spec');
  assert.equal(calls, 1, label + ': invoke must be called exactly once');
}

function signalDouble() {
  const listeners = new Set();
  let adds = 0;
  let removes = 0;
  const signal = {
    aborted: false,
    reason: undefined,
    addEventListener(type, listener) {
      if (type !== 'abort') return;
      adds += 1;
      listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type !== 'abort') return;
      removes += 1;
      listeners.delete(listener);
    },
  };
  return {
    signal,
    get listenerCount() { return listeners.size; },
    get adds() { return adds; },
    get removes() { return removes; },
    abort(reason) {
      if (signal.aborted) return;
      signal.aborted = true;
      signal.reason = reason;
      for (const listener of [...listeners]) listener();
    },
  };
}

async function withVirtualClock(run) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  // The runtime reads performance.now(); drive that monotonic source with the
  // controlled wall clock so tests can advance both setTimeout and elapsed time.
  const perfNow = mock.method(globalThis.performance, 'now', () => Date.now());
  try {
    return await run();
  } finally {
    perfNow.mock.restore();
    mock.timers.reset();
  }
}

function beginControlledRun({
  timeoutMs = 1000,
  program = ASK_PROGRAM,
  ask,
  signal,
  abortMessage,
  abortOutput = [{ type: 'text', text: 'partial output' }],
} = {}) {
  const calls = [];
  const abortReasons = [];
  let copy;
  let invocations = 0;
  let abortResult;
  const originalAsk = ask ?? ((args) => new Promise((resolve, reject) => {
    calls.push({ args, resolve, reject });
  }));
  const namespace = {
    global: 'tools',
    functions: { ask_user_question: originalAsk, bash: async () => ({}) },
  };
  const spec = { program, cwd: '/workspace', bindings: [namespace], timeoutMs };
  if (signal !== undefined) spec.signal = signal;
  const runPromise = runWithQuestionWait(spec, (next) => {
    invocations += 1;
    copy = next;
    return new Promise((resolve) => {
      next.signal.addEventListener('abort', () => {
        const reason = next.signal.reason;
        abortReasons.push(reason);
        const message = abortMessage === undefined
          ? (reason instanceof Error ? reason.message : String(reason))
          : (typeof abortMessage === 'function' ? abortMessage(reason) : abortMessage);
        abortResult = {
          output: abortOutput,
          sandbox: { mode: 'read-only', denied: false, enforcement: 'test' },
          outputTruncated: true,
          error: { kind: 'abort', message },
        };
        resolve(abortResult);
      });
    });
  });
  return {
    spec,
    runPromise,
    namespace,
    originalAsk,
    calls,
    abortReasons,
    get copy() { return copy; },
    get wrappedAsk() { return copy === undefined ? undefined : copy.bindings[0].functions.ask_user_question; },
    get invocations() { return invocations; },
    get abortResult() { return abortResult; },
  };
}

async function expectPausedBudget(program) {
  await withVirtualClock(async () => {
    const h = beginControlledRun({ program, timeoutMs: 1000 });
    mock.timers.tick(500);
    const wait = h.wrappedAsk({ questions: [] });
    assert.equal(h.calls.length, 1, program);
    mock.timers.tick(5000);
    assert.equal(h.copy.signal.aborted, false, program + ': a real binding wait must pause the budget');
    const answer = { answers: [{ id: 'q1', selected: ['Continue'] }] };
    h.calls[0].resolve(answer);
    assert.deepEqual(await wait, answer, program);
    mock.timers.tick(499);
    assert.equal(h.copy.signal.aborted, false, program + ': the remaining budget must resume');
    mock.timers.tick(1);
    assert.equal(h.copy.signal.aborted, true, program + ': the remaining budget must expire');
    const result = await h.runPromise;
    assert.equal(result.error.kind, 'timeout', program);
    assert.equal(result.error.message, 'execution timed out during execution (1000ms)', program);
    assert.equal(h.invocations, 1, program);
  });
}

describe('qualification and untouched specs', () => {
  it('passes through specs without a finite positive budget or bindings array', () => {
    const base = questionSpec();
    assertPassThrough('zero budget', { ...base, timeoutMs: 0 });
    assertPassThrough('negative budget', { ...base, timeoutMs: -5 });
    assertPassThrough('null budget', { ...base, timeoutMs: null });
    assertPassThrough('string budget', { ...base, timeoutMs: '1000' });
    assertPassThrough('NaN budget', { ...base, timeoutMs: Number.NaN });
    assertPassThrough('infinite budget', { ...base, timeoutMs: Number.POSITIVE_INFINITY });
    const missingBudget = questionSpec();
    delete missingBudget.timeoutMs;
    assertPassThrough('missing budget', missingBudget);
    assertPassThrough('non-array bindings', { ...base, bindings: { 0: base.bindings[0] } });
  });

  it('qualifies from structural fields without reading the program type', async () => {
    await withVirtualClock(async () => {
      const h = beginControlledRun({ program: 42, timeoutMs: 1000 });
      assert.notEqual(h.copy, h.spec);
      assert.equal(h.copy.program, 42);
      assert.equal(h.copy.timeoutMs, null);
      mock.timers.tick(1000);
      assert.equal(h.copy.signal.aborted, true);
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'timeout');
    });
  });

  it('passes through specs without one reliable ask_user_question or wait_agent binding', () => {
    const base = { program: ASK_PROGRAM, cwd: '/workspace', timeoutMs: 1000 };
    assertPassThrough('no bindings property', { ...base });
    assertPassThrough('empty bindings', { ...base, bindings: [] });
    assertPassThrough('namespace without functions', {
      ...base, bindings: [{ global: 'tools' }],
    });
    assertPassThrough('other function only', {
      ...base, bindings: [{ global: 'tools', functions: { bash: async () => ({}) } }],
    });
    assertPassThrough('non-function target', {
      ...base, bindings: [{ global: 'tools', functions: { ask_user_question: 'not a function' } }],
    });
    assertPassThrough('invalid global identifier', {
      ...base,
      bindings: [{ global: 'not-valid', functions: { ask_user_question: async () => ({}) } }],
    });

    const nonEnumerableFunctions = { bash: async () => ({}) };
    Object.defineProperty(nonEnumerableFunctions, 'ask_user_question', {
      value: async () => ({}), enumerable: false, writable: true, configurable: true,
    });
    assertPassThrough('non-enumerable target', {
      ...base, bindings: [{ global: 'tools', functions: nonEnumerableFunctions }],
    });

    const inheritedFunctions = Object.create({ ask_user_question: async () => ({}) });
    assertPassThrough('inherited target', {
      ...base, bindings: [{ global: 'tools', functions: inheritedFunctions }],
    });

    let getterCalls = 0;
    const getterFunctions = {};
    Object.defineProperty(getterFunctions, 'ask_user_question', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return async () => ({});
      },
    });
    assertPassThrough('accessor target', {
      ...base, bindings: [{ global: 'tools', functions: getterFunctions }],
    });
    assert.equal(getterCalls, 0, 'descriptor inspection must not invoke the accessor');

    assertPassThrough('ambiguous target bindings', {
      ...base,
      bindings: [
        { global: 'tools', functions: { ask_user_question: async () => ({}) } },
        { global: 'other', functions: { ask_user_question: async () => ({}) } },
      ],
    });
  });

  it('passes through invalid or already-aborted external signals', () => {
    const base = questionSpec();
    assertPassThrough('invalid signal shape', { ...base, signal: { aborted: false } });
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    assertPassThrough('already-aborted signal', { ...base, signal: controller.signal });
  });

  it('keeps the original deadline when the current binding is not invoked', async () => {
    const programs = [
      'await tools.bash({ command: "ls" });',
      '// await tools.ask_user_question({ questions: [] });\nawait tools.bash({ command: "ls" });',
      '/* await tools.ask_user_question({ questions: [] }); */\nawait tools.bash({ command: "ls" });',
      'const label = "await tools.ask_user_question({ questions: [] });";\nawait tools.bash({ command: label });',
      'const label = \'tools.ask_user_question\';\nawait tools.bash({ command: label });',
      'const label = `tools.ask_user_question`;\nawait tools.bash({ command: label });',
      'const re = /tools[.]ask_user_question[(]/;\nawait tools.bash({ command: re.source });',
      'const ask_user_question = async () => ({ answers: [] });\nawait ask_user_question();',
      'const other = { ask_user_question: async () => ({}) };\nawait other.ask_user_question();\nawait tools.bash({});',
      'const obj = { tools: { ask_user_question: async () => ({}) } };\nawait obj.tools.ask_user_question({ questions: [] });',
      'const tools = { ask_user_question: async () => ({}) };\nawait tools.ask_user_question({ questions: [] });',
      'const source = { tools: { ask_user_question: async () => ({}) } };\nconst { tools } = source;\nawait tools.ask_user_question({ questions: [] });',
      'function run(tools) { return tools.ask_user_question({ questions: [] }); }\nawait tools.bash({});',
      'const run = (tools) => tools.ask_user_question({ questions: [] });\nawait run({ ask_user_question: async () => ({}) });',
      'import tools from "some-module";\nawait tools.ask_user_question({ questions: [] });',
      'async function helper() { const tools = { ask_user_question: async () => ({}) }; return tools.ask_user_question(); }\nawait helper();',
      'const t = tools;\nawait t.bash({ command: "ls" });',
      'const ask = tools.bash;\nawait ask({ command: "ls" });',
      'const result = make(tools).ask_user_question({ questions: [] });',
      'const result = source.await(tools).ask_user_question({ questions: [] });',
      'const savedAsk = tools.ask_user_question;',
    ];
    for (const program of programs) {
      await withVirtualClock(async () => {
        const h = beginControlledRun({ program, timeoutMs: 1000 });
        assert.notEqual(h.copy, h.spec, program);
        assert.equal(h.copy.timeoutMs, null, program);
        assert.notEqual(h.copy.bindings[0], h.namespace, program);
        assert.notEqual(h.copy.bindings[0].functions, h.namespace.functions, program);
        assert.notEqual(
          h.copy.bindings[0].functions.ask_user_question,
          h.namespace.functions.ask_user_question,
          program,
        );
        assert.equal(h.spec.timeoutMs, 1000, program);
        assert.equal(h.spec.bindings[0].functions.ask_user_question, h.originalAsk, program);
        mock.timers.tick(999);
        assert.equal(h.copy.signal.aborted, false, program + ': budget must not be relaxed');
        mock.timers.tick(1);
        assert.equal(h.copy.signal.aborted, true, program + ': original deadline must expire');
        const result = await h.runPromise;
        assert.equal(result.error.kind, 'timeout', program);
        assert.equal(result.error.message, 'execution timed out during execution (1000ms)', program);
        assert.equal(h.invocations, 1, program);
      });
    }
  });

  it('installs the targeted wrapper for every eligible program regardless of access shape', async () => {
    const programs = [
      ASK_PROGRAM,
      'const ask = tools.ask_user_question;\nawait ask({ questions: [] });',
      'const before = 1;\nconst answer = await tools.ask_user_question({ questions: [] });\ninspect(answer);',
      'const answer = await tools\n  .ask_user_question({\n    questions: []\n  });',
      'const answer = await tools["ask_user_question"]({ questions: [] });',
      'const answer = await tools[`ask_user_question`]({ questions: [] });',
      'const answer = await tools?.ask_user_question?.({ questions: [] });',
      'const answer = await tools?.["ask_user_question"]({ questions: [] });',
      'const answer = await tools!.ask_user_question({ questions: [] });',
      'const answer = await tools.ask_user_question<{ value: string }>({ questions: [] });',
      'const ask: typeof tools.ask_user_question = tools.ask_user_question;\nawait ask({ questions: [] });',
      'const t = tools;\nawait t.ask_user_question({ questions: [] });',
      'const t = tools as typeof tools;\nawait t.ask_user_question({ questions: [] });',
      'const t: typeof tools = tools;\nawait t.ask_user_question({ questions: [] });',
      'const answer = await (tools).ask_user_question({ questions: [] });',
      'const answer = await (tools as typeof tools).ask_user_question({ questions: [] });',
      'const answer = await (tools as any)["ask_user_question"]({ questions: [] });',
      'const { ask_user_question } = tools;\nawait ask_user_question({ questions: [] });',
      'const { ask_user_question: ask } = tools;\nawait ask({ questions: [] });',
      'const { "ask_user_question": ask } = tools;\nawait ask({ questions: [] });',
      'const s = `value: ${await tools.ask_user_question({ questions: [] })}`;',
      'const ask = tools.ask_user_question.bind(tools);\nawait ask({ questions: [] });',
      'const t = tools\nawait t.ask_user_question({ questions: [] });',
      'await tools.ask_user_question?.({ questions: [] });',
      'const ask = tools["ask_user_question"];\nawait ask({ questions: [] });',
    ];
    for (const program of programs) {
      const namespace = namespaceWith();
      const originalAsk = namespace.functions.ask_user_question;
      const bindings = [namespace];
      const spec = { program, cwd: '/workspace', bindings, timeoutMs: 1000 };
      let received;
      let calls = 0;
      const returned = runWithQuestionWait(spec, (next) => {
        calls += 1;
        received = next;
        return { output: [] };
      });
      assert.equal(returned instanceof Promise, true, program + ': eligible run returns its invoke result as a promise');
      await returned;
      assert.equal(calls, 1, program);
      assert.notEqual(received, spec, program);
      assert.equal(received.timeoutMs, null, program);
      assert.equal(received.program, program, program);
      assert.equal(received.cwd, spec.cwd, program);
      assert.notEqual(received.bindings, bindings, program);
      assert.notEqual(received.bindings[0], namespace, program);
      assert.notEqual(received.bindings[0].functions, namespace.functions, program);
      assert.notEqual(received.bindings[0].functions.ask_user_question, originalAsk, program);
      assert.equal(received.bindings[0].functions.bash, namespace.functions.bash, program);
      assert.equal(namespace.functions.ask_user_question, originalAsk, program);
      assert.equal(spec.timeoutMs, 1000, program);
      assert.equal(spec.bindings, bindings, program);
      assert.equal(spec.bindings[0], namespace, program);
    }
  });

  it('does not replace global timer or controller APIs', async () => {
    const before = {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      dateNow: Date.now,
      performanceNow: performance.now,
      abortController: globalThis.AbortController,
    };
    await runWithQuestionWait(questionSpec(), () => ({ output: [] }));
    assert.equal(globalThis.setTimeout, before.setTimeout);
    assert.equal(globalThis.clearTimeout, before.clearTimeout);
    assert.equal(Date.now, before.dateNow);
    assert.equal(performance.now, before.performanceNow);
    assert.equal(globalThis.AbortController, before.abortController);
  });

  it('copies only the target namespace and binding, preserving descriptors and prototypes', async () => {
    const symbolKey = Symbol('metadata');
    const originalAsk = async () => ({ answers: [] });
    const bash = async () => ({ ok: true });
    const functions = {};
    Object.defineProperty(functions, 'ask_user_question', {
      value: originalAsk, enumerable: true, writable: true, configurable: true,
    });
    functions.bash = bash;
    functions[symbolKey] = 'function-symbol';
    Object.defineProperty(functions, 'hidden', {
      value: 'hidden-value', enumerable: false, writable: true, configurable: true,
    });
    const getter = () => 'computed-value';
    Object.defineProperty(functions, 'computed', {
      get: getter, enumerable: true, configurable: true,
    });
    const namespace = Object.create({ prototypeMarker: true });
    namespace.global = 'tools';
    namespace.functions = functions;
    namespace[symbolKey] = 'namespace-symbol';
    namespace.errorClass = { name: 'ToolCallError', memberNameProperty: 'toolName' };
    const otherFunctions = { inspect: async () => ({}) };
    const otherNamespace = { global: 'other', functions: otherFunctions };
    const bindings = [namespace, otherNamespace];
    const external = new AbortController();
    const spec = {
      program: ASK_PROGRAM,
      cwd: '/workspace',
      bindings,
      timeoutMs: 4321,
      signal: external.signal,
      discardCompletion: true,
      sandboxPolicy: { mode: 'read-only' },
      stateOwner: { owner: true },
    };
    let copy;
    let calls = 0;
    const result = await runWithQuestionWait(spec, (next) => {
      calls += 1;
      copy = next;
      return { output: [], value: 7 };
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, { output: [], value: 7 });
    assert.notEqual(copy, spec);
    assert.equal(copy.program, ASK_PROGRAM);
    assert.equal(copy.cwd, '/workspace');
    assert.equal(copy.timeoutMs, null);
    assert.equal(copy.discardCompletion, true);
    assert.equal(copy.sandboxPolicy, spec.sandboxPolicy);
    assert.equal(copy.stateOwner, spec.stateOwner);
    assert.notEqual(copy.signal, external.signal);
    assert.equal(copy.signal.aborted, false);
    assert.notEqual(copy.bindings, bindings);
    assert.equal(copy.bindings.length, 2);
    assert.equal(copy.bindings[1], otherNamespace);
    const copiedNamespace = copy.bindings[0];
    assert.notEqual(copiedNamespace, namespace);
    assert.equal(Object.getPrototypeOf(copiedNamespace), Object.getPrototypeOf(namespace));
    assert.equal(copiedNamespace.prototypeMarker, true);
    assert.equal(copiedNamespace.global, 'tools');
    assert.equal(copiedNamespace[symbolKey], 'namespace-symbol');
    assert.equal(copiedNamespace.errorClass, namespace.errorClass);
    assert.deepEqual(Reflect.ownKeys(copiedNamespace), Reflect.ownKeys(namespace));
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(copiedNamespace, 'global'),
      Object.getOwnPropertyDescriptor(namespace, 'global'),
    );
    const copiedFunctions = copiedNamespace.functions;
    assert.notEqual(copiedFunctions, functions);
    assert.deepEqual(Reflect.ownKeys(copiedFunctions), Reflect.ownKeys(functions));
    assert.equal(copiedFunctions.bash, bash);
    assert.equal(copiedFunctions[symbolKey], 'function-symbol');
    assert.notEqual(copiedFunctions.ask_user_question, originalAsk);
    assert.equal(copiedFunctions.ask_user_question.constructor.name, 'AsyncFunction');
    assert.equal(Object.getOwnPropertyDescriptor(copiedFunctions, 'ask_user_question').enumerable, true);
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(copiedFunctions, 'hidden'),
      Object.getOwnPropertyDescriptor(functions, 'hidden'),
    );
    assert.equal(Object.getOwnPropertyDescriptor(copiedFunctions, 'computed').get, getter);
    assert.equal(namespace.functions, functions);
    assert.equal(functions.ask_user_question, originalAsk);
    assert.equal(spec.timeoutMs, 4321);
    assert.equal(spec.bindings, bindings);
    assert.equal(spec.bindings[0], namespace);
    assert.equal(spec.signal, external.signal);
    assert.equal(external.signal.aborted, false);
    external.abort(new Error('late after completion'));
    assert.equal(copy.signal.aborted, false);
  });

  it('handles frozen original specs and bindings without mutating them', async () => {
    const originalAsk = async () => ({ answers: [] });
    const bash = async () => ({});
    const functions = Object.freeze({ ask_user_question: originalAsk, bash });
    const namespace = Object.freeze({ global: 'tools', functions });
    const bindings = Object.freeze([namespace]);
    const spec = Object.freeze({
      program: ASK_PROGRAM, cwd: '/workspace', bindings, timeoutMs: 1000,
    });
    let copy;
    const result = await runWithQuestionWait(spec, (next) => {
      copy = next;
      return { output: [] };
    });
    assert.deepEqual(result, { output: [] });
    assert.equal(spec.timeoutMs, 1000);
    assert.equal(namespace.functions, functions);
    assert.equal(functions.ask_user_question, originalAsk);
    assert.equal(bindings[0], namespace);
    assert.equal(copy.timeoutMs, null);
    assert.notEqual(copy.bindings, bindings);
    assert.notEqual(copy.bindings[0], namespace);
    assert.notEqual(copy.bindings[0].functions, functions);
    assert.notEqual(copy.bindings[0].functions.ask_user_question, originalAsk);
    assert.equal(copy.bindings[0].functions.bash, bash);
  });

  it('qualifies a wait_agent binding when ask_user_question is absent and pauses on its call', async () => {
    await withVirtualClock(async () => {
      let settle;
      let copy;
      let invocations = 0;
      const spec = {
        program: 'await tools.wait_agent({ timeout_ms: 1000 })',
        cwd: '/workspace',
        bindings: [{ global: 'tools', functions: { wait_agent: () => new Promise(resolve => { settle = resolve; }) } }],
        timeoutMs: 1000,
      };
      const runPromise = runWithQuestionWait(spec, (next) => {
        invocations += 1;
        copy = next;
        return new Promise((resolve) => {
          next.signal.addEventListener('abort', () => resolve({ error: { kind: 'abort', message: 'stopped' } }));
        });
      });
      mock.timers.tick(500);
      const pending = copy.bindings[0].functions.wait_agent({ timeout_ms: 1000 });
      mock.timers.tick(5000);
      assert.equal(copy.signal.aborted, false, 'a wait_agent binding call must pause the budget');
      settle({ timedOut: false });
      assert.deepEqual(await pending, { timedOut: false });
      mock.timers.tick(499);
      assert.equal(copy.signal.aborted, false, 'the remaining budget resumes after the wait');
      mock.timers.tick(1);
      assert.equal(copy.signal.aborted, true);
      assert.deepEqual(await runPromise, {
        error: { kind: 'timeout', message: 'execution timed out during execution (1000ms)' },
      });
      assert.equal(invocations, 1);
      assert.equal(spec.timeoutMs, 1000);
    });
  });
});

describe('pausable execution budget', () => {
  it('pauses only while the actual binding promise is pending and resumes without resetting', async () => {
    await withVirtualClock(async () => {
      const h = beginControlledRun({ timeoutMs: 1000 });
      mock.timers.tick(400);
      let reads = 0;
      const args = { get questions() { reads += 1; throw new Error('the wrapper must not read questions'); } };
      const wait = h.wrappedAsk(args);
      assert.equal(reads, 0);
      assert.equal(h.calls.length, 1);
      assert.equal(h.calls[0].args, args);
      mock.timers.tick(100000);
      assert.equal(reads, 0);
      assert.equal(h.copy.signal.aborted, false);
      assert.equal(h.abortReasons.length, 0);
      const answer = { answers: [{ id: 'q1', selected: ['Continue'], custom: 'after deadline' }] };
      h.calls[0].resolve(answer);
      assert.equal(await wait, answer);
      assert.equal(reads, 0);
      mock.timers.tick(599);
      assert.equal(h.copy.signal.aborted, false);
      mock.timers.tick(1);
      assert.equal(h.copy.signal.aborted, true);
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'timeout');
      assert.equal(result.error.message, 'execution timed out during execution (1000ms)');
      assert.deepEqual(result.output, [{ type: 'text', text: 'partial output' }]);
      assert.deepEqual(result.sandbox, { mode: 'read-only', denied: false, enforcement: 'test' });
      assert.equal(result.outputTruncated, true);
      assert.equal(h.abortResult.error.kind, 'abort');
      assert.equal(h.abortResult.error.message, 'execution timed out (1000ms)');
      assert.equal(h.abortReasons.length, 1);
      assert.equal(h.invocations, 1);
      assert.equal(h.spec.timeoutMs, 1000);
      assert.equal(h.spec.bindings[0].functions.ask_user_question, h.originalAsk);
      assert.equal(h.namespace.functions.ask_user_question, h.originalAsk);
      assert.equal(h.copy.signal.reason.message, 'execution timed out (1000ms)');
    });
  });

  it('reference-counts overlapping binding waits so the clock resumes only once', async () => {
    await withVirtualClock(async () => {
      const h = beginControlledRun({ timeoutMs: 1000 });
      mock.timers.tick(100);
      const first = h.wrappedAsk({ questions: [] });
      const second = h.wrappedAsk({ questions: [] });
      assert.equal(h.calls.length, 2);
      mock.timers.tick(5000);
      assert.equal(h.copy.signal.aborted, false);
      h.calls[0].resolve({ answers: ['first'] });
      assert.deepEqual(await first, { answers: ['first'] });
      mock.timers.tick(2000);
      assert.equal(h.copy.signal.aborted, false);
      h.calls[1].resolve({ answers: ['second'] });
      assert.deepEqual(await second, { answers: ['second'] });
      mock.timers.tick(899);
      assert.equal(h.copy.signal.aborted, false);
      mock.timers.tick(1);
      assert.equal(h.copy.signal.aborted, true);
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'timeout');
      assert.equal(h.invocations, 1);
    });
  });

  it('resumes the remaining budget after a binding rejects', async () => {
    await withVirtualClock(async () => {
      const failure = new Error('binding rejected');
      const h = beginControlledRun({ timeoutMs: 1000, ask: () => Promise.reject(failure) });
      mock.timers.tick(200);
      await assert.rejects(h.wrappedAsk({ questions: [] }), error => error === failure);
      mock.timers.tick(799);
      assert.equal(h.copy.signal.aborted, false);
      mock.timers.tick(1);
      assert.equal(h.copy.signal.aborted, true);
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'timeout');
      assert.equal(h.invocations, 1);
    });
  });

  it('forwards external cancellation immediately during a paused wait without converting it', async () => {
    await withVirtualClock(async () => {
      const external = new AbortController();
      const h = beginControlledRun({ timeoutMs: 1000, signal: external.signal });
      const wait = h.wrappedAsk({ questions: [] });
      mock.timers.tick(5000);
      assert.equal(h.copy.signal.aborted, false);
      const reason = new Error('cancelled by host');
      external.abort(reason);
      assert.equal(h.copy.signal.aborted, true);
      assert.equal(h.copy.signal.reason, reason);
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'abort');
      assert.equal(result.error.message, 'cancelled by host');
      assert.equal(h.abortReasons[0], reason);
      h.calls[0].resolve({ answers: [] });
      assert.deepEqual(await wait, { answers: [] });
      mock.timers.tick(10000);
      assert.equal(h.abortReasons.length, 1);
      assert.equal(h.invocations, 1);
      assert.equal(h.spec.timeoutMs, 1000);
      assert.equal(h.spec.signal, external.signal);
      assert.equal(external.signal.aborted, true);
    });
  });

  it('forwards external cancellation while the timer is running and keeps its abort kind', async () => {
    await withVirtualClock(async () => {
      const external = new AbortController();
      const h = beginControlledRun({ timeoutMs: 1000, signal: external.signal });
      mock.timers.tick(500);
      const reason = 'host-cancel';
      external.abort(reason);
      assert.equal(h.copy.signal.aborted, true);
      assert.equal(h.copy.signal.reason, reason);
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'abort');
      assert.equal(result.error.message, 'host-cancel');
      mock.timers.tick(10000);
      assert.equal(h.abortReasons.length, 1);
      assert.equal(h.copy.signal.reason, reason);
      assert.equal(h.invocations, 1);
    });
  });

  it('converts only its own abort to timeout and preserves retained state wording', async () => {
    await withVirtualClock(async () => {
      const variants = [
        { label: 'non-retained', abortMessage: undefined, expected: 'execution timed out during execution (1000ms)' },
        {
          label: 'retained preserved',
          abortMessage: 'execution canceled; retained variables were preserved',
          expected: 'execution timed out during execution (1000ms); retained variables were preserved',
        },
        {
          label: 'retained cleared',
          abortMessage: 'execution canceled; retained variables were cleared',
          expected: 'execution timed out during execution (1000ms); retained variables were cleared',
        },
        {
          label: 'retained cleared with period',
          abortMessage: 'execution canceled; retained variables were cleared.',
          expected: 'execution timed out during execution (1000ms); retained variables were cleared.',
        },
      ];
      for (const variant of variants) {
        const h = beginControlledRun({ timeoutMs: 1000, abortMessage: variant.abortMessage });
        mock.timers.tick(1000);
        assert.equal(h.copy.signal.aborted, true, variant.label);
        const result = await h.runPromise;
        assert.equal(h.abortResult.error.kind, 'abort', variant.label + ': raw worker result must not be mutated');
        assert.equal(result.error.kind, 'timeout', variant.label);
        assert.equal(result.error.message, variant.expected, variant.label);
        assert.equal(result.output, h.abortResult.output, variant.label);
        assert.equal(result.sandbox, h.abortResult.sandbox, variant.label);
        assert.deepEqual(result.output, [{ type: 'text', text: 'partial output' }], variant.label);
        assert.deepEqual(result.sandbox, { mode: 'read-only', denied: false, enforcement: 'test' }, variant.label);
        assert.equal(result.outputTruncated, true, variant.label);
        assert.notEqual(result, h.abortResult, variant.label);
        assert.notEqual(result.error, h.abortResult.error, variant.label);
        assert.equal(h.invocations, 1, variant.label);
      }
    });
  });

  it('uses neutral timeout wording without execution evidence and preserves native state suffixes', async () => {
    await withVirtualClock(async () => {
      const variants = [
        { label: 'no suffix', abortMessage: undefined, expected: 'execution timed out (1000ms)' },
        {
          label: 'cleared',
          abortMessage: 'execution canceled; retained variables were cleared',
          expected: 'execution timed out (1000ms); retained variables were cleared',
        },
        {
          label: 'cleared with period',
          abortMessage: 'execution canceled; retained variables were cleared.',
          expected: 'execution timed out (1000ms); retained variables were cleared.',
        },
      ];
      for (const variant of variants) {
        const h = beginControlledRun({
          timeoutMs: 1000, abortMessage: variant.abortMessage, abortOutput: [],
        });
        mock.timers.tick(1000);
        const result = await h.runPromise;
        assert.equal(result.error.kind, 'timeout', variant.label);
        assert.equal(result.error.message, variant.expected, variant.label);
        assert.equal(
          h.abortResult.error.message,
          variant.abortMessage ?? 'execution timed out (1000ms)',
          variant.label + ': the raw worker result keeps its wording',
        );
      }
    });
  });

  it('keeps during-execution wording when execution is confirmed or supplied by the host', async () => {
    await withVirtualClock(async () => {
      const variants = [
        {
          label: 'retained variables preserved',
          abortMessage: 'execution canceled; retained variables were preserved',
          abortOutput: [],
          expected: 'execution timed out during execution (1000ms); retained variables were preserved',
        },
        {
          label: 'output evidence',
          abortMessage: 'execution canceled; retained variables were cleared',
          abortOutput: [{ type: 'text', text: 'output from the program' }],
          expected: 'execution timed out during execution (1000ms); retained variables were cleared',
        },
        {
          label: 'host before-start wording',
          abortMessage: 'execution timed out before code started (1000ms)',
          abortOutput: [],
          expected: 'execution timed out before code started (1000ms)',
        },
        {
          label: 'host during-execution wording',
          abortMessage: 'execution timed out during execution (1000ms)',
          abortOutput: [],
          expected: 'execution timed out during execution (1000ms)',
        },
      ];
      for (const variant of variants) {
        const h = beginControlledRun({
          timeoutMs: 1000, abortMessage: variant.abortMessage, abortOutput: variant.abortOutput,
        });
        mock.timers.tick(1000);
        const result = await h.runPromise;
        assert.equal(result.error.message, variant.expected, variant.label);
      }
    });
  });

  it('hands pause/resume to a root-token control and cleans up when the run settles', async () => {
    await withVirtualClock(async () => {
      const namespace = { global: 'tools', functions: { ask_user_question: async () => ({ answers: [] }) } };
      const spec = { program: ASK_PROGRAM, bindings: [namespace], timeoutMs: 1000 };
      let control;
      let registrations = 0;
      let cleanups = 0;
      let copy;
      let resolveRun;
      const runPromise = runWithQuestionWait(spec, next => {
        copy = next;
        return new Promise((resolve) => { resolveRun = resolve; });
      }, {
        rootToken: Symbol('question-root'),
        register(value) {
          control = value;
          registrations += 1;
          return () => { cleanups += 1; };
        },
      });
      assert.equal(registrations, 1);
      assert.equal(typeof control.pause, 'function');
      assert.equal(typeof control.resume, 'function');
      assert.equal(typeof control.markExecuted, 'function');
      mock.timers.tick(300);
      assert.equal(control.pause(), true);
      mock.timers.tick(5000);
      assert.equal(copy.signal.aborted, false);
      control.resume();
      mock.timers.tick(699);
      assert.equal(copy.signal.aborted, false);
      mock.timers.tick(1);
      assert.equal(copy.signal.aborted, true);
      assert.equal(cleanups, 0);
      resolveRun({ output: [] });
      await runPromise;
      assert.equal(cleanups, 1);
    });
  });

  it('does not pause on the copied binding when pause is delegated to the root token', async () => {
    await withVirtualClock(async () => {
      let resolveAnswer;
      const answer = new Promise((resolve) => { resolveAnswer = resolve; });
      const originalAsk = () => answer;
      const namespace = { global: 'tools', functions: { ask_user_question: originalAsk } };
      const spec = { program: ASK_PROGRAM, bindings: [namespace], timeoutMs: 1000 };
      let copy;
      let resolveRun;
      const runPromise = runWithQuestionWait(spec, next => {
        copy = next;
        return new Promise((resolve) => { resolveRun = resolve; });
      }, {
        rootToken: Symbol('question-root'),
        register: () => () => {},
      });
      assert.equal(copy.timeoutMs, null);
      const binding = copy.bindings[0].functions.ask_user_question;
      assert.notEqual(binding, originalAsk);
      const pending = binding({ questions: [] });
      mock.timers.tick(1000);
      assert.equal(copy.signal.aborted, true, 'the queued binding call must not pause the local timer');
      resolveAnswer({ answers: [] });
      assert.deepEqual(await pending, { answers: [] });
      resolveRun({ output: [] });
      await runPromise;
    });
  });

  it('marks a real subcall as execution evidence without output', async () => {
    await withVirtualClock(async () => {
      const namespace = { global: 'tools', functions: { ask_user_question: async () => ({ answers: [] }) } };
      const spec = { program: ASK_PROGRAM, bindings: [namespace], timeoutMs: 1000 };
      let control;
      const runPromise = runWithQuestionWait(spec, next => new Promise((resolve) => {
        next.signal.addEventListener('abort', () => resolve({
          output: [],
          error: { kind: 'abort', message: 'execution canceled; retained variables were cleared' },
        }), { once: true });
      }), {
        rootToken: Symbol('question-root'),
        register(value) {
          control = value;
          return () => {};
        },
      });
      control.markExecuted();
      mock.timers.tick(1000);
      const result = await runPromise;
      assert.equal(
        result.error.message,
        'execution timed out during execution (1000ms); retained variables were cleared',
      );
    });
  });

  it('does not invoke the original fallback binding after the budget expired', async () => {
    await withVirtualClock(async () => {
      let called = 0;
      const h = beginControlledRun({
        timeoutMs: 1000,
        ask: async () => { called += 1; return { answers: [] }; },
        abortOutput: [],
      });
      mock.timers.tick(1000);
      assert.equal(h.copy.signal.aborted, true);
      await assert.rejects(h.wrappedAsk({ questions: [] }), error => error === h.copy.signal.reason);
      assert.equal(called, 0, 'a late fallback binding must not start a question');
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'timeout');
      assert.equal(result.error.message, 'execution timed out (1000ms)');
    });
  });

  it('does not turn genuine failures, non-abort results or success into timeouts', async () => {
    await withVirtualClock(async () => {
      const base = questionSpec();
      let copy;
      let resolveOutcome;
      let calls = 0;
      const failureRun = runWithQuestionWait(base, (next) => {
        calls += 1;
        copy = next;
        return new Promise((resolve) => { resolveOutcome = resolve; });
      });
      mock.timers.tick(1000);
      assert.equal(copy.signal.aborted, true);
      const exceptionResult = {
        output: [{ type: 'text', text: 'kept output' }],
        sandbox: { mode: 'read-only', denied: false },
        error: { kind: 'exception', message: 'program failed' },
      };
      resolveOutcome(exceptionResult);
      assert.equal(await failureRun, exceptionResult);
      assert.equal(calls, 1);
      assert.equal(base.timeoutMs, 1000);

      const rejection = new Error('runtime rejected');
      let rejectionResolve;
      let rejectionCalls = 0;
      let rejectionCopy;
      const rejectedRun = runWithQuestionWait(questionSpec(), (next) => {
        rejectionCalls += 1;
        rejectionCopy = next;
        return new Promise((resolve, reject) => { rejectionResolve = reject; });
      });
      mock.timers.tick(1000);
      assert.equal(rejectionCopy.signal.aborted, true);
      rejectionResolve(rejection);
      await assert.rejects(rejectedRun, error => error === rejection);
      assert.equal(rejectionCalls, 1);

      const successResult = { output: [], value: 9 };
      let successResolve;
      let successCopy;
      const successRun = runWithQuestionWait(questionSpec(), (next) => {
        successCopy = next;
        return new Promise((resolve) => { successResolve = resolve; });
      });
      mock.timers.tick(1000);
      assert.equal(successCopy.signal.aborted, true);
      successResolve(successResult);
      assert.equal(await successRun, successResult);
    });
  });

  it('chunks budgets longer than the platform timer ceiling', async () => {
    await withVirtualClock(async () => {
      const ceiling = 2147483647;
      const budget = ceiling + 25;
      const h = beginControlledRun({ timeoutMs: budget });
      mock.timers.tick(ceiling);
      assert.equal(h.copy.signal.aborted, false);
      assert.equal(h.abortReasons.length, 0);
      mock.timers.tick(24);
      assert.equal(h.copy.signal.aborted, false);
      mock.timers.tick(1);
      assert.equal(h.copy.signal.aborted, true);
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'timeout');
      assert.equal(result.error.message, 'execution timed out during execution (' + budget + 'ms)');
      assert.equal(h.invocations, 1);
    });
  });

  it('removes its timer and external abort listener after normal completion', async () => {
    await withVirtualClock(async () => {
      const external = signalDouble();
      const namespace = namespaceWith();
      const spec = {
        program: ASK_PROGRAM, cwd: '/workspace', bindings: [namespace], timeoutMs: 1000, signal: external.signal,
      };
      let copy;
      const result = await runWithQuestionWait(spec, (next) => {
        copy = next;
        return { output: [] };
      });
      assert.deepEqual(result, { output: [] });
      assert.equal(external.adds, 1);
      assert.equal(external.listenerCount, 0);
      assert.equal(external.removes, 1);
      mock.timers.tick(10000);
      assert.equal(copy.signal.aborted, false);
      external.abort(new Error('late'));
      assert.equal(copy.signal.aborted, false);
      assert.equal(copy.signal.reason, undefined);
    });
  });

  it('drops a finished run while its binding is pending without leaving a timer', async () => {
    await withVirtualClock(async () => {
      const external = signalDouble();
      let copy;
      let resolveRun;
      let resolveBinding;
      let bindingCalls = 0;
      const namespace = {
        global: 'tools',
        functions: {
          ask_user_question: () => new Promise((resolve) => {
            bindingCalls += 1;
            resolveBinding = resolve;
          }),
          bash: async () => ({}),
        },
      };
      const spec = {
        program: ASK_PROGRAM, cwd: '/workspace', bindings: [namespace], timeoutMs: 1000, signal: external.signal,
      };
      const runPromise = runWithQuestionWait(spec, (next) => {
        copy = next;
        return new Promise((resolve) => { resolveRun = resolve; });
      });
      const wait = copy.bindings[0].functions.ask_user_question({ questions: [] });
      assert.equal(bindingCalls, 1);
      mock.timers.tick(5000);
      assert.equal(copy.signal.aborted, false);
      resolveRun({ output: [] });
      assert.deepEqual(await runPromise, { output: [] });
      assert.equal(external.listenerCount, 0);
      mock.timers.tick(10000);
      assert.equal(copy.signal.aborted, false);
      resolveBinding({ answers: [] });
      assert.deepEqual(await wait, { answers: [] });
      mock.timers.tick(10000);
      assert.equal(copy.signal.aborted, false);
    });
  });

  it('cleans up and rethrows when invoke throws synchronously', async () => {
    await withVirtualClock(async () => {
      const external = signalDouble();
      const failure = new Error('invoke exploded');
      const spec = {
        program: ASK_PROGRAM, cwd: '/workspace', bindings: [namespaceWith()], timeoutMs: 1000, signal: external.signal,
      };
      let copy;
      let calls = 0;
      assert.throws(
        () => runWithQuestionWait(spec, (next) => {
          calls += 1;
          copy = next;
          throw failure;
        }),
        error => error === failure,
      );
      assert.equal(calls, 1);
      assert.equal(external.adds, 1);
      assert.equal(external.listenerCount, 0);
      assert.equal(external.removes, 1);
      assert.equal(copy.signal.aborted, false);
      mock.timers.tick(10000);
      assert.equal(copy.signal.aborted, false);
      external.abort(new Error('late'));
      assert.equal(copy.signal.aborted, false);
    });
  });

  it('isolates concurrent runs and their timers', async () => {
    await withVirtualClock(async () => {
      const first = beginControlledRun({ timeoutMs: 100 });
      const second = beginControlledRun({ timeoutMs: 200 });
      const firstWait = first.wrappedAsk({ questions: [] });
      const secondWait = second.wrappedAsk({ questions: [] });
      mock.timers.tick(1000);
      assert.equal(first.copy.signal.aborted, false);
      assert.equal(second.copy.signal.aborted, false);
      first.calls[0].resolve({ answers: ['first'] });
      await firstWait;
      mock.timers.tick(99);
      assert.equal(first.copy.signal.aborted, false);
      assert.equal(second.copy.signal.aborted, false);
      mock.timers.tick(1);
      assert.equal(first.copy.signal.aborted, true);
      assert.equal(second.copy.signal.aborted, false);
      const firstResult = await first.runPromise;
      assert.equal(firstResult.error.kind, 'timeout');
      mock.timers.tick(1000);
      assert.equal(second.copy.signal.aborted, false);
      second.calls[0].resolve({ answers: ['second'] });
      await secondWait;
      mock.timers.tick(199);
      assert.equal(second.copy.signal.aborted, false);
      mock.timers.tick(1);
      assert.equal(second.copy.signal.aborted, true);
      const secondResult = await second.runPromise;
      assert.equal(secondResult.error.kind, 'timeout');
      assert.notEqual(first.copy, second.copy);
      assert.notEqual(first.copy.signal, second.copy.signal);
      assert.notEqual(
        first.copy.bindings[0].functions.ask_user_question,
        second.copy.bindings[0].functions.ask_user_question,
      );
    });
  });

  it('forwards this, all arguments and the host signal to the real binding unchanged', async () => {
    const receiver = { marker: true };
    const bindingSignal = new AbortController().signal;
    const args = { questions: [{ id: 'q1', question: 'Wait?' }] };
    const answer = { answers: [{ id: 'q1', selected: ['Yes'] }] };
    let seen;
    const original = async function (...received) {
      seen = { receiver: this, received };
      return answer;
    };
    const namespace = { global: 'tools', functions: { ask_user_question: original } };
    const spec = {
      program: ASK_PROGRAM, cwd: '/workspace', bindings: [namespace], timeoutMs: 1000,
    };
    const returned = await runWithQuestionWait(spec, async (next) => {
      const wrapped = next.bindings[0].functions.ask_user_question;
      assert.equal(wrapped.constructor.name, 'AsyncFunction');
      const value = await wrapped.call(receiver, args, bindingSignal);
      assert.equal(value, answer);
      return { output: [] };
    });
    assert.deepEqual(returned, { output: [] });
    assert.equal(seen.receiver, receiver);
    assert.equal(seen.received.length, 2);
    assert.equal(seen.received[0], args);
    assert.equal(seen.received[1], bindingSignal);
  });

  it('pauses for dynamic member access that a program-text scan cannot see', async () => {
    await expectPausedBudget(
      'const parts = ["ask", "user", "question"];\n'
      + 'await tools[parts.join("_")]({ questions: [] });',
    );
  });

  it('pauses for a binding saved by an earlier program when the current run invokes it', async () => {
    const savedSpec = questionSpec('const savedAsk = tools.ask_user_question;');
    let firstCopy;
    const result = await runWithQuestionWait(savedSpec, (next) => {
      firstCopy = next;
      return { output: [] };
    });
    assert.deepEqual(result, { output: [] });
    assert.notEqual(firstCopy, savedSpec);
    assert.equal(firstCopy.timeoutMs, null);
    assert.equal(savedSpec.timeoutMs, 1000);
    // NodePtcRuntime resolves saved worker-side tool references against the
    // current evaluation's bindings, so a later savedAsk call reaches the
    // second run's wrapper; that current wrapper is what this test invokes.
    await expectPausedBudget('await savedAsk({ questions: [] });');
  });

  it('uses the monotonic clock instead of wall-clock Date.now', async () => {
    let elapsed = 1000;
    let wall = 1000;
    mock.timers.enable({ apis: ['setTimeout'], now: 1000 });
    const perfNow = mock.method(globalThis.performance, 'now', () => elapsed);
    const dateNow = mock.method(Date, 'now', () => wall);
    try {
      const h = beginControlledRun({ timeoutMs: 100 });
      elapsed += 50;
      wall += 3_600_000;
      mock.timers.tick(50);
      assert.equal(h.copy.signal.aborted, false, 'a wall-clock jump must not shorten the budget');
      elapsed += 50;
      mock.timers.tick(50);
      assert.equal(h.copy.signal.aborted, true, 'elapsed monotonic time must expire the budget');
      const result = await h.runPromise;
      assert.equal(result.error.kind, 'timeout');
    } finally {
      dateNow.mock.restore();
      perfNow.mock.restore();
      mock.timers.reset();
    }
  });
});
