/**
 * Real-host integration tests for ask_user_question human waiting.
 *
 * The installed DSH 0.3 host packages are loaded through the optional
 * DSH_INSTALL_DIR anchor:
 *   - @deepseek-ai/dsh-tool-ask-user: the real legacy ask_user_question tool
 *   - @deepseek-ai/dsh-tool-registry-ptc: PtcToolRegistry
 *   - @deepseek-ai/dsh-tools/pipeline: ToolExecutionPipeline
 *   - @deepseek-ai/dsh-tools: defineTool
 *
 * Only the Cordis event context, the userQuestions service, and the PTC
 * runtime are simulated. The runtime is an in-memory program driver with a
 * fake clock-free closed deadline for numeric specs, mirroring the Node
 * runtime's non-pausable timer. No real user prompt, UI, worker, profile, or
 * external environment is touched.
 *
 * Run with the application's built-in Node (from the plugin directory):
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/host-question.test.mjs
 * Short explicit deadlines are used so the test can cross them in real time;
 * the user's 300000/360000ms values are covered by timer unit tests.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { apply, resolveConfig } from '../lib/index.js';

async function loadHost() {
  const installDir = process.env.DSH_INSTALL_DIR;
  if (typeof installDir !== 'string' || installDir.trim() === '') {
    return { skip: 'DSH_INSTALL_DIR is not set; installed DSH 0.3 host packages are unavailable' };
  }
  let entries;
  try {
    const resolver = createRequire(join(installDir, 'package.json'));
    entries = {
      tools: resolver.resolve('@deepseek-ai/dsh-tools'),
      pipeline: resolver.resolve('@deepseek-ai/dsh-tools/pipeline'),
      ptc: resolver.resolve('@deepseek-ai/dsh-tool-registry-ptc'),
      askUser: resolver.resolve('@deepseek-ai/dsh-tool-ask-user'),
    };
  } catch (error) {
    return { skip: 'installed DSH 0.3 host packages could not be resolved: ' + (error?.message ?? String(error)) };
  }
  try {
    const [tools, pipeline, ptc, askUser] = await Promise.all([
      import(pathToFileURL(entries.tools).href),
      import(pathToFileURL(entries.pipeline).href),
      import(pathToFileURL(entries.ptc).href),
      import(pathToFileURL(entries.askUser).href),
    ]);
    if (typeof tools.defineTool !== 'function'
      || typeof pipeline.ToolExecutionPipeline !== 'function'
      || typeof ptc.PtcToolRegistry !== 'function'
      || typeof askUser.apply !== 'function') {
      throw new Error('resolved DSH host packages do not export the expected pipeline, PTC registry, ask-user, or defineTool entrypoints');
    }
    return {
      defineTool: tools.defineTool,
      ToolExecutionPipeline: pipeline.ToolExecutionPipeline,
      PtcToolRegistry: ptc.PtcToolRegistry,
      askUserApply: askUser.apply,
    };
  } catch (error) {
    return { failure: 'resolved DSH host packages failed to load: ' + (error?.message ?? String(error)) };
  }
}

const host = await loadHost();

if (host.skip !== undefined) {
  test('real DSH ask_user_question wait integration suite', { skip: host.skip }, () => {});
} else if (host.failure !== undefined) {
  test('real DSH ask_user_question wait integration suite', () => {
    assert.fail(host.failure);
  });
} else {
  const { defineTool, ToolExecutionPipeline, PtcToolRegistry, askUserApply } = host;

  const QUESTION_ARGS = {
    questions: [{
      id: 'q1',
      question: 'Continue with the wait test?',
      options: [{ label: 'Continue' }],
    }],
  };
  const ANSWER_VARIANTS = [
    {
      label: 'answered',
      answers: [{ id: 'q1', selected: ['Continue'], custom: 'answered after the deadline' }],
    },
    {
      label: 'skipped',
      answers: [{ id: 'q1', selected: [] }],
    },
  ];

  const ASK_PROGRAM = 'const answer = await tools.ask_user_question({\n'
    + '  questions: [{ id: "q1", question: "Continue with the wait test?", options: [{ label: "Continue" }] }]\n'
    + '});\n'
    + 'console.log(JSON.stringify(answer.answers));';
  const PRE_QUESTION_PROGRAM = 'await tools.probe({ delayMs: 320 });\n'
    + 'await tools.ask_user_question({ questions: [{ id: "q1", question: "Should not be reached?" }] });';
  const REMAINING_PROGRAM = 'await tools.probe({ delayMs: 100 });\n'
    + 'const answer = await tools.ask_user_question({ questions: [{ id: "q1", question: "Wait?" }] });\n'
    + 'await tools.probe({ delayMs: 340 });\n'
    + 'console.log(JSON.stringify(answer.answers));';
  const LIMITED_PROGRAM = 'await tools.ask_user_question({ questions: [{ id: "q1", question: "Continue?" }] });\n'
    + 'for (let i = 0; i < 4; i += 1) await tools.probe({ delayMs: 1 });';
  const DYNAMIC_ASK_PROGRAM = 'const toolName = ["ask", "user", "question"].join("_");\n'
    + 'const answer = await tools[toolName]({\n'
    + '  questions: [{ id: "q1", question: "Continue with the wait test?", options: [{ label: "Continue" }] }]\n'
    + '});\n'
    + 'console.log(JSON.stringify(answer.answers));';
  const INACTIVE_PROGRAMS = [
    { label: 'ordinary tool', code: 'await tools.probe({ delayMs: 250 });' },
    {
      label: 'comment mention',
      code: '// await tools.ask_user_question({ questions: [] })\nawait tools.probe({ delayMs: 250 });',
    },
    {
      label: 'string mention',
      code: 'const label = "tools.ask_user_question";\nawait tools.probe({ delayMs: 250 });',
    },
    {
      label: 'shadowed local name',
      code: 'const ask_user_question = async () => ({ answers: [] });\n'
        + 'await ask_user_question();\n'
        + 'await tools.probe({ delayMs: 250 });',
    },
  ];

  function abortError(reason) {
    if (reason instanceof Error) return reason;
    const error = new Error(reason === undefined ? 'aborted' : String(reason));
    error.name = 'AbortError';
    return error;
  }

  function delay(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal.reason));
        return;
      }
      let timer;
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortError(signal.reason));
      };
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function createUserQuestions() {
    const calls = [];
    const firstAsk = deferred();
    function ask(request) {
      const response = deferred();
      const entry = {
        request,
        signal: request.signal,
        settled: false,
      };
      let onAbort;
      const cleanup = () => {
        if (onAbort !== undefined) entry.signal?.removeEventListener('abort', onAbort);
      };
      entry.settle = (kind, value) => {
        if (entry.settled) return;
        entry.settled = true;
        cleanup();
        if (kind === 'resolve') response.resolve(value);
        else response.reject(value);
      };
      calls.push(entry);
      if (calls.length === 1) firstAsk.resolve(entry);
      if (entry.signal !== undefined) {
        if (entry.signal.aborted) entry.settle('reject', abortError(entry.signal.reason));
        else {
          onAbort = () => entry.settle('reject', abortError(entry.signal.reason));
          entry.signal.addEventListener('abort', onAbort, { once: true });
        }
      }
      return response.promise;
    }
    return {
      ask,
      calls,
      waitForAsk() {
        return firstAsk.promise;
      },
      answer(answers) {
        const entry = [...calls].reverse().find(candidate => !candidate.settled);
        if (entry === undefined) throw new Error('no pending ask_user_question request');
        entry.settle('resolve', { answers });
      },
    };
  }

  function createRuntime(program, scenario) {
    const calls = {
      resolveCalls: 0,
      resolved: [],
      runs: [],
      invocations: [],
      aborts: [],
    };
    const runtime = {
      language: 'typescript',
      isolation: 'in-memory-test',
      programFormat: 'function-body',
      retainsState: false,
      get timeout() { return { defaultMs: 60000, maxMs: 600000 }; },
      get sandboxMode() { return undefined; },
      get executionInstructions() { return ''; },
      resolve(request) {
        calls.resolveCalls += 1;
        const spec = { ...request, timeoutMs: request.timeoutMs ?? 60000 };
        const namespace = Array.isArray(spec.bindings)
          ? spec.bindings.find(binding => binding.global === 'tools')
          : undefined;
        calls.resolved.push({
          spec,
          input: request,
          program: spec.program,
          timeoutMs: spec.timeoutMs,
          signal: spec.signal,
          bindings: spec.bindings,
          namespace,
          functions: namespace?.functions,
          ask: namespace?.functions?.ask_user_question,
          probe: namespace?.functions?.probe,
        });
        return spec;
      },
      async run(spec) {
        const resolved = calls.resolved[calls.resolved.length - 1];
        const namespace = Array.isArray(spec.bindings)
          ? spec.bindings.find(binding => binding.global === 'tools')
          : undefined;
        const executeRecord = {
          spec,
          program: spec.program,
          timeoutMs: spec.timeoutMs,
          signal: spec.signal,
          namespace,
          functions: namespace?.functions,
          ask: namespace?.functions?.ask_user_question,
          probe: namespace?.functions?.probe,
          sameAsResolved: spec === resolved?.spec,
          aborted: false,
          abortSource: undefined,
          abortReason: undefined,
          abortedAt: undefined,
        };
        calls.runs.push(executeRecord);
        if (spec.program !== program) {
          return {
            output: [],
            error: { kind: 'exception', message: 'unexpected fake PTC program' },
          };
        }
        const abort = deferred();
        let timer;
        const bindingController = new AbortController();
        const descriptor = namespace?.errorClass ?? { name: 'ToolCallError', memberNameProperty: 'toolName' };
        class ToolCallError extends Error {
          constructor(memberName, message) {
            super(message);
            Object.defineProperty(this, 'name', { value: descriptor.name, configurable: true, writable: true });
            Object.defineProperty(this, descriptor.memberNameProperty, {
              value: memberName,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
        }
        const recordAbort = (source, reason) => {
          if (executeRecord.aborted) return;
          executeRecord.aborted = true;
          executeRecord.abortSource = source;
          executeRecord.abortReason = reason;
          executeRecord.abortedAt = Date.now();
          calls.aborts.push({ source, reason });
          abort.resolve({ source, reason });
        };
        const onSignalAbort = () => recordAbort('signal', spec.signal?.reason);
        if (spec.signal !== undefined) {
          if (spec.signal.aborted) onSignalAbort();
          else spec.signal.addEventListener('abort', onSignalAbort, { once: true });
        }
        if (typeof spec.timeoutMs === 'number') {
          timer = setTimeout(() => {
            const error = new Error('fake runtime budget exhausted');
            recordAbort('runtime-timeout', error);
            bindingController.abort(error);
          }, spec.timeoutMs);
        }
        const invokeSignal = spec.signal === undefined
          ? bindingController.signal
          : AbortSignal.any([spec.signal, bindingController.signal]);
        const invoke = async (name, args) => {
          calls.invocations.push({ name, args });
          const binding = namespace?.functions?.[name];
          if (typeof binding !== 'function') throw new Error('missing fake binding: ' + name);
          let result;
          try {
            result = await binding(args, invokeSignal);
          } catch (error) {
            throw new ToolCallError(name, error instanceof Error ? error.message : String(error));
          }
          // Mirror the Node runtime's PtcInspectableValue unwrapping for the program.
          if (result !== null && typeof result === 'object' && 'value' in result && 'text' in result) {
            return result.value;
          }
          return result;
        };
        const scenarioPromise = (async () => {
          try {
            return await scenario({ invoke, spec, calls });
          } catch (error) {
            return {
              output: [],
              error: {
                kind: 'exception',
                message: error instanceof Error ? (error.stack ?? error.message) : String(error),
              },
            };
          }
        })();
        await Promise.race([
          scenarioPromise.then(result => ({ kind: 'result', result })),
          abort.promise.then(value => ({ kind: 'abort', ...value })),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        spec.signal?.removeEventListener('abort', onSignalAbort);
        if (executeRecord.aborted) {
          const reason = executeRecord.abortReason;
          const message = reason instanceof Error
            ? reason.message
            : reason === undefined
              ? String(executeRecord.abortSource)
              : String(reason);
          return { output: [], error: { kind: 'abort', message } };
        }
        return scenarioPromise;
      },
    };
    return { runtime, calls };
  }

  function createHarness({ program, scenario, config = {}, timeoutMs, registryConfig = {}, withAsk = true }) {
    const probe = { started: 0, completed: 0 };
    /** Resolved after the harness context exists; a scenario can ask for one human approval. */
    let requestApproval = () => Promise.resolve('unavailable');
    const probeTool = defineTool({
      name: 'probe',
      description: 'Wait for a bounded ordinary-tool delay.',
      parameters: {
        delayMs: { type: 'number', required: true },
        approvalMs: { type: 'number' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        probe.started += 1;
        if (typeof args.approvalMs === 'number') await requestApproval(args.approvalMs, exec);
        await delay(args.delayMs, exec.signal);
        probe.completed += 1;
        return 'probe:' + args.delayMs;
      },
    });

    const runtimeBundle = createRuntime(program, scenario);
    const userQuestions = createUserQuestions();
    const listeners = new Map();
    const services = new Map([
      ['ptcRuntime', runtimeBundle.runtime],
      ['workingDirectory', { ensure: async () => '/virtual/ptc-workspace' }],
    ]);
    const registered = [];
    let registry;

    const activeHooks = event => (listeners.get(event) ?? []).filter(hook => !hook.removed);
    const on = (event, listener, options) => {
      const hook = { listener, removed: false };
      const hooks = listeners.get(event) ?? [];
      if (options === true || (options !== null && typeof options === 'object' && options.prepend === true)) {
        hooks.unshift(hook);
      } else {
        hooks.push(hook);
      }
      listeners.set(event, hooks);
      return () => {
        if (hook.removed) return false;
        hook.removed = true;
        return true;
      };
    };

    const ctx = {
      logger: { warn() {}, info() {}, debug() {}, error() {} },
      on,
      effect(callback) {
        let dispose;
        try {
          const result = callback();
          if (typeof result === 'function') dispose = result;
        } catch {
          dispose = undefined;
        }
        return () => {
          try { return dispose?.(); } catch { return undefined; }
        };
      },
      get(name) { return services.get(name); },
      userQuestions,
      tools: {
        register(definition) {
          registered.push(definition);
          const remove = registry?.register?.(definition);
          return () => {
            if (typeof remove === 'function') {
              try { remove(); } catch { /* ignore */ }
            }
          };
        },
        checkGuards() { return undefined; },
        get() { return undefined; },
        getAll() { return registered; },
      },
      events: {
        dispatch(type, args) {
          if (type !== 'emit') return [];
          const rest = [...args];
          const thisArg = typeof rest[0] === 'object' || typeof rest[0] === 'function' ? rest.shift() : undefined;
          const name = rest.shift();
          return activeHooks(name).map(hook => (...listenerArgs) => hook.listener.apply(thisArg, listenerArgs));
        },
      },
      waterfall(carrier, event, ...args) {
        const hooks = activeHooks(event);
        const inner = args.pop();
        const listenerArgs = args;
        let index = 0;
        const dispatch = () => {
          const hook = hooks[index];
          index += 1;
          if (hook === undefined) return inner();
          let called = false;
          const next = () => {
            if (called) throw new Error('next() called multiple times');
            called = true;
            return dispatch();
          };
          return hook.listener(...listenerArgs, next);
        };
        return dispatch();
      },
    };

    registry = new PtcToolRegistry(ctx, {
      name: 'run_code',
      runtime: runtimeBundle.runtime,
      config: { maxSubCallsPerMinute: 6000, maxParallelSubCalls: 4, ...registryConfig },
    });
    const agent = {
      session: { id: 'host-question-session', append: () => ({ seq: 1 }) },
      ctx,
    };
    if (withAsk) askUserApply(ctx, {});
    registry.register(probeTool);
    registered.push(probeTool);
    apply(ctx, config);
    requestApproval = async (approvalMs) => {
      const hooks = activeHooks('approval/request');
      const dispatch = (index) => {
        const hook = hooks[index];
        if (hook === undefined) return delay(approvalMs).then(() => 'allowed-once');
        return hook.listener({ toolName: 'probe', callId: 'child-approval' }, () => dispatch(index + 1));
      };
      return dispatch(0);
    };
    const pipeline = new ToolExecutionPipeline(ctx, {
      get: name => (name === 'run_code' ? registry.get(name) : undefined),
    });

    function beginRun({ timeoutMs: budget = timeoutMs, controller = new AbortController() } = {}) {
      const args = { code: program, description: 'host question wait integration test' };
      if (budget !== undefined) args.timeoutMs = budget;
      const promise = (async () => {
        const preparation = await pipeline.prepare({
          callId: 'call-question',
          name: 'run_code',
          arguments: args,
          signal: controller.signal,
          agent,
        });
        let outcome;
        if (preparation.kind === 'dispatch') outcome = await pipeline.dispatch(preparation.exec);
        else outcome = preparation;
        return pipeline.complete(preparation.exec, outcome);
      })();
      return { promise, controller };
    }

    return {
      probe,
      runtime: { calls: runtimeBundle.calls },
      userQuestions,
      beginRun,
    };
  }

  function toolsBinding(spec) {
    return spec.bindings.find(binding => binding.global === 'tools');
  }

  function assertTargetedCopy(calls, { timeoutMs, program }) {
    assert.equal(calls.resolveCalls, 1);
    assert.equal(calls.resolved.length, 1);
    assert.equal(calls.runs.length, 1);
    const original = calls.resolved[0];
    const run = calls.runs[0];
    assert.equal(original.program, program);
    assert.equal(original.timeoutMs, timeoutMs);
    assert.equal(original.spec.timeoutMs, timeoutMs);
    assert.equal(original.spec.program, program);
    assert.equal(original.spec.signal, original.signal);
    assert.equal(original.spec.bindings, original.bindings);
    assert.equal(toolsBinding(original.spec), original.namespace);
    assert.equal(original.functions.ask_user_question, original.ask);
    assert.equal(original.functions.probe, original.probe);
    assert.notEqual(run.spec, original.spec, 'eligible runs must receive a targeted copy');
    assert.equal(run.spec.program, program);
    assert.equal(run.spec.timeoutMs, null, 'the runtime copy must not start a closed timer');
    assert.notEqual(run.spec.signal, original.signal, 'the copy must combine its own abort signal');
    assert.notEqual(run.spec.bindings, original.bindings);
    assert.notEqual(run.namespace, original.namespace);
    assert.notEqual(run.functions, original.functions);
    assert.notEqual(run.ask, original.ask, 'only ask_user_question is wrapped');
    assert.equal(run.probe, original.probe, 'other bindings keep their identity');
    assert.equal(original.spec.timeoutMs, timeoutMs, 'the original numeric resolve result must stay intact');
    assert.equal(original.spec.signal, original.signal);
    assert.equal(original.spec.bindings, original.bindings);
    assert.equal(original.functions.ask_user_question, original.ask);
    assert.equal(original.functions.probe, original.probe);
    return { original, run };
  }

  function assertResolvedSpecIntact(calls, { timeoutMs, program }) {
    assert.equal(calls.resolveCalls, 1);
    assert.equal(calls.resolved.length, 1);
    assert.equal(calls.runs.length, 1);
    const original = calls.resolved[0];
    const run = calls.runs[0];
    assert.equal(original.program, program);
    assert.equal(original.timeoutMs, timeoutMs);
    assert.equal(original.spec.timeoutMs, timeoutMs);
    assert.equal(original.spec.program, program);
    assert.equal(original.spec.signal, original.signal);
    assert.equal(original.spec.bindings, original.bindings);
    assert.equal(toolsBinding(original.spec), original.namespace);
    assert.equal(original.functions.ask_user_question, original.ask);
    assert.equal(original.functions.probe, original.probe);
    assert.equal(run.spec.program, program);
    return { original, run };
  }

  function assertNativeRun(calls, options) {
    const { original, run } = assertResolvedSpecIntact(calls, options);
    assert.equal(run.spec, original.spec, 'native runs must keep the original runtime spec');
    assert.equal(run.spec.timeoutMs, options.timeoutMs);
    return { original, run };
  }

  function answersOf(result) {
    assert.equal(result.isError, false, 'expected a successful run result');
    const text = result.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('');
    return JSON.parse(text);
  }

  const askScenario = async ({ invoke }) => {
    const answer = await invoke('ask_user_question', QUESTION_ARGS);
    return { output: [{ type: 'text', text: JSON.stringify(answer.answers) }] };
  };

  test('default apply waits past an explicit deadline and preserves answered/skipped values', { timeout: 8000 }, async (t) => {
    const defaults = resolveConfig({});
    assert.equal(defaults.waitForUser, true);
    for (const key of ['ptcNoArgs', 'unboundedInteractive', 'recoverEnvironment']) {
      assert.equal(defaults[key], false, key + ' must keep its diagnostic-only default');
    }
    assert.equal(resolveConfig({ waitForUser: false }).waitForUser, false);

    for (const variant of ANSWER_VARIANTS) {
      const h = createHarness({ program: ASK_PROGRAM, scenario: askScenario, timeoutMs: 100 });
      const run = h.beginRun();
      t.after(() => {
        if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
      });
      await withTimeout(h.userQuestions.waitForAsk(), 1000, variant.label + ': ask_user_question was not invoked');
      await delay(220);
      assert.equal(
        h.userQuestions.calls.some(entry => !entry.settled),
        true,
        variant.label + ': human wait should still be active past the original deadline',
      );
      h.userQuestions.answer(variant.answers);
      const result = await withTimeout(run.promise, 1500, variant.label + ': run did not finish after the answer');
      assert.deepEqual(answersOf(result), variant.answers, variant.label + ': answer must pass through unchanged');
      assert.equal(h.runtime.calls.resolveCalls, 1);
      assert.equal(h.runtime.calls.runs.length, 1);
      assert.equal(h.userQuestions.calls.length, 1);
      assert.equal(h.runtime.calls.invocations.filter(entry => entry.name === 'ask_user_question').length, 1);
      const { run: runRecord } = assertTargetedCopy(h.runtime.calls, { timeoutMs: 100, program: ASK_PROGRAM });
      assert.equal(runRecord.aborted, false);
      assert.equal(h.probe.started, 0);
    }
  });

  test('a dynamically resolved tool name waits past the original deadline and preserves the answer', { timeout: 6000 }, async (t) => {
    assert.equal(DYNAMIC_ASK_PROGRAM.includes('ask_user_question'), false, 'fixture must not contain the literal tool name');
    const dynamicScenario = async ({ invoke }) => {
      const toolName = ['ask', 'user', 'question'].join('_');
      const answer = await invoke(toolName, QUESTION_ARGS);
      return { output: [{ type: 'text', text: JSON.stringify(answer.answers) }] };
    };
    const h = createHarness({ program: DYNAMIC_ASK_PROGRAM, scenario: dynamicScenario, timeoutMs: 100 });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    await withTimeout(h.userQuestions.waitForAsk(), 1000, 'dynamic: ask_user_question was not invoked');
    await delay(220);
    assert.equal(
      h.userQuestions.calls.some(entry => !entry.settled),
      true,
      'dynamic: human wait should still be active past the original deadline',
    );
    h.userQuestions.answer(ANSWER_VARIANTS[0].answers);
    const result = await withTimeout(run.promise, 1500, 'dynamic: run did not finish after the answer');
    assert.deepEqual(answersOf(result), ANSWER_VARIANTS[0].answers, 'dynamic: answer must pass through unchanged');
    assert.equal(h.userQuestions.calls.length, 1);
    assert.equal(h.runtime.calls.invocations.filter(entry => entry.name === 'ask_user_question').length, 1);
    assertTargetedCopy(h.runtime.calls, { timeoutMs: 100, program: DYNAMIC_ASK_PROGRAM });
    assert.equal(h.probe.started, 0);
  });

  test('waitForUser:false leaves the original numeric budget and closed timer intact', { timeout: 6000 }, async (t) => {
    const h = createHarness({ program: ASK_PROGRAM, scenario: askScenario, timeoutMs: 80, config: { waitForUser: false } });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    await withTimeout(h.userQuestions.waitForAsk(), 1000, 'waitForUser:false: ask_user_question was not invoked');
    await delay(180);
    const result = await withTimeout(run.promise, 1500, 'waitForUser:false: run did not time out');
    assert.equal(result.isError, true, 'without the opt-in guard the original deadline must still win');
    assert.equal(h.runtime.calls.runs.length, 1);
    assert.equal(h.userQuestions.calls.length, 1);
    assert.equal(h.userQuestions.calls[0].signal.aborted, true);
    const { run: runRecord } = assertNativeRun(h.runtime.calls, { timeoutMs: 80, program: ASK_PROGRAM });
    assert.equal(runRecord.aborted, true);
    assert.equal(runRecord.abortSource, 'runtime-timeout');
    assert.equal(h.runtime.calls.invocations.filter(entry => entry.name === 'ask_user_question').length, 1);
  });

  test('a run without a trusted ask_user_question binding stays fully native', { timeout: 6000 }, async (t) => {
    const ordinary = INACTIVE_PROGRAMS[0];
    const probeScenario = async ({ invoke }) => {
      await invoke('probe', { delayMs: 250 });
      return { output: [{ type: 'text', text: 'probe completed' }] };
    };
    const h = createHarness({ program: ordinary.code, scenario: probeScenario, timeoutMs: 60, withAsk: false });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    const result = await withTimeout(run.promise, 1000, 'no ask binding: run did not finish');
    assert.equal(result.isError, true, 'without an ask binding the original deadline must still win');
    assert.equal(h.userQuestions.calls.length, 0);
    assert.equal(h.probe.started, 1);
    assert.equal(h.probe.completed, 0);
    const { run: runRecord } = assertNativeRun(h.runtime.calls, { timeoutMs: 60, program: ordinary.code });
    assert.equal(runRecord.aborted, true);
    assert.equal(runRecord.abortSource, 'runtime-timeout');
  });

  test('external cancellation ends a human wait immediately even past the original deadline', { timeout: 6000 }, async (t) => {
    const h = createHarness({ program: ASK_PROGRAM, scenario: askScenario, timeoutMs: 80 });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    await withTimeout(h.userQuestions.waitForAsk(), 1000, 'cancel: ask_user_question was not invoked');
    await delay(170);
    assert.equal(
      h.userQuestions.calls.some(entry => !entry.settled),
      true,
      'the human wait must still be active before external cancellation',
    );
    const cancelledAt = Date.now();
    run.controller.abort(new Error('test external cancellation'));
    const result = await withTimeout(run.promise, 800, 'external cancellation did not settle the wait promptly');
    assert.equal(result.isError, true);
    assert.equal(h.runtime.calls.runs.length, 1);
    assert.equal(h.userQuestions.calls.length, 1);
    assert.equal(h.userQuestions.calls[0].signal.aborted, true);
    const { run: runRecord } = assertTargetedCopy(h.runtime.calls, { timeoutMs: 80, program: ASK_PROGRAM });
    assert.equal(runRecord.aborted, true);
    assert.ok(runRecord.abortedAt >= cancelledAt, 'the program was not aborted before the external cancellation');
    assert.equal(h.runtime.calls.invocations.filter(entry => entry.name === 'ask_user_question').length, 1);
  });

  test('resolve keeps the numeric subcall allowance while run gets only the targeted copy', { timeout: 6000 }, async (t) => {
    const limitedScenario = async ({ invoke }) => {
      await invoke('ask_user_question', QUESTION_ARGS);
      for (let i = 0; i < 4; i += 1) await invoke('probe', { delayMs: 1 });
      return { output: [{ type: 'text', text: 'all probes completed' }] };
    };
    const h = createHarness({
      program: LIMITED_PROGRAM,
      scenario: limitedScenario,
      timeoutMs: 120,
      registryConfig: { maxSubCallsPerMinute: 2000, maxParallelSubCalls: 4 },
    });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    await withTimeout(h.userQuestions.waitForAsk(), 1000, 'limit: ask_user_question was not invoked');
    h.userQuestions.answer([{ id: 'q1', selected: ['Continue'] }]);
    const result = await withTimeout(run.promise, 1500, 'limit: run did not finish');
    assert.equal(result.isError, true, 'the fourth probe must exceed the numeric allowance of four calls');
    assert.equal(h.runtime.calls.resolved[0].timeoutMs, 120);
    assert.equal(h.runtime.calls.runs.length, 1);
    assert.equal(h.probe.started, 3);
    assert.equal(h.probe.completed, 3);
    assert.deepEqual(
      h.runtime.calls.invocations.map(entry => entry.name),
      ['ask_user_question', 'probe', 'probe', 'probe', 'probe'],
    );
    assert.equal(h.userQuestions.calls.length, 1);
    assertTargetedCopy(h.runtime.calls, { timeoutMs: 120, program: LIMITED_PROGRAM });
  });

  test('ordinary tools and lookalike programs still time out at the original deadline', { timeout: 8000 }, async (t) => {
    const probeScenario = async ({ invoke }) => {
      await invoke('probe', { delayMs: 250 });
      return { output: [{ type: 'text', text: 'probe completed' }] };
    };
    for (const testCase of INACTIVE_PROGRAMS) {
      const h = createHarness({ program: testCase.code, scenario: probeScenario, timeoutMs: 60 });
      const run = h.beginRun();
      t.after(() => {
        if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
      });
      const result = await withTimeout(run.promise, 1000, testCase.label + ': run did not finish');
      assert.equal(result.isError, true, testCase.label + ': ordinary invocation must not be relaxed');
      assert.equal(h.runtime.calls.runs.length, 1);
      assert.equal(h.userQuestions.calls.length, 0);
      assert.equal(h.probe.started, 1);
      assert.equal(h.probe.completed, 0);
      const { run: runRecord } = assertResolvedSpecIntact(h.runtime.calls, { timeoutMs: 60, program: testCase.code });
      assert.equal(runRecord.aborted, true);
    }
  });

  test('time spent before reaching the question still counts against the budget', { timeout: 6000 }, async () => {
    const scenario = async ({ invoke }) => {
      await invoke('probe', { delayMs: 320 });
      await invoke('ask_user_question', QUESTION_ARGS);
      return { output: [{ type: 'text', text: 'unexpected completion' }] };
    };
    const h = createHarness({ program: PRE_QUESTION_PROGRAM, scenario, timeoutMs: 80 });
    const run = h.beginRun();
    const result = await withTimeout(run.promise, 700, 'pre-question budget did not expire before ask_user_question');
    assert.equal(result.isError, true);
    assert.equal(h.userQuestions.calls.length, 0);
    assert.equal(h.probe.started, 1);
    assert.equal(h.probe.completed, 0);
    const { run: runRecord } = assertTargetedCopy(h.runtime.calls, { timeoutMs: 80, program: PRE_QUESTION_PROGRAM });
    assert.equal(runRecord.aborted, true);
    assert.equal(runRecord.abortSource, 'signal');
  });

  test('the remaining budget resumes after the answer and is not reset', { timeout: 8000 }, async (t) => {
    const scenario = async ({ invoke }) => {
      await invoke('probe', { delayMs: 100 });
      const answer = await invoke('ask_user_question', QUESTION_ARGS);
      await invoke('probe', { delayMs: 340 });
      return { output: [{ type: 'text', text: JSON.stringify(answer.answers) }] };
    };
    const h = createHarness({ program: REMAINING_PROGRAM, scenario, timeoutMs: 400 });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    await withTimeout(h.userQuestions.waitForAsk(), 1200, 'remaining: ask_user_question was not invoked');
    await delay(500);
    assert.equal(
      h.userQuestions.calls.some(entry => !entry.settled),
      true,
      'remaining: human wait must still be active past the original 400ms deadline',
    );
    h.userQuestions.answer([{ id: 'q1', selected: ['Continue'] }]);
    const result = await withTimeout(run.promise, 1500, 'remaining: run did not finish after the answer');
    assert.equal(result.isError, true, 'the resumed remaining budget must expire before the second probe finishes');
    assert.equal(h.runtime.calls.runs.length, 1);
    assert.equal(h.userQuestions.calls.length, 1);
    assert.equal(h.probe.started, 2);
    assert.equal(h.probe.completed, 1, 'the post-answer probe must be cut off at the restored remaining budget');
    const { run: runRecord } = assertTargetedCopy(h.runtime.calls, { timeoutMs: 400, program: REMAINING_PROGRAM });
    assert.equal(runRecord.aborted, true);
    assert.equal(runRecord.abortSource, 'signal');
  });

  test('a queued ask behind a slow ordinary tool does not pause the budget', { timeout: 6000 }, async (t) => {
    const program = 'await Promise.all([\n'
      + '  tools.probe({ delayMs: 620 }),\n'
      + '  tools.ask_user_question({ questions: [{ id: "q1", question: "Queued?" }] })\n'
      + ']);\n'
      + 'console.log("unexpected completion");';
    const scenario = async ({ invoke }) => {
      const [probeResult, answer] = await Promise.all([
        invoke('probe', { delayMs: 620 }),
        invoke('ask_user_question', QUESTION_ARGS),
      ]);
      return { output: [{ type: 'text', text: JSON.stringify({ probeResult, answers: answer.answers }) }] };
    };
    const h = createHarness({
      program, scenario, timeoutMs: 350,
      registryConfig: { maxSubCallsPerMinute: 6000, maxParallelSubCalls: 1 },
    });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    // If the queued question erroneously starts (the bug), answer it in 1ms so the
    // slow ordinary tool wrongly completes and the run looks successful.
    void h.userQuestions.waitForAsk().then(() => {
      try { h.userQuestions.answer(ANSWER_VARIANTS[0].answers); } catch { /* already settled */ }
    });
    const result = await withTimeout(run.promise, 1200, 'queued ask: run did not finish');
    assert.equal(result.isError, true, 'the original 350ms budget must win while the ask is still queued');
    assert.equal(h.probe.started, 1);
    assert.equal(h.probe.completed, 0, 'the slow ordinary tool must not finish');
    assert.equal(h.userQuestions.calls.length, 0, 'a queued question must not start after the budget expires');
    const { run: runRecord } = assertTargetedCopy(h.runtime.calls, { timeoutMs: 350, program });
    assert.equal(runRecord.aborted, true);
    assert.equal(runRecord.abortSource, 'signal');
  });

  test('an ask that starts after a queued ordinary tool still waits past the original deadline', { timeout: 8000 }, async (t) => {
    const program = 'await Promise.all([\n'
      + '  tools.probe({ delayMs: 80 }),\n'
      + '  tools.ask_user_question({ questions: [{ id: "q1", question: "After queue?" }] })\n'
      + ']);\n'
      + 'console.log("completed");';
    const scenario = async ({ invoke }) => {
      const [probeResult, answer] = await Promise.all([
        invoke('probe', { delayMs: 80 }),
        invoke('ask_user_question', QUESTION_ARGS),
      ]);
      return { output: [{ type: 'text', text: JSON.stringify({ probeResult, answers: answer.answers }) }] };
    };
    const h = createHarness({
      program, scenario, timeoutMs: 300,
      registryConfig: { maxSubCallsPerMinute: 6000, maxParallelSubCalls: 1 },
    });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    await withTimeout(h.userQuestions.waitForAsk(), 1200, 'queued wait: ask_user_question was not invoked');
    await delay(300);
    assert.equal(
      h.userQuestions.calls.some(entry => !entry.settled),
      true,
      'queued wait: the human wait must remain active past the original deadline after the queue drain',
    );
    h.userQuestions.answer(ANSWER_VARIANTS[0].answers);
    const result = await withTimeout(run.promise, 1500, 'queued wait: run did not finish after the answer');
    const completion = answersOf(result);
    assert.deepEqual(completion.answers, ANSWER_VARIANTS[0].answers);
    assert.equal(completion.probeResult, 'probe:80');
    assert.equal(h.probe.started, 1);
    assert.equal(h.probe.completed, 1, 'the short ordinary tool must finish before the question starts');
    assert.equal(h.userQuestions.calls.length, 1);
    const { run: runRecord } = assertTargetedCopy(h.runtime.calls, { timeoutMs: 300, program });
    assert.equal(runRecord.aborted, false);
  });

  test('a nested approval wait pauses the budget until the human decides', { timeout: 6000 }, async (t) => {
    const program = 'const value = await tools.probe({ delayMs: 1, approvalMs: 200 });\nconsole.log(value);';
    const scenario = async ({ invoke }) => {
      const value = await invoke('probe', { delayMs: 1, approvalMs: 200 });
      return { output: [{ type: 'text', text: String(value) }] };
    };
    const h = createHarness({ program, scenario, timeoutMs: 80 });
    const run = h.beginRun();
    t.after(() => {
      if (!run.controller.signal.aborted) run.controller.abort(new Error('test cleanup'));
    });
    const result = await withTimeout(run.promise, 2000, 'approval wait: run did not finish');
    assert.equal(result.isError, false, 'a human approval wait must not consume the program budget');
    assert.equal(h.probe.started, 1);
    assert.equal(h.probe.completed, 1);
    const { run: runRecord } = assertTargetedCopy(h.runtime.calls, { timeoutMs: 80, program });
    assert.equal(runRecord.aborted, false);

    const native = createHarness({
      program, scenario, timeoutMs: 80, config: { waitForUser: false },
    });
    const nativeRun = native.beginRun();
    t.after(() => {
      if (!nativeRun.controller.signal.aborted) nativeRun.controller.abort(new Error('test cleanup'));
    });
    const timedOut = await withTimeout(nativeRun.promise, 2000, 'approval control: run did not finish');
    assert.equal(timedOut.isError, true, 'without the watcher the approval wait consumes the budget');
    assert.equal(native.probe.started, 1);
    assert.equal(native.probe.completed, 0, 'the control run must be cut off during the approval wait');
    const { run: nativeRecord } = assertNativeRun(native.runtime.calls, { timeoutMs: 80, program });
    assert.equal(nativeRecord.aborted, true);
  });
}
