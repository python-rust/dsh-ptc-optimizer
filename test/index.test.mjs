import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as plugin from '../lib/index.js';
import { parseDiagnostic, renderDiagnostic } from '../lib/diagnostics.js';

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
  const post = (exec, result) => waterfall('tools/post-execute', exec, result);
  const run = async (event, exec) => {
    const decision = await waterfall(event, exec);
    assert.equal(decision?.kind, 'accept', 'the waterfall must complete');
    return exec;
  };
  const dispose = async () => {
    while (cleanups.length > 0) await cleanups.pop()();
  };
  return { ctx, logs, listeners, post, run, dispose, count: event => (listeners.get(event) ?? []).length };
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
  return decision.feedback.map(block => block.type === 'text' ? block.text : '[' + block.type + ' content]').join('\n');
}

function contentText(decision) {
  if (decision.kind === 'block') return blockText(decision);
  if (!Array.isArray(decision.content)) return '';
  return decision.content.map(block => block.type === 'text' ? block.text : '[' + block.type + ' content]').join('\n');
}

function countMarkers(text) {
  let count = 0;
  for (const line of String(text).split(/\r?\n/)) if (parseDiagnostic(line) !== undefined) count += 1;
  return count;
}

function userContext(label) {
  return { role: 'user', content: [{ type: 'text', text: label }] };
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
    interactiveTools: ['ask_user_question', 'wait_agent', 'trellis_wait'],
    approvalFields: ['sandbox_permissions'],
    blockingFields: ['timeoutMs', 'wait'],
  };

  it('defaults to diagnostics only with every compatibility opt-in off', () => {
    assert.deepEqual(resolveConfig(undefined), DEFAULTS);
    assert.deepEqual(resolveConfig({}), DEFAULTS);
    assert.equal(DEFAULT_TOOLS.includes('run_code'), true);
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
    assert.deepEqual(resolveConfig({ interactiveTools: ['my_ask', 'my_ask'] }), { ...DEFAULTS, interactiveTools: ['my_ask'] });
    assert.deepEqual(resolveConfig({ approvalFields: [' escalated '] }), { ...DEFAULTS, approvalFields: ['escalated'] });
    assert.deepEqual(resolveConfig({ blockingFields: [' wait '] }), { ...DEFAULTS, blockingFields: ['wait'] });
    for (const key of ['ptcNoArgs', 'syntaxCheck', 'syntaxRepair', 'argRepair', 'unboundedInteractive', 'recoverEnvironment']) {
      assert.throws(() => resolveConfig({ [key]: 'yes' }), /must be a boolean/, key);
    }
  });

  it('rejects a name list that holds something other than a name', () => {
    assert.throws(() => apply(harness().ctx, { tools: ['bash', 42] }), /must contain only names/);
  });
});

describe('apply lifecycle', () => {
  it('registers only the post-execute listener when no compatibility opt-in is on', () => {
    for (const config of [
      undefined,
      { ptcNoArgs: false, unboundedInteractive: false, recoverEnvironment: false },
      { argRepair: false, syntaxCheck: false, syntaxRepair: false, tools: [] },
    ]) {
      const h = harness();
      apply(h.ctx, config);
      assert.equal(h.count('tools/pre-execute'), 0, JSON.stringify(config));
      assert.equal(h.count('tools/execute'), 0, JSON.stringify(config));
      assert.equal(h.count('tools/post-execute'), 1, JSON.stringify(config));
    }
  });

  it('leaves compatibility opt-in hooks to the runtime adapter', () => {
    for (const config of [{ ptcNoArgs: true }, { unboundedInteractive: true }, { recoverEnvironment: true }]) {
      const h = harness();
      apply(h.ctx, config);
      assert.equal(h.count('tools/pre-execute'), 0, JSON.stringify(config));
      assert.equal(h.count('tools/post-execute'), 1, JSON.stringify(config));
    }
  });

  it('validates config before installing anything', () => {
    const h = harness();
    assert.throws(() => apply(h.ctx, { recoverEnvironment: 'yes' }), /must be a boolean/);
    assert.equal(h.count('tools/post-execute'), 0);
  });

  it('removes the listener on dispose', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    assert.equal(h.count('tools/post-execute'), 1);
    await h.dispose();
    assert.equal(h.count('tools/post-execute'), 0);
    const { exec, result } = missingArgumentFailure();
    assert.deepEqual(await h.post(exec, result), { kind: 'accept' });
  });

  it('works without an effect hook to record disposal', async () => {
    const h = harness({ effect: false });
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure();
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'block');
  });
});

describe('read-only execution contract', () => {
  it('never rewrites valid arguments or installs call-mutating hooks', async () => {
    const initializers = [];
    const runtime = { language: 'typescript', programFormat: 'function-body', registerEnvironmentInitializer: text => initializers.push(text) };
    const h = harness({ runtime });
    apply(h.ctx, undefined);
    const args = { command: 'pwd', sandbox_permissions: 'workspace-write', justification: 'x', timeoutMs: 5 };
    const before = structuredClone(args);
    const exec = { name: 'bash', callId: 'b1', arguments: args };
    await h.run('tools/pre-execute', exec);
    assert.equal(exec.arguments, args, 'the arguments object must keep its identity');
    assert.deepEqual(args, before, 'a legal call is not rewritten');
    assert.deepEqual(await h.post(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] }), { kind: 'accept' });
    assert.equal(exec.arguments, args);
    assert.equal(h.count('tools/pre-execute'), 0);
    assert.equal(h.count('tools/execute'), 0);
    assert.deepEqual(initializers, [], 'default config must not inject an environment initializer');
  });

  it('leaves programs untouched in all four runtime formats', async () => {
    for (const programFormat of ['function-body', 'repl', 'script', 'scoped-repl']) {
      const initializers = [];
      const runtime = { language: 'typescript', programFormat, registerEnvironmentInitializer: text => initializers.push(text) };
      const h = harness({ runtime });
      apply(h.ctx, undefined);
      const args = { code: 'const x = { offset: 1, 83 };', description: 'Probe' };
      const before = structuredClone(args);
      const exec = { name: 'run_code', callId: 'fmt-' + programFormat, arguments: args };
      await h.run('tools/execute', exec);
      assert.equal(exec.arguments, args, programFormat + ': arguments object unchanged');
      assert.deepEqual(exec.arguments, before, programFormat + ': no prelude or program rewrite');
      assert.equal(h.count('tools/execute'), 0, programFormat + ': no execute hook');
      assert.equal(h.count('tools/pre-execute'), 0, programFormat + ': no pre-execute hook');
      assert.deepEqual(initializers, [], programFormat + ': default config must not register an initializer');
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
    assert.equal(decision.kind, 'block');
    assert.equal(parseDiagnostic(blockText(decision))?.category, 'arguments');
    assert.deepEqual({ args: exec.arguments, result }, snapshot, 'inputs are untouched');
  });
});

describe('failure diagnostics', () => {
  it('adds exactly one marker to a recognized failure, preserves the failure, and keeps info', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure();
    const args = exec.arguments;
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'block');
    assert.equal(exec.arguments, args, 'arguments stay untouched');
    const text = blockText(decision);
    assert.match(text, /missing required property/, 'the original failure text survives');
    assert.equal(decision.feedback[0].text, 'invalid arguments: missing required property "file_path"', 'the Error envelope is not duplicated');
    assert.deepEqual(parseDiagnostic(text), { category: 'arguments', action: 'suggested' });
    assert.equal(countMarkers(text), 1, 'one failure emits one diagnostic');
    assert.equal(decision.info, result.error.info, 'the structured failure identity is preserved');
    assert.equal(Object.hasOwn(decision, 'additionalContexts'), false);
  });

  it('passes a failed result with result.meta through untouched, preserving metadata', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure('meta1');
    const meta = { traceId: 'keep-me', nested: { ok: true } };
    result.meta = meta;
    const downstream = { kind: 'accept', additionalContexts: [userContext('policy')] };
    h.ctx.on('tools/post-execute', async () => downstream);
    const decision = await h.post(exec, result);
    assert.equal(decision, downstream, 'the existing decision is passed through');
    assert.equal(parseDiagnostic(JSON.stringify(decision)), undefined, 'no diagnostic block is built');
    assert.equal(result.meta, meta, 'result metadata stays attached to the result');
  });

  it('strips the Error envelope only from the first non-empty text block', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure('blank1');
    result.content = [
      { type: 'text', text: '   ' },
      { type: 'text', text: 'Error: ' + result.error.message },
      { type: 'text', text: 'Error: later text keeps its prefix' },
    ];
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'block');
    assert.equal(decision.feedback[0].text, '   ', 'the leading whitespace block is preserved');
    assert.equal(decision.feedback[1].text, result.error.message, 'the first non-empty text loses only the envelope');
    assert.equal(decision.feedback[2].text, 'Error: later text keeps its prefix', 'later text is untouched');
    assert.deepEqual(parseDiagnostic(decision.feedback[3].text), { category: 'arguments', action: 'suggested' });
    assert.equal(countMarkers(blockText(decision)), 1);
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

  it('preserves non-text blocks when it appends a diagnostic', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { exec, result } = missingArgumentFailure();
    const image = { type: 'image', data: 'abc', mimeType: 'image/png' };
    result.content = [{ type: 'text', text: 'Error: ' + result.error.message }, image];
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'block');
    assert.equal(decision.feedback.length, 3);
    assert.equal(decision.feedback[0].text, result.error.message);
    assert.equal(decision.feedback[1], image, 'the non-text block stays in order');
    assert.deepEqual(parseDiagnostic(decision.feedback[2].text), { category: 'arguments', action: 'suggested' });
    assert.equal(result.content[0].text, 'Error: ' + result.error.message, 'the original result is not mutated');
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

  it('merges result and downstream contexts while keeping info on a diagnostic block', async () => {
    const { exec, result } = missingArgumentFailure();
    const upstream = userContext('upstream');
    const downstream = userContext('downstream');
    result.additionalContexts = [upstream];
    const h = harness();
    apply(h.ctx, undefined);
    h.ctx.on('tools/post-execute', async () => ({ kind: 'accept', additionalContexts: [downstream] }));
    const decision = await h.post(exec, result);
    assert.equal(decision.kind, 'block');
    assert.deepEqual(decision.additionalContexts, [upstream, downstream]);
    assert.equal(decision.info, result.error.info);
    assert.deepEqual(parseDiagnostic(blockText(decision)), { category: 'arguments', action: 'suggested' });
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
      assert.equal(decision.kind, 'block');
      const text = blockText(decision);
      assert.match(text, /not found/, 'the original failure survives');
      assert.deepEqual(parseDiagnostic(text), { category: 'path', action: 'suggested' });
      assert.equal(countMarkers(text), 1);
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
    assert.equal(decision.kind, 'block');
    const marker = parseDiagnostic(blockText(decision));
    assert.equal(marker?.category, 'syntax');
    assert.ok(marker.action === 'suggested' || marker.action === 'candidate', 'a parse failure offers evidence, not recovery');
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
      retainsState: true,
      language: 'typescript',
      programFormat: 'function-body',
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
      name: 'run_code', callId, parent: undefined, agent: owner,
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
    const { runtime, released } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec1');
      await recoverOnce(h, runtime, owner, exec);
      assert.deepEqual(released, [owner], 'the environment was released once');
      const decision = await h.post(exec, OK_RESULT);
      assert.equal(decision.kind, 'accept');
      assert.equal(decision.content.length, 2);
      assert.equal(decision.content[0].text, 'ok');
      assert.deepEqual(parseDiagnostic(decision.content[1].text), { category: 'runtime', action: 'recovered' });
      assert.match(decision.content[1].text, /released and the call was retried/);
      assert.equal(Object.hasOwn(decision, 'value'), false, 'the accepted value stays in the result');
      const repeated = await h.post(exec, OK_RESULT);
      assert.equal(repeated.kind, 'accept');
      assert.equal(repeated.content, undefined, 'the recovery marker is consumed once');
    } finally {
      await h.dispose();
    }
  });

  it('passes through downstream replacements and blocks on a recovered success and still clears the flag', async () => {
    const cases = [
      ['content replacement', { kind: 'accept', content: [{ type: 'text', text: 'REDACTED ok' }], additionalContexts: [userContext('policy')] }],
      ['value replacement', { kind: 'accept', value: { replaced: true }, additionalContexts: [userContext('policy')] }],
      ['block', { kind: 'block', feedback: [{ type: 'text', text: 'blocked by policy' }], info: { name: 'PolicyError', code: 'POLICY' } }],
    ];
    for (const [label, downstream] of cases) {
      const owner = {};
      const { runtime } = recoverableRuntime();
      const h = harness({ runtime });
      apply(h.ctx, { recoverEnvironment: true });
      try {
        const exec = runCodeExec(owner, '1 + 1', 'rec-' + label);
        await recoverOnce(h, runtime, owner, exec);
        const off = h.ctx.on('tools/post-execute', async () => downstream);
        const decision = await h.post(exec, OK_RESULT);
        off();
        assert.equal(decision, downstream, label + ': downstream decision is authoritative');
        assert.equal(parseDiagnostic(contentText(decision)), undefined, label + ': no marker is added');
        const clean = await h.post(exec, OK_RESULT);
        assert.deepEqual(clean, { kind: 'accept' }, label + ': the recovery flag was consumed');
      } finally {
        await h.dispose();
      }
    }
  });

  it('does not append a second marker to a recovered success that already has one', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, '1 + 1', 'rec-marked');
      await recoverOnce(h, runtime, owner, exec);
      const existing = renderDiagnostic({ category: 'usage', action: 'suggested', message: 'already diagnosed' });
      const result = {
        isError: false, value: { ok: true },
        content: [{ type: 'text', text: 'ok\n' + existing }],
      };
      const decision = await h.post(exec, result);
      assert.deepEqual(decision, { kind: 'accept' });
      assert.equal(countMarkers(result.content[0].text), 1);
      const clean = await h.post(exec, { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] });
      assert.deepEqual(clean, { kind: 'accept' }, 'the recovery flag was still consumed');
    } finally {
      await h.dispose();
    }
  });
  it('keeps failure advice first when the runtime had recovered the environment', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const code = [
        'const r = await tools.read({ file_path: "/tmp/a.json" });',
        'const v = JSON.parse(r.lines.map(x => x.text).join("\\n"));',
      ].join('\n');
      const exec = runCodeExec(owner, code, 'rec-fail');
      await recoverOnce(h, runtime, owner, exec);
      const message = 'code run failed (exception): SyntaxError: Unterminated string in JSON at position 2034';
      const result = { isError: true, error: { message }, content: [{ type: 'text', text: 'Error: ' + message }] };
      const decision = await h.post(exec, result);
      assert.equal(decision.kind, 'block');
      const text = blockText(decision);
      const marker = parseDiagnostic(text);
      assert.equal(marker?.action, 'suggested', 'a failed call is never marked recovered');
      assert.notEqual(marker?.category, 'runtime');
      assert.match(text, /Environment released; variables lost\./, 'the lost environment is noted once');
      assert.doesNotMatch(text, /retried in a fresh one/, 'the note must not claim the retry succeeded');
      assert.equal(countMarkers(text), 1);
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
      assert.equal(unknown.kind, 'block');
      const text = blockText(unknown);
      assert.match(text, /quietUnknown is not defined/, 'the original failure is preserved');
      const marker = parseDiagnostic(text);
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
      assert.equal(decision.kind, 'block');
      const text = blockText(decision);
      assert.deepEqual(parseDiagnostic(text), { category: 'syntax', action: 'candidate' });
      assert.match(text, /Environment released; variables lost\./, 'the shipped environment is not hidden');
      assert.doesNotMatch(text, /retried in a fresh one/, 'the note must not claim the retry succeeded');
      assert.equal(countMarkers(text), 1, 'no second marker is added');
    } finally {
      await h.dispose();
    }
  });

  it('keeps result.meta instead of adding the recovery fallback note', async () => {
    const owner = {};
    const { runtime } = recoverableRuntime();
    const h = harness({ runtime });
    apply(h.ctx, { recoverEnvironment: true });
    try {
      const exec = runCodeExec(owner, 'const malformed = 1;', 'rec-meta');
      await recoverOnce(h, runtime, owner, exec);
      const message = 'code run failed (exception): ReferenceError: quietUnknown is not defined';
      const meta = { keep: true };
      const result = {
        isError: true, error: { message }, meta,
        content: [{ type: 'text', text: 'Error: ' + message }],
      };
      const decision = await h.post(exec, result);
      assert.deepEqual(decision, { kind: 'accept' }, 'metadata is not traded for a diagnostic');
      assert.equal(result.meta, meta);
      assert.equal(parseDiagnostic(result.content[0].text), undefined);
      assert.equal(countMarkers(contentText(decision)), 0);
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

describe('failure isolation', () => {
  it('lets a downstream listener error through instead of calling next twice', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    h.ctx.on('tools/post-execute', async () => { throw new Error('policy listener exploded'); });
    const { exec, result } = missingArgumentFailure();
    await assert.rejects(() => h.post(exec, result), /policy listener exploded/);
  });

  it('keeps the failure when a matcher input throws and diagnoses later calls normally', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const broken = {
      isError: true,
      get content() { throw new Error('content exploded'); },
      error: { message: 'boom' },
    };
    const decision = await h.post({ name: 'bash', callId: 'x2', arguments: {} }, broken);
    assert.deepEqual(decision, { kind: 'accept' }, 'a diagnostic failure cannot change the outcome');
    assert.ok(h.logs.warn.some(line => line.includes('content exploded')), 'the skip is reported internally');
    const next = await h.post(missingArgumentFailure().exec, missingArgumentFailure().result);
    assert.equal(next.kind, 'block', 'the listener still works afterward');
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
    assert.equal(slowDecision.kind, 'block');
    assert.equal(slowDecision.info.code, 'INVALID_ARGUMENTS');
    assert.deepEqual(slowDecision.additionalContexts, [userContext('upstream:slow'), userContext('downstream:slow')]);
    assert.deepEqual(parseDiagnostic(blockText(slowDecision)), { category: 'arguments', action: 'suggested' });
    assert.equal(fastDecision.kind, 'accept');
    assert.equal(fastDecision.content, undefined);
    assert.deepEqual(fastDecision.additionalContexts, [userContext('downstream:fast')]);
    assert.equal(otherDecision.kind, 'block');
    assert.equal(otherDecision.info.code, 'OTHER');
    assert.deepEqual(otherDecision.additionalContexts, [userContext('downstream:other')]);
    assert.equal(countMarkers(blockText(slowDecision)), 1);
    assert.equal(countMarkers(blockText(otherDecision)), 1);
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
