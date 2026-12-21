import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as syntax from '../lib/syntax.js';
import { candidateSyntaxFix, describeSyntaxFailure, locateProblem, oddQuoteLine, syntaxProblem, tokenize } from '../lib/syntax.js';

const tick = String.fromCharCode(96);
const bs = String.fromCharCode(92);
const sq = String.fromCharCode(39);

describe('syntaxProblem', () => {
  it('accepts a program that parses, including a function body with a top-level return', () => {
    assert.equal(syntaxProblem('const x = { offset: 1, limit: 83 };'), undefined);
    assert.equal(syntaxProblem('return 1;'), undefined);
  });

  it('reports the stripper message for a malformed object literal', () => {
    assert.match(String(syntaxProblem('const x = { offset: 1, 83 };')), /Expected a semicolon/);
  });

  it('judges a program by the format the runtime will use', () => {
    assert.equal(syntaxProblem('return 1;', { format: 'script' }), 'Return statement is not allowed here');
    assert.equal(syntaxProblem('return 1;', { format: 'function-body' }), undefined);
    assert.equal(syntaxProblem('import fs from "node:fs";', { format: 'script' }), undefined);
    assert.match(syntaxProblem('import fs from "node:fs";', { format: 'function-body' }) ?? '', /outside of module code/);
  });
});

describe('tokenize', () => {
  it('skips whitespace and comments so adjacency is about tokens only', () => {
    const tokens = tokenize('"a" /* note */ "b"');
    assert.deepEqual(tokens.map(token => token.kind), ['string', 'string']);
  });

  it('keeps template substitutions opaque', () => {
    const tokens = tokenize(tick + 'x ${ a + "b" } y' + tick);
    assert.deepEqual(tokens.map(token => token.kind), ['template']);
  });
});

describe('locateProblem', () => {
  const literalCase = ['const lines = [', '  "first"', '  "second"', '];'].join('\n');

  it('names adjacent literals and proves the repair', () => {
    const located = locateProblem(literalCase, syntaxProblem(literalCase));
    assert.equal(located.line, 2);
    assert.equal(located.count, 1);
    assert.equal(located.remaining, false);
    assert.match(located.explanation, /two literals/);
  });

  it('names a bare value inside an object literal', () => {
    const code = 'const x = { offset: 1, 83 };';
    const located = locateProblem(code, syntaxProblem(code));
    assert.equal(located.line, 1);
    assert.match(located.explanation, /property needs a name/);
    assert.equal(located.insert, 'key:');
  });

  it('names a string that stops at an unescaped quote', () => {
    const code = 'const c = "grep -n ' + sq + 'x' + bs + '|"/v1' + sq + ' host";';
    const problem = syntaxProblem(code);
    const located = locateProblem(code, problem);
    assert.ok(located !== undefined, 'the unescaped quote must be located');
    assert.match(located.explanation, /escaped/);
    assert.equal(located.remaining, false);
  });

  it('stays silent when no known shape explains the failure', () => {
    const code = 'const x = ;';
    assert.equal(locateProblem(code, String(syntaxProblem(code))), undefined);
  });

  it('falls back to a removal proof when no shape applies', () => {
    const code = ['const a = 1', 'const b = 2', 'const c = a b'].join('\n');
    const located = locateProblem(code, "Expected ',', got 'ident'");
    assert.equal(located.line, 3);
    assert.equal(located.removal, true);
  });

  it('stays silent when even a removal proof finds nothing', () => {
    assert.equal(locateProblem('const x = ;', 'Expression expected'), undefined);
  });

  it('gives no location for a stray escape outside a string', () => {
    const code = 'foo(' + bs + '"ok' + bs + '");';
    assert.equal(locateProblem(code, String(syntaxProblem(code))), undefined);
    const earlier = ['const x = ;', code].join('\n');
    assert.equal(locateProblem(earlier, String(syntaxProblem(earlier))), undefined);
  });

  it('names the line a removal proof points at in a difficult parse', () => {
    const broken = ['const text = ' + tick + '第一行 ' + bs + tick + 'ok' + bs + tick + ' 与 ' + tick + '：这里断了', 'const x = 1;'].join('\n');
    const located = locateProblem(broken, String(syntaxProblem(broken)));
    assert.equal(located.line, 1);
    assert.equal(located.removal, true);
    assert.equal(located.remaining, false);
  });

  it('does not read an escaped quote inside one line as a stray escape', () => {
    const code = ['const a = "x ' + bs + '" y";', 'const b = ' + tick + 'p ' + bs + tick + ' q' + tick + ';', 'const c = ;'].join('\n');
    const located = locateProblem(code, String(syntaxProblem(code)));
    assert.equal(located.noRepair, undefined, 'a legal escape is not reported as a broken string');
    assert.equal(located.line, 3);
    assert.equal(located.removal, true);
  });
});

describe('candidateSyntaxFix', () => {
  it('repairs adjacent literals and proves the repair', () => {
    const code = ['const lines = [', '  "a"', '  "b"', '];'].join('\n');
    const repaired = candidateSyntaxFix(code, String(syntaxProblem(code)));
    assert.equal(syntaxProblem(repaired.candidate), undefined, 'the repaired program must parse');
    assert.equal(repaired.count, 1);
    assert.equal(repaired.line, 2);
    assert.match(repaired.explanation, /two literals/);
  });

  it('closes a template literal that was ended with a quote', () => {
    const code = 'const r = await tools.bash({ description: "d", command: ' + tick + 'cd /x && ls", x: 1 });';
    const repaired = candidateSyntaxFix(code, String(syntaxProblem(code)));
    assert.equal(repaired.replacedWith, tick, 'the quote becomes the backtick it was meant to be');
    assert.equal(syntaxProblem(repaired.candidate), undefined);
  });

  it('refuses an unterminated template that another quote would also close', () => {
    const code = 'const r = await tools.bash({ command: ' + tick + 'cd /x", description: "d" });';
    assert.equal(candidateSyntaxFix(code, String(syntaxProblem(code))), undefined);
    const located = locateProblem(code, String(syntaxProblem(code)));
    assert.equal(located.noRepair, true);
  });

  it('names an unterminated template it cannot complete', () => {
    const code = 'const r = await tools.bash({ command: ' + tick + 'cd /x && ls"';
    const problem = String(syntaxProblem(code));
    assert.equal(candidateSyntaxFix(code, problem), undefined);
    const located = locateProblem(code, problem);
    assert.equal(located.noRepair, true);
    assert.match(located.explanation, /never closed/);
  });

  it('closes a mismatched delimiter when exactly one closer parses', () => {
    const code = ['const impl = [', ' ["a.md","note"},', ' ["b.md","note"],', '];'].join('\n');
    const repaired = candidateSyntaxFix(code, String(syntaxProblem(code)));
    assert.equal(repaired.candidate, ['const impl = [', ' ["a.md","note"],', ' ["b.md","note"],', '];'].join('\n'));
    assert.equal(syntaxProblem(repaired.candidate), undefined);
  });

  it('reports a delimiter it cannot prove instead of guessing', () => {
    const code = ['const a = [1}, [2};'].join('\n');
    const problem = String(syntaxProblem(code));
    assert.equal(candidateSyntaxFix(code, problem), undefined, 'one edit cannot resolve two mismatches');
    const located = locateProblem(code, problem);
    assert.equal(located.noRepair, true);
    assert.equal(located.line, 1);
  });

  it('removes a trailing comma before a closing parenthesis', () => {
    const code = ['for (const kw of ["a", "b"], ) {', '  run(kw);', '}'].join('\n');
    const repaired = candidateSyntaxFix(code, String(syntaxProblem(code)));
    assert.equal(repaired.candidate, ['for (const kw of ["a", "b"] ) {', '  run(kw);', '}'].join('\n'));
    assert.equal(syntaxProblem(repaired.candidate), undefined);
  });

  it('leaves a legal trailing comma in a call alone', () => {
    assert.equal(syntaxProblem('f(a, );'), undefined, 'this parses, so no reading ever runs');
  });

  it('names a bare value inside an object literal without inventing a property name', () => {
    const code = 'const x = { offset: 1, 83 };';
    const problem = String(syntaxProblem(code));
    assert.equal(candidateSyntaxFix(code, problem), undefined);
    const located = locateProblem(code, problem);
    assert.ok(located.column > 1, 'the position is still named');
    assert.match(located.explanation, /needs a name in front of it/);
  });

  it('keeps a duplicate key from being invented', () => {
    const code = 'const o = { key: "a", "b" };';
    assert.equal(candidateSyntaxFix(code, String(syntaxProblem(code))), undefined);
  });

  it('repairs a shell parameter expansion but not a JavaScript typo', () => {
    const shell = 'const c = ' + tick + 'cd $dir && ls ${list#*/}' + tick + ';';
    const repaired = candidateSyntaxFix(shell, String(syntaxProblem(shell)));
    assert.equal(repaired.candidate, 'const c = ' + tick + 'cd $dir && ls ' + bs + '${list#*/}' + tick + ';');
    const typo = 'const out = ' + tick + 'total: ${price +}' + tick + ';';
    assert.equal(candidateSyntaxFix(typo, String(syntaxProblem(typo))), undefined);
    const other = 'const out = ' + tick + 'sum: ${a b}' + tick + ';';
    assert.equal(candidateSyntaxFix(other, String(syntaxProblem(other))), undefined);
  });

  it('closes a quoted string that runs past its line', () => {
    const code = ['const a = [', '  "one",', '  "two', '];', 'const b = 1;'].join('\n');
    const repaired = candidateSyntaxFix(code, String(syntaxProblem(code)));
    assert.equal(syntaxProblem(repaired.candidate), undefined);
    assert.equal(repaired.line, 3);
    assert.match(repaired.explanation, /raw line break/);
  });

  it('refuses to change a program when no reading is confirmed', () => {
    assert.equal(candidateSyntaxFix('const x = ;', String(syntaxProblem('const x = ;'))), undefined);
  });

  it('repairs the single backtick edit that makes an off-by-one program parse', () => {
    const code = ['const s = ' + tick + 'hello' + bs + tick + ';', 'const t = 1;'].join('\n');
    const repaired = candidateSyntaxFix(code, String(syntaxProblem(code)));
    assert.equal(repaired.candidate, 'const s = ' + tick + 'hello' + tick + ';\nconst t = 1;');
    assert.equal(repaired.removed, true, 'the escape has to go, not another one be added');
    assert.equal(repaired.line, 1);
  });

  it('rewrites nothing when more than one edit parses', () => {
    const code = ['await tools.edit({', '  old_string: ' + tick + 'a' + bs + tick + ',', '  new_string: ' + tick + 'b' + tick + ',', '});'].join('\n');
    const problem = String(syntaxProblem(code));
    assert.equal(candidateSyntaxFix(code, problem), undefined, 'the program does not say which boundary was meant');
    const located = locateProblem(code, problem);
    assert.equal(located.ambiguous, true);
    assert.match(located.explanation, /line 2, 3/);
  });
});

describe('describeSyntaxFailure', () => {
  it('returns nothing for a program that parses', () => {
    assert.equal(describeSyntaxFailure('const x = 1;', { format: 'function-body' }, { candidate: true }), undefined);
  });

  it('offers a verified candidate only when asked, with a safety tail that survives truncation', () => {
    const code = ['const lines = [', '  "first"', '  "second"', '];'].join('\n');
    const candidate = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(candidate.action, 'candidate');
    assert.match(candidate.message, /line 2, column \d+/);
    assert.match(candidate.message, /the candidate edit point, not a parser position/);
    assert.match(candidate.message, /reparses the whole program cleanly/);
    assert.ok(candidate.message.endsWith('not applied or executed.'));
    assert.ok(Array.from(candidate.message).length <= 460);
    assert.equal(/\^/.test(candidate.message), false, 'no caret renderer');
    assert.doesNotMatch(candidate.message, /does not parse at line/);
    const suggested = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: false });
    assert.equal(suggested.action, 'suggested');
    assert.match(suggested.message, /Fix that spot/);
    assert.doesNotMatch(suggested.message, /reparses the whole program/);
    assert.doesNotMatch(suggested.message, /\bline \d+|\bcolumn \d+/);
  });

  it('names a replacement candidate as replacing, not inserting', () => {
    const code = 'const r = await tools.bash({ description: "d", command: ' + tick + 'cd /x && ls", x: 1 });';
    const candidate = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(candidate.action, 'candidate');
    assert.ok(candidate.message.includes('replacing ' + JSON.stringify('"') + ' with ' + JSON.stringify(tick)));
    assert.ok(candidate.message.endsWith('not applied or executed.'));
  });

  it('gives only a suggestion when no known shape explains the failure', () => {
    const code = 'const x = ;';
    const result = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(result.action, 'suggested');
    assert.match(result.message, /no known shape explains it/);
    assert.equal(/\^/.test(result.message), false);
  });

  it('reports an unconfirmed mismatched closer only as a clue, not a parser line or column', () => {
    const code = 'const a = [1}, [2};';
    for (const config of [{}, { candidate: true }]) {
      const result = describeSyntaxFailure(code, { format: 'function-body' }, config);
      assert.equal(result.action, 'suggested');
      assert.match(result.message, /Expected ',', got '}'/);
      assert.match(result.message, /A closer may not match the delimiter opened around it/);
      assert.match(result.message, /no single replacement is proven/);
      assert.match(result.message, /clue, not a parser position/);
      assert.match(result.message, /Open and close the delimiters as matched pairs/);
      assert.doesNotMatch(result.message, /\bline \d+|\bcolumn \d+/);
      assert.doesNotMatch(result.message, /does not parse at line|Fix that spot|candidate edit|reparses the whole program/);
      assert.doesNotMatch(result.message, /another syntax error|At least one more/);
    }
  });

  it('does not report line 0 for a stray escape on the first line', () => {
    const code = 'foo(' + bs + '"ok' + bs + '");';
    const result = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(result.action, 'suggested');
    assert.match(result.message, /Expected unicode escape/);
    assert.match(result.message, /reports no position/);
    assert.doesNotMatch(result.message, /line 0/);
    assert.doesNotMatch(result.message, /does not parse at line/);
    assert.match(result.message, /clue, not a parser position/);
    assert.doesNotMatch(result.message, /left open|unclosed string/);
    const earlier = ['const x = ;', code].join('\n');
    const mixed = describeSyntaxFailure(earlier, { format: 'function-body' }, { candidate: true });
    assert.doesNotMatch(mixed.message, /quote that ended/);
    assert.doesNotMatch(mixed.message, /line 2, column/);
  });

  it('describes a multiline-string shape as a clue without a line and offers no candidate', () => {
    const code = ['const a = [', '  "one"', '  "two', '];'].join('\n');
    const result = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(result.action, 'suggested');
    assert.doesNotMatch(result.message, /\bline \d+|\bcolumn \d+/);
    assert.match(result.message, /A possible clue: this quoted string runs past the end of its line/);
    assert.match(result.message, /raw line break/);
    assert.match(result.message, /clue, not a parser position/);
    assert.doesNotMatch(result.message, /At least one more|another syntax error|Fix that spot/);
  });

  it('describes odd double quotes as a clue without a line when there is no position', () => {
    const code = ['const a = [', '"one",', '"two".replace("t", "T").slice(0),"].join("' + bs + 'n");', 'inspect(a);'].join('\n');
    const problem = syntaxProblem(code);
    assert.ok(problem !== undefined);
    const result = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(result.action, 'suggested');
    assert.match(result.message, /the double quotes do not pair up/);
    assert.match(result.message, /an odd number/);
    assert.match(result.message, /clue, not a parser position/);
    assert.doesNotMatch(result.message, /\bline \d+|\bcolumn \d+/);
    assert.doesNotMatch(result.message, /left open/);
  });

  it('names the one line whose double quotes do not pair up', () => {
    const code = ['const a = [', '"one",', '"two".replace("t", "T").slice(0),"].join("' + bs + 'n");', 'inspect(a);'].join('\n');
    const odd = oddQuoteLine(code, tokenize(code));
    assert.equal(odd.line, 3);
    assert.equal(odd.count % 2, 1);
    assert.equal(oddQuoteLine('const pair = "ok";', tokenize('const pair = "ok";')), undefined);
  });

  it('falls back to guidance without a figure when nothing is located', () => {
    const result = describeSyntaxFailure('const x = ;', { format: 'function-body' }, {});
    assert.match(result.message, /no known shape explains it/);
    assert.equal(/\^/.test(result.message), false);
  });

  it('does not call removing the only statement a proof', () => {
    const code = 'const x = ;\n';
    assert.equal(locateProblem(code, syntaxProblem(code, { format: 'script' }), { format: 'script' }), undefined);
  });

  it('describes a removal clue without a line or column or a proven error point', () => {
    const code = ['const a = 1', 'const b = 2', 'const c = a b'].join('\n');
    const result = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.match(result.message, /Removing one line lets the rest of the program parse/);
    assert.match(result.message, /No single proven candidate/);
    assert.doesNotMatch(result.message, /\bline \d+|\bcolumn \d+/);
    assert.doesNotMatch(result.message, /does not parse at line|proven by removal|another syntax error|At least one more|Fix that spot/);
    assert.equal(/\^/.test(result.message), false);
  });

  it('reports ambiguous template boundaries as a suggestion', () => {
    const code = ['await tools.edit({', '  old_string: ' + tick + 'a' + bs + tick + ',', '  new_string: ' + tick + 'b' + tick + ',', '});'].join('\n');
    const result = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(result.action, 'suggested');
    assert.match(result.message, /More than one template boundary/);
    assert.match(result.message, /no single candidate is chosen/);
    assert.match(result.message, /clue, not a parser position/);
    assert.doesNotMatch(result.message, /\bline \d+|\bcolumn \d+/);
    assert.doesNotMatch(result.message, /Fix that spot|another syntax error|At least one more/);
    assert.doesNotMatch(result.message, /reparses the whole program/);
  });

  it('describes an unclosed template as a clue without a location', () => {
    const code = 'const r = await tools.bash({ command: ' + tick + 'cd /x", description: "d" });';
    const result = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(result.action, 'suggested');
    assert.match(result.message, /A template literal may be left open/);
    assert.match(result.message, /no single closing backtick is proven/);
    assert.match(result.message, /clue, not a parser position/);
    assert.match(result.message, /Close the template literal with a backtick/);
    assert.doesNotMatch(result.message, /\bline \d+|\bcolumn \d+/);
    assert.doesNotMatch(result.message, /this quote|Fix that spot|another syntax error|At least one more|candidate edit|reparses the whole program/);
  });

  it('explains unsupported TypeScript erasure without a location or candidate', () => {
    const result = describeSyntaxFailure('enum Mode { A }', { format: 'function-body' }, { candidate: true });
    assert.equal(result.action, 'suggested');
    assert.match(result.message, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
    assert.match(result.message, /cannot erase in strip-only mode/);
    assert.match(result.message, /TypeScript enum is not supported in strip-only mode/);
    assert.doesNotMatch(result.message, /line \d+, column/);
    assert.doesNotMatch(result.message, /candidate edit|reparses the whole program/);
  });

  it('judges return and import by the runtime format', () => {
    assert.equal(describeSyntaxFailure('return 1;', { format: 'function-body' }, { candidate: true }), undefined);
    const scriptReturn = describeSyntaxFailure('return 1;', { format: 'script' }, { candidate: true });
    assert.equal(scriptReturn.action, 'suggested');
    assert.match(scriptReturn.message, /Return statement is not allowed here/);
    assert.equal(describeSyntaxFailure('import fs from "node:fs";', { format: 'script' }, { candidate: true }), undefined);
    const scriptImport = describeSyntaxFailure('import fs from "node:fs";', { format: 'function-body' }, { candidate: true });
    assert.match(scriptImport.message, /outside of module code/);
  });

  it('keeps a long line out of the message and bounds its length', () => {
    const code = 'const x = { ' + 'a: 1, '.repeat(60) + '83 };';
    const result = describeSyntaxFailure(code, { format: 'function-body' }, { candidate: true });
    assert.equal(result.action, 'suggested');
    assert.ok(Array.from(result.message).length <= 460);
    assert.equal(result.message.includes('\n'), false);
    assert.match(result.message, /property needs a name/);
  });
});

describe('removed repair and renderer exports', () => {
  it('exposes evidence and candidate functions only', () => {
    assert.equal(Object.hasOwn(syntax, 'formatSyntaxRejection'), false);
    assert.equal(Object.hasOwn(syntax, 'repairSyntax'), false);
    assert.equal(typeof syntax.candidateSyntaxFix, 'function');
    assert.equal(typeof syntax.describeSyntaxFailure, 'function');
    assert.equal(typeof syntax.syntaxProblem, 'function');
  });
});
