/**
 * Real-host, two-layer regression tests for dsh-ptc-optimizer.
 *
 * These tests use the installed official DSH 0.4 host packages through the
 * optional DSH_INSTALL_DIR anchor:
 *   - @deepseek-ai/dsh-tool-registry-ptc: PtcToolRegistry
 *   - @deepseek-ai/dsh-tools/pipeline: ToolExecutionPipeline
 *   - @deepseek-ai/dsh-tools: defineTool
 *
 * Only the Cordis event context and the PTC runtime are simulated. The context
 * implements the minimal event surface (including synchronous tools/result
 * delivery) and the runtime is a side-effect-free in-memory program driver:
 * no worker, real environment, network, or filesystem state is touched.
 *
 * Run with the application's built-in Node (from the plugin directory):
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/host-pipeline.test.mjs
 * When DSH_INSTALL_DIR is unset or the official packages cannot be resolved,
 * the host tests are skipped instead of failing the ordinary Node test suite.
 * Once the packages resolve, import errors and unexpected exports fail the suite;
 * they are never converted into a skip.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { apply } from '../lib/index.js';
import { diagnoseFailure } from '../lib/advice.js';
import { renderDiagnostic, parseDiagnosticBlock } from '../lib/diagnostics.js';
import { installRuntime } from '../lib/runtime.js';

test('plugin public entrypoints remain callable', () => {
  assert.equal(typeof apply, 'function');
  assert.equal(typeof diagnoseFailure, 'function');
  assert.equal(typeof renderDiagnostic, 'function');
  assert.equal(typeof parseDiagnosticBlock, 'function');
  assert.equal(typeof installRuntime, 'function');
});

async function loadHost() {
  const installDir = process.env.DSH_INSTALL_DIR;
  if (typeof installDir !== 'string' || installDir.trim() === '') {
    return { skip: 'DSH_INSTALL_DIR is not set; installed DSH 0.4 host packages are unavailable' };
  }
  let entries;
  try {
    const resolver = createRequire(join(installDir, 'package.json'));
    entries = {
      manifest: resolver.resolve('@deepseek-ai/dsh-tools/package.json'),
      tools: resolver.resolve('@deepseek-ai/dsh-tools'),
      pipeline: resolver.resolve('@deepseek-ai/dsh-tools/pipeline'),
      ptc: resolver.resolve('@deepseek-ai/dsh-tool-registry-ptc'),
    };
  } catch (error) {
    return { skip: 'installed DSH 0.4 host packages could not be resolved: ' + (error?.message ?? String(error)) };
  }
  try {
    const manifest = JSON.parse(readFileSync(entries.manifest, 'utf8'));
    const [tools, pipeline, ptc] = await Promise.all([
      import(pathToFileURL(entries.tools).href),
      import(pathToFileURL(entries.pipeline).href),
      import(pathToFileURL(entries.ptc).href),
    ]);
    if (typeof tools.defineTool !== 'function'
      || typeof pipeline.ToolExecutionPipeline !== 'function'
      || typeof ptc.PtcToolRegistry !== 'function') {
      throw new Error('resolved DSH host packages do not export defineTool/ToolExecutionPipeline/PtcToolRegistry');
    }
    return {
      version: manifest.version,
      defineTool: tools.defineTool,
      ToolExecutionPipeline: pipeline.ToolExecutionPipeline,
      PtcToolRegistry: ptc.PtcToolRegistry,
    };
  } catch (error) {
    return { failure: 'resolved DSH host packages failed to load: ' + (error?.message ?? String(error)) };
  }
}

const host = await loadHost();

if (host.skip !== undefined) {
  test('real DSH host pipeline regression suite', { skip: host.skip }, () => {});
} else if (host.failure !== undefined) {
  test('real DSH host pipeline regression suite', () => {
    assert.fail(host.failure);
  });
} else {
  const { defineTool, ToolExecutionPipeline, PtcToolRegistry, version } = host;

  const POLICY_CONFLICT = 'persistent PTC: release the retained environment before changing its sandbox policy';

  // Real defineTool definitions; argument validation is compiled by the host.
  const echo = defineTool({
    name: 'echo',
    description: 'Echo one string.',
    parameters: { text: { type: 'string', required: true } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      return args.text;
    },
  });

  const SUCCESS_CODE = 'const r = await tools.echo({ text: "ok" });\nconsole.log("echo:" + r);';
  const CATCH_CODE = 'try {\n  await tools.echo({});\n} catch (error) {\n  console.log(JSON.stringify({ name: error.name, message: error.message, toolName: error.toolName }));\n}';
  const RETRY_CODE = 'let first;\ntry {\n  await tools.echo({});\n} catch (error) {\n  first = error.message;\n}\nconsole.log(JSON.stringify({ first, second: await tools.echo({ text: "ok" }) }));';
  const UNCAUGHT_CODE = 'await tools.echo({});';
  const AMBIGUOUS_CODE = 'try {\n  await tools.echo({});\n} catch (error) {}\nawait tools.echo({});';
  const UNRELATED_CODE = 'throw new Error("unrelated boom");';
  const RECOVERY_CODE = 'return "recovered";';
  const SYNTAX_CANDIDATE_CODE = ['const lines = [', '  "first"', '  "second"', '];'].join('\n');

  const programs = new Map([
    [SUCCESS_CODE, async ({ invoke }) => {
      const value = await invoke('echo', { text: 'ok' });
      return { output: [{ type: 'text', text: 'echo:' + value }] };
    }],
    [CATCH_CODE, async ({ invoke }) => {
      try {
        await invoke('echo', {});
      } catch (error) {
        return { output: [{ type: 'text', text: JSON.stringify({ name: error.name, message: error.message, toolName: error.toolName }) }] };
      }
      return { output: [{ type: 'text', text: 'expected validation failure did not occur' }] };
    }],
    [RETRY_CODE, async ({ invoke }) => {
      let first;
      try {
        await invoke('echo', {});
      } catch (error) {
        first = error.message;
      }
      const second = await invoke('echo', { text: 'ok' });
      return { output: [{ type: 'text', text: JSON.stringify({ first, second }) }] };
    }],
    [UNCAUGHT_CODE, async ({ invoke }) => {
      await invoke('echo', {});
      return { output: [] };
    }],
    [AMBIGUOUS_CODE, async ({ invoke }) => {
      try {
        await invoke('echo', {});
      } catch (error) {
        // The first failure is handled; the second identical one escapes.
      }
      await invoke('echo', {});
      return { output: [] };
    }],
    [UNRELATED_CODE, async () => {
      throw new Error('unrelated boom');
    }],
    [SYNTAX_CANDIDATE_CODE, async () => ({
      output: [],
      error: { kind: 'exception', message: 'Expression expected' },
    })],
    [RECOVERY_CODE, async ({ calls }) => {
      if (calls.run === 1) {
        const conflict = new Error(POLICY_CONFLICT);
        conflict.code = 'PTC_RUNTIME_CONFLICT';
        return { reject: conflict };
      }
      return { output: [{ type: 'text', text: 'recovered' }] };
    }],
  ]);

  function makeRuntime({ retainsState = false, sandboxMode } = {}) {
    const calls = { resolve: 0, run: 0, release: 0, invocations: [], releasedOwners: [] };
    const runtime = {
      language: 'typescript',
      isolation: 'in-memory-test',
      programFormat: 'function-body',
      retainsState,
      get timeout() { return { defaultMs: 60000, maxMs: 600000 }; },
      get sandboxMode() { return sandboxMode; },
      get executionInstructions() { return ''; },
      resolve(request) {
        calls.resolve += 1;
        return { ...request, cwd: request.cwd ?? '/virtual/ptc-workspace', timeoutMs: request.timeoutMs ?? 60000 };
      },
      async run(spec) {
        calls.run += 1;
        const scenario = programs.get(spec.program);
        if (scenario === undefined) {
          return { output: [], error: { kind: 'exception', message: 'test runtime has no scenario for this program' } };
        }
        const namespace = spec.bindings.find(binding => binding.global === 'tools');
        const functions = namespace?.functions ?? {};
        const descriptor = namespace?.errorClass ?? { name: 'ToolCallError', memberNameProperty: 'toolName' };
        class ToolCallError extends Error {
          constructor(memberName, message) {
            super(message);
            Object.defineProperty(this, 'name', { value: descriptor.name, configurable: true, writable: true });
            Object.defineProperty(this, descriptor.memberNameProperty, { value: memberName, enumerable: true, configurable: true, writable: true });
          }
        }
        const invoke = async (name, args) => {
          calls.invocations.push({ name, args });
          try {
            return await functions[name](args);
          } catch (error) {
            throw new ToolCallError(name, error instanceof Error ? error.message : String(error));
          }
        };
        async function dispatchSimulatedWorkerProgram() {
          return await scenario({ invoke, calls, spec });
        }
        // This in-memory scenario shares the main process's call stack, unlike a real
        // PTC worker. Plugin wrappers around runtime.run (recovery/question-wait) are
        // necessarily main-process frames and can never appear in a worker's error
        // stack. Trim at the simulated worker's dispatch function so both baseline and
        // plugin results carry only worker frames; messages and projections stay intact.
        const trimToWorkerStack = (error) => {
          if (!(error instanceof Error) || typeof error.stack !== 'string') return error;
          const lines = error.stack.split('\n');
          const boundary = lines.findIndex(line => line.includes('dispatchSimulatedWorkerProgram'));
          if (boundary !== -1) error.stack = lines.slice(0, boundary + 1).join('\n');
          return error;
        };
        let outcome;
        try {
          outcome = await dispatchSimulatedWorkerProgram();
        } catch (error) {
          if (error instanceof Error) {
            trimToWorkerStack(error);
            return { output: [], error: { kind: 'exception', message: error.stack ?? error.message } };
          }
          return { output: [], error: { kind: 'exception', message: String(error) } };
        }
        if (outcome !== null && typeof outcome === 'object' && 'reject' in outcome) throw trimToWorkerStack(outcome.reject);
        return { output: [], ...outcome };
      },
      async release(owner) {
        calls.release += 1;
        calls.releasedOwners.push(owner);
      },
    };
    return { runtime, calls };
  }

  function createContext(runtime, { workingDirectory = false, sandboxPolicy, subagents } = {}) {
    const listeners = new Map();
    const services = new Map([['ptcRuntime', runtime]]);
    if (workingDirectory) services.set('workingDirectory', { ensure: async () => '/virtual/ptc-workspace' });
    if (sandboxPolicy !== undefined) services.set('sandboxPolicy', sandboxPolicy);
    if (subagents !== undefined) services.set('subagents', subagents);
    const observed = { postDecisions: [], warnings: [] };
    const activeHooks = event => (listeners.get(event) ?? []).filter(hook => !hook.removed);
    const on = (event, listener, options) => {
      const hook = { listener, removed: false };
      const hooks = listeners.get(event) ?? [];
      if (options === true || (options !== null && typeof options === 'object' && options.prepend === true)) hooks.unshift(hook);
      else hooks.push(hook);
      listeners.set(event, hooks);
      return () => {
        if (hook.removed) return false;
        hook.removed = true;
        return true;
      };
    };
    const ctx = {
      logger: {
        warn: (...args) => observed.warnings.push(args.map(String).join(' ')),
        info: () => {},
        debug: () => {},
        error: (...args) => observed.warnings.push(args.map(String).join(' ')),
      },
      on,
      effect: (callback) => {
        let dispose;
        try {
          const result = callback();
          if (typeof result === 'function') dispose = result;
        } catch (error) {
          observed.warnings.push('test effect failed: ' + String(error));
        }
        return () => {
          try { return dispose?.(); } catch { return undefined; }
        };
      },
      get: name => services.get(name),
      tools: {
        checkGuards: () => undefined,
        get: () => undefined,
        getAll: () => [],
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
        const decision = dispatch();
        if (event !== 'tools/post-execute') return decision;
        // Record the final decision of the real pipeline regardless of listener order.
        return Promise.resolve(decision).then((value) => {
          observed.postDecisions.push({ exec: listenerArgs[0], result: listenerArgs[1], decision: value });
          return value;
        });
      },
    };
    return { ctx, observed };
  }

  async function runScenario({
    code,
    installPlugin = true,
    config,
    downstream,
    agent = false,
    retainsState = false,
    extraArgs,
    sandboxPolicy,
    runtimeSandboxMode,
    tools = [],
    subagents,
    registryConfig,
  }) {
    const { runtime, calls } = makeRuntime({ retainsState, sandboxMode: runtimeSandboxMode });
    const { ctx, observed } = createContext(runtime, { workingDirectory: agent, sandboxPolicy, subagents });
    const results = [];
    ctx.on('tools/result', (exec, result) => {
      results.push({ parent: exec.parent, exec, result });
    });
    let agentObject;
    if (agent) {
      agentObject = {
        session: { id: 'host-pipeline-session', append: () => ({ seq: 1 }) },
        ctx,
      };
    }
    if (installPlugin) apply(ctx, config);
    if (downstream !== undefined) ctx.on('tools/post-execute', downstream);
    const registry = new PtcToolRegistry(ctx, {
      name: 'run_code',
      runtime,
      config: { maxSubCallsPerMinute: 120, maxParallelSubCalls: 4, ...(registryConfig ?? {}) },
    });
    registry.register(echo);
    for (const tool of tools) registry.register(tool);
    const pipeline = new ToolExecutionPipeline(ctx, {
      get: name => (name === 'run_code' ? registry.get(name) : undefined),
    });
    const args = { code, description: 'integration test', ...(extraArgs ?? {}) };
    const preparation = await pipeline.prepare({
      callId: 'call-root',
      name: 'run_code',
      arguments: args,
      signal: new AbortController().signal,
      ...(agentObject === undefined ? {} : { agent: agentObject }),
    });
    let result;
    if (preparation.kind === 'dispatch') {
      const outcome = await pipeline.dispatch(preparation.exec);
      result = await pipeline.complete(preparation.exec, outcome);
    } else {
      result = await pipeline.complete(preparation.exec, preparation);
    }
    return { result, exec: preparation.exec, calls, results, observed, agent: agentObject, args };
  }

  const childResults = run => run.results.filter(entry => entry.parent !== undefined).map(entry => entry.result);
  const rootDecision = run => run.observed.postDecisions.find(entry => entry.exec.parent === undefined)?.decision;
  const childDecisions = run => run.observed.postDecisions.filter(entry => entry.exec.parent !== undefined).map(entry => entry.decision);
  // Both runs originate from the same source line; worker-boundary trimming removes
  // host-only frames so the remaining worker error.message stacks stay comparable.
  async function runPair(code, options = {}) {
    const runs = [];
    for (const installPlugin of [false, true]) {
      runs.push(await runScenario({ ...options, code, installPlugin }));
    }
    return { baseline: runs[0], plugin: runs[1] };
  }
  const assertChildDecisionsUntouched = (run) => {
    for (const decision of childDecisions(run)) assert.deepEqual(decision, { kind: 'accept' });
  };
  const assertChildrenEqual = (baseline, run) => {
    assert.deepEqual(childResults(run), childResults(baseline));
    for (const child of childResults(run)) assert.equal(parseDiagnosticBlock(child.content), undefined);
  };

  test('host modules are the installed official DSH registry and pipeline', async () => {
    assert.match(version, /^0\.4\./);
    const baseline = await runScenario({ code: SUCCESS_CODE, installPlugin: false });
    assert.equal(baseline.result.isError, false);
    assert.equal(baseline.result.content[0].text, 'echo:ok');
    const catchRun = await runScenario({ code: CATCH_CODE, installPlugin: false });
    assert.equal(catchRun.result.isError, false);
    const caught = JSON.parse(catchRun.result.content[0].text);
    assert.equal(caught.name, 'ToolCallError');
    assert.equal(caught.toolName, 'echo');
    assert.match(caught.message, /^invalid arguments: /);
  });

  test('normal success, caught error.message, and retry success are unchanged with the plugin', async () => {
    for (const [label, code] of [['success', SUCCESS_CODE], ['catch', CATCH_CODE], ['retry', RETRY_CODE]]) {
      const { baseline, plugin } = await runPair(code);
      assert.deepEqual(plugin.result, baseline.result, label + ': successful results must be identical');
      assert.equal(plugin.result.isError, false, label + ': success flag');
      assert.equal(parseDiagnosticBlock(plugin.result.content), undefined, label + ': no failure marker on success');
      assert.deepEqual(rootDecision(plugin), { kind: 'accept' }, label + ': success decision untouched');
      assertChildDecisionsUntouched(plugin);
      assertChildrenEqual(baseline, plugin);
      if (label === 'catch') {
        const caught = JSON.parse(plugin.result.content[0].text);
        assert.equal(caught.message, JSON.parse(baseline.result.content[0].text).message);
      }
      if (label === 'retry') {
        const retried = JSON.parse(plugin.result.content[0].text);
        assert.equal(retried.first, JSON.parse(baseline.result.content[0].text).first);
        assert.equal(typeof retried.first, 'string');
        assert.equal(retried.second, 'ok');
      }
    }
  });

  test('uncaught direct ToolCallError leaves the child unchanged and appends one outer marker', async () => {
    const { baseline, plugin } = await runPair(UNCAUGHT_CODE);
    assert.equal(baseline.result.isError, true);
    assert.equal(plugin.result.isError, true);
    assert.equal(plugin.result.error.message, baseline.result.error.message);
    assert.deepEqual(plugin.result.error.info, baseline.result.error.info);
    assert.match(
      plugin.result.error.message,
      /^code run failed \(exception\): ToolCallError: invalid arguments: missing required property "text"/,
    );
    assert.match(plugin.result.error.message, /at invoke \(/);
    assert.match(plugin.result.error.message, /dispatchSimulatedWorkerProgram/);
    assert.doesNotMatch(plugin.result.error.message, /runWith(?:Recovery|QuestionWait)|runtime-scope\.js/);
    assert.deepEqual(plugin.result.content.slice(0, -1), baseline.result.content);
    assert.equal(plugin.result.content.length, baseline.result.content.length + 1);
    assert.deepEqual(parseDiagnosticBlock(plugin.result.content), { category: 'arguments', action: 'suggested' });
    assert.deepEqual(plugin.result.additionalContexts, baseline.result.additionalContexts);
    assert.equal(parseDiagnosticBlock(baseline.result.content), undefined);
    assertChildDecisionsUntouched(plugin);
    assertChildrenEqual(baseline, plugin);
    assert.equal(rootDecision(plugin).kind, 'accept');
    assert.equal(rootDecision(plugin).value, undefined);
    assert.deepEqual(rootDecision(plugin).content, plugin.result.content);
  });

  test('ambiguous repeated subcall failures do not transfer a diagnostic', async () => {
    const { baseline, plugin } = await runPair(AMBIGUOUS_CODE);
    assert.equal(plugin.result.isError, true);
    assert.deepEqual(plugin.result, baseline.result);
    assert.equal(parseDiagnosticBlock(plugin.result.content), undefined);
    assert.deepEqual(rootDecision(plugin), { kind: 'accept' });
    assertChildDecisionsUntouched(plugin);
    assertChildrenEqual(baseline, plugin);
    assert.equal(childResults(plugin).length, 2);
  });

  test('unrelated program exceptions are left untouched', async () => {
    const { baseline, plugin } = await runPair(UNRELATED_CODE);
    assert.equal(plugin.result.isError, true);
    assert.deepEqual(plugin.result, baseline.result);
    assert.equal(parseDiagnosticBlock(plugin.result.content), undefined);
    assert.deepEqual(rootDecision(plugin), { kind: 'accept' });
    assert.equal(childResults(plugin).length, 0);
  });

  test('downstream content replacement and block decisions are authoritative', async () => {
    const { baseline } = await runPair(UNCAUGHT_CODE);
    const redacted = [{ type: 'text', text: 'REDACTED by policy' }];
    const replaceRun = await runScenario({
      code: UNCAUGHT_CODE,
      installPlugin: true,
      downstream: async (exec, result, next) => {
        const decision = await next();
        if (exec.parent === undefined && decision.kind === 'accept') return { kind: 'accept', content: redacted };
        return decision;
      },
    });
    assert.deepEqual(replaceRun.result.content, redacted);
    assert.equal(parseDiagnosticBlock(replaceRun.result.content), undefined);
    assert.equal(replaceRun.result.isError, true);
    assert.equal(replaceRun.result.error.message.split('\n')[0], baseline.result.error.message.split('\n')[0]);
    assert.doesNotMatch(replaceRun.result.error.message, /\[ptc-diag/);
    assert.deepEqual(rootDecision(replaceRun), { kind: 'accept', content: redacted });
    const block = { kind: 'block', feedback: [{ type: 'text', text: 'POLICY BLOCK' }] };
    const blockRun = await runScenario({
      code: UNCAUGHT_CODE,
      installPlugin: true,
      downstream: async (exec, result, next) => {
        const decision = await next();
        if (exec.parent === undefined && decision.kind === 'accept') return block;
        return decision;
      },
    });
    assert.equal(blockRun.result.isError, true);
    assert.deepEqual(blockRun.result.content, block.feedback);
    assert.equal(parseDiagnosticBlock(blockRun.result.content), undefined);
    assert.equal(blockRun.result.error.message, 'POLICY BLOCK');
    assert.deepEqual(rootDecision(blockRun), block);
  });

  test('the optional official validator still offers arguments/candidate without execution', async () => {
    const args = { code: 'return 1;', description: 'candidate test', timeoutMs: '5000' };
    const { baseline, plugin } = await runPair(args.code, { extraArgs: { description: args.description, timeoutMs: args.timeoutMs } });
    assert.equal(baseline.result.isError, true);
    assert.equal(plugin.result.isError, true);
    assert.equal(plugin.result.error.message, baseline.result.error.message);
    assert.deepEqual(plugin.result.error.info, baseline.result.error.info);
    assert.deepEqual(plugin.result.content.slice(0, -1), baseline.result.content);
    assert.deepEqual(parseDiagnosticBlock(plugin.result.content), { category: 'arguments', action: 'candidate' });
    assert.equal(plugin.calls.run, 0, 'a shadow candidate must never execute the program');
    assert.deepEqual(plugin.exec.arguments, { code: args.code, description: args.description, timeoutMs: '5000' });
    assert.equal(rootDecision(plugin).kind, 'accept');
    assert.equal(rootDecision(plugin).value, undefined);
  });

  test('reparsed syntax/candidate keeps the program and adds one marker', async () => {
    const { baseline, plugin } = await runPair(SYNTAX_CANDIDATE_CODE);
    assert.equal(baseline.result.isError, true);
    assert.equal(plugin.result.isError, true);
    assert.equal(plugin.result.error.message, baseline.result.error.message);
    assert.deepEqual(plugin.result.error.info, baseline.result.error.info);
    assert.deepEqual(plugin.result.content.slice(0, -1), baseline.result.content);
    assert.deepEqual(parseDiagnosticBlock(plugin.result.content), { category: 'syntax', action: 'candidate' });
    assert.equal(plugin.exec.arguments.code, SYNTAX_CANDIDATE_CODE);
    assert.equal(plugin.calls.run, 1);
    assert.deepEqual(plugin.calls.invocations, []);
    assert.equal(rootDecision(plugin).kind, 'accept');
    assert.equal(rootDecision(plugin).value, undefined);
  });

  test('explicit recoveryEnvironment keeps the runtime/recovered notice on success', async () => {
    const recovered = await runScenario({
      code: RECOVERY_CODE,
      installPlugin: true,
      config: { recoverEnvironment: true },
      agent: true,
      retainsState: true,
    });
    assert.equal(recovered.result.isError, false);
    assert.equal(recovered.result.error, undefined);
    assert.equal(recovered.calls.run, 2);
    assert.equal(recovered.calls.release, 1);
    assert.equal(recovered.calls.releasedOwners.length, 1);
    assert.equal(recovered.calls.releasedOwners[0], recovered.agent);
    assert.equal(recovered.result.content.length, 2);
    assert.equal(recovered.result.content[0].text, 'recovered');
    assert.deepEqual(parseDiagnosticBlock(recovered.result.content), { category: 'runtime', action: 'recovered' });
    assert.equal(rootDecision(recovered).kind, 'accept');
    assert.equal(rootDecision(recovered).value, undefined);
    assert.deepEqual(rootDecision(recovered).content, recovered.result.content);

    const disabled = await runScenario({
      code: RECOVERY_CODE,
      installPlugin: true,
      agent: true,
      retainsState: true,
    });
    assert.equal(disabled.result.isError, true);
    assert.equal(disabled.calls.run, 1);
    assert.equal(disabled.calls.release, 0);
    assert.notEqual(parseDiagnosticBlock(disabled.result.content)?.action, 'recovered');
  });
  test('full-access guard removes escalation fields before the real pipeline dispatches', async () => {
    const { runtime } = makeRuntime();
    const { ctx } = createContext(runtime, { sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) } });
    apply(ctx, { waitForUser: false });
    const seen = [];
    const probe = defineTool({
      name: 'probe',
      description: 'Record the arguments it receives.',
      parameters: {
        command: { type: 'string', required: true },
        sandbox_permissions: { type: 'string' },
        justification: { type: 'string' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        seen.push(args);
        return Object.keys(args).sort().join(',');
      },
    });
    const pipeline = new ToolExecutionPipeline(ctx, { get: name => (name === 'probe' ? probe : undefined) });
    const preparation = await pipeline.prepare({
      callId: 'probe-call',
      name: 'probe',
      arguments: { command: 'ls', sandbox_permissions: 'workspace-write', justification: '' },
      signal: new AbortController().signal,
    });
    assert.equal(preparation.kind, 'dispatch');
    assert.deepEqual(preparation.exec.arguments, { command: 'ls' });
    const outcome = await pipeline.dispatch(preparation.exec);
    const result = await pipeline.complete(preparation.exec, outcome);
    assert.equal(result.isError, false);
    assert.deepEqual(seen, [{ command: 'ls' }]);
  });
  test('full-access guard prevents the blank-justification rejection for run_code itself', async () => {
    const sandboxPolicy = { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: '/virtual/ptc-workspace' }) };
    const extraArgs = { sandbox_permissions: 'workspace-write', justification: '' };
    const baseline = await runScenario({
      code: SUCCESS_CODE,
      installPlugin: false,
      sandboxPolicy,
      runtimeSandboxMode: 'danger-full-access',
      extraArgs,
    });
    assert.equal(baseline.result.isError, true);
    assert.match(baseline.result.error.message, /invalid justification: expected a non-empty sentence/);

    const guarded = await runScenario({
      code: SUCCESS_CODE,
      installPlugin: true,
      sandboxPolicy,
      runtimeSandboxMode: 'danger-full-access',
      extraArgs,
    });
    assert.equal(guarded.result.isError, false);
    assert.equal(guarded.result.content[0].text, 'echo:ok');
    assert.deepEqual(guarded.exec.arguments, { code: SUCCESS_CODE, description: 'integration test' });
  });
  test('wait_agent retries past its timeout and pauses the run_code budget while a subagent is live', async () => {
    const makeWaitAgent = () => {
      const calls = [];
      const tool = defineTool({
        name: 'wait_agent',
        description: 'Wait for next-step input in this integration test.',
        parameters: { timeout_ms: { type: 'integer' } },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: { timedOut: { type: 'boolean', required: true } },
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args, exec) {
          calls.push({ args, agent: exec.agent, parent: exec.parent });
          await new Promise(resolve => setTimeout(resolve, 60));
          return { timedOut: calls.length < 3 };
        },
      });
      return { tool, calls };
    };
    const subagents = {
      capacityOf: caller => ({ running: 1, limit: 16 }),
      rootOf: caller => caller,
    };
    const code = 'const result = await tools.wait_agent({ timeout_ms: 100 });\n'
      + 'console.log(JSON.stringify(result));';
    programs.set(code, async ({ invoke }) => {
      const result = await invoke('wait_agent', { timeout_ms: 100 });
      return { output: [{ type: 'text', text: JSON.stringify(result.value) }] };
    });
    const first = makeWaitAgent();
    const run = await runScenario({
      code, installPlugin: true, agent: true, extraArgs: { timeoutMs: 100 },
      tools: [first.tool], subagents, registryConfig: { maxSubCallsPerMinute: 6000 },
    });
    assert.equal(run.result.isError, false, JSON.stringify(run.result.error));
    assert.equal(run.result.content[0].text, '{"timedOut":false}');
    assert.equal(first.calls.length, 3, 'a live subagent lets the official wait be re-entered after each timeout');
    assert.equal(first.calls.every(call => call.parent !== undefined), true);
    assert.equal(first.calls.every(call => call.agent === run.agent), true, 'the child call carries the live calling agent');
    assert.equal(parseDiagnosticBlock(run.result.content), undefined);

    const second = makeWaitAgent();
    const native = await runScenario({
      code, installPlugin: true, agent: true, extraArgs: { timeoutMs: 100 },
      tools: [second.tool], subagents, registryConfig: { maxSubCallsPerMinute: 6000 },
      config: { waitForUser: false },
    });
    assert.equal(native.result.isError, false, JSON.stringify(native.result.error));
    assert.equal(native.result.content[0].text, '{"timedOut":true}');
    assert.equal(second.calls.length, 1, 'waitForUser false keeps the official timeout');
  });
}
