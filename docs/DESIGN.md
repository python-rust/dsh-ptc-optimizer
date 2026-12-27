# Design notes

This document records the current implementation and the reasoning behind its safety checks. It
is aimed at contributors; user-facing behavior, installation, and migration are covered in the
[README](../README.md). References to DSH internals describe the target host, DSH 0.4.0-rc.1.

By default the plugin rewrites no programs, permissions, or original timeout values. Its single
argument rewrite is the full-access escalation guard: in a `danger-full-access` session it removes
`sandbox_permissions` and `justification` before dispatch, where no mode is wider and those fields
could only be a no-op or a validation error. It diagnoses settled failures and, because
`waitForUser` defaults to true, may route a qualifying root `run_code` dispatch through a runtime
copy whose budget pauses during the actual `ask_user_question` tool dispatch, including its
argument-validation phase, and resumes when that call settles; a validation rejection releases the
pause immediately. The same clock pauses while an approval requested by a matching subcall of that
run is pending, and while a matching `wait_agent` child dispatch runs. After a program's
`wait_agent` call reports `{ timedOut: true }`, the plugin re-enters that official wait while
another live subagent remains in its tree. The three legacy runtime capabilities remain explicit,
off-by-default switches; `waitForUser: false` with those three switches off removes the runtime
observer, the `wait_agent` definition wrapper, and the other wrappers, but the full-access guard
and result diagnostics remain.

### What a diagnostic must survive

Every diagnostic runs inside a hook, so one rule sits above everything else: the hook may never be
the reason a call fails, and it may never turn a failure into a success.

- A listener that does not own the decision resumes the chain exactly once. A diagnostic exception
  is logged as a warning and the original decision is returned unchanged.
- Only a direct or outer (`exec.parent === undefined`) failed result may change, and only by
  appending one independent text block through a plain native accept decision's `content`. The
  original blocks, including any `Error: ` prefix, stay in place; `isError`, `error`, `error.info`,
  `meta`, contexts, and the failure's other fields stay host-owned. The plugin never returns
  `block`, never replaces `content` or `value`, and never calls `deferContext`.
- The decision is bounded by the plugin's own observation window. It can verify the native accept
  decision, original content, `error`/`info`, `meta`, existing contexts, and visible text; it
  appends only when the settled result is still a failure and those observed result fields still
  match its bounded snapshot, there is no content/value replacement, no existing marker, and no
  detectable rewrite or redaction. Nested in-place changes are included
  when they can be compared safely; an over-limit, unreadable, or otherwise unsafe comparison does
  not append. It cannot guarantee detecting arbitrary third-party changes or changes made by
  handlers that have not run yet. A block decision, a replaced content or value, or a
  rewrite/redaction the plugin can detect in that window passes through without an injected
  diagnostic, and an existing marker is never duplicated. Child call results, decisions, errors,
  and content are never changed.
- Nothing is written to disk, no real log is recorded, and no cross-call result is learned.
  Association state is per instance, token-keyed, and bounded; shared runtime state is limited to
  reference-counted provider wrappers and the official initializer.

## 1. Default boundary and failure transport

`lib/index.js` always registers the read-only `tools/post-execute` and synchronous `tools/result`
listeners, plus the full-access escalation guard's `tools/pre-execute` listener described below.
Diagnostic code reads the settled result and the call arguments, and never mutates
`exec`, its arguments, the program, a tool definition, permissions, an original resolved limit,
or the original signal. There is no other `tools/pre-execute` hook, no pre-flight rejection, and no
injection of a program prelude. The default `waitForUser` value additionally installs the shared
runtime observer from section 5: a qualifying root dispatch is routed through the local pausable
wait clock, which pauses for a dispatched `ask_user_question` or `wait_agent` and for an approval
requested by a matching child dispatch, and the observer wraps the shared `wait_agent` definition
for program calls. That clock, its prepended `approval/request` watcher, the `wait_agent` wrapper,
and the full-access escalation guard are the execution-time effects that are on by default. With
`waitForUser: false` and the three legacy switches off, no runtime observer or wrapper is installed;
the full-access guard and result diagnostics remain.

The full-access escalation guard (`lib/full-access.js`) is one deliberate exception to the
no-rewrite rule (the other is the `wait_agent` definition wrapper described in section 5), and it
is narrower than the old automatic escalation removal: it acts only when
`sandboxPolicy.resolve({ session })` returns `danger-full-access`. No mode is wider than that, so
`validateEscalationArgs` and `approveEscalation` can only treat the pair as a no-op or reject it;
removing `sandbox_permissions` and `justification` therefore changes no effective mode, permission,
or approval opportunity. It applies to every tool, including third-party tools that reuse the
field names, because in full access none of them can grant anything through those fields. The
listener is prepended so arguments are settled before other policy reads them; it always resumes
the chain exactly once, and a failing policy resolve or an unwritable execution object warns and
leaves the call unchanged. Confined modes, widening requests in those modes, unknown modes, and
unresolvable policies stay untouched. The guard has no switch and is not gated by `tools`.

This boundary follows the host, not a preference for smaller patches. DSH 0.4.0-rc.1's
`PreToolDecision` excludes input rewriting, and `tools/execute` expects a replacement of
`signal` only. `exec.arguments` is mutable in the current scheduler, but that mutability is not
a stable API. Rewrites that depended on it could change intent: mapping positional arguments,
dropping fields, clamping a number, moving a read window, or rewriting a syntax shape all prove
something syntactic, and none proves what the caller meant. A rejected call with exact evidence
keeps the decision with the caller; a silently changed call can succeed with the wrong effect.

Earlier releases rewrote calls before dispatch. Those automatic rewrites remain removed except
for the full-access guard; the legacy compatibility switches in section 5 cover only the bounded
runtime cases they name, while `waitForUser` adds the default-on human-wait budget (a dispatched
question and an approval requested by a matching child). Tests assert the opposite where it
matters outside full access: arguments stay untouched, failures stay failures, and only evidence
or the explicit recovery notice is added.

### Transport of a failure diagnostic

When a direct or outer (`exec.parent === undefined`) failure reaches the listener, `adapt` accepts
it only while all of these hold: the settled result is still a failure; the downstream decision is
a plain native `accept` with no own `content` or `value`; bounded snapshots of the original content,
`error`, `error.info`, `meta`, existing `additionalContexts`, and visible text still
match (nested in-place changes count when they can be compared safely); the failure still has
visible text; and neither the content nor `error.message` already carries a valid marker. A failed
result with `meta` is eligible: `accept.content` changes only the content array the host applies, so
`isError`, `error`/`info`, `meta`, and contexts remain host-owned. A downstream handler may add
`additionalContexts` to the accept decision; it is allowed and retained, while the plugin adds none.
If the comparison exceeds its bounds, is unreadable, or is otherwise unsafe, no marker is appended.
The plugin does not rebuild the failure message, strip the `Error: ` envelope, merge contexts, or
write `info`. Child calls never enter this path. This check covers only what the plugin can observe
in its own window; changes by third parties or by handlers that have not yet run cannot always be
detected.

Then `diagnoseFailure` returns at most one structured diagnosis. If a unique, eligible child
failure is associated it is diagnosed with the child's definition and result. Otherwise the direct
or outer result is used, except that a `ToolCallError` wrapper with no unique association stays
silent unless it is the exact native pre-dispatch binding rejection and no child failure was
observed. `renderDiagnostic` turns that into one marker line, and
`appendDiagnostic` returns a copy of the accept decision whose `content` is the original blocks
followed by one text block containing a leading newline and the marker. The host swaps only
content; every other field remains as authored. A block decision, content/value replacement, or a
rewrite/redaction detectable in the plugin's observation window is returned untouched, so no marker
enters a result it can see was hidden or replaced. Changes made outside that window cannot always
be observed. A failed call that really released its retained environment but has no matching
diagnosis still gets one `runtime/suggested` release note through the same path when it is an
eligible, non-refused, non-cancelled root failure; with a matching suggestion or candidate, the
release note is appended inside that same marker.

A success receives no failure diagnostic. For a real runtime recovery, the listener appends the
`runtime/recovered` marker through a native accept only when the compatibility layer recorded that
exact call, the decision did not block or replace content/value, and the content carries no
existing marker. A block decision, a replaced value or content, or a detectable rewrite is passed
through untouched; changes outside the observation window cannot always be observed. The recovery
notice is not a failure diagnosis and never overrides downstream authority.

### Recovery bookkeeping

`lib/runtime.js` records a recovered root `run_code` execution in a per-instance `WeakSet` keyed
by the exact `exec` object. `index.js` calls `takeRecovery(exec)` in a `finally` around `next()`, so
the flag is read and cleared even when the chain throws or another listener replaces the result.
Appending it still depends on the native-accept conditions above. Concurrent calls for the same
agent therefore cannot consume or inherit one another's marker.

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

Historical root markers written by earlier versions under the same protocol remain readable from
the same final standalone block; the scanner does not discard them and does not try to infer a
plugin version from a marker.

## 3. Configuration and compatibility switches

`resolveConfig` keeps the historical keys, types, defaults for analysis, and `TypeError` checks.
The switches now split cleanly between analysis and execution:

| Key | Default | Effect |
| --- | --- | --- |
| `tools` | `["bash", "pwsh", "write", "edit", "run_code"]` | Which tools' escalation failures receive advice; also gates escalation hints. The full-access escalation guard is not gated by this list. No permission change. |
| `argRepair` | `true` | Argument diagnosis, local path/anchor evidence, and argument/anchor hints. No rewrite. |
| `syntaxCheck` | `true` | On demand, re-parse a failed `run_code` program for a supported format and a failure that does not already establish execution. Parser positions come only from the parser; heuristic results are clues, and verified candidate coordinates are edit points. No pre-flight parse. |
| `syntaxRepair` | `true` | With `syntaxCheck`, include a verified syntax candidate. Never applied. |
| `waitForUser` | `true` | Default wait handling: for an eligible root `run_code` call with a finite budget, pause the execution budget during the actual `ask_user_question` or `wait_agent` tool dispatch, including `ask_user_question`'s argument-validation phase, and while an approval requested by a matching child dispatch is pending; a validation rejection or an approval settlement releases the corresponding pause. A program `wait_agent` call re-enters the official wait after `{ timedOut: true }` while another live subagent remains. Queueing and ordinary execution still count. Independent of the legacy switches. |
| `ptcNoArgs` | `false` | Opt-in compatibility: scoped-repl environment initializer. |
| `unboundedInteractive` | `false` | Opt-in compatibility: bounded budget raise for a direct interactive first call. |
| `recoverEnvironment` | `false` | Opt-in compatibility: exact-conflict environment release and one retry. |
| `interactiveTools` | `["ask_user_question", "wait_agent", "trellis_wait"]` | Tools recognized by `unboundedInteractive`. |
| `blockingFields`, `approvalFields` | old defaults | Accepted for configuration compatibility; the bounded policy never reads argument fields. |

`waitForUser` defaults to true; the three legacy compatibility switches stay false by default.
Any active runtime capability, including the default `waitForUser`, installs the runtime observer
described in section 5, and `waitForUser` also registers its prepended `approval/request` watcher
and wraps the shared `wait_agent` definition for program calls. Only `waitForUser: false` together
with `ptcNoArgs`, `unboundedInteractive`, and `recoverEnvironment` all false makes
`installRuntime` inert and leaves the plugin with only the always-on full-access guard and
result diagnostics. An old configuration with `true` values parses, but it triggers only the
narrow compatibility behavior described below; no switch restores an automatic argument rewrite.

## 4. Argument diagnosis and failure evidence

`lib/advice.js` implements the synchronous `diagnoseFailure(ctx, exec, result, config)`. It
returns `undefined` for a success, for text that already has a marker, for a structured refusal,
or when no shape matches. A structured refusal — approval, abort/cancellation, permission/denied,
unavailable/unsupported, auto-review, or host rejection unless the same identity names validation
— takes priority over message text, so argument- or path-shaped prose cannot override it. Without
a structured refusal identity, leading abort/cancel text still suppresses diagnosis and refusal
text still suppresses local evidence. A root `run_code` failure recognized as a program failure
(including runtime failure evidence) skips its own argument and local-file diagnosis (`programOnly`);
a matched child's own definition and result are diagnosed only through the association path.
Otherwise the remaining failure selects exactly one diagnosis in a fixed order:

1. **Argument validation.** When `argRepair` is on and no structured refusal applies, a host
   validation rejection (`INVALID_ARGS`, or `invalid arguments:` without a structured refusal)
   leads to `diagnoseArguments` on the call's schema.
2. **Program syntax.** When `syntaxCheck` is on and the call is `run_code`, a known TypeScript
   runtime with a supported format (`function-body`, `repl`, `script`, `scoped-repl`) re-parses
   the original code after a non-refused, code-bearing failure that does not already prove the
   program ran; an actual parse failure is
   required, so a valid program that failed at runtime (for example `JSON.parse`) gets no syntax
   diagnosis. An unknown language or an unsupported/missing format gets only a generic suggestion
   with no location or candidate, and only for an explicit syntax-error signal such as
   `code run failed (syntax error)` or `ERR_INVALID_TYPESCRIPT_SYNTAX`; a different named
   language gets no syntax diagnosis. Programs over 256 KiB (UTF-8 bytes) are not handed to
   parsing, clue detection, or program-based hints; text-only hints can still run. Only the parser
   message supplies an error position; unconfirmed shape, deletion, or other heuristic results are
   described as clues with no error line or column. A candidate's coordinates, if shown, are its
   re-parse-proven edit point, not a parser position. `line 0` is never invented. Non-erasable
   TypeScript (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`) gets a generic explanation and no location or
   candidate.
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
re-parses the original program on demand when the failure does not already establish that the
program ran and trusts that re-parse, not the error text; a program that parses is never given
syntax advice.

`locateProblem` recognizes shapes that are invalid in every context and confirms a reading when
applying it makes the whole program parse; its internal results can carry offsets, an explanation,
whether more errors follow, ambiguity, or a removal-only proof. Only the parser message supplies an
error position; unconfirmed shape, deletion, and quote-pairing results are rendered as clues
without a numeric error line or column. A candidate's recorded position, when shown, is only the
re-parse-proven edit point, never a parser position. The old guess that inferred a stray backslash
outside a string, and positions such as `line 0`, are not emitted. When `syntaxRepair` is on,
`candidateSyntaxFix`
returns one repair reading: one edit shape — inserting, replacing, or removing one character or
separator — applied at one or more places (`applyAll` applies the same shape at each recorded
offset), with the whole program re-parsed before the candidate is offered. The diagnostic is marked
`candidate` and says it was not applied or executed; without `syntaxRepair` the suggestion is
reported alone. A stripper refusal caused by non-erasable TypeScript
(`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`) is reported as a generic limitation without location or
candidate. The program text is never changed, and a candidate is never claimed unless the re-parse
succeeds.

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

`lib/hints.js` gives at most one hint per failure from the failure evidence and, for select
shapes, the sent program. Text at and after a `Captured output:` section and stack frames is
ignored; a quoted sentence in a program log or another exception cannot supply a hint, and several
shapes require a match at the failure head rather than anywhere in the message. The retained
shapes include escalation pairs that cannot widen (only when the tool is in
`tools`; in full access the guard removes the pair before dispatch, so this advice appears only
in confined or unresolvable modes), binding calls without a lossless argument, a query list over a tool's per-call cap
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
Only when `ptcNoArgs`, `unboundedInteractive`, `recoverEnvironment`, and `waitForUser` are all
false does it return an inert object: it never reads `ctx.get('ptcRuntime')`, registers no hook or
initializer, changes no definition or timeout, and `takeRecovery` always returns false. Because
`waitForUser` defaults true, the default configuration is not inert; the three legacy switches
remain opt-in. The full-access guard is not part of this layer: `lib/index.js` installs it
unconditionally, so it remains active even when this runtime adapter is inert.

With at least one runtime capability active, it registers one `tools/execute` observer.
Before a root `run_code` dispatch, the instance joins the provider-wide runtime scope in
`lib/runtime-scope.js`. That module reference-counts the shared `resolve`/`run` wrappers and the
official environment-initializer slot per provider. The policy of a dispatch comes from the
observers that joined it: budget tools are the union of its `unboundedInteractive` observers,
recovery needs a `recoverEnvironment` observer in the same dispatch, and the wait guard
needs a `waitForUser` observer there. The observer never rewrites `exec` or its arguments; when
`waitForUser` is on it may wrap the shared `wait_agent` definition for a program call, as
described below. Compatibility failures are logged and degrade only that capability; they never
change the host's spec or block diagnostics. `dispose` is asynchronous: it removes the observer, drops
this instance out of live dispatch participation, and releases its provider references.

### `waitForUser: true` — pause for real waits

`waitForUser` defaults true. `lib/question-wait.js` owns the per-run pausable budget, and the
dispatch gate in `lib/runtime-scope.js` delegates only for an active root `run_code` dispatch, the
exact spec resolved through the tracked provider for that dispatch, the dispatch's own program and
allowed owner, and a `waitForUser` observer. The run must also have a finite positive numeric
`timeoutMs`, a real, usable `ask_user_question` or `wait_agent` binding, and a valid external
signal if present. `ask_user_question` is preferred when both bindings exist.
Qualification is structural and never inspects program text.

For a qualified spec, the run gets an equivalent pausable clock without changing the original
spec. The budget keeps counting while the program runs and while the `ask_user_question` sub-tool
is queued to start. It pauses while the real `ask_user_question` or `wait_agent` tool is being
dispatched, including `ask_user_question`'s argument-validation phase, and ends the pause when that
call settles; a request rejected in validation releases the pause immediately. The remaining budget continues once that call settles.
This pause point is observable from the actual sub-tool dispatch after queueing, not from when the
program requested it.
No fixed timeout is applied to human waiting, and question content is not read. Program text is never
inspected, so dynamically resolved tool names and tool references retained from earlier programs
are covered by their real calls. External cancellation is forwarded immediately, and the external
signal, spec, bindings, resolve result, returned answer/skip values, and `maxSubCalls` quota are not
changed. An invalid or already-aborted external signal, a missing binding, a missing finite budget,
or an ineligible dispatch keeps the original run. The internal execution copy is not promised to
be identified with the original spec. Recovery reuses the clock across its retry. A matching
`wait_agent` child dispatch pauses the clock through the same child-dispatch wait context; a
program `wait_agent` call that re-enters the official wait (see the next subsection) stays inside
that dispatch, so its budget remains paused until the wait settles. With all four runtime switches
false (`waitForUser: false` plus the three legacy switches), `installRuntime` is inert.

The same clock covers an approval wait. Around every child `tools/execute` dispatch whose
`exec.parent.token` matches the run's registered host token, `lib/runtime-scope.js` enters that
run's wait context in `AsyncLocalStorage`; `lib/runtime.js` prepends one `approval/request`
listener that, inside such a context, pauses the clock for the whole answerer chain and resumes on
every settlement, including a synchronous throw and an asynchronous rejection. The listener is
read-only: it never claims the request, reads its fields, or changes the outcome, and it exists
only while `waitForUser` is on. A widening `sandbox_permissions` retry on a subcall is the
motivating case: DSH asks for approval inside the child's tool body, which is inside the wait
context, so the human decision no longer consumes the program's budget. An approval requested
before the child dispatch (a pre-execute `ask` decision on that child) or outside a matching child
has no wait context and keeps the ordinary budget. This is why the plugin does not need the old
lexical approval-field kludge, and `approvalFields` stays a parsed, unused compatibility key.

### `wait_agent` — program waits beyond their own timeout

`lib/wait-agent.js` restores the 0.19 program wait adapter for `waitForUser` (default true).
The factory `createWaitAgentUnbounded` mutates the resolved `wait_agent` definition's `execute`
in place at the first matching child `tools/execute` dispatch; the runtime observer does this
only for `exec.parent !== undefined` and only when `waitForUser` is enabled. The wrapper calls
the original execute with the same arguments and execution object. Native calls
(`exec.parent === undefined`) pass straight through to the original timeout. Rejections and
non-timeout results, including `{ timedOut: false }`, are returned unchanged. After an official
`{ timedOut: true }` it calls `hasLiveSubagent(ctx, exec.agent)`:

- `ctx.get('subagents').capacityOf(caller).running` must be a positive integer;
- `rootOf(caller)` equal to the caller marks the tree root (which consumes no capacity slot);
  otherwise the caller is a child occupying one slot, so `running > 1`;
- a missing service, a missing method, or a throwing lookup reports no live subagent.

While at least one other live subagent remains, the wrapper re-enters the same definition
execute with the same args and `exec`. This keeps the official tool owning its inbox
subscription, settlement, cancellation, caller disposal, and plugin-unload rejection. With no
live subagent the official `{ timedOut: true }` result stands, so the loop cannot block forever
on input nobody can send. No `timeout_ms` is rewritten. `dispose` stops an in-flight loop after
its current attempt and restores `execute` only when it is still the installed wrapper; a
wrapper installed later by someone else is left alone. A read-only definition warns and keeps
the official timeout.

The matching child `tools/execute` dispatch also pauses the pausable run budget
(`observeChildDispatch` treats `wait_agent` like `ask_user_question`). Because the wrapper's
retry loop lives inside that dispatch body, the pause covers every attempt and is released
when the wait settles; cancellation and abort still take effect independently of the clock.
With `waitForUser: false` there is no definition wrapper, no budget pause for this wait, and no
`wait_agent`-based clock qualification.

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
then retries the same resolved spec once. With `waitForUser` active, the guard wraps both attempts
in one invocation; the retry reuses the guard's runtime copy and clock, while the policy checks and
notification still inspect the original spec, so the retry gets no fresh budget. A failed release
rethrows the original rejection, and an abort during release skips the retry. The recovery flag is
recorded only after the retried run's
promise resolves without throwing; a rejected retry propagates its own error and records no
recovery. A resolved run that still yields a failed tool result takes the failure path in section
1: it gets its one eligible failure marker with the loss note folded into it, or a
`runtime/suggested` release note when no diagnosis matched, and never `recovered`. The marker is
appended through the native accept path in section 1; a block, replacement, or rewrite detectable
in the plugin's observation window still receives no notice, while changes outside that window
cannot always be observed. The flag is stored on the exact `exec` and reaches the result as
described in section 1. DSH 0.4 providers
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
call; a dispatch claims once and stops matching after it settles. Only `timeoutMs` changes, to
`min(runtime.timeout.maxMs, 600000)`, never to `null`. An explicit `timeoutMs` (including `null`)
on the call is preserved even when the resolve request omits it (that resolve is still recorded for
recovery matching), an existing budget at or above the cap is preserved, and a missing cap leaves
the spec alone. Later statements, aliases, optional chaining, destructuring, `return`, nested or
conditional calls, strings, templates, and regexes are never inspected; field keys such as
`timeoutMs`, `wait`, and `sandbox_permissions` are ordinary arguments. `approvalFields` and
`blockingFields` remain parseable but the policy never reads them. This switch does not itself
wrap `wait_agent` or change its native timeout; the separate `waitForUser` adapter owns that
description above, and no workflow or nested runtime call is touched. The resolved budget only
determines whether to raise it. When raised, the new budget is
`min(runtime.timeout.maxMs, 600000)` ms.
This source-shape rule belongs only to `unboundedInteractive`; `waitForUser` follows the actual
`ask_user_question` and `wait_agent` dispatches and the actual approval request of a matching
subcall, and never reads program text.

### `ptcNoArgs: true` — one initializer per environment

The only no-argument compatibility left uses DSH's official scoped-repl
`registerEnvironmentInitializer` seam with the existing `ENVIRONMENT_INITIALIZER` from
`lib/ptc-noargs.js`. The provider coordinator shares this official slot across enabling instances
and attempts registration once per runtime provider, only when the runtime reports
`language === 'typescript'`, `programFormat === 'scoped-repl'`, and a registration function
exists. Unsupported runtimes skip with a warning. The shared initializer runs before the first
program of each new environment (a new owner, or a fresh environment after release or process
loss); the runtime reinstalls a fresh `tools` namespace before every program, so later programs in
the same environment are not covered, and programs are never rewritten. After the runtime admits
its first run it refuses later registration, so a late attempt degrades.

The coordinator keeps the returned disposer. It is called only when the last enabling instance
releases its reference or the runtime provider is replaced; it cancels and drains every admitted
run on that runtime and releases all shared retained environments, affecting every session and
consumer of that provider. Removing one of several enabling instances does not drain it. If
cleanup fails, the disposer is kept and retried on the next lifecycle touch, because the provider
blocks new executions until disposal succeeds. This side effect is why the switch is opt-in and
documented in the README.

### Lifecycle and shared instances

Every wrapper and observer carries an instance owner token. After unload or provider replacement,
the retired `resolve` and `run` wrappers and the old `tools/execute` observer stop claiming,
changing budgets, or restoring methods. Disposing while an initializer release is already in
progress joins that release instead of starting a second one.

`lib/runtime-scope.js` keeps the shared installation state in a WeakMap keyed by the unwrapped
runtime provider: registrations, reference counts for the budget wrapper, root-spec recorder, and
run wrapper, and the official initializer slot. Dispatch state is held in an `AsyncLocalStorage`
store bound to the exact root execution; observers later in the same waterfall join one dispatch
record. Budget tools are the union of that dispatch's `unboundedInteractive` observers, recovery
requires a `recoverEnvironment` observer in the dispatch, and question waiting requires a
`waitForUser` observer there. Observers for another execution, a nested call, or another provider
cannot see or consume the claim.

Installation is reference-counted. Each wrapper is installed once per provider and restored when
its last relevant reference is released; the initializer is released only by its last holder.
An instance that unloads or whose provider is replaced drops out of live dispatch participation
immediately, while shared wrappers remain for other holders. Ownership checks refuse to restore a
method replaced by another owner; unexpected or repeated release is idempotent; capability failures
warn and degrade only that capability. The default `waitForUser` follows this model as do the three
legacy opt-ins; the legacy three remain off by default.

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
fallback. Tool call pairing accepts DSH 0.4.0-rc.1 result ids (`message.toolCallId` and
`message.source.callId`) and legacy `message.callId`; conflicting ids leave the result unattributed
rather than pairing it with the wrong call. Result failures and PTC subcall failures are separate
streams: root `tool/result` rows are the model-facing feedback channel, while PTC subcall rows are
log-only observations. Counts are reported per source and never combined into one rate.

Markers are counted only through `parseDiagnosticBlock` on the plugin-appended final standalone
content block; raw tool output containing a valid-looking marker line, a nested error forwarded as
one text body, or a marker on a failed result carrying `recovered` never counts as assisted or
recovered. Root result markers and subcall log-only markers are reported separately; a subcall
marker never enters root counts, and no combined help, benefit, or repair rate is computed.
Historical root markers using the same protocol remain readable from the final standalone block;
the scanner does not infer a plugin version. Failures
are grouped into low-cardinality keys — `marker:<category>/<action>`, `code:<HOST_CODE>`, or
`unknown` — with bounded group and tool tables (overflow folds into `other` or the unknown tool
count). Repeats are counted only within one known group (`marker:*` or `code:*`); the `unknown`
and overflow `other` buckets report no repeats, and repeats are not evidence of retries or a shared
root cause. Times come from each record's `time`, not file mtimes; `--since N` bounds the scan
window inclusively and `--assist [hours]` (default 24) reports per-source marker counts for a second
window; each source's denominator is its own failures in that window, with recoveries kept out of
failure counts and denominators. A `runtime/recovered` marker on a successful call is counted
separately as a recovery and never enters failure denominators; a failed result is never counted
as recovered. The time-adjacent later same-tool completion observation is not a recovery, repair,
help effect, or benefit: it pairs a failure with the immediately following completion of the same
non-`run_code` tool in the same source, time window, and session log, and pending failures are
cleared at each log's end. `run_code` is excluded because a later successful program may be
unrelated. The scanner
prints only bounded aggregate keys, safe identifier-like tool names in `--verbose`, and counters; it
never prints raw errors, arguments, session or project names, or path-like tool names. Invalid
options and a missing sessions directory exit 2; a normal scan, `--help`, and `--init` exit 0. Tests
use synthetic logs in isolated temporary directories.

## DSH 0.4 notes

`engines.dsh` is a gate, not documentation: `@deepseek-ai/dsh-app-boot` checks it with
`semver.satisfies(version, range, { includePrerelease: true })`. The bundle declares
`^0.4.0-rc.1` and targets 0.4.0-rc.1.

The 0.4 host shapes the plugin in three places. `PreToolDecision` excludes an input rewrite and
`tools/execute` expects only `signal` replacement, so diagnostics read a settled result and the
compatibility layer patches only runtime provider methods instead of rewriting calls. The tool
registry under the PTC root holds only `run_code`, so the call's `definition` or `schema` is the
honest source for schema diagnosis. Cordis service proxies expose getters and method properties in
ways that can return a function, so `runtime.programFormat`, `runtime.language`,
`runtime.timeout`, and `retainsState` are read as a value or called when they arrive as functions,
and runtime patches target the provider behind the proxy, marked by a symbol and restored by
ownership rather than function identity.

DSH 0.4's Node PTC runtime always evaluates programs in `scoped-repl` with `retainsState: true`;
cross-call state retention is selected by `PtcRunRequest.stateOwner`, which `run_code` supplies for
standing-policy root calls and omits for one-time sandbox escalations and nested programs under a
shared active runtime. The plugin's root-dispatch matching accepts an omitted owner only together
with the real `run_code` tools binding markers, so the 0.4 omission does not widen eligibility.
`lib/advice.js` reads the workspace root from `sandboxPolicy.resolve(...).workspaceRoot`, which
DSH 0.4's sandbox policy still returns; the plugin does not call the `workspaceFiles` Remote API
or read `WorkspaceFileScope`.

A post-execute accept is applied by the host by replacing only the authored result's content array;
the plugin appends one block through `accept.content` and therefore preserves the original blocks,
`isError`, `error`/`info`, `meta`, contexts, and the program-visible error text. Earlier versions
used a `block` decision, which rebuilt the failed message from `feedback` and could change what a
PTC program caught. A failed PTC subcall is turned into `new Error(result.error.message)` by the
executor; because the plugin never changes that message, caught program behavior is unchanged. A
unique association can only add the marker to the outer result. Local path evidence resolves the
sandbox policy lazily and falls back to generic advice when no reliable workspace root is
available. DSH 0.4's legacy `ask_user_question` has no timeout of its own while the runtime timer
is closed, so `waitForUser` does not change host timers; it gives an eligible resolved run an
equivalent pausable clock and pauses while the real question-tool dispatch is in flight, including
its argument-validation phase; a validation rejection releases the pause immediately. It never
reads program text. A PTC child call reaches the host pipeline's execute stage, so a sandbox
escalation approval made inside that tool body runs inside the child's wait context and is
covered; a pre-execute `ask` decision on the child is made before that stage and is not.
DSH 0.4 providers no
longer raise the old retained-environment policy conflict; the `recoverEnvironment` wrapper stays
bounded to that exact rejection for older or alternative providers.

## Limitations

- The default path is not pure diagnostics: `waitForUser` defaults on and may install the shared
  runtime observer and run an eligible root `run_code` call with a pausable runtime copy, and the
  full-access escalation guard is always installed and removes the escalation pair only in
  `danger-full-access`. Outside that mode the plugin does not rewrite calls or permissions, and
  failure diagnostics remain read-only. `waitForUser: false` with all three legacy switches off
  removes the runtime observer and wrappers but leaves the guard and diagnostics; no configuration
  is pure diagnostics. A candidate is a proof under a full validator or a full re-parse, not a
  proof of intent, and it is never applied. An unmarked failure stays unmarked; the plugin cannot
  prove a diagnosis for every failure.
- Argument candidates require a complete validator from the DSH installation or an injected one.
  Without it, only conservative top-level suggestions are emitted and no `arguments` candidate is
  produced. Nested schemas and unions such as `oneOf` are not guessed at.
- Syntax advice exists only for a real parse failure on a TypeScript runtime with `syntaxCheck`,
  on a supported format, and when the failure does not already establish that the program ran; the
  failed call re-parses the original program on demand, and the re-parse, not the error text,
  decides. Only the parser message supplies an error position. Unconfirmed shape, quote-pairing, or
  deletion evidence is a clue without an error line or column, never a parser position, and no
  `line 0` is emitted; a candidate's coordinates, when shown, are its re-parse-proven edit point,
  not a parser position. Non-erasable TypeScript gets no location or candidate. An unknown runtime
  language or
  an unsupported or missing format receives only a generic suggestion with no position or candidate,
  and only for an explicit syntax-error signal; a different named language receives no syntax
  diagnosis. A candidate exists only when re-parsing the whole program after one verified edit
  shape applied at one or more places succeeds.
- Local evidence needs `argRepair`, no remote host (`exec.host` unset), a known local tool and
  failure shape, and a workspace root reported by DSH. A remote-host call, unknown shape, or
  refusal skips it. When the reported root is missing or not an existing absolute directory, only
  that root is checked and the advice stays generic. Directory evidence samples at most 128 raw
  entries and quotes at most ten sorted visible entries; only a missing read with a complete
  sample can name one case-insensitive sibling. Paths outside the root, including through
  symlinks, are refused, and only the call's original path arguments are used.
- Marker counts and the scanner's time-adjacent completion figure are descriptive proxy metrics.
  They are not success, help, benefit, or repair rates or measured savings. Root result markers
  and subcall log-only markers are kept apart, `run_code` is excluded from adjacency pairing, and
  a recovered marker reports an environment recovery and successful retry, not that the business
  goal was reached.
- `waitForUser` is on by default and pauses the execution budget for an eligible root
  `run_code` call with a finite budget and a real `ask_user_question` or `wait_agent` binding. The
  pause begins with the actual matching tool dispatch (`ask_user_question` includes its
  argument-validation phase) and ends when that call settles; a request rejected in validation
  releases the pause immediately. Queueing before dispatch and ordinary program execution keep
  consuming the budget. A program `wait_agent` call re-enters the official wait after
  `{ timedOut: true }` while another live subagent remains in its tree; without one, the official
  timeout result stands, and native calls keep the official timeout. The same clock pauses while an
  approval requested by a matching child dispatch is pending and resumes on any settlement, so an
  approval made by a subcall's tool body (a widening `sandbox_permissions` retry, for example) is
  excluded from the budget. An approval requested before that child dispatch or outside a matching
  child is not covered; the watcher never reads or changes the decision. Question text is not
  read, program text is not inspected, and `wait_agent` waiting uses the same clock. Explicit
  `timeoutMs` still sets the execution budget, and remaining time, cancellation, and subcall
  limits continue to apply after that call settles. Original resolve results, the original spec,
  returned values, and the `maxSubCalls` quota are unchanged; the internal runtime copy is not
  promised to be the same object, and a recovery retry reuses the clock. `waitForUser: false` with
  the three legacy switches off is the configuration that removes all runtime wrappers; the
  full-access guard and result diagnostics remain.
- The three legacy compatibility switches are opt-in and narrower than the removed automatic behaviors.
  `recoverEnvironment` matches only the exact policy rejection in the owning root dispatch and
  retries once. `unboundedInteractive` recognizes only a strict leading direct call shape, ignores
  programs over 256 Ki UTF-16 code units and text after the first 4096 UTF-16 code units, and never
  changes an explicit budget. Its cap is `min(runtime.timeout.maxMs, 600000)` ms.
  `ptcNoArgs` covers only the first program of each scoped-repl environment, is attempted once per
  runtime provider, is shared by enabling instances, and drains shared runtime state only when its
  last holder's disposer runs. Unsupported runtimes log a warning and skip. Shared runtime
  capabilities are reference-counted per provider; dispatch policy comes only from the observers
  that joined that dispatch, and releasing one instance cannot clear another holder's wrapper.
- The scanner depends on the recorded log format; malformed records, corrupt zstd files, and
  missing session directories are reported or skipped rather than repaired. It never writes the
  legacy baseline. There is no on-disk state, cross-call result learning, network request,
  telemetry, or runtime dependency.

## Credit

The scoped-repl initializer text comes from
[TLEWA/dsh-ptc-noargs](https://github.com/TLEWA/dsh-ptc-noargs) 0.2.1 (MIT); see
THIRD_PARTY_NOTICES.md.
