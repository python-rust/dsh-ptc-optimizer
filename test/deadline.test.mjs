import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BOUNDED_MARK, DEFAULT_APPROVAL_FIELDS, DEFAULT_BLOCKING_FIELDS, DEFAULT_INTERACTIVE_TOOLS,
  MAX_BOUNDED_INTERACTIVE_MS, callsConfirmedInteractiveTool, installBoundedInteractiveDeadline, reliableHostCap,
} from '../lib/deadline.js';
import { SERVICE_ORIGINAL } from '../lib/service-patch.js';

const interactive = ['ask_user_question', 'wait_agent', 'trellis_wait'];

function bindings(extra = {}) {
  const fn = async () => ({});
  return [{
    global: 'tools',
    functions: {
      ask_user_question: fn, wait_agent: fn, trellis_wait: fn, bash: fn, job_output: fn, ...extra,
    },
  }];
}

function createRuntime({ maxMs = 900000, defaultMs = 120000, timeout = true } = {}) {
  const runtime = {
    resolve(request) {
      if (request?.timeoutMs === null) return { ...request, cwd: '/w', timeoutMs: null };
      if (typeof request?.timeoutMs === 'number') return { ...request, cwd: '/w', timeoutMs: request.timeoutMs };
      return { ...request, cwd: '/w', timeoutMs: defaultMs };
    },
  };
  if (timeout) runtime.timeout = { defaultMs, maxMs };
  return runtime;
}

describe('bounded interactive budget policy', () => {
  it('keeps the legacy configuration keys parseable without using them', () => {
    assert.deepEqual([...DEFAULT_INTERACTIVE_TOOLS], ['ask_user_question', 'wait_agent', 'trellis_wait']);
    assert.deepEqual([...DEFAULT_APPROVAL_FIELDS], ['sandbox_permissions']);
    assert.deepEqual([...DEFAULT_BLOCKING_FIELDS], ['timeoutMs', 'wait']);
    assert.equal(MAX_BOUNDED_INTERACTIVE_MS, 600000);
    assert.equal(typeof BOUNDED_MARK, 'symbol');
  });

  it('reads a bounded reliable host cap', () => {
    assert.equal(reliableHostCap({ timeout: { defaultMs: 120000, maxMs: 900000 } }), 600000);
    assert.equal(reliableHostCap({ timeout: { defaultMs: 120000, maxMs: 300000 } }), 300000);
    assert.equal(reliableHostCap({ timeout: { defaultMs: 120000, maxMs: 600000 } }), 600000);
    assert.equal(reliableHostCap({ timeout: () => ({ defaultMs: 120000, maxMs: 300000 }) }), 300000);
    for (const runtime of [
      undefined, {}, { timeout: undefined }, { timeout: null }, { timeout: { maxMs: 0 } },
      { timeout: { maxMs: -1 } }, { timeout: { maxMs: Number.NaN } }, { timeout: { maxMs: Infinity } },
      { timeout: { maxMs: '600000' } }, { timeout: { defaultMs: 120000 } },
    ]) {
      assert.equal(reliableHostCap(runtime), undefined, JSON.stringify(runtime));
    }
    assert.equal(reliableHostCap({ get timeout() { throw new Error('no descriptor'); } }), undefined);
  });
});

describe('callsConfirmedInteractiveTool', () => {
  it('recognizes only a leading direct awaited call statement', () => {
    const cases = [
      'await tools.ask_user_question({ questions: [] })',
      'await tools.ask_user_question({ questions: [] });',
      '  await tools.ask_user_question({ questions: [] })',
      '// note\nawait tools.ask_user_question({ questions: [] })',
      '/* note */ const answers = await tools.ask_user_question({ questions: [] })',
      'const answers = await tools.ask_user_question({ questions: [] })\ninspect(answers)',
      'let pending = await tools.wait_agent({ timeout_ms: 60000 })',
      'var pending = await tools.wait_agent({ timeout_ms: 60000 })',
      'await tools.wait_agent({ timeout_ms: 60000 }).then(() => 1)',
      'await tools.trellis_wait({ subagent_id: "x" })',
      'await tools.ask_user_question({ questions: [] }); await tools.bash({ command: "ls" })',
    ];
    for (const program of cases) {
      assert.equal(callsConfirmedInteractiveTool(program, bindings(), interactive), true, program);
    }
  });

  it('rejects every other statement shape before or in place of the call', () => {
    const cases = [
      'const x = 1; await tools.ask_user_question({ questions: [] })',
      'inspect(1)\nawait tools.ask_user_question({ questions: [] })',
      'return await tools.wait_agent({ timeout_ms: 60000 })',
      'let pending = tools.wait_agent({ timeout_ms: 60000 })',
      'await tools?.ask_user_question?.({ questions: [] })',
      'await tools.ask_user_question?.({ questions: [] })',
      'await tools["ask_user_question"]({ questions: [] })',
      'const [a] = await tools.ask_user_question({ questions: [] })',
      'if (false) await tools.ask_user_question({ questions: [] })',
      'if (false) { await tools.ask_user_question({ questions: [] }) }',
      'while (false) await tools.ask_user_question({ questions: [] })',
      'for (const item of []) await tools.ask_user_question({ questions: [] })',
      'condition ? await tools.ask_user_question({ questions: [] }) : null',
      'try { await tools.ask_user_question({ questions: [] }) } catch {}',
      '(async () => { await tools.ask_user_question({ questions: [] }) })()',
      'function run() { return tools.ask_user_question({ questions: [] }) }',
      'const run = async () => tools.ask_user_question({ questions: [] })',
      'const run = async () =>\n await tools.ask_user_question({ questions: [] })',
      'const ask = tools.ask_user_question; await ask({ questions: [] })',
      'const tools = { ask_user_question: async () => ({}) }; await tools.ask_user_question({ questions: [] })',
      'function run(tools) { return tools.ask_user_question({ questions: [] }) }',
      'const t = tools; await tools.ask_user_question({ questions: [] })',
    ];
    for (const program of cases) {
      assert.equal(callsConfirmedInteractiveTool(program, bindings(), interactive), false, program);
    }
  });

  it('rejects strings, templates, comments and regex literals', () => {
    const cases = [
      'const s = "await tools.ask_user_question({})"',
      'const s = "ask_user_question"; await tools.bash({ command: s })',
      'const t = `tools.ask_user_question(`',
      '`await tools.ask_user_question({})`',
      '// await tools.ask_user_question({})',
      '/* await tools.ask_user_question({}) */',
      'const re = /tools[.]ask_user_question[(]/',
    ];
    for (const program of cases) {
      assert.equal(callsConfirmedInteractiveTool(program, bindings(), interactive), false, program);
    }
  });

  it('rejects non-interactive tools, unbound names and the old field heuristics', () => {
    const cases = [
      'await tools.bash({ command: "ls" })',
      'await tools.bash({ command: "ls", timeoutMs: 600000 })',
      'await tools.bash({ command: "ls", sandbox_permissions: "danger-full-access", justification: "x" })',
      'await tools.job_output({ job_id: "j", wait: true })',
      'timeoutMs: 600000',
      'const x = { timeoutMs: 600000, wait: true, sandbox_permissions: "x" }',
    ];
    for (const program of cases) {
      assert.equal(callsConfirmedInteractiveTool(program, bindings(), interactive), false, program);
    }
    assert.equal(callsConfirmedInteractiveTool('await tools.trellis_wait({ subagent_id: "x" })', bindings({ trellis_wait: undefined }), interactive), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question({})', bindings(), ['bash']), false);
  });

  it('rejects malformed input, missing bindings, and oversized sources', () => {
    assert.equal(callsConfirmedInteractiveTool(undefined, bindings(), interactive), false);
    assert.equal(callsConfirmedInteractiveTool('', bindings(), interactive), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question({})', undefined, interactive), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question({})', bindings(), undefined), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question({})', [{ global: 'tools', functions: {} }], interactive), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question({})', [{ global: 'other', functions: { ask_user_question: async () => ({}) } }], interactive), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question({})', [{ global: 'tools' }], interactive), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question', bindings(), interactive), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question?.({})', bindings(), interactive), false);
    assert.equal(callsConfirmedInteractiveTool('await tools.ask_user_question({})' + ' '.repeat(300000), bindings(), interactive), false);
    assert.equal(callsConfirmedInteractiveTool(' '.repeat(5000) + 'await tools.ask_user_question({})', bindings(), interactive), false);
  });
});

describe('installBoundedInteractiveDeadline', () => {
  it('leaves the resolved spec alone unless the current dispatch claims the resolve', () => {
    const runtime = createRuntime();
    const original = runtime.resolve;
    let claims = 0;
    let records = 0;
    const restore = installBoundedInteractiveDeadline(runtime, {
      tools: interactive,
      claim: () => { claims += 1; return false; },
      record: () => { records += 1; },
    });
    const spec = runtime.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() });
    assert.equal(spec.timeoutMs, 120000);
    assert.equal(claims, 1);
    assert.equal(records, 0);
    restore();
    assert.equal(runtime.resolve, original);
  });

  it('raises only an unset default budget to the bounded host cap and records the returned spec', () => {
    const runtime = createRuntime({ maxMs: 900000 });
    const recorded = [];
    installBoundedInteractiveDeadline(runtime, {
      tools: interactive,
      claim: () => true,
      record: spec => recorded.push(spec),
    });
    const request = { program: 'await tools.ask_user_question({})', bindings: bindings() };
    const spec = runtime.resolve(request);
    assert.equal(spec.timeoutMs, 600000);
    assert.notEqual(spec.timeoutMs, null);
    assert.equal(Object.hasOwn(request, 'timeoutMs'), false);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0], spec, 'the recorded spec is the exact object handed back to the host');
    assert.notEqual(recorded[0], request);
  });

  it('never changes an explicit timeoutMs, including null, and records the returned spec', () => {
    const runtime = createRuntime();
    const recorded = [];
    let claims = 0;
    installBoundedInteractiveDeadline(runtime, {
      tools: interactive,
      claim: () => { claims += 1; return true; },
      record: spec => recorded.push(spec),
    });
    const base = { program: 'await tools.ask_user_question({})', bindings: bindings() };
    for (const explicit of [5000, 900000, 600000, null]) {
      const spec = runtime.resolve({ ...base, timeoutMs: explicit });
      assert.equal(spec.timeoutMs, explicit);
      assert.equal(recorded[recorded.length - 1], spec);
    }
    assert.equal(claims, 4);
  });

  it('uses the reported host cap or leaves the budget alone without a reliable one', () => {
    for (const [options, expected] of [
      [{ maxMs: 300000 }, 300000],
      [{ maxMs: 600000 }, 600000],
      [{ maxMs: 900000 }, 600000],
      [{ timeout: false }, 120000],
      [{ maxMs: 0 }, 120000],
      [{ maxMs: Number.NaN }, 120000],
      [{ maxMs: Infinity }, 120000],
    ]) {
      const runtime = createRuntime(options);
      installBoundedInteractiveDeadline(runtime, { tools: interactive, claim: () => true });
      const spec = runtime.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() });
      assert.equal(spec.timeoutMs, expected, JSON.stringify(options));
    }
    const functionGetter = createRuntime({ timeout: false });
    functionGetter.timeout = () => ({ defaultMs: 120000, maxMs: 300000 });
    installBoundedInteractiveDeadline(functionGetter, { tools: interactive, claim: () => true });
    assert.equal(functionGetter.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 300000);
  });

  it('never lowers a budget already at or above the cap', () => {
    const runtime = createRuntime({ defaultMs: 700000, maxMs: 900000 });
    installBoundedInteractiveDeadline(runtime, { tools: interactive, claim: () => true });
    assert.equal(runtime.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 700000);
  });

  it('leaves absent or non-matching calls unchanged', () => {
    const runtime = createRuntime();
    installBoundedInteractiveDeadline(runtime, { tools: ['bash'], claim: () => true });
    assert.equal(runtime.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 120000);
    assert.equal(runtime.resolve({ program: 'await tools.bash({ command: "ls" })', bindings: bindings() }).timeoutMs, 600000);
    assert.equal(runtime.resolve({ program: 'await tools.bash({})', bindings: [] }).timeoutMs, 120000);
    assert.equal(runtime.resolve({ program: 'await tools.bash({})' }).timeoutMs, 120000);
    assert.equal(runtime.resolve({ bindings: bindings() }).timeoutMs, 120000);
  });

  it('leaves the host spec untouched when analysis or recording throws', () => {
    const runtime = {
      timeout: { defaultMs: 120000, maxMs: 900000 },
      resolve() { return { cwd: '/w', timeoutMs: 120000 }; },
    };
    const request = {
      timeoutMs: undefined,
      get program() { throw new Error('source unavailable'); },
      bindings: bindings(),
    };
    let seen;
    installBoundedInteractiveDeadline(runtime, {
      tools: interactive,
      claim: () => true,
      record: (spec) => { seen = spec; throw new Error('context gone'); },
    });
    const spec = runtime.resolve(request);
    assert.equal(spec.timeoutMs, 120000);
    assert.equal(seen, spec);

    const throwingClaim = createRuntime();
    installBoundedInteractiveDeadline(throwingClaim, { tools: interactive, claim: () => { throw new Error('no dispatch'); } });
    assert.equal(throwingClaim.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 120000);
  });

  it('tolerates non-object specs', () => {
    const odd = { resolve() { return null; } };
    let claims = 0;
    let records = 0;
    installBoundedInteractiveDeadline(odd, {
      tools: interactive,
      claim: () => { claims += 1; return true; },
      record: () => { records += 1; },
    });
    assert.equal(odd.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }), null);
    assert.equal(claims, 1);
    assert.equal(records, 1);
  });

  it('patches the provider behind a proxy and restores only as the live owner', () => {
    const provider = createRuntime();
    const original = provider.resolve;
    const proxy = { [SERVICE_ORIGINAL]: provider, get timeout() { return provider.timeout; } };
    const first = installBoundedInteractiveDeadline(proxy, { tools: ['bash'], claim: () => true });
    assert.notEqual(provider.resolve, original);
    const wrapper = provider.resolve;
    assert.equal(wrapper[BOUNDED_MARK]?.owner !== undefined, true);
    const second = installBoundedInteractiveDeadline(proxy, { tools: ['ask_user_question'], claim: () => true });
    assert.equal(provider.resolve, wrapper, 'a second install must not stack');
    assert.equal(provider.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 600000);
    first();
    assert.equal(provider.resolve, wrapper, 'a disposed earlier instance must not undo the live patch');
    second();
    assert.equal(provider.resolve, original);
    assert.equal(installBoundedInteractiveDeadline(undefined), undefined);
    assert.equal(installBoundedInteractiveDeadline({}), undefined);
    assert.equal(installBoundedInteractiveDeadline({ resolve: 'not a function' }), undefined);
  });

  it('does not overwrite a resolve replaced by another wrapper later', () => {
    const runtime = createRuntime();
    const restore = installBoundedInteractiveDeadline(runtime, { tools: interactive, claim: () => true });
    const other = function otherResolve() { return { timeoutMs: 1 }; };
    runtime.resolve = other;
    restore();
    assert.equal(runtime.resolve, other);
  });

  it('forwards the receiver to the original resolve', () => {
    const calls = [];
    const runtime = {
      timeout: { defaultMs: 120000, maxMs: 900000 },
      marker: 'provider',
      resolve(request) { calls.push(this); return { ...request, cwd: '/w', timeoutMs: 120000 }; },
    };
    installBoundedInteractiveDeadline(runtime, { tools: interactive, claim: () => true });
    runtime.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() });
    assert.deepEqual(calls, [runtime]);
  });

  it('passes the request and provider to claim and records claims without a budget raise', () => {
    const runtime = createRuntime({ maxMs: 900000 });
    const request = { program: 'await tools.ask_user_question({})', bindings: bindings() };
    const recorded = [];
    let claimedRequest;
    let claimedProvider;
    const restore = installBoundedInteractiveDeadline(runtime, {
      tools: interactive,
      claim: (seen, provider) => {
        claimedRequest = seen;
        claimedProvider = provider;
        return { bound: false };
      },
      record: spec => recorded.push(spec),
    });
    const spec = runtime.resolve(request);
    assert.equal(claimedRequest, request);
    assert.equal(claimedProvider, runtime);
    assert.equal(spec.timeoutMs, 120000);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0], spec);
    restore();
  });

  it('raises only when a claimed object allows a boundary and skips falsy claim outcomes', () => {
    const allowed = createRuntime({ maxMs: 900000 });
    installBoundedInteractiveDeadline(allowed, {
      tools: interactive,
      claim: () => ({ bound: true }),
    });
    assert.equal(allowed.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 600000);

    for (const outcome of [undefined, null, false, 0, '']) {
      const runtime = createRuntime({ maxMs: 900000 });
      let records = 0;
      installBoundedInteractiveDeadline(runtime, {
        tools: interactive,
        claim: () => outcome,
        record: () => { records += 1; },
      });
      assert.equal(runtime.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 120000);
      assert.equal(records, 0, JSON.stringify(outcome));
    }
  });

  it('uses the tools named by the claim outcome instead of the install-time list', () => {
    const runtime = createRuntime({ maxMs: 900000 });
    const restore = installBoundedInteractiveDeadline(runtime, {
      tools: ['bash'],
      claim: () => ({ bound: true, tools: ['ask_user_question'] }),
    });
    assert.equal(runtime.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 600000);
    assert.equal(runtime.resolve({ program: 'await tools.bash({})', bindings: bindings() }).timeoutMs, 120000);
    restore();

    const disabled = createRuntime({ maxMs: 900000 });
    installBoundedInteractiveDeadline(disabled, {
      tools: interactive,
      claim: () => ({ bound: true, tools: [] }),
    });
    assert.equal(disabled.resolve({ program: 'await tools.ask_user_question({})', bindings: bindings() }).timeoutMs, 120000);
  });

  it('keeps a captured wrapper inert after restore while a new owner patches again', () => {
    const runtime = createRuntime({ maxMs: 900000 });
    const original = runtime.resolve;
    const restore = installBoundedInteractiveDeadline(runtime, { tools: interactive, claim: () => true });
    const oldWrapper = runtime.resolve;
    restore();
    assert.equal(runtime.resolve, original);
    const second = installBoundedInteractiveDeadline(runtime, { tools: interactive, claim: () => true });
    const request = { program: 'await tools.ask_user_question({})', bindings: bindings() };
    assert.equal(oldWrapper(request).timeoutMs, 120000, 'a captured old wrapper must not act as the live patch');
    assert.equal(runtime.resolve(request).timeoutMs, 600000);
    second();
  });
});
