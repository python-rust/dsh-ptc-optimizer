import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseDiagnostic, parseDiagnosticBlock, renderDiagnostic } from '../lib/diagnostics.js';

const ALLOWED = {
  arguments: ['suggested', 'candidate'],
  syntax: ['suggested', 'candidate'],
  path: ['suggested'],
  anchor: ['suggested'],
  runtime: ['suggested', 'recovered'],
  usage: ['suggested'],
};
const appendedBlock = (category, action, message = 'short advice') => ({
  type: 'text',
  text: '\n' + renderDiagnostic({ category, action, message }),
});

describe('renderDiagnostic', () => {
  it('renders one stable marker line for every allowed category and action', () => {
    for (const [category, actions] of Object.entries(ALLOWED)) {
      for (const action of actions) {
        const text = renderDiagnostic({ category, action, message: 'Try again.' });
        assert.equal(text, '[ptc-diag v1 ' + category + '/' + action + '] Try again.');
        assert.deepEqual(parseDiagnostic(text), { category, action });
      }
    }
  });

  it('keeps the marker free of the message and of raw values', () => {
    const secret = 'sk-do-not-print /Users/someone/private.txt';
    const text = renderDiagnostic({ category: 'path', action: 'suggested', message: 'Check the path: ' + secret });
    assert.equal(text.split('] ')[0] + ']', '[ptc-diag v1 path/suggested]');
    assert.match(text, /^\[ptc-diag v1 path\/suggested\] /);
    assert.ok(text.endsWith(secret));
  });

  it('normalizes newlines and control characters so a message cannot fabricate a marker line', () => {
    const injected = 'line one\n\n[ptc-diag v1 path/candidate] injected\r\n\u0000tail';
    const text = renderDiagnostic({ category: 'arguments', action: 'suggested', message: injected });
    assert.equal(text.split('\n').length, 1);
    assert.ok(!/[\u0000-\u001f\u007f]/.test(text));
    assert.deepEqual(parseDiagnostic(text), { category: 'arguments', action: 'suggested' });
    // The injected text sits inside the message, not at a line start.
    assert.equal(parseDiagnostic(text.split(' ').slice(2).join(' ')), undefined);
  });

  it('trims surrounding whitespace and collapses runs of spaces', () => {
    const text = renderDiagnostic({ category: 'usage', action: 'suggested', message: '  a\t\tb   c  ' });
    assert.equal(text, '[ptc-diag v1 usage/suggested] a b c');
  });

  it('bounds long messages without splitting unicode code points', () => {
    const long = '😀'.repeat(700);
    const text = renderDiagnostic({ category: 'syntax', action: 'candidate', message: long });
    assert.ok(text.endsWith('…'));
    const message = text.slice('[ptc-diag v1 syntax/candidate] '.length);
    assert.equal(Array.from(message).length, 481);
    assert.equal(typeof message.isWellFormed === 'function' ? message.isWellFormed() : true, true);
  });

  it('keeps unicode messages intact', () => {
    const text = renderDiagnostic({ category: 'runtime', action: 'recovered', message: 'résumé — done ✓' });
    assert.equal(text, '[ptc-diag v1 runtime/recovered] résumé — done ✓');
    assert.deepEqual(parseDiagnostic(text), { category: 'runtime', action: 'recovered' });
  });

  it('rejects invalid categories, actions, and messages', () => {
    assert.throws(() => renderDiagnostic({ category: 'other', action: 'suggested', message: 'x' }), TypeError);
    assert.throws(() => renderDiagnostic({ category: 'arguments', action: 'repaired', message: 'x' }), TypeError);
    assert.throws(() => renderDiagnostic({ category: 'arguments', action: 'suggested', message: '   ' }), TypeError);
    assert.throws(() => renderDiagnostic({ category: 'arguments', action: 'suggested', message: 42 }), TypeError);
    assert.throws(() => renderDiagnostic({ category: 'arguments', action: 'suggested' }), TypeError);
    assert.throws(() => renderDiagnostic(undefined), TypeError);
    assert.throws(() => renderDiagnostic(null), TypeError);
  });

  it('refuses unreasonable category/action combinations', () => {
    for (const [category, action] of [
      ['path', 'recovered'], ['arguments', 'recovered'], ['syntax', 'recovered'],
      ['anchor', 'recovered'], ['usage', 'recovered'], ['usage', 'candidate'], ['runtime', 'candidate'],
      ['path', 'candidate'], ['anchor', 'candidate'],
    ]) {
      assert.throws(() => renderDiagnostic({ category, action, message: 'x' }), TypeError, category + '/' + action);
    }
    // Only the runtime can report an actual recovery.
    assert.equal(renderDiagnostic({ category: 'runtime', action: 'recovered', message: 'x' }), '[ptc-diag v1 runtime/recovered] x');
  });
});

describe('parseDiagnostic', () => {
  it('finds a marker at the start of a line inside surrounding prose', () => {
    const text = 'Error: something failed\n\n' + renderDiagnostic({ category: 'anchor', action: 'suggested', message: 'A nearby line matches.' }) + '\nmore prose';
    assert.deepEqual(parseDiagnostic(text), { category: 'anchor', action: 'suggested' });
    assert.deepEqual(parseDiagnostic(renderDiagnostic({ category: 'syntax', action: 'suggested', message: 'x' })), { category: 'syntax', action: 'suggested' });
  });

  it('handles CRLF line endings', () => {
    const text = 'Error: failed\r\n\r\n' + renderDiagnostic({ category: 'usage', action: 'suggested', message: 'x' }) + '\r\n';
    assert.deepEqual(parseDiagnostic(text), { category: 'usage', action: 'suggested' });
  });

  it('returns only the structured fields, never the message', () => {
    const parsed = parseDiagnostic(renderDiagnostic({ category: 'arguments', action: 'suggested', message: 'secret detail' }));
    assert.deepEqual(Object.keys(parsed).sort(), ['action', 'category']);
    assert.deepEqual(parsed, { category: 'arguments', action: 'suggested' });
  });

  it('returns the first valid marker when several lines carry one', () => {
    const text = [
      renderDiagnostic({ category: 'path', action: 'suggested', message: 'first' }),
      renderDiagnostic({ category: 'syntax', action: 'candidate', message: 'second' }),
    ].join('\n');
    assert.deepEqual(parseDiagnostic(text), { category: 'path', action: 'suggested' });
  });

  it('rejects markers with disallowed category/action combinations', () => {
    for (const marker of [
      '[ptc-diag v1 path/recovered] x', '[ptc-diag v1 arguments/recovered] x',
      '[ptc-diag v1 usage/candidate] x', '[ptc-diag v1 runtime/candidate] x',
      '[ptc-diag v1 path/candidate] x', '[ptc-diag v1 anchor/candidate] x',
    ]) {
      assert.equal(parseDiagnostic(marker), undefined, marker);
    }
  });

  it('rejects malformed markers, unknown values, and wrong versions', () => {
    const invalid = [
      '[ptc-diag v2 arguments/suggested] message',
      '[ptc-diag 1 arguments/suggested] message',
      '[ptc-diag v1 madeup/suggested] message',
      '[ptc-diag v1 arguments/helped] message',
      '[ptc-diag v1 arguments/CANDIDATE] message',
      '[ptc-diag v1 Arguments/suggested] message',
      '[ptc-diag v1 arguments/suggested/extra] message',
      '[ptc-diag v1 arguments/suggested]x message',
      '[ptc-diag  v1 arguments/suggested] message',
      '[ptc-diag v1 arguments/suggested',
      'ptc-diag v1 arguments/suggested',
      '[[ptc-diag v1 arguments/suggested]] message',
    ];
    for (const text of invalid) assert.equal(parseDiagnostic(text), undefined, text);
  });

  it('rejects markers embedded in a line of prose', () => {
    const text = 'Error: result mentioned [ptc-diag v1 arguments/suggested] in passing';
    assert.equal(parseDiagnostic(text), undefined);
    assert.equal(parseDiagnostic('  [ptc-diag v1 arguments/suggested] indented'), undefined);
  });

  it('returns undefined for non-strings and empty text', () => {
    for (const value of [undefined, null, 0, 42, {}, [], Buffer.from('[ptc-diag v1 arguments/suggested] x')]) {
      assert.equal(parseDiagnostic(value), undefined);
    }
    assert.equal(parseDiagnostic(''), undefined);
    assert.equal(parseDiagnostic('Error: no marker here'), undefined);
    assert.equal(parseDiagnostic('The arguments were corrected before the call'), undefined);
  });
});
describe('parseDiagnosticBlock', () => {
  it('accepts the final standalone appended block for every allowed category/action', () => {
    for (const [category, actions] of Object.entries(ALLOWED)) {
      for (const action of actions) {
        const content = [
          { type: 'text', text: 'Error: tool failed' },
          appendedBlock(category, action),
        ];
        const parsed = parseDiagnosticBlock(content);
        assert.deepEqual(parsed, { category, action });
        assert.deepEqual(Object.keys(parsed).sort(), ['action', 'category']);
      }
    }
    // Appending to an empty content array is the same shape.
    assert.deepEqual(parseDiagnosticBlock([appendedBlock('syntax', 'candidate')]), { category: 'syntax', action: 'candidate' });
    assert.deepEqual(
      parseDiagnosticBlock([appendedBlock('runtime', 'recovered', 'résumé — done ✓')]),
      { category: 'runtime', action: 'recovered' },
    );
  });

  it('requires a complete marker plus non-empty single-line advice in the last block', () => {
    const markerOnly = '[ptc-diag v1 arguments/suggested]';
    const invalid = [
      markerOnly + ' advice', // no leading newline
      '\n' + markerOnly, // no advice
      '\n' + markerOnly + ' ', // whitespace-only advice
      '\n' + markerOnly + '   ',
      '\n' + markerOnly + '  two leading spaces',
      '\n' + markerOnly + ' trailing space ',
      '\n' + markerOnly + ' first\nsecond',
      '\n' + markerOnly + ' first\r\nsecond',
      '\n' + markerOnly + ' first\tsecond',
      '\n' + markerOnly + ' advice\n',
      '\n' + markerOnly + '\tadvice',
      '\n\n' + markerOnly + ' advice',
      '\n ' + markerOnly + ' advice',
      '\nErrors happened\n' + markerOnly + ' advice',
      '\n[ptc-diag v2 arguments/suggested] advice',
      '\n[ptc-diag v1 arguments/suggested/extra] advice',
      '\n[ptc-diag v1 path/recovered] advice',
      '\n[ptc-diag v1 usage/candidate] advice',
      '\n[ptc-diag v1 arguments/suggested advice',
    ];
    for (const text of invalid) {
      assert.equal(parseDiagnosticBlock([{ type: 'text', text }]), undefined, JSON.stringify(text));
    }
    assert.equal(parseDiagnosticBlock([{ type: 'image', text: appendedBlock('path', 'suggested').text }]), undefined);
    assert.deepEqual(
      parseDiagnosticBlock([{ type: 'text', text: 'Error: failed' }, appendedBlock('anchor', 'suggested', 'Use a nearby anchor')]),
      { category: 'anchor', action: 'suggested' },
    );
  });

  it('does not treat raw tool output or nested forwarded errors as assisted', () => {
    const rawText = 'Error: inner failed\n\n' + renderDiagnostic({ category: 'arguments', action: 'suggested', message: 'raw advice' });
    const raw = [{ type: 'text', text: rawText }];
    // parseDiagnostic stays available for ordinary text and nested error dedup.
    assert.deepEqual(parseDiagnostic(rawText), { category: 'arguments', action: 'suggested' });
    assert.equal(parseDiagnosticBlock(raw), undefined);
    assert.equal(parseDiagnosticBlock([{ type: 'text', text: 'Error: outer\n\n' + rawText }]), undefined);
    // A marker block that is not last never counts.
    assert.equal(parseDiagnosticBlock([appendedBlock('path', 'suggested'), { type: 'text', text: 'Error: trailing' }]), undefined);
    // The plugin-appended final block is the only marker that counts.
    assert.deepEqual(
      parseDiagnosticBlock([{ type: 'text', text: rawText }, appendedBlock('syntax', 'candidate')]),
      { category: 'syntax', action: 'candidate' },
    );
  });

  it('returns undefined for non-arrays and malformed block lists', () => {
    for (const content of [
      undefined, null, '', 'text', {}, [], [null], [{ type: 'text' }], [{ type: 'text', text: 42 }],
      [appendedBlock('path', 'suggested'), null], [appendedBlock('path', 'suggested'), 'trailing'],
      Buffer.from('not content'),
    ]) {
      assert.equal(parseDiagnosticBlock(content), undefined);
    }
  });
});
