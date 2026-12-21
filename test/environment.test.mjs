import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RECOVERY_MARK, installRetainedEnvironmentRecovery, isPolicyConflict } from '../lib/environment.js';
import { SERVICE_ORIGINAL } from '../lib/service-patch.js';

const POLICY_MESSAGE = 'persistent PTC: release the retained environment before changing its sandbox policy';

/** The exact rejection a stale retained environment produces. */
function policyConflict() {
  return Object.assign(new Error(POLICY_MESSAGE), { code: 'PTC_RUNTIME_CONFLICT' });
}

/** A runtime that records what the recovery wrapper asked of it. */
function runtimeWith(run, overrides = {}) {
  const runtime = {
    retainsState: true,
    released: [],
    runs: 0,
    async release(owner) { runtime.released.push(owner); },
    async run(spec) { runtime.runs += 1; return run(spec, runtime.runs); },
    ...overrides,
  };
  return runtime;
}

describe('isPolicyConflict', () => {
  it('accepts only the exact retained-environment rejection', () => {
    assert.equal(isPolicyConflict(policyConflict()), true);
    assert.equal(isPolicyConflict(Object.assign(new Error('persistent PTC: a program is already running for this owner'), { code: 'PTC_RUNTIME_CONFLICT' })), false,
      'the same code covers a busy owner, which must not be released');
    assert.equal(isPolicyConflict(Object.assign(new Error('persistent PTC: a retained environment from another Session cannot be reused'), { code: 'PTC_RUNTIME_CONFLICT' })), false,
      'another session\'s live environment must not be released');
    assert.equal(isPolicyConflict(Object.assign(new Error(POLICY_MESSAGE), { code: 'PTC_RUNTIME_UNAVAILABLE' })), false);
    assert.equal(isPolicyConflict(new Error(POLICY_MESSAGE)), false);
    assert.equal(isPolicyConflict(undefined), false);
    assert.equal(isPolicyConflict('persistent PTC: release the retained environment before changing its sandbox policy'), false);
  });
});

describe('installRetainedEnvironmentRecovery', () => {
  it('releases the owner and retries once inside the scoped root dispatch', async () => {
    const owner = {};
    const runtime = runtimeWith((spec, count) => {
      if (count === 1) throw policyConflict();
      return { ok: true };
    });
    const recovered = [];
    const scoped = [];
    installRetainedEnvironmentRecovery(runtime, {
      onRecovered: o => recovered.push(o),
      isRootRun: spec => { scoped.push(spec); return spec.stateOwner === owner; },
    });
    const spec = { stateOwner: owner, signal: new AbortController().signal };
    const result = await runtime.run(spec);
    assert.deepEqual(result, { ok: true });
    assert.equal(runtime.runs, 2);
    assert.deepEqual(runtime.released, [owner]);
    assert.deepEqual(recovered, [owner]);
    assert.deepEqual(scoped, [spec]);
  });

  it('passes every other rejection through untouched', async () => {
    const failure = new Error('boom');
    const runtime = runtimeWith(() => { throw failure; });
    installRetainedEnvironmentRecovery(runtime);
    await assert.rejects(runtime.run({ stateOwner: {} }), /boom/);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(runtime.released, []);
  });

  it('does not retry a spec that owns no retained state', async () => {
    const runtime = runtimeWith(() => { throw policyConflict(); });
    installRetainedEnvironmentRecovery(runtime);
    await assert.rejects(runtime.run({ signal: new AbortController().signal }), /release the retained environment/);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(runtime.released, []);
  });

  it('does not retry an aborted run', async () => {
    const controller = new AbortController();
    controller.abort();
    const runtime = runtimeWith(() => { throw policyConflict(); });
    installRetainedEnvironmentRecovery(runtime);
    await assert.rejects(runtime.run({ stateOwner: {}, signal: controller.signal }), /release the retained environment/);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(runtime.released, []);
  });

  it('does not retry when cancellation arrives while the release is running', async () => {
    const controller = new AbortController();
    const owner = {};
    const runtime = runtimeWith(() => { throw policyConflict(); }, {
      async release(o) {
        runtime.released.push(o);
        controller.abort();
      },
    });
    const recovered = [];
    installRetainedEnvironmentRecovery(runtime, { onRecovered: o => recovered.push(o) });
    await assert.rejects(runtime.run({ stateOwner: owner, signal: controller.signal }), /release the retained environment/);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(runtime.released, [owner]);
    assert.deepEqual(recovered, []);
  });

  it('does not retry a runtime that keeps no environment or exposes no release', async () => {
    for (const overrides of [{ retainsState: false }, { retainsState: false, async release() {} }]) {
      const runtime = runtimeWith(() => { throw policyConflict(); }, overrides);
      installRetainedEnvironmentRecovery(runtime);
      await assert.rejects(runtime.run({ stateOwner: {} }), /release the retained environment/);
      assert.equal(runtime.runs, 1);
      assert.deepEqual(runtime.released, []);
    }
    const noRelease = runtimeWith(() => { throw policyConflict(); });
    noRelease.release = undefined;
    installRetainedEnvironmentRecovery(noRelease);
    await assert.rejects(noRelease.run({ stateOwner: {} }), /release the retained environment/);
    assert.equal(noRelease.runs, 1);
  });

  it('keeps the original rejection when the release itself fails', async () => {
    const runtime = runtimeWith(() => { throw policyConflict(); }, {
      async release() { throw new Error('dispose failed'); },
    });
    installRetainedEnvironmentRecovery(runtime);
    await assert.rejects(runtime.run({ stateOwner: {} }), (error) => {
      assert.equal(error.code, 'PTC_RUNTIME_CONFLICT');
      assert.match(error.message, /release the retained environment/);
      return true;
    });
    assert.equal(runtime.runs, 1);
  });

  it('survives a throwing observer', async () => {
    const runtime = runtimeWith((spec, count) => {
      if (count === 1) throw policyConflict();
      return { ok: true };
    });
    installRetainedEnvironmentRecovery(runtime, { onRecovered() { throw new Error('observer'); } });
    assert.deepEqual(await runtime.run({ stateOwner: {} }), { ok: true });
  });

  it('notifies only after the retry settles and never retries twice', async () => {
    const order = [];
    const owner = {};
    const runtime = runtimeWith(async (spec, count) => {
      order.push('run' + count);
      if (count === 1) throw policyConflict();
      return { ok: true };
    });
    installRetainedEnvironmentRecovery(runtime, { onRecovered: () => order.push('recovered') });
    assert.deepEqual(await runtime.run({ stateOwner: owner }), { ok: true });
    assert.deepEqual(order, ['run1', 'run2', 'recovered']);

    const failing = runtimeWith(() => { throw policyConflict(); });
    const recovered = [];
    installRetainedEnvironmentRecovery(failing, { onRecovered: o => recovered.push(o) });
    await assert.rejects(failing.run({ stateOwner: owner }), /release the retained environment/);
    assert.equal(failing.runs, 2);
    assert.deepEqual(failing.released, [owner]);
    assert.deepEqual(recovered, []);
  });

  it('leaves runs outside the scoped root dispatch alone', async () => {
    const runtime = runtimeWith(() => { throw policyConflict(); });
    const recovered = [];
    installRetainedEnvironmentRecovery(runtime, { onRecovered: o => recovered.push(o), isRootRun: () => false });
    await assert.rejects(runtime.run({ stateOwner: {} }), /release the retained environment/);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(runtime.released, []);
    assert.deepEqual(recovered, []);
  });

  it('treats a throwing scope callback as out of scope', async () => {
    const runtime = runtimeWith(() => { throw policyConflict(); });
    installRetainedEnvironmentRecovery(runtime, { isRootRun: () => { throw new Error('context gone'); } });
    await assert.rejects(runtime.run({ stateOwner: {} }), /release the retained environment/);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(runtime.released, []);
  });

  it('releases through the unwrapped provider, not a proxy method', async () => {
    const calls = [];
    const owner = {};
    let runs = 0;
    const provider = {
      retainsState: true,
      async release(o) { calls.push(['provider', o]); },
      async run(spec) {
        runs += 1;
        if (runs === 1) throw policyConflict();
        return { ok: true };
      },
    };
    const original = provider.run;
    const proxy = {
      [SERVICE_ORIGINAL]: provider,
      async release(o) { calls.push(['proxy', o]); },
    };
    const recovered = [];
    const restore = installRetainedEnvironmentRecovery(proxy, { onRecovered: o => recovered.push(o) });
    assert.notEqual(provider.run, original);
    assert.deepEqual(await provider.run({ stateOwner: owner, signal: new AbortController().signal }), { ok: true });
    assert.deepEqual(calls, [['provider', owner]]);
    assert.deepEqual(recovered, [owner]);
    restore();
    assert.equal(provider.run, original);

    const proxyOnlyRelease = { [SERVICE_ORIGINAL]: { retainsState: true, async run() { throw policyConflict(); } } };
    proxyOnlyRelease.release = async (o) => calls.push(['runtime-proxy', o]);
    installRetainedEnvironmentRecovery(proxyOnlyRelease);
    await assert.rejects(proxyOnlyRelease[SERVICE_ORIGINAL].run({ stateOwner: owner }), /release the retained environment/);
  });

  it('accepts a retainsState getter returned as a function by a proxy', async () => {
    const released = [];
    let runs = 0;
    const provider = {
      get retainsState() { return () => true; },
      async release(o) { released.push(o); },
      async run() {
        runs += 1;
        if (runs === 1) throw policyConflict();
        return { ok: true };
      },
    };
    installRetainedEnvironmentRecovery(provider);
    assert.deepEqual(await provider.run({ stateOwner: {} }), { ok: true });
    assert.equal(released.length, 1);
  });

  it('patches once, refreshes callbacks, and restores only as the live owner', () => {
    const runtime = runtimeWith(() => ({}));
    const original = runtime.run;
    const restore = installRetainedEnvironmentRecovery(runtime, { onRecovered() {}, isRootRun: () => false });
    const patched = runtime.run;
    assert.notEqual(patched, original);
    assert.equal(patched[RECOVERY_MARK] !== undefined, true);
    const restoreSecond = installRetainedEnvironmentRecovery(runtime, { onRecovered() {}, isRootRun: () => true });
    assert.equal(runtime.run, patched, 'a second install must not stack a wrapper');
    assert.equal(patched[RECOVERY_MARK].isRootRun(), true);
    restore();
    assert.equal(runtime.run, patched, 'a disposed earlier instance must not undo the live patch');
    restoreSecond();
    assert.equal(runtime.run, original, 'the owner restores the original method');
  });

  it('does not overwrite a run replaced by another wrapper later', () => {
    const runtime = runtimeWith(() => ({}));
    const restore = installRetainedEnvironmentRecovery(runtime);
    const other = async () => ({ other: true });
    runtime.run = other;
    restore();
    assert.equal(runtime.run, other);
  });

  it('declines an object without a runnable run', () => {
    assert.equal(installRetainedEnvironmentRecovery(undefined), undefined);
    assert.equal(installRetainedEnvironmentRecovery({}), undefined);
    assert.equal(installRetainedEnvironmentRecovery({ run: 'not a function' }), undefined);
  });

  it('keeps a captured old run wrapper inert after its owner restores the method', async () => {
    const owner = {};
    const runtime = runtimeWith((spec, count) => {
      if (count === 1) throw policyConflict();
      return { ok: true };
    });
    const original = runtime.run;
    const restore = installRetainedEnvironmentRecovery(runtime);
    const oldRun = runtime.run;
    restore();
    assert.equal(runtime.run, original);
    await assert.rejects(oldRun({ stateOwner: owner }), /release the retained environment/);
    assert.deepEqual(runtime.released, []);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(await runtime.run({ stateOwner: owner }), { ok: true });
  });

  it('does not retry when its owner unloads while a release is in flight', async () => {
    const owner = {};
    const runtime = runtimeWith((spec, count) => {
      if (count === 1) throw policyConflict();
      return { ok: true };
    });
    let releaseGate;
    const gate = new Promise(resolve => { releaseGate = resolve; });
    let releaseStarted;
    const started = new Promise(resolve => { releaseStarted = resolve; });
    runtime.release = async (released) => {
      runtime.released.push(released);
      releaseStarted();
      await gate;
    };
    const restore = installRetainedEnvironmentRecovery(runtime);
    const pending = runtime.run({ stateOwner: owner, signal: new AbortController().signal });
    await started;
    restore();
    releaseGate();
    await assert.rejects(pending, /release the retained environment/);
    assert.deepEqual(runtime.released, [owner]);
    assert.equal(runtime.runs, 1);
  });

  it('does not retry when the scope rejects the release result', async () => {
    const owner = {};
    const runtime = runtimeWith((spec, count) => {
      if (count === 1) throw policyConflict();
      return { ok: true };
    });
    let checks = 0;
    let recovered = 0;
    const restore = installRetainedEnvironmentRecovery(runtime, {
      isRootRun: () => true,
      stillInScope: () => { checks += 1; return false; },
      onRecovered: () => { recovered += 1; },
    });
    await assert.rejects(runtime.run({ stateOwner: owner, signal: new AbortController().signal }), /release the retained environment/);
    assert.equal(checks, 1);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(runtime.released, [owner]);
    assert.equal(recovered, 0);
    restore();
  });

  it('delegates one eligible root run to the question-wait runner around recovery', async () => {
    const owner = {};
    const releasedOwners = [];
    const seenThis = [];
    const seenSpecs = [];
    let runs = 0;
    const runtime = {
      retainsState: true,
      async release(released) { releasedOwners.push(released); },
      async run(spec) {
        seenThis.push(this);
        seenSpecs.push(spec);
        runs += 1;
        if (runs === 1) throw policyConflict();
        return { ok: true };
      },
    };
    const original = { stateOwner: owner, signal: new AbortController().signal, program: 'program' };
    const copy = { ...original, timeoutMs: null };
    const received = [];
    const scopes = [];
    const recovered = [];
    installRetainedEnvironmentRecovery(runtime, {
      onRecovered: value => recovered.push(value),
      isRootRun: spec => { scopes.push(spec); return spec === original; },
      questionWait: (spec, invoke) => { received.push(spec); return invoke(copy); },
      isQuestionWaitAllowed: spec => spec === original,
    });
    const patched = runtime.run;
    const receiver = { marker: 'caller receiver' };
    assert.deepEqual(await patched.call(receiver, original), { ok: true });
    assert.deepEqual(received, [original], 'the runner receives the original spec once');
    assert.deepEqual(scopes, [original], 'recovery checks the original spec, not the runtime copy');
    assert.equal(runs, 2);
    assert.deepEqual(seenSpecs, [copy, copy], 'the initial run and the retry reuse one runtime copy');
    assert.deepEqual(seenThis, [receiver, receiver], 'the underlying run keeps its original receiver');
    assert.deepEqual(releasedOwners, [owner]);
    assert.deepEqual(recovered, [owner]);
    assert.deepEqual(Object.keys(original).sort(), ['program', 'signal', 'stateOwner'], 'the original spec is not modified');
  });

  it('keeps the native run path when the question-wait gate denies or is absent', async () => {
    for (const options of [
      { questionWait: () => { throw new Error('must not run'); }, isQuestionWaitAllowed: () => false },
      { questionWait: () => { throw new Error('must not run'); }, isQuestionWaitAllowed: () => { throw new Error('context gone'); } },
      { questionWait: () => { throw new Error('must not run'); } },
      { isQuestionWaitAllowed: () => true },
    ]) {
      const seen = [];
      const runtime = runtimeWith((spec, count) => {
        seen.push(spec);
        if (count === 1) throw policyConflict();
        return { ok: true };
      });
      installRetainedEnvironmentRecovery(runtime, { isRootRun: () => true, ...options });
      const spec = { stateOwner: {} };
      assert.deepEqual(await runtime.run(spec), { ok: true });
      assert.equal(seen.length, 2);
      assert.equal(seen[0], spec);
      assert.equal(seen[1], spec);
    }
  });

  it('checks the original spec cancellation during question-wait recovery', async () => {
    const controller = new AbortController();
    const owner = {};
    const runtime = runtimeWith(() => { throw policyConflict(); }, {
      async release(released) {
        runtime.released.push(released);
        controller.abort();
      },
    });
    const original = { stateOwner: owner, signal: controller.signal, program: 'program' };
    const copy = { stateOwner: owner, signal: new AbortController().signal, program: 'program', timeoutMs: null };
    const runnerCalls = [];
    const recovered = [];
    installRetainedEnvironmentRecovery(runtime, {
      onRecovered: value => recovered.push(value),
      questionWait: (spec, invoke) => { runnerCalls.push(spec); return invoke(copy); },
      isQuestionWaitAllowed: () => true,
    });
    await assert.rejects(runtime.run(original), /release the retained environment/);
    assert.deepEqual(runnerCalls, [original]);
    assert.equal(runtime.runs, 1, 'an abort of the original signal still blocks the retry');
    assert.deepEqual(runtime.released, [owner]);
    assert.deepEqual(recovered, []);
  });

  it('refreshes question-wait callbacks on an existing wrapper', async () => {
    const runtime = runtimeWith(() => ({ ok: true }));
    const original = runtime.run;
    const restoreFirst = installRetainedEnvironmentRecovery(runtime, {
      questionWait: () => ({ runner: 'first' }),
      isQuestionWaitAllowed: () => true,
    });
    const patched = runtime.run;
    const restoreSecond = installRetainedEnvironmentRecovery(runtime, {
      questionWait: () => ({ runner: 'second' }),
      isQuestionWaitAllowed: () => true,
    });
    assert.equal(runtime.run, patched, 'a second owner refreshes callbacks without stacking');
    assert.deepEqual(await runtime.run({}), { runner: 'second' });
    restoreFirst();
    assert.equal(runtime.run, patched);
    restoreSecond();
    assert.equal(runtime.run, original);
  });
});
