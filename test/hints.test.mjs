import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as hints from '../lib/hints.js';
import { bashVariableHint, failureParts, hintForFailure, regexHint, shadowedToolsHint, textOf, unknownJobHint } from '../lib/hints.js';

const hint = (text, extra = {}) => hintForFailure({ text, ...extra });

describe('textOf', () => {
  it('joins text blocks, reads raw strings, and ignores anything else', () => {
    assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\nb');
    assert.equal(textOf('raw'), 'raw');
    assert.equal(textOf(undefined), '');
    assert.equal(textOf({ type: 'text', text: 'x' }), '');
  });
});

describe('text-based helpers', () => {
  it('explains a Rust regex rejection by the construct it names', () => {
    assert.match(regexHint('grep pattern rejected by ripgrep: unclosed character class'), /character class/);
    assert.match(regexHint('nothing to repeat'), /no preceding expression/);
  });

  it('routes the registry lookup from the caller', () => {
    const text = 'TypeError: tools.read is not a function';
    const hintText = shadowedToolsHint(text, name => name === 'read');
    assert.match(hintText, /`read` is a registered tool/);
    assert.equal(hintForFailure({ text }), undefined, 'no lookup, no claim');
    const result = hintForFailure({ text, isToolRegistered: name => name === 'read' });
    assert.equal(result.category, 'usage');
    assert.match(result.message, /keeps its scope/);
    assert.match(result.message, /Rename|rename/);
  });

  it('explains a bash variable only when the program interpolated it', () => {
    const text = 'ReferenceError: PIPESTATUS is not defined';
    assert.equal(hintForFailure({ text: 'x ${PIPESTATUS[0]}' }), undefined, 'without the failure there is nothing to explain');
    const program = 'echo "rc=${PIPESTATUS[0]}"';
    assert.equal(hintForFailure({ text: 'Error: something else', program }), undefined, 'another error is not this shape');
    const notes = hintForFailure({ text: 'Error: code run failed (exception): ' + text, program });
    assert.match(notes.message, /bash variable/);
    assert.equal(hintForFailure({ text, program: 'echo "no expansion"' }), undefined, 'a program that never interpolated it is not this shape');
    assert.equal(bashVariableHint(text, 'const PIPESTATUS = 1; ${PIPESTATUS[0]}'), undefined, 'a declared name is a scope bug');
  });

  it('explains an unknown name read inside a template', () => {
    const program = 'const r = await tools.bash({ command: `cd ${ROOTish} && ls` });';
    const result = hintForFailure({ text: 'Error: ReferenceError: ROOTish is not defined', program });
    assert.match(result.message, /never defines `ROOTish`/);
    assert.match(result.message, /If that template literal is a shell command/);
    assert.equal(hintForFailure({ text: 'Error: ReferenceError: ROOTish is not defined', program: 'const ROOTish = 1; const r = await tools.bash({ command: `${ROOTish}` });' }), undefined);
  });

  it('explains a job id this session does not know', () => {
    const text = 'Error: unknown job bash-dd20fdaa4cc84121';
    const result = hintForFailure({ text, name: 'job_output' });
    assert.equal(result.category, 'usage');
    assert.match(result.message, /bash-dd20fdaa4cc84121/);
    assert.match(result.message, /job_list/);
    assert.match(result.message, /session/);
    assert.equal(hintForFailure({ text: 'Error: unknown job x1', name: 'bash' }), undefined, 'other tools are not this shape');
    assert.match(unknownJobHint(text, 'job_output'), /job_list/);
  });
});

describe('program-shaped hints', () => {
  it('explains the two shapes that need the program text', () => {
    const stdout = hintForFailure({
      text: "Cannot read properties of undefined (reading 'text')",
      program: 'r.stdout.text',
    });
    assert.match(stdout.message, /foreground/);
    assert.notEqual(stdout.category, 'arguments');
    const batch = hintForFailure({ text: 'ToolCallError: nope', program: 'await Promise.all([a, b])' });
    assert.match(batch.message, /allSettled/);
  });

  it('explains an MCP result read through its unwrapped payload', () => {
    const text = "Error: code run failed (exception): TypeError: Cannot read properties of undefined (reading 'map')";
    const program = [
      'const all = await tools.mcp__memory__list_memories({ project: "desktop", limit: 50 });',
      "inspect('ALL', all.items.map(x => x.id));",
    ].join('\n');
    const wrap = hintForFailure({ text, program });
    assert.match(wrap.message, /structuredContent/);
    assert.match(wrap.message, /all\.items/);
    assert.match(wrap.message, /inspect/);
    assert.equal(hintForFailure({ text, program: 'const all = await tools.mcp__x({}); all.structuredContent.items.map(x => x);' }), undefined, 'reading the envelope correctly gets no note');
    assert.equal(hintForFailure({ text, program: 'const all = await tools.bash({ command: "ls" }); all.items.map(x => x);' }), undefined, 'a value that did not come from an MCP tool is not this shape');
  });

  it('explains HTML parsed as JSON when web_fetch returned it', () => {
    const text = "Error: code run failed (exception): SyntaxError: Unexpected token '<', '<html><hea'... is not valid JSON\n    at JSON.parse (<anonymous>)";
    const program = [
      'const a = await tools.web_fetch({ url: "https://api.github.com/repos/x/y/issues/1" });',
      'const j = JSON.parse(a.body.content);',
    ].join('\n');
    const result = hintForFailure({ text, program });
    assert.equal(result.category, 'usage');
    assert.match(result.message, /HTML/);
    assert.match(result.message, /statusCode/);
    assert.match(result.message, /body\.kind/);
  });

  it('does not blame the read caps when JSON.parse received HTML', () => {
    const text = "Error: code run failed (exception): SyntaxError: Unexpected token '<', '<html><hea'... is not valid JSON";
    const program = 'const page = await tools.read({ file_path: "page.html" }); const data = JSON.parse(page);';
    const result = hintForFailure({ text, program });
    assert.match(result.message, /HTML/);
    assert.doesNotMatch(result.message, /caps each line/);
  });

  it('explains JSON assembled from a read window cut by the byte cap', () => {
    const text = 'Error: code run failed (exception): SyntaxError: Expected double-quoted property name in JSON at position 27511 (line 681 column 19)';
    const program = [
      'const r = await tools.read({ file_path: "/tmp/plan.json" });',
      'const data = JSON.parse(r.lines.map(l => l.text).join("\\n"));',
    ].join('\n');
    const result = hintForFailure({ text, program });
    assert.match(result.message, /caps each line at 2000 characters/);
    assert.match(result.message, /50 KB/);
    assert.match(result.message, /totalLines/);
  });

  it('explains JSON parsed from a capped command tail', () => {
    const token = String.fromCharCode(0xFFFD);
    const text = `Error: code run failed (exception): SyntaxError: Unexpected token '${token}'`;
    const program = [
      'const rr = await tools.bash({ description: "Cat current JSON", command: "cat /tmp/big.json" });',
      'const d = JSON.parse(rr.stdout.text);',
    ].join('\n');
    const result = hintForFailure({ text, program });
    assert.match(result.message, /command output/);
    assert.match(result.message, /keeps only the tail/);
    assert.match(result.message, /replacement character/);
    assert.match(result.message, /readFile/);
    assert.equal(hintForFailure({ text, program: 'const x = 1;' }), undefined, 'no JSON.parse, no claim');
  });

  it('explains JSON parsed from binary text without blaming command output', () => {
    const token = String.fromCharCode(0xFFFD);
    const text = `Error: code run failed (exception): SyntaxError: Unexpected token '${token}'`;
    const program = 'const header = JSON.parse(buf.subarray(4, 40).toString("utf8"));';
    const result = hintForFailure({ text, program });
    assert.match(result.message, /invalid UTF-8/);
    assert.doesNotMatch(result.message, /keeps only the tail/);
  });

  it('explains inline flags rejected by the JavaScript regex parser', () => {
    const text = 'Error: code run failed (exception): SyntaxError: Invalid regular expression: /(?i)trellis|spec/: Invalid group';
    const program = 'const ban = /(?i)trellis|spec|sessionex/;';
    const result = hintForFailure({ text, program });
    assert.match(result.message, /no inline flags/);
    assert.match(result.message, /new RegExp/);
    assert.equal(hintForFailure({ text, program: 'const ban = /trellis|spec/;' }), undefined, 'no inline flag in the pattern, no claim');
  });

  it('explains a string called as a tag after an unescaped backtick', () => {
    const tick = String.fromCharCode(96);
    const slash = String.fromCharCode(92);
    const program = [
      'const text = ' + tick + '# Title',
      '- ' + slash + tick + 'respan-*' + tick + tick + '、more' + tick + ';',
      'inspect(text);',
    ].join('\n');
    const text = 'Error: code run failed (exception): TypeError: "# Title\n- ' + tick + 'respan-*" is not a function';
    const result = hintForFailure({ text, program, name: 'run_code' });
    assert.match(result.message, /two template literals/);
    assert.match(result.message, /line 2, column 14/);
    assert.match(result.message, /unescaped backtick/);
    assert.equal(hintForFailure({ text, name: 'run_code' }), undefined, 'the program text is what proves it');
    assert.equal(hintForFailure({ text, program: 'const s = "x"; s();', name: 'run_code' }), undefined, 'no adjacency, no claim');
  });

  it('explains a static import only from the direct parser failure or a location-first parser stack', () => {
    const program = 'import fs from "node:fs";';
    const direct = "Error: code run failed (exception): SyntaxError: 'import' and 'export' may appear only with 'sourceType: module'";
    assert.match(hintForFailure({ text: direct, program, name: 'run_code' }).message, /static `import`/);
    assert.match(hintForFailure({ text: "Error: code run failed (exception): 'import' and 'export' may appear only with 'sourceType: module'", program }).message, /static `import`/);
    const stack = 'Error: code run failed (exception): /tmp/.ptc-repl-1.js:1\n' + program
      + '\n^\n\nSyntaxError: \'import\' and \'export\' may appear only with \'sourceType: module\'';
    assert.match(hintForFailure({ text: stack, program, name: 'run_code' }).message, /static `import`/);
    for (const head of ['ToolCallError: command failed', 'Error: wrapper']) {
      const quoted = 'Error: code run failed (exception): ' + head
        + '\n\nSyntaxError: \'import\' and \'export\' may appear only with \'sourceType: module\'';
      assert.equal(
        hintForFailure({ text: quoted, program: 'const value = 1;', name: 'run_code' }),
        undefined,
        head,
      );
    }
    const wrapped = "Error: code run failed (exception): Error: wrapped: SyntaxError: 'import' and 'export' may appear only with 'sourceType: module'";
    assert.equal(hintForFailure({ text: wrapped, program, name: 'run_code' }), undefined);
    assert.equal(hintForFailure({ text: direct, program, name: 'grep' }), undefined);
    assert.equal(hintForFailure({ text: direct, program, name: 'bash' }), undefined);
  });
});

describe('message-only hints', () => {
  it('says nothing about a failure with no known shape', () => {
    assert.equal(hintForFailure({ text: 'Error: something broke' }), undefined);
  });

  it('explains a query list above the configured per-call cap', () => {
    const ten = hint('Error: invalid arguments: queries must contain at most 10 queries');
    assert.equal(ten.category, 'arguments');
    assert.match(ten.message, /limited to 10 per call/);
    assert.match(ten.message, /Split the list into calls/);
    assert.doesNotMatch(ten.message, /did not run/);
    assert.match(hint('Error: queries must contain at most 1 query').message, /limited to 1 per call/);
    assert.match(hint('Error: queries must contain at most 4 queries').message, /limited to 4 per call/);
    assert.equal(hint('Error: queries must contain at most 10 things'), undefined, 'another shape gets no claim');
  });

  it('removes the memory_write alias redirect', () => {
    for (const tool of ['memory_write_team', 'memory_write', 'memory_write_private']) {
      const text = `Error executing tool ${tool}: 1 validation error for ${tool}Arguments\ncontent\n  Field required [type=missing]`;
      assert.equal(hint(text), undefined, tool);
      assert.equal(hint(text, { name: tool }), undefined, tool);
      assert.equal(hint(text, { name: 'mcp__memory__' + tool }), undefined, tool);
    }
    for (const name of ['memory_write_team', 'memory_write_private', 'mcp__memory__memory_write_team']) {
      assert.equal(Object.hasOwn(hints, name), false, name);
    }
    assert.equal(typeof hints.notesFor, 'undefined');
    assert.equal(typeof hints.declaresToolsHint, 'undefined');
    assert.equal(typeof hints.memoryContentHint, 'undefined');
  });

  it('explains an anchor that occurs more than once', () => {
    const text = 'Error: old_string matched 17 times in "/tmp/a.md"; provide a more specific old_string or set replace_all to true';
    const result = hintForFailure({ text, name: 'edit' });
    assert.equal(result.category, 'anchor');
    assert.match(result.message, /appears 17 times/);
    assert.match(result.message, /replace_all/);
    assert.equal(hintForFailure({ text, name: 'grep' }), undefined);
  });

  it('explains binary content only for read', () => {
    assert.match(hint('cannot read "x": binary file', { name: 'read' }).message, /binary content/);
    assert.match(hint('cannot read "x": invalid UTF-8 text', { name: 'read' }).message, /binary content/);
    assert.equal(hint('cannot read "x": binary file', { name: 'grep' }), undefined);
  });

  it('explains a rejected patch hunk whose preview is only its first old line', () => {
    const text = 'Error: Patch rejected before any change (1 problems):\n'
      + '- operation 1 (update src/a.md, patch line 2): cannot patch "src/a.md": hunk at patch line 3 (oldLines) does not match — const old = 1';
    const result = hintForFailure({ text, name: 'apply_patch' });
    assert.match(result.message, /only the hunk's first old line/);
    assert.match(result.message, /one contiguous block/);
    assert.match(result.message, /`-- …`/);
    assert.equal(hintForFailure({ text, name: 'edit' }), undefined, 'other tools are not this shape');
    const context = text.replace('(oldLines)', '(context)').replace('— const old = 1', '— ### Heading');
    assert.match(hintForFailure({ text: context, name: 'apply_patch' }).message, /matched as one file line/);
    const other = 'Error: Patch rejected before any change (1 problems):\n'
      + '- operation 1 (update src/a.md, patch line 2): cannot modify "src/a.md" because it has not been read';
    assert.equal(hintForFailure({ text: other, name: 'apply_patch' }), undefined, 'other refusals are not hunk mismatches');
  });

  it('explains that the grep tool has no multiline mode', () => {
    const text = 'Error: grep search failed (exit 2): rg: the literal "' + String.fromCharCode(92) + 'n" is not allowed in a regex'
      + '\n\nConsider enabling multiline mode with the --multiline flag (or -U for short).';
    const result = hintForFailure({ text, name: 'grep' });
    assert.match(result.message, /without multiline mode/);
    assert.match(result.message, /no flag to enable it/);
    assert.match(result.message, /rg -U/);
    assert.equal(hintForFailure({ text: 'Error: grep search failed (exit 2): rg: unclosed character class', name: 'grep' }), undefined, 'a different rg refusal is not this shape');
  });
});

describe('no-argument and escalation hints', () => {
  it('always states both binding conditions and never claims installation', () => {
    const result = hint('Error: code run failed (exception): ToolCallError: binding arguments must be lossless JSON');
    assert.equal(result.category, 'usage');
    assert.match(result.message, /If the argument was omitted, pass `\{\}` explicitly/);
    assert.match(result.message, /no value inside the object is `undefined`/);
    assert.doesNotMatch(result.message, /prelude|installed/i);
  });

  it('suggests escalation field fixes only when enabled, without implying approval', () => {
    const floor = "Error: code run failed (exception): ToolCallError: sandbox escalation to \"workspace-write\" is not strictly wider than this call's current \"danger-full-access\" mode";
    assert.equal(hintForFailure({ text: floor, name: 'bash' }), undefined, 'off by default');
    const result = hintForFailure({ text: floor, name: 'bash', allowEscalation: true });
    assert.equal(result.category, 'usage');
    assert.match(result.message, /cannot widen this call's standing mode/);
    assert.match(result.message, /DSH's own approval/);
    assert.doesNotMatch(result.message, /will be approved|approved automatically|auto-approved/i);
    const pair = hintForFailure({ text: 'Error: invalid escalation: sandbox_permissions requires a justification', allowEscalation: true });
    assert.match(pair.message, /needs `sandbox_permissions` and a non-blank `justification`/);
    const unavailable = hintForFailure({ text: 'Error: code run failed (exception): ToolCallError: sandbox_permissions and justification are not available in this composition (x)', allowEscalation: true });
    assert.match(unavailable.message, /omit both fields/);
    const justification = hintForFailure({ text: 'Error: invalid justification: expected a non-empty sentence', allowEscalation: true });
    assert.match(justification.message, /non-blank `justification`/);
    assert.equal(hintForFailure({ text: 'Error: approval cancelled by the user', allowEscalation: true }), undefined, 'cancellation is not field advice');
    assert.equal(hintForFailure({ text: 'Error: sandbox_permissions field not available', allowEscalation: true }), undefined, 'loose mentions are not refusals');
  });
});

describe('failure evidence boundaries', () => {
  it('reads only the failure before captured output and stack frames', () => {
    const parts = failureParts('Error: code run failed (exception): TypeError: boom\n    at run (program.ts:1:1)\nCaptured output:\nhello');
    assert.equal(parts.kind, 'exception');
    assert.equal(parts.firstLine, 'TypeError: boom');
    assert.equal(parts.evidence, 'code run failed (exception): TypeError: boom');
    assert.equal(parts.hasStack, true);
    assert.match(hintForFailure({
      text: 'Error: code run failed (exception): ToolCallError: binding arguments must be lossless JSON\nCaptured output:\ngarbage',
      name: 'run_code',
    }).message, /If the argument was omitted/);
  });

  it('ignores captured program output for message and program hints', () => {
    const text = 'Error: code run failed (exception): TypeError: x is not a function\nCaptured output:\n'
      + 'Error: old_string matched 17 times\n'
      + 'Error: grep pattern rejected by ripgrep: unclosed character class\n'
      + 'Error: invalid arguments: queries must contain at most 10 queries\n'
      + 'Error: unknown job x\n'
      + 'Error: ToolCallError: binding arguments must be lossless JSON\n'
      + "SyntaxError: Unexpected token '<', '<html>' is not valid JSON";
    assert.equal(hintForFailure({ text, name: 'run_code' }), undefined);
    const program = 'const a = await tools.web_fetch({ url: "x" }); const j = JSON.parse(a.body.content);';
    assert.equal(hintForFailure({ text, program, name: 'run_code' }), undefined);
    assert.match(hintForFailure({
      text: "code run failed (exception): Unexpected token '<', '<html>' is not valid JSON",
      program,
      name: 'run_code',
    }).message, /HTML/);
  });

  it('does not match hints quoted inside another exception', () => {
    const program = 'const a = await tools.web_fetch({ url: "x" }); const j = JSON.parse(a.body.content);';
    assert.equal(hintForFailure({
      text: 'Error: code run failed (exception): Error: wrapped: grep pattern rejected by ripgrep: unclosed character class',
      name: 'run_code',
    }), undefined);
    assert.equal(hintForFailure({
      text: 'Error: code run failed (exception): Error: wrapped: invalid arguments: queries must contain at most 10 queries',
      name: 'run_code',
    }), undefined);
    assert.equal(hintForFailure({
      text: 'Error: code run failed (exception): Error: wrapped: ToolCallError: binding arguments must be lossless JSON',
      name: 'run_code',
    }), undefined);
    assert.equal(hintForFailure({
      text: "Error: code run failed (exception): Error: wrapped: SyntaxError: Unexpected token '<', '<html>' is not valid JSON",
      program,
      name: 'run_code',
    }), undefined);
    assert.equal(hintForFailure({
      text: 'Error: code run failed (exception): Error: wrapped: TypeError: tools.read is not a function',
      name: 'run_code',
      isToolRegistered: name => name === 'read',
    }), undefined);
    assert.equal(hintForFailure({
      text: 'Error: code run failed (exception): Error: wrapped: ReferenceError: PIPESTATUS is not defined',
      program: 'const x = `${PIPESTATUS[0]}`;',
      name: 'run_code',
    }), undefined);
  });

  it('keeps another tool message from selecting tool-specific advice', () => {
    const grep = 'grep pattern rejected by ripgrep: unclosed character class';
    assert.equal(hintForFailure({ text: grep, name: 'read' }), undefined);
    assert.equal(hintForFailure({ text: grep, name: 'run_code' }), undefined);
    assert.equal(hintForFailure({ text: 'invalid arguments: queries must contain at most 2 queries', name: 'run_code' }), undefined);
    assert.match(hintForFailure({ text: grep, name: 'grep' }).message, /Rust regex/);
    assert.match(hintForFailure({ text: 'invalid arguments: queries must contain at most 2 queries', name: 'web_search' }).message, /limited to 2/);
  });

  it('keeps an exact child failure diagnosable', () => {
    const text = 'Error: code run failed (exception): ToolCallError: grep pattern rejected by ripgrep: unclosed character class';
    const result = hintForFailure({ text, name: 'grep' });
    assert.match(result.message, /Rust regex/);
  });
});

describe('hintForFailure contract', () => {
  it('returns one plain object with an allowed category', () => {
    const cases = [
      ['Error: invalid arguments: queries must contain at most 2 queries', {}],
      ['Error: old_string matched 2 times in "a"', { name: 'edit' }],
      ['Error: binding arguments must be lossless JSON', {}],
      ['Error: something broke', {}],
    ];
    for (const [text, extra] of cases) {
      const result = hintForFailure({ text, ...extra });
      if (result === undefined) continue;
      assert.ok(['arguments', 'anchor', 'usage'].includes(result.category), result.category);
      assert.equal(typeof result.message, 'string');
      assert.equal(Object.hasOwn(result, 'action'), false, 'the caller owns the marker action');
    }
  });
});
