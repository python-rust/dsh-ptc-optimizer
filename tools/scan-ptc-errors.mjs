#!/usr/bin/env node
/**
 * Scan every recorded session for PTC tool failures, diff them against
 * `tools/ptc-error-baseline.json`, and print only what is new or still open.
 *
 * The point is incrementality: a signature that was analysed once stays in the baseline
 * with the status that analysis gave it, so a later run reports only fresh failures.
 *
 * Usage:
 *   node tools/scan-ptc-errors.mjs             # new and still-open signatures
 *   node tools/scan-ptc-errors.mjs --since 7   # only sessions modified in the last week
 *   node tools/scan-ptc-errors.mjs --verbose   # also print handled/ignored counts
 *   node tools/scan-ptc-errors.mjs --init      # rewrite the baseline without printing
 */

import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE = join(HERE, 'ptc-error-baseline.json');
// DSH resolves its home as configured path → $DSH_HOME → ~/.dsh; scanning the wrong tree
// would report "nothing new" for a machine that records somewhere else.
const SESSIONS = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions');

/** Days without a new occurrence after which an open signature counts as dormant. */
const DORMANT_DAYS = Number(process.env.PTC_DORMANT_DAYS ?? 14);

/** Failures this plugin already repairs or explains, with the mechanism that covers them. */
const HANDLED = [
  [/code run failed \(syntax error\)/, 'syntax pre-flight repairs it, names the line (a line whose `"` do not pair up, when the stripper gives no position), or rejects a module with its own reason'],
  [/code run failed \(exception\): .*'<lexing error>'/, 'the syntax pre-flight rejects this shape with a located message; this `(exception)` form predates the check reaching that transport — the recorded program fails `syntaxProblem` today'],
  [/invalid arguments: limit must be less than or equal to|must be an integer from/, 'a learned cap clamps the value'],
  [/queries must contain at most (?:\d+|<n>) quer(?:y|ies)/, 'the result explains that the query list exceeds the configured per-call cap and must be split into smaller calls'],
  [/cannot read .*not found/, 'read path repair or the directory listing, for a relative path too'],
  [/not a regular file/, 'the result names the directory and lists its entries when the read path is a directory; the read is not turned into a listing'],
  [/old_string was not found/, 'the anchor is repaired when provable; otherwise the result names the line where the anchor and the file diverge'],
  [/missing required property "?description/, 'description derived from the command'],
  // Historical signatures omit _team; the tool and its validation class must agree.
  [/Error executing tool (memory_write(?:_team)?): \d+ validation error for \1Arguments\b/, 'the plugin moves a supplied `text` to the required `content` field when the schema declares `content` but not `text`; a rejection that still reaches the result explains the field name'],
  [/offset .*out of range/, 'the window is moved back onto the file'],
  [/parent traversal crosses a missing directory/, 'path arguments are normalised before dispatch'],
  [/must be a number/, 'a null optional property is omitted'],
  [/Unterminated string in JSON|Expected double-quoted property name in JSON/, 'the result explains that read caps each line and each call, so JSON assembled from its lines can be cut short'],
  [/Unexpected token '<'|Unexpected token < in JSON at position/, 'the result explains that JSON.parse received markup; a web_fetch result exposes statusCode and body.kind'],
  [/Unexpected token '\uFFFD'|Unexpected token \uFFFD in JSON/, 'the result explains that JSON.parse received truncated or non-UTF-8 text; command output keeps only a tail, so the file itself must be read'],
  [/Invalid regular expression: .*\(\?[a-z-]+[):].*Invalid group/, 'the result explains that JavaScript regex syntax has no inline flags; flags belong on the regex literal or RegExp argument'],
  [/Cannot read properties of undefined \(reading '(?:text|stdout|stderr)'\)/, 'the result explains that only a foreground call carries stdout'],
  [/Cannot read properties of undefined \(reading 'map'\)/, 'when the value came from an MCP tool, the result explains that its payload is under `.structuredContent`; another undefined dereference is the program\'s own bug'],
  [/cannot read ".*": (?:binary file|invalid UTF-8 text)/, 'the result says to use bash for binary content'],
  [/Unexpected token .#.\. Expected/, 'a shell `${var#…}` inside a template literal is escaped'],
  [/IO error for operation on/, 'search path moved to the closest existing directory'],
  [/binding arguments must be lossless JSON/, 'the prelude fills the omitted first argument'],
  [/sandbox escalation|invalid justification/, 'the escalation pair is stripped'],
  [/release the retained environment before changing its sandbox policy/, 'the stale environment is released and the run retried once'],
  [/code run failed \(abort\): The workspace root changed to/, 'the host stops a program whose working directory moved; the move\'s own result carries the note that says the retained environment retired with it'],
  [/grep pattern rejected by ripgrep/, 'no rewrite, but the result explains the Rust regex construct that was rejected'],
  [/code run failed \(exception\): TypeError: "/, 'the result explains the string used as a tag when two template (or string and template) literals are adjacent; the error itself quotes the value in every other case'],
  [/the literal "\\n" is not allowed in a regex/, 'the result explains that the grep tool exposes no multiline mode, so a \\n pattern cannot match across lines; the pattern is not rewritten'],
  [/spawn bash ENOENT/, 'the result names the missing local workdir plus the nearest existing directory and its entries; the command is not rerun in another directory'],
  [/Patch rejected before any change/, 'a hunk whose old side does not match carries a note that the quoted text is only its first old line and how the patch markers map to the file; the patch itself is not rewritten'],
  [/invalid arguments: "arguments" must be an object/, 'the no-argument prelude maps positional arguments onto the declared properties'],
  [/SyntaxError: 'import' and 'export' may appear only with 'sourceType: module'/, 'a static module statement is rejected before the run, and a failure that still reaches the runtime carries the note that says how to write it'],
  [/unknown job [\w.:-]+/, 'job ids belong to one session; the result points at job_list for the live ones'],
  [/tools\.[A-Za-z_$][\w$]* is not a function/, 'a retained environment keeps its scope, so an earlier `const tools` shadows the tool object; the result explains it'],
];

/** Failures no plugin can repair honestly, with the reason to leave them alone. */
const IGNORED = [
  [/cannot modify .*has not been read/, 'needs a read first; a plugin must not forge that observation'],
  [/cannot (?:edit|write) .*file changed since it was read/, 'the file moved under the caller; re-reading is the caller decision'],
  [/tool call timed out after/, 'a retry could repeat side effects'],
  [/tool call aborted/, 'the caller cancelled; a retry would run the side effect again'],
  [/resolve aborted/, 'the call was stopped before it could run, usually because another call in the same `Promise.all` failed; the root result is the actionable failure and explains the batch abort'],
  [/unknown tool/i, 'an unknown name never reaches pre-execute'],
  [/skill "[^"]+" is (?:unknown or no longer available|not available for model invocation)/, 'the skill is missing, renamed, or not invocable in this session; no call shape changes the catalog'],
  [/old_string matched \d+ times/, 'the anchor is real but not unique; the result explains how to make it unique, and no rewrite can pick the occurrence'],
  [/old_string and new_string must differ/, 'a no-op edit is the caller mistake'],
  [/old_string must be a non-empty string/, 'an empty anchor cannot be repaired without inventing which text was meant'],
  [/DeepSeek (?:API|web) (?:error|request failed)/, 'the model or network transport failed upstream; no call shape can be repaired'],
  [/GitHub API error/, 'the GitHub API refused the request upstream (authentication, rate limit, or access policy); no argument rewrite changes it'],
  [/the user cancelled/, 'the user answered the prompt by cancelling; that is the outcome, not a defect'],
  [/wait aborted/, 'the wait was cancelled; retrying would block again'],
  [/active (?:teammate|subagent) "[^"]*" not found/, 'the peer is gone; the caller has to pick a live one'],
  [/(?:subagent|teammate) "[^"]+" is unavailable/, 'the peer is gone; the caller has to pick a live one'],
  [/agent name "/, 'the name is the caller\'s choice: the message already names the accepted alphabet, the live agents, or the collision, and renaming silently would address a different agent'],
  [/child LLM route .* is not allowed by the current subagent model selection setting/, 'a settings decision, not a call shape'],
  [/workflow script does not parse/, 'a workflow owns its script format; nothing here repairs it'],
  [/workflow run failed/, 'the workflow runtime reports its own failure; no call shape to repair'],
  [/Subagents cannot (?:open|read)(?: the user's)? terminals/, 'a deliberate capability boundary; the message names the alternative'],
  [/The tool call was interrupted after it was recorded/, 'the host lost the result; only the caller can decide whether to repeat it'],
  [/session history storage is unavailable/, 'storage is down, not the call'],
  [/no user-questions answerer accepted the request/, 'no UI accepted the prompt; nothing in the call can change that'],
  [/this goal operation requires a direct human turn/, 'the goal phases are the host state machine; a program cannot prove it'],
  [/\[object Object\]/, 'a tool threw a non-Error; not reachable from this plugin'],
  [/missing required property|is not a declared property/, 'a required value cannot be invented'],
  [/cannot start "[\w]+": spawn ENOTDIR/, 'the command named a path that is not executable; only the caller knows the intended one'],
  [/must be a string without null bytes/, 'the command string carried a null byte; no repair invents the text that was meant'],
  [/Invalid patch at line/, 'the patch text is malformed; the tool already reports the line and the parser rule that failed'],
  [/ReferenceError: \w+ is not defined/, 'no rewrite: the message alone does not say whether the name came from a `${…}` substitution. When it did, and the program never declares it, the result already explains the escape; otherwise it is the caller mistake'],
  [/Assignment to constant variable/, 'the program reassigned its own `const` binding; no tool call shape is involved'],
  [/Cannot access '[^']+' before initialization/, 'the program read its own binding before the declaration ran; no tool call shape is involved'],
  [/runtime\.resolve is not a function/, 'a provider that lost `resolve` breaks the runtime contract itself, since the host resolves every program through it; no call shape causes it, and the plugin refuses to wrap a missing method'],
  [/cannot get required service "[\w-]+" in inactive context/, 'a service lookup after its context went inactive; only the caller can wait for a live context'],
  [/PTC tool registry disposed/, 'the host disposed the PTC tool registry during the call (reload, teardown, or cancellation); no call shape can reach a registry that is gone'],
  [/goal "[^"]*" is already active and armed/, 'the message already says to complete or pause the goal first; nothing in the call can be repaired'],
  [/trellis_wait can only wait for a direct continuable subagent/, 'the id names something this session cannot wait on; the caller has to pick a direct child'],
  [/subagent limit reached \(active child limit: \d+\)/, 'a capacity limit, not a call shape; the message says to wait for a child to finish'],
  [/mcp-client\([^)]*\): server is disconnected/, 'the MCP server has to come back; no rewrite of the call changes that'],
  [/MCP tool "[^"]+" failed: TypeError: fetch failed/, 'the MCP transport failed (the connection closed); the server has to recover, not the call arguments'],
  [/Error executing tool [\w$]+$/, 'the MCP server failed the call without detail; PTC cannot infer the server-side state behind it'],
  [/invalidate_memory: Hindsight/, 'the memory server rejected this invalidation by its own curation rules (observations are not world/experience facts); no argument rewrite changes it'],
  [/不在已登记的项目里/, 'project is the memory server\'s closed set; the message already lists the valid registrations, so the caller has to pick one (list_projects returns them), not a call shape a plugin can rewrite'],
  [/Invalid package /, 'an install spec the launcher rejects; the caller has to name a real package'],
  [/the \.\w+ extension (?:declares|does not declare)/, 'the bytes and the extension disagree; the tool already names the fix (rename to the real format), and no rewrite can change the bytes'],
  [/fs-quality-fetch: could not fetch/, 'a network fetch that failed upstream; the tool and the URL decide, not a rewrite of the call'],
  [/code run failed \(timeout\)/, 'no repair: either the program needs no deadline and the match missed, or it really ran that long'],
  [/code run failed \(abort\): execution canceled/, 'the host canceled the executing program; retrying repeats the work, and the caller owns that decision'],
  [/execution timed out during execution \(\d+ms\)/, 'the call ran past its execution deadline; only less work or a higher limit changes that, and retrying repeats the wait'],
  [/complete and blocked require a direct human turn/, 'the goal phase is the caller state; a program cannot prove it'],
  [/run_code settled/, 'the program ended before the nested call settled, so nothing can receive its result'],
  [/task mutation requires its owner or Team Lead/, 'the caller is not the task owner or Team Lead; no argument rewrite changes who is acting'],
  [/team task "[^"]+" is (?:in_progress; claim requires pending|blocked|not ready to claim)/, 'the task state refuses the update; the caller has to re-read the task and choose an action its current state allows'],
  [/stale team task "[^"]+" revision \d+; current revision is \d+/, 'the task revision moved; the message names the current one, and only the caller can re-read it and choose an action for the stored state'],
  [/was aborted before completion/, 'the search hit its cooperative timeout or the caller cancelled the program; narrowing the scope is the caller decision and retrying repeats the cost'],
  [/markers not found/, 'the program threw its own helper error; the message carries its indexOf results (-1 when a marker is absent), so the caller has to pick markers that exist in the text it read'],
  [/rpc-wire-naming pattern/, 'the program threw its own helper error because the line it searched for was absent; no PTC call shape changes the document it read'],
  [/FFFD in [\w-]+/, 'the program threw its own content check after finding a U+FFFD replacement character; the error names the record and only the source text can change the outcome'],
  [/is format version \d+; this store reads version \d+/, 'the codegraph store on disk was written by a different version than the plugin reads; no PTC call shape changes another tool\'s index, and re-calling repeats the same refusal'],
];

/** @param {string} text @returns {string} a stable signature for one failure message. */
/**
 * The line that identifies a failure.
 *
 * Node prints a syntax error from a file as `path:line`, then the source frame, then the
 * cause. Taking the first line there collapses every such failure into one useless
 * `path:line` signature, so the cause line is used instead.
 * @param {string} text - the failure message.
 * @returns {string}
 */
export function representativeLine(text) {
  const lines = String(text).split('\n').filter(line => line.trim() !== '');
  if (lines.length === 0) return '';
  // The frame may arrive behind the transport's own prefix: `code run failed (exception): path:1`.
  const frame = /^(?:[^:]*:\s*)*\S+\.(?:js|ts|mjs|cjs):\d+$/;
  if (!frame.test(lines[0].trim())) return lines[0];
  // From the second line: the first one is the frame, and it may itself start with `Error:`.
  const cause = lines.slice(1).find(line => /^\s*[A-Za-z]*Error\b/.test(line));
  return cause === undefined ? lines[0] : cause.trim();
}

export function signature(text) {
  let value = representativeLine(text);
  value = value.replace(/\/(?:[\w.@-]+\/)+[\w.@-]*/g, '<path>');
  // Short quoted names stay: they are what tells one schema complaint from another.
  value = value.replace(/"([^"]{41,})"/g, '"…"');
  // A JSON.parse failure quotes the start of the body; the HTML error text differs per
  // server while the mistake (parsing markup as JSON) is the same.
  value = value.replace(/(Unexpected token '<'), .*$/, '$1');
  // When the invalid token itself is the replacement character, the cut bytes or binary
  // data differ while the mistake (parsing truncated or non-UTF-8 text) is the same.
  value = value.replace(/(Unexpected token '\uFFFD'), .*$/, '$1');
  // A string used as a tag is quoted whole by TypeError, and a template literal spans
  // lines: the first line then carries an opening quote with no close. That text is
  // program data, not a signature, so collapse it and let every such program share one.
  value = value.replace(/(TypeError: ")[^"]*$/, '$1…');
  value = value.replace(/'([^']{41,})'/g, "'…'");
  // The memory server's project refusal repeats the same fixed text for every guessed name;
  // the name is what the caller chose, not what distinguishes one refusal from another.
  value = value.replace(/(Error executing tool [\w$]+: project )"[^"]*"( 不在已登记的项目里).*$/u, '$1<project>$2');
  value = value.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>');
  value = value.replace(/\b\d{3,}\b/g, '<n>');
  value = value.replace(/\s+/g, ' ').trim();
  return value.slice(0, 160);
}

/** @param {string} key @returns {'handled' | 'ignore' | 'open'} */
export function classify(key) {
  for (const [pattern, note] of HANDLED) if (pattern.test(key)) return { status: 'handled', note };
  for (const [pattern, note] of IGNORED) if (pattern.test(key)) return { status: 'ignore', note };
  return { status: 'open', note: 'not analysed yet' };
}

/**
 * Text the plugin adds. A result carrying one of these was answered, not merely reported.
 *
 * This is a proxy, and a conservative one: a repair that works leaves no failure at all, so it
 * never shows up here. What the number does say is how often a failure the baseline calls
 * "handled" came back with something the model can act on.
 */
const ASSIST_MARKERS = [
  /line \d+, column \d+/, /The nearest existing directory is/, /The anchor is not in the file as written/,
  /an odd number, so one string on it is left open/,
  /That is Rust regex syntax/, /This tool rejects /, /were mapped onto the declared properties/,
  /The arguments were corrected before the call/, /is read as a JavaScript expression/, /is a bash variable/,
  /is not a job this session knows/, /carries `stdout` and `stderr` only/, /rejects as soon as one of its calls fails/,
  /Your program text was changed only by/, /evaluated as a script, so a static import/,
  /keeps its scope between programs/, /the read was pointed at/, /the search was run over/,
  /asked for `sandbox_permissions` with a blank/, /sandbox mode that does not widen/,
  /The sandbox policy changed since the retained environment/,
  /`JSON\.parse` received HTML/,
  /`JSON\.parse` received a `read` result/, /no inline flags/,
  /replacement character \(U\+FFFD\)/,
  /limited to \d+ per call/, /requires its value in `content`/,
];

/**
 * Whether a failure result carries text this plugin added.
 * @param {string} text - the result's text blocks.
 * @returns {boolean}
 */
export function assisted(text) {
  return ASSIST_MARKERS.some(pattern => pattern.test(String(text)));
}

/** @param {number} days @returns {number} a cutoff timestamp. */
function cutoffFor(days) {
  return days === undefined ? 0 : Date.now() - days * 24 * 60 * 60 * 1000;
}

/** Collect one signature per failure occurrence across the recorded sessions. */
function collect(cutoff) {
  const found = new Map();
  const bump = (kind, text, sample) => {
    const key = kind + ' | ' + signature(text);
    const entry = found.get(key) ?? { kind, key, count: 0, samples: [] };
    entry.count += 1;
    if (entry.samples.length < 2 && sample !== undefined) entry.samples.push(String(sample).slice(0, 320));
    found.set(key, entry);
  };
  const textOf = message => (message?.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n');
  for (const project of readdirSync(SESSIONS)) {
    const projectDir = join(SESSIONS, project);
    if (!statSync(projectDir).isDirectory()) continue;
    for (const session of readdirSync(projectDir)) {
      const sessionDir = join(projectDir, session);
      let entries;
      try { entries = readdirSync(sessionDir).filter(name => name.includes('.jsonl')); } catch { continue; }
      for (const name of entries) {
        const file = join(sessionDir, name);
        if (statSync(file).mtimeMs < cutoff) continue;
        let text;
        try {
          const raw = readFileSync(file);
          text = name.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
        } catch { continue; }
        for (const line of text.split('\n')) {
          if (!/"type":\s*"tool\//.test(line)) continue;
          let record;
          try { record = JSON.parse(line); } catch { continue; }
          if (record.type === 'tool/result') {
            const message = textOf(record.data?.message);
            if (record.data?.message?.isError === true || message.startsWith('Error: code run failed')) {
              bump('result', message, message);
            }
          } else if (record.type === 'tool/ptc-dispatch' && record.data?.isError === true) {
            const message = textOf({ content: record.data.content });
            bump('subcall', message === '' ? '(quiet failure)' : message,
              JSON.stringify({ name: record.data.name, arguments: record.data.arguments }));
          }
        }
      }
    }
  }
  return found;
}

/**
 * Measure how often a failure the baseline calls handled carried a note.
 *
 * A signature being handled does not mean the failure disappeared: a rejection with a located
 * line, a directory listing, or an anchor report all end in the same error the model already
 * saw. This pass counts what actually arrived, which is the only number that says whether the
 * handling reaches the model.
 * @param {number} hours - the window.
 * @param {Record<string, { status?: string }>} signatures - the baseline's signatures.
 */
function reportAssist(hours, signatures) {
  const since = Date.now() - hours * 3600 * 1000;
  const stats = new Map();
  for (const project of readdirSync(SESSIONS)) {
    const projectDir = join(SESSIONS, project);
    let isDirectory = true;
    try { isDirectory = statSync(projectDir).isDirectory(); } catch { isDirectory = false; }
    if (!isDirectory) continue;
    for (const session of readdirSync(projectDir)) {
      let names;
      try { names = readdirSync(join(projectDir, session)).filter(name => name.includes('.jsonl')); } catch { continue; }
      for (const name of names) {
        const file = join(projectDir, session, name);
        let modified = 0;
        try { modified = statSync(file).mtimeMs; } catch { continue; }
        if (modified < since) continue;
        let text;
        try {
          const raw = readFileSync(file);
          text = name.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
        } catch { continue; }
        for (const line of text.split('\n')) {
          if (!/"type":\s*"tool\/result"/.test(line)) continue;
          let record;
          try { record = JSON.parse(line); } catch { continue; }
          if ((record.time ?? 0) < since) continue;
          const body = (record.data?.message?.content ?? [])
            .filter(part => part?.type === 'text').map(part => part.text).join('\n');
          const failed = record.data?.message?.isError === true || body.startsWith('Error: code run failed');
          if (!failed) continue;
          const key = 'result | ' + signature(body);
          if ((signatures[key]?.status ?? 'open') === 'ignore') continue;
          const entry = stats.get(key) ?? { total: 0, helped: 0 };
          entry.total += 1;
          if (assisted(body)) entry.helped += 1;
          stats.set(key, entry);
        }
      }
    }
  }
  const rows = [...stats.entries()].sort((left, right) => right[1].total - left[1].total);
  const total = rows.reduce((sum, [, entry]) => sum + entry.total, 0);
  const helped = rows.reduce((sum, [, entry]) => sum + entry.helped, 0);
  if (total === 0) return;
  console.log('');
  console.log('assist over the last ' + hours + 'h: ' + helped + '/' + total + ' failures carried text this plugin added ('
    + Math.round((helped / total) * 100) + '%)');
  for (const [key, entry] of rows.slice(0, 8)) {
    const percent = String(Math.round((entry.helped / entry.total) * 100)).padStart(4);
    console.log('  ' + percent + '%  ' + String(entry.helped).padStart(3) + '/' + String(entry.total).padStart(3) + '  ' + key.slice(9, 100));
  }
  console.log('  (a repair that works leaves no failure at all, so it never appears here)');
}
// The rules are the part that needs tests, so the CLI only runs when this file is the
// entry point; importing it yields the functions and touches nothing.
if (!import.meta.main) {
  // Imported for its exports: no scan, no baseline write.
} else {
const argv = process.argv.slice(2);
const verbose = argv.includes('--verbose');
const init = argv.includes('--init');
const assistIndex = argv.indexOf('--assist');
const assistHours = assistIndex >= 0 ? Number(argv[assistIndex + 1] ?? 24) : undefined;
if (assistIndex >= 0 && !(Number.isFinite(assistHours) && assistHours > 0)) {
  console.error('--assist needs a number of hours, for example: --assist 24');
  process.exit(2);
}
const sinceIndex = argv.indexOf('--since');
const since = sinceIndex >= 0 ? Number(argv[sinceIndex + 1]) : undefined;
if (sinceIndex >= 0 && !(Number.isFinite(since) && since >= 0)) {
  console.error('--since needs a number of days, for example: --since 7');
  process.exit(2);
}
if (!existsSync(SESSIONS)) {
  console.error('no session directory at ' + SESSIONS + '; set DSH_HOME if this install keeps its sessions elsewhere');
  process.exit(2);
}

let baseline = { version: 1, signatures: {} };
if (!init) {
  try {
    baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  } catch {
    // first run: an empty baseline is the correct starting point
  }
}
// --init rebuilds the file from the current rules, so a previous status must not survive a
// rule change. The baseline is only written after the scan succeeds: emptying it first would
// destroy the history of a workflow whose whole point is remembering what was analysed.

  const scanned = collect(cutoffFor(since));
const now = new Date().toISOString();
const fresh = [];
const open = [];
const known = [];

for (const entry of [...scanned.values()].sort((left, right) => right.count - left.count)) {
  const previous = baseline.signatures[entry.key];
  const decided = previous?.note !== undefined && previous.status !== undefined
    ? { status: previous.status, note: previous.note }
    : classify(entry.key);
  const delta = previous === undefined ? entry.count : entry.count - (previous.count ?? 0);
  baseline.signatures[entry.key] = {
    kind: entry.kind,
    count: entry.count,
    status: decided.status,
    note: decided.note,
    firstSeen: previous?.firstSeen ?? now,
    lastSeen: now,
    // `lastSeen` moves on every scan, so it says nothing about whether a failure is still
    // happening; `lastGrew` is the timestamp that answers that.
    lastGrew: previous === undefined || entry.count > (previous.count ?? 0) ? now : (previous.lastGrew ?? now),
    samples: entry.samples.slice(0, 2),
  };
  // A signature that is new *and already decided* is recorded but not printed: the README's
  // promise is "only what is new or still growing", and flooding the output with failures that
  // were classified as not-ours would hide the ones that need a decision.
  if (previous === undefined) {
    if (decided.status === 'open') fresh.push(entry);
    else known.push({ ...entry, delta: entry.count, status: decided.status });
  } else if (decided.status === 'open' && delta > 0) open.push({ ...entry, delta });
  else if (verbose) known.push({ ...entry, delta, status: decided.status });
}

baseline.scannedAt = now;
// Written beside the target and renamed: a crash mid-write must not leave a truncated file
// where the only history of analysed signatures lives.
const temporary = BASELINE + '.tmp';
writeFileSync(temporary, JSON.stringify(baseline, null, 2) + '\n');
renameSync(temporary, BASELINE);

if (!init) {
  const line = (mark, entry, extra = '') => {
    console.log(mark.padEnd(6) + String(entry.count).padStart(5) + '  ' + entry.key);
    for (const sample of entry.samples) console.log('        ' + sample.replace(/\n/g, ' | ').slice(0, 240));
    if (extra !== '') console.log('        ' + extra);
  };
  if (fresh.length === 0 && open.length === 0) console.log('no new or growing failure signatures');
  for (const entry of fresh) line('NEW', entry);
  for (const entry of open) line('OPEN+' + entry.delta, entry);
  if (!verbose && known.length > 0) {
    console.log('');
    console.log('(' + known.length + ' new signature(s) were already classified as handled or ignored; --verbose lists them)');
  }
  if (verbose) {
    console.log('--- known (not printed without --verbose)');
    for (const entry of known) line(entry.status, entry, 'delta +' + entry.delta);
  }
  if (assistHours !== undefined) reportAssist(assistHours, baseline.signatures);
  const every = Object.values(baseline.signatures);
  const openAll = every.filter(entry => entry.status === 'open');
  // An open signature that has not grown for a fortnight is history, not work. Counting it as
  // "open" forever is what made the backlog look like a to-do list nobody could finish.
  const dormantCutoff = Date.now() - DORMANT_DAYS * 24 * 60 * 60 * 1000;
  const dormant = openAll.filter(entry => Date.parse(entry.lastGrew ?? entry.firstSeen) < dormantCutoff);
  console.log('');
  console.log('baseline: ' + every.length + ' signatures, ' + fresh.length + ' new, ' + open.length + ' growing'
    + (openAll.length === 0 ? '' : ', ' + openAll.length + ' open (' + dormant.length + ' dormant for over '
      + DORMANT_DAYS + ' days)'));
}
}
