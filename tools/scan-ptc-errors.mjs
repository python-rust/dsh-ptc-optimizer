#!/usr/bin/env node
/**
 * Read-only scan of local DSH session logs for tool failures.
 *
 * Failures are grouped into low-cardinality buckets: a structured diagnostic marker,
 * a host error code, or one unknown bucket. Root results and PTC subcalls are kept
 * apart, events are filtered by the window of their own `time`, and the scanner never
 * prints raw failure text, arguments, or session names. It writes no files and leaves
 * the legacy tools/ptc-error-baseline.json untouched (it is neither read nor written).
 * Markers count only when the plugin appended them as the final standalone text block;
 * marker-looking text inside raw tool output or a nested forwarded error is ignored.
 * Historical v3 wrapped tool results are read alongside v4 first-class messages, and
 * malformed or unknown result rows are skipped rather than guessed as successes.
 * Root `tool/result` rows are the model-facing feedback channel; PTC subcall rows
 * (`tool/ptc-dispatch`) are log-only observations. Marker counts are reported per
 * source and never combined into one help or benefit rate. A later same-tool completion
 * is only a time-adjacent observation; `run_code` is excluded because a later successful
 * call may run an unrelated program. Same-protocol historical root markers remain
 * readable from the final standalone block without inferring a plugin version.
 *
 * Usage:
 *   node tools/scan-ptc-errors.mjs             # all recorded events
 *   node tools/scan-ptc-errors.mjs --since 7   # events within the last 7 days
 *   node tools/scan-ptc-errors.mjs --assist 24 # per-source marker counts over 24 hours
 *   node tools/scan-ptc-errors.mjs --verbose   # tool-level adjacency detail and skipped counters
 *   node tools/scan-ptc-errors.mjs --init      # print migration guidance only; never writes
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { parseDiagnosticBlock } from '../lib/diagnostics.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** Bound on distinct aggregate groups per source, so arbitrary host codes cannot grow memory. */
const MAX_GROUPS = 48;
/** Bound on tracked tool names per source for time-adjacent completion observations. */
const MAX_TOOLS = 64;
/** Bound on in-flight callId to tool mappings kept while streaming one log. */
const MAX_CALLS = 1024;

const OTHER = 'other';
const UNKNOWN = 'unknown';
/** Identifier-like tool names only: no path separators, leading dots/dashes, or parent segments. */
const SAFE_TOOL = /^[A-Za-z_][A-Za-z0-9_.-]{0,47}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,47}$/;
/** Canonical generation log names used by DSH: session.jsonl or session.vN.jsonl, optionally .zstd. */
const CANONICAL_LOG = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/;
const TOOL_TYPE = /"type":\s*"tool\//;
/** A later run_code invocation is a new program, not an observation of the earlier failure. */
const UNPAIRED_TOOL = 'run_code';

export const USAGE = [
  'Usage: node tools/scan-ptc-errors.mjs [--since <days>] [--assist [hours]] [--verbose]',
  '',
  'Read-only scan of local DSH session logs. Groups tool failures into structured',
  'diagnostic markers, host error codes, or one unknown bucket. No files are written.',
  'Root tool/result markers (model-facing feedback) and subcall log-only markers are',
  'reported separately; no combined help rate is computed. A later same-tool completion',
  'is only a time-adjacent observation, never a recovery or benefit; run_code is not paired.',
  '',
  'Options:',
  '  --since <days>     count only events whose time is within the last <days> days',
  '                     (default: all recorded events up to now)',
  '  --assist [hours]   also show per-source failure marker counts for the last <hours>',
  '                     hours (default 24); root result markers and subcall log-only',
  '                     markers stay separate and are never combined into one rate',
  '  --verbose          include tool-level adjacency detail and skipped-record counters',
  '  --init             removed: print migration guidance, do not scan or write',
  '  --help             print this help',
].join('\n');

/** A command-line argument error; the CLI prints the message and usage and exits 2. */
export class UsageError extends Error {}

/**
 * Parse command-line options. Accepts the historical --since/--assist/--verbose flags.
 * @param {string[]} argv - arguments after the script name.
 * @returns {{ verbose: boolean, sinceDays: number | undefined, assistHours: number | undefined, init: boolean, help: boolean }}
 */
export function parseArgs(argv) {
  const options = { verbose: false, sinceDays: undefined, assistHours: undefined, init: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--verbose') options.verbose = true;
    else if (arg === '--init') options.init = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--since') {
      const raw = argv[index + 1];
      const days = Number(raw);
      if (raw === undefined || !Number.isFinite(days) || days < 0) {
        throw new UsageError('--since needs a number of days, for example: --since 7');
      }
      options.sinceDays = days;
      index += 1;
    } else if (arg === '--assist') {
      const raw = argv[index + 1];
      if (raw === undefined) {
        options.assistHours = 24;
      } else {
        const hours = Number(raw);
        if (!Number.isFinite(hours) || hours <= 0) {
          throw new UsageError('--assist needs a number of hours, for example: --assist 24');
        }
        options.assistHours = hours;
        index += 1;
      }
    } else {
      throw new UsageError('unknown option; see --help');
    }
  }
  return options;
}

/** @param {NodeJS.ProcessEnv} env @returns {string} the sessions directory under DSH_HOME or ~/.dsh. */
export function defaultSessionsDir(env = process.env) {
  return join(env.DSH_HOME || join(homedir(), '.dsh'), 'sessions');
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {string | undefined} a bounded, safe tool name. */
function safeToolName(value) {
  return typeof value === 'string' && SAFE_TOOL.test(value) && !value.includes('..') ? value : undefined;
}

/** @param {unknown} info @returns {string | undefined} a bounded host error code. */
function hostErrorCode(info) {
  if (!isRecord(info)) return undefined;
  const code = info.code;
  return typeof code === 'string' && SAFE_CODE.test(code) ? code : undefined;
}

/** @param {unknown} content @returns {string} the text blocks of a result, joined by newlines. */
function textOf(content) {
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      text += (text === '' ? '' : '\n') + block.text;
    }
  }
  return text;
}

/** Accumulator for one source (result or subcall) in one time window. */
function createSourceState() {
  return { failures: 0, marked: 0, recoveries: 0, groups: new Map(), groupOverflow: 0, tools: new Map(), toolOverflow: 0, unknownTool: 0 };
}

function createWindowState() {
  return { result: createSourceState(), subcall: createSourceState() };
}

/** Add one failure to a group, folding new keys beyond the cap into the `other` bucket. */
function addGroup(state, key) {
  const current = state.groups.get(key);
  if (current !== undefined) { state.groups.set(key, current + 1); return; }
  if (state.groups.size >= MAX_GROUPS) {
    state.groupOverflow += 1;
    state.groups.set(OTHER, (state.groups.get(OTHER) ?? 0) + 1);
    return;
  }
  if (!state.groups.has(OTHER) && state.groups.size >= MAX_GROUPS - 1) {
    // Keep one slot for the overflow bucket so distinct keys never exceed the bound.
    state.groupOverflow += 1;
    state.groups.set(OTHER, 1);
    return;
  }
  state.groups.set(key, 1);
}

function addFailure(state, marker, code, tool) {
  state.failures += 1;
  // Count valid markers independently of group folding so per-source marker counts stay accurate.
  if (marker !== undefined) state.marked += 1;
  const key = marker !== undefined
    ? 'marker:' + marker.category + '/' + marker.action
    : code !== undefined ? 'code:' + code : UNKNOWN;
  addGroup(state, key);
  if (tool === undefined) { state.unknownTool += 1; return; }
  let entry = state.tools.get(tool);
  if (entry === undefined) {
    if (state.tools.size >= MAX_TOOLS) {
      state.toolOverflow += 1;
      state.unknownTool += 1;
      return;
    }
    entry = { failures: 0, nextSucceeded: 0, nextFailed: 0, pending: false };
    state.tools.set(tool, entry);
  }
  entry.failures += 1;
  // Only the immediately following completion of the same tool decides this failure's
  // time-adjacent observation. run_code is deliberately never paired: its next successful
  // call may be an unrelated program, so it must not be shown as a recovery or benefit.
  if (tool === UNPAIRED_TOOL) return;
  if (entry.pending) entry.nextFailed += 1;
  entry.pending = true;
}

function addSuccess(state, tool) {
  if (tool === undefined || tool === UNPAIRED_TOOL) return;
  const entry = state.tools.get(tool);
  if (entry !== undefined && entry.pending) {
    entry.nextSucceeded += 1;
    entry.pending = false;
  }
}

function finalizeSource(state) {
  const groups = [...state.groups.entries()]
    // The unknown bucket and the overflow `other` bucket merge unrelated failures, so
    // only known groups can report same-group repeats.
    .map(([key, count]) => ({
      key,
      count,
      repeats: key === UNKNOWN || key === OTHER ? 0 : count - 1,
    }))
    .sort((left, right) => right.count - left.count || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const tools = [...state.tools.entries()]
    .map(([name, entry]) => {
      const proxyEligible = name !== UNPAIRED_TOOL;
      return {
        name,
        failures: entry.failures,
        nextSucceeded: proxyEligible ? entry.nextSucceeded : 0,
        nextFailed: proxyEligible ? entry.nextFailed : 0,
        noNext: proxyEligible ? entry.failures - entry.nextSucceeded - entry.nextFailed : 0,
        proxyEligible,
      };
    })
    .sort((left, right) => right.failures - left.failures || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const marked = state.marked;
  const knownToolFailures = tools.reduce((sum, tool) => sum + tool.failures, 0);
  const proxyEligibleFailures = tools.reduce((sum, tool) => sum + (tool.proxyEligible ? tool.failures : 0), 0);
  const nextSucceeded = tools.reduce((sum, tool) => sum + tool.nextSucceeded, 0);
  const nextFailed = tools.reduce((sum, tool) => sum + tool.nextFailed, 0);
  const noNext = tools.reduce((sum, tool) => sum + tool.noNext, 0);
  const repeats = groups.reduce((sum, group) => sum + group.repeats, 0);
  return {
    failures: state.failures,
    distinctGroups: state.groups.size,
    repeats,
    marked,
    unmarked: state.failures - marked,
    recoveries: state.recoveries,
    groups,
    groupOverflow: state.groupOverflow,
    tools,
    knownToolFailures,
    proxyEligibleFailures,
    unknownToolFailures: state.unknownTool,
    toolOverflow: state.toolOverflow,
    proxy: { nextSucceeded, nextFailed, noNext },
  };
}

/**
 * Select the one log file to scan for a session directory: the numerically highest
 * canonical generation (v0 for session.jsonl), preferring plain over zstd on a tie.
 * Noncanonical legacy names fall back to the most recently modified log-like file.
 * @param {string} dir - the session directory.
 * @param {import('node:fs').Dirent[]} entries - directory entries.
 * @returns {string | undefined} the selected file name.
 */
function selectLogFile(dir, entries) {
  let best;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.includes('.jsonl')) continue;
    const match = CANONICAL_LOG.exec(entry.name);
    if (match === null) continue;
    const version = match[1] === undefined ? 0 : Number(match[1]);
    const zstd = match[2] !== undefined;
    if (best === undefined || version > best.version || (version === best.version && best.zstd && !zstd)) {
      best = { name: entry.name, version, zstd };
    }
  }
  if (best !== undefined) return best.name;
  let fallback;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.includes('.jsonl') || entry.name.endsWith('.tmp')) continue;
    let modified = 0;
    try { modified = statSync(join(dir, entry.name)).mtimeMs; } catch { continue; }
    if (fallback === undefined || modified > fallback.modified) fallback = { name: entry.name, modified };
  }
  return fallback?.name;
}

/**
 * Collect the non-empty call ids named by one result. Any disagreement between
 * present ids is a conflict: return no usable id so the result stays unattributed
 * rather than pairing with the wrong call.
 * @param {unknown[]} values
 * @returns {{ id: string | undefined, ids: string[], conflict: boolean }}
 */
function collectCallIdentity(values) {
  const ids = new Set();
  let conflict = false;
  for (const value of values) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    if (ids.size > 0 && !ids.has(value)) conflict = true;
    ids.add(value);
  }
  const list = [...ids];
  return { id: conflict || list.length !== 1 ? undefined : list[0], ids: list, conflict };
}

/**
 * Identity fields of a first-class v4 or legacy direct result message.
 * @param {Record<string, unknown>} message
 */
function resultCallIdentity(message) {
  return collectCallIdentity([
    message.toolCallId,
    isRecord(message.source) && message.source.kind === 'tool' ? message.source.callId : undefined,
    message.callId,
  ]);
}

/**
 * Read a released v3 tool result wrapper. This mirrors the host v3-to-v4 lifter:
 * role `user`, a tool source whose callId matches the single `tool-result` wrapper,
 * and the wrapper's own content array. Any malformed wrapper returns null so the
 * record is counted as malformed instead of being guessed as a success.
 * @param {Record<string, unknown>} message
 * @returns {{ content: unknown, failed: boolean, identity: { id: string | undefined, ids: string[], conflict: boolean }, body: string } | null}
 */
function readV3Result(message) {
  const source = message.source;
  if (!isRecord(source) || source.kind !== 'tool') return null;
  const callId = source.callId;
  if (typeof callId !== 'string' || callId.trim() === '') return null;
  const content = message.content;
  if (!Array.isArray(content) || content.length !== 1) return null;
  const wrapper = content[0];
  if (!isRecord(wrapper) || wrapper.type !== 'tool-result') return null;
  if (typeof wrapper.toolCallId !== 'string' || wrapper.toolCallId !== callId) return null;
  if (!Array.isArray(wrapper.content)) return null;
  if (wrapper.content.some(block => isRecord(block) && block.type === 'tool-result')) return null;
  if (wrapper.isError !== undefined && typeof wrapper.isError !== 'boolean') return null;
  const body = textOf(wrapper.content);
  return {
    content: wrapper.content,
    failed: wrapper.isError === true
      || (wrapper.isError === undefined && body.startsWith('Error: code run failed')),
    identity: collectCallIdentity([wrapper.toolCallId, message.toolCallId, message.callId]),
    body,
  };
}

/**
 * Read a first-class v4 tool-role message or a legacy direct result message. Unknown
 * roles, non-boolean isError values, retired nested wrappers, and unclassifiable
 * records return null (malformed) instead of being guessed as successes. An explicit
 * boolean isError still classifies legacy records whose content is not an array, while
 * a missing isError needs a recognized call identity to use the legacy text fallback.
 * @param {Record<string, unknown>} message
 * @returns {{ content: unknown, failed: boolean, identity: { id: string | undefined, ids: string[], conflict: boolean }, body: string } | null}
 */
function readDirectResult(message) {
  if (message.role !== undefined && message.role !== 'tool') return null;
  if (message.isError !== undefined && typeof message.isError !== 'boolean') return null;
  const content = message.content;
  if (Array.isArray(content)) {
    if (content.some(block => isRecord(block) && block.type === 'tool-result')) return null;
  } else if (message.isError === undefined) {
    return null;
  }
  const body = textOf(content);
  const identity = resultCallIdentity(message);
  if (message.isError === undefined && identity.ids.length === 0) return null;
  return {
    content,
    failed: message.isError === true
      || (message.isError === undefined && body.startsWith('Error: code run failed')),
    identity,
    body,
  };
}

/** Read one tool/result message from either the current v4 shape or the retired v3 wrapper. */
function readResultMessage(message) {
  return message.role === 'user' ? readV3Result(message) : readDirectResult(message);
}

function routeCompletion(event, context) {
  const inScan = event.time >= context.scanCutoff && event.time <= context.now;
  const inAssist = context.assist !== null && event.time >= context.assistCutoff && event.time <= context.now;
  if (!inScan && !inAssist) return;
  // Only the plugin-appended final standalone text block counts. Marker-looking text
  // in raw tool output or a nested error forwarded as one body must not count as a marker.
  const marker = parseDiagnosticBlock(event.content);
  // A failure never counts as recovered, even if its text carries a recovered marker.
  const failureMarker = event.failed && marker !== undefined && marker.action !== 'recovered' ? marker : undefined;
  const recovery = !event.failed && marker !== undefined && marker.category === 'runtime' && marker.action === 'recovered';
  if (inScan) applyCompletion(context.scan[event.source], event, failureMarker, recovery);
  if (inAssist) applyCompletion(context.assist[event.source], event, failureMarker, recovery);
}

function applyCompletion(state, event, marker, recovery) {
  if (event.failed) addFailure(state, marker, event.code, event.tool);
  else {
    if (recovery) state.recoveries += 1;
    addSuccess(state, event.tool);
  }
}

/**
 * End one session log's contribution to time-adjacent observations. A pending failure must
 * not be resolved by a same-named tool call from a different session log or time window.
 */
function finishLog(context) {
  for (const window of [context.scan, context.assist]) {
    if (window === null) continue;
    for (const state of [window.result, window.subcall]) {
      for (const entry of state.tools.values()) entry.pending = false;
    }
  }
}

/** Stream one JSONL or zstd-compressed JSONL log; never prints or retains record contents. */
function scanFile(file, context) {
  const { counters } = context;
  let raw;
  try { raw = readFileSync(file); } catch { counters.filesSkipped += 1; return; }
  let text;
  try {
    text = file.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
  } catch { counters.filesSkipped += 1; return; }
  counters.filesRead += 1;
  const calls = new Map();
  // Walk line boundaries with indexOf instead of split(), so one large log does not
  // duplicate its whole body into an array of line strings.
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(start, end);
    start = newline === -1 ? text.length : newline + 1;
    if (!TOOL_TYPE.test(line)) continue;
    let record;
    try { record = JSON.parse(line); } catch { counters.malformed += 1; continue; }
    counters.parsed += 1;
    if (!isRecord(record)) { counters.malformed += 1; continue; }
    if (record.type === 'tool/call') {
      const data = record.data;
      if (!isRecord(data)) { counters.malformed += 1; continue; }
      const callId = data.callId;
      if (typeof callId !== 'string' || callId === '') { counters.malformed += 1; continue; }
      const tool = safeToolName(data.name);
      // Only a paired call may name a result; calls without a safe name or beyond the
      // bound simply leave their results unattributed (unknown tool).
      if (tool === undefined || (calls.size >= MAX_CALLS && !calls.has(callId))) continue;
      calls.set(callId, tool);
      continue;
    }
    if (record.type !== 'tool/result' && record.type !== 'tool/ptc-dispatch') {
      counters.ignored += 1;
      continue;
    }
    const time = record.time;
    if (typeof time !== 'number' || !Number.isFinite(time)) { counters.malformed += 1; continue; }
    const data = record.data;
    if (!isRecord(data)) { counters.malformed += 1; continue; }
    if (record.type === 'tool/result') {
      const message = data.message;
      if (!isRecord(message)) { counters.malformed += 1; continue; }
      const result = readResultMessage(message);
      if (result === null) { counters.malformed += 1; continue; }
      const tool = result.identity.id === undefined ? undefined : calls.get(result.identity.id);
      // Drop every id this result named, including conflicting ones, so a stale call
      // mapping cannot be paired with a later result.
      for (const id of result.identity.ids) calls.delete(id);
      routeCompletion({
        source: 'result', failed: result.failed, tool, content: result.content, code: hostErrorCode(data.error), time,
      }, context);
      continue;
    }
    if (data.isError !== true && data.isError !== false) { counters.malformed += 1; continue; }
    routeCompletion({
      source: 'subcall',
      failed: data.isError === true,
      tool: safeToolName(data.name),
      content: data.content,
      code: hostErrorCode(data.error),
      time,
    }, context);
  }
}

/**
 * Scan all projects/sessions under sessionsDir and return structured statistics.
 * @param {{ sessionsDir?: string, now?: number, sinceDays?: number, assistHours?: number }} [options]
 * @returns {object} finalized statistics.
 */
export function scanSessions(options = {}) {
  const { sinceDays, assistHours } = options;
  const now = options.now ?? Date.now();
  const root = options.sessionsDir ?? defaultSessionsDir();
  let projects;
  try { projects = readdirSync(root, { withFileTypes: true }); } catch {
    throw new Error('no session directory at ' + root + '; set DSH_HOME if this install keeps its sessions elsewhere');
  }
  const scanCutoff = sinceDays === undefined ? -Infinity : now - sinceDays * DAY_MS;
  const assistCutoff = assistHours === undefined ? null : now - assistHours * HOUR_MS;
  const scan = createWindowState();
  const assist = assistCutoff === null ? null : createWindowState();
  const counters = { filesRead: 0, filesSkipped: 0, dirsSkipped: 0, parsed: 0, malformed: 0, ignored: 0 };
  const context = { counters, scan, assist, scanCutoff, assistCutoff, now };
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectPath = join(root, project.name);
    let sessions;
    try { sessions = readdirSync(projectPath, { withFileTypes: true }); } catch { counters.dirsSkipped += 1; continue; }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const sessionPath = join(projectPath, session.name);
      let entries;
      try { entries = readdirSync(sessionPath, { withFileTypes: true }); } catch { counters.dirsSkipped += 1; continue; }
      const name = selectLogFile(sessionPath, entries);
      if (name !== undefined) {
        scanFile(join(sessionPath, name), context);
        finishLog(context);
      }
    }
  }
  return {
    now,
    sinceDays,
    assistHours,
    scanCutoff: sinceDays === undefined ? null : scanCutoff,
    assistCutoff,
    counters,
    scan: { result: finalizeSource(scan.result), subcall: finalizeSource(scan.subcall) },
    assist: assist === null ? null : { result: finalizeSource(assist.result), subcall: finalizeSource(assist.subcall) },
  };
}

function formatSource(label, source, verbose) {
  const root = label === 'result';
  const out = [];
  if (source.failures === 0) {
    out.push(label + ': no failures');
  } else {
    out.push(label + ': ' + source.failures + ' failure(s), ' + source.distinctGroups + ' group(s), ' + source.repeats + ' repeat(s) (same-group only)');
  }
  out.push(root
    ? '  channel: root tool/result (model-facing failure feedback; historical same-protocol markers count)'
    : '  channel: tool/ptc-dispatch subcall log (log-only observation; not model-facing feedback)');
  // Root result markers and subcall log-only markers are deliberately never combined:
  // a subcall marker is a log observation and does not establish that the model saw it.
  out.push('  ' + (root ? 'root result failure markers: ' : 'subcall log-only failure markers: ')
    + source.marked + '/' + source.failures + ' failure(s) (unmarked ' + source.unmarked
    + '); descriptive only, never a success, help, or benefit rate');
  if (source.failures > 0) {
    const width = Math.max(5, ...source.groups.map(group => group.key.length));
    for (const group of source.groups) {
      out.push('  ' + group.key.padEnd(width) + '  ' + group.count + (group.repeats > 0 ? ' (same-group repeat ' + group.repeats + ')' : ''));
    }
    // Older finalized statistics objects do not have the additive eligibility fields.
    const eligibleFailures = typeof source.proxyEligibleFailures === 'number'
      ? source.proxyEligibleFailures
      : source.knownToolFailures;
    const unpaired = source.knownToolFailures - eligibleFailures;
    out.push('  time-adjacent later same-tool completion (observation only; not recovery, repair, or benefit; run_code excluded): '
      + source.proxy.nextSucceeded + '/' + eligibleFailures + ' eligible known-tool failure(s); '
      + 'next completion succeeded ' + source.proxy.nextSucceeded + ', next completion failed ' + source.proxy.nextFailed
      + ', no later eligible call ' + source.proxy.noNext + ', unknown tool ' + source.unknownToolFailures
      + (unpaired > 0 ? ', run_code failure(s) excluded ' + unpaired : ''));
    if (verbose) {
      if (source.tools.length === 0) out.push('  tool detail (' + label + '): none');
      else {
        out.push('  tool detail (' + label + '):');
        for (const tool of source.tools) {
          out.push('    ' + tool.name + '  failures=' + tool.failures + ' nextSucceeded=' + tool.nextSucceeded
            + ' nextFailed=' + tool.nextFailed + ' noNext=' + tool.noNext
            + (tool.proxyEligible === false ? ' (excluded from adjacency pairing)' : ''));
        }
      }
    }
  }
  out.push('  recovered markers on successful calls: ' + source.recoveries + ' (counted separately per source; not counted as failures; excluded from failure-marker counts and denominators)');
  return out;
}

/** Format finalized statistics as a plain-text report (deterministic key ordering). */
export function formatReport(stats, options = {}) {
  const verbose = options.verbose === true;
  const iso = ms => new Date(ms).toISOString();
  const counters = stats.counters;
  const out = [];
  out.push('PTC failure scan (read-only)');
  out.push('logs: ' + counters.filesRead + ' read, ' + counters.filesSkipped + ' skipped, ' + counters.dirsSkipped
    + ' unreadable; records: ' + counters.parsed + ' parsed, ' + counters.malformed + ' malformed, ' + counters.ignored + ' ignored');
  out.push(stats.scanCutoff === null
    ? 'window: all events with time <= ' + iso(stats.now)
    : 'window: last ' + stats.sinceDays + ' day(s), event time >= ' + iso(stats.scanCutoff) + ' and <= ' + iso(stats.now));
  out.push('source split: tool/result rows are root feedback (model-facing; historical same-protocol markers count); tool/ptc-dispatch rows are subcall log-only observations; counts are never combined into one rate');
  out.push('');
  out.push(...formatSource('result', stats.scan.result, verbose));
  out.push('');
  out.push(...formatSource('subcall', stats.scan.subcall, verbose));
  if (stats.assist !== null) {
    out.push('');
    out.push('assist window: last ' + stats.assistHours + 'h, event time >= ' + iso(stats.assistCutoff) + ' and <= ' + iso(stats.now) + '; per-source marker counts only');
    out.push(...formatSource('result', stats.assist.result, verbose));
    out.push(...formatSource('subcall', stats.assist.subcall, verbose));
  }
  out.push('');
  out.push('markers: suggested = advice, candidate = validated shadow candidate not executed, recovered = runtime recovery on a successful call; marker counts are descriptive and not a success, help, or benefit rate');
  out.push('repeats: same-group repeats only; the unknown bucket and the overflow other bucket never count as repeats, and repeats do not establish retries or a shared root cause');
  out.push('time-adjacent observation: a later completion of the same non-run_code tool in the same source and session log; it is not a recovery, repair, saving, help rate, or causal evidence; run_code is excluded because a later successful run_code call may run an unrelated program');
  out.push('assist window: root result markers and subcall log-only markers are reported per source and never merged; each source denominator is its own failures in that window; recovered successes are not included');
  out.push('recoveries are counted only on successful calls; failed results are never counted as recovered');
  out.push('no model A/B comparison is performed; these counts and observations do not establish reduced correction cost, recovery, or benefit');
  if (verbose) {
    const overflow = window => 'result=' + window.result.groupOverflow + '/' + window.result.toolOverflow
      + ' subcall=' + window.subcall.groupOverflow + '/' + window.subcall.toolOverflow;
    out.push('detail: group/tool overflow (groups/tools): scan ' + overflow(stats.scan)
      + (stats.assist === null ? '' : '; assist ' + overflow(stats.assist)));
    out.push('baseline: tools/ptc-error-baseline.json is not read or written by this scanner');
  }
  return out.join('\n');
}

/** Migration text for the removed --init baseline rebuild. */
export function migrationMessage() {
  return [
    'The legacy --init baseline rebuild is no longer supported. This scanner is read-only and did not scan or write anything.',
    'tools/ptc-error-baseline.json (if present) was left untouched; it is not read or written anymore.',
    'Failures are aggregated fresh on every run from structured diagnostic markers, host error codes, and one unknown bucket, so no baseline is needed.',
    'Run `node tools/scan-ptc-errors.mjs` for a report; remove the old baseline file yourself only if you no longer want to keep it.',
  ].join('\n');
}

/** CLI entry point. Returns the exit code instead of exiting, so it can be tested. */
export async function main(argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr) {
  let options;
  try { options = parseArgs(argv); } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(error.message + '\n\n' + USAGE + '\n');
    return 2;
  }
  if (options.help) { stdout.write(USAGE + '\n'); return 0; }
  if (options.init) { stdout.write(migrationMessage() + '\n'); return 0; }
  const sessionsDir = defaultSessionsDir(env);
  if (!existsSync(sessionsDir)) {
    stderr.write('no session directory at ' + sessionsDir + '; set DSH_HOME if this install keeps its sessions elsewhere\n');
    return 2;
  }
  let stats;
  try {
    stats = scanSessions({ sessionsDir, now: Date.now(), sinceDays: options.sinceDays, assistHours: options.assistHours });
  } catch (error) {
    stderr.write('scan failed: ' + (error instanceof Error ? error.message : String(error)) + '\n');
    return 2;
  }
  stdout.write(formatReport(stats, { verbose: options.verbose }) + '\n');
  return 0;
}

if (import.meta.main) {
  const code = await main();
  if (code !== 0) process.exitCode = code;
}
