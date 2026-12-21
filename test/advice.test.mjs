import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { diagnoseFailure } from '../lib/advice.js';

const root = mkdtempSync(join(tmpdir(), 'ptc-advice-'));
const outside = mkdtempSync(join(tmpdir(), 'ptc-advice-outside-'));
mkdirSync(join(root, 'src', 'gateway'), { recursive: true });
mkdirSync(join(root, 'dir'), { recursive: true });
mkdirSync(join(root, 'longdir'), { recursive: true });
writeFileSync(join(root, 'sample.ts'), ['export function run() {', '  const a = 1;', '  const b = 2;', '  return a + b;', '}', ''].join('\n'));
writeFileSync(join(root, 'lines.txt'), ['one', 'two', 'three', 'four', 'five', ''].join('\n'));
writeFileSync(join(root, 'src', 'gateway', 'mod.rs'), 'fn main() {}\n');
writeFileSync(join(root, 'dir', 'mod.rs'), '');
for (let i = 0; i < 20; i += 1) writeFileSync(join(root, 'longdir', 'entry-' + String(i).padStart(2, '0') + '-' + 'x'.repeat(40)), '');
writeFileSync(join(outside, 'secret.txt'), 'secret');
symlinkSync(outside, join(root, 'escape'));
after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const DEFAULT_RUNTIME = { language: 'typescript', programFormat: 'function-body' };
function makeCtx(options = {}) {
  const runtime = Object.hasOwn(options, 'runtime') ? options.runtime : DEFAULT_RUNTIME;
  const getCalls = [];
  return {
    getCalls,
    get(name) {
      getCalls.push(name);
      if (name === 'sandboxPolicy') return options.root === undefined ? undefined : { resolve: () => ({ workspaceRoot: options.root }) };
      if (name === 'ptcRuntime') return runtime;
      return undefined;
    },
    tools: { get: options.toolLookup ?? (() => undefined) },
  };
}
function config(overrides = {}) {
  return { argRepair: true, syntaxCheck: true, syntaxRepair: true, ptcNoArgs: false, tools: ['bash', 'read', 'edit', 'grep', 'glob', 'run_code'], ...overrides };
}
function exec(name, args, extra = {}) { return { name, arguments: args, ...extra }; }
function fail(text, options = {}) {
  const content = options.content ?? [{ type: 'text', text: 'Error: ' + text }];
  const result = { isError: true, content };
  const info = typeof options.info === 'string'
    ? { ...(options.name === undefined ? {} : { name: options.name }), code: options.info }
    : options.info ?? (options.name === undefined ? undefined : { name: options.name });
  if (info !== undefined || options.message !== undefined) {
    result.error = {
      ...(options.message !== undefined ? { message: options.message } : {}),
      ...(info !== undefined ? { info } : {}),
    };
  }
  return result;
}
const readDefinition = {
  name: 'read',
  parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false },
};

describe('baseline', () => {
  it('ignores successful results and empty errors', () => {
    const ctx = makeCtx({ root });
    assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'sample.ts' }), { isError: false, content: [] }, config()), undefined);
    assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'sample.ts' }), { content: [] }, config()), undefined);
    assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'sample.ts' }), { isError: true, content: [] }, config()), undefined);
  });

  it('leaves an unknown failure alone and does not probe the workspace', () => {
    const ctx = makeCtx({ root });
    assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'sample.ts' }), fail('something broke'), config()), undefined);
    assert.equal(ctx.getCalls.includes('sandboxPolicy'), false, 'no root probe for an unknown error');
  });

  it('skips a failure that already carries an inner marker', () => {
    const ctx = makeCtx({ root });
    const text = 'code run failed (exception): ToolCallError: binding arguments must be lossless JSON\n\n[ptc-diag v1 usage/suggested] already annotated';
    assert.equal(diagnoseFailure(ctx, exec('run_code', { code: 'const x = 1;' }), fail(text), config()), undefined);
  });
});

describe('argument validation', () => {
  it('gives the schema suggestion only for an argument validation failure', () => {
    const ctx = makeCtx({ root });
    const result = fail('invalid arguments: missing required property "file_path"', { info: 'INVALID_ARGS' });
    const diagnosis = diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config());
    assert.equal(diagnosis.category, 'arguments');
    assert.equal(diagnosis.action, 'suggested');
    assert.match(diagnosis.message, /missing required field `file_path`/);
    assert.match(diagnosis.message, /arguments were not changed/);
  });

  it('does not attach schema advice to a permission failure', () => {
    const ctx = makeCtx({ root });
    const result = fail('permission denied: cannot read sample.ts', { info: 'EACCES' });
    assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config()), undefined);
    assert.equal(ctx.getCalls.includes('sandboxPolicy'), false, 'a refusal does not probe the root');
  });

  it('never advises on abort, cancellation or denial even when text looks like a schema error', () => {
    const ctx = makeCtx({ root });
    const text = 'invalid arguments: missing required property "file_path"';
    for (const info of ['TOOL_ABORTED', 'APPROVAL_DENIED', 'SANDBOX_APPROVAL_CANCELLED']) {
      assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, fail(text, { info }), config()), undefined, info);
    }
    assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, fail('tool call aborted'), config()), undefined);
  });

  it('passes ApprovalError and APPROVAL_* through without schema advice or a disk probe', () => {
    const ctx = makeCtx({ root });
    const text = 'invalid arguments: target not found';
    for (const info of [
      { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
      { name: 'ApprovalError', code: 'APPROVAL_UNAVAILABLE' },
      { name: 'ApprovalError', code: 'APPROVAL_CANCELLED' },
      { name: 'ApprovalError' },
      { code: 'APPROVAL_REJECTED' },
    ]) {
      const result = fail(text, { info, message: text });
      assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config()), undefined, JSON.stringify(info));
      assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'src/gateway/nope.ts' }), result, config()), undefined, JSON.stringify(info));
    }
    assert.deepEqual(ctx.getCalls, [], 'an approval refusal is never given call-shape advice');
  });

  it('passes cancellation, permission and host refusal identities through before reading the rest', () => {
    const ctx = makeCtx({ root });
    const text = 'invalid arguments: target not found';
    for (const info of [
      { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' },
      { name: 'FsError', code: 'FS_PERMISSION_DENIED' },
      { name: 'FsError', code: 'FS_SANDBOX_DENIED' },
      { name: 'FsError', code: 'EACCES' },
      { name: 'HostUnavailableError', code: 'HOST_UNAVAILABLE' },
      { name: 'HostUnsupportedError', code: 'HOST_UNSUPPORTED' },
      { name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' },
      { name: 'AutoReviewDeniedError', code: 'AUTO_REVIEW_DENIED' },
      { name: 'AutoReviewFailedError', code: 'AUTO_REVIEW_FAILED' },
      { name: 'SandboxEscalationError', code: 'SANDBOX_ESCALATION_REJECTED' },
      { name: 'PolicyError', code: 'POLICY_DENY' },
      { name: 'McpToolError', code: 'MCP_SERVER_UNAVAILABLE' },
    ]) {
      const result = fail(text, { info });
      assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config()), undefined, JSON.stringify(info));
      assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'src/gateway/nope.ts' }), result, config()), undefined, JSON.stringify(info));
    }
    assert.deepEqual(ctx.getCalls, [], 'a refusal is passed through before any context lookup');
  });

  it('passes host resolution, composition and output failures through without schema or disk advice', () => {
    const ctx = makeCtx({ root });
    const text = 'invalid arguments: target not found';
    for (const info of [
      { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
      { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
      { name: 'ToolOutputError', code: 'INVALID_TOOL_OUTPUT' },
      { name: 'ToolCompositionError', code: 'INVALID_TOOL_COMPOSITION' },
      { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
      { name: 'CodeResetFailedError', code: 'CODE_RESET_FAILED' },
    ]) {
      const result = fail(text, { info });
      assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config()), undefined, JSON.stringify(info));
      assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'src/gateway/nope.ts' }), result, config()), undefined, JSON.stringify(info));
    }
    assert.deepEqual(ctx.getCalls, [], 'host failures are passed through before any context or disk lookup');
  });

  it('checks explicit refusal wording before schema and path when no structured identity classifies it', () => {
    const ctx = makeCtx({ root });
    for (const refusal of [
      'permission denied',
      'the user rejected tool "read"',
      'tool "read" requires approval, but no approval channel is available',
      'tool "read" requires approval (not yet supported)',
      'no approval channel is available',
    ]) {
      const result = fail('invalid arguments: missing required property "file_path"; ' + refusal);
      assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config()), undefined, refusal);
      assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'src/gateway/nope.ts' }), result, config()), undefined, refusal);
    }
    assert.equal(ctx.getCalls.includes('sandboxPolicy'), false, 'a refusal does not probe the workspace');
  });

  it('treats CODE_RUN_FAILED as a program failure, not outer argument or local evidence', () => {
    const ctx = makeCtx({ root });
    const info = { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' };
    const argText = 'invalid arguments: missing required property "file_path"';
    const argResult = fail(argText, { info });
    assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, argResult, config()), undefined);
    assert.equal(diagnoseFailure(ctx, { ...exec('run_code', { code: 'const x = 1;' }), definition: readDefinition }, argResult, config()), undefined);
    const pathResult = fail('cannot read "src/gateway/nope.ts": not found', { info });
    assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'src/gateway/nope.ts' }), pathResult, config()), undefined);
    assert.equal(ctx.getCalls.includes('sandboxPolicy'), false, 'program failures do not probe local files');
    const syntaxResult = fail('code run failed (exception): Unterminated string constant', { info });
    const diagnosis = diagnoseFailure(ctx, exec('run_code', { code: 'const text = "open;' }), syntaxResult, config());
    assert.equal(diagnosis?.category, 'syntax');
  });

  it('uses explicit INVALID_ARGS even when the message does not spell out the schema shape', () => {
    const ctx = makeCtx({ root });
    const result = fail('call rejected', { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } });
    const diagnosis = diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config());
    assert.equal(diagnosis.category, 'arguments');
    assert.match(diagnosis.message, /missing required field `file_path`/);
  });

  it('keeps third-party validation advice when its wording or generic error code mentions rejection', () => {
    const ctx = makeCtx({ root });
    const text = 'invalid arguments: missing required property "file_path"; value rejected by validator';
    for (const info of [
      { name: 'McpToolError', code: 'MCP_TOOL_ERROR' },
      { name: 'ValidationError', code: 'VALIDATION_REJECTED' },
      { name: 'ValidationError', code: 'VALIDATION_ERROR' },
      undefined,
    ]) {
      const result = fail(text, info === undefined ? {} : { info });
      const diagnosis = diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config());
      assert.equal(diagnosis?.category, 'arguments', JSON.stringify(info));
      assert.match(diagnosis.message, /missing required field `file_path`/);
    }
    assert.equal(ctx.getCalls.includes('sandboxPolicy'), false, 'schema advice does not probe the workspace');
  });

  it('keeps validation diagnosis when refusal wording appears alongside a validation identity', () => {
    const ctx = makeCtx({ root });
    const text = 'invalid arguments: missing required property "file_path"; permission denied';
    for (const info of [
      { name: 'ToolArgsError', code: 'INVALID_ARGS' },
      { name: 'ValidationError', code: 'VALIDATION_REJECTED' },
    ]) {
      const result = fail(text, { info });
      const diagnosis = diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config());
      assert.equal(diagnosis?.category, 'arguments', JSON.stringify(info));
      assert.match(diagnosis.message, /missing required field `file_path`/);
    }
    assert.equal(ctx.getCalls.includes('sandboxPolicy'), false, 'schema advice does not probe the workspace');
  });

  it('gates schema advice on argRepair without suppressing usage hints', () => {
    const ctx = makeCtx({ root });
    const result = fail('invalid arguments: missing required property "file_path"', { info: 'INVALID_ARGS' });
    assert.equal(diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition }, result, config({ argRepair: false })), undefined);
    const noArgs = diagnoseFailure(ctx, exec('run_code', { code: 'const x = 1;' }), fail('code run failed (exception): ToolCallError: binding arguments must be lossless JSON'), config({ argRepair: false }));
    assert.equal(noArgs.category, 'usage');
  });
});

describe('cancellation priority', () => {
  it('checks exec.signal before validation, host lookup, or local evidence on a direct call', () => {
    const ctx = makeCtx({ root });
    const aborted = AbortSignal.abort('stop');
    const validationText = 'invalid arguments: missing required property "file_path"';
    const validation = fail(validationText, { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } });
    assert.equal(
      diagnoseFailure(ctx, { ...exec('read', {}), definition: readDefinition, signal: aborted }, validation, config()),
      undefined,
    );
    const missingText = 'cannot read "src/gateway/nope.ts": not found';
    assert.equal(
      diagnoseFailure(ctx, { ...exec('read', { file_path: 'src/gateway/nope.ts' }), signal: aborted }, fail(missingText), config()),
      undefined,
    );
    assert.deepEqual(ctx.getCalls, [], 'a cancelled call is checked before any host lookup');
  });

  it('checks the child call signal before using its failure as evidence', () => {
    const ctx = makeCtx({ root });
    const result = fail('invalid arguments: missing required property "file_path"', {
      info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
    });
    const child = {
      ...exec('read', {}),
      definition: readDefinition,
      parent: { token: Symbol('root') },
      signal: AbortSignal.abort('stop'),
    };
    assert.equal(diagnoseFailure(ctx, child, result, config()), undefined);
    assert.deepEqual(ctx.getCalls, []);
  });
});

describe('syntax evidence', () => {
  const adjacent = ['const lines = [', '  "a"', '  "b"', '];'].join('\n');
  const parseFailure = 'code run failed (exception): SyntaxError [ERR_INVALID_TYPESCRIPT_SYNTAX]: Expected a semicolon';

  it('offers a verified candidate with a preserved safety tail', () => {
    const ctx = makeCtx({ root, runtime: { language: 'typescript', programFormat() { return 'function-body'; } } });
    const diagnosis = diagnoseFailure(ctx, exec('run_code', { code: adjacent }), fail(parseFailure), config());
    assert.equal(diagnosis.category, 'syntax');
    assert.equal(diagnosis.action, 'candidate');
    assert.match(diagnosis.message, /line 2, column \d+/);
    assert.ok(diagnosis.message.endsWith('not applied or executed.'));
    assert.ok(Array.from(diagnosis.message).length <= 480);
  });

  it('stays a suggestion when syntaxRepair is off or syntaxCheck is off', () => {
    const ctx = makeCtx({ root });
    const suggested = diagnoseFailure(ctx, exec('run_code', { code: adjacent }), fail(parseFailure), config({ syntaxRepair: false }));
    assert.equal(suggested.category, 'syntax');
    assert.equal(suggested.action, 'suggested');
    assert.match(suggested.message, /Fix that spot/);
    assert.equal(diagnoseFailure(ctx, exec('run_code', { code: adjacent }), fail(parseFailure), config({ syntaxCheck: false })), undefined);
  });

  it('does not guess a language or format when the runtime is missing or unknown', () => {
    const missing = makeCtx({ root, runtime: undefined });
    const unknown = diagnoseFailure(missing, exec('run_code', { code: adjacent }), fail(parseFailure), config());
    assert.equal(unknown.category, 'syntax');
    assert.equal(unknown.action, 'suggested');
    assert.match(unknown.message, /did not name its language/);
    assert.doesNotMatch(unknown.message, /line \d+, column/);
    const strong = diagnoseFailure(missing, exec('run_code', { code: adjacent }), fail('code run failed (syntax error): Expected a semicolon'), config());
    assert.equal(strong.category, 'syntax');
    assert.match(strong.message, /did not name its language/);
    const noFormat = makeCtx({ root, runtime: { language: 'typescript' } });
    const format = diagnoseFailure(noFormat, exec('run_code', { code: adjacent }), fail(parseFailure), config());
    assert.equal(format.action, 'suggested');
    assert.match(format.message, /did not name a supported program format/);
    const python = makeCtx({ root, runtime: { language: 'python', programFormat: 'script' } });
    assert.equal(diagnoseFailure(python, exec('run_code', { code: adjacent }), fail(parseFailure), config()), undefined);
  });

  it('reads the runtime format and does not confuse format-specific parse rules', () => {
    const bodyCtx = makeCtx({ root, runtime: { language: 'typescript', programFormat: 'function-body' } });
    const scriptCtx = makeCtx({ root, runtime: { language: 'typescript', programFormat: 'script' } });
    const result = fail('code run failed (exception): Return statement is not allowed here');
    assert.equal(diagnoseFailure(bodyCtx, exec('run_code', { code: 'return 1;' }), result, config()), undefined);
    const script = diagnoseFailure(scriptCtx, exec('run_code', { code: 'return 1;' }), result, config());
    assert.equal(script.category, 'syntax');
    assert.equal(script.action, 'suggested');
    assert.match(script.message, /Return statement is not allowed here/);
  });

  it('does not treat a runtime exception as a parse failure when the program parses', () => {
    const ctx = makeCtx({ root });
    const result = fail('code run failed (exception): TypeError: x is not a function');
    assert.equal(diagnoseFailure(ctx, exec('run_code', { code: 'const x = 1 + 1;' }), result, config()), undefined);
  });

  it('does not reparse a program whose failure already proves it ran', () => {
    for (const message of [
      'code run failed (exception): TypeError: x is not a function',
      'code run failed (exception): ToolCallError: child failed',
      'code run failed (exception): something failed\n    at run (program.ts:1:1)',
      "code run failed (exception): Unexpected token '<', '<html>' is not valid JSON",
      'code run failed (exception): Error: boom',
    ]) {
      const ctx = makeCtx({ root });
      assert.equal(diagnoseFailure(ctx, exec('run_code', { code: adjacent }), fail(message), config()), undefined, message);
      assert.equal(ctx.getCalls.includes('ptcRuntime'), false, 'runtime evidence is classified before consulting the runtime');
    }
  });

  it('still diagnoses a real parse failure when captured output mentions a runtime error', () => {
    const ctx = makeCtx({ root });
    const result = fail('code run failed (exception): Expression expected\nCaptured output:\nTypeError: x is not a function');
    const diagnosis = diagnoseFailure(ctx, exec('run_code', { code: adjacent }), result, config());
    assert.equal(diagnosis?.category, 'syntax');
  });

  it('explains unsupported TypeScript erasure without locating or guessing a candidate', () => {
    const ctx = makeCtx({ root });
    const diagnosis = diagnoseFailure(
      ctx,
      exec('run_code', { code: 'enum Mode { A }' }),
      fail('code run failed (exception): TypeScript enum is not supported in strip-only mode'),
      config(),
    );
    assert.equal(diagnosis?.category, 'syntax');
    assert.equal(diagnosis.action, 'suggested');
    assert.match(diagnosis.message, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
    assert.match(diagnosis.message, /cannot erase in strip-only mode/);
    assert.doesNotMatch(diagnosis.message, /line \d+|candidate edit|reparses the whole program/);
    const stacked = makeCtx({ root });
    const explicit = diagnoseFailure(
      stacked,
      exec('run_code', { code: 'enum Mode { A }' }),
      fail('code run failed (exception): SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: TypeScript enum is not supported in strip-only mode\n    at parse (worker.ts:1:1)'),
      config(),
    );
    assert.equal(explicit?.category, 'syntax');
    assert.match(explicit.message, /cannot erase in strip-only mode/);
  });

  it('keeps the JSON and binding usage hints without reparsing an executed program', () => {
    const ctx = makeCtx({ root });
    const program = adjacent + '\nconst a = await tools.web_fetch({ url: "https://example.test/api" }); const j = JSON.parse(a.body.content);';
    const json = diagnoseFailure(
      ctx,
      exec('run_code', { code: program }),
      fail("code run failed (exception): SyntaxError: Unexpected token '<', '<html></html>' is not valid JSON"),
      config(),
    );
    assert.equal(json?.category, 'usage');
    assert.match(json.message, /HTML/);
    assert.equal(ctx.getCalls.includes('ptcRuntime'), false);
    const bindingCtx = makeCtx({ root });
    const binding = diagnoseFailure(
      bindingCtx,
      exec('run_code', { code: adjacent }),
      fail('code run failed (exception): ToolCallError: binding arguments must be lossless JSON'),
      config(),
    );
    assert.equal(binding?.category, 'usage');
    assert.match(binding.message, /If the argument was omitted/);
    assert.equal(bindingCtx.getCalls.includes('ptcRuntime'), false);
  });

  it('does not report a line before the program starts for a first-line stray quote', () => {
    const ctx = makeCtx({ root });
    const backslash = String.fromCharCode(92);
    const code = 'foo(' + backslash + '"ok' + backslash + '");';
    const result = fail('code run failed (exception): Expected unicode escape');
    const diagnosis = diagnoseFailure(ctx, exec('run_code', { code }), result, config());
    assert.equal(diagnosis?.category, 'syntax');
    assert.doesNotMatch(diagnosis.message, /line 0/);
    assert.match(diagnosis.message, /clue, not a parser position/);
    assert.doesNotMatch(diagnosis.message, /left open|unclosed string/);
  });

  it('does not use captured output or quoted tool text as hint evidence', () => {
    const ctx = makeCtx({ root, toolLookup: name => name === 'read' ? readDefinition : undefined });
    const program = 'const a = await tools.web_fetch({ url: "https://example.test/api" }); const j = JSON.parse(a.body.content);';
    const captured = 'code run failed (exception): TypeError: x is not a function\nCaptured output:\n'
      + 'Error: old_string matched 17 times\n'
      + 'Error: grep pattern rejected by ripgrep: unclosed character class\n'
      + 'Error: invalid arguments: queries must contain at most 10 queries\n'
      + 'Error: ToolCallError: binding arguments must be lossless JSON';
    assert.equal(diagnoseFailure(ctx, exec('run_code', { code: 'const x = 1;' }), fail(captured), config()), undefined);
    for (const message of [
      'code run failed (exception): Error: wrapped: grep pattern rejected by ripgrep: unclosed character class',
      'code run failed (exception): Error: wrapped: invalid arguments: queries must contain at most 10 queries',
      'code run failed (exception): Error: wrapped: ToolCallError: binding arguments must be lossless JSON',
      "code run failed (exception): Error: wrapped: SyntaxError: Unexpected token '<', '<html></html>' is not valid JSON",
      'code run failed (exception): Error: wrapped: TypeError: tools.read is not a function',
    ]) {
      assert.equal(diagnoseFailure(ctx, exec('run_code', { code: program }), fail(message), config()), undefined, message);
    }
  });

  it('explains a real static import parser failure, but not its quoted form', () => {
    const code = 'import fs from "node:fs";';
    const ctx = makeCtx({ root, runtime: { language: 'typescript', programFormat: 'scoped-repl' } });
    const stack = 'code run failed (exception): /virtual/original/.ptc-repl-1.js:1\n' + code
      + '\n^\n\nSyntaxError: \'import\' and \'export\' may appear only with \'sourceType: module\'';
    const real = diagnoseFailure(ctx, exec('run_code', { code }), fail(stack), config());
    assert.equal(real?.category, 'usage');
    assert.match(real.message, /static `import` cannot appear/);
    const wrapped = "code run failed (exception): Error: wrapped: SyntaxError: 'import' and 'export' may appear only with 'sourceType: module'";
    assert.equal(diagnoseFailure(ctx, exec('run_code', { code }), fail(wrapped), config()), undefined);
  });

  it('still diagnoses an exactly matched child exec from the root failure', () => {
    const ctx = makeCtx({ root });
    const child = { ...exec('grep', { pattern: 'x', path: 'src' }), parent: { token: Symbol('parent') } };
    const result = fail('code run failed (exception): ToolCallError: grep search failed (exit 2): rg: the literal "'
      + String.fromCharCode(92) + 'n" is not allowed in a regex\n\nConsider enabling multiline mode with the --multiline flag (or -U for short).');
    const diagnosis = diagnoseFailure(ctx, child, result, config());
    assert.equal(diagnosis?.category, 'usage');
    assert.match(diagnosis.message, /without multiline mode/);
    const read = { ...exec('read', { file_path: 'src/gateway/nope.ts' }), parent: { token: Symbol('parent') } };
    const missing = fail('code run failed (exception): ToolCallError: cannot read "src/gateway/nope.ts": not found', { info: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' } });
    const path = diagnoseFailure(ctx, read, missing, config());
    assert.equal(path?.category, 'path');
    assert.match(path.message, /does not exist/);
  });

  it('diagnoses real DSH parse messages that do not mention SyntaxError', () => {
    const ctx = makeCtx({ root });
    for (const [code, message] of [
      ['const value = 1 +;', 'code run failed (exception): Expression expected'],
      ['const text = "open;', 'code run failed (exception): Unterminated string constant'],
    ]) {
      const diagnosis = diagnoseFailure(ctx, exec('run_code', { code }), fail(message), config());
      assert.equal(diagnosis?.category, 'syntax', message);
    }
  });

  it('never reports syntax when the program parses, even if the message claims a syntax failure', () => {
    const ctx = makeCtx({ root });
    for (const message of [
      'code run failed (exception): Expression expected',
      'code run failed (exception): Unterminated string constant',
      'code run failed (syntax error): Expected a semicolon',
    ]) {
      assert.equal(diagnoseFailure(ctx, exec('run_code', { code: 'const value = 1 + 1;' }), fail(message), config()), undefined, message);
    }
  });

  it('leaves JSON.parse failures to the usage hints', () => {
    const ctx = makeCtx({ root });
    const program = 'const a = await tools.web_fetch({ url: "https://example.test/api" }); const j = JSON.parse(a.body.content);';
    const result = fail("code run failed (exception): SyntaxError: Unexpected token '<', '<html></html>' is not valid JSON");
    const diagnosis = diagnoseFailure(ctx, exec('run_code', { code: program }), result, config());
    assert.equal(diagnosis.category, 'usage');
    assert.match(diagnosis.message, /HTML/);
  });

  it('does not let weak syntax wording steal usage hints when the runtime is unknown', () => {
    const program = 'const a = await tools.web_fetch({ url: "https://example.test/api" }); const j = JSON.parse(a.body.content);';
    const jsonMessage = "code run failed (exception): SyntaxError: Unexpected token '<', '<html></html>' is not valid JSON";
    for (const runtime of [undefined, { language: 'typescript' }]) {
      const ctx = makeCtx({ root, runtime });
      const diagnosis = diagnoseFailure(ctx, exec('run_code', { code: program }), fail(jsonMessage), config());
      assert.equal(diagnosis?.category, 'usage', JSON.stringify(runtime));
      assert.match(diagnosis.message, /HTML/);
    }
    const weakRuntime = makeCtx({ root, runtime: undefined });
    for (const message of [
      'code run failed (exception): Unexpected end of input',
      'code run failed (exception): Expression expected',
    ]) {
      const diagnosis = diagnoseFailure(weakRuntime, exec('run_code', { code: 'const x = 1 + 1;' }), fail(message), config());
      assert.notEqual(diagnosis?.category, 'syntax', message);
    }
  });

  it('does not parse or tokenize an oversized program', () => {
    const ctx = makeCtx({ root });
    const huge = ['const lines = [', '  "a"', '  "b"', '];', '//' + 'x'.repeat(300 * 1024)].join('\n');
    const diagnosis = diagnoseFailure(ctx, exec('run_code', { code: huge }), fail(parseFailure), config());
    assert.equal(diagnosis, undefined);
    assert.equal(ctx.getCalls.includes('ptcRuntime'), false, 'syntax analysis is skipped before reading the runtime');
  });
});

describe('local path and anchor evidence', () => {
  it('names the missing file and nearest existing directory inside the root', () => {
    const ctx = makeCtx({ root });
    const diagnosis = diagnoseFailure(ctx, exec('read', { file_path: 'src/gateway/nope.ts' }), fail('cannot read "src/gateway/nope.ts": not found'), config());
    assert.equal(diagnosis.category, 'path');
    assert.equal(diagnosis.action, 'suggested');
    assert.match(diagnosis.message, /does not exist/);
    assert.match(diagnosis.message, /nearest existing directory inside the workspace is/);
    assert.match(diagnosis.message, /mod\.rs/);
  });

  it('does not treat an aborted.txt filename as a cancellation', () => {
    const ctx = makeCtx({ root });
    for (const { name, text } of [
      { name: 'aborted.txt', text: 'cannot read "aborted.txt": not found' },
      { name: 'aborted.txt', text: 'aborted.txt: not found' },
      { name: 'cancelled.txt', text: 'cannot read "cancelled.txt": not found' },
    ]) {
      const diagnosis = diagnoseFailure(ctx, exec('read', { file_path: name }), fail(text), config());
      assert.equal(diagnosis?.category, 'path', text);
    }
  });

  it('gives only generic advice when the root is unreliable', () => {
    const ctx = makeCtx();
    const diagnosis = diagnoseFailure(ctx, exec('read', { file_path: join(root, 'missing.ts') }), fail('cannot read "missing.ts": not found'), config());
    assert.equal(diagnosis.category, 'path');
    assert.match(diagnosis.message, /The file the call named was not found/);
    assert.doesNotMatch(diagnosis.message, /missing\.ts|nearest existing directory/);
  });

  it('does not read local files for a remote host', () => {
    const ctx = makeCtx({ root });
    const result = diagnoseFailure(ctx, exec('read', { file_path: 'src/gateway/nope.ts' }, { host: { id: 'remote' } }), fail('cannot read "x": not found'), config());
    assert.equal(result, undefined);
    assert.equal(ctx.getCalls.includes('sandboxPolicy'), false);
  });

  it('refuses outside and symlink paths and never reads the error-text path', () => {
    const ctx = makeCtx({ root });
    const escaped = exec('read', { file_path: 'escape/secret.txt' });
    assert.equal(diagnoseFailure(ctx, escaped, fail('cannot read "escape/secret.txt": not found'), config()), undefined);
    assert.equal(diagnoseFailure(ctx, escaped, fail('cannot read "escape/secret.txt": EACCES permission denied'), config()), undefined);
    const existing = exec('read', { file_path: 'lines.txt' });
    assert.equal(diagnoseFailure(ctx, existing, fail('cannot read "other-missing.txt": not found'), config()), undefined, 'the error-text path is not inspected');
  });

  it('does not probe the root for a refusal or missing permission', () => {
    const ctx = makeCtx({ root });
    const result = diagnoseFailure(ctx, exec('read', { file_path: 'missing.ts' }), fail('cannot read "x": not found; permission denied'), config());
    assert.equal(result, undefined);
    assert.equal(ctx.getCalls.includes('sandboxPolicy'), false);
  });

  it('explains a read of a directory', () => {
    const ctx = makeCtx({ root });
    const diagnosis = diagnoseFailure(ctx, exec('read', { file_path: 'dir' }), fail('cannot read "dir": not a regular file'), config());
    assert.equal(diagnosis.category, 'path');
    assert.match(diagnosis.message, /is a directory, not a regular file/);
    assert.match(diagnosis.message, /It holds: mod\.rs/);
  });

  it('explains an out-of-range read window before the not-found code', () => {
    const ctx = makeCtx({ root });
    const diagnosis = diagnoseFailure(ctx, exec('read', { file_path: 'lines.txt', offset: 99, limit: 2 }), fail('offset 99 is out of range for "lines.txt" (5 lines)', { info: 'FS_NOT_FOUND' }), config());
    assert.equal(diagnosis.category, 'path');
    assert.match(diagnosis.message, /has 5 lines/);
    assert.match(diagnosis.message, /offset 99 is past the end/);
    assert.match(diagnosis.message, /starts at line 4/);
    const generic = diagnoseFailure(makeCtx(), exec('read', { file_path: 'lines.txt', offset: 99 }), fail('offset 99 is out of range'), config());
    assert.match(generic.message, /offset is past the end/);
  });

  it('explains a missing edit anchor with the differing line', () => {
    const ctx = makeCtx({ root });
    const args = { file_path: 'sample.ts', old_string: ['export function run() {', '  const a = 9;', '  return a;'].join('\n') };
    const diagnosis = diagnoseFailure(ctx, exec('edit', args), fail('old_string was not found in "sample.ts"'), config());
    assert.equal(diagnosis.category, 'anchor');
    assert.match(diagnosis.message, /line 2 holds `const a = 1;` where the anchor has `const a = 9;`/);
  });

  it('gives generic anchor advice without a root and nothing for a remote host', () => {
    const args = { file_path: 'sample.ts', old_string: 'missing' };
    const generic = diagnoseFailure(makeCtx(), exec('edit', args), fail('old_string was not found'), config());
    assert.equal(generic.category, 'anchor');
    assert.match(generic.message, /not a literal slice/);
    assert.equal(diagnoseFailure(makeCtx({ root }), exec('edit', args, { host: { id: 'remote' } }), fail('old_string was not found'), config()), undefined);
  });

  it('explains a missing grep/glob search path without moving it', () => {
    const ctx = makeCtx({ root });
    const result = fail('IO error for operation on src/gateway/nope: No such file or directory');
    const diagnosis = diagnoseFailure(ctx, exec('grep', { pattern: 'x', path: 'src/gateway/nope' }), result, config());
    assert.equal(diagnosis.category, 'path');
    assert.match(diagnosis.message, /search path/);
    assert.match(diagnosis.message, /was not moved to another directory/);
    assert.match(diagnosis.message, /mod\.rs/);
    const generic = diagnoseFailure(makeCtx(), exec('grep', { pattern: 'x', path: 'nope' }), result, config());
    assert.match(generic.message, /search scope was not changed/);
  });

  it('explains a missing bash workdir only when it is really missing inside the root', () => {
    const ctx = makeCtx({ root });
    const result = fail('the program or the working directory does not exist (spawn bash ENOENT)');
    const missing = diagnoseFailure(ctx, exec('bash', { command: 'ls', workdir: 'missing/dir' }), result, config());
    assert.equal(missing.category, 'path');
    assert.match(missing.message, /workdir/);
    assert.match(missing.message, /does not exist/);
    assert.equal(diagnoseFailure(ctx, exec('bash', { command: 'ls', workdir: root }), result, config()), undefined, 'an existing workdir means the program is missing');
    const generic = diagnoseFailure(makeCtx(), exec('bash', { command: 'ls', workdir: 'missing/dir' }), result, config());
    assert.match(generic.message, /program or the working directory does not exist/);
  });

  it('suppresses path and anchor evidence when argRepair is off', () => {
    const ctx = makeCtx({ root });
    assert.equal(diagnoseFailure(ctx, exec('read', { file_path: 'missing.ts' }), fail('cannot read "missing.ts": not found'), config({ argRepair: false })), undefined);
    const anchor = diagnoseFailure(ctx, exec('edit', { file_path: 'sample.ts', old_string: 'x' }), fail('old_string matched 17 times'), config({ argRepair: false }));
    assert.equal(anchor, undefined);
  });

  it('bounds a long directory listing into one message', () => {
    const ctx = makeCtx({ root });
    const diagnosis = diagnoseFailure(ctx, exec('read', { file_path: 'longdir' }), fail('cannot read "longdir": not a regular file'), config());
    assert.equal(diagnosis.category, 'path');
    assert.ok(Array.from(diagnosis.message).length <= 440);
    assert.equal(diagnosis.message.includes('\n'), false);
  });
});

describe('usage and hint behavior', () => {
  it('keeps the no-argument suggestion with conditional wording regardless of ptcNoArgs', () => {
    const ctx = makeCtx({ root });
    const result = fail('code run failed (exception): ToolCallError: binding arguments must be lossless JSON');
    const diagnosis = diagnoseFailure(ctx, exec('run_code', { code: 'const x = 1;' }), result, config({ ptcNoArgs: false }));
    assert.equal(diagnosis.category, 'usage');
    assert.match(diagnosis.message, /If the argument was omitted/);
    assert.match(diagnosis.message, /no value inside the object is `undefined`/);
    assert.doesNotMatch(diagnosis.message, /prelude|installed/i);
  });

  it('suggests escalation field fixes only for a tool listed in config.tools', () => {
    const ctx = makeCtx({ root });
    const text = "code run failed (exception): ToolCallError: sandbox escalation to \"workspace-write\" is not strictly wider than this call's current \"danger-full-access\" mode";
    const allowed = diagnoseFailure(ctx, exec('bash', { command: 'ls' }), fail(text), config());
    assert.equal(allowed.category, 'usage');
    assert.match(allowed.message, /cannot widen this call's standing mode/);
    assert.doesNotMatch(allowed.message, /will be approved|approved automatically/i);
    assert.equal(diagnoseFailure(ctx, exec('bash', { command: 'ls' }), fail(text), config({ tools: [] })), undefined);
    assert.equal(diagnoseFailure(ctx, exec('bash', { command: 'ls' }), fail('approval cancelled by the user'), config()), undefined);
  });

  it('routes session-scoped job ids through the usage hint', () => {
    const ctx = makeCtx({ root });
    const diagnosis = diagnoseFailure(ctx, exec('job_output', { job_id: 'bash-1' }), fail('unknown job bash-dd20fdaa4cc84121'), config());
    assert.equal(diagnosis.category, 'usage');
    assert.match(diagnosis.message, /job_list/);
  });

  it('keeps the repeated-anchor hint only when argRepair is on', () => {
    const ctx = makeCtx({ root });
    const result = fail('old_string matched 17 times in "sample.ts"; provide a more specific old_string or set replace_all to true');
    const diagnosis = diagnoseFailure(ctx, exec('edit', { file_path: 'sample.ts', old_string: 'x' }), result, config());
    assert.equal(diagnosis.category, 'anchor');
    assert.match(diagnosis.message, /appears 17 times/);
    assert.equal(diagnoseFailure(ctx, exec('edit', { file_path: 'sample.ts', old_string: 'x' }), result, config({ argRepair: false })), undefined);
  });
});
