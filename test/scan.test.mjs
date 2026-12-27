import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { renderDiagnostic } from '../lib/diagnostics.js';
import { UsageError, formatReport, migrationMessage, parseArgs, scanSessions } from '../tools/scan-ptc-errors.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCANNER = join(HERE, '..', 'tools', 'scan-ptc-errors.mjs');
const DIAGNOSTICS = join(HERE, '..', 'lib', 'diagnostics.js');
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ptc-scan-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const diag = (category, action, message = 'short advice') => renderDiagnostic({ category, action, message });
const diagnosticBlock = diagnostic => ({
  type: 'text',
  text: '\n' + renderDiagnostic({ message: 'short advice', ...diagnostic }),
});

function callRecord({ time, callId, name = 'read', arguments: args = '{}', seq = 1 }) {
  return { type: 'tool/call', seq, time, data: { turn: 1, step: 1, callId, name, arguments: args } };
}

function resultRecord({ time, callId, text = '', isError = true, code, content, extraData = {}, seq = 2, message: messageOverride, diagnostic }) {
  // Default to the real DSH 0.4.0-rc.1 createToolResultMessage shape: the id lives on
  // toolCallId and source.callId; legacy message.callId is used only by old fixtures.
  // A diagnostic fixture appends the plugin's final standalone text block.
  const baseContent = content === undefined ? [{ type: 'text', text }] : content;
  const blocks = diagnostic === undefined
    ? baseContent
    : [...baseContent, diagnosticBlock(diagnostic)];
  const message = messageOverride ?? {
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: blocks,
    isError,
    id: 'message-' + (callId ?? 'none'),
  };
  const data = { turn: 1, step: 1, message, ...extraData };
  if (code !== undefined) data.error = { name: 'ToolError', code };
  return { type: 'tool/result', seq, time, data };
}

function dispatchRecord({ time, name = 'read', isError = true, text = '', code, content, extraData = {}, seq = 3, diagnostic }) {
  const baseContent = content === undefined ? [{ type: 'text', text }] : content;
  const blocks = diagnostic === undefined
    ? baseContent
    : [...baseContent, diagnosticBlock(diagnostic)];
  const data = {
    rootCallId: 'c0', parentCallId: 'c0', subCallId: 'c0:ptc:1', name, arguments: '{}', isError,
    content: blocks, ...extraData,
  };
  if (code !== undefined) data.error = { name: 'ToolError', code };
  return { type: 'tool/ptc-dispatch', seq, time, data };
}

function v3ResultRecord({ time, callId, text = '', isError = true, code, content, extraData = {}, seq = 2, diagnostic }) {
  const baseContent = content === undefined ? [{ type: 'text', text }] : content;
  const blocks = diagnostic === undefined
    ? baseContent
    : [...baseContent, diagnosticBlock(diagnostic)];
  const message = {
    id: 'message-' + (callId ?? 'none'),
    role: 'user',
    source: { kind: 'tool', callId },
    content: [{ type: 'tool-result', toolCallId: callId, content: blocks, isError }],
  };
  const data = { turn: 1, step: 1, message, ...extraData };
  if (code !== undefined) data.error = { name: 'ToolError', code };
  return { type: 'tool/result', seq, time, data };
}

function writeLog(root, project, session, records, options = {}) {
  const dir = join(root, project, session);
  mkdirSync(dir, { recursive: true });
  const lines = records.map(record => typeof record === 'string' ? record : JSON.stringify(record));
  if (options.header !== false) {
    lines.unshift(JSON.stringify({ type: 'session', version: 4, id: session, createdAt: 1, isSeeded: false, delegationDepth: 0 }));
  }
  const body = lines.join('\n') + '\n';
  const path = join(dir, options.file ?? 'session.jsonl');
  writeFileSync(path, options.zstd ? zstdCompressSync(Buffer.from(body)) : body);
  return path;
}

function scan(dir, options = {}) {
  return scanSessions({ sessionsDir: join(dir, 'sessions'), now: NOW, ...options });
}

function snapshotTree(root) {
  const out = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { out.push('d:' + path); walk(path); }
      else out.push('f:' + path + ':' + readFileSync(path).toString('base64'));
    }
  };
  walk(root);
  return out.join('\n');
}

describe('aggregation', () => {
  it('groups failures by marker, host error code, or one unknown bucket, keeping result and subcall apart', () => withTemp(dir => {
    const root = join(dir, 'sessions');
    const secret = 'TOPSECRET-value /Users/private/file';
    const t0 = NOW - 10 * MINUTE;
    writeLog(root, 'project-secret', 'session-secret', [
      callRecord({ time: t0, callId: 'c1', name: 'read', arguments: JSON.stringify({ path: secret }) }),
      resultRecord({ time: t0 + 1, callId: 'c1', text: 'Error: bad ' + secret, diagnostic: { category: 'arguments', action: 'suggested' }, code: 'SUPERSEDED_CODE' }),
      resultRecord({ time: t0 + 2, callId: 'c2', text: 'Error: unknown ' + secret, code: 'UNKNOWN_TOOL' }),
      resultRecord({ time: t0 + 3, callId: 'c3', text: 'Error: odd ' + secret }),
      resultRecord({ time: t0 + 4, callId: 'c4', text: 'Error: again ' + secret, diagnostic: { category: 'arguments', action: 'suggested' } }),
      dispatchRecord({ time: t0 + 5, name: 'read', text: 'Error: path ' + secret, diagnostic: { category: 'path', action: 'suggested' }, code: 'HOST_CODE' }),
      dispatchRecord({ time: t0 + 6, name: 'edit', text: 'Error: aborted ' + secret, code: 'ABORTED' }),
      dispatchRecord({ time: t0 + 7, name: 'edit', text: 'Error: quiet ' + secret }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 4);
    assert.equal(stats.scan.result.distinctGroups, 3);
    assert.equal(stats.scan.result.repeats, 1);
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(g => [g.key, g.count])), {
      'marker:arguments/suggested': 2,
      'code:UNKNOWN_TOOL': 1,
      'unknown': 1,
    });
    assert.equal(stats.scan.result.marked, 2);
    assert.equal(stats.scan.subcall.failures, 3);
    assert.equal(stats.scan.subcall.repeats, 0);
    assert.deepEqual(Object.fromEntries(stats.scan.subcall.groups.map(g => [g.key, g.count])), {
      'marker:path/suggested': 1,
      'code:ABORTED': 1,
      'unknown': 1,
    });
    // A marker wins over the host code, and aggregation never mixes the two sources.
    assert.equal(stats.scan.subcall.groups.some(g => g.key === 'code:HOST_CODE'), false);
    assert.equal(stats.assist.result.failures, 4);
    assert.equal(stats.assist.subcall.failures, 3);
    assert.equal(stats.assist.result.marked, 2);
    assert.equal(stats.assist.subcall.marked, 1);
    const report = formatReport(stats, { verbose: true });
    assert.match(report, /result: 4 failure\(s\), 3 group\(s\), 1 repeat\(s\)/);
    assert.match(report, /subcall: 3 failure\(s\), 3 group\(s\), 0 repeat\(s\)/);
    assert.match(report, /marker:arguments\/suggested/);
    assert.match(report, /marker:path\/suggested/);
    assert.match(report, /code:UNKNOWN_TOOL/);
    assert.match(report, /code:ABORTED/);
    assert.match(report, /root result failure markers: 2\/4 failure\(s\) \(unmarked 2\)/);
    assert.match(report, /subcall log-only failure markers: 1\/3 failure\(s\) \(unmarked 2\)/);
    assert.match(report, /assist window: last 1h[^\n]*per-source marker counts only/);
    assert.doesNotMatch(report, /failures carrying a structured diagnostic marker/);
    assert.doesNotMatch(report, /assisted/);
    assert.ok(!report.includes('%'));
    assert.match(report, /marker:arguments\/suggested\s+2 \(same-group repeat 1\)/);
    assert.match(report, /repeats: same-group repeats only/);
    for (const text of [report, JSON.stringify(stats)]) {
      assert.ok(!text.includes(secret), 'raw failure text, arguments, or secrets leaked');
      assert.ok(!text.includes('session-secret'));
      assert.ok(!text.includes('project-secret'));
    }
    assert.ok(!report.includes('SUPERSEDED_CODE'));
  }));

  it('does not count fake, stale, malformed, or success-result markers as markers', () => withTemp(dir => {
    const t0 = NOW - 5 * MINUTE;
    const fakes = [
      'Error: [ptc-diag v1 arguments/suggested] embedded in prose',
      '[ptc-diag v2 arguments/suggested] wrong version',
      'Error: x\n[ptc-diag v1 arguments/helped] unknown action',
      'Error: x\n[ptc-diag v1 madeup/suggested] unknown category',
      'Error: x\n[ptc-diag v1 path/recovered] disallowed combination',
      'Error: x\n[ptc-diag v1 arguments/suggested]x missing separator',
      'Error: x\n[ptc-diag v1 arguments/suggested/extra] extra token',
      'Error: x\n[ptc-diag  v1 arguments/suggested] doubled space',
      'Error: x\n [ptc-diag v1 arguments/suggested] indented',
      'The arguments were corrected before the call',
    ];
    writeLog(join(dir, 'sessions'), 'p', 's', [
      ...fakes.map((text, index) => resultRecord({ time: t0 + index, callId: 'fake' + index, text })),
      resultRecord({ time: t0 + 20, callId: 'ok', text: 'plain success', isError: false, diagnostic: { category: 'arguments', action: 'suggested' } }),
      dispatchRecord({ time: t0 + 21, name: 'read', text: 'Error: usage advice', diagnostic: { category: 'usage', action: 'suggested' } }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, fakes.length);
    assert.deepEqual(stats.scan.result.groups.map(g => [g.key, g.count]), [['unknown', fakes.length]]);
    assert.equal(stats.scan.result.marked, 0);
    assert.equal(stats.scan.subcall.failures, 1);
    assert.equal(stats.scan.subcall.marked, 1);
    assert.equal(stats.assist.result.marked, 0);
    assert.match(formatReport(stats), /root result failure markers: 0\/10 failure\(s\)/);
    assert.match(formatReport(stats), /subcall log-only failure markers: 1\/1 failure\(s\)/);
    assert.doesNotMatch(formatReport(stats), /failures carrying a structured diagnostic marker/);
    assert.ok(!formatReport(stats).includes('embedded in prose'));
  }));

  it('accepts only bounded host error codes and tolerates field differences without crashing', () => withTemp(dir => {
    const root = join(dir, 'sessions');
    const t0 = NOW - 11 * MINUTE;
    const longCode = 'A'.repeat(49);
    writeLog(root, 'p', 's', [
      resultRecord({ time: t0, callId: 'c1', text: 'Error: a', diagnostic: { category: 'arguments', action: 'candidate' }, code: 'UNKNOWN_TOOL' }),
      resultRecord({ time: t0 + 1, callId: 'c2', text: 'Error: b', extraData: { error: { name: 'AbortError' } } }),
      resultRecord({ time: t0 + 2, callId: 'c3', text: 'Error: c', code: 'aborted' }),
      resultRecord({ time: t0 + 3, callId: 'c4', text: 'Error: d', code: longCode }),
      resultRecord({ time: t0 + 4, callId: 'c5', content: 'not-an-array', code: 'X_CODE' }),
      { type: 'tool/result', time: t0 + 5, data: { turn: 1, step: 1 } },
      dispatchRecord({ time: t0 + 6, name: 'read', text: 'Error: e', code: 'UNKNOWN_TOOL' }),
      { type: 'tool/ptc-dispatch', time: t0 + 7, data: { name: 'read', content: [{ type: 'text', text: 'Error: f' }] } },
      { type: 'tool/ptc-dispatch', time: t0 + 8, data: { name: 'bad name with spaces', isError: true, error: { name: 'ToolError', code: 'ABORTED' } } },
    ]);
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 5);
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(g => [g.key, g.count])), {
      'unknown': 3,
      'marker:arguments/candidate': 1,
      'code:X_CODE': 1,
    });
    assert.equal(stats.scan.subcall.failures, 2);
    assert.deepEqual(Object.fromEntries(stats.scan.subcall.groups.map(g => [g.key, g.count])), {
      'code:UNKNOWN_TOOL': 1,
      'code:ABORTED': 1,
    });
    assert.equal(stats.scan.subcall.unknownToolFailures, 1);
    assert.equal(stats.counters.malformed, 2);
    assert.equal(stats.counters.parsed, 9);
    const report = formatReport(stats);
    assert.ok(!report.includes('aborted') && !report.includes(longCode) && !report.includes('bad name'));
    assert.match(report, /code:X_CODE/);
  }));
});

describe('time-adjacent pairing', () => {
  it('pairs tool names only through callId and reports time-adjacent same-tool completions per source', () => withTemp(dir => {
    const t = NOW - 60 * MINUTE;
    const at = step => t + step * 1000;
    writeLog(join(dir, 'sessions'), 'p', 's', [
      callRecord({ time: at(1), callId: 'c1', name: 'read' }),
      resultRecord({ time: at(2), callId: 'c1', text: 'Error: read 1' }),
      callRecord({ time: at(3), callId: 'c2', name: 'read' }),
      resultRecord({ time: at(4), callId: 'c2', text: 'ok', isError: false }),
      callRecord({ time: at(5), callId: 'c3', name: 'read' }),
      resultRecord({ time: at(6), callId: 'c3', text: 'Error: read 2' }),
      callRecord({ time: at(7), callId: 'c4', name: 'read' }),
      resultRecord({ time: at(8), callId: 'c4', text: 'Error: read 3' }),
      callRecord({ time: at(9), callId: 'c5', name: 'read' }),
      resultRecord({ time: at(10), callId: 'c5', text: 'ok', isError: false }),
      callRecord({ time: at(11), callId: 'c6', name: 'edit' }),
      resultRecord({ time: at(12), callId: 'c6', text: 'Error: edit 1' }),
      resultRecord({ time: at(13), callId: 'c7', text: 'Error: unpaired' }),
      resultRecord({ time: at(14), callId: 'c8', text: 'Error: unpaired with fake name', extraData: { name: 'read' } }),
      resultRecord({ time: at(15), text: 'Error: missing callId' }),
      dispatchRecord({ time: at(16), name: 'read', text: 'Error: inner read' }),
      dispatchRecord({ time: at(17), name: 'read', text: 'ok', isError: false }),
    ], { file: 'session.v4.jsonl' });
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 7);
    assert.equal(stats.scan.result.knownToolFailures, 4);
    assert.equal(stats.scan.result.unknownToolFailures, 3);
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 2, nextFailed: 1, noNext: 1 });
    assert.equal(stats.scan.result.proxyEligibleFailures, 4);
    assert.deepEqual(stats.scan.result.tools.map(tool => [tool.name, tool.failures, tool.nextSucceeded, tool.nextFailed, tool.noNext]), [
      ['read', 3, 2, 1, 0],
      ['edit', 1, 0, 0, 1],
    ]);
    assert.equal(stats.scan.subcall.failures, 1);
    assert.equal(stats.scan.subcall.knownToolFailures, 1);
    assert.deepEqual(stats.scan.subcall.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 0 });
    const plain = formatReport(stats, { verbose: false });
    assert.match(plain, /time-adjacent later same-tool completion \(observation only; not recovery, repair, or benefit; run_code excluded\): 2\/4 eligible known-tool failure\(s\); next completion succeeded 2, next completion failed 1, no later eligible call 1, unknown tool 3/);
    assert.ok(!plain.includes('next same-tool call succeeded (proxy, not a saving)'));
    assert.match(plain, /subcall: 1 failure\(s\)/);
    assert.ok(!plain.includes('tool detail'));
    const verbose = formatReport(stats, { verbose: true });
    assert.match(verbose, /tool detail \(result\):/);
    assert.match(verbose, /read  failures=3 nextSucceeded=2 nextFailed=1 noNext=0/);
    assert.match(verbose, /edit  failures=1 nextSucceeded=0 nextFailed=0 noNext=1/);
  }));

  it('selects one generation per session, falls back to legacy log names, and never pairs across sessions', () => withTemp(dir => {
    const root = join(dir, 'sessions');
    const t = NOW - 30 * MINUTE;
    writeLog(root, 'project-a', 'session-call', [callRecord({ time: t, callId: 'shared', name: 'read' })]);
    writeLog(root, 'project-b', 'session-result', [resultRecord({ time: t + 1, callId: 'shared', text: 'Error: orphan' })]);
    // Coexisting generations: only the highest canonical generation counts.
    writeLog(root, 'project-a', 'session-gen', [resultRecord({ time: t + 2, callId: 'old', text: 'Error: old generation' })]);
    writeLog(root, 'project-a', 'session-gen', [
      callRecord({ time: t + 3, callId: 'new', name: 'read' }),
      resultRecord({ time: t + 4, callId: 'new', text: 'Error: current generation' }),
    ], { file: 'session.v4.jsonl' });
    writeLog(root, 'project-a', 'session-zstd', [dispatchRecord({ time: t + 5, name: 'read', text: 'Error: compressed' })], { file: 'session.v4.jsonl.zstd', zstd: true });
    writeLog(root, 'project-a', 'session-legacy', [dispatchRecord({ time: t + 6, name: 'edit', text: 'Error: legacy name' })], { file: 'run-legacy.jsonl', header: false });
    const stats = scan(dir);
    assert.equal(stats.counters.filesRead, 5);
    assert.equal(stats.scan.result.failures, 2);
    assert.equal(stats.scan.result.knownToolFailures, 1);
    assert.equal(stats.scan.result.unknownToolFailures, 1);
    assert.equal(stats.scan.subcall.failures, 2);
    assert.equal(stats.scan.subcall.knownToolFailures, 2);
  }));

  it('filters on event time with inclusive window edges and ignores file mtime', () => withTemp(dir => {
    const sinceCutoff = NOW - DAY;
    const assistCutoff = NOW - 2 * HOUR;
    const records = [
      callRecord({ time: sinceCutoff - 10_000, callId: 'edge', name: 'read' }),
      resultRecord({ time: sinceCutoff, callId: 'edge', text: 'Error: at since cutoff' }),
      resultRecord({ time: sinceCutoff - 1, callId: 'before', text: 'Error: before since cutoff' }),
      callRecord({ time: NOW - 5_000, callId: 'atNow', name: 'read' }),
      resultRecord({ time: NOW, callId: 'atNow', text: 'Error: at now' }),
      callRecord({ time: NOW + 1_000, callId: 'future', name: 'read' }),
      resultRecord({ time: NOW + 1, callId: 'future', text: 'Error: future' }),
      resultRecord({ time: assistCutoff, callId: 'assistEdge', text: 'Error: at assist cutoff' }),
      resultRecord({ time: assistCutoff - 1, callId: 'assistBefore', text: 'Error: before assist cutoff' }),
      resultRecord({ time: NOW - 30 * MINUTE, callId: 'recent', text: 'Error: recent' }),
    ];
    const path = writeLog(join(dir, 'sessions'), 'p', 's', records);
    const old = new Date(NOW - 30 * DAY);
    utimesSync(path, old, old);
    const stats = scan(dir, { sinceDays: 1, assistHours: 2 });
    assert.equal(stats.scan.result.failures, 5);
    assert.equal(stats.scan.result.knownToolFailures, 2);
    assert.equal(stats.scan.result.unknownToolFailures, 3);
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 0, nextFailed: 1, noNext: 1 });
    assert.equal(stats.assist.result.failures, 3);
    assert.equal(stats.scan.result.marked, 0);
    assert.match(formatReport(stats), /window: last 1 day\(s\), event time >= /);
    const all = scan(dir);
    assert.equal(all.scan.result.failures, 6);
    assert.equal(all.scanCutoff, null);
  }));
});

describe('robustness', () => {
  it('skips corrupt zstd and malformed records without crashing or leaking content', () => withTemp(dir => {
    const root = join(dir, 'sessions');
    const t = NOW - 20 * MINUTE;
    writeLog(root, 'p', 'zstd-ok', [
      callRecord({ time: t, callId: 'z', name: 'read' }),
      resultRecord({ time: t + 1, callId: 'z', text: 'Error: syntax', diagnostic: { category: 'syntax', action: 'suggested' } }),
    ], { file: 'session.v4.jsonl.zstd', zstd: true });
    const corruptDir = join(root, 'p', 'zstd-bad');
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, 'session.v4.jsonl.zstd'), Buffer.from('not a zstd frame'));
    const badSecret = 'MALFORMED-SECRET';
    writeLog(root, 'p', 'bad', [
      '{"type":"tool/result","data":' + badSecret + '"',
      '{"type":"tool/result","time":' + (t + 2) + ',"data":{"message":{"callId":"x","isError":true,"content":"oops ' + badSecret + '"}}}',
      '{"type":"tool/result","data":{"message":{"callId":"y","isError":true,"content":[]}}}',
      '{"type":"tool/result","time":' + (t + 3) + ',"data":null}',
      '{"type":"tool/ptc-dispatch","time":' + (t + 4) + ',"data":{"name":"read","isError":"yes"}}',
      '{"type":"tool/ptc-dispatch-start","time":' + (t + 5) + ',"data":{"name":"read"}}',
      '{"type":"turn/end","data":{}}',
      'not json at all',
    ]);
    const stats = scan(dir);
    assert.equal(stats.counters.filesRead, 2);
    assert.equal(stats.counters.filesSkipped, 1);
    assert.equal(stats.counters.parsed, 7);
    assert.equal(stats.counters.malformed, 4);
    assert.equal(stats.counters.ignored, 1);
    assert.equal(stats.scan.result.failures, 2);
    assert.equal(stats.scan.result.knownToolFailures, 1);
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(g => [g.key, g.count])), {
      'unknown': 1,
      'marker:syntax/suggested': 1,
    });
    const report = formatReport(stats, { verbose: true });
    assert.match(report, /logs: 2 read, 1 skipped/);
    assert.match(report, /records: 7 parsed, 4 malformed, 1 ignored/);
    assert.ok(!report.includes(badSecret));
  }));

  it('bounds aggregate groups and tool tracking so arbitrary codes and names stay low-cardinality', () => withTemp(dir => {
    const root = join(dir, 'sessions');
    const t = NOW - 15 * MINUTE;
    const records = [];
    for (let index = 0; index < 80; index += 1) {
      records.push(resultRecord({ time: t + index, callId: 'c' + index, text: 'Error: code ' + index + ' SECRET-' + index, code: 'CODE_' + index }));
    }
    for (let index = 0; index < 20; index += 1) {
      records.push(resultRecord({ time: t + 100 + index, callId: 'u' + index, text: 'Error: unknown SECRET-U' + index }));
    }
    records.push(resultRecord({ time: t + 120, callId: 'm1', text: 'Error: verified', diagnostic: { category: 'arguments', action: 'suggested' } }));
    writeLog(root, 'p', 'codes', records, { file: 'session.v4.jsonl' });
    const subcalls = [];
    for (let index = 0; index < 80; index += 1) {
      subcalls.push(dispatchRecord({ time: t + index, name: 'tool-' + index, text: 'Error: tool ' + index }));
    }
    subcalls.push(dispatchRecord({ time: t + 200, name: 'tool-0', text: 'ok', isError: false }));
    writeLog(root, 'p', 'tools', subcalls, { file: 'session.v4.jsonl' });
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 101);
    assert.equal(stats.scan.result.groups.length, 48);
    assert.ok(stats.scan.result.groupOverflow > 0);
    const groups = new Map(stats.scan.result.groups.map(g => [g.key, g.count]));
    assert.equal(groups.get('other'), 54);
    assert.ok(!groups.has('code:CODE_79'));
    assert.ok(groups.has('code:CODE_0'));
    assert.equal(stats.scan.result.groups.reduce((sum, group) => sum + group.count, 0), 101);
    // A valid marker folded into the overflow bucket is still counted as marked, never as unmarked.
    assert.equal(stats.scan.result.marked, 1);
    assert.equal(stats.scan.result.unmarked, 100);
    // Unknown and overflowed failures are different faults, not repeats of one group.
    assert.equal(stats.scan.result.repeats, 0);
    assert.equal(stats.scan.result.groups.find(group => group.key === 'other').repeats, 0);
    assert.equal(stats.scan.subcall.failures, 80);
    assert.equal(stats.scan.subcall.knownToolFailures, 64);
    assert.equal(stats.scan.subcall.unknownToolFailures, 16);
    assert.equal(stats.scan.subcall.toolOverflow, 16);
    assert.deepEqual(stats.scan.subcall.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 63 });
    const verbose = formatReport(stats, { verbose: true });
    assert.ok(!verbose.includes('CODE_79'));
    assert.ok(!verbose.includes('SECRET-'));
    assert.ok(!verbose.includes('tool-79'));
  }));
});

describe('result semantics', () => {
  it('keeps explicit isError:false as success even with a run_code envelope body, using the text fallback only when isError is missing', () => withTemp(dir => {
    const t = NOW - 10 * MINUTE;
    const at = step => t + step * 1000;
    writeLog(join(dir, 'sessions'), 'p', 's', [
      callRecord({ time: at(1), callId: 'c1', name: 'read' }),
      resultRecord({ time: at(2), callId: 'c1', text: 'Error: real failure' }),
      // Explicit success whose body starts with the run_code failure envelope.
      callRecord({ time: at(3), callId: 'c2', name: 'read' }),
      resultRecord({ time: at(4), callId: 'c2', isError: false, text: 'Error: code run failed (exception): legacy-looking text' }),
      // Legacy record with no isError field: the text fallback still marks it as a failure.
      callRecord({ time: at(5), callId: 'c3', name: 'read' }),
      { type: 'tool/result', seq: 3, time: at(6), data: { turn: 1, step: 1, message: { callId: 'c3', content: [{ type: 'text', text: 'Error: code run failed (exception): legacy' }] } } },
      // A malformed non-boolean isError is skipped rather than guessed success or failure.
      { type: 'tool/result', seq: 4, time: at(7), data: { turn: 1, step: 1, message: { callId: 'c4', isError: 'yes', content: [{ type: 'text', text: 'Error: code run failed' }] } } },
    ]);
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 2);
    assert.equal(stats.scan.result.knownToolFailures, 2);
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 1 });
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(g => [g.key, g.count])), { unknown: 2 });
    assert.equal(stats.counters.malformed, 1);
  }));

  it('counts recovered markers only on successful calls and keeps them out of the failure denominators', () => withTemp(dir => {
    const t = NOW - 8 * MINUTE;
    const at = step => t + step * 1000;
    writeLog(join(dir, 'sessions'), 'p', 's', [
      resultRecord({ time: at(1), callId: 'f1', text: 'Error: advice', diagnostic: { category: 'arguments', action: 'suggested' } }),
      resultRecord({ time: at(2), callId: 'r1', isError: false, text: 'ok', diagnostic: { category: 'runtime', action: 'recovered', message: 'Recovered environment' } }),
      dispatchRecord({ time: at(3), name: 'read', isError: false, text: 'ok', diagnostic: { category: 'runtime', action: 'recovered', message: 'Recovered environment' } }),
      // Failed calls carrying a recovered marker are neither recoveries nor marked failures.
      resultRecord({ time: at(4), callId: 'f2', text: 'Error: weird', diagnostic: { category: 'runtime', action: 'recovered', message: 'Should not count' } }),
      dispatchRecord({ time: at(5), name: 'read', text: 'Error: weird', diagnostic: { category: 'runtime', action: 'recovered', message: 'Should not count' } }),
      // Non-recovery markers on successes are not recoveries either.
      resultRecord({ time: at(6), callId: 'r2', isError: false, text: 'ok', diagnostic: { category: 'arguments', action: 'suggested', message: 'advice on success' } }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 2);
    assert.equal(stats.scan.result.marked, 1);
    assert.equal(stats.scan.result.unmarked, 1);
    assert.equal(stats.scan.result.recoveries, 1);
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(g => [g.key, g.count])), {
      'marker:arguments/suggested': 1,
      'unknown': 1,
    });
    assert.equal(stats.scan.subcall.failures, 1);
    assert.equal(stats.scan.subcall.marked, 0);
    assert.equal(stats.scan.subcall.recoveries, 1);
    assert.equal(stats.assist.result.failures, 2);
    assert.equal(stats.assist.result.marked, 1);
    assert.equal(stats.assist.result.recoveries, 1);
    assert.equal(stats.assist.subcall.recoveries, 1);
    const report = formatReport(stats);
    assert.match(report, /result: 2 failure\(s\), 2 group\(s\), 0 repeat\(s\)/);
    assert.match(report, /root result failure markers: 1\/2 failure\(s\) \(unmarked 1\)/);
    assert.match(report, /subcall log-only failure markers: 0\/1 failure\(s\) \(unmarked 1\)/);
    assert.match(report, /recovered markers on successful calls: 1/);
    assert.match(report, /not counted as failures/);
    assert.match(report, /assist window: root result markers and subcall log-only markers are reported per source and never merged/);
    assert.match(report, /recoveries are counted only on successful calls; failed results are never counted as recovered/);
    assert.doesNotMatch(report, /failures carrying a structured diagnostic marker/);
    assert.doesNotMatch(report, /assistance denominator/);
    assert.ok(!report.includes('failed results never count as recovered or as part of the failure denominators'));
    assert.ok(!report.includes('Recovered environment'));
    assert.ok(!report.includes('Should not count'));
  }));
});

describe('session and window isolation', () => {
  it('isolates pending same-tool failures per session log, in both orderings and for subcalls', () => withTemp(dir => {
    const root = join(dir, 'sessions');
    const t = NOW - 60 * MINUTE;
    // Failure in one session, success in another: must not resolve across sessions.
    writeLog(root, 'project-a', 'session-a', [
      callRecord({ time: t + 1, callId: 'a1', name: 'read' }),
      resultRecord({ time: t + 2, callId: 'a1', text: 'Error: A fail' }),
      dispatchRecord({ time: t + 3, name: 'read', text: 'Error: A inner fail' }),
    ]);
    writeLog(root, 'project-b', 'session-b', [
      callRecord({ time: t + 4, callId: 'b1', name: 'read' }),
      resultRecord({ time: t + 5, callId: 'b1', isError: false, text: 'ok' }),
      dispatchRecord({ time: t + 6, name: 'read', isError: false, text: 'ok' }),
    ]);
    // The same session resolves a failure with the next call of the tool.
    writeLog(root, 'project-c', 'session-c', [
      callRecord({ time: t + 7, callId: 'c1', name: 'read' }),
      resultRecord({ time: t + 8, callId: 'c1', text: 'Error: C fail' }),
      callRecord({ time: t + 9, callId: 'c2', name: 'read' }),
      resultRecord({ time: t + 10, callId: 'c2', isError: false, text: 'ok' }),
    ]);
    // Success before a failure in a different session: the later failure has no next call.
    writeLog(root, 'project-d', 'session-d', [
      callRecord({ time: t + 11, callId: 'd1', name: 'read' }),
      resultRecord({ time: t + 12, callId: 'd1', isError: false, text: 'ok' }),
    ]);
    writeLog(root, 'project-e', 'session-e', [
      callRecord({ time: t + 13, callId: 'e1', name: 'read' }),
      resultRecord({ time: t + 14, callId: 'e1', text: 'Error: E fail' }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 3);
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 2 });
    assert.equal(stats.scan.subcall.failures, 1);
    assert.deepEqual(stats.scan.subcall.proxy, { nextSucceeded: 0, nextFailed: 0, noNext: 1 });
    assert.equal(stats.assist.result.failures, 3);
    assert.deepEqual(stats.assist.result.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 2 });
    assert.deepEqual(stats.assist.subcall.proxy, { nextSucceeded: 0, nextFailed: 0, noNext: 1 });
  }));

  it('keeps proxy pairing inside each time window', () => withTemp(dir => {
    const root = join(dir, 'sessions');
    writeLog(root, 'p', 'old-pair', [
      callRecord({ time: NOW - 3 * HOUR, callId: 'o1', name: 'read' }),
      resultRecord({ time: NOW - 3 * HOUR + 1000, callId: 'o1', text: 'Error: old fail' }),
      callRecord({ time: NOW - 2 * HOUR, callId: 'o2', name: 'read' }),
      resultRecord({ time: NOW - 2 * HOUR + 1000, callId: 'o2', isError: false, text: 'ok' }),
    ]);
    writeLog(root, 'p', 'straddle', [
      callRecord({ time: NOW - 2 * HOUR, callId: 's1', name: 'read' }),
      resultRecord({ time: NOW - 2 * HOUR + 1000, callId: 's1', text: 'Error: straddle fail' }),
      callRecord({ time: NOW - 30 * MINUTE, callId: 's2', name: 'read' }),
      resultRecord({ time: NOW - 30 * MINUTE + 1000, callId: 's2', isError: false, text: 'ok' }),
    ]);
    writeLog(root, 'p', 'recent-pair', [
      callRecord({ time: NOW - 50 * MINUTE, callId: 'r1', name: 'read' }),
      resultRecord({ time: NOW - 50 * MINUTE + 1000, callId: 'r1', text: 'Error: recent fail' }),
      callRecord({ time: NOW - 20 * MINUTE, callId: 'r2', name: 'read' }),
      resultRecord({ time: NOW - 20 * MINUTE + 1000, callId: 'r2', isError: false, text: 'ok' }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 3);
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 3, nextFailed: 0, noNext: 0 });
    assert.equal(stats.assist.result.failures, 1);
    assert.deepEqual(stats.assist.result.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 0 });
  }));

  it('never prints path-like or unsafe tool names, and does not echo unknown option values', () => withTemp(dir => {
    const names = ['/Users/private/tool', '../escape', 'C:\\Users\\secret', 'tool with spaces', '.' + 'x'.repeat(50), 'a'.repeat(80), '..', 'tool.name'];
    const t = NOW - 10 * MINUTE;
    writeLog(join(dir, 'sessions'), 'p', 's', names.map((name, index) => dispatchRecord({ time: t + index, name, text: 'Error: hidden ' + name })));
    const stats = scan(dir);
    assert.equal(stats.scan.subcall.failures, names.length);
    assert.equal(stats.scan.subcall.knownToolFailures, 1); // only the identifier-like name is tracked
    assert.equal(stats.scan.subcall.unknownToolFailures, names.length - 1);
    const verbose = formatReport(stats, { verbose: true });
    for (const forbidden of ['/Users/private/tool', '../escape', 'C:\\Users\\secret', 'tool with spaces']) {
      assert.ok(!verbose.includes(forbidden), forbidden);
    }
    const run = spawnSync(process.execPath, [SCANNER, '--secret-option-value'], { env: { ...process.env, DSH_HOME: join(dir, 'none') }, encoding: 'utf8' });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /unknown option/);
    assert.ok(!run.stderr.includes('secret-option-value'));
  }));
});
describe('result call identity', () => {
  it('pairs the real host tool message and only falls back to legacy message.callId', () => withTemp(dir => {
    const t = NOW - 12 * MINUTE;
    const at = step => t + step * 1000;
    const sourceFailure = 'Error: source fallback';
    const legacyFailure = 'Error: legacy fallback';
    writeLog(join(dir, 'sessions'), 'p', 's', [
      // Real shape from createToolResultMessage: toolCallId and source.callId.
      callRecord({ time: at(1), callId: 'real', name: 'read' }),
      resultRecord({ time: at(2), callId: 'real', text: 'Error: real shape' }),
      callRecord({ time: at(3), callId: 'real-ok', name: 'read' }),
      resultRecord({ time: at(4), callId: 'real-ok', isError: false, text: 'ok' }),
      // Source-only id, as long as source.kind is tool.
      callRecord({ time: at(5), callId: 'source', name: 'edit' }),
      resultRecord({
        time: at(6), callId: 'source', text: sourceFailure,
        message: { role: 'tool', source: { kind: 'tool', callId: 'source' }, content: [{ type: 'text', text: sourceFailure }], isError: true },
      }),
      // Legacy log shape: message.callId only.
      callRecord({ time: at(7), callId: 'legacy', name: 'grep' }),
      resultRecord({
        time: at(8), callId: 'legacy', text: legacyFailure,
        message: { callId: 'legacy', content: [{ type: 'text', text: legacyFailure }], isError: true },
      }),
    ]);
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 3);
    assert.equal(stats.scan.result.knownToolFailures, 3);
    assert.equal(stats.scan.result.unknownToolFailures, 0);
    assert.deepEqual(Object.fromEntries(stats.scan.result.tools.map(tool => [tool.name, tool.failures])), { read: 1, edit: 1, grep: 1 });
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 2 });
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(group => [group.key, group.count])), { unknown: 3 });
  }));

  it('refuses conflicting identity fields instead of pairing with the wrong call', () => withTemp(dir => {
    const t = NOW - 9 * MINUTE;
    const at = step => t + step * 1000;
    const text = 'Error: conflict';
    const content = [{ type: 'text', text }];
    writeLog(join(dir, 'sessions'), 'p', 's', [
      // toolCallId and source.callId disagree.
      callRecord({ time: at(1), callId: 'two-ids', name: 'read' }),
      resultRecord({
        time: at(2), callId: 'two-ids', text,
        message: { role: 'tool', toolCallId: 'two-ids', source: { kind: 'tool', callId: 'other-source' }, content, isError: true },
      }),
      // toolCallId and the legacy message.callId disagree.
      callRecord({ time: at(3), callId: 'legacy-conflict', name: 'read' }),
      resultRecord({
        time: at(4), callId: 'legacy-conflict', text,
        message: { role: 'tool', toolCallId: 'legacy-conflict', callId: 'different-legacy', content, isError: true },
      }),
      // A non-tool source is not an identity source.
      callRecord({ time: at(5), callId: 'non-tool-source', name: 'read' }),
      resultRecord({
        time: at(6), callId: 'non-tool-source', text,
        message: { role: 'tool', source: { kind: 'user', callId: 'non-tool-source' }, content, isError: true },
      }),
      // All present ids agreeing still pairs normally.
      callRecord({ time: at(7), callId: 'agree', name: 'read' }),
      resultRecord({
        time: at(8), callId: 'agree', text,
        message: { role: 'tool', toolCallId: 'agree', source: { kind: 'tool', callId: 'agree' }, callId: 'agree', content, isError: true },
      }),
      // A conflicted result released its call mappings, so a later result naming one is unattributed too.
      resultRecord({ time: at(9), callId: 'two-ids', text: 'Error: late' }),
    ]);
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 5);
    assert.equal(stats.scan.result.knownToolFailures, 1);
    assert.equal(stats.scan.result.unknownToolFailures, 4);
    assert.deepEqual(Object.fromEntries(stats.scan.result.tools.map(tool => [tool.name, tool.failures])), { read: 1 });
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 0, nextFailed: 0, noNext: 1 });
  }));
});
describe('marker provenance', () => {
  it('counts only the plugin-appended final standalone block, never raw tool output or nested bodies', () => withTemp(dir => {
    const t = NOW - 10 * MINUTE;
    const at = step => t + step * 1000;
    const innerAdvice = diag('arguments', 'suggested', 'INNER-RAW-ADVICE');
    const markerLine = diag('arguments', 'suggested');
    const markerOnly = markerLine.slice(0, markerLine.indexOf(']') + 1);
    writeLog(join(dir, 'sessions'), 'p', 's', [
      // Raw single-block tool output with a valid marker line inside.
      resultRecord({ time: at(1), callId: 'r1', content: [{ type: 'text', text: 'Error: raw output\n\n' + innerAdvice }] }),
      // A marker block before the last block does not count.
      resultRecord({ time: at(2), callId: 'r2', content: [diagnosticBlock({ category: 'path', action: 'suggested' }), { type: 'text', text: 'Error: marker not last' }] }),
      // A complete appended block does count.
      resultRecord({ time: at(3), callId: 'r3', text: 'Error: real advice', diagnostic: { category: 'syntax', action: 'candidate' } }),
      // Incomplete or malformed appended blocks do not count.
      resultRecord({ time: at(4), callId: 'r4', content: [{ type: 'text', text: 'Error: raw' }, { type: 'text', text: '\n' + markerOnly }] }),
      resultRecord({ time: at(5), callId: 'r5', content: [{ type: 'text', text: 'Error: raw' }, { type: 'text', text: '\n' + markerOnly + '   ' }] }),
      resultRecord({ time: at(6), callId: 'r6', content: [{ type: 'text', text: 'Error: raw' }, { type: 'text', text: '\n' + markerLine + '\nsecond line' }] }),
      // A nested error forwarded as one text body is not counted as a marker.
      resultRecord({ time: at(7), callId: 'r7', content: [{ type: 'text', text: 'Error: outer failed\n\nInner output:\n\n' + innerAdvice }] }),
      // The outer appended block counts, and only it; the nested arguments marker is ignored.
      resultRecord({ time: at(8), callId: 'r8', content: [{ type: 'text', text: 'Error: outer failed\n\nInner output:\n\n' + innerAdvice }, diagnosticBlock({ category: 'path', action: 'suggested' })] }),
      // Raw marker text in successful bodies is not a recovery.
      resultRecord({ time: at(9), callId: 'r9', isError: false, content: [{ type: 'text', text: 'ok\n\n' + diag('runtime', 'recovered') }] }),
      resultRecord({ time: at(10), callId: 'r10', isError: false, content: [{ type: 'text', text: 'ok' }, diagnosticBlock({ category: 'runtime', action: 'recovered' })] }),
      dispatchRecord({ time: at(11), name: 'read', isError: false, content: [{ type: 'text', text: 'ok\n\n' + diag('runtime', 'recovered') }] }),
      dispatchRecord({ time: at(12), name: 'read', isError: false, content: [{ type: 'text', text: 'ok' }, diagnosticBlock({ category: 'runtime', action: 'recovered' })] }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 8);
    assert.equal(stats.scan.result.marked, 2);
    assert.equal(stats.scan.result.unmarked, 6);
    assert.equal(stats.scan.result.recoveries, 1);
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(group => [group.key, group.count])), {
      unknown: 6,
      'marker:syntax/candidate': 1,
      'marker:path/suggested': 1,
    });
    assert.equal(stats.scan.subcall.failures, 0);
    assert.equal(stats.scan.subcall.recoveries, 1);
    assert.equal(stats.assist.result.marked, 2);
    assert.equal(stats.assist.subcall.recoveries, 1);
    const report = formatReport(stats);
    assert.match(report, /root result failure markers: 2\/8 failure\(s\) \(unmarked 6\)/);
    assert.match(report, /subcall log-only failure markers: 0\/0 failure\(s\)/);
    assert.doesNotMatch(report, /failures carrying a structured diagnostic marker/);
    assert.ok(!report.includes('INNER-RAW-ADVICE'));
    assert.ok(!report.includes('short advice'));
  }));
});

describe('root feedback versus subcall log observations', () => {
  it('displays root result markers and subcall log-only markers separately with no combined rate', () => withTemp(dir => {
    const t = NOW - 6 * MINUTE;
    const at = step => t + step * 1000;
    writeLog(join(dir, 'sessions'), 'p', 's', [
      callRecord({ time: at(1), callId: 'root-unmarked', name: 'read' }),
      resultRecord({ time: at(2), callId: 'root-unmarked', text: 'Error: root unmarked' }),
      callRecord({ time: at(3), callId: 'root-marked', name: 'edit' }),
      resultRecord({ time: at(4), callId: 'root-marked', text: 'Error: root marked', diagnostic: { category: 'arguments', action: 'suggested' } }),
      dispatchRecord({ time: at(5), name: 'read', text: 'Error: subcall marked', diagnostic: { category: 'path', action: 'suggested' } }),
      dispatchRecord({ time: at(6), name: 'read', text: 'Error: subcall unmarked' }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 2);
    assert.equal(stats.scan.result.marked, 1);
    assert.equal(stats.scan.result.unmarked, 1);
    assert.equal(stats.scan.subcall.failures, 2);
    assert.equal(stats.scan.subcall.marked, 1);
    assert.equal(stats.scan.subcall.unmarked, 1);
    assert.equal(stats.assist.result.marked, 1);
    assert.equal(stats.assist.subcall.marked, 1);
    const report = formatReport(stats);
    assert.match(report, /channel: root tool\/result \(model-facing failure feedback; historical same-protocol markers count\)/);
    assert.match(report, /channel: tool\/ptc-dispatch subcall log \(log-only observation; not model-facing feedback\)/);
    assert.match(report, /root result failure markers: 1\/2 failure\(s\) \(unmarked 1\)/);
    assert.match(report, /subcall log-only failure markers: 1\/2 failure\(s\) \(unmarked 1\)/);
    assert.equal((report.match(/root result failure markers: 1\/2 failure\(s\)/g) ?? []).length, 2);
    assert.equal((report.match(/subcall log-only failure markers: 1\/2 failure\(s\)/g) ?? []).length, 2);
    assert.match(report, /assist window: last 1h[^\n]*per-source marker counts only/);
    assert.doesNotMatch(report, /failures carrying a structured diagnostic marker/);
    assert.doesNotMatch(report, /assisted/);
    assert.ok(!report.includes('%'), 'merged percentages are not reported');
    assert.ok(!/root result failure markers: 2\/4/.test(report));
  }));

  it('keeps a subcall-only marker out of root counts and never merges it into a rate', () => withTemp(dir => {
    const t = NOW - 4 * MINUTE;
    writeLog(join(dir, 'sessions'), 'p', 's', [
      callRecord({ time: t, callId: 'root', name: 'read' }),
      resultRecord({ time: t + 1, callId: 'root', text: 'Error: root unmarked' }),
      dispatchRecord({ time: t + 2, name: 'read', text: 'Error: subcall marked', diagnostic: { category: 'usage', action: 'suggested' } }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 1);
    assert.equal(stats.scan.result.marked, 0);
    assert.equal(stats.assist.result.marked, 0);
    assert.equal(stats.scan.subcall.failures, 1);
    assert.equal(stats.scan.subcall.marked, 1);
    assert.equal(stats.assist.subcall.marked, 1);
    const report = formatReport(stats);
    assert.match(report, /root result failure markers: 0\/1 failure\(s\)/);
    assert.match(report, /subcall log-only failure markers: 1\/1 failure\(s\)/);
    assert.doesNotMatch(report, /failures carrying a structured diagnostic marker/);
    assert.doesNotMatch(report, /assisted/);
    assert.ok(!report.includes('%'));
  }));
});

describe('historical same-protocol root markers and marker position', () => {
  it('reads same-protocol root markers only from the final standalone block and counts them as root feedback', () => withTemp(dir => {
    const t = NOW - 13 * MINUTE;
    const at = step => t + step * 1000;
    const rawMarker = diag('usage', 'suggested', 'RAW-BODY-MARKER');
    writeLog(join(dir, 'sessions'), 'p', 's', [
      callRecord({ time: at(1), callId: 'v3', name: 'read' }),
      v3ResultRecord({ time: at(2), callId: 'v3', text: 'Error: historical root v3', diagnostic: { category: 'arguments', action: 'suggested' } }),
      callRecord({ time: at(3), callId: 'v4-final', name: 'edit' }),
      resultRecord({ time: at(4), callId: 'v4-final', text: 'Error: current root v4', diagnostic: { category: 'syntax', action: 'candidate' } }),
      callRecord({ time: at(5), callId: 'not-final', name: 'grep' }),
      resultRecord({ time: at(6), callId: 'not-final', content: [diagnosticBlock({ category: 'path', action: 'suggested' }), { type: 'text', text: 'Error: marker not last' }] }),
      callRecord({ time: at(7), callId: 'body-only', name: 'read' }),
      resultRecord({ time: at(8), callId: 'body-only', text: 'Error: raw text\n\n' + rawMarker }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 4);
    assert.equal(stats.scan.result.marked, 2);
    assert.equal(stats.scan.result.unmarked, 2);
    assert.equal(stats.assist.result.marked, 2);
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(group => [group.key, group.count])), {
      'marker:arguments/suggested': 1,
      'marker:syntax/candidate': 1,
      unknown: 2,
    });
    const report = formatReport(stats);
    assert.match(report, /root result failure markers: 2\/4 failure\(s\)/);
    assert.match(report, /subcall log-only failure markers: 0\/0 failure\(s\)/);
    assert.ok(!report.includes('RAW-BODY-MARKER'));
    assert.doesNotMatch(report, /failures carrying a structured diagnostic marker/);
  }));
});

describe('time-adjacent observations exclude run_code', () => {
  it('does not turn a later successful run_code call, possibly an unrelated program, into a recovery or benefit', () => withTemp(dir => {
    const t = NOW - 7 * MINUTE;
    const at = step => t + step * 1000;
    writeLog(join(dir, 'sessions'), 'p', 's', [
      callRecord({ time: at(1), callId: 'program-1', name: 'run_code', arguments: JSON.stringify({ code: 'throw new Error("first")' }) }),
      resultRecord({ time: at(2), callId: 'program-1', text: 'Error: code run failed', code: 'CODE_RUN_FAILED' }),
      callRecord({ time: at(3), callId: 'program-2', name: 'run_code', arguments: JSON.stringify({ code: 'return 1' }) }),
      resultRecord({ time: at(4), callId: 'program-2', isError: false, text: '1' }),
      callRecord({ time: at(5), callId: 'read-1', name: 'read' }),
      resultRecord({ time: at(6), callId: 'read-1', text: 'Error: read failed' }),
      callRecord({ time: at(7), callId: 'read-2', name: 'read' }),
      resultRecord({ time: at(8), callId: 'read-2', isError: false, text: 'ok' }),
      callRecord({ time: at(9), callId: 'program-3', name: 'run_code' }),
      resultRecord({ time: at(10), callId: 'program-3', text: 'Error: code run failed', code: 'CODE_RUN_FAILED' }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 3);
    assert.equal(stats.scan.result.knownToolFailures, 3);
    assert.equal(stats.scan.result.unknownToolFailures, 0);
    assert.equal(stats.scan.result.proxyEligibleFailures, 1);
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 0 });
    assert.deepEqual(stats.scan.result.tools.find(tool => tool.name === 'run_code'), {
      name: 'run_code', failures: 2, nextSucceeded: 0, nextFailed: 0, noNext: 0, proxyEligible: false,
    });
    assert.equal(stats.scan.result.tools.find(tool => tool.name === 'read').proxyEligible, true);
    assert.equal(stats.assist.result.failures, 3);
    assert.equal(stats.assist.result.proxyEligibleFailures, 1);
    assert.deepEqual(stats.assist.result.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 0 });
    const report = formatReport(stats, { verbose: true });
    assert.match(report, /time-adjacent later same-tool completion \(observation only; not recovery, repair, or benefit; run_code excluded\): 1\/1 eligible known-tool failure\(s\); next completion succeeded 1, next completion failed 0, no later eligible call 0, unknown tool 0, run_code failure\(s\) excluded 2/);
    assert.match(report, /run_code  failures=2 nextSucceeded=0 nextFailed=0 noNext=0 \(excluded from adjacency pairing\)/);
    assert.match(report, /time-adjacent observation: .*not a recovery, repair, saving, help rate, or causal evidence.*run_code is excluded because a later successful run_code call may run an unrelated program/);
    assert.ok(!report.includes('next same-tool call succeeded'));
  }));
});

describe('legacy v3 tool results', () => {
  it('reads the released v3 wrapper and keeps v4 first-class results working', () => withTemp(dir => {
    const t = NOW - 14 * MINUTE;
    const at = step => t + step * 1000;
    writeLog(join(dir, 'sessions'), 'p', 'v3', [
      callRecord({ time: at(1), callId: 'v1', name: 'read' }),
      v3ResultRecord({ time: at(2), callId: 'v1', text: 'Error: v3 read', diagnostic: { category: 'arguments', action: 'suggested' } }),
      callRecord({ time: at(3), callId: 'v2', name: 'read' }),
      v3ResultRecord({ time: at(4), callId: 'v2', isError: false, text: 'ok' }),
      callRecord({ time: at(5), callId: 'v3', name: 'edit' }),
      v3ResultRecord({ time: at(6), callId: 'v3', text: 'Error: v3 edit', code: 'ABORTED' }),
      callRecord({ time: at(7), callId: 'v4', name: 'grep' }),
      v3ResultRecord({ time: at(8), callId: 'v4', text: 'Error: raw v3\n\n' + diag('usage', 'suggested') }),
      callRecord({ time: at(9), callId: 'v5', name: 'read' }),
      v3ResultRecord({ time: at(10), callId: 'v5', isError: false, text: 'ok', diagnostic: { category: 'runtime', action: 'recovered', message: 'v3 recovery' } }),
      callRecord({ time: at(11), callId: 'v6', name: 'grep' }),
      resultRecord({ time: at(12), callId: 'v6', text: 'Error: v4 row', diagnostic: { category: 'syntax', action: 'suggested' } }),
    ]);
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 4);
    assert.equal(stats.scan.result.marked, 2);
    assert.equal(stats.scan.result.recoveries, 1);
    assert.equal(stats.scan.result.knownToolFailures, 4);
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 1, nextFailed: 1, noNext: 2 });
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(group => [group.key, group.count])), {
      'marker:arguments/suggested': 1,
      'code:ABORTED': 1,
      unknown: 1,
      'marker:syntax/suggested': 1,
    });
    assert.equal(stats.counters.malformed, 0);
  }));

  it('uses the legacy run_code envelope only when a valid v3 wrapper omits isError', () => withTemp(dir => {
    const t = NOW - 6 * MINUTE;
    const at = step => t + step * 1000;
    writeLog(join(dir, 'sessions'), 'p', 'v3-envelope', [
      callRecord({ time: at(1), callId: 'e1', name: 'read' }),
      resultRecord({
        time: at(2), callId: 'e1',
        message: {
          id: 'm1', role: 'user', source: { kind: 'tool', callId: 'e1' },
          content: [{ type: 'tool-result', toolCallId: 'e1', content: [{ type: 'text', text: 'Error: code run failed (exception): older row' }] }],
        },
      }),
      callRecord({ time: at(3), callId: 'e2', name: 'read' }),
      v3ResultRecord({ time: at(4), callId: 'e2', isError: false, text: 'ok' }),
    ]);
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 1);
    assert.equal(stats.scan.result.knownToolFailures, 1);
    assert.equal(stats.scan.result.proxy.nextSucceeded, 1);
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(group => [group.key, group.count])), { unknown: 1 });
    assert.equal(stats.counters.malformed, 0);
  }));
});

describe('malformed and unknown result shapes', () => {
  it('never guesses a success, recovery, or pairing from malformed or unknown results', () => withTemp(dir => {
    const t = NOW - 12 * MINUTE;
    const at = step => t + step * 1000;
    const rawText = { type: 'text', text: 'Error: malformed' };
    const malformedRecoveredBlock = diagnosticBlock({ category: 'runtime', action: 'recovered', message: 'MALFORMED-RECOVERED' });
    const record = (step, message) => resultRecord({ time: at(step), message });
    writeLog(join(dir, 'sessions'), 'p', 's', [
      // A valid failure leaves a pending read failure that malformed results must not resolve.
      callRecord({ time: at(1), callId: 'c1', name: 'read' }),
      v3ResultRecord({ time: at(2), callId: 'c1', text: 'Error: valid', diagnostic: { category: 'arguments', action: 'suggested' } }),
      // v3 wrapper source.callId does not match its toolCallId.
      record(3, { id: 'm1', role: 'user', source: { kind: 'tool', callId: 'other' }, content: [{ type: 'tool-result', toolCallId: 'c1', content: [rawText, malformedRecoveredBlock], isError: false }] }),
      // v3 wrapper has no tool source.
      record(4, { id: 'm2', role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [rawText], isError: false }] }),
      // v3 message content has more than one block.
      record(5, { id: 'm3', role: 'user', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'tool-result', toolCallId: 'c1', content: [rawText], isError: false }, rawText] }),
      // A v4 message must not carry a retired nested tool-result wrapper.
      record(6, { id: 'm4', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'tool-result', toolCallId: 'c1', content: [rawText], isError: false }], isError: false }),
      // A direct message with no content array and no isError cannot be classified.
      record(7, { id: 'm5', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: 'not-an-array' }),
      // An unknown role is malformed.
      record(8, { id: 'm6', role: 'assistant', content: [rawText], isError: false }),
      // Non-boolean isError on an otherwise valid direct message is malformed.
      record(9, { id: 'm7', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [rawText], isError: 'false' }),
      // Non-boolean isError inside a v3 wrapper is malformed, not a marked failure.
      record(10, { id: 'm8', role: 'user', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'tool-result', toolCallId: 'c1', content: [rawText], isError: 'yes' }] }),
      // A missing isError without any recognized call identity cannot be classified.
      record(11, { id: 'm9', role: 'tool', content: [rawText] }),
      // A real v3 success follow-up resolves the pending failure, proving the malformed
      // rows above were skipped rather than counted as successes.
      callRecord({ time: at(12), callId: 'c2', name: 'read' }),
      v3ResultRecord({ time: at(13), callId: 'c2', isError: false, text: 'ok', diagnostic: { category: 'runtime', action: 'recovered', message: 'VALID-RECOVERED' } }),
    ]);
    const stats = scan(dir, { assistHours: 1 });
    assert.equal(stats.scan.result.failures, 1);
    assert.equal(stats.scan.result.marked, 1);
    assert.equal(stats.scan.result.recoveries, 1);
    assert.equal(stats.scan.result.knownToolFailures, 1);
    assert.equal(stats.scan.result.unknownToolFailures, 0);
    assert.deepEqual(stats.scan.result.proxy, { nextSucceeded: 1, nextFailed: 0, noNext: 0 });
    assert.deepEqual(Object.fromEntries(stats.scan.result.groups.map(group => [group.key, group.count])), { 'marker:arguments/suggested': 1 });
    assert.equal(stats.counters.malformed, 9);
    assert.equal(stats.counters.parsed, 13);
    assert.equal(stats.assist.result.failures, 1);
    assert.equal(stats.assist.result.recoveries, 1);
    const report = formatReport(stats);
    assert.ok(!report.includes('MALFORMED-RECOVERED'));
    assert.ok(!report.includes('VALID-RECOVERED'));
  }));
});

describe('repeat semantics', () => {
  it('counts repeats only within a known group and never for unknown or overflow buckets', () => withTemp(dir => {
    const t = NOW - 7 * MINUTE;
    writeLog(join(dir, 'sessions'), 'p', 's', [
      resultRecord({ time: t, callId: 'a', text: 'Error: one', code: 'ABORTED' }),
      resultRecord({ time: t + 1, callId: 'b', text: 'Error: two', code: 'ABORTED' }),
      resultRecord({ time: t + 2, callId: 'c', text: 'Error: three' }),
      resultRecord({ time: t + 3, callId: 'd', text: 'Error: four' }),
    ]);
    const stats = scan(dir);
    assert.equal(stats.scan.result.failures, 4);
    assert.equal(stats.scan.result.distinctGroups, 2);
    assert.equal(stats.scan.result.repeats, 1);
    assert.deepEqual(stats.scan.result.groups.map(group => [group.key, group.count, group.repeats]), [
      ['code:ABORTED', 2, 1],
      ['unknown', 2, 0],
    ]);
    const report = formatReport(stats);
    assert.match(report, /result: 4 failure\(s\), 2 group\(s\), 1 repeat\(s\) \(same-group only\)/);
    assert.match(report, /code:ABORTED\s+2 \(same-group repeat 1\)/);
    assert.ok(!/unknown\s+2 \(same-group repeat/.test(report));
    assert.match(report, /repeats: same-group repeats only; the unknown bucket and the overflow other bucket never count as repeats, and repeats do not establish retries or a shared root cause/);
  }));
});
describe('parseArgs', () => {
  it('keeps the historical flags and their defaults', () => {
    assert.deepEqual(parseArgs([]), { verbose: false, sinceDays: undefined, assistHours: undefined, init: false, help: false });
    assert.deepEqual(parseArgs(['--since', '7', '--assist', '24', '--verbose']), { verbose: true, sinceDays: 7, assistHours: 24, init: false, help: false });
    assert.deepEqual(parseArgs(['--assist']), { verbose: false, sinceDays: undefined, assistHours: 24, init: false, help: false });
    assert.equal(parseArgs(['--since', '0']).sinceDays, 0);
    assert.equal(parseArgs(['--help']).help, true);
    assert.equal(parseArgs(['--init']).init, true);
  });

  it('rejects invalid or unknown options', () => {
    for (const argv of [['--since'], ['--since', 'nope'], ['--since', '-1'], ['--assist', '0'], ['--assist', 'x'], ['--assist', '--verbose'], ['--unknown']]) {
      assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
    }
  });
});

describe('CLI', () => {
  it('runs read-only against DSH_HOME and leaves the fixture tree untouched', () => withTemp(dir => {
    const home = join(dir, 'home');
    const root = join(home, 'sessions');
    const t = Date.now() - 5 * MINUTE;
    writeLog(root, 'project-cli', 'session-cli', [
      callRecord({ time: t, callId: 'c1', name: 'read', arguments: '{"path":"CLI-SECRET"}' }),
      resultRecord({ time: t + 1, callId: 'c1', text: 'Error: CLI-SECRET', diagnostic: { category: 'arguments', action: 'suggested' } }),
      dispatchRecord({ time: t + 2, name: 'read', text: 'Error: inner CLI-SECRET' }),
    ]);
    const before = snapshotTree(dir);
    const run = spawnSync(process.execPath, [SCANNER], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /PTC failure scan \(read-only\)/);
    assert.match(run.stdout, /result: 1 failure\(s\), 1 group\(s\), 0 repeat\(s\)/);
    assert.match(run.stdout, /subcall: 1 failure\(s\)/);
    assert.match(run.stdout, /marker:arguments\/suggested/);
    assert.ok(!run.stdout.includes('CLI-SECRET'));
    assert.ok(!run.stdout.includes('session-cli'));
    assert.ok(!run.stdout.includes('project-cli'));
    assert.equal(snapshotTree(dir), before, 'scanner wrote into the fixture tree');
    const flags = spawnSync(process.execPath, [SCANNER, '--since', '7', '--assist', '24', '--verbose'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
    assert.equal(flags.status, 0, flags.stderr);
    assert.match(flags.stdout, /window: last 7 day\(s\)/);
    assert.match(flags.stdout, /assist window: last 24h/);
    assert.match(flags.stdout, /root result failure markers: 1\/1 failure\(s\)/);
    assert.match(flags.stdout, /subcall log-only failure markers: 0\/1 failure\(s\)/);
    assert.doesNotMatch(flags.stdout, /failures carrying a structured diagnostic marker/);
    assert.doesNotMatch(flags.stdout, /assistance denominator/);
    assert.ok(!flags.stdout.includes('%'));
    assert.match(flags.stdout, /tool detail \(result\):/);
    assert.match(flags.stdout, /baseline: tools\/ptc-error-baseline\.json is not read or written/);
    assert.ok(!flags.stdout.includes('CLI-SECRET'));
  }));

  it('prints migration guidance for --init without scanning or writing', () => withTemp(dir => {
    const emptyHome = join(dir, 'no-such-home');
    const run = spawnSync(process.execPath, [SCANNER, '--init'], { env: { ...process.env, DSH_HOME: emptyHome }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), migrationMessage());
    assert.match(run.stdout, /read-only and did not scan or write/);
    assert.match(run.stdout, /left untouched/);
    assert.match(run.stdout, /no baseline is needed/);
    assert.equal(existsSync(emptyHome), false);
    assert.equal(existsSync(join(dir, 'tools')), false);
  }));

  it('prints usage and rejects invalid options and a missing session directory', () => withTemp(dir => {
    const missing = join(dir, 'no-sessions');
    const env = { ...process.env, DSH_HOME: missing };
    const help = spawnSync(process.execPath, [SCANNER, '--help'], { env, encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node tools\/scan-ptc-errors\.mjs/);
    const badSince = spawnSync(process.execPath, [SCANNER, '--since', 'nope'], { env, encoding: 'utf8' });
    assert.equal(badSince.status, 2);
    assert.match(badSince.stderr, /--since needs a number of days/);
    const badAssist = spawnSync(process.execPath, [SCANNER, '--assist', '0'], { env, encoding: 'utf8' });
    assert.equal(badAssist.status, 2);
    assert.match(badAssist.stderr, /--assist needs a number of hours/);
    const unknown = spawnSync(process.execPath, [SCANNER, '--wat'], { env, encoding: 'utf8' });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown option/);
    const noSessions = spawnSync(process.execPath, [SCANNER], { env, encoding: 'utf8' });
    assert.equal(noSessions.status, 2);
    assert.match(noSessions.stderr, /no session directory at/);
    assert.equal(existsSync(missing), false);
  }));

  it('never reads or writes a legacy baseline in an isolated copy', () => withTemp(dir => {
    const copy = join(dir, 'plugin');
    mkdirSync(join(copy, 'tools'), { recursive: true });
    mkdirSync(join(copy, 'lib'), { recursive: true });
    cpSync(SCANNER, join(copy, 'tools', 'scan-ptc-errors.mjs'));
    cpSync(DIAGNOSTICS, join(copy, 'lib', 'diagnostics.js'));
    const baseline = join(copy, 'tools', 'ptc-error-baseline.json');
    const baselineBytes = JSON.stringify({ version: 1, signatures: { 'result | secret': { count: 9, status: 'handled', note: 'old' } } }, null, 2) + '\n';
    writeFileSync(baseline, baselineBytes);
    const home = join(dir, 'home');
    writeLog(join(home, 'sessions'), 'p', 's', [resultRecord({ time: Date.now() - MINUTE, callId: 'c1', text: 'Error: plain' })]);
    const copied = join(copy, 'tools', 'scan-ptc-errors.mjs');
    for (const args of [[], ['--verbose'], ['--init']]) {
      const run = spawnSync(process.execPath, [copied, ...args], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(readFileSync(baseline, 'utf8'), baselineBytes);
      assert.equal(existsSync(baseline + '.tmp'), false);
    }
    assert.deepEqual(readdirSync(join(copy, 'tools')).sort(), ['ptc-error-baseline.json', 'scan-ptc-errors.mjs']);
    rmSync(baseline);
    const run = spawnSync(process.execPath, [copied], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(existsSync(baseline), false);
  }));
});
