import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { installRetainedEnvironmentRecovery, isPolicyConflict } from '../lib/environment.js';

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
    assert.equal(isPolicyConflict(Object.assign(new Error(POLICY_MESSAGE), { code: 'PTC_RUNTIME_UNAVAILABLE' })), false);
    assert.equal(isPolicyConflict(new Error(POLICY_MESSAGE)), false);
    assert.equal(isPolicyConflict(undefined), false);
    assert.equal(isPolicyConflict('persistent PTC: release the retained environment before changing its sandbox policy'), false);
  });
});

describe('installRetainedEnvironmentRecovery', () => {
  it('releases the owner and retries once', async () => {
    const owner = {};
    const runtime = runtimeWith((spec, count) => {
      if (count === 1) throw policyConflict();
      return { ok: true };
    });
    const recovered = [];
    installRetainedEnvironmentRecovery(runtime, { onRecovered: o => recovered.push(o) });
    const result = await runtime.run({ stateOwner: owner, signal: new AbortController().signal });
    assert.deepEqual(result, { ok: true });
    assert.equal(runtime.runs, 2);
    assert.deepEqual(runtime.released, [owner]);
    assert.deepEqual(recovered, [owner]);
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

  it('does not retry a runtime that keeps no environment', async () => {
    const runtime = runtimeWith(() => { throw policyConflict(); }, { retainsState: false });
    installRetainedEnvironmentRecovery(runtime);
    await assert.rejects(runtime.run({ stateOwner: {} }), /release the retained environment/);
    assert.equal(runtime.runs, 1);
    assert.deepEqual(runtime.released, []);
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

  it('patches once and restores the original method', () => {
    const runtime = runtimeWith(() => ({}));
    const original = runtime.run;
    const restore = installRetainedEnvironmentRecovery(runtime);
    const patched = runtime.run;
    assert.notEqual(patched, original);
    const restoreSecond = installRetainedEnvironmentRecovery(runtime);
    assert.equal(runtime.run, patched, 'a second install must not stack a wrapper');
    restore();
    assert.equal(runtime.run, patched, 'a disposed earlier instance must not undo the live patch');
    restoreSecond();
    assert.equal(runtime.run, original, 'the owner restores the original method');
  });

  it('declines an object without a runnable run', () => {
    assert.equal(installRetainedEnvironmentRecovery(undefined), undefined);
    assert.equal(installRetainedEnvironmentRecovery({}), undefined);
    assert.equal(installRetainedEnvironmentRecovery({ run: 'not a function' }), undefined);
  });
});
