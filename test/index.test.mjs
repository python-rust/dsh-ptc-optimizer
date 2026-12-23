import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as plugin from '../lib/index.js';
import { parseDiagnostic, parseDiagnosticBlock, renderDiagnostic } from '../lib/diagnostics.js';
import { captureFailureResult, failureResultUnchanged } from '../lib/feedback.js';

const { classify, advertisesEscalation, resolveConfig, watchesEscalation, apply, DEFAULT_TOOLS } = plugin;

const BASH_DEFINITION = {
  name: 'bash',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
      justification: { type: 'string' },
    },
  },
};

const THIRD_PARTY_DEFINITION = {
  name: 'custom',
  parameters: { type: 'object', properties: { sandbox_permissions: { type: 'string' }, justification: { type: 'string' } } },
};

const READ_DEFINITION = {
  name: 'read',
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string' }, offset: { type: 'number' } },
    required: ['file_path'],
    additionalProperties: false,
  },
};

/** Minimal cordis stand-in: records listeners per event and serves stubbed services. */
function harness({ runtime, definitions = {}, sandboxPolicy, effect = true } = {}) {
  const listeners = new Map();
  const cleanups = [];
  const gets = [];
  const logs = { info: [], warn: [], debug: [] };
  const ctx = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event) ?? [];
        const index = current.indexOf(listener);
        if (index >= 0) current.splice(index, 1);
      };
    },
    tools: { get: name => definitions[name] },
    get(name) {
      gets.push(name);
      if (name === 'ptcRuntime') return runtime;
      if (name === 'sandboxPolicy') return sandboxPolicy;
      return undefined;
    },
    logger: {
      info: (...parts) => logs.info.push(parts.join(' ')),
      warn: (...parts) => logs.warn.push(parts.join(' ')),
      debug: (...parts) => logs.debug.push(parts.join(' ')),
    },
  };
  if (effect) {
    ctx.effect = (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    };
  }
  /** Run one waterfall the way cordis does: listeners in order, each may stop or pass on. */
  const waterfall = async (event, ...args) => {
    const list = [...(listeners.get(event) ?? [])];
    let index = 0;
    const step = async () => {
      if (index >= list.length) return { kind: 'accept' };
      const listener = list[index];
      index += 1;
      // Cordis gives each listener a `next` that may be called once, and a second call
      // throws an error that replaces whatever the real failure was.
      let resumed = false;
      const next = async () => {
        if (resumed) throw new Error('next() called multiple times');
        resumed = true;
        return step();
      };
      return listener(...args, next);
    };
    return step();
  };
  const emit = (event, ...args) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
  };
  const post = (exec, result) => waterfall('tools/post-execute', exec, result);
  const run = async (event, exec) => {
    const decision = await waterfall(event, exec);
    assert.equal(decision?.kind, 'accept', 'the waterfall must complete');
    return exec;
  };
  const emitResult = (exec, result) => emit('tools/result', exec, result);
  const dispose = async () => {
    while (cleanups.length > 0) await cleanups.pop()();
  };
  return { ctx, logs, gets, listeners, post, run, emit, emitResult, dispose, count: event => (listeners.get(event) ?? []).length };
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && 'value' in descriptor) deepFreeze(descriptor.value, seen);
  }
  return Object.freeze(value);
}

function blockText(decision) {
  return (decision?.feedback ?? []).map(block => block.type === 'text' ? block.text : '[' + block.type + ' content]').join('\n');
}

function contentText(decision) {
  if (Array.isArray(decision?.content)) {
    return decision.content.map(block => block.type === 'text' ? block.text : '[' + block.type + ' content]').join('\n');
  }
  return '';
}

function countMarkers(text) {
  let count = 0;
  for (const line of String(text).split(/\r?\n/)) if (parseDiagnostic(line) !== undefined) count += 1;
  return count;
}

function userContext(label) {
  return { role: 'user', content: [{ type: 'text', text: label }] };
}

/** Mirror the host's native accept application: only content/value/contexts change. */
function acceptedResult(result, decision) {
  const next = { ...result };
  if (Object.hasOwn(decision, 'value')) next.value = decision.value;
  if (Object.hasOwn(decision, 'content')) next.content = decision.content;
  const contexts = [
    ...(Array.isArray(result.additionalContexts) ? result.additionalContexts : []),
    ...(Array.isArray(decision.additionalContexts) ? decision.additionalContexts : []),
  ];
  if (contexts.length > 0) next.additionalContexts = contexts;
  return next;
}

/** A failure whose missing required field is always diagnosable without a host validator. */
function missingArgumentFailure(callId = 'r1') {
  const message = 'invalid arguments: missing required property "file_path"';
  return {
    exec: { name: 'read', callId, arguments: {}, definition: READ_DEFINITION },
    result: {
      isError: true,
      error: { message, info: { name: 'HarnessError', code: 'INVALID_ARGUMENTS' } },
      content: [{ type: 'text', text: 'Error: ' + message }],
    },
  };
}

/** A failure no diagnostic matcher has evidence for. */
function unknownFailure(callId = 'b1') {
  const message = 'command exited with status 3';
  return {
    exec: { name: 'bash', callId, arguments: { command: 'false' }, definition: BASH_DEFINITION },
    result: {
      isError: true,
      error: { message },
      content: [{ type: 'text', text: 'Error: ' + message }],
    },
  };
}

function rootExec(token = Symbol('root'), code = 'await tools.read({});') {
  return {
    name: 'run_code', callId: 'root-call', parent: undefined, token, arguments: { code },
    definition: { name: 'run_code', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } },
  };
}

function childExec(root, name, args, definition, token = Symbol('child')) {
  return {
    name, callId: name + '-call', token, parent: { token: root.token, host: undefined }, arguments: args, definition,
  };
}

function rootToolCallFailure(childMessage, { stack = '\n    at runBinding (file:///worker.js:1:1)' } = {}) {
  const message = 'code run failed (exception): ToolCallError: ' + childMessage + stack;
  return {
    isError: true,
    error: { message, info: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' } },
    content: [{ type: 'text', text: 'Error: ' + message }],
  };
}

describe('classify', () => {
  it('ignores calls without escalation fields', () => {
    assert.deepEqual(classify({ command: 'ls' }, 'danger-full-access'), { kind: 'none' });
  });

  it('strips a narrower request, which no tool can honour anyway', () => {
    assert.deepEqual(classify({ sandbox_permissions: 'workspace-write', justification: 'x' }, 'danger-full-access'), {
      kind: 'strip', keys: ['sandbox_permissions', 'justification'], reason: 'narrower-mode',
    });
  });

  it('strips a same-mode request', () => {
    assert.equal(classify({ sandbox_permissions: 'workspace-write', justification: 'x' }, 'workspace-write').reason, 'same-mode');
  });

  it('strips a request whose value asks for nothing', () => {
    for (const value of [null, '', '   ', 'use_default', 'USE_DEFAULT']) {
      assert.deepEqual(classify({ sandbox_permissions: value, justification: '' }, 'read-only'), {
        kind: 'strip', keys: ['sandbox_permissions', 'justification'], reason: 'no-request-value',
      }, String(value));
    }
  });

  it('strips a lone justification, blank or not, without needing a resolved mode', () => {
    assert.deepEqual(classify({ justification: 'x' }, 'read-only'), { kind: 'strip', keys: ['justification'], reason: 'lone-justification' });
    assert.deepEqual(classify({ justification: '' }, undefined), { kind: 'strip', keys: ['justification'], reason: 'lone-justification' });
  });

  it('keeps any other request when the standing mode is unknown', () => {
    assert.equal(classify({ sandbox_permissions: 'workspace-write', justification: 'x' }, undefined).kind, 'keep');
  });

  it('keeps real widening requests', () => {
    assert.deepEqual(classify({ sandbox_permissions: 'danger-full-access', justification: 'x' }, 'workspace-write'), { kind: 'keep', reason: 'widening' });
    assert.deepEqual(classify({ sandbox_permissions: 'workspace-write', justification: 'x' }, 'read-only'), { kind: 'keep', reason: 'widening' });
  });

  it('strips a request whose reason is blank, which no family can ever grant', () => {
    for (const currentMode of ['read-only', 'workspace-write', 'danger-full-access', undefined]) {
      assert.deepEqual(classify({ sandbox_permissions: 'danger-full-access', justification: '  ' }, currentMode), {
        kind: 'strip', keys: ['sandbox_permissions', 'justification'], reason: 'blank-justification',
      }, String(currentMode));
    }
  });

  it('strips a Codex-style unknown value only at the widest mode', () => {
    assert.equal(classify({ sandbox_permissions: 'require_escalated', justification: 'x' }, 'danger-full-access').reason, 'already-widest');
    assert.equal(classify({ sandbox_permissions: 'require_escalated', justification: 'x' }, 'workspace-write').kind, 'keep');
  });

  it('tolerates case and padding in the requested mode', () => {
    assert.equal(classify({ sandbox_permissions: ' Workspace-Write ', justification: 'x' }, 'danger-full-access').reason, 'narrower-mode');
  });
});

describe('escalation analysis helpers', () => {
  it('accepts a definition carrying the native contract', () => {
    assert.equal(advertisesEscalation(BASH_DEFINITION), true);
  });

  it('rejects a reused field name without the enum', () => {
    assert.equal(advertisesEscalation(THIRD_PARTY_DEFINITION), false);
    assert.equal(advertisesEscalation(undefined), false);
  });

  it('watches registered escalating tools', () => {
    assert.equal(watchesEscalation({ tools: { get: () => BASH_DEFINITION } }, { name: 'bash' }), true);
  });

  it('watches the reserved PTC transport although it is never registered', () => {
    assert.equal(watchesEscalation({ tools: { get: () => undefined } }, { name: 'run_code' }), true);
    assert.equal(watchesEscalation({ tools: { get: () => undefined }, get: () => undefined }, { name: 'run_code' }), true);
  });

  it('leaves a third-party tool with reused field names alone', () => {
    assert.equal(watchesEscalation({ tools: { get: () => THIRD_PARTY_DEFINITION }, get: () => undefined }, { name: 'custom' }), false);
  });

  it('keeps the documented public surface and drops the mutating registrars', () => {
    assert.equal(plugin.name, 'ptc-optimizer');
    assert.ok(Array.isArray(plugin.inject) && plugin.inject.includes('tools'));
    for (const key of ['classify', 'resolveConfig', 'watchesEscalation', 'syntaxProblem', 'advertisesEscalation', 'isSandboxMode', 'isNoRequest']) {
      assert.equal(typeof plugin[key], 'function', key);
    }
    assert.deepEqual([...plugin.SANDBOX_MODES], ['read-only', 'workspace-write', 'danger-full-access']);
    assert.ok(DEFAULT_TOOLS.includes('run_code'));
    for (const removed of ['registerEscalationGuard', 'registerArgumentRepair', 'registerResultNotes', 'registerPtcPrograms']) {
      assert.equal(plugin[removed], undefined, removed + ' must not remain');
    }
    assert.equal(plugin.syntaxProblem('const x = 1;'), undefined);
    assert.match(String(plugin.syntaxProblem('const x = { offset: 1, 83 };')), /Expected a semicolon/);
  });
});

describe('resolveConfig', () => {
  const DEFAULTS = {
    tools: ['bash', 'pwsh', 'write', 'edit', 'run_code'],
    ptcNoArgs: false,
    syntaxCheck: true,
    syntaxRepair: true,
    argRepair: true,
    unboundedInteractive: false,
    recoverEnvironment: false,
    waitForUser: true,
    interactiveTools: ['ask_user_question', 'wait_agent', 'trellis_wait'],
    approvalFields: ['sandbox_permissions'],
    blockingFields: ['timeoutMs', 'wait'],
  };

  it('defaults to question waiting with every legacy compatibility opt-in off', () => {
    assert.deepEqual(resolveConfig(undefined), DEFAULTS);
    assert.deepEqual(resolveConfig({}), DEFAULTS);
    assert.equal(resolveConfig(undefined).waitForUser, true);
    for (const key of ['ptcNoArgs', 'unboundedInteractive', 'recoverEnvironment']) {
      assert.equal(DEFAULTS[key], false, key + ' stays opt-in');
    }
    assert.equal(DEFAULT_TOOLS.includes('run_code'), true);
  });

  it('keeps waitForUser independent from the legacy compatibility switches', () => {
    const disabled = resolveConfig({ waitForUser: false });
    assert.equal(disabled.waitForUser, false);
    for (const key of ['ptcNoArgs', 'unboundedInteractive', 'recoverEnvironment']) {
      assert.equal(disabled[key], false, key + ' remains off');
    }
    assert.deepEqual(resolveConfig({ waitForUser: false }), { ...DEFAULTS, waitForUser: false });
    for (const key of ['ptcNoArgs', 'unboundedInteractive', 'recoverEnvironment']) {
      assert.equal(resolveConfig({ [key]: true }).waitForUser, true, key + ' does not disable question waiting');
    }
  });

  it('trims, de-duplicates, and rejects a non-array', () => {
    assert.deepEqual(resolveConfig({ tools: [' bash ', 'bash', 'run_code'] }), { ...DEFAULTS, tools: ['bash', 'run_code'] });
    assert.throws(() => resolveConfig({ tools: 'bash' }), /must be an array/);
    assert.throws(() => resolveConfig({ interactiveTools: 'ask_user_question' }), /must be an array/);
    assert.throws(() => resolveConfig({ approvalFields: 'sandbox_permissions' }), /must be an array/);
    assert.throws(() => resolveConfig({ blockingFields: 'timeoutMs' }), /must be an array/);
  });

  it('reads every switch, keeps legacy values parseable, and rejects a non-boolean', () => {
    assert.deepEqual(resolveConfig({ ptcNoArgs: true }), { ...DEFAULTS, ptcNoArgs: true });
    assert.deepEqual(resolveConfig({ syntaxCheck: false }), { ...DEFAULTS, syntaxCheck: false });
    assert.deepEqual(resolveConfig({ syntaxRepair: false }), { ...DEFAULTS, syntaxRepair: false });
    assert.deepEqual(resolveConfig({ argRepair: false }), { ...DEFAULTS, argRepair: false });
    assert.deepEqual(resolveConfig({ unboundedInteractive: true }), { ...DEFAULTS, unboundedInteractive: true });
    assert.deepEqual(resolveConfig({ recoverEnvironment: true }), { ...DEFAULTS, recoverEnvironment: true });
    assert.deepEqual(resolveConfig({ waitForUser: false }), { ...DEFAULTS, waitForUser: false });
    assert.deepEqual(resolveConfig({ waitForUser: true }), DEFAULTS);
    assert.deepEqual(resolveConfig({ interactiveTools: ['my_ask', 'my_ask'] }), { ...DEFAULTS, interactiveTools: ['my_ask'] });
    assert.deepEqual(resolveConfig({ approvalFields: [' escalated '] }), { ...DEFAULTS, approvalFields: ['escalated'] });
    assert.deepEqual(resolveConfig({ blockingFields: [' wait '] }), { ...DEFAULTS, blockingFields: ['wait'] });
    for (const key of ['ptcNoArgs', 'syntaxCheck', 'syntaxRepair', 'argRepair', 'unboundedInteractive', 'recoverEnvironment', 'waitForUser']) {
      assert.throws(() => resolveConfig({ [key]: 'yes' }), /must be a boolean/, key);
    }
  });

  it('rejects a name list that holds something other than a name', () => {
    assert.throws(() => apply(harness().ctx, { tools: ['bash', 42] }), /must contain only names/);
  });
});

describe('apply lifecycle', () => {
  it('keeps the runtime compatibility layer off when waitForUser is false and every legacy opt-in is off', () => {
    for (const config of [
      { waitForUser: false },
      { waitForUser: false, ptcNoArgs: false, unboundedInteractive: false, recoverEnvironment: false },
      { waitForUser: false, argRepair: false, syntaxCheck: false, syntaxRepair: false, tools: [] },
    ]) {
      const h = harness();
      apply(h.ctx, config);
      assert.equal(h.count('tools/pre-execute'), 1, JSON.stringify(config) + ': the full-access guard is always installed');
      assert.equal(h.count('tools/execute'), 0, JSON.stringify(config));
      assert.equal(h.count('tools/post-execute'), 1, JSON.stringify(config));
      assert.equal(h.count('tools/result'), 1, JSON.stringify(config));
      assert.deepEqual(h.gets.filter(name => name === 'ptcRuntime'), [], 'the runtime layer must stay off');
    }
  });

  it('enables the default question-wait guard through the runtime adapter', async () => {
    for (const config of [
      undefined,
      {},
      { waitForUser: true },
      { ptcNoArgs: true },
      { unboundedInteractive: true },
      { recoverEnvironment: true },
    ]) {
      const h = harness();
      apply(h.ctx, config);
      assert.equal(h.count('tools/pre-execute'), 1, JSON.stringify(config) + ': the full-access guard is always installed');
      assert.ok(h.count('tools/execute') >= 1, JSON.stringify(config) + ': waitForUser is on by default');
      assert.equal(h.count('tools/post-execute'), 1, JSON.stringify(config));
      assert.equal(h.count('tools/result'), 1, JSON.stringify(config));
      await h.dispose();
      assert.equal(h.count('tools/execute'), 0, JSON.stringify(config) + ': disposal removes the runtime observer');
    }
  });

  it('keeps legacy compatibility opt-in hooks independent of waitForUser', () => {
    for (const config of [
      { waitForUser: false, ptcNoArgs: true },
      { waitForUser: false, unboundedInteractive: true },
      { waitForUser: false, recoverEnvironment: true },
    ]) {
      const h = harness();
      apply(h.ctx, config);
      assert.equal(h.count('tools/pre-execute'), 1, JSON.stringify(config) + ': the full-access guard is always installed');
      assert.equal(h.count('tools/post-execute'), 1, JSON.stringify(config));
      assert.equal(h.count('tools/result'), 1, JSON.stringify(config));
      assert.ok(h.count('tools/execute') >= 1, JSON.stringify(config) + ': legacy opt-ins still own a dispatch observer');
    }
  });

  it('validates config before installing any listener or compatibility adapter', () => {
    for (const config of [{ ptcNoArgs: 'yes' }, { waitForUser: 'yes' }]) {
      const h = harness();
      assert.throws(() => apply(h.ctx, config), /must be a boolean/);
      assert.equal(h.count('tools/pre-execute'), 0, JSON.stringify(config));
      assert.equal(h.count('tools/post-execute'), 0, JSON.stringify(config));
      assert.equal(h.count('tools/result'), 0, JSON.stringify(config));
      assert.equal(h.count('tools/execute'), 0, JSON.stringify(config));
      assert.deepEqual(h.gets, [], 'invalid config is rejected before reading services');
    }
  });

  it('removes every listener and clears association state on disposal', async () => {
    const h = harness();
    apply(h.ctx, { waitForUser: false });
    assert.equal(h.count('tools/pre-execute'), 1);
    assert.equal(h.count('tools/post-execute'), 1);
    assert.equal(h.count('tools/result'), 1);
    await h.dispose();
    assert.equal(h.count('tools/pre-execute'), 0);
    assert.equal(h.count('tools/post-execute'), 0);
    assert.equal(h.count('tools/result'), 0);
    assert.doesNotThrow(() => h.emitResult({ name: 'bash', callId: 'after' }, { isError: false }));
  });

  it('works without an effect hook to record disposal', async () => {
    const h = harness({ effect: false });
    apply(h.ctx, { waitForUser: false, argRepair: false, syntaxCheck: false, tools: [] });
    const { exec, result } = missingArgumentFailure('no-effect');
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'accept');
    assert.deepEqual(parseDiagnosticBlock(decision.content), undefined, 'all advice switches are off');
    assert.equal(h.count('tools/execute'), 0, 'waitForUser:false keeps the runtime inert');
    assert.equal(h.count('tools/pre-execute'), 1, 'the full-access guard is installed without an effect hook');
    assert.equal(h.count('tools/post-execute'), 1);
    assert.equal(h.count('tools/result'), 1);
  });
});

describe('execution argument contract', () => {
  it('leaves arguments untouched outside full access and installs only the escalation guard', async () => {
    const h = harness();
    apply(h.ctx, { waitForUser: false });
    const args = { command: 'ls', description: 'List' };
    const exec = { name: 'bash', callId: 'args1', arguments: args };
    const before = structuredClone(args);
    const result = { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] };
    await h.run('tools/execute', exec);
    assert.equal(exec.arguments, args);
    assert.deepEqual(exec.arguments, before);
    assert.equal(h.count('tools/pre-execute'), 1);
    assert.equal(h.count('tools/execute'), 0);
    assert.deepEqual((await h.post(exec, result)), { kind: 'accept' });
  });

  it('leaves programs untouched in all four runtime formats', async () => {
    for (const programFormat of ['function-body', 'repl', 'script', 'scoped-repl']) {
      const initializers = [];
      const runtime = { language: 'typescript', programFormat, registerEnvironmentInitializer: text => initializers.push(text) };
      const h = harness({ runtime });
      apply(h.ctx, { waitForUser: false });
      const args = { code: 'const x = { offset: 1, 83 };', description: 'Probe' };
      const before = structuredClone(args);
      const exec = { name: 'run_code', callId: 'fmt-' + programFormat, arguments: args };
      await h.run('tools/execute', exec);
      assert.equal(exec.arguments, args, programFormat + ': arguments object unchanged');
      assert.deepEqual(exec.arguments, before, programFormat + ': no prelude or program rewrite');
      assert.equal(h.count('tools/execute'), 0, programFormat + ': no execute hook');
      assert.equal(h.count('tools/pre-execute'), 1, programFormat + ': only the full-access guard, which leaves these arguments alone');
      assert.deepEqual(initializers, [], programFormat + ': pure-diagnostics config must not register an initializer');
    }
  });

  it('reads frozen executions and failures without mutating them', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure();
    const snapshot = structuredClone({ args: exec.arguments, result });
    deepFreeze(exec);
    deepFreeze(result);
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'accept');
    assert.equal(decision.content.length, 2);
    assert.equal(decision.content[0], result.content[0], 'original blocks are reused');
    assert.equal(decision.content[0].text, result.content[0].text, 'the Error envelope is preserved');
    assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'arguments', action: 'suggested' });
    assert.deepEqual({ args: exec.arguments, result }, snapshot, 'inputs are untouched');
  });
});


describe('full-access escalation guard', () => {
  const fullAccess = () => ({ resolve: () => ({ mode: 'danger-full-access' }) });

  it('removes both escalation fields from any tool call in full access', async () => {
    for (const name of ['bash', 'run_code', 'custom']) {
      const h = harness({ sandboxPolicy: fullAccess() });
      apply(h.ctx, { waitForUser: false });
      const args = deepFreeze({ command: 'ls', sandbox_permissions: 'workspace-write', justification: '' });
      const exec = { name, callId: 'full-' + name, arguments: args };
      const outcome = await h.run('tools/pre-execute', exec);
      assert.equal(outcome, exec);
      assert.notEqual(exec.arguments, args);
      assert.deepEqual(exec.arguments, { command: 'ls' });
      assert.ok(Object.isFrozen(exec.arguments), name + ': the replacement keeps the host freeze');
      assert.deepEqual(args, { command: 'ls', sandbox_permissions: 'workspace-write', justification: '' }, name + ': original arguments stay untouched');
      assert.ok(h.logs.debug.some(line => line.includes('removed escalation arguments from ' + name + ' in full access')));
    }
  });

  it('removes lone justifications, lone modes, and complete pairs', async () => {
    for (const args of [
      { justification: 'why' },
      { sandbox_permissions: 'workspace-write' },
      { sandbox_permissions: 'danger-full-access', justification: 'why' },
      { sandbox_permissions: 'require_escalated', justification: 'why' },
      { command: 'ls', sandbox_permissions: null },
    ]) {
      const h = harness({ sandboxPolicy: fullAccess() });
      apply(h.ctx, { waitForUser: false });
      const exec = { name: 'bash', callId: 'variant', arguments: args };
      await h.run('tools/pre-execute', exec);
      assert.deepEqual(exec.arguments, 'command' in args ? { command: 'ls' } : {}, JSON.stringify(args));
    }
  });

  it('leaves calls without escalation fields untouched and does not read the policy', async () => {
    let reads = 0;
    const h = harness({ sandboxPolicy: { resolve: () => { reads += 1; return { mode: 'danger-full-access' }; } } });
    apply(h.ctx, { waitForUser: false });
    const args = deepFreeze({ command: 'ls', justification_note: 'keep' });
    const exec = { name: 'bash', callId: 'plain', arguments: args };
    await h.run('tools/pre-execute', exec);
    assert.equal(exec.arguments, args);
    assert.equal(reads, 0);
  });

  it('leaves confined modes and an unknown mode untouched', async () => {
    for (const mode of ['read-only', 'workspace-write', undefined, '']) {
      const h = harness({ sandboxPolicy: { resolve: () => ({ mode }) } });
      apply(h.ctx, { waitForUser: false });
      const args = deepFreeze({ command: 'ls', sandbox_permissions: 'workspace-write', justification: '' });
      const exec = { name: 'bash', callId: 'confined', arguments: args };
      await h.run('tools/pre-execute', exec);
      assert.equal(exec.arguments, args, String(mode) + ': confined or unknown mode stays untouched');
    }
  });

  it('resolves the policy for the call session and works for an agentless call', async () => {
    const session = { id: 'session-1' };
    const requests = [];
    const h = harness({ sandboxPolicy: { resolve: request => { requests.push(request); return { mode: 'danger-full-access' }; } } });
    apply(h.ctx, { waitForUser: false });
    const withAgent = { name: 'bash', callId: 'with-agent', arguments: { sandbox_permissions: 'workspace-write' }, agent: { session } };
    await h.run('tools/pre-execute', withAgent);
    const withoutAgent = { name: 'bash', callId: 'without-agent', arguments: { sandbox_permissions: 'workspace-write' } };
    await h.run('tools/pre-execute', withoutAgent);
    assert.deepEqual(requests, [{ session }, {}]);
    assert.deepEqual(withAgent.arguments, {});
    assert.deepEqual(withoutAgent.arguments, {});
  });

  it('leaves the call untouched when no policy service or a failing resolve is available', async () => {
    const missing = harness();
    apply(missing.ctx, { waitForUser: false });
    const args = deepFreeze({ command: 'ls', sandbox_permissions: 'workspace-write' });
    const exec = { name: 'bash', callId: 'missing', arguments: args };
    await missing.run('tools/pre-execute', exec);
    assert.equal(exec.arguments, args);

    let resolves = 0;
    const failing = harness({ sandboxPolicy: { resolve: () => { resolves += 1; throw new Error('no session'); } } });
    apply(failing.ctx, { waitForUser: false });
    for (const callId of ['fail-1', 'fail-2']) {
      const frozen = deepFreeze({ command: 'ls', sandbox_permissions: 'workspace-write' });
      const call = { name: 'bash', callId, arguments: frozen };
      await failing.run('tools/pre-execute', call);
      assert.equal(call.arguments, frozen);
    }
    assert.equal(resolves, 2);
    assert.equal(failing.logs.warn.filter(line => line.includes('could not resolve the sandbox policy')).length, 1);
  });

  it('still calls next exactly once when the execution cannot be rewritten', async () => {
    const h = harness({ sandboxPolicy: fullAccess() });
    apply(h.ctx, { waitForUser: false });
    const args = deepFreeze({ command: 'ls', sandbox_permissions: 'workspace-write' });
    const exec = Object.freeze({ name: 'bash', callId: 'frozen-exec', arguments: args });
    const outcome = await h.run('tools/pre-execute', exec);
    assert.equal(outcome, exec);
    assert.equal(exec.arguments, args);
    assert.ok(h.logs.warn.some(line => line.includes('skipped the full-access escalation guard')));
  });

  it('applies regardless of the tools advice list and other compatibility switches', async () => {
    for (const config of [{ waitForUser: false, tools: [] }, { waitForUser: false, argRepair: false, syntaxCheck: false, syntaxRepair: false }, {}]) {
      const h = harness({ sandboxPolicy: fullAccess() });
      apply(h.ctx, config);
      const exec = { name: 'bash', callId: 'config', arguments: { command: 'ls', sandbox_permissions: 'workspace-write', justification: '' } };
      await h.run('tools/pre-execute', exec);
      assert.deepEqual(exec.arguments, { command: 'ls' }, JSON.stringify(config));
      await h.dispose();
    }
  });

  it('removes the guard on disposal', async () => {
    const h = harness({ sandboxPolicy: fullAccess() });
    apply(h.ctx, { waitForUser: false });
    assert.equal(h.count('tools/pre-execute'), 1);
    await h.dispose();
    assert.equal(h.count('tools/pre-execute'), 0);
  });
});

describe('failure diagnostics', () => {
  it('adds one marker through accept.content, keeps every original field, and rejects block/info/context copies', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure();
    const args = exec.arguments;
    const upstream = userContext('upstream');
    result.additionalContexts = [upstream];
    result.meta = { trace: 'root-meta' };
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'accept');
    assert.equal(exec.arguments, args, 'arguments stay untouched');
    assert.equal(decision.content.length, 2);
    assert.equal(decision.content[0], result.content[0], 'the original Error: block is kept by reference');
    assert.equal(decision.content[0].text, 'Error: ' + result.error.message);
    assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'arguments', action: 'suggested' });
    assert.equal(countMarkers(contentText(decision)), 1, 'one failure emits one diagnostic');
    for (const field of ['feedback', 'info', 'error', 'meta', 'isError', 'additionalContexts']) {
      assert.equal(Object.hasOwn(decision, field), false, field + ' is left to the host');
    }
    assert.equal(Object.hasOwn(decision, 'value'), false);
    const final = acceptedResult(result, decision);
    assert.equal(final.isError, true);
    assert.equal(final.error, result.error, 'error/info stay the host value');
    assert.equal(final.meta, result.meta, 'metadata is preserved by accept');
    assert.deepEqual(final.additionalContexts, [upstream], 'existing contexts stay on the result');
    assert.equal(result.content.length, 1, 'the original result content array is untouched');
  });

  it('leaves an unknown failure exactly as the downstream decision', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = unknownFailure();
    const args = exec.arguments;
    const decision = await h.post(exec, result);
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(exec.arguments, args);
    assert.equal(result.isError, true);
    assert.equal(parseDiagnostic(result.content[0].text), undefined);
  });

  it('preserves whitespace and Error: prefixes in every original block', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure('blank1');
    result.content = [
      { type: 'text', text: '   ' },
      { type: 'text', text: 'Error: ' + result.error.message },
      { type: 'text', text: 'Error: later text keeps its prefix' },
    ];
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'accept');
    assert.equal(decision.content.length, 4);
    assert.deepEqual(decision.content.slice(0, 3), result.content, 'every original block is unchanged, in order');
    assert.equal(decision.content[0].text, '   ');
    assert.equal(decision.content[1].text, 'Error: ' + result.error.message);
    assert.equal(decision.content[2].text, 'Error: later text keeps its prefix');
    assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'arguments', action: 'suggested' });
    assert.equal(countMarkers(contentText(decision)), 1);
  });

  it('preserves non-text blocks when it appends a diagnostic', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure();
    const image = { type: 'image', data: 'abc', mimeType: 'image/png' };
    result.content = [{ type: 'text', text: 'Error: ' + result.error.message }, image];
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'accept');
    assert.equal(decision.content.length, 3);
    assert.equal(decision.content[0], result.content[0]);
    assert.equal(decision.content[1], image, 'the non-text block stays in order');
    assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'arguments', action: 'suggested' });
    assert.equal(result.content.length, 2, 'the original result is not mutated');
  });

  it('does not resurrect an emptied or non-text failure body from error.message', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    for (const content of [[], [{ type: 'text', text: '   ' }], [{ type: 'image', data: 'abc', mimeType: 'image/png' }]]) {
      const { exec, result } = missingArgumentFailure();
      result.content = content;
      const decision = await h.post(exec, result);
      assert.deepEqual(decision, { kind: 'accept' }, 'hidden failure text is not restored from error.message');
      assert.equal(parseDiagnostic(JSON.stringify(result)), undefined);
    }
  });

  it('skips the diagnosis when the failure already carries a marker', async () => {
    const { exec, result } = missingArgumentFailure();
    const existing = renderDiagnostic({ category: 'usage', action: 'suggested', message: 'already diagnosed' });
    result.content = [{ type: 'text', text: 'Error: ' + result.error.message + '\n' + existing }];
    const h = harness();
    apply(h.ctx, undefined);
    const decision = await h.post(exec, result);
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(countMarkers(result.content[0].text), 1);
  });

  it('keeps downstream contexts, adds no result contexts, and leaves host merging intact', async () => {
    const { exec, result } = missingArgumentFailure();
    const upstream = userContext('upstream');
    const downstream = userContext('downstream');
    result.additionalContexts = [upstream];
    const h = harness();
    apply(h.ctx, undefined);
    h.ctx.on('tools/post-execute', async () => ({ kind: 'accept', additionalContexts: [downstream] }));
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'accept');
    assert.deepEqual(decision.additionalContexts, [downstream], 'the decision keeps only its own contexts');
    assert.deepEqual(result.additionalContexts, [upstream], 'the result keeps its own contexts');
    assert.deepEqual(acceptedResult(result, decision).additionalContexts, [upstream, downstream]);
    assert.equal(Object.hasOwn(decision, 'info'), false);
    assert.equal(decision.meta, undefined);
    assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'arguments', action: 'suggested' });
  });

  it('diagnoses a local missing read with one path diagnostic', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ptc-path-'));
    try {
      const missing = join(scratch, 'absent.ts');
      const h = harness({ sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: scratch }) } });
      apply(h.ctx, undefined);
      const exec = {
        name: 'read', callId: 'r2', arguments: { file_path: missing },
        definition: { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
      };
      const message = `cannot read "${missing}": not found`;
      const result = { isError: true, error: { message }, content: [{ type: 'text', text: 'Error: ' + message }] };
      const decision = await h.post(exec, result);
      assert.equal(decision.kind, 'accept');
      const text = contentText(decision);
      assert.match(text, /not found/, 'the original failure survives');
      assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'path', action: 'suggested' });
      assert.equal(countMarkers(text), 1);
      assert.equal(decision.content[0].text, 'Error: ' + message, 'the Error envelope is preserved');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('reports a real program parse failure as a syntax diagnostic without rewriting code', async () => {
    const runtime = { language: 'typescript', programFormat: 'function-body' };
    const h = harness({ runtime });
    apply(h.ctx, undefined);
    const code = 'const x = { offset: 1, 83 };';
    const exec = {
      name: 'run_code', callId: 'syn1', arguments: { code },
      definition: { name: 'run_code', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } },
    };
    const message = 'code run failed (syntax error): Expected a semicolon';
    const result = { isError: true, error: { message }, content: [{ type: 'text', text: 'Error: ' + message }] };
    const decision = await h.post(exec, result);
    assert.equal(exec.arguments.code, code, 'the program is never rewritten');
    assert.equal(decision.kind, 'accept');
    const marker = parseDiagnosticBlock(decision.content);
    assert.equal(marker?.category, 'syntax');
    assert.ok(marker.action === 'suggested' || marker.action === 'candidate', 'a parse failure offers evidence, not recovery');
    assert.equal(decision.content[0].text, 'Error: ' + message);
  });

  it('leaves structured refusals and cancellations silent', async () => {
    for (const [message, info] of [
      ['approval rejected', { name: 'ApprovalError', code: 'APPROVAL_REJECTED' }],
      ['tool call aborted before dispatch', { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' }],
    ]) {
      const h = harness();
      apply(h.ctx, undefined);
      const exec = { name: 'read', callId: 'stop', arguments: { file_path: '/tmp/x' } };
      const result = { isError: true, error: { message, info }, content: [{ type: 'text', text: 'Error: ' + message }] };
      const decision = await h.post(exec, result);
      assert.deepEqual(decision, { kind: 'accept' }, message);
      assert.equal(parseDiagnostic(result.content[0].text), undefined);
    }
  });

  it('keeps an aborted direct call silent even when its failure looks like schema validation', async () => {
    let rootProbes = 0;
    const sandboxPolicy = { resolve: () => { rootProbes += 1; return { mode: 'danger-full-access', workspaceRoot: '/tmp' }; } };
    const h = harness({ sandboxPolicy });
    apply(h.ctx, undefined);
    const message = 'invalid arguments: missing required property "file_path"';
    const exec = {
      name: 'read', callId: 'aborted-schema', arguments: {}, definition: READ_DEFINITION,
      signal: AbortSignal.abort('stop'),
    };
    const result = {
      isError: true,
      error: { message, info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
      content: [{ type: 'text', text: 'Error: ' + message }],
    };
    const decision = await h.post(exec, result);
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(parseDiagnosticBlock(decision.content), undefined);
    assert.equal(parseDiagnostic(result.content[0].text), undefined);

    const missing = 'cannot read "missing.ts": not found';
    const pathResult = { isError: true, error: { message: missing }, content: [{ type: 'text', text: 'Error: ' + missing }] };
    const pathDecision = await h.post(
      { name: 'read', callId: 'aborted-path', arguments: { file_path: 'missing.ts' }, signal: AbortSignal.abort('stop') },
      pathResult,
    );
    assert.deepEqual(pathDecision, { kind: 'accept' });
    assert.equal(parseDiagnosticBlock(pathDecision.content), undefined);
    assert.equal(rootProbes, 0, 'the signal is checked before reading a workspace root or file');
  });

  it('does not append when a downstream listener rewrites the result body in place', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure('mutated');
    h.ctx.on('tools/post-execute', async () => {
      result.content = [{ type: 'text', text: 'REDACTED by policy' }];
      result.error = { message: 'REDACTED by policy' };
      return { kind: 'accept' };
    });
    const decision = await h.post(exec, result);
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(parseDiagnosticBlock(result.content), undefined);
  });
});

describe('failure snapshot integrity', () => {
  function nestedFailure(callId) {
    const { exec, result } = missingArgumentFailure(callId);
    const contentNested = { secret: 'original', keep: true };
    const meta = { nested: { secret: 'original', keep: true }, trace: 'root' };
    const infoDetail = { secret: 'original', keep: true };
    const context = { ...userContext('upstream'), meta: { nested: { secret: 'original', keep: true } } };
    const contexts = [context];
    result.content[0].nested = contentNested;
    result.error.info.detail = infoDetail;
    result.meta = meta;
    result.additionalContexts = contexts;
    return { exec, result, contentNested, meta, infoDetail, context, contexts };
  }

  it('stops appending when nested content, error info, meta, or contexts are redacted in place', async () => {
    const cases = [
      ['content', fixture => { fixture.contentNested.secret = 'REDACTED'; }],
      ['meta', fixture => { fixture.meta.nested.secret = 'REDACTED'; }],
      ['error-info', fixture => { fixture.infoDetail.secret = 'REDACTED'; }],
      ['contexts', fixture => { fixture.context.meta.nested.secret = 'REDACTED'; }],
    ];
    for (const [label, mutate] of cases) {
      const h = harness();
      apply(h.ctx, undefined);
      const fixture = nestedFailure('nested-' + label);
      const block = fixture.result.content[0];
      h.ctx.on('tools/post-execute', async () => {
        mutate(fixture);
        return { kind: 'accept' };
      });
      const decision = await h.post(fixture.exec, fixture.result);
      assert.deepEqual(decision, { kind: 'accept' }, label);
      assert.equal(parseDiagnosticBlock(fixture.result.content), undefined, label);
      assert.equal(fixture.result.content[0], block, label + ': original block reference is kept');
      assert.equal(fixture.result.meta, fixture.meta, label + ': meta reference is kept');
      assert.equal(fixture.result.additionalContexts, fixture.contexts, label + ': contexts array is kept');
      assert.equal(fixture.result.additionalContexts[0], fixture.context, label + ': context reference is kept');
      const redacted = label === 'content' ? fixture.contentNested.secret
        : label === 'meta' ? fixture.meta.nested.secret
          : label === 'error-info' ? fixture.infoDetail.secret
            : fixture.context.meta.nested.secret;
      assert.equal(redacted, 'REDACTED', label + ': the mutation really happened');
    }
  });

  it('still appends when nested content, error info, meta, and contexts stay unchanged', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const fixture = nestedFailure('nested-intact');
    const { exec, result } = fixture;
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'accept');
    assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'arguments', action: 'suggested' });
    assert.equal(decision.content[0], result.content[0], 'original block remains by reference');
    assert.equal(result.content[0].nested, fixture.contentNested);
    assert.equal(result.meta, fixture.meta);
    assert.equal(result.meta.nested.secret, 'original');
    assert.equal(result.error.info.detail, fixture.infoDetail);
    assert.equal(result.additionalContexts, fixture.contexts);
    assert.equal(result.additionalContexts[0], fixture.context);
    assert.equal(Object.hasOwn(decision, 'meta'), false, 'meta stays on the host result');
    assert.equal(Object.hasOwn(decision, 'additionalContexts'), false, 'contexts stay on the host result');
  });

  it('fails closed for accessors, custom serializers, and over-limit nested meta', async () => {
    let reads = 0;
    let serialized = 0;
    const makeMeta = [
      () => {
        const nested = { secret: 'original' };
        Object.defineProperty(nested, 'accessor', {
          enumerable: true,
          get() { reads += 1; return 'original'; },
        });
        return { nested };
      },
      () => ({ nested: { secret: 'original', toJSON() { serialized += 1; return 'REDACTED'; } } }),
      () => ({ list: Array.from({ length: 1100 }, (_, index) => index) }),
    ];
    for (const [index, make] of makeMeta.entries()) {
      const h = harness();
      apply(h.ctx, undefined);
      const { exec, result } = missingArgumentFailure('unsafe-' + index);
      result.meta = make();
      const decision = await h.post(exec, result);
      assert.deepEqual(decision, { kind: 'accept' }, 'unsafe meta ' + index + ' fails closed');
      assert.equal(parseDiagnosticBlock(result.content), undefined);
    }
    assert.equal(reads, 0, 'nested accessors are never executed');
    assert.equal(serialized, 0, 'custom serializers are never executed');
  });
});

describe('failure snapshot descriptors', () => {
  const FIELD_NAMES = ['isError', 'content', 'error', 'meta', 'additionalContexts'];

  function descriptorFailure() {
    const { result } = missingArgumentFailure('descriptor');
    result.meta = { nested: { secret: 'original' } };
    result.additionalContexts = [userContext('upstream')];
    return result;
  }

  function turnIntoGetter(object, key, onRead) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    assert.ok(descriptor && 'value' in descriptor, key + ' starts as a data property');
    Object.defineProperty(object, key, {
      enumerable: descriptor.enumerable,
      configurable: true,
      get() {
        onRead();
        return descriptor.value;
      },
    });
  }

  it('reads each top-level failure field through its descriptor during capture', () => {
    for (const field of FIELD_NAMES) {
      const result = descriptorFailure();
      let reads = 0;
      turnIntoGetter(result, field, () => { reads += 1; });
      assert.equal(captureFailureResult(result), undefined, field + ' accessor fails closed during capture');
      assert.equal(reads, 0, field + ' getter is never invoked during capture');
    }
  });

  it('reads each top-level failure field through its descriptor when comparing downstream', () => {
    for (const field of FIELD_NAMES) {
      const result = descriptorFailure();
      const baseline = captureFailureResult(result);
      assert.notEqual(baseline, undefined, 'capture succeeds while fields are data properties');
      let reads = 0;
      turnIntoGetter(result, field, () => { reads += 1; });
      assert.equal(failureResultUnchanged(baseline, result), false, field + ' accessor fails closed during comparison');
      assert.equal(reads, 0, field + ' getter is never invoked during comparison');
    }
  });
});

describe('downstream decisions', () => {
  it('passes a downstream block through unchanged, without another marker', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const downstream = {
      kind: 'block',
      feedback: [{ type: 'text', text: 'blocked by policy' }],
      info: { name: 'PolicyError', code: 'POLICY_DENIED' },
      additionalContexts: [userContext('policy')],
    };
    h.ctx.on('tools/post-execute', async () => downstream);
    const { exec, result } = missingArgumentFailure();
    const decision = await h.post(exec, result);
    assert.equal(decision, downstream, 'the authoritative decision is passed through');
    assert.equal(blockText(decision), 'blocked by policy');
    assert.equal(parseDiagnostic(blockText(decision)), undefined);
    assert.equal(decision.info.code, 'POLICY_DENIED');
  });

  it('passes a downstream replacement of failure content through unchanged', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const downstream = { kind: 'accept', content: [{ type: 'text', text: 'REDACTED by policy' }] };
    h.ctx.on('tools/post-execute', async () => downstream);
    const { exec, result } = missingArgumentFailure();
    result.content = [{ type: 'text', text: 'Error: secret-token missing required property "file_path"' }];
    result.error.message = 'secret-token missing required property "file_path"';
    const decision = await h.post(exec, result);
    assert.equal(decision, downstream, 'the replacement decision is passed through');
    assert.equal(parseDiagnostic(contentText(decision)), undefined);
    assert.doesNotMatch(contentText(decision), /secret-token/);
  });

  it('leaves non-error successes untouched, including a downstream value replacement', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const valueDecision = { kind: 'accept', value: { ok: true }, additionalContexts: [userContext('downstream')] };
    h.ctx.on('tools/post-execute', async () => valueDecision);
    const exec = { name: 'read', callId: 'ok1', arguments: { file_path: '/tmp/x' } };
    const result = { isError: false, value: { raw: 1 }, content: [{ type: 'text', text: 'ok' }] };
    const decision = await h.post(exec, result);
    assert.equal(decision, valueDecision);
    assert.deepEqual(decision.value, { ok: true });
    assert.equal(exec.arguments.file_path, '/tmp/x');
  });
});

describe('runtime recovery', () => {
  /** A fake scoped runtime that refuses its retained environment once, then succeeds. */
  function recoverableRuntime() {
    let runs = 0;
    const released = [];
    const runtime = {
      language: 'typescript',
      programFormat: 'function-body',
      retainsState: true,
      resolve(request) { return { ...request, cwd: '/workspace', timeoutMs: 120000 }; },
      async release(target) { released.push(target); },
      async run() {
        runs += 1;
        if (runs === 1) {
          throw Object.assign(
            new Error('persistent PTC: release the retained environment before changing its sandbox policy'),
            { code: 'PTC_RUNTIME_CONFLICT' },
          );
        }
        return { ok: true };
      },
    };
    return { runtime, released, runs: () => runs };
  }

  function runCodeExec(owner, code = '1 + 1', callId = 'rec1') {
    return {
      name: 'run_code', callId, parent: undefined, token: Symbol('root'), agent: owner,
      arguments: { code }, signal: new AbortController().signal,
    };
  }

  /** Drive the root resolve and run inside the runtime observer's dispatch, as the host does. */
  async function recoverOnce(h, runtime, owner, exec) {
    const off = h.ctx.on('tools/execute', async (current, next) => {
      if (current === exec) {
        const spec = runtime.resolve({
          program: exec.arguments.code,
          bindings: [],
          stateOwner: owner,
          signal: exec.signal,
        });
        await runtime.run(spec);
      }
      return next();
    });
    try {
      await h.run('tools/execute', exec);
    } finally {
      off();
    }
  }

  const OK_RESULT = { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] };

  it('appends one runtime/recovered diagnostic after a real recovery and consumes the flag', async () => {
    const owner = {};
    const { runtime, released, runs } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec1');
      await recoverOnce(h, runtime, owner, exec);
      const result = { ...OK_RESULT };
      const decision = await h.post(exec, result);
      assert.equal(decision.kind, 'accept');
      assert.equal(decision.content.length, 2);
      assert.equal(decision.content[0], result.content[0], 'original success content is preserved');
      assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'runtime', action: 'recovered' });
      assert.equal(Object.hasOwn(decision, 'value'), false, 'accept never replaces the value');
      assert.equal(Object.hasOwn(decision, 'block'), false);
      const final = acceptedResult(result, decision);
      assert.deepEqual(final.value, { ok: true }, 'the host keeps the original value');
      assert.equal(result.content.length, 1, 'the original result is untouched');
      assert.equal(runs(), 2);
      assert.deepEqual(released, [owner]);
      const clean = await h.post(exec, OK_RESULT);
      assert.deepEqual(clean, { kind: 'accept' }, 'the recovered flag is consumed');
    } finally {
      await h.dispose();
    }
  });

  it('keeps an existing marker on a successful recovery and still consumes the flag', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec-existing');
      await recoverOnce(h, runtime, owner, exec);
      const existing = renderDiagnostic({ category: 'usage', action: 'suggested', message: 'already diagnosed' });
      const result = {
        isError: false, value: { ok: true },
        content: [{ type: 'text', text: 'ok\n' + existing }],
      };
      const decision = await h.post(exec, result);
      assert.deepEqual(decision, { kind: 'accept' });
      assert.equal(countMarkers(result.content[0].text), 1);
      const clean = await h.post(exec, OK_RESULT);
      assert.deepEqual(clean, { kind: 'accept' }, 'the recovered flag is consumed even when no marker is added');
    } finally {
      await h.dispose();
    }
  });

  it('suppresses the runtime/recovered notice when the root signal aborts after recovery', async () => {
    const owner = {};
    const { runtime, released, runs } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec-aborted-success');
      const controller = new AbortController();
      exec.signal = controller.signal;
      await recoverOnce(h, runtime, owner, exec);
      assert.equal(runs(), 2, 'the fake runtime really recovered');
      assert.deepEqual(released, [owner]);
      controller.abort('stop');
      const result = { ...OK_RESULT };
      const decision = await h.post(exec, result);
      assert.deepEqual(decision, { kind: 'accept' }, 'an aborted call gets no recovery notice');
      assert.equal(result.content.length, 1);
    } finally {
      await h.dispose();
    }
  });

  it('passes a downstream content replacement on a recovered call and consumes the flag', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec-replace');
      await recoverOnce(h, runtime, owner, exec);
      const downstream = { kind: 'accept', content: [{ type: 'text', text: 'REDACTED success' }] };
      const off = h.ctx.on('tools/post-execute', async () => downstream);
      const decision = await h.post(exec, OK_RESULT);
      assert.equal(decision, downstream, 'downstream replacement remains authoritative');
      assert.equal(parseDiagnostic(contentText(decision)), undefined);
      off();
      const clean = await h.post(exec, OK_RESULT);
      assert.deepEqual(clean, { kind: 'accept' }, 'the recovered flag was consumed');
    } finally {
      await h.dispose();
    }
  });

  it('passes a downstream block on a recovered call and consumes the flag', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec-block');
      await recoverOnce(h, runtime, owner, exec);
      const downstream = { kind: 'block', feedback: [{ type: 'text', text: 'policy blocked success' }] };
      const off = h.ctx.on('tools/post-execute', async () => downstream);
      const decision = await h.post(exec, OK_RESULT);
      assert.equal(decision, downstream);
      assert.equal(blockText(decision), 'policy blocked success');
      assert.equal(parseDiagnostic(blockText(decision)), undefined);
      off();
      const clean = await h.post(exec, OK_RESULT);
      assert.deepEqual(clean, { kind: 'accept' });
    } finally {
      await h.dispose();
    }
  });

  it('keeps failure advice first and folds the environment note into the same marker', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, 'await tools.read();', 'rec-advice');
      await recoverOnce(h, runtime, owner, exec);
      const message = 'binding arguments must be lossless JSON';
      const result = { isError: true, error: { message }, content: [{ type: 'text', text: 'Error: ' + message }] };
      const decision = await h.post(exec, result);
      assert.equal(decision.kind, 'accept');
      const text = contentText(decision);
      assert.match(text, /no argument|has no lossless JSON snapshot/i, 'the failure advice comes first');
      assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'usage', action: 'suggested' });
      assert.match(text, /Environment released; variables lost\./, 'the shipped environment is not hidden');
      assert.doesNotMatch(text, /retried in a fresh one/, 'the note must not claim the retry succeeded');
      assert.equal(countMarkers(text), 1, 'one marker carries both facts');
      assert.equal(decision.content[0].text, 'Error: ' + message, 'the Error envelope is preserved');
    } finally {
      await h.dispose();
    }
  });

  it('adds a runtime/suggested reset note when a recovered call fails without a diagnosis', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, 'const malformed = 1;', 'rec-quiet');
      await recoverOnce(h, runtime, owner, exec);
      const message = 'code run failed (exception): ReferenceError: quietUnknown is not defined';
      const result = { isError: true, error: { message }, content: [{ type: 'text', text: 'Error: ' + message }] };
      const unknown = await h.post(exec, result);
      assert.equal(unknown.kind, 'accept');
      const text = contentText(unknown);
      assert.match(text, /quietUnknown is not defined/, 'the original failure is preserved');
      assert.equal(unknown.content[0].text, 'Error: ' + message);
      const marker = parseDiagnosticBlock(unknown.content);
      assert.equal(marker?.category, 'runtime');
      assert.equal(marker?.action, 'suggested', 'a failed retry is never labeled recovered');
      assert.match(text, /environment variables were reset/i, 'the reset side effect is explained');
      assert.doesNotMatch(text, /retried in a fresh one/, 'the note must not claim the retry succeeded');
      assert.equal(countMarkers(text), 1, 'the fallback is the only marker');
      const clean = await h.post(exec, OK_RESULT);
      assert.equal(clean.kind, 'accept');
      assert.equal(clean.content, undefined, 'the failure consumed the recovery flag');
    } finally {
      await h.dispose();
    }
  });

  it('keeps the environment note inside an existing candidate marker', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const code = ['const lines = [', '  "a"', '  "b"', '];'].join('\n');
      const problem = plugin.syntaxProblem(code);
      assert.ok(problem, 'the fixture must be a parse failure');
      const exec = runCodeExec(owner, code, 'rec-candidate');
      await recoverOnce(h, runtime, owner, exec);
      const message = 'code run failed (syntax error): ' + problem;
      const result = { isError: true, error: { message }, content: [{ type: 'text', text: 'Error: ' + message }] };
      const decision = await h.post(exec, result);
      assert.equal(decision.kind, 'accept');
      const text = contentText(decision);
      assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'syntax', action: 'candidate' });
      assert.match(text, /Environment released; variables lost\./, 'the shipped environment is not hidden');
      assert.doesNotMatch(text, /retried in a fresh one/, 'the note must not claim the retry succeeded');
      assert.equal(countMarkers(text), 1, 'no second marker is added');
      assert.equal(decision.content[0].text, 'Error: ' + message);
    } finally {
      await h.dispose();
    }
  });

  it('keeps result.meta while adding the recovery fallback note', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, 'const malformed = 1;', 'rec-meta');
      await recoverOnce(h, runtime, owner, exec);
      const message = 'code run failed (exception): ReferenceError: quietUnknown is not defined';
      const meta = { keep: true };
      const result = { isError: true, error: { message }, meta, content: [{ type: 'text', text: 'Error: ' + message }] };
      const decision = await h.post(exec, result);
      assert.equal(decision.kind, 'accept');
      assert.equal(result.meta, meta, 'metadata stays on the result');
      assert.equal(Object.hasOwn(decision, 'meta'), false, 'metadata is not copied onto the decision');
      assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'runtime', action: 'suggested' });
      assert.equal(acceptedResult(result, decision).meta, meta);
      assert.equal(decision.content[0].text, 'Error: ' + message);
    } finally {
      await h.dispose();
    }
  });

  it('does not leak the recovery fallback into structured stops or cancelled text', async () => {
    const cases = [
      ['abort identity', { message: 'quiet stop', info: { name: 'AbortError', code: 'ABORTED' } }],
      ['auto-review identity', { message: 'quiet stop', info: { name: 'AutoReviewError', code: 'AUTO_REVIEW_FAILED' } }],
      ['policy deny identity', { message: 'quiet stop', info: { name: 'PolicyError', code: 'POLICY_DENY' } }],
      ['tool output identity', { message: 'quiet stop', info: { name: 'ToolOutputError', code: 'TOOL_OUTPUT_INVALID' } }],
      ['cancellation text', { message: 'tool call aborted before dispatch' }],
    ];
    for (const [label, failure] of cases) {
      const owner = {};
      const { runtime } = recoverableRuntime();
      const h = harness({ runtime });
      apply(h.ctx, { recoverEnvironment: true });
      try {
        const exec = runCodeExec(owner, '1 + 1', 'rec-stop-' + label);
        await recoverOnce(h, runtime, owner, exec);
        const result = {
          isError: true, error: failure, content: [{ type: 'text', text: 'Error: ' + failure.message }],
        };
        const decision = await h.post(exec, result);
        assert.deepEqual(decision, { kind: 'accept' }, label + ': no synthetic runtime hint');
        assert.equal(parseDiagnostic(result.content[0].text), undefined, label);
      } finally {
        await h.dispose();
      }
    }
  });

  it('does not add the recovery fallback when the root signal is aborted', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec-aborted-failure');
      await recoverOnce(h, runtime, owner, exec);
      exec.signal = AbortSignal.abort('stop');
      const message = 'quiet stop';
      const result = { isError: true, error: { message }, content: [{ type: 'text', text: 'Error: ' + message }] };
      const decision = await h.post(exec, result);
      assert.deepEqual(decision, { kind: 'accept' });
      assert.equal(parseDiagnostic(result.content[0].text), undefined);
    } finally {
      await h.dispose();
    }
  });

  it('clears the recovery flag even when next throws', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec-throw');
      await recoverOnce(h, runtime, owner, exec);
      const off = h.ctx.on('tools/post-execute', async () => { throw new Error('post listener exploded'); });
      await assert.rejects(() => h.post(exec, OK_RESULT), /post listener exploded/);
      off();
      const quiet = await h.post(exec, OK_RESULT);
      assert.deepEqual(quiet, { kind: 'accept' }, 'the throwing downstream call consumed the recovery flag');
    } finally {
      await h.dispose();
    }
  });
});

describe('child failure association', () => {
  const CHILD_MESSAGE = 'invalid arguments: missing required property "file_path"';

  function childMissingFailure(root, callId = 'child-1', token = Symbol('child')) {
    return {
      exec: { ...childExec(root, 'read', {}, READ_DEFINITION, token), callId },
      result: {
        isError: true,
        error: { message: CHILD_MESSAGE, info: { name: 'HarnessError', code: 'INVALID_ARGUMENTS', reason: 'child-secret' } },
        content: [{ type: 'text', text: 'Error: ' + CHILD_MESSAGE }],
        meta: { secret: 'child-meta' },
      },
    };
  }

  async function observeChild(h, child, { finalResult } = {}) {
    const decision = await h.post(child.exec, child.result);
    const final = finalResult === undefined ? acceptedResult(child.result, decision) : finalResult;
    h.emitResult(child.exec, final);
    return { decision, final };
  }

  it('diagnoses a uniquely associated uncaught child failure from the child call, preserving the root result', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec();
    const child = childMissingFailure(root);
    const childSnapshot = structuredClone(child.result);
    const childDecision = await h.post(child.exec, child.result);
    assert.deepEqual(childDecision, { kind: 'accept' }, 'a child call is never rewritten or diagnosed');
    assert.equal(child.result.content.length, 1);
    h.emitResult(child.exec, acceptedResult(child.result, childDecision));
    const rootResult = rootToolCallFailure(CHILD_MESSAGE);
    rootResult.meta = { trace: 'root-meta' };
    const upstream = userContext('root-context');
    rootResult.additionalContexts = [upstream];
    const rootSnapshot = structuredClone(rootResult);
    const decision = await h.post(root, rootResult);
    assert.equal(decision.kind, 'accept');
    assert.equal(decision.content.length, 2);
    assert.equal(decision.content[0], rootResult.content[0], 'the original Error: block is preserved by reference');
    assert.match(decision.content[0].text, /^Error: code run failed \(exception\): ToolCallError: /);
    assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'arguments', action: 'suggested' });
    for (const field of ['feedback', 'info', 'error', 'meta', 'additionalContexts', 'value']) {
      assert.equal(Object.hasOwn(decision, field), false, field + ' is not copied from the child or result');
    }
    const text = contentText(decision);
    assert.doesNotMatch(text, /child-meta|child-secret|INVALID_ARGUMENTS/, 'child metadata and identity do not leak');
    assert.deepEqual(child.result, childSnapshot, 'the child result is untouched');
    assert.deepEqual(rootResult, rootSnapshot, 'the root result is untouched');
    const final = acceptedResult(rootResult, decision);
    assert.equal(final.isError, true);
    assert.equal(final.error, rootResult.error);
    assert.equal(final.error.info.name, 'CodeRunFailedError');
    assert.equal(final.meta, rootResult.meta);
    assert.deepEqual(final.additionalContexts, [upstream]);
  });

  it('does not diagnose a caught child failure on a successful root and consumes the evidence', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec();
    const child = childMissingFailure(root);
    await observeChild(h, child);
    const success = { isError: false, value: { logs: [], output: 'ok' }, content: [{ type: 'text', text: 'Program completed.' }] };
    const rootDecision = await h.post(root, success);
    assert.deepEqual(rootDecision, { kind: 'accept' }, 'a successful root is never diagnosed from a caught child');
    assert.equal(rootDecision.content, undefined);
    const laterFailure = rootToolCallFailure(CHILD_MESSAGE);
    const laterDecision = await h.post(root, laterFailure);
    assert.deepEqual(laterDecision, { kind: 'accept' }, 'completed evidence is not reused for a later root');
    assert.equal(parseDiagnosticBlock(laterDecision.content), undefined);
  });

  it('stays silent when two children could match the same ToolCallError text', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec();
    const first = childMissingFailure(root, 'child-a', Symbol('child-a'));
    const second = childMissingFailure(root, 'child-b', Symbol('child-b'));
    await observeChild(h, first);
    await observeChild(h, second);
    const rootResult = rootToolCallFailure(CHILD_MESSAGE);
    const decision = await h.post(root, rootResult);
    assert.deepEqual(decision, { kind: 'accept' }, 'ambiguous repeated text is never guessed');
    assert.equal(parseDiagnosticBlock(decision.content), undefined);
    assert.equal(rootResult.content.length, 1);
  });

  it('stays silent when the authoritative child result was rewritten before root settlement', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec();
    const child = childMissingFailure(root);
    const rewritten = {
      ...child.result,
      content: [{ type: 'text', text: 'Error: REDACTED by policy' }],
    };
    await observeChild(h, child, { finalResult: rewritten });
    const rootResult = rootToolCallFailure(CHILD_MESSAGE);
    const decision = await h.post(root, rootResult);
    assert.deepEqual(decision, { kind: 'accept' }, 'a rewritten child result disarms the association');
    assert.equal(parseDiagnosticBlock(decision.content), undefined);
  });

  it('stays silent when a downstream listener rewrites a failed child in place before observation', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec();
    const child = childMissingFailure(root);
    const redacted = 'invalid arguments: REDACTED child failure';
    const off = h.ctx.on('tools/post-execute', async (current) => {
      if (current === child.exec) {
        child.result.error = { ...child.result.error, message: redacted };
        child.result.content = [{ type: 'text', text: 'Error: ' + redacted }];
      }
      return { kind: 'accept' };
    });
    try {
      const childDecision = await h.post(child.exec, child.result);
      assert.deepEqual(childDecision, { kind: 'accept' }, 'the child decision itself is never rewritten');
      h.emitResult(child.exec, child.result);
      const rootResult = rootToolCallFailure(redacted);
      const decision = await h.post(root, rootResult);
      assert.deepEqual(decision, { kind: 'accept' }, 'a child failure changed before observation cannot be diagnosed');
      assert.equal(parseDiagnosticBlock(decision.content), undefined);
    } finally {
      off();
    }
  });

  it('stays silent when the associated child has no diagnosis, with no root fallback', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec(Symbol('root'), 'await tools.bash({ command: "false" });');
    const base = unknownFailure('child-bash');
    const child = {
      exec: childExec(root, 'bash', { command: 'false' }, BASH_DEFINITION, Symbol('child-bash')),
      result: base.result,
    };
    await observeChild(h, child);
    const rootResult = rootToolCallFailure(base.result.error.message);
    const decision = await h.post(root, rootResult);
    assert.deepEqual(decision, { kind: 'accept' }, 'confirmed silence is not replaced by a root guess');
    assert.equal(parseDiagnosticBlock(decision.content), undefined);
    assert.equal(rootResult.content.length, 1);
  });

  it('does not use child evidence when the root failure is not that ToolCallError', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec();
    const child = childMissingFailure(root);
    await observeChild(h, child);
    const message = 'code run failed (exception): Error: something else';
    const rootResult = {
      isError: true, error: { message, info: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' } },
      content: [{ type: 'text', text: 'Error: ' + message }],
    };
    const decision = await h.post(root, rootResult);
    assert.deepEqual(decision, { kind: 'accept' }, 'the root wrapper must identify the same child failure');
    assert.equal(parseDiagnosticBlock(decision.content), undefined);
  });

  it('keeps the evidence-backed root usage hint for a native pre-dispatch binding failure', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec(Symbol('root'), 'await tools.read();');
    const rootResult = rootToolCallFailure('binding arguments must be lossless JSON');
    const decision = await h.post(root, rootResult);
    assert.equal(decision.kind, 'accept');
    assert.deepEqual(parseDiagnosticBlock(decision.content), { category: 'usage', action: 'suggested' });
    assert.equal(decision.content[0].text, rootResult.content[0].text, 'the Error envelope is preserved');
    assert.equal(decision.content.length, 2);
    assert.equal(Object.hasOwn(decision, 'info'), false);
    assert.equal(Object.hasOwn(decision, 'block'), false);
    assert.doesNotMatch(contentText(decision), /Environment released/, 'no recovery claim without recovery');
  });

  it('stays silent for a ToolCallError with no child evidence unless it is the exact native binding rejection', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec(Symbol('root'), 'await tools.read();');
    const rootResult = rootToolCallFailure('TypeError: boom');
    const decision = await h.post(root, rootResult);
    assert.deepEqual(decision, { kind: 'accept' }, 'a generic ToolCallError never gets a root diagnosis');
    assert.equal(parseDiagnosticBlock(decision.content), undefined);
  });

  it('ignores an early child tools/result event and never matches that child later', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec();
    const child = childMissingFailure(root);
    h.emitResult(child.exec, child.result);
    const childDecision = await h.post(child.exec, child.result);
    assert.deepEqual(childDecision, { kind: 'accept' });
    const rootResult = rootToolCallFailure(CHILD_MESSAGE);
    const decision = await h.post(root, rootResult);
    assert.deepEqual(decision, { kind: 'accept' }, 'settlement before observation does not confirm a child');
    assert.equal(parseDiagnosticBlock(decision.content), undefined);
  });

  it('stays silent when an associated child signal aborts before the root settles', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const root = rootExec();
    const child = childMissingFailure(root);
    await observeChild(h, child);
    child.exec.signal = AbortSignal.abort('stop');
    const rootResult = rootToolCallFailure(CHILD_MESSAGE);
    const decision = await h.post(root, rootResult);
    assert.deepEqual(decision, { kind: 'accept' }, 'a cancelled child never supplies diagnosis evidence');
    assert.equal(parseDiagnosticBlock(decision.content), undefined);
    assert.equal(rootResult.content.length, 1);
  });
});

describe('failure isolation', () => {
  it('lets a downstream listener error through instead of calling next twice', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    h.ctx.on('tools/post-execute', async () => { throw new Error('policy listener exploded'); });
    const { exec, result } = missingArgumentFailure();
    await assert.rejects(() => h.post(exec, result), /policy listener exploded/);
  });

  it('fails closed on an accessor failure field and diagnoses later calls normally', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    let contentReads = 0;
    const broken = {
      isError: true,
      get content() {
        contentReads += 1;
        throw new Error('content exploded');
      },
      error: { message: 'boom' },
    };
    const decision = await h.post({ name: 'bash', callId: 'x2', arguments: {} }, broken);
    assert.deepEqual(decision, { kind: 'accept' }, 'a diagnostic failure cannot change the outcome');
    assert.equal(contentReads, 0, 'an unreadable content field is never invoked');
    assert.equal(h.logs.warn.some(line => line.includes('content exploded')), false, 'no getter can produce a warning');
    const next = await h.post(missingArgumentFailure().exec, missingArgumentFailure().result);
    assert.equal(next.kind, 'accept', 'the listener still works afterward');
    assert.deepEqual(parseDiagnosticBlock(next.content), { category: 'arguments', action: 'suggested' });
  });

  it('isolates concurrent calls and their contexts', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    h.ctx.on('tools/post-execute', async (exec) => {
      await new Promise(resolve => setTimeout(resolve, exec.callId === 'slow' ? 15 : 0));
      return { kind: 'accept', additionalContexts: [userContext('downstream:' + exec.callId)] };
    });
    const slow = missingArgumentFailure('slow');
    slow.exec.arguments = { offset: 1 };
    slow.result.additionalContexts = [userContext('upstream:slow')];
    const fast = unknownFailure('fast');
    fast.result.additionalContexts = [userContext('upstream:fast')];
    const other = missingArgumentFailure('other');
    other.result.error = { message: 'invalid arguments: missing required property "file_path"', info: { name: 'OtherError', code: 'OTHER' } };
    const [slowDecision, fastDecision, otherDecision] = await Promise.all([
      h.post(slow.exec, slow.result),
      h.post(fast.exec, fast.result),
      h.post(other.exec, other.result),
    ]);
    assert.equal(slowDecision.kind, 'accept');
    assert.deepEqual(parseDiagnosticBlock(slowDecision.content), { category: 'arguments', action: 'suggested' });
    assert.deepEqual(slowDecision.additionalContexts, [userContext('downstream:slow')]);
    assert.deepEqual(slow.result.additionalContexts, [userContext('upstream:slow')]);
    assert.deepEqual(acceptedResult(slow.result, slowDecision).additionalContexts, [userContext('upstream:slow'), userContext('downstream:slow')]);
    assert.equal(fastDecision.kind, 'accept');
    assert.equal(fastDecision.content, undefined);
    assert.deepEqual(fastDecision.additionalContexts, [userContext('downstream:fast')]);
    assert.deepEqual(fast.result.additionalContexts, [userContext('upstream:fast')]);
    assert.equal(otherDecision.kind, 'accept');
    assert.deepEqual(parseDiagnosticBlock(otherDecision.content), { category: 'arguments', action: 'suggested' });
    assert.deepEqual(otherDecision.additionalContexts, [userContext('downstream:other')]);
    assert.equal(countMarkers(contentText(slowDecision)), 1);
    assert.equal(countMarkers(contentText(otherDecision)), 1);
  });

  it('never turns an early refusal into a success or a recovered claim', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const exec = { name: 'read', callId: 'early', arguments: { file_path: '/tmp/x' } };
    const result = {
      isError: true,
      error: { message: 'tool call aborted before dispatch', info: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' } },
      content: [{ type: 'text', text: 'Error: tool call aborted before dispatch' }],
    };
    const decision = await h.post(exec, result);
    assert.deepEqual(decision, { kind: 'accept' });
    assert.equal(Object.hasOwn(decision, 'value'), false);
    assert.equal(parseDiagnostic(result.content[0].text), undefined);
    assert.equal(result.isError, true, 'the refusal stays a failure');
  });
});
