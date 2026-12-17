import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatSyntaxRejection, locateProblem, repairSyntax, syntaxProblem, tokenize } from '../lib/syntax.js';

describe('syntaxProblem', () => {
  it('accepts a program that parses, including a function body with a top-level return', () => {
    assert.equal(syntaxProblem('const x = { offset: 1, limit: 83 };'), undefined);
    assert.equal(syntaxProblem('return 1;'), undefined);
  });

  it('reports the stripper message for a malformed object literal', () => {
    assert.match(String(syntaxProblem('const x = { offset: 1, 83 };')), /Expected a semicolon/);
  });
});

describe('tokenize', () => {
  it('skips whitespace and comments so adjacency is about tokens only', () => {
    const tokens = tokenize('"a" /* note */ "b"');
    assert.deepEqual(tokens.map(token => token.kind), ['string', 'string']);
  });

  it('keeps template substitutions opaque', () => {
    const tokens = tokenize('`x ${ a + "b" } y`');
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
    const code = 'const c = "grep -n \'x\\|"/v1\' host";';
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
    const located = locateProblem(code, 'Expected \',\', got \'ident\'');
    assert.equal(located.line, 3);
    assert.equal(located.removal, true);
  });

  it('stays silent when even a removal proof finds nothing', () => {
    // One line, so there is no line to drop.
    assert.equal(locateProblem('const x = ;', 'Expression expected'), undefined);
  });
});

describe('repairSyntax', () => {
  it('repairs adjacent literals and proves the repair', () => {
    const code = ['const lines = [', '  "a"', '  "b"', '];'].join('\n');
    const repaired = repairSyntax(code, String(syntaxProblem(code)));
    assert.equal(syntaxProblem(repaired.code), undefined, 'the repaired program must parse');
    assert.equal(repaired.count, 1);
    assert.equal(repaired.line, 2);
    assert.match(repaired.explanation, /two literals/);
  });

  it('closes a template literal that was ended with a quote', () => {
    const code = 'const r = await tools.bash({ description: "d", command: `cd /x && ls", x: 1 });';
    const repaired = repairSyntax(code, String(syntaxProblem(code)));
    assert.equal(repaired.replacedWith, '`', 'the quote becomes the backtick it was meant to be');
    assert.equal(syntaxProblem(repaired.code), undefined);
  });

  it('refuses an unterminated template that another quote would also close', () => {
    // Where a later string closes the template, replacing either quote parses: the program does
    // not say which one the author meant, so nothing is rewritten.
    const code = 'const r = await tools.bash({ command: `cd /x", description: "d" });';
    assert.equal(repairSyntax(code, String(syntaxProblem(code))), undefined);
    const located = locateProblem(code, String(syntaxProblem(code)));
    assert.equal(located.noRepair, true);
  });

  it('names an unterminated template it cannot complete', () => {
    // The statement is truncated too, so no single character closes it.
    const code = 'const r = await tools.bash({ command: `cd /x && ls"';
    const problem = String(syntaxProblem(code));
    assert.equal(repairSyntax(code, problem), undefined);
    const located = locateProblem(code, problem);
    assert.equal(located.noRepair, true);
    assert.match(located.explanation, /never closed/);
  });

  it('closes a mismatched delimiter when exactly one closer parses', () => {
    const code = ['const impl = [', ' ["a.md","note"},', ' ["b.md","note"],', '];'].join('\n');
    const repaired = repairSyntax(code, String(syntaxProblem(code)));
    assert.equal(repaired.code, ['const impl = [', ' ["a.md","note"],', ' ["b.md","note"],', '];'].join('\n'));
    assert.equal(syntaxProblem(repaired.code), undefined);
  });

  it('reports a delimiter it cannot prove instead of guessing', () => {
    const code = ['const a = [1}, [2};'].join('\n');
    const problem = String(syntaxProblem(code));
    assert.equal(repairSyntax(code, problem), undefined, 'one edit cannot resolve two mismatches');
    const located = locateProblem(code, problem);
    assert.equal(located.noRepair, true);
    assert.equal(located.line, 1);
  });

  it('removes a trailing comma before a closing parenthesis', () => {
    const code = ['for (const kw of ["a", "b"], ) {', '  run(kw);', '}'].join('\n');
    const repaired = repairSyntax(code, String(syntaxProblem(code)));
    assert.equal(repaired.code, ['for (const kw of ["a", "b"] ) {', '  run(kw);', '}'].join('\n'));
    assert.equal(syntaxProblem(repaired.code), undefined);
  });

  it('leaves a legal trailing comma in a call alone', () => {
    const code = 'f(a, );';
    assert.equal(syntaxProblem(code), undefined, 'this parses, so no reading ever runs');
  });

  it('names a bare value inside an object literal without inventing a property name', () => {
    const code = 'const x = { offset: 1, 83 };';
    const problem = String(syntaxProblem(code));
    // A placeholder name turns a legal duplicate key into silent data loss:
    // `{ key: "a", "b" }` would become `{ key: "a", key: "b" }`, and `key` reads as "b".
    assert.equal(repairSyntax(code, problem), undefined);
    const located = locateProblem(code, problem);
    assert.ok(located.column > 1, 'the position is still named');
    assert.match(located.explanation, /needs a name in front of it/);
  });

  it('keeps a duplicate key from being invented', () => {
    const code = 'const o = { key: "a", "b" };';
    assert.equal(repairSyntax(code, String(syntaxProblem(code))), undefined);
  });

  it('repairs a shell parameter expansion but not a JavaScript typo', () => {
    const shell = 'const c = `cd $dir && ls ${list#*/}`;';
    const repaired = repairSyntax(shell, String(syntaxProblem(shell)));
    assert.equal(repaired.code, 'const c = `cd $dir && ls \\${list#*/}`;');
    // A missing operand is a typo, not a shell expansion: escaping it would print the text.
    const typo = 'const out = `total: ${price +}`;';
    assert.equal(repairSyntax(typo, String(syntaxProblem(typo))), undefined);
    const other = 'const out = `sum: ${a b}`;';
    assert.equal(repairSyntax(other, String(syntaxProblem(other))), undefined);
  });

  it('closes a quoted string that runs past its line', () => {
    const code = ['const a = [', '  "one",', '  "two', '];', 'const b = 1;'].join('\n');
    const repaired = repairSyntax(code, String(syntaxProblem(code)));
    assert.equal(syntaxProblem(repaired.code), undefined);
    assert.equal(repaired.line, 3);
    assert.match(repaired.explanation, /raw line break/);
  });

  it('refuses to change a program when no reading is confirmed', () => {
    const code = 'const x = ;';
    assert.equal(repairSyntax(code, String(syntaxProblem(code))), undefined);
  });
});

describe('formatSyntaxRejection with a multiline string', () => {
  it('names the line of the quoted string that runs on', () => {
    const code = ['const a = [', '  "one"', '  "two', '];'].join('\n');
    const text = formatSyntaxRejection(code, String(syntaxProblem(code)));
    assert.match(text, /line 3, column \d+/);
    assert.match(text, /raw line break/);
  });
});
describe('locateProblem without a known shape', () => {
  // A raw backtick inside a template closes it early and turns the rest of the file into
  // nonsense; the stripper then complains about whatever it met first (`Expected unicode
  // escape`, `Unexpected character '：'`). Nothing about that shape is recognisable.
  const broken = ['const text = `第一行 \\`ok\\` 与 `：这里断了', 'const x = 1;'].join('\n');

  it('names the line a removal proof points at', () => {
    const located = locateProblem(broken, String(syntaxProblem(broken)));
    assert.equal(located.line, 1);
    assert.equal(located.removal, true);
    assert.equal(located.remaining, false);
  });

  it('renders the evidence as proof about removal, with no caret', () => {
    const text = formatSyntaxRejection(broken, String(syntaxProblem(broken)));
    assert.match(text, /line 1, column 1/);
    assert.match(text, /proof about removal/);
    assert.equal(/\^/.test(text), false, 'a whole-line finding must not fake a column');
  });

  it('prefers a reading with a real column when one applies', () => {
    const code = 'const x = { offset: 1, 83 };';
    const located = locateProblem(code, String(syntaxProblem(code)));
    assert.equal(located.removal, undefined);
    assert.ok(located.column > 1);
  });
});
describe('a template boundary off by one escape', () => {
  it('repairs the single backtick edit that makes the program parse', () => {
    const code = ['const s = `hello\\`;', 'const t = 1;'].join('\n');
    const repaired = repairSyntax(code, String(syntaxProblem(code)));
    assert.equal(repaired.code, 'const s = `hello`;\nconst t = 1;');
    assert.equal(repaired.removed, true, 'the escape has to go, not another one be added');
    assert.equal(repaired.line, 1);
  });

  it('rewrites nothing when more than one edit parses, and names both lines', () => {
    const code = ['await tools.edit({', '  old_string: `a\\`,', '  new_string: `b`,', '});'].join('\n');
    const problem = String(syntaxProblem(code));
    assert.equal(repairSyntax(code, problem), undefined, 'the program does not say which boundary was meant');
    const located = locateProblem(code, problem);
    assert.equal(located.ambiguous, true);
    assert.match(located.explanation, /line 2, 3/);
    const text = formatSyntaxRejection(code, problem);
    assert.match(text, /nothing was changed/);
    assert.equal(/places in this program have it/.test(text), false);
  });
});

describe('a failure with no position', () => {
  it('names the one line whose double quotes do not pair up', () => {
    // The shape the stripper refuses without a position: a stray `"` left in a chain.
    const code = [
      'const a = [',
      '"one",',
      '"two".replace("t", "T").slice(0),"].join("\\n");',
      'inspect(a);',
    ].join('\n');
    const problem = syntaxProblem(code);
    assert.ok(problem !== undefined);
    const text = formatSyntaxRejection(code, problem);
    assert.match(text, /line 3 holds \d+ `"/);
    assert.match(text, /an odd number/);
  });

  it('stays generic when the count names no single line', () => {
    const code = ['const a = [', '"one\"",', '"two",', '].join("\\n");'].join('\n');
    const problem = syntaxProblem(code);
    assert.ok(problem !== undefined);
    const text = formatSyntaxRejection(code, problem);
    assert.doesNotMatch(text, /an odd number/);
  });
});

describe('formatSyntaxRejection', () => {
  it('renders the message, the position, a caret frame and the proof', () => {
    const code = ['const lines = [', '  "first"', '  "second"', '];'].join('\n');
    const text = formatSyntaxRejection(code, String(syntaxProblem(code)));
    assert.match(text, /^code run failed \(syntax error\): /);
    assert.match(text, /line 2, column \d+/);
    assert.match(text, /\^/);
    assert.match(text, /makes the whole program parse/);
  });

  it('clips a very long line instead of flooding the result', () => {
    const long = 'const x = { ' + 'a: 1, '.repeat(60) + '83 };';
    const text = formatSyntaxRejection(long, String(syntaxProblem(long)));
    const widest = Math.max(...text.split('\n').map(line => line.length));
    assert.ok(widest < 200, 'no line may exceed the frame width: ' + widest);
  });

  it('names the line when a string is broken across lines, and rewrites nothing', () => {
    const code = [
      'const r = await tools.bash({ command: [',
      '  "node -e \'',
      'const s=require(\\"fs\\").readFileSync(\\"a.json\\",\\"utf8\\");',
      'console.log(s);',
      '\'"',
      '] });',
    ].join('\n');
    const problem = String(syntaxProblem(code));
    assert.equal(repairSyntax(code, problem), undefined, 'the closing quote is missing, so this cannot be repaired');
    const located = locateProblem(code, problem);
    assert.equal(located.line, 3);
    assert.equal(located.noRepair, true);
    assert.match(located.explanation, /cannot span lines/);
    const text = formatSyntaxRejection(code, problem);
    assert.match(text, /nothing was changed/);
    assert.match(text, /line 3, column/);
  });

  it('does not read an escaped quote inside one line as a stray escape', () => {
    const code = ['const a = "x \\" y";', 'const b = `p \\` q`;', 'const c = ;'].join('\n');
    const located = locateProblem(code, String(syntaxProblem(code)));
    // The escaped quotes are legal; the failure is the bare `=`, which the removal proof names.
    assert.equal(located.noRepair, undefined, 'a legal escape is not reported as a broken string');
    assert.equal(located.line, 3);
    assert.equal(located.removal, true);
  });

  it('falls back to guidance without a figure when nothing is located', () => {
    const code = 'const x = ;';
    const text = formatSyntaxRejection(code, String(syntaxProblem(code)));
    assert.match(text, /no known shape explains it/);
    assert.equal(/\^/.test(text), false);
  });
  it('judges a program by the format the runtime will use', () => {
    assert.equal(syntaxProblem('return 1;', { format: 'script' }), 'Return statement is not allowed here');
    assert.equal(syntaxProblem('return 1;', { format: 'function-body' }), undefined);
    assert.equal(syntaxProblem('import fs from "node:fs";', { format: 'script' }), undefined);
    assert.match(syntaxProblem('import fs from "node:fs";', { format: 'function-body' }) ?? '', /outside of module code/);
  });

  it('does not call removing the only statement a proof', () => {
    const code = 'const x = ;\n';
    assert.equal(locateProblem(code, syntaxProblem(code, { format: 'script' }), { format: 'script' }), undefined);
  });
});