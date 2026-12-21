import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { declaresToolsHint, notesFor, shadowedToolsHint, textOf } from '../lib/hints.js';

describe('textOf', () => {
  it('joins text blocks and ignores anything else', () => {
    assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\nb');
    assert.equal(textOf(undefined), '');
  });
});

describe('notesFor', () => {
  it('routes the registry lookup from the caller', () => {
    const notes = notesFor({
      text: 'TypeError: tools.read is not a function',
      isToolRegistered: name => name === 'read',
    });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /`read` is a registered tool/);
    assert.equal(notesFor({ text: 'TypeError: tools.read is not a function' }).length, 0, 'no lookup, no claim');
  });

  it('says nothing about a failure with no known shape', () => {
    assert.deepEqual(notesFor({ text: 'Error: something broke' }), []);
  });

  it('explains a Rust regex rejection by the construct it names', () => {
    const notes = notesFor({ text: 'grep pattern rejected by ripgrep: unclosed character class' });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /character class/);
  });

  it('explains a bash variable only when the program interpolated it', () => {
    const text = 'ReferenceError: PIPESTATUS is not defined';
    assert.equal(notesFor({ text: 'x ${PIPESTATUS[0]}' }).length, 0, 'without the failure there is nothing to explain');
    const program = 'echo "rc=${PIPESTATUS[0]}"';
    assert.equal(notesFor({ text: 'Error: something else', program }).length, 0, 'another error is not this shape');
    const notes = notesFor({ text: 'Error: code run failed (exception): ' + text, program });
    assert.match(notes[0], /bash variable/);
    assert.equal(notesFor({ text: 'ReferenceError: PIPESTATUS is not defined', program: 'echo "no expansion"' }).length, 0, 'a program that never interpolated it is not this shape');
  });

  it('explains the two shapes that need the program text', () => {
    const stdout = notesFor({
      text: "Cannot read properties of undefined (reading 'text')",
      program: 'r.stdout.text',
    });
    assert.match(stdout[0], /foreground/);
    const batch = notesFor({ text: 'ToolCallError: nope', program: 'await Promise.all([a, b])' });
    assert.match(batch[0], /allSettled/);
  });

  it('explains an MCP result read through its unwrapped payload', () => {
    const text = "Error: code run failed (exception): TypeError: Cannot read properties of undefined (reading 'map')";
    const program = [
      'const all = await tools.mcp__memory__list_memories({ project: "desktop", limit: 50 });',
      "inspect('ALL', all.items.map(x => x.id));",
    ].join('\n');
    const notes = notesFor({ text, program });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /structuredContent/);
    assert.match(notes[0], /all\.items/);
    assert.match(notes[0], /inspect/);
    const wrapped = notesFor({ text, program: 'const all = await tools.mcp__x({}); all.structuredContent.items.map(x => x);' });
    assert.equal(wrapped.length, 0, 'reading the envelope correctly gets no note');
    const other = notesFor({ text, program: 'const all = await tools.bash({ command: "ls" }); all.items.map(x => x);' });
    assert.equal(other.length, 0, 'a value that did not come from an MCP tool is not this shape');
  });

  it('explains HTML parsed as JSON when web_fetch returned it', () => {
    const text = 'Error: code run failed (exception): SyntaxError: Unexpected token \'<\', "<html><hea"... is not valid JSON\n    at JSON.parse (<anonymous>)';
    const program = [
      'const a = await tools.web_fetch({ url: "https://api.github.com/repos/x/y/issues/1" });',
      'const j = JSON.parse(a.body.content);',
    ].join('\n');
    const notes = notesFor({ text, program });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /HTML/);
    assert.match(notes[0], /statusCode/);
    assert.match(notes[0], /body\.kind/);
  });

  it('does not blame the read caps when JSON.parse received HTML', () => {
    const text = 'Error: code run failed (exception): SyntaxError: Unexpected token \'<\', "<html><hea"... is not valid JSON';
    const program = 'const page = await tools.read({ file_path: "page.html" }); const data = JSON.parse(page);';
    const notes = notesFor({ text, program });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /HTML/);
    assert.doesNotMatch(notes[0], /caps each line/);
  });

  it('explains JSON assembled from a read window cut by the byte cap', () => {
    const text = 'Error: code run failed (exception): SyntaxError: Expected double-quoted property name in JSON at position 27511 (line 681 column 19)';
    const program = [
      'const r = await tools.read({ file_path: "/tmp/plan.json" });',
      'const data = JSON.parse(r.lines.map(l => l.text).join("\\n"));',
    ].join('\n');
    const notes = notesFor({ text, program });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /caps each line at 2000 characters/);
    assert.match(notes[0], /50 KB/);
    assert.match(notes[0], /totalLines/);
  });

  it('explains JSON parsed from a capped command tail', () => {
    const token = String.fromCharCode(0xFFFD);
    const text = `Error: code run failed (exception): SyntaxError: Unexpected token '${token}'`;
    const program = [
      'const rr = await tools.bash({ description: "Cat current JSON", command: "cat /tmp/big.json" });',
      'const d = JSON.parse(rr.stdout.text);',
    ].join('\n');
    const notes = notesFor({ text, program });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /command output/);
    assert.match(notes[0], /keeps only the tail/);
    assert.match(notes[0], /replacement character/);
    assert.match(notes[0], /readFile/);
    assert.equal(notesFor({ text, program: 'const x = 1;' }).length, 0, 'no JSON.parse, no claim');
  });

  it('explains JSON parsed from binary text without blaming command output', () => {
    const token = String.fromCharCode(0xFFFD);
    const text = `Error: code run failed (exception): SyntaxError: Unexpected token '${token}'`;
    const program = 'const header = JSON.parse(buf.subarray(4, 40).toString("utf8"));';
    const notes = notesFor({ text, program });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /invalid UTF-8/);
    assert.doesNotMatch(notes[0], /keeps only the tail/);
  });

  it('explains a query list above the configured per-call cap', () => {
    const ten = notesFor({ text: 'Error: invalid arguments: queries must contain at most 10 queries' });
    assert.equal(ten.length, 1);
    assert.match(ten[0], /limited to 10 per call/);
    assert.match(ten[0], /Split the list into calls/);
    assert.match(ten[0], /did not run/);
    const one = notesFor({ text: 'Error: invalid arguments: queries must contain at most 1 query' });
    assert.equal(one.length, 1);
    assert.match(one[0], /limited to 1 per call/);
    const bare = notesFor({ text: 'Error: queries must contain at most 4 queries' });
    assert.equal(bare.length, 1);
    assert.match(bare[0], /limited to 4 per call/);
    assert.equal(notesFor({ text: 'Error: queries must contain at most 10 things' }).length, 0, 'another shape gets no claim');
  });

  it('names memory_write_team for both current and historical missing-content errors', () => {
    for (const tool of ['memory_write_team', 'memory_write']) {
      const error = `Error executing tool ${tool}: 1 validation error for ${tool}Arguments`;
      const notes = notesFor({ text: error + '\ncontent\n  Field required [type=missing]' });
      assert.equal(notes.length, 1, tool);
      assert.match(notes[0], /`memory_write_team` tool requires its value in `content`/);
      assert.match(notes[0], /`text` is not a declared field/);
      const text = `1 validation error for ${tool}Arguments\ncontent\n  Field required`;
      for (const name of [undefined, tool, `mcp__memory__${tool}`]) {
        assert.deepEqual(notesFor({ name, text }), notes, name);
      }
      const forwarded = `ToolCallError: Error executing tool ${tool}: ${text}`;
      assert.deepEqual(notesFor({ name: 'run_code', text: forwarded }), notes);
      assert.equal(notesFor({ text: error + '\nproject\n  Field required [type=missing]' }).length, 0, tool);
    }
  });

  it('rejects a team write hint when the direct call disagrees with the validation class', () => {
    for (const [tool, other] of [['memory_write_team', 'memory_write'], ['memory_write', 'memory_write_team']]) {
      const text = `1 validation error for ${tool}Arguments\ncontent\n  Field required`;
      for (const name of ['memory_write_private', 'mcp__memory__memory_write_private', 'other', other, `mcp__memory__${other}`]) {
        assert.deepEqual(notesFor({ name, text }), [], name);
      }
    }
  });

  it('does not suggest a team write for unrelated validation errors', () => {
    for (const error of [
      'validation error for memory_write_privateArguments\ncontent',
      'validation error for memory_write_teamArgumentsExtra\ncontent',
      'validation error for memory_write_teamArguments\nother_content',
      'Error executing tool other: 1 validation error for memory_write_teamArguments\ncontent',
    ]) {
      assert.equal(notesFor({ text: error + '\n  Field required [type=missing]' }).length, 0, error);
    }
  });

  it('explains inline flags rejected by the JavaScript regex parser', () => {
    const text = 'Error: code run failed (exception): SyntaxError: Invalid regular expression: /(?i)trellis|spec/: Invalid group';
    const program = 'const ban = /(?i)trellis|spec|sessionex/;';
    const notes = notesFor({ text, program });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /no inline flags/);
    assert.match(notes[0], /new RegExp/);
    assert.equal(notesFor({ text, program: 'const ban = /trellis|spec/;' }).length, 0, 'no inline flag in the pattern, no claim');
  });

  it('explains any undefined name read inside a template, not only bash specials', () => {
    const program = 'const r = await tools.bash({ command: `cd ${ROOTish} && ls` });';
    const notes = notesFor({ text: 'Error: ReferenceError: ROOTish is not defined', program });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /never defines `ROOTish`/);
    assert.match(notes[0], /If that template literal is a shell command/);
  });

  it('says nothing when the program declares the name it failed to read', () => {
    const program = 'const ROOTish = 1; const r = await tools.bash({ command: `${ROOTish}` });';
    assert.equal(notesFor({ text: 'Error: ReferenceError: ROOTish is not defined', program }).length, 0);
  });

  it('explains a job id this session does not know', () => {
    const notes = notesFor({ text: 'Error: unknown job bash-dd20fdaa4cc84121', name: 'job_output' });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /bash-dd20fdaa4cc84121/);
    assert.match(notes[0], /job_list/);
    assert.match(notes[0], /session/);
    assert.equal(notesFor({ text: 'Error: unknown job x1', name: 'bash' }).length, 0, 'other tools are not this shape');
  });

  it('explains a shadowed `tools` only when the tool is registered', () => {
    const text = 'TypeError: tools.bash is not a function';
    assert.equal(shadowedToolsHint(text, () => false), undefined, 'an unknown tool fails the same way with nothing shadowed');
    const known = shadowedToolsHint(text, name => name === 'bash');
    assert.match(known, /keeps its scope/);
    assert.match(known, /Rename|rename/);
    assert.match(known, /`bash` is a registered tool/);
    assert.equal(shadowedToolsHint('TypeError: x.bash is not a function', () => true), undefined);
  });

  it('warns that a `tools` binding outlives the program', () => {
    assert.match(declaresToolsHint(), /keeps its scope/);
    assert.match(declaresToolsHint(), /later program/);
  });

  it('explains an anchor that occurs more than once', () => {
    const text = 'Error: old_string matched 17 times in "/tmp/a.md"; provide a more specific old_string or set replace_all to true';
    const notes = notesFor({ text, name: 'edit' });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /appears 17 times/);
    assert.match(notes[0], /replace_all/);
    assert.equal(notesFor({ text, name: 'grep' }).length, 0);
  });

  it('explains binary content only for read', () => {
   assert.equal(notesFor({ text: 'cannot read "x": binary file', name: 'read' }).length, 1);
    assert.equal(notesFor({ text: 'cannot read "x": invalid UTF-8 text', name: 'read' }).length, 1);
   assert.equal(notesFor({ text: 'cannot read "x": binary file', name: 'grep' }).length, 0);
 });

  it('explains a rejected patch hunk whose preview is only its first old line', () => {
    const text = 'Error: Patch rejected before any change (1 problems):\n'
      + '- operation 1 (update src/a.md, patch line 2): cannot patch "src/a.md": hunk at patch line 3 (oldLines) does not match — const old = 1';
    const notes = notesFor({ text, name: 'apply_patch' });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /only the hunk's first old line/);
    assert.match(notes[0], /one contiguous block/);
    assert.match(notes[0], /`-- …`/);
    assert.equal(notesFor({ text, name: 'edit' }).length, 0, 'other tools are not this shape');
    const context = text.replace('(oldLines)', '(context)').replace('— const old = 1', '— ### Heading');
    const contextNotes = notesFor({ text: context, name: 'apply_patch' });
    assert.equal(contextNotes.length, 1);
    assert.match(contextNotes[0], /matched as one file line/);
    const other = 'Error: Patch rejected before any change (1 problems):\n'
      + '- operation 1 (update src/a.md, patch line 2): cannot modify "src/a.md" because it has not been read';
    assert.equal(notesFor({ text: other, name: 'apply_patch' }).length, 0, 'other refusals are not hunk mismatches');
  });

  it('explains that the grep tool has no multiline mode', () => {
    const text = 'Error: grep search failed (exit 2): rg: the literal "' + String.fromCharCode(92) + 'n" is not allowed in a regex'
      + '\n\nConsider enabling multiline mode with the --multiline flag (or -U for short).';
    const notes = notesFor({ text, name: 'grep' });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /without multiline mode/);
    assert.match(notes[0], /no flag to enable it/);
    assert.match(notes[0], /rg -U/);
    const other = 'Error: grep search failed (exit 2): rg: unclosed character class';
    assert.equal(notesFor({ text: other, name: 'grep' }).length, 0, 'a different rg refusal is not this shape');
  });

  it('explains a string called as a tag after an unescaped backtick', () => {
    const program = [
      'const text = `# Title',
      '- \\`respan-*``、more`;',
      'inspect(text);',
    ].join('\n');
    const text = 'Error: code run failed (exception): TypeError: "# Title\n- `respan-*" is not a function';
    const notes = notesFor({ text, program, name: 'run_code' });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /two template literals/);
    assert.match(notes[0], /line 2, column 14/);
    assert.match(notes[0], /unescaped backtick/);
    assert.equal(notesFor({ text, name: 'run_code' }).length, 0, 'the program text is what proves it');
    assert.equal(notesFor({ text, program: 'const s = "x"; s();', name: 'run_code' }).length, 0, 'no adjacency, no claim');
  });
});
