import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import * as anchors from '../lib/anchors.js';
import { describeAnchorMiss } from '../lib/anchors.js';

const scratch = mkdtempSync(join(tmpdir(), 'ptc-anchors-'));
const write = (name, text) => { const path = join(scratch, name); writeFileSync(path, text); return path; };
after(() => { rmSync(scratch, { recursive: true, force: true }); });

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
    assert.match(text, /block starts at line 1/);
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
    assert.match(text, /\(1, 3\)/);
  });

  it('says the anchor is not in the file at all', () => {
    const text = describeAnchorMiss(file, ['export function stop() {', '  return 0;'].join('\n'));
    assert.match(text, /not in this file at all/);
  });

  it('says nothing about a file it cannot read or an empty anchor', () => {
    assert.equal(describeAnchorMiss(join(scratch, 'missing-file.ts'), 'x'), undefined);
    assert.equal(describeAnchorMiss(file, ''), undefined);
    assert.equal(describeAnchorMiss(file, '\n\n'), undefined);
  });

  it('says nothing when the file now contains the anchor exactly', () => {
    assert.equal(describeAnchorMiss(file, '  const a = 1;'), undefined);
  });

  it('reports a whitespace-only match as evidence, not a change', () => {
    const trailing = write('trailing.ts', ['const a = 1;   ', 'const b = 2;   ', ''].join('\n'));
    const text = describeAnchorMiss(trailing, 'const a = 1;\nconst b = 2;');
    assert.match(text, /matches lines 1–2/);
    assert.match(text, /indentation and trailing spaces are ignored/);
    assert.match(text, /candidate, not a change/);
  });

  it('reports a CRLF difference and its line range', () => {
    const crlf = write('crlf.ts', ['const a = 1;', 'const b = 2;', ''].join('\r\n'));
    const text = describeAnchorMiss(crlf, 'const a = 1;\nconst b = 2;');
    assert.match(text, /matches lines 1–2/);
    assert.match(text, /line endings are normalized/);
    assert.match(text, /CRLF/);
  });

  it('aligns a difference after leading blank lines instead of shifting the line', () => {
    const lead = write('lead.ts', ['', 'alpha();', 'beta = 1;', 'gamma = 2;', ''].join('\n'));
    const text = describeAnchorMiss(lead, ['', 'alpha();', 'beta = 2;'].join('\n'));
    assert.match(text, /block starts at line 1/);
    assert.match(text, /line 3 holds `beta = 1;` where the anchor has `beta = 2;`/);
    assert.doesNotMatch(text, /line 2 holds `beta/);
  });

  it('names a leading-blank-line mismatch instead of claiming an aligned block', () => {
    const lead = write('lead2.ts', ['alpha();', 'beta = 1;', ''].join('\n'));
    const text = describeAnchorMiss(lead, ['', 'alpha();', 'beta = 2;'].join('\n'));
    assert.match(text, /first non-blank line/);
    assert.match(text, /do not line up there/);
    assert.doesNotMatch(text, /line 2 holds/);
  });

  it('escapes markup in differing lines rather than injecting it', () => {
    const markup = write('markup.ts', ['const x = 1;', 'const y = 2;', ''].join('\n'));
    const text = describeAnchorMiss(markup, ['const x = 1;', 'const y = 3;'].join('\n'));
    assert.match(text, /const y = 2/);
    assert.equal(text.includes('\n'), false);
  });
});

describe('removed repair exports', () => {
  it('exposes the miss description only', () => {
    assert.equal(Object.hasOwn(anchors, 'repairEditAnchor'), false);
    assert.equal(typeof anchors.describeAnchorMiss, 'function');
  });
});
