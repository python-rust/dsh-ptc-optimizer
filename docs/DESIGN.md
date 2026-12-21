# Design notes

This document records the current implementation and the reasoning behind its safety checks. It
is aimed at contributors; user-facing behavior, installation, and migration are covered in the
[README](../README.md). References to DSH internals describe the target host, DSH 0.3.0-rc.4.

By default the plugin modifies nothing before execution and retries nothing: it only diagnoses
settled failures. Every optional capability that touches execution lives in an explicit
compatibility layer with an off-by-default switch.

### What a diagnostic must survive

Every diagnostic runs inside a hook, so one rule sits above everything else: the hook may never be
the reason a call fails, and it may never turn a failure into a success.

- A listener that does not own the decision resumes the chain exactly once. A diagnostic exception
  is logged as a warning and the original decision is returned unchanged.
- A failed result keeps its failure state, its `info`, and its original content. The plugin adds
  one text block carrying the diagnostic marker; non-text blocks stay in place, and the failure
  message is never rebuilt from `error.message` when the original content was emptied or replaced.
- A later post-execute decision is authoritative. A downstream block, replaced failure content, or
  replaced success value passes through without an injected diagnostic, and an existing marker is
  never duplicated.
- Nothing is written to disk, no real log is recorded, and no cross-call state is learned. The
  runtime compatibility layer keeps only the patches and initializer it owns.

## 1. Default is diagnosis only

`lib/index.js` registers one `tools/post-execute` listener when no compatibility switch is on. It
reads the settled result and the call arguments, and never mutates `exec`, its arguments, the
program, a tool definition, permissions, a timeout, or a signal. There is no `tools/pre-execute`
hook, no `tools/execute` hook, no pre-flight rejection, no injection of a program prelude, and no
retry. A successful call is left untouched except for the recovery marker described below.

This boundary follows the host, not a preference for smaller patches. DSH 0.3.0-rc.4's
`PreToolDecision` excludes input rewriting, and `tools/execute` expects a replacement of
`signal` only. `exec.arguments` is mutable in the current scheduler, but that mutability is not
a stable API. Rewrites that depended on it could change intent: mapping positional arguments,
dropping fields, clamping a number, moving a read window, or rewriting a syntax shape all prove
something syntactic, and none proves what the caller meant. A rejected call with exact evidence
keeps the decision with the caller; a silently changed call can succeed with the wrong effect.

Earlier releases rewrote calls before dispatch. Those automatic rewrites are removed from the
default path; the opt-in compatibility switches in section 5 cover only the bounded runtime
cases they name. Tests were migrated to assert the opposite where it matters: valid arguments stay
untouched, failures stay failures, and only evidence is added.

### Transport of a failure diagnostic

When a failed result reaches the listener, the plugin accepts it only while every condition holds:
the result has no `meta`, the decision is still `accept`, it does not replace `content` or
`value`, the result still has text content, and neither the content nor `error.message` already
carries a valid marker. A blocking decision drops `result.meta`, so a failed result that carries
metadata is passed through untouched even when that costs the diagnostic. Then
`diagnoseFailure` returns at most one structured diagnosis, `renderDiagnostic` turns it into one
marker line, and the listener returns a `block` decision. The host rebuilds a blocked failure's
message from `feedback` verbatim, so the original blocks are kept in order (the leading
`Error: ` envelope is removed only from the first non-empty text block; earlier whitespace-only
blocks stay as they are) with one diagnostic text block appended. The result's `info` identity is
preserved and result and decision `additionalContexts` are merged, because the host keeps only
contexts on the blocking decision itself. A failed call that really released its retained
environment but has no matching diagnosis still gets one `runtime/suggested` release note; with a
matching suggestion or candidate, the release note is appended inside that same marker.

A success receives a diagnostic only for a real runtime recovery: the listener appends the
`runtime/recovered` marker as a text block when the compatibility layer recorded that exact call
and the downstream decision left the result's content in effect. A replaced value, replaced
content, or block decision is passed through untouched.

### Recovery bookkeeping

`lib/runtime.js` records a recovered root `run_code` execution in a `WeakSet` keyed by the exact
`exec` object. `index.js` calls `takeRecovery(exec)` in a `finally` around `next()`, so the flag is
read and cleared even when the chain throws or another listener replaces the result. Concurrent
calls for the same agent therefore cannot consume or inherit one another's marker.

## 2. Diagnostic markers

`lib/diagnostics.js` is the single codec shared by the plugin and the developer scanner. A rendered
diagnostic is one line:

```
[ptc-diag v1 <category>/<action>] <message>
```

The marker carries only the format version, category, and action; it never carries an argument,
program text, path, or file content. Messages are normalized to one line (control characters and
newlines become spaces), trimmed, and capped at 480 code points before an ellipsis is appended,
so a message cannot fabricate a second marker line. Categories and actions are closed sets:

| Category | Allowed actions | Meaning |
| --- | --- | --- |
| `arguments` | `suggested`, `candidate` | Argument validation or a tool argument limit. |
| `syntax` | `suggested`, `candidate` | A program that failed to parse. |
| `path` | `suggested` | Path and directory evidence. |
| `anchor` | `suggested` | Edit anchor mismatch or ambiguity. |
| `runtime` | `suggested`, `recovered` | Runtime state or a real environment recovery. |
| `usage` | `suggested` | PTC usage and tool-shape guidance. |

The three actions mean distinct things:

- `suggested` is advice. Nothing was changed or executed.
- `candidate` is a shadow candidate that was not executed. It exists only for `arguments` (the
  converted arguments pass a complete schema validator) and `syntax` (an edit makes the whole
  program re-parse). It names a change the caller can make.
- `recovered` exists only for `runtime` and only when an opt-in setting actually released a
  retained environment, retried the call once, the retried run resolved without throwing, and the
  tool result was a success. It reports the runtime recovery, not that the business goal was
  reached. A failed retry never gets `recovered`: its single diagnosis, if any, carries
  ` Environment released; variables lost.`, or a `runtime/suggested` note stands alone.

`parseDiagnostic(text)` accepts a marker only at the start of a line, checks the strict version,
category, action, and category/action combination, and returns the first valid `{ category, action }`.
Indented or mid-line bracket text, wrong versions, unknown names, and extra suffixes are rejected.
The plugin uses it to avoid adding a second marker when content or an error message already carries
one.

`parseDiagnosticBlock(content)` is the scanner's stricter reader for the block the plugin appends.
Only the final content block counts, and only in the exact appended form: a leading newline, a
complete allowed marker, one space, and a non-empty single-line advice with no leading, trailing, or
control whitespace. Marker-looking lines in raw tool output, a marker block that is not last, a
marker-only block, and a nested error forwarded as one text body do not count. Both parsers share
the same category, action, and combination sets.

## 3. Configuration and compatibility switches

`resolveConfig` keeps the historical keys, types, defaults for analysis, and `TypeError` checks.
The switches now split cleanly between analysis and execution:

| Key | Default | Effect |
| --- | --- | --- |
| `tools` | `["bash", "pwsh", "write", "edit", "run_code"]` | Which tools' escalation failures receive advice; also gates escalation hints. No permission change. |
| `argRepair` | `true` | Argument diagnosis, local path/anchor evidence, and argument/anchor hints. No rewrite. |
| `syntaxCheck` | `true` | Parse a failed `run_code` program after the failure. No pre-flight parse. |
| `syntaxRepair` | `true` | With `syntaxCheck`, include a verified syntax candidate. Never applied. |
| `ptcNoArgs` | `false` | Opt-in compatibility: scoped-repl environment initializer. |
| `unboundedInteractive` | `false` | Opt-in compatibility: bounded budget raise for a direct interactive first call. |
| `recoverEnvironment` | `false` | Opt-in compatibility: exact-conflict environment release and one retry. |
| `interactiveTools` | `["ask_user_question", "wait_agent", "trellis_wait"]` | Tools recognized by `unboundedInteractive`. |
| `blockingFields`, `approvalFields` | old defaults | Accepted for configuration compatibility; the bounded policy never reads argument fields. |

Every compatibility switch stays false by default and is installed only in `lib/runtime.js`. An
old configuration with `true` values parses, but it triggers only the narrow compatibility
behavior described below; no switch restores an automatic rewrite.

## 4. Argument diagnosis and failure evidence

`lib/advice.js` implements the synchronous `diagnoseFailure(ctx, exec, result, config)`. It
returns `undefined` for a success, for text that already has a marker, for a structured refusal,
or when no shape matches. A structured refusal — approval, abort/cancellation, permission/denied,
unavailable/unsupported, auto-review, or host rejection unless the same identity names validation
— takes priority over message text, so argument- or path-shaped prose cannot override it. Without
a structured refusal identity, leading abort/cancel text still suppresses diagnosis and refusal
text still suppresses local evidence. Otherwise the remaining failure selects exactly one
diagnosis in a fixed order:

1. **Argument validation.** When `argRepair` is on and no structured refusal applies, a host
   validation rejection (`INVALID_ARGS`, or `invalid arguments:` without a structured refusal)
   leads to `diagnoseArguments` on the call's schema.
2. **Program syntax.** When `syntaxCheck` is on and the call is `run_code`, a known TypeScript
   runtime with a supported format (`function-body`, `repl`, `script`, `scoped-repl`) re-parses
   the original code after any non-refused, code-bearing failure; an actual parse failure is
   required, so a valid program that failed at runtime (for example `JSON.parse`) gets no syntax
   diagnosis. An unknown language or an unsupported/missing format gets only a generic suggestion
   with no location or candidate, and only for an explicit syntax-error signal such as
   `code run failed (syntax error)` or `ERR_INVALID_TYPESCRIPT_SYNTAX`; a different named
   language gets no syntax diagnosis. Programs over 256 KiB (UTF-8 bytes) are not handed to
   parsing, location, or program-based hints; text-only hints can still run.
3. **Local path and anchor evidence.** When `argRepair` is on, only local tools `read`, `edit`,
   `grep`, `glob`, and `bash` can read bounded local evidence, and only when `exec.host` is
   undefined and the DSH sandbox policy reports a workspace root. A remote-host call, an unknown
   tool or failure shape, and a refusal skip local evidence before the root check; a reported root
   is verified before any target path, and without a reliable root the answer stays generic.
4. **Usage hints.** `hintForFailure` covers the remaining recognizable shapes.

### Arguments

`lib/arguments.js` exports `diagnoseArguments(definition, args, validate?)` and the optional
`hostValidator`. It never rewrites `args` and never executes a candidate.

- The schema comes from `exec.definition` or `exec.schema`, then `ctx.tools.get` (under the PTC root
  the registry holds only `run_code`, so the call's own definition is the honest source).
- Inspection is top-level only and requires a simple object-rooted schema: the root may use only
  `type` (which must be `object`), `properties`, `required`, `additionalProperties`, `title`,
  `description`, `default`, and `examples`. A complex or unrecognized root schema (`$ref`,
  `nullable`, `anyOf`, `oneOf`, `allOf`, `patternProperties`, and similar members) is declined
  entirely, including suggestions. Within that simple root, exotic field shapes are skipped by
  fallback suggestions and left to the host validator; nested values are likewise left to it.
  Conservative fallback suggestions cover a non-object argument value, missing required top-level
  fields, undeclared fields under `additionalProperties: false` without those structures, and
  direct scalar type conflicts. Messages name fields and expected types, never supplied values,
  and are truncated safely on Unicode code points.
- A complete validator is required to claim a candidate. The plugin loads the host's
  `assertSupportedJsonSchema` and `validateJsonSchemaValue` synchronously from a trusted absolute
  host anchor: `DSH_INSTALL_DIR` or the Desktop `resourcesPath/app.asar/.../@deepseek-ai/dsh`. It
  never searches the working directory or its own `node_modules`. A caller may inject its own
  synchronous validator. Without one, `hostValidator` is undefined and candidates are never
  produced, including when a non-Desktop installation exposes no trusted anchor.
- A candidate is returned only when the original arguments fail validation, the only differences
  are lossless conversions of top-level scalar fields (canonical integer text to a `number` or
  `integer` field, or `"true"`/`"false"` to a `boolean` field), and the complete validator accepts
  the converted arguments. Integer text must be canonical (no padding, leading zero, plus sign,
  or fraction), fit a safe integer, and not be negative zero. A validator that throws or returns a
  non-array is treated as unavailable, never as proof. There is no positional mapping, alias
  rewrite, dropped field, truncation, clamping, rounding, command inference, or alias-from-message
  hint.

### Syntax

`lib/syntax.js` judges only a failed `run_code` program. `syntaxProblem` uses Node's
`stripTypeScriptTypes` the way the runtime does: a `function-body` program is wrapped in
`async function __dsh_program__() { … }` (so a top-level `return` is valid), while another format
is stripped as it stands. On a known TypeScript runtime with a supported format, `advice.js`
re-parses the original program for any eligible failure and trusts that re-parse, not the error
text; a program that parses is never given syntax advice.

`locateProblem` recognizes shapes that are invalid in every context and confirms a reading when
applying it makes the whole program parse; it reports line, column, an explanation, whether more
errors follow, ambiguity, or a removal-only proof. Without a position it may name the one line
whose unescaped double quotes pair oddly. When `syntaxRepair` is on, `candidateSyntaxFix` returns
one repair reading: one edit shape — inserting, replacing, or removing one character or separator
— applied at one or more places (`applyAll` applies the same shape at each recorded offset), with
the whole program re-parsed before the candidate is offered. The diagnostic is marked `candidate`
and says it was not applied or executed; without `syntaxRepair` the location suggestion is
reported alone. The program text is never changed, and a candidate is never claimed unless the
re-parse succeeds.

### Paths and anchors

`lib/paths.js` and `lib/anchors.js` provide evidence without moving or editing anything. The
workspace root comes from `sandboxPolicy.resolve(...).workspaceRoot`; it must be an absolute
existing directory. `resolveLocalPath` refuses paths outside the root, `..` traversal, and
symlinks that resolve outside, by checking the real path of the nearest existing ancestor. Paths
are taken only from the call's own `file_path`, `path`, `offset`, `limit`, `old_string`, or
`workdir`; a path printed in error text is never read.

Evidence is bounded: directory listings sample at most 128 raw entries and quote at most ten
sorted visible entries, marking a sample that hit the limit as possibly incomplete. A missing
read or search path names the nearest existing directory and its bounded listing; only a missing
read can additionally name one case-insensitive sibling, and only when the sample is complete and
matches exactly one visible regular file. A read path that is a directory lists it; a read offset
past EOF reports the line count and the start of a same-sized window; a missing workdir names the
nearest directory; a missing edit anchor reports line-ending normalization, indentation,
uniqueness, or the first line that differs. When the host names no root or the named root is not
an absolute existing directory, the plugin checks only that reported root — no target path is
resolved and no directory is listed — and the result is a generic sentence. Remote-host calls
(`exec.host !== undefined`), unknown tools or failure shapes, and refusals skip local evidence
before any root check. File names are escaped before being quoted, and no file is modified.

### Usage hints

`lib/hints.js` gives at most one hint per failure from the failure text and the sent program.
The retained shapes include escalation pairs that cannot widen (only when the tool is in
`tools`), binding calls without a lossless argument, a query list over a tool's per-call cap
(`arguments`), a job id from another session, a shadowed `tools` binding when the tool is
registered, ripgrep/Rust regex syntax and the missing multiline flag, JavaScript inline regex
flags, reading `.stdout` from a non-foreground result, MCP result envelopes, `JSON.parse` receiving
markup, U+FFFD, or a capped `read` window, bash variables read as JavaScript, `Promise.all` batch
loss, static imports in a script program, adjacent template literals producing a tagged-template
`TypeError`, rejected `apply_patch` hunks, a repeated-only `old_string` (`anchor`), and binary
content refused by `read`. Escalation, no-argument, and patch-hunk advice are `usage`; a repeated
edit anchor is `anchor`. The `memory_write` alias redirect and every success-time note are gone.

## 5. Runtime compatibility layer

`lib/runtime.js` exports `installRuntime(ctx, config) => { dispose(), takeRecovery(exec) }`.
With `ptcNoArgs`, `unboundedInteractive`, and `recoverEnvironment` all false, it returns an inert
object: it never reads `ctx.get('ptcRuntime')`, registers no hook or initializer, changes no
definition or timeout, and `takeRecovery` always returns false.

With at least one switch on, it registers one read-only `tools/execute` observer. Before a root
`run_code` dispatch it ensures the visible runtime provider carries the requested patches,
releases the previous provider's resources on recomposition, and binds that exact execution in an
`AsyncLocalStorage` store for recovery and budget scoping. The observer never rewrites `exec`, its
arguments, or a definition. Any compatibility exception is logged and degraded; it never changes
the host's spec or blocks diagnostics. `dispose` is asynchronous: it removes the observer, restores
the patched methods it owns, and releases the initializer.

### `recoverEnvironment: true` — release and retry once

A provider that still refuses a stale retained environment rejects before any program code runs:

```
persistent PTC: release the retained environment before changing its sandbox policy
```

`lib/environment.js` wraps the provider's `run` and acts only when all of these hold: the error is
exactly `PTC_RUNTIME_CONFLICT` with that exact message; the run belongs to the active root
`run_code` dispatch (`spec.stateOwner` is the calling agent, and `spec.program` equals
`exec.arguments.code`); the spec is the object resolved for this dispatch; the run is not aborted;
the provider reports `retainsState` and exposes `release`; and releasing the owner succeeds. It
then retries the same resolved spec once. A failed release rethrows the original rejection, and an
abort during release skips the retry. The recovery flag is recorded only after the retried run's
promise resolves without throwing; a rejected retry propagates its own error and records no
recovery. A resolved run that still yields a failed tool result takes the failure path in section
1: no `recovered` marker, just the loss note. The flag is stored on the exact `exec` and reaches
the result as described in section 1. DSH 0.3 providers
usually rebuild the environment themselves and emit `ptc-runtime/state-lost`; this path stays for
providers that still refuse, and matching the other `PTC_RUNTIME_CONFLICT` message would release
live state that belongs elsewhere.

### `unboundedInteractive: true` — bounded first call

A wait can outlast `run_code`'s default elapsed budget. `lib/deadline.js` wraps the provider's
`resolve` for the first root `run_code` resolve of a dispatch only, and raises the resolved
budget only when every condition holds:

- the call did not set `timeoutMs` and the resolved spec has a finite numeric budget below the cap;
- the host reports a reliable positive `runtime.timeout.maxMs` (read as a value or a getter handed
  back as a function); the applied cap is `min(runtime.timeout.maxMs, 600000)`;
- the request binds a namespace global (usually `tools`) carrying an own function named by
  `interactiveTools`, and the call writes that same namespace name;
- the program is at most 256 Ki UTF-16 code units and its first statement, tokenized from the
  first 4096 UTF-16 code units, is exactly `await <namespace>.NAME(` or
  `const|let|var x = await <namespace>.NAME(`. Comments and whitespace before it are skipped.

The claim is bound to the active root `run_code` dispatch, the same tracked runtime provider, a
request whose `program` equals the actual `exec.arguments.code`, and — when the request names a
`stateOwner` — the dispatch's own agent. A non-matching resolve leaves the claim for the real
call; a dispatch claims once and stops matching after it settles. Only `timeoutMs` changes, to the
cap, never to `null`. An explicit `timeoutMs` (including `null`) on the call is preserved even
when the resolve request omits it (that resolve is still recorded for recovery matching), an
existing budget at or above the cap is preserved, and a missing cap leaves the spec alone. Later statements, aliases, optional chaining, destructuring, `return`,
nested or conditional calls, strings, templates, and regexes are never inspected; field keys such as
`timeoutMs`, `wait`, and `sandbox_permissions` are ordinary arguments. `approvalFields` and
`blockingFields` remain parseable but the policy never reads them. `wait_agent` and its native
timeout are never wrapped or changed, and no workflow or nested runtime call is touched. The host's
own resolved budget is used for the number, so the raise is bounded by the deployment's own limit.

### `ptcNoArgs: true` — one initializer per environment

The only no-argument compatibility left uses DSH's official scoped-repl
`registerEnvironmentInitializer` seam with the existing `ENVIRONMENT_INITIALIZER` from
`lib/ptc-noargs.js`. Registration is attempted once per runtime provider and only when the runtime
reports `language === 'typescript'`, `programFormat === 'scoped-repl'`, and a registration function
exists. Unsupported runtimes skip with a warning. The initializer runs before the first program of
each new environment (a new owner, or a fresh environment after release or process loss); the
runtime reinstalls a fresh `tools` namespace before every program, so later programs in the same environment are not
covered, and programs are never rewritten. After the runtime admits its first run it refuses later
registration, so a late attempt degrades.

The plugin owns the returned disposer. Unloading or disabling the plugin, or replacing the runtime
provider, calls it; it cancels and drains every admitted run on that runtime and releases all shared
retained environments, affecting every session and consumer of that provider. If cleanup fails,
the disposer is kept and retried on the next lifecycle touch, because the provider blocks new
executions until disposal succeeds. This side effect is why the switch is opt-in and documented in
the README.

### Lifecycle and shared instances

Every wrapper and observer carries an instance owner token. After unload or provider replacement,
the retired `resolve` and `run` wrappers and the old `tools/execute` observer stop claiming,
changing budgets, or restoring methods. Disposing while an initializer release is already in
progress joins that release instead of starting a second one. When several plugin instances share
a runtime and one unloads, a surviving instance reinstalls its policy before the next root
`run_code` dispatch. Every compatibility default stays off.

## 6. Developer scanner and baseline

`tools/scan-ptc-errors.mjs` is a developer-only, read-only scan of local DSH session logs under
`$DSH_HOME/sessions` (or `~/.dsh/sessions`). It is not in the installed bundle (`tools` and
`test` are outside `files`) and needs no dependencies. It never writes a file, and
`tools/ptc-error-baseline.json` is neither read nor written. The old `--init` flag prints the
migration message and exits without scanning, because aggregation is now computed fresh on each
run and no baseline is needed.

The scanner selects one log per session: the numerically highest canonical generation
`session(.vN)?.jsonl(.zstd)?`, preferring plain over zstd on a tie, with a fallback to the newest
noncanonical `.jsonl*` file. It supports plain JSONL and zstd-compressed JSONL, counts malformed
lines and corrupt files, and never retains or prints record bodies. Tool results are read from
the current v4 first-class tool message and from the released v3 wrapper (`role: user`, source kind
`tool`, one `tool-result` block with a matching `toolCallId`) by extracting the wrapper's own
content and `isError`. Malformed wrappers, unknown roles, non-boolean `isError` values, and
unclassifiable rows are counted as malformed and skipped rather than guessed as successes; a
missing `isError` needs a recognized call identity to use the legacy run_code failure-envelope
fallback. Tool call pairing accepts DSH 0.3.0-rc.4 result ids (`message.toolCallId` and
`message.source.callId`) and legacy `message.callId`; conflicting ids leave the result unattributed
rather than pairing it with the wrong call. Result failures and PTC subcall failures are separate
streams.

Markers are counted only through `parseDiagnosticBlock` on the plugin-appended final content block;
raw tool output containing a valid-looking marker line, a nested error forwarded as one text body,
or a marker on a failed result carrying `recovered` never counts as assisted or recovered. Failures
are grouped into low-cardinality keys — `marker:<category>/<action>`, `code:<HOST_CODE>`, or
`unknown` — with bounded group and tool tables (overflow folds into `other` or the unknown tool
count). Repeats are counted only within one known group (`marker:*` or `code:*`); the `unknown`
and overflow `other` buckets report no repeats, and repeats are not evidence of retries or a shared
root cause. Times come from each record's `time`, not file mtimes; `--since N` bounds the scan
window inclusively and `--assist [hours]` (default 24) reports marker coverage in a second window;
the assistance denominator is all failures in that window, with recoveries kept out of failure
counts and the denominator. A `runtime/recovered` marker on a successful call is counted separately
as a recovery and never enters failure denominators; a failed result is never counted as recovered.
The `next same-tool call succeeded` figure is a proxy: it pairs a failure with the immediately
following completion of the same tool in the same source, time window, and session log, and pending
failures are cleared at each log's end. It is not a measured saving or a success rate. The scanner
prints only bounded aggregate keys, safe identifier-like tool names in `--verbose`, and counters; it
never prints raw errors, arguments, session or project names, or path-like tool names. Invalid
options and a missing sessions directory exit 2; a normal scan, `--help`, and `--init` exit 0. Tests
use synthetic logs in isolated temporary directories.

## DSH 0.3 notes

`engines.dsh` is a gate, not documentation: `@deepseek-ai/dsh-app-boot` checks it with
`semver.satisfies(version, range, { includePrerelease: true })`. The bundle declares
`^0.3.0-rc.1` and targets 0.3.0-rc.4.

The 0.3 host shapes the plugin in three places. `PreToolDecision` excludes an input rewrite and
`tools/execute` expects only `signal` replacement, so diagnostics read a settled result and the
compatibility layer patches only runtime provider methods instead of rewriting calls. The tool
registry under the PTC root holds only `run_code`, so the call's `definition` or `schema` is the
honest source for schema diagnosis. Cordis service proxies expose getters and method properties in
ways that can return a function, so `runtime.programFormat`, `runtime.language`,
`runtime.timeout`, and `retainsState` are read as a value or called when they arrive as functions,
and runtime patches target the provider behind the proxy, marked by a symbol and restored by
ownership rather than function identity.

A blocked post-execute decision rebuilds the failed message from its `feedback` blocks, so the
plugin keeps the original content blocks plus one diagnostic block and preserves the error identity
and contexts. A failed PTC subcall is turned into `new Error(result.error.message)` by the executor,
which is why the marker must appear in the content block the model reads. Local path evidence
resolves the sandbox policy lazily and falls back to generic advice when no reliable workspace root
is available. DSH 0.3 providers no longer raise the old retained-environment policy conflict; the
`recoverEnvironment` wrapper stays bounded to that exact rejection for older or alternative
providers.

## Limitations

- The default path is diagnosis only. A candidate is a proof under a full validator or a full
  re-parse, not a proof of intent, and it is never applied. An unmarked failure stays unmarked; the
  plugin cannot prove a diagnosis for every failure.
- Argument candidates require a complete validator from the DSH installation or an injected one.
  Without it, only conservative top-level suggestions are emitted and no `arguments` candidate is
  produced. Nested schemas and unions such as `oneOf` are not guessed at.
- Syntax advice exists only for a real parse failure on a TypeScript runtime with `syntaxCheck`;
  with a supported format, a failed call re-parses the original program and the re-parse, not the
  error text, decides. The reported position comes from known shapes and the stripper's message,
  not a full parser location. An unknown runtime language or an unsupported or missing format
  receives only a generic suggestion with no position or candidate, and only for an explicit
  syntax-error signal; a different named language receives no syntax diagnosis. A candidate
  exists only when re-parsing the whole program after one verified edit shape applied at one or
  more places succeeds.
- Local evidence needs `argRepair`, no remote host (`exec.host` unset), a known local tool and
  failure shape, and a workspace root reported by DSH. A remote-host call, unknown shape, or
  refusal skips it. When the reported root is missing or not an existing absolute directory, only
  that root is checked and the advice stays generic. Directory evidence samples at most 128 raw
  entries and quotes at most ten sorted visible entries; only a missing read with a complete
  sample can name one case-insensitive sibling. Paths outside the root, including through
  symlinks, are refused, and only the call's original path arguments are used.
- Marker counts and the scanner's next-call figure are proxy metrics. They are not success rates or
  measured savings, and a recovered marker reports an environment recovery and successful retry,
  not that the business goal was reached.
- Compatibility switches are opt-in and narrower than the removed automatic behaviors.
  `recoverEnvironment` matches only the exact policy rejection in the owning root dispatch and
  retries once. `unboundedInteractive` recognizes only a strict leading direct call shape, ignores
  programs over 256 Ki UTF-16 code units and text after the first 4096 UTF-16 code units, and never
  changes an explicit budget. Its cap is `min(runtime.timeout.maxMs, 600000)` ms.
  `ptcNoArgs` covers only the first program of each scoped-repl environment, is attempted once per
  runtime provider, and drains shared runtime state when its disposer runs. Unsupported runtimes
  log a warning and skip.
- The scanner depends on the recorded log format; malformed records, corrupt zstd files, and
  missing session directories are reported or skipped rather than repaired. It never writes the
  legacy baseline. There is no persistent state, cross-call learning, network request, telemetry, or
  runtime dependency.

## Credit

The scoped-repl initializer text comes from
[TLEWA/dsh-ptc-noargs](https://github.com/TLEWA/dsh-ptc-noargs) 0.2.1 (MIT); see
THIRD_PARTY_NOTICES.md.
