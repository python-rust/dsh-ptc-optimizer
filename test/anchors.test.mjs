import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { describeAnchorMiss, repairEditAnchor } from '../lib/anchors.js';

const scratch = mkdtempSync(join(tmpdir(), 'ptc-anchors-'));
const write = (name, text) => { const path = join(scratch, name); writeFileSync(path, text); return path; };
after(() => { for (const name of ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']) write(name, ''); });

const SOURCE = ['function run() {', '    const value = 1;', '    return value;', '}', ''].join('\n');

describe('describeAnchorMiss', () => {
  const file = write('miss.ts', [
    'export function run() {',
    '  const a = 1;',
    '  const b = 2;',
    '  return a + b;',
    '}',
    '',
  ].join('\n'));

  it('names the line and the difference when the first line is present once', () => {
    const anchor = ['export function run() {', '  const a = 9;', '  return a;'].join('\n');
    const text = describeAnchorMiss(file, anchor);
    assert.match(text, /starts at line 1/);
    assert.match(text, /line 2 holds `const a = 1;` where the anchor has `const a = 9;`/);
  });

  it('names an indentation-only difference as such', () => {
    const anchor = ['export function run() {', 'const a = 1;', '  const b = 2;'].join('\n');
    assert.match(describeAnchorMiss(file, anchor), /line 2 holds the same text with different indentation/);
  });

  it('says the first line appears on several lines', () => {
    const repeated = write('repeat.ts', ['const x = 1;', 'a();', 'const x = 1;', 'b();', ''].join('\n'));
    const text = describeAnchorMiss(repeated, ['const x = 1;', 'c();'].join('\n'));
    assert.match(text, /appears on 2 lines/);
  });

  it('says the anchor is not in the file at all', () => {
    const text = describeAnchorMiss(file, ['export function stop() {', '  return 0;'].join('\n'));
    assert.match(text, /not in this file at all/);
  });

  it('says nothing about a file it cannot read', () => {
    assert.equal(describeAnchorMiss(join(scratch, 'missing-file.ts'), 'x'), undefined);
    assert.equal(describeAnchorMiss(file, ''), undefined);
  });
});

describe('repairEditAnchor', () => {
  it('returns nothing when the text already matches', () => {
    const path = write('a.ts', SOURCE);
    assert.equal(repairEditAnchor(path, 'const value = 1;'), undefined);
  });

  it('finds the text when only the indentation differs', () => {
    const path = write('b.ts', SOURCE);
    const repaired = repairEditAnchor(path, '  const value = 1;\n  return value;');
    assert.equal(repaired.text, '    const value = 1;\n    return value;');
    assert.match(repaired.how, /indentation/);
  });

  it('finds the text when only trailing spaces differ', () => {
    const path = write('c.ts', ['const a = 1;   ', 'const b = 2;   ', ''].join('\n'));
    assert.equal(repairEditAnchor(path, 'const a = 1;\nconst b = 2;').text, 'const a = 1;   \nconst b = 2;   ');
  });

  it('finds the text across a line-ending difference', () => {
    const path = write('d.ts', ['const a = 1;', 'const b = 2;', ''].join('\r\n'));
    assert.equal(repairEditAnchor(path, 'const a = 1;\nconst b = 2;').text, 'const a = 1;\r\nconst b = 2;');
  });

  it('refuses a region that matches more than once', () => {
    const path = write('e.ts', ['const a = 1;', 'const a = 1;', ''].join('\n'));
    assert.equal(repairEditAnchor(path, '  const a = 1;'), undefined);
  });

  it('returns nothing for text that is not in the file at all', () => {
    const path = write('a.ts', SOURCE);
    assert.equal(repairEditAnchor(path, 'const missing = 2;'), undefined);
  });

  it('returns nothing for a file it cannot read', () => {
    assert.equal(repairEditAnchor(join(scratch, 'nope.ts'), 'const a = 1;'), undefined);
  });
});
