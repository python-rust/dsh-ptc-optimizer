import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WAIT_AGENT_NAME, createWaitAgentUnbounded, hasLiveSubagent } from '../lib/wait-agent.js';

/** A wait definition whose execute yields the given results in order. */
function waitDefinition(results) {
  const calls = [];
  const definition = {
    name: WAIT_AGENT_NAME,
    async execute(args, exec) {
      calls.push({ args, exec });
      return results[Math.min(calls.length - 1, results.length - 1)];
    },
  };
  return { definition, calls };
}

/** The execution shape a program's nested wait_agent call carries. */
function programCall() {
  const controller = new AbortController();
  return { parent: { token: Symbol('root') }, signal: controller.signal, controller };
}

describe('unbounded wait_agent', () => {
  it('keeps waiting after timedOut until new input arrives', async () => {
    const { definition, calls } = waitDefinition([
      { timedOut: true }, { timedOut: true }, { timedOut: false },
    ]);
    const waits = createWaitAgentUnbounded({ hasLiveSubagent: () => true });
    waits.wrap(definition);
    const args = { timeout_ms: 180000 };
    const exec = programCall();
    assert.deepEqual(await definition.execute(args, exec), { timedOut: false });
    assert.equal(calls.length, 3);
    assert.equal(calls.every(call => call.args === args), true, 'the recorded arguments are passed through');
    assert.equal(calls.every(call => call.exec === exec), true, 'each attempt uses the same execution');
    waits.dispose();
  });

  it('keeps the official timeout when no other subagent is live', async () => {
    const { definition, calls } = waitDefinition([{ timedOut: true }, { timedOut: false }]);
    const waits = createWaitAgentUnbounded({ hasLiveSubagent: () => false });
    waits.wrap(definition);
    assert.deepEqual(await definition.execute({ timeout_ms: 180000 }, programCall()), { timedOut: true });
    assert.equal(calls.length, 1);
    waits.dispose();
  });

  it('uses the official timeout when no live-subagent check is supplied', async () => {
    const { definition, calls } = waitDefinition([{ timedOut: true }, { timedOut: false }]);
    const waits = createWaitAgentUnbounded();
    waits.wrap(definition);
    assert.deepEqual(await definition.execute({ timeout_ms: 180000 }, programCall()), { timedOut: true });
    assert.equal(calls.length, 1);
    waits.dispose();
  });

  it('rechecks live subagents after every timeout', async () => {
    let checks = 0;
    const { definition, calls } = waitDefinition([{ timedOut: true }, { timedOut: true }, { timedOut: false }]);
    const waits = createWaitAgentUnbounded({
      hasLiveSubagent: () => {
        checks += 1;
        return checks === 1;
      },
    });
    waits.wrap(definition);
    assert.deepEqual(await definition.execute({ timeout_ms: 180000 }, programCall()), { timedOut: true });
    assert.equal(calls.length, 2);
    assert.equal(checks, 2);
    waits.dispose();
  });

  it('does not check for live subagents after new input arrives', async () => {
    let checks = 0;
    const { definition, calls } = waitDefinition([{ timedOut: false }]);
    const waits = createWaitAgentUnbounded({
      hasLiveSubagent: () => {
        checks += 1;
        return true;
      },
    });
    waits.wrap(definition);
    assert.deepEqual(await definition.execute({ timeout_ms: 180000 }, programCall()), { timedOut: false });
    assert.equal(calls.length, 1);
    assert.equal(checks, 0);
    waits.dispose();
  });

  it('treats a failing live-subagent check as no live subagent', async () => {
    const { definition, calls } = waitDefinition([{ timedOut: true }, { timedOut: false }]);
    const waits = createWaitAgentUnbounded({
      hasLiveSubagent: () => { throw new Error('subagent tree unavailable'); },
    });
    waits.wrap(definition);
    assert.deepEqual(await definition.execute({ timeout_ms: 180000 }, programCall()), { timedOut: true });
    assert.equal(calls.length, 1);
    waits.dispose();
  });

  it('leaves native calls on the official timeout', async () => {
    const { definition, calls } = waitDefinition([{ timedOut: true }, { timedOut: false }]);
    const waits = createWaitAgentUnbounded();
    waits.wrap(definition);
    const exec = { signal: new AbortController().signal };
    assert.deepEqual(await definition.execute({ timeout_ms: 180000 }, exec), { timedOut: true });
    assert.equal(calls.length, 1);
    waits.dispose();
  });

  it('does not retry a rejection', async () => {
    let count = 0;
    const definition = {
      name: WAIT_AGENT_NAME,
      async execute() {
        count += 1;
        if (count === 1) return { timedOut: true };
        throw new Error('cancelled');
      },
    };
    const waits = createWaitAgentUnbounded({ hasLiveSubagent: () => true });
    waits.wrap(definition);
    await assert.rejects(() => definition.execute({}, programCall()), /cancelled/);
    assert.equal(count, 2);
    waits.dispose();
  });

  it('does not retry after the execution signal is aborted', async () => {
    let count = 0;
    const definition = {
      name: WAIT_AGENT_NAME,
      async execute() {
        count += 1;
        exec.controller.abort();
        return { timedOut: true };
      },
    };
    const exec = programCall();
    const waits = createWaitAgentUnbounded({ hasLiveSubagent: () => true });
    waits.wrap(definition);
    assert.deepEqual(await definition.execute({}, exec), { timedOut: true });
    assert.equal(count, 1);
    waits.dispose();
  });

  it('is idempotent and restores the execute it wrapped', async () => {
    const { definition } = waitDefinition([{ timedOut: true }, { timedOut: false }]);
    const original = definition.execute;
    const waits = createWaitAgentUnbounded();
    waits.wrap(definition);
    const installed = definition.execute;
    assert.notEqual(installed, original);
    waits.wrap(definition);
    assert.equal(definition.execute, installed, 'a second wrap must not stack');
    waits.dispose();
    assert.equal(definition.execute, original);
  });

  it('does not overwrite an execute another wrapper installed later', () => {
    const { definition } = waitDefinition([{ timedOut: true }]);
    const waits = createWaitAgentUnbounded();
    waits.wrap(definition);
    const other = async () => ({ timedOut: false });
    definition.execute = other;
    waits.dispose();
    assert.equal(definition.execute, other);
  });

  it('stops an in-flight loop after dispose', async () => {
    let waits;
    let count = 0;
    const definition = {
      name: WAIT_AGENT_NAME,
      async execute() {
        count += 1;
        if (count === 1) {
          waits.dispose();
          return { timedOut: true };
        }
        return { timedOut: false };
      },
    };
    waits = createWaitAgentUnbounded({ hasLiveSubagent: () => true });
    waits.wrap(definition);
    assert.deepEqual(await definition.execute({}, programCall()), { timedOut: true });
    assert.equal(count, 1);
  });

  it('leaves definitions that are not wait_agent alone', () => {
    const definition = { name: 'bash', async execute() { return { timedOut: true }; } };
    const original = definition.execute;
    const waits = createWaitAgentUnbounded();
    waits.wrap(definition);
    assert.equal(definition.execute, original);
    waits.dispose();
  });
});

describe('live subagent check', () => {
  const root = { id: 'root' };
  const child = { id: 'child' };

  function context(running, rootOf) {
    return {
      get(name) {
        if (name !== 'subagents') return undefined;
        return {
          capacityOf: () => ({ running, limit: 16 }),
          rootOf,
        };
      },
    };
  }

  it('finds another live subagent for the root', () => {
    assert.equal(hasLiveSubagent(context(1, agent => agent), root), true);
    assert.equal(hasLiveSubagent(context(0, agent => agent), root), false);
  });

  it('subtracts a child caller\'s own capacity slot', () => {
    assert.equal(hasLiveSubagent(context(1, () => root), child), false);
    assert.equal(hasLiveSubagent(context(2, () => root), child), true);
  });

  it('reports no live subagent when the service is missing or failing', () => {
    assert.equal(hasLiveSubagent({ get: () => undefined }, root), false);
    assert.equal(hasLiveSubagent({ get: () => ({}) }, root), false);
    assert.equal(hasLiveSubagent({ get: () => { throw new Error('unavailable'); } }, root), false);
    assert.equal(hasLiveSubagent(undefined, root), false);
    assert.equal(hasLiveSubagent(root, undefined), false);
    assert.equal(hasLiveSubagent({
      get: () => ({ capacityOf: () => { throw new Error('tree unavailable'); }, rootOf: agent => agent }),
    }, root), false);
  });
});
