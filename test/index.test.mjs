import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as plugin from '../lib/index.js';
import * as prelude from '../lib/ptc-noargs.js';
import { DEFAULT_APPROVAL_FIELDS, DEFAULT_BLOCKING_FIELDS, DEFAULT_INTERACTIVE_TOOLS, installUnboundedDeadline, wantsUnbounded } from '../lib/deadline.js';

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

/** Minimal cordis stand-in: records listeners per event and serves the stubbed services. */
function harness({ mode = 'danger-full-access', definitions = {}, runtime, noPolicy = false, workspaceRoot, subagents } = {}) {
  const listeners = new Map();
  const logs = { info: [], warn: [], debug: [] };
  const ctx = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {};
    },
    tools: { get: name => definitions[name] },
    get(name) {
      if (name === 'sandboxPolicy') return noPolicy ? undefined : { resolve: () => ({ mode, ...workspaceRoot === undefined ? {} : { workspaceRoot } }) };
      if (name === 'ptcRuntime') return runtime;
      if (name === 'subagents') return subagents;
      return undefined;
    },
    logger: {
      info: (...parts) => logs.info.push(parts.join(' ')),
      warn: (...parts) => logs.warn.push(parts.join(' ')),
      debug: (...parts) => logs.debug.push(parts.join(' ')),
    },
  };
  /** Run one waterfall the way cordis does: listeners in order, each may stop or pass on. */
  const waterfall = async (event, ...args) => {
    const list = listeners.get(event) ?? [];
    let index = 0;
    const step = async () => {
      if (index >= list.length) return { kind: 'accept' };
      const listener = list[index];
      index += 1;
      // Cordis gives each listener a `next` that may be called once, and a second call throws
      // an error that replaces whatever the real failure was.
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
  const run = async (event, exec) => {
    const decision = await waterfall(event, exec);
    assert.equal(decision?.kind, 'accept', 'the waterfall must complete');
    return exec;
  };
  const post = async (exec, result) => waterfall('tools/post-execute', exec, result);
  return { ctx, logs, listeners, run, post, count: event => (listeners.get(event) ?? []).length };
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
    assert.deepEqual(classify({ sandbox_permissions: 'danger-full-access', justification: 'x' }, 'workspace-write'), {
      kind: 'keep', reason: 'widening',
    });
    assert.deepEqual(classify({ sandbox_permissions: 'workspace-write', justification: 'x' }, 'read-only'), {
      kind: 'keep', reason: 'widening',
    });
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

describe('advertisesEscalation', () => {
  it('accepts a definition carrying the native contract', () => {
    assert.equal(advertisesEscalation(BASH_DEFINITION), true);
  });

  it('rejects a reused field name without the enum', () => {
    assert.equal(advertisesEscalation(THIRD_PARTY_DEFINITION), false);
    assert.equal(advertisesEscalation(undefined), false);
  });
});

describe('watchesEscalation', () => {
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
});

describe('review round two', () => {
  it('leaves a search path that exists alone, even when it is a file', async () => {
    const h = harness({ definitions: { grep: { name: 'grep', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } } } } });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'grep', arguments: { pattern: 'x', path: fileURLToPath(import.meta.url) } });
    assert.equal(exec.arguments.path, fileURLToPath(import.meta.url), 'a file is a scope the call meant');
  });

  it('maps positional arguments at the hook instead of dropping them', async () => {
    const h = harness({ definitions: { read: { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'number' } }, required: ['file_path'] } } } });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'read', arguments: '/tmp/one.ts' });
    assert.deepEqual(exec.arguments, { file_path: '/tmp/one.ts' });
  });

  it('does not re-point a read at a same-named file in an ancestor directory', async () => {
    const h = harness({ definitions: { read: { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } } });
    apply(h.ctx, { workspaceRoot: undefined });
    const base = mkdtempSync(join(tmpdir(), 'ptc-ancestor-'));
    writeFileSync(join(base, 'target.ts'), 'x');
    const wanted = join(base, 'missing', 'target.ts');
    const exec = await h.run('tools/pre-execute', { name: 'read', arguments: { file_path: wanted } });
    assert.equal(exec.arguments.file_path, wanted, 'a different file is not a fix');
    rmSync(base, { recursive: true, force: true });
  });

  it('coerces a numeric offset before moving the window', async () => {
    const h = harness({ definitions: { read: { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['file_path'] } } } });
    apply(h.ctx, undefined);
    const file = join(tmpdir(), 'ptc-window-' + process.pid + '.txt');
    writeFileSync(file, Array.from({ length: 40 }, (_, index) => 'line ' + index).join('\n') + '\n');
    const exec = await h.run('tools/pre-execute', { name: 'read', arguments: { file_path: file, offset: '900', limit: 10 } });
    assert.equal(exec.arguments.offset, 31, 'the window ends at the last line');
    rmSync(file, { force: true });
  });

  it('does not treat a mere mention of a waiting tool as a wait', () => {
    const targets = { tools: ['ask_user_question'], fields: ['sandbox_permissions'] };

    assert.equal(wantsUnbounded('const s = "ask_user_question"; await tools.bash({ command: s })', targets), false);

    assert.equal(wantsUnbounded('const x = 1; // ask_user_question', targets), false);

    assert.equal(wantsUnbounded('const re = /ask_user_question/; await tools.bash({ command: "ls" })', targets), false);

    assert.equal(wantsUnbounded('const ask = tools.ask_user_question; await ask({})', targets), true);
  });
});
describe('review fixes', () => {
  it('keeps the structured identity of a failure it annotates', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'read', arguments: { file_path: '/nope/missing.ts' } });
    const decision = await h.post(exec, {
      isError: true,
      error: { message: 'cannot read "/nope/missing.ts": not found', info: { name: 'HarnessError', code: 'READ_NOT_FOUND' } },
      content: [{ type: 'text', text: 'Error: cannot read "/nope/missing.ts": not found' }],
    });
    assert.equal(decision.kind, 'block');
    assert.equal(decision.info?.code, 'READ_NOT_FOUND');
    assert.doesNotMatch(decision.feedback[0].text, /^Error: /, 'the envelope is not part of the message');
  });

  it('does not combine content with an own value key', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'read', arguments: { file_path: '/tmp/does-not-exist.ts' } });
    const decision = await h.post(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] }, () => ({ kind: 'accept', value: undefined }));
    assert.equal(Object.hasOwn(decision, 'content'), false);
  });

  it('rejects a config list that holds something other than a name', () => {
    assert.throws(() => apply(harness().ctx, { tools: ['bash', 42] }), /must contain only names/);
  });
});
describe('failure isolation', () => {
  it('runs the call when a definition lookup throws', async () => {
    const h = harness();
    h.ctx.tools.get = () => { throw new Error('registry unavailable'); };
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'bash', arguments: { command: 'pwd', description: 'x' } });
    assert.deepEqual(exec.arguments, { command: 'pwd', description: 'x' });
  });

  it('survives a broken sandbox policy service', async () => {
    const h = harness();
    h.ctx.get = (name) => (name === 'sandboxPolicy' ? { resolve() { throw new Error('no session'); } } : undefined);
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', {
      name: 'run_code',
      arguments: { code: 'x', justification: '' },
    });
    assert.deepEqual(exec.arguments, { code: 'x' });
  });
});
describe('escalation guard', () => {
  it('rewrites the reserved PTC transport request, which was the reported gap', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', {
      name: 'run_code',
      arguments: { code: 'console.log(1)', description: 'Probe', sandbox_permissions: 'workspace-write', justification: '', timeoutMs: 1000 },
    });
    assert.deepEqual(exec.arguments, { code: 'console.log(1)', description: 'Probe', timeoutMs: 1000 });
    assert.equal(Object.isFrozen(exec.arguments), false, 'a later listener may still need to adjust the call');
    assert.ok(h.logs.info.some(line => line.includes('run_code')), 'the strip is recorded where log level permits');
  });

  it('rewrites a registered native tool and keeps every other argument', async () => {
    const h = harness({ definitions: { bash: BASH_DEFINITION } });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'bash', arguments: { command: 'pwd', sandbox_permissions: 'workspace-write', justification: 'x' } });
    assert.deepEqual(exec.arguments, { command: 'pwd' });
  });

  it('leaves a third-party tool with reused field names untouched', async () => {
    const h = harness({ definitions: { custom: THIRD_PARTY_DEFINITION } });
    apply(h.ctx, undefined);
    const args = { sandbox_permissions: 'workspace-write', justification: 'x' };
    const exec = await h.run('tools/pre-execute', { name: 'custom', arguments: args });
    assert.equal(exec.arguments, args);
  });

  it('keeps a real widening request for DSH approval', async () => {
    const h = harness({ mode: 'workspace-write', definitions: { bash: BASH_DEFINITION } });
    apply(h.ctx, undefined);
    const args = { command: 'pwd', sandbox_permissions: 'danger-full-access', justification: 'needed' };
    const exec = await h.run('tools/pre-execute', { name: 'bash', arguments: args });
    assert.equal(exec.arguments, args);
  });

  it('still removes no-request values when no sandbox policy is composed', async () => {
    const h = harness({ noPolicy: true });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'run_code', arguments: { code: 'x', sandbox_permissions: 'use_default' } });
    assert.deepEqual(exec.arguments, { code: 'x' });
  });

  it('ignores calls without escalation fields and unwatched tools', async () => {
    const h = harness({ definitions: { bash: BASH_DEFINITION } });
    apply(h.ctx, undefined);
    const plain = { command: 'pwd' };
    assert.equal((await h.run('tools/pre-execute', { name: 'bash', arguments: plain })).arguments, plain);
    const other = { sandbox_permissions: 'workspace-write', justification: 'x' };
    assert.equal((await h.run('tools/pre-execute', { name: 'web_fetch', arguments: other })).arguments, other);
  });
});

describe('no-argument prelude', () => {
  const functionBody = { language: 'typescript', programFormat: 'function-body' };
  const scopedRepl = () => {
    const initializers = [];
    return {
      runtime: { language: 'typescript', programFormat: 'scoped-repl', registerEnvironmentInitializer: text => initializers.push(text) },
      initializers,
    };
  };

  it('prefixes a function-body program once and keeps the original code', () => {
    const injected = prelude.injectPrelude('return 1');
    assert.equal(injected.startsWith(prelude.PRELUDE_MARKER), true);
    assert.equal(injected.endsWith('return 1'), true);
    assert.equal(prelude.injectPrelude(injected), injected);
  });

  it('keeps scoped-repl line numbers: no newline before the user code', () => {
    const injected = prelude.injectScopedReplPrelude('console.log(1)');
    assert.equal(injected.split('\n').length, 1);
    assert.equal(injected.endsWith('console.log(1)'), true);
    assert.equal(prelude.ENVIRONMENT_INITIALIZER, prelude.SCOPED_REPL_PRELUDE);
  });

  it('rewrites the execution copy of a function-body run_code call', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    const original = { code: 'console.log(1)', description: 'Probe' };
    const exec = await h.run('tools/execute', { name: 'run_code', arguments: original });
    assert.equal(exec.arguments.code.startsWith(prelude.PRELUDE_MARKER), true);
    assert.equal(original.code, 'console.log(1)', 'the caller argument object must stay untouched');
  });

  it('rewrites a scoped-repl program and registers the initializer once', async () => {
    const { runtime, initializers } = scopedRepl();
    const h = harness({ runtime });
    apply(h.ctx, undefined);
    assert.equal(initializers.length, 1, 'registration at load covers the first program');
    const exec = await h.run('tools/execute', { name: 'run_code', arguments: { code: 'console.log(1)' } });
    assert.equal(exec.arguments.code.endsWith('console.log(1)'), true);
    assert.equal(initializers.length, 1, 'the singleton slot is attempted at most once');
  });

  it('leaves other tools, non-TypeScript runtimes, and injected programs alone', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    const other = { command: 'pwd' };
    assert.equal((await h.run('tools/execute', { name: 'bash', arguments: other })).arguments, other);

    const python = harness({ runtime: { language: 'python', programFormat: 'script' } });
    apply(python.ctx, undefined);
    const code = { code: 'print(1)' };
    assert.equal((await python.run('tools/execute', { name: 'run_code', arguments: code })).arguments, code);

    const marked = { code: prelude.PRELUDE_MARKER + 'return 1' };
    assert.equal((await h.run('tools/execute', { name: 'run_code', arguments: marked })).arguments, marked);
  });

  it('never turns a runtime failure into a failed tool call', async () => {
    const broken = { language: 'typescript', get programFormat() { throw new Error('boom'); } };
    const h = harness({ runtime: broken });
    apply(h.ctx, undefined);
    const args = { code: 'console.log(1)' };
    const exec = await h.run('tools/execute', { name: 'run_code', arguments: args });
    assert.equal(exec.arguments, args);
    assert.ok(h.logs.warn.some(line => line.includes('boom')));
  });
});

describe('syntax pre-flight', () => {
  const { syntaxProblem } = plugin;
  const functionBody = { language: 'typescript', programFormat: 'function-body' };

  it('accepts a program that parses', () => {
    assert.equal(syntaxProblem('const x = { offset: 1, limit: 83 };'), undefined);
  });

  it('accepts a function body using a top-level return', () => {
    // The runtime strips inside an async function wrapper; a bare strip would lie here.
    assert.equal(syntaxProblem('return 1;'), undefined);
  });

  it('reports the stripper message for a malformed object literal', () => {
    assert.match(String(syntaxProblem('const x = { offset: 1, 83 };')), /Expected a semicolon/);
  });

  it('rejects a program it cannot repair, with guidance, before the prelude', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, { syntaxRepair: false });
    const args = { code: 'const x = { offset: 1, 83 };' };
    await assert.rejects(
      () => h.run('tools/execute', { name: 'run_code', arguments: args }),
      error => {
        assert.match(error.message, /^code run failed \(syntax error\): Expected a semicolon/);
        assert.match(error.message, /line 1, column \d+/);
        assert.match(error.message, /property needs a name/);
        assert.match(error.message, /nothing ran/);
        return true;
      },
    );
    assert.equal(args.code, 'const x = { offset: 1, 83 };', 'a rejected program is never rewritten');
  });

  it('repairs a program it can prove, then notes it in the result', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    const broken = ['const lines = [', '  "a"', '  "b"', '];'].join('\n');
    const exec = await h.run('tools/execute', { name: 'run_code', callId: 'c1', arguments: { code: broken } });
    const dispatched = exec.arguments.code;
    assert.equal(dispatched.startsWith(prelude.PRELUDE_MARKER), true, 'the repaired program still gets the prelude');
    assert.equal(dispatched.includes('"a",'), true, 'the separator was inserted');
    const decision = await h.post(exec, { isError: false, content: [{ type: 'text', text: 'done' }] });
    assert.equal(decision.kind, 'accept');
    assert.equal(decision.content.length, 2);
    assert.match(decision.content[1].text, /repaired before running: line 2/);
    assert.match(decision.content[1].text, /two literals/);
  });

  it('rejects a module with its own reason, whatever leads the statement', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    for (const [label, code] of [
      ['bare import', 'import { readFileSync } from "node:fs";'],
      ['line comment first', '// read the file\nimport { readFileSync } from "node:fs";'],
      ['block comment first', '/* read the file */\nimport { readFileSync } from "node:fs";'],
      ['export', 'export const x = 1;'],
    ]) {
      await assert.rejects(
        () => h.run('tools/execute', { name: 'run_code', callId: 'm-' + label, arguments: { code } }),
        /evaluated as a script/,
        label + ': the rejection must name the real cause',
      );
    }
  });

  it('does not treat a program that only mentions import as a module', () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    // A dynamic import is an expression, so the program is ordinary code.
    assert.equal(prelude.startsWithModuleStatement('const fs = await import("node:fs");'), false);
    assert.equal(prelude.startsWithModuleStatement('import { a } from "b";'), true);
    assert.equal(prelude.startsWithModuleStatement('// note'), false, 'a comment with no statement is not a module');
    assert.equal(h.count('tools/execute'), 1);
  });

  it('finds a static module statement anywhere at top level', () => {
    assert.equal(prelude.hasModuleStatement('const a = 1;\nimport { b } from "c";'), true);
    assert.equal(prelude.hasModuleStatement('const a = 1;\nexport const b = 2;'), true);
    assert.equal(prelude.hasModuleStatement('const fs = await import("node:fs");'), false);
    assert.equal(prelude.hasModuleStatement('const meta = import.meta;'), false);
    assert.equal(prelude.hasModuleStatement('const text = "import x from y";'), false);
    assert.equal(prelude.hasModuleStatement('const t = `import x`;'), false);
    assert.equal(prelude.hasModuleStatement('function f() {\n  return 1;\n}\nimport("x");'), false);
    assert.equal(prelude.hasModuleStatement('const o = { import: 1 };'), false);
    assert.equal(prelude.hasModuleStatement('import a from "b";'), true);
  });

  it('warns that a program binding `tools` shadows it for the rest of the session', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    const code = 'const tools = [{ type: "function" }];\ninspect(tools.length);';
    const exec = await h.run('tools/execute', { name: 'run_code', callId: 'c9', arguments: { code } });
    assert.equal(exec.arguments.code.startsWith(prelude.PRELUDE_MARKER), false, 'no prelude is prepended to a redeclaration');
    const decision = await h.post(exec, { isError: false, content: [{ type: 'text', text: '1' }] });
    assert.equal(decision.kind, 'accept');
    const note = decision.content.map(block => block.text).join('\n');
    assert.match(note, /keeps its scope/);
    assert.match(note, /shadow/);
  });

  it('answers a failed read through a block, because a program only sees the message', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ptc-notes-'));
    const missing = join(scratch, 'absent.ts');
    const h = harness();
    apply(h.ctx, undefined);
    const message = `cannot read "${missing}": not found`;
    const decision = await h.post({ name: 'read', callId: 'r2', arguments: { file_path: missing } },
      { isError: true, content: [{ type: 'text', text: message }], error: { message } });
    assert.equal(decision.kind, 'block', 'a failed call must be re-blocked to carry guidance');
    assert.equal(decision.feedback.length, 1);
    assert.match(decision.feedback[0].text, /not found/, 'the original message survives');
    assert.match(decision.feedback[0].text, /does not exist/);
    assert.match(decision.feedback[0].text, new RegExp(scratch));
  });

  it('answers a read of a directory with its listing', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ptc-readdir-'));
    mkdirSync(join(scratch, 'src'));
    writeFileSync(join(scratch, 'src', 'a.ts'), '');
    const h = harness({ workspaceRoot: scratch });
    apply(h.ctx, undefined);
    const target = join(scratch, 'src');
    const message = `cannot read "${target}": not a regular file`;
    const decision = await h.post({ name: 'read', callId: 'r9', arguments: { file_path: target } },
      { isError: true, content: [{ type: 'text', text: message }], error: { message } });
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, /is a directory/);
    assert.match(decision.feedback[0].text, /a\.ts/);
  });

  it('names a missing workdir when bash cannot start', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ptc-workdir-'));
    mkdirSync(join(scratch, 'tasks'));
    writeFileSync(join(scratch, 'tasks', 'note.md'), '');
    const h = harness({ workspaceRoot: scratch });
    apply(h.ctx, undefined);
    const missing = join(scratch, 'tasks', 'gone');
    const message = 'cannot start "bash": the program or the working directory does not exist (spawn bash ENOENT)';
    const decision = await h.post({ name: 'bash', callId: 'b3', arguments: { command: 'ls', workdir: missing } },
      { isError: true, content: [{ type: 'text', text: message }], error: { message } });
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, new RegExp(missing));
    assert.match(decision.feedback[0].text, /does not exist/);
    assert.match(decision.feedback[0].text, /note\.md/);
    const existing = harness({ workspaceRoot: scratch });
    apply(existing.ctx, undefined);
    const silent = await existing.post({ name: 'bash', callId: 'b4', arguments: { command: 'ls', workdir: scratch } },
      { isError: true, content: [{ type: 'text', text: message }], error: { message } });
    assert.equal(silent.kind, 'accept', 'an existing workdir gets no blame');
  });

  it('repairs an edit anchor against the file the call names', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ptc-anchor-'));
    const file = join(scratch, 'a.ts');
    writeFileSync(file, ['function run() {', '    const value = 1;', '    return value;', '}', ''].join('\n'));
    const h = harness({ definitions: { edit: { name: 'edit', parameters: { type: 'object', properties: { file_path: { type: 'string', required: true }, old_string: { type: 'string', required: true }, new_string: { type: 'string', required: true } } } } } });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'edit', callId: 'e1', arguments: { file_path: file, old_string: '  const value = 1;\n  return value;', new_string: '  const value = 2;\n  return value;' } });
    assert.equal(exec.arguments.old_string, '    const value = 1;\n    return value;');
    const decision = await h.post(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] });
    assert.match(decision.content.at(-1).text, /not a literal slice of the file/);
  });

  it('derives a missing description for a command tool', async () => {
    const h = harness({ definitions: { bash: { name: 'bash', parameters: { type: 'object', properties: { description: { type: 'string', required: true }, command: { type: 'string', required: true } } } } } });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'bash', callId: 'b1', arguments: { command: 'git status --short' } });
    assert.equal(exec.arguments.description, 'Run `git status --short`');
  });

  it('renames a memory_write_team text argument to content before dispatch', async () => {
    const h = harness({ definitions: { mcp__memory__memory_write_team: { name: 'mcp__memory__memory_write_team', parameters: { type: 'object', required: ['project', 'content'], properties: { project: { type: 'array', items: { type: 'string' } }, content: { type: 'string' } } } } } });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'mcp__memory__memory_write_team', callId: 'mw1', arguments: { project: ['general'], text: 'a fact' } });
    assert.deepEqual(exec.arguments, { project: ['general'], content: 'a fact' });
    const decision = await h.post(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] });
    assert.match(decision.content.at(-1).text, /supplied as `content`/);
  });

  it('moves a search over a missing path to the closest existing directory', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ptc-search-'));
    mkdirSync(join(scratch, 'src'));
    const h = harness({ workspaceRoot: scratch, definitions: { grep: { name: 'grep', parameters: { type: 'object', properties: { pattern: { type: 'string', required: true }, path: { type: 'string' } } } } } });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'grep', callId: 'g1', arguments: { pattern: 'x', path: join(scratch, 'src', 'gone') } });
    assert.equal(exec.arguments.path, join(scratch, 'src'));
  });

  it('leaves a search path that exists alone', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ptc-search-ok-'));
    const h = harness({ workspaceRoot: scratch });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'grep', callId: 'g2', arguments: { pattern: 'x', path: scratch } });
    assert.deepEqual(exec.arguments, { pattern: 'x', path: scratch });
  });
  it('moves a read window that starts past the end of the file', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'ptc-window-'));
    const file = join(scratch, 'prd.md');
    writeFileSync(file, Array.from({ length: 69 }, (_, index) => 'line ' + (index + 1)).join('\n') + '\n');
    const h = harness({ workspaceRoot: scratch, definitions: { read: { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string', required: true }, offset: { type: 'number' }, limit: { type: 'number' } } } } } });
    apply(h.ctx, undefined);
    const exec = await h.run('tools/pre-execute', { name: 'read', callId: 'w1', arguments: { file_path: file, offset: 74, limit: 20 } });
    assert.equal(exec.arguments.offset, 50, 'the window must end at the last line');
    const decision = await h.post(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] });
    assert.match(decision.content.at(-1).text, /past the end of the file/);
  });

  it('explains a JSON parse failure only when the program assembled it with read', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    const withRead = ['const r = await tools.read({ file_path: "/tmp/a.json" });',
      'const v = JSON.parse(r.lines.map(x => x.text).join("\\n"));'].join('\n');
    const exec = await h.run('tools/execute', { name: 'run_code', callId: 'j1', arguments: { code: withRead } });
    const decision = await h.post(exec, { isError: true, content: [{ type: 'text', text: 'Error: code run failed (exception): SyntaxError: Unterminated string in JSON at position 2034' }] });
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, /caps each line at 2000 characters/);
    assert.match(decision.feedback[0].text, /totalLines/);

    const withoutRead = harness({ runtime: functionBody });
    apply(withoutRead.ctx, undefined);
    const other = await withoutRead.run('tools/execute', { name: 'run_code', callId: 'j2', arguments: { code: 'JSON.parse(\'{"a":\');' } });
    const silent = await withoutRead.post(other, { isError: true, content: [{ type: 'text', text: 'Error: code run failed (exception): SyntaxError: Unterminated string in JSON at position 3' }] });
    assert.equal(silent.kind, 'accept', 'no note without a read call in the program');
  });

  it('explains JSON parsed from a command result whose tail was capped', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    const program = [
      'const rr = await tools.bash({ description: "Cat JSON", command: "cat /tmp/big.json" });',
      'const d = JSON.parse(rr.stdout.text);',
    ].join('\n');
    const exec = await h.run('tools/execute', { name: 'run_code', callId: 'j3', arguments: { code: program } });
    const token = String.fromCharCode(0xFFFD);
    const decision = await h.post(exec, { isError: true, content: [{ type: 'text', text: `Error: code run failed (exception): SyntaxError: Unexpected token '${token}'` }] });
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, /command output/);
    assert.match(decision.feedback[0].text, /readFile/);
  });

  it('names the escape when a bash variable is interpolated in a template literal', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    const program = 'const r = await tools.bash({ command: `cd ${wt} && tsc | tail -5; echo "rc=${PIPESTATUS[0]}"` });';
    const exec = await h.run('tools/execute', { name: 'run_code', callId: 'bv1', arguments: { code: program } });
    const decision = await h.post(exec, { isError: true, content: [{ type: 'text', text: 'Error: code run failed (exception): ReferenceError: PIPESTATUS is not defined' }] });
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, /bash variable/);
    assert.match(decision.feedback[0].text, /\\\$\{PIPESTATUS\}/);

    const other = harness({ runtime: functionBody });
    apply(other.ctx, undefined);
    const quiet = await other.run('tools/execute', { name: 'run_code', callId: 'bv2', arguments: { code: 'const malformed = 1;' } });
    const silent = await other.post(quiet, { isError: true, content: [{ type: 'text', text: 'Error: code run failed (exception): ReferenceError: malformed is not defined' }] });
    assert.equal(silent.kind, 'accept', 'an ordinary missing binding gets no note');
  });

  it('explains that one rejected call discards the rest of a Promise.all', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, undefined);
    const program = 'const [a, b] = await Promise.all([\n  tools.bash({ description: "a", command: "x" }),\n  tools.read({ file_path: "/nope" }),\n]);';
    const exec = await h.run('tools/execute', { name: 'run_code', callId: 'pa1', arguments: { code: program } });
    const decision = await h.post(exec, { isError: true, content: [{ type: 'text', text: 'Error: code run failed (exception): ToolCallError: cannot read "/nope": not found' }] });
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, /Promise\.allSettled/);

    const other = harness({ runtime: functionBody });
    apply(other.ctx, undefined);
    const sequential = await other.run('tools/execute', { name: 'run_code', callId: 'pa2', arguments: { code: 'const a = await tools.read({ file_path: "/nope" });' } });
    const silent = await other.post(sequential, { isError: true, content: [{ type: 'text', text: 'Error: code run failed (exception): ToolCallError: cannot read "/nope": not found' }] });
    assert.equal(silent.kind, 'accept', 'a sequential await gets no batch note');
  });
  it('explains a query list above the configured per-call cap', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const decision = await h.post(
      { name: 'web_search', callId: 'wq1', arguments: { queries: ['a', 'b', 'c'] } },
      { isError: true, content: [{ type: 'text', text: 'Error: invalid arguments: queries must contain at most 10 queries' }] },
    );
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, /Split the list into calls/);
  });

  it('names the memory_write_team field when its validation error still reaches the result', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const decision = await h.post(
      { name: 'mcp__memory__memory_write_team', callId: 'mw-fail', arguments: { project: ['general'], text: 'a fact' } },
      { isError: true, content: [{ type: 'text', text: 'Error executing tool memory_write_team: 1 validation error for memory_write_teamArguments\ncontent\n  Field required [type=missing]' }] },
    );
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, /`memory_write_team` tool requires its value in `content`/);
  });

  it('explains the regex construct ripgrep rejected', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const message = 'grep pattern rejected by ripgrep: rg: regex parse error: (?:cfg(test|mod |fn ) error: unclosed group';
    const decision = await h.post({ name: 'grep', callId: 'g9', arguments: { pattern: '(?:cfg(test' } },
      { isError: true, content: [{ type: 'text', text: message }] });
    assert.equal(decision.kind, 'block');
    assert.match(decision.feedback[0].text, /literal parenthesis/);
  });
  it('listens for a bound the tool names in its own rejection', async () => {
    const h = harness({ definitions: { read: { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string', required: true }, offset: { type: 'number' }, limit: { type: 'number' } } } } } });
    apply(h.ctx, undefined);
    await h.post({ name: 'read', callId: 'r1', arguments: { file_path: 'a' } },
      { isError: true, content: [{ type: 'text', text: 'ToolCallError: invalid arguments: limit must be less than or equal to 2000' }] });
    const exec = await h.run('tools/pre-execute', { name: 'read', arguments: { file_path: 'a', offset: '2', limit: 100000 } });
    assert.deepEqual(exec.arguments, { file_path: 'a', offset: 2, limit: 2000 });
  });

  it('can be switched off', async () => {
    const h = harness({ runtime: functionBody });
    apply(h.ctx, { syntaxCheck: false });
    const exec = await h.run('tools/execute', { name: 'run_code', arguments: { code: 'const x = { offset: 1, 83 };' } });
    assert.equal(exec.arguments.code.startsWith(prelude.PRELUDE_MARKER), true);
  });

  it('does not judge a non-TypeScript runtime', async () => {
    const h = harness({ runtime: { language: 'python', programFormat: 'script' } });
    apply(h.ctx, undefined);
    const args = { code: 'x = {1: 2}' };
    assert.equal((await h.run('tools/execute', { name: 'run_code', arguments: args })).arguments, args);
  });
});

describe('interactive deadline', () => {
  /** A stand-in runtime whose resolve mirrors the node provider's numeric deadline. */
  function runtimeWithDeadline(state = {}) {
    return {
      language: 'typescript',
      programFormat: 'scoped-repl',
      registerEnvironmentInitializer() {},
      resolve(request) {
        state.calls = (state.calls ?? 0) + 1;
        return { program: request.program, cwd: '/w', timeoutMs: 120000 };
      },
    };
  }

  const TARGETS = { tools: DEFAULT_INTERACTIVE_TOOLS, fields: DEFAULT_APPROVAL_FIELDS, blockingFields: DEFAULT_BLOCKING_FIELDS };

  it('spots a program that waits on a human answer or on an approval', () => {
    assert.equal(wantsUnbounded('const a = await tools.ask_user_question({ questions: [] })', TARGETS), true);
    assert.equal(wantsUnbounded('const ask = tools.ask_user_question; await ask({})', TARGETS), true);
    assert.equal(wantsUnbounded('await tools.bash({ command: "cargo test", sandbox_permissions: "danger-full-access", justification: "x" })', TARGETS), true);
    assert.equal(wantsUnbounded('await tools.edit({ file_path: "a", sandbox_permissions: "workspace-write" })', TARGETS), true);
    assert.equal(wantsUnbounded('await tools.bash({ command: "ls" })', TARGETS), false);
    assert.equal(wantsUnbounded(undefined, TARGETS), false);
    assert.equal(wantsUnbounded('ask_user_question()'), false, 'no targets means no match');
    assert.equal(
      wantsUnbounded(prelude.injectScopedReplPrelude('const a = await tools.ask_user_question({})'), TARGETS),
      true,
      'the injected prelude must not hide a call on the first line',
    );
    assert.equal(wantsUnbounded('/* tools.ask_user_question() */', TARGETS), false, 'a comment alone is not a wait');
    assert.equal(wantsUnbounded('/* note */ await tools.ask_user_question({})', TARGETS), true, 'code after a comment still counts');
    assert.equal(wantsUnbounded('const r = await tools.trellis_wait({ subagent_id: "x" })', TARGETS), true, 'a wait on a subagent is a wait too');
    assert.equal(wantsUnbounded(prelude.injectScopedReplPrelude('await tools.trellis_wait({ subagent_id: "x" })'), TARGETS), true);
    assert.equal(wantsUnbounded('console.log("use ask_user_question() for that")', TARGETS), false, 'a string is not a call');
    assert.equal(wantsUnbounded('console.log(`hint: ask_user_question(`)', TARGETS), false, 'a template is not a call');
    assert.equal(wantsUnbounded('const a = 1; // ask_user_question() later', TARGETS), false, 'a trailing comment is not a call');
    assert.equal(wantsUnbounded('await tools.bash({ command: "ls", timeoutMs: 5000 })', TARGETS), false, 'a budget under the program default lifts nothing');
    assert.equal(wantsUnbounded('await tools.bash({ command: "ls", timeoutMs: 120000 })', TARGETS), true, 'a budget equal to the program default counts: the program timer fires first and would abort the call before its own timeout can promote the command');
    assert.equal(wantsUnbounded('await tools.bash({ command: "ls", timeoutMs: 120000 })', { ...TARGETS, budgetMs: 130000 }), false, 'the budget it is compared with still decides');
    assert.equal(wantsUnbounded('await tools.bash({ command: "ls", timeoutMs: 900000 })', TARGETS), true, 'a budget above the program default does');
    assert.equal(wantsUnbounded('await tools.bash({ command: "ls", timeoutMs: 900000 })', { ...TARGETS, budgetMs: 1000000 }), false, 'the runtime own default decides');
    assert.equal(wantsUnbounded('await tools.wait_agent({ timeout_ms: 1000 })', TARGETS), true);
    assert.equal(wantsUnbounded('await tools.bash({ command: "du ~", timeoutMs: 600000 })', TARGETS), true, 'an explicit call budget outlives the default program budget');
    assert.equal(wantsUnbounded('await tools.job_output({ job_id: "j", wait: true })', TARGETS), true);
    assert.equal(wantsUnbounded('await tools.job_output({ job_id: "j", wait: false })', TARGETS), false, 'a non-blocking read is not a wait');
    assert.equal(wantsUnbounded(prelude.injectScopedReplPrelude('const r = await tools.bash({ command: "x", timeoutMs: 600000 })'), TARGETS), true);
  });

  it('resolves a waiting program with no deadline and keeps everything else', () => {
    const runtime = runtimeWithDeadline();
    installUnboundedDeadline(runtime, TARGETS);
    const waiting = runtime.resolve({ program: 'await tools.ask_user_question({})' });
    assert.equal(waiting.timeoutMs, null);
    assert.equal(waiting.cwd, '/w');
    assert.equal(waiting.program, 'await tools.ask_user_question({})');
    assert.equal(runtime.resolve({ program: 'await tools.bash({})' }).timeoutMs, 120000);
    assert.equal(
      runtime.resolve({ program: 'await tools.bash({ sandbox_permissions: "danger-full-access", justification: "x" })' }).timeoutMs,
      null,
      'an approval wait must not race the budget either',
    );
  });

  it('compares an explicit call budget with the budget this resolve produces', () => {
    const runtime = {
      resolve(request) {
        return { program: request.program, cwd: '/w', timeoutMs: request.timeoutMs ?? 120000 };
      },
    };
    installUnboundedDeadline(runtime, TARGETS);
    assert.equal(
      runtime.resolve({ program: 'await tools.bash({ command: "ls", timeoutMs: 120000 })', timeoutMs: 300000 }).timeoutMs,
      300000,
      'a shorter call budget keeps the longer program budget',
    );
    assert.equal(
      runtime.resolve({ program: 'await tools.bash({ command: "ls", timeoutMs: 300000 })', timeoutMs: 300000 }).timeoutMs,
      null,
      'a call budget equal to the resolved program budget lifts it',
    );
    assert.equal(
      runtime.resolve({ program: 'await tools.bash({ command: "ls", timeoutMs: 120000 })', timeoutMs: 120000 }).timeoutMs,
      null,
      'the resolved budget is used when run_code passes its own timeoutMs',
    );
    assert.equal(runtime.resolve({ program: 'await tools.bash({ command: "ls", timeoutMs: 120000 })' }).timeoutMs, null);
  });

  it('leaves a spec without a numeric deadline and a throwing provider alone', () => {
    const unbounded = { resolve: () => ({ timeoutMs: null }) };
    installUnboundedDeadline(unbounded, TARGETS);
    assert.equal(unbounded.resolve({ program: 'ask_user_question()' }).timeoutMs, null);
    const failure = new Error('rejected');
    const rejecting = { resolve() { throw failure; } };
    installUnboundedDeadline(rejecting, TARGETS);
    assert.throws(() => rejecting.resolve({ program: 'ask_user_question()' }), /rejected/);
    assert.equal(installUnboundedDeadline(undefined, TARGETS), undefined, 'an unpatched runtime leaves the install attempt open');
  });

  it('patches once and restores the original method', () => {
    const runtime = runtimeWithDeadline();
    const original = runtime.resolve;
    const restore = installUnboundedDeadline(runtime, TARGETS);
    const patched = runtime.resolve;
    assert.notEqual(patched, original);
    const restoreSecond = installUnboundedDeadline(runtime, TARGETS);
    assert.equal(runtime.resolve, patched, 'a second install must not stack a wrapper');
    restore();
    assert.equal(runtime.resolve, patched, 'a disposed earlier instance must not undo the live patch');
    restoreSecond();
    assert.equal(runtime.resolve, original, 'the owner restores the original method');
  });

  it('refreshes the targets of an already patched runtime', () => {
    const runtime = runtimeWithDeadline();
    const restore = installUnboundedDeadline(runtime, { tools: ['ask_user_question'], fields: [] });
    assert.equal(runtime.resolve({ program: 'await tools.bash({ sandbox_permissions: "x" })' }).timeoutMs, 120000);
    // A plugin reload reuses the runtime service; its new settings must take effect.
    installUnboundedDeadline(runtime, { tools: ['ask_user_question'], fields: ['sandbox_permissions'] });
    assert.equal(runtime.resolve({ program: 'await tools.bash({ sandbox_permissions: "x" })' }).timeoutMs, null);
    restore();
  });

  it('patches the runtime at load, not only once a program arrives', async () => {
    const runtime = runtimeWithDeadline();
    const h = harness({ runtime });
    apply(h.ctx, undefined);
    // Installed eagerly: a program may reach the runtime through another transport first.
    assert.equal(runtime.resolve({ program: 'ask_user_question()' }).timeoutMs, null);
    await h.run('tools/execute', { name: 'run_code', arguments: { code: 'await tools.bash({})' } });
    assert.equal(runtime.resolve({ program: 'await tools.bash({ sandbox_permissions: "x" })' }).timeoutMs, null);
  });

  it('patches a replacement runtime and restores the one it replaced', async () => {
    const first = runtimeWithDeadline();
    const h = harness({ runtime: first });
    apply(h.ctx, undefined);
    assert.equal(first.resolve({ program: 'ask_user_question()' }).timeoutMs, null);
    // A recomposed service carries no patch; the next call must install it there too.
    const second = runtimeWithDeadline();
    const original = h.ctx.get.bind(h.ctx);
    h.ctx.get = name => (name === 'ptcRuntime' ? second : original(name));
    await h.run('tools/execute', { name: 'run_code', arguments: { code: 'await tools.bash({})' } });
    assert.equal(second.resolve({ program: 'ask_user_question()' }).timeoutMs, null);
    assert.equal(first.resolve({ program: 'ask_user_question()' }).timeoutMs, 120000, 'the replaced provider is restored');
  });

  it('stays off when switched off', async () => {
    const runtime = runtimeWithDeadline();
    const h = harness({ runtime });
    apply(h.ctx, { unboundedInteractive: false });
    await h.run('tools/execute', { name: 'run_code', arguments: { code: 'await tools.bash({})' } });
    assert.equal(runtime.resolve({ program: 'ask_user_question()' }).timeoutMs, 120000);
  });
});

describe('wait_agent program timeouts', () => {
  function fakeWaitAgent(results) {
    let calls = 0;
    const definition = {
      name: 'wait_agent',
      async execute() {
        const value = results[Math.min(calls, results.length - 1)];
        calls += 1;
        return value;
      },
    };
    return { definition, calls: () => calls };
  }

  function programWait(definition, extra = {}) {
    return {
      name: 'wait_agent', arguments: { timeout_ms: 180000 }, parent: {}, definition,
      signal: new AbortController().signal, ...extra,
    };
  }

  it('loops past timedOut inside a program while another subagent is live', async () => {
    const h = harness({
      subagents: {
        capacityOf: () => ({ running: 1, limit: 8 }),
        rootOf: caller => caller,
      },
    });
    apply(h.ctx, undefined);
    const { definition, calls } = fakeWaitAgent([
      { timedOut: true }, { timedOut: true }, { timedOut: false },
    ]);
    const exec = programWait(definition, { agent: { id: 'root' } });
    await h.run('tools/execute', exec);
    assert.deepEqual(await definition.execute(exec.arguments, exec), { timedOut: false });
    assert.equal(calls(), 3);
  });

  it('keeps the official timeout when no other subagent is live', async () => {
    const h = harness({
      subagents: {
        capacityOf: () => ({ running: 0, limit: 8 }),
        rootOf: caller => caller,
      },
    });
    apply(h.ctx, undefined);
    const { definition, calls } = fakeWaitAgent([{ timedOut: true }, { timedOut: false }]);
    const exec = programWait(definition, { agent: { id: 'root' } });
    await h.run('tools/execute', exec);
    assert.deepEqual(await definition.execute(exec.arguments, exec), { timedOut: true });
    assert.equal(calls(), 1);
  });

  it('leaves a native wait_agent call alone', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const { definition, calls } = fakeWaitAgent([{ timedOut: true }, { timedOut: false }]);
    const original = definition.execute;
    const exec = programWait(definition, { parent: undefined });
    await h.run('tools/execute', exec);
    assert.equal(definition.execute, original);
    assert.deepEqual(await definition.execute(exec.arguments, exec), { timedOut: true });
    assert.equal(calls(), 1);
  });

  it('follows the interactive-wait switches', async () => {
    for (const config of [{ unboundedInteractive: false }, { interactiveTools: ['ask_user_question'] }]) {
      const h = harness();
      apply(h.ctx, config);
      const { definition } = fakeWaitAgent([{ timedOut: true }, { timedOut: false }]);
      const original = definition.execute;
      const exec = programWait(definition);
      await h.run('tools/execute', exec);
      assert.equal(definition.execute, original, JSON.stringify(config));
    }
  });

  it('keeps the wait call working when the definition cannot be wrapped', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const definition = { name: 'wait_agent', execute: async () => ({ timedOut: true }) };
    Object.defineProperty(definition, 'execute', { value: definition.execute, writable: false });
    const exec = programWait(definition);
    await h.run('tools/execute', exec);
    assert.ok(h.logs.warn.some(line => line.includes('could not ignore the wait_agent timeout')));
    assert.deepEqual(await definition.execute(exec.arguments, exec), { timedOut: true });
  });
});

describe('service patch ownership', () => {
  it('puts back an own method instead of deleting it', () => {
    // A provider that assigns `this.resolve = …` in its constructor owns the method; deleting
    // it on restore would leave `runtime.resolve is not a function` behind.
    const own = { resolve() { return { timeoutMs: 120000 }; } };
    const original = own.resolve;
    const restore = installUnboundedDeadline(own, { tools: DEFAULT_INTERACTIVE_TOOLS, fields: DEFAULT_APPROVAL_FIELDS });
    assert.equal(own.resolve({ program: 'ask_user_question()' }).timeoutMs, null);
    restore();
    assert.equal(typeof own.resolve, 'function', 'the method must still exist');
    assert.equal(own.resolve, original, 'and be the one the provider installed');
    assert.equal(own.resolve({ program: 'ask_user_question()' }).timeoutMs, 120000);
  });

  it('patches the provider behind a proxy and restores it by deleting the own method', () => {
    class Runtime { resolve(request) { return { program: request.program, cwd: '/w', timeoutMs: 120000 }; } }
    const provider = new Runtime();
    // Cordis hands a fresh proxy per ctx.get; `cordis.original` is the provider behind it.
    const proxy = { [Symbol.for('cordis.original')]: provider };
    const restore = installUnboundedDeadline(proxy, {
      tools: DEFAULT_INTERACTIVE_TOOLS, fields: DEFAULT_APPROVAL_FIELDS, blockingFields: DEFAULT_BLOCKING_FIELDS,
    });
    assert.equal(Object.hasOwn(provider, 'resolve'), true, 'the patch belongs to the provider');
    assert.equal(Object.hasOwn(proxy, 'resolve'), false);
    assert.equal(provider.resolve({ program: 'ask_user_question()' }).timeoutMs, null);
    restore();
    assert.equal(Object.hasOwn(provider, 'resolve'), false, 'restored to the prototype method');
    assert.equal(provider.resolve({ program: 'ask_user_question()' }).timeoutMs, 120000);
  });
});

describe('dropped escalation notes', () => {
  it('tells a blank justification apart from a request that cannot widen', async () => {
    const h = harness({ mode: 'read-only', definitions: { bash: BASH_DEFINITION } });
    apply(h.ctx, undefined);
    await h.run('tools/pre-execute', { name: 'bash', callId: 'e1', arguments: { command: 'ls', sandbox_permissions: 'danger-full-access', justification: '   ' } });
    const decision = await h.post(
      { name: 'bash', callId: 'e1', arguments: { command: 'ls' } },
      { isError: false, content: [{ type: 'text', text: 'ok' }] },
    );
    const note = decision.content.map(block => block.text).join('\n');
    assert.match(note, /blank `justification`/, 'the reason is the justification, not the mode');
    assert.match(note, /cannot grant an escalation without a reason/);
    assert.doesNotMatch(note, /cannot widen/);
  });

  it('does not print an undefined mode when the policy is unknown', async () => {
    const h = harness({ noPolicy: true, definitions: { bash: BASH_DEFINITION } });
    apply(h.ctx, undefined);
    const exec = { name: 'bash', callId: 'e2', arguments: { command: 'ls', sandbox_permissions: 'workspace-write', justification: 'why' } };
    await h.run('tools/pre-execute', exec);
    // Unknown current mode keeps the call untouched, so nothing is claimed either way.
    assert.equal(exec.arguments.sandbox_permissions, 'workspace-write');
  });
});

describe('failure containment', () => {
  it('lets a later listener error through instead of resuming the chain twice', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    h.ctx.on('tools/pre-execute', () => { throw new Error('policy listener exploded'); });
    await assert.rejects(
      () => h.run('tools/pre-execute', { name: 'read', callId: 'x1', arguments: { file_path: '/nope' } }),
      /policy listener exploded/,
      'the real error must survive; a double next() would replace it',
    );
  });

  it('keeps a later listener replacement instead of restoring the original failure text', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    h.ctx.on('tools/post-execute', async () => ({ kind: 'accept', content: [{ type: 'text', text: 'REDACTED by policy' }] }));
    const decision = await h.post(
      { name: 'grep', callId: 'x2', arguments: { pattern: '(' } },
      { isError: true, content: [{ type: 'text', text: 'Error: grep pattern rejected by ripgrep: unclosed group secret-token' }] },
    );
    assert.equal(decision.kind, 'block');
    assert.doesNotMatch(decision.feedback[0].text, /secret-token/, 'the replacement content is what the caller sees');
    assert.match(decision.feedback[0].text, /REDACTED/);
  });
});

describe('apply', () => {
  it('installs every hook by default', () => {
    const h = harness();
    apply(h.ctx, undefined);
    assert.equal(h.count('tools/pre-execute'), 2, 'escalation guard and argument repair');
    assert.equal(h.count('tools/execute'), 1);
    assert.equal(h.count('tools/post-execute'), 1);
  });

  it('installs the result observer whenever the program pass is on', () => {
    const h = harness();
    apply(h.ctx, { tools: [], argRepair: false, syntaxRepair: false });
    assert.equal(h.count('tools/post-execute'), 1, 'the retained program text must be retired by someone');
  });

  it('honours each capability switch independently', () => {
    const escalationOff = harness();
    apply(escalationOff.ctx, { tools: [] });
    assert.equal(escalationOff.count('tools/pre-execute'), 1, 'argument repair stays');
    assert.equal(escalationOff.count('tools/execute'), 1);

    const noArgsOff = harness();
    apply(noArgsOff.ctx, { ptcNoArgs: false });
    assert.equal(noArgsOff.count('tools/execute'), 0);

    const repairOff = harness();
    apply(repairOff.ctx, { argRepair: false });
    assert.equal(repairOff.count('tools/pre-execute'), 1, 'only the escalation guard');
    assert.equal(repairOff.count('tools/post-execute'), 1, 'the program notes still need it');
  });
});

describe('resolveConfig', () => {
  const DEFAULTS = {
    tools: [...DEFAULT_TOOLS], ptcNoArgs: true, syntaxCheck: true, unboundedInteractive: true,
    interactiveTools: ['ask_user_question', 'wait_agent', 'trellis_wait'], approvalFields: ['sandbox_permissions'],
    blockingFields: ['timeoutMs', 'wait'],
    syntaxRepair: true, argRepair: true,
  };

  it('defaults to the DSH-native escalating tools plus every program pass', () => {
    assert.deepEqual(resolveConfig(undefined), DEFAULTS);
    assert.equal(DEFAULT_TOOLS.includes('run_code'), true);
  });

  it('trims, de-duplicates, and rejects a non-array', () => {
    assert.deepEqual(resolveConfig({ tools: [' bash ', 'bash', 'run_code'] }), { ...DEFAULTS, tools: ['bash', 'run_code'] });
    assert.throws(() => resolveConfig({ tools: 'bash' }), /must be an array/);
    assert.throws(() => resolveConfig({ interactiveTools: 'ask_user_question' }), /must be an array/);
    assert.throws(() => resolveConfig({ approvalFields: 'sandbox_permissions' }), /must be an array/);
    assert.throws(() => resolveConfig({ blockingFields: 'timeoutMs' }), /must be an array/);
  });

  it('reads every switch and rejects a non-boolean', () => {
    assert.deepEqual(resolveConfig({ ptcNoArgs: false }), { ...DEFAULTS, ptcNoArgs: false });
    assert.deepEqual(resolveConfig({ syntaxCheck: false }), { ...DEFAULTS, syntaxCheck: false });
    assert.deepEqual(resolveConfig({ unboundedInteractive: false }), { ...DEFAULTS, unboundedInteractive: false });
    assert.deepEqual(resolveConfig({ interactiveTools: ['my_ask', 'my_ask'] }), { ...DEFAULTS, interactiveTools: ['my_ask'] });
    assert.deepEqual(resolveConfig({ approvalFields: [' escalated '] }), { ...DEFAULTS, approvalFields: ['escalated'] });
    assert.throws(() => resolveConfig({ ptcNoArgs: 'yes' }), /must be a boolean/);
    assert.throws(() => resolveConfig({ syntaxCheck: 'yes' }), /must be a boolean/);
    assert.throws(() => resolveConfig({ unboundedInteractive: 'yes' }), /must be a boolean/);
    assert.deepEqual(resolveConfig({ syntaxRepair: false, argRepair: false }), { ...DEFAULTS, syntaxRepair: false, argRepair: false });
    assert.throws(() => resolveConfig({ syntaxRepair: 'yes' }), /must be a boolean/);
    assert.throws(() => resolveConfig({ argRepair: 'yes' }), /must be a boolean/);
  });
});

describe('retained environment recovery', () => {
  /** The rejection a stale retained environment produces. */
  const policyConflict = () => Object.assign(
    new Error('persistent PTC: release the retained environment before changing its sandbox policy'),
    { code: 'PTC_RUNTIME_CONFLICT' },
  );

  it('patches the runtime on the first program and retries a stale environment', async () => {
    const owner = {};
    const released = [];
    let runs = 0;
    const runtime = {
      retainsState: true, language: 'typescript', programFormat: 'scoped-repl',
      async release(target) { released.push(target); },
      async run(spec) { runs += 1; if (runs === 1) throw policyConflict(); return { ok: true }; },
    };
    const h = harness({ runtime });
    apply(h.ctx, undefined);
    const exec = { name: 'run_code', callId: 'c1', agent: owner, arguments: { code: '1 + 1' } };
    await h.run('tools/execute', exec);
    assert.deepEqual(await runtime.run({ stateOwner: owner }), { ok: true });
    assert.equal(runs, 2, 'one retry after the release');
    assert.deepEqual(released, [owner]);
  });

  it('tells the program result that the environment was released', async () => {
    const owner = {};
    let runs = 0;
    const runtime = {
      retainsState: true,
      async release() {},
      async run(spec) { runs += 1; if (runs === 1) throw policyConflict(); return {}; },
    };
    const h = harness({ runtime });
    apply(h.ctx, undefined);
    const exec = { name: 'run_code', callId: 'c2', agent: owner, arguments: { code: '1 + 1' } };
    await h.run('tools/execute', exec);
    await runtime.run({ stateOwner: owner });
    const decision = await h.post(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] });
    assert.equal(decision.kind, 'accept');
    const text = decision.content.map(block => block.text).join('\n');
    assert.match(text, /released and the call was retried in a fresh one/);
  });

  it('adds no note when nothing was released', async () => {
    const h = harness();
    apply(h.ctx, undefined);
    const exec = { name: 'run_code', callId: 'c3', agent: {}, arguments: { code: '1 + 1' } };
    const decision = await h.post(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] });
    assert.equal(decision.kind, 'accept');
    assert.equal(decision.content, undefined, 'nothing to explain, so the result stays untouched');
  });
});

describe('a workspace move that retires the retained environment', () => {
  const OK = { isError: false, content: [{ type: 'text', text: 'ok' }] };
  /** A retained runtime whose getter may arrive as a value or as a function (Cordis proxy). */
  const retained = (shape = 'value') => ({
    retainsState: shape === 'value' ? true : () => true,
    async release() {},
    async run() { return {}; },
  });
  /** Run one program for `agent`, so the session has state a move could retire. */
  const prime = async (h, agent) => {
    await h.post({ name: 'run_code', callId: 'p1', agent, arguments: { code: '1 + 1' } }, OK);
  };
  const move = (h, agent, name = 'enter_worktree', result = OK) => h.post(
    { name, callId: 'm1', agent, arguments: {} }, result,
  );

  it('names the loss on the call that moved the root', async () => {
    const h = harness({ runtime: retained() });
    apply(h.ctx, undefined);
    const agent = {};
    await prime(h, agent);
    const decision = await move(h, agent);
    assert.equal(decision.kind, 'accept');
    const text = decision.content.map(block => block.text).join('\n');
    assert.match(text, /retained PTC environment was tied to the old one/);
    assert.match(text, /no variables, functions, or imports from earlier/);
    assert.match(text, /ReferenceError/);
    assert.match(text, /completed external actions are unaffected/);
  });

  it('says it for both moving tools', async () => {
    const h = harness({ runtime: retained() });
    apply(h.ctx, undefined);
    const agent = {};
    await prime(h, agent);
    for (const name of ['enter_worktree', 'exit_worktree']) {
      const decision = await move(h, agent, name);
      assert.match(decision.content.map(block => block.text).join('\n'), /retained PTC environment was tied/, name);
    }
  });

  it('reads a getter that arrives as a function', async () => {
    const h = harness({ runtime: retained('function') });
    apply(h.ctx, undefined);
    const agent = {};
    await prime(h, agent);
    const decision = await move(h, agent);
    assert.match(decision.content.map(block => block.text).join('\n'), /retained PTC environment was tied/);
  });

  it('stays quiet when the runtime does not retain state', async () => {
    const h = harness({ runtime: { retainsState: false, async release() {}, async run() { return {}; } } });
    apply(h.ctx, undefined);
    const agent = {};
    await prime(h, agent);
    const decision = await move(h, agent);
    assert.equal(decision.content, undefined, 'a per-call runtime loses nothing');
  });

  it('stays quiet in a session that has not run a program', async () => {
    const h = harness({ runtime: retained() });
    apply(h.ctx, undefined);
    const decision = await move(h, {});
    assert.equal(decision.content, undefined, 'nothing was there to lose');
  });

  it('stays quiet when the move failed', async () => {
    const h = harness({ runtime: retained() });
    apply(h.ctx, undefined);
    const agent = {};
    await prime(h, agent);
    const decision = await move(h, agent, 'enter_worktree', { isError: true, content: [{ type: 'text', text: 'Error: no such ref' }] });
    const text = (decision.content ?? []).map(block => block.text).join('\n');
    assert.doesNotMatch(text, /retained PTC environment/);
  });

  it('leaves other tools alone', async () => {
    const h = harness({ runtime: retained() });
    apply(h.ctx, undefined);
    const agent = {};
    await prime(h, agent);
    const decision = await h.post({ name: 'bash', callId: 'b1', agent, arguments: { command: 'ls' } }, OK);
    assert.equal(decision.content, undefined);
  });

  it('keeps the move note out of the program that made the move', async () => {
    // A nested call answers the program, not the model: the note is the same either way, and
    // the program sees it as the call's result text rather than as a detached narration.
    const h = harness({ runtime: retained() });
    apply(h.ctx, undefined);
    const agent = {};
    await prime(h, agent);
    const decision = await move(h, agent);
    assert.equal(decision.content.length, 2, 'the result keeps its own block and gains the note');
    assert.equal(decision.content[0].text, 'ok');
  });
});
