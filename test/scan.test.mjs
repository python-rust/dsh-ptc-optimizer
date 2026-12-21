import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classify, representativeLine, signature } from '../tools/scan-ptc-errors.mjs';

describe('representativeLine', () => {
  it('uses the cause line of a file-backed syntax error', () => {
    const text = [
      'Error: code run failed (exception): /w/.ptc-repl-53.js:1',
      'import { readFileSync } from "node:fs";',
      '^',
      '',
      "SyntaxError: 'import' and 'export' may appear only with 'sourceType: module'",
    ].join('\n');
    // The frame alone would collapse every such failure into one signature.
    assert.equal(representativeLine(text), "SyntaxError: 'import' and 'export' may appear only with 'sourceType: module'");
  });

  it('keeps an ordinary failure line as it is', () => {
    assert.equal(representativeLine('code run failed: runtime.resolve is not a function'), 'code run failed: runtime.resolve is not a function');
    assert.equal(representativeLine("SyntaxError: Expected a semicolon"), 'SyntaxError: Expected a semicolon');
  });

  it('falls back to the frame when the cause is missing', () => {
    const text = 'code run failed (exception): /w/.ptc-repl-7.js:2:140';
    assert.equal(representativeLine(text), 'code run failed (exception): /w/.ptc-repl-7.js:2:140');
  });
});

describe('signature', () => {
  it('replaces a replay path so two runs share one signature', () => {
    assert.equal(
      signature('code run failed (exception): /a/b/.ptc-repl-19.js:1\nconst x = ;'),
      signature('code run failed (exception): /a/b/.ptc-repl-20.js:1\nconst x = ;'),
    );
  });

  it('keeps a short quoted name, which is what tells two schema errors apart', () => {
    const one = signature('invalid arguments: missing required property "pattern"');
    const two = signature('invalid arguments: missing required property "command"');
    assert.notEqual(one, two);
  });

  it('normalises long quotes, uuids and long numbers', () => {
    const text = 'cannot read "' + 'x'.repeat(60) + '": not found at 1234 for 550e8400-e29b-41d4-a716-446655440000';
    const key = signature(text);
    assert.match(key, /"…"/);
    assert.match(key, /<n>/);
    assert.match(key, /<id>/);
  });

  it('collapses the guessed project name in the memory server closed-set refusal', () => {
    const one = signature('Error executing tool recall: project "example-a" 不在已登记的项目里（project 是闭集，不能自己造）。可用项目：example-a、example-b。不确定就调 list_projects；确实需要新项目，让管理员在后台登记。');
    const two = signature('Error executing tool recall: project "example-project" 不在已登记的项目里（project 是闭集，不能自己造）。可用项目：example-a、example-b。project 可以传单个项目名或项目名数组；不确定就调 list_projects；确实需要新项目，让管理员在后台登记。');
    assert.equal(one, two);
    assert.equal(one, 'Error executing tool recall: project <project> 不在已登记的项目里');
  });

  it('collapses the multiline string a TypeError quotes, which is program text', () => {
    const one = signature('Error: code run failed (exception): TypeError: "# doc A\nmore');
    const two = signature('Error: code run failed (exception): TypeError: "# doc B\nother');
    assert.equal(one, 'Error: code run failed (exception): TypeError: "…');
    assert.equal(one, two);
  });

  it('collapses the quoted HTML prefix in a JSON.parse failure', () => {
    const one = signature('Error: code run failed (exception): SyntaxError: Unexpected token \'<\', "<html><hea"... is not valid JSON\n    at JSON.parse (<anonymous>)');
    const two = signature('Error: code run failed (exception): SyntaxError: Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON');
    assert.equal(one, "Error: code run failed (exception): SyntaxError: Unexpected token '<'");
    assert.equal(one, two);
  });

  it('collapses the quoted fragment after a replacement-character JSON token', () => {
    const token = String.fromCharCode(0xFFFD);
    const one = signature(`Error: code run failed (exception): SyntaxError: Unexpected token '${token}', "${token}abc"... is not valid JSON`);
    const two = signature(`Error: code run failed (exception): SyntaxError: Unexpected token '${token}', "${token}xyz"... is not valid JSON`);
    assert.equal(one, `Error: code run failed (exception): SyntaxError: Unexpected token '${token}'`);
    assert.equal(one, two);
  });
});

describe('classify', () => {
  it('says nothing is known about a signature no rule covers', () => {
    assert.equal(classify('result | Error: something nobody has seen').status, 'open');
  });

  it('marks a covered shape as handled with its mechanism', () => {
    const verdict = classify('result | Error: cannot read "x.ts": not found');
    assert.equal(verdict.status, 'handled');
    assert.ok(verdict.note.length > 10);
  });

  it('marks a query list over the configured cap as handled, because the result explains the split', () => {
    for (const bound of ['10', '<n>']) {
      for (const prefix of ['subcall | Error: ', 'result | Error: code run failed (exception): ToolCallError: ', 'result | Error: ']) {
        const verdict = classify(prefix + 'invalid arguments: queries must contain at most ' + bound + ' queries');
        assert.equal(verdict.status, 'handled', bound);
        assert.match(verdict.note, /split/);
      }
    }
    const bare = classify('result | Error: queries must contain at most 4 queries');
    assert.equal(bare.status, 'handled');
    assert.match(bare.note, /split/);
  });

  it('handles team write validation errors under the current and historical names', () => {
    for (const tool of ['memory_write_team', 'memory_write']) {
      const message = `Error executing tool ${tool}: 1 validation error for ${tool}Arguments`;
      for (const prefix of ['subcall | Error: ', 'result | Error: code run failed (exception): ToolCallError: ']) {
        const verdict = classify(prefix + message);
        assert.equal(verdict.status, 'handled', prefix + message);
        assert.match(verdict.note, /text.*content/);
      }
    }
  });

  it('leaves private writes and mismatched team write validation signatures open', () => {
    for (const key of [
      'subcall | Error: Error executing tool memory_write_private: 1 validation error for memory_write_privateArguments',
      'subcall | Error: Error executing tool memory_write_team: 1 validation error for memory_writeArguments',
      'subcall | Error: Error executing tool memory_write_team: 1 validation error for memory_write_teamArgumentsExtra',
    ]) {
      assert.equal(classify(key).status, 'open', key);
    }
  });

  it('ignores nested execution timeouts and MCP transport failures', () => {
    for (const [key, reason] of [
      ['subcall | Error: execution timed out during execution (120000ms)', /deadline/],
      ['subcall | Error: MCP tool "search_overviews" failed: TypeError: fetch failed, cause: SocketError: other side closed', /transport/],
      ['subcall | Error: ToolCallError: MCP tool "search_overviews" failed: TypeError: fetch failed, cause: SocketError: other side closed', /transport/],
      ['result | Error: code run failed (exception): ToolCallError: MCP tool "search_overviews" failed: TypeError: fetch failed, cause: SocketError: other side closed', /transport/],
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore', key);
      assert.match(verdict.note, reason);
    }
  });

  it('ignores team task state and revision conflicts', () => {
    for (const [key, reason] of [
      ['subcall | Error: team task "task-12" is in_progress; claim requires pending', /task state/],
      ['result | Error: code run failed (exception): ToolCallError: team task "task-12" is blocked', /task state/],
      ['result | Error: team task "task-4" is not ready to claim', /task state/],
      ['result | Error: stale team task "task-4" revision 3; current revision is 4', /revision/],
      ['subcall | Error: stale team task "task-5" revision 3; current revision is 4', /revision/],
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore', key);
      assert.match(verdict.note, reason);
    }
  });

  it('ignores gone peers and the subagent terminal boundary', () => {
    for (const [key, reason] of [
      ['subcall | Error: subagent "check-code" is unavailable', /peer is gone/],
      ['result | Error: code run failed (exception): ToolCallError: subagent "check-code" is unavailable', /peer is gone/],
      ["subcall | Error: Subagents cannot read the user's terminals, which belong to the main conversation; report what you need to the main agent instead.", /capability boundary/],
      ['subcall | Error: Subagents cannot open terminals because the user cannot see them; use bash for shell commands instead.', /capability boundary/],
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore', key);
      assert.match(verdict.note, reason);
    }
  });

  it('marks a shape that must not be repaired as ignored, with a reason', () => {
   const verdict = classify('result | Error: tool call aborted');
   assert.equal(verdict.status, 'ignore');
   assert.ok(verdict.note.length > 10, 'an ignore without a reason is a decision nobody can review');
 });

  it('ignores a disposed PTC tool registry and a canceled execution', () => {
    for (const [key, reason] of [
      ['subcall | Error: PTC tool registry disposed', /registry/],
      ['result | Error: code run failed (abort): execution canceled; retained variables were preserved', /cancel/],
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore', key);
      assert.match(verdict.note, reason);
    }
  });

  it('marks a string tagged with a template as handled, because the hint explains it', () => {
    const verdict = classify('result | Error: code run failed (exception): TypeError: "…');
    assert.equal(verdict.status, 'handled');
    assert.match(verdict.note, /template/);
  });

  it('ignores an error the program threw itself', () => {
    for (const text of [
      'result | Error: code run failed (exception): Error: cut markers not found: a / b',
      'result | Error: code run failed (exception): Error: markers not found -1 -1',
    ]) {
      const verdict = classify(text);
      assert.equal(verdict.status, 'ignore');
      assert.match(verdict.note, /marker/);
    }
  });

  it('marks a read of a directory as handled, because the result lists it', () => {
    for (const key of [
      'subcall | Error: cannot read "/repo/..": not a regular file',
      'result | Error: code run failed (exception): ToolCallError: cannot read "/repo/..": not a regular file',
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'handled');
      assert.match(verdict.note, /directory/);
    }
  });

  it('ignores a codegraph store whose format version does not match its reader', () => {
    const verdict = classify('subcall | Error: the code graph at "/repo/.codegraph/codegraph.db" is format version 17; this store reads version 4');
    assert.equal(verdict.status, 'ignore');
    assert.match(verdict.note, /codegraph/);
  });

  it('marks a grep pattern with a newline escape as handled, because the result explains the missing mode', () => {
    const verdict = classify('subcall | Error: grep search failed (exit 2): rg: the literal "\\n" is not allowed in a regex');
    assert.equal(verdict.status, 'handled');
    assert.match(verdict.note, /multiline/);
  });

  it('marks a bash spawn ENOENT as handled, because the missing workdir is named', () => {
    for (const key of [
      'subcall | Error: cannot start "bash": the program or the working directory does not exist (spawn bash ENOENT)',
      'result | Error: code run failed (exception): ToolCallError: cannot start "bash": the program or the working directory does not exist (spawn bash ENOENT)',
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'handled');
      assert.match(verdict.note, /workdir/);
    }
  });

  it('marks an MCP envelope dereference as handled, while another map on undefined stays open', () => {
    const verdict = classify("result | Error: code run failed (exception): TypeError: Cannot read properties of undefined (reading 'map')");
    assert.equal(verdict.status, 'handled');
    assert.match(verdict.note, /structuredContent/);
  });

  it('ignores memory MCP refusals that name a closed set or give no detail', () => {
    const project = classify('subcall | Error: Error executing tool recall: project <project> 不在已登记的项目里');
    assert.equal(project.status, 'ignore');
    assert.match(project.note, /closed set|list_projects/);
    for (const key of [
      'subcall | Error: Error executing tool invalidate_memory',
      'result | Error: code run failed (exception): ToolCallError: Error executing tool invalidate_memory',
    ]) {
      const generic = classify(key);
      assert.equal(generic.status, 'ignore');
      assert.match(generic.note, /MCP/);
    }
  });

  it('ignores a permission refusal and a search the caller cut off', () => {
    for (const key of [
      'subcall | Error: task mutation requires its owner or Team Lead',
      'subcall | grep was aborted before completion (tool timeout or caller cancellation)',
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore');
      assert.ok(verdict.note.length > 10);
    }
  });

  it('ignores calls aborted by a failing sibling batch', () => {
    for (const key of ['subcall | Error: resolve aborted', 'subcall | resolve aborted']) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore');
      assert.match(verdict.note, /batch/);
    }
  });

  it('marks a program a workspace move stopped as handled, because the move carries the note', () => {
    const verdict = classify('result | Error: code run failed (abort): The workspace root changed to "<path>". The current program was stopped.');
    assert.equal(verdict.status, 'handled');
    assert.match(verdict.note, /note/);
  });

  it('marks a stripper failure that escaped the pre-flight as handled', () => {
    const verdict = classify("result | Error: code run failed (exception): Expected ',', got '<lexing error>'");
    assert.equal(verdict.status, 'handled');
  });

  it('leaves a provider whose contract is broken alone', () => {
    const verdict = classify('result | Error: code run failed: runtime.resolve is not a function');
    assert.equal(verdict.status, 'ignore');
  });

  it('leaves a caller-chosen subagent name alone', () => {
    const verdict = classify('result | Error: agent name "lead/checker" was not found in this subagent tree; use list_agents to see the names');
    assert.equal(verdict.status, 'ignore');
  });

  it('marks markup handed to JSON.parse as handled, because the hint names the fetch fields', () => {
    const verdict = classify("result | Error: code run failed (exception): SyntaxError: Unexpected token '<'");
    assert.equal(verdict.status, 'handled');
    assert.match(verdict.note, /markup/);
    assert.match(verdict.note, /body\.kind/);
  });

  it('marks replacement-character JSON input as handled, because the result explains truncation or bad bytes', () => {
    const token = String.fromCharCode(0xFFFD);
    const verdict = classify(`result | Error: code run failed (exception): SyntaxError: Unexpected token '${token}'`);
    assert.equal(verdict.status, 'handled');
    assert.match(verdict.note, /truncated|tail|UTF-8/);
  });

  it('marks a read-capped JSON parse failure as handled, because the result explains the caps', () => {
    const verdict = classify('result | code run failed (exception): SyntaxError: Expected double-quoted property name in JSON at position <n> (line <n> column 19)');
    assert.equal(verdict.status, 'handled');
    assert.match(verdict.note, /read caps/);
  });

  it('marks an inline JavaScript regex flag rejection as handled, because the result explains the flags', () => {
    const verdict = classify('result | SyntaxError: Invalid regular expression: /(?i)trellis|spec/: Invalid group');
    assert.equal(verdict.status, 'handled');
    assert.match(verdict.note, /no inline flags/);
  });

  it('ignores unknown tools, missing skills, and memory-server refusals', () => {
    for (const key of [
      "result | Error: Unknown tool: 'get_bank'",
      // Historical sessions can predate the registration of this tool.
      'subcall | Error: Unknown tool: memory_write_team',
      'result | Error: code run failed (exception): ToolCallError: Unknown tool: memory_write_team',
      'subcall | Error: skill "hindsight-team-memory" is unknown or no longer available',
      'result | Error: skill "office-docx" is not available for model invocation',
      'subcall | Error: Error executing tool invalidate_memory: Hindsight <n>: {"detail":"…"}',
      'result | Error: code run failed (exception): ToolCallError: Error executing tool invalidate_memory: Hindsight <n>: {"detail":"…"}',
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore', key);
      assert.ok(verdict.note.length > 10);
    }
  });

  it('ignores GitHub API failures as upstream refusals', () => {
    for (const key of [
      'subcall | Error: GitHub API error (HTTP <n>)',
      'result | Error: code run failed (exception): ToolCallError: GitHub API error (HTTP <n>)',
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore');
      assert.match(verdict.note, /GitHub|upstream/);
    }
  });

  it('ignores JavaScript mistakes and program guards that never reach a tool call', () => {
    for (const key of [
      'result | Error: code run failed (exception): TypeError: Assignment to constant variable.',
      "result | Error: code run failed (exception): ReferenceError: Cannot access 't8' before initialization",
      'result | Error: code run failed (exception): Error: rpc-wire-naming pattern',
      'result | Error: code run failed (exception): Error: FFFD in G02-45',
    ]) {
      const verdict = classify(key);
      assert.equal(verdict.status, 'ignore', key);
      assert.ok(verdict.note.length > 10);
    }
  });
});
