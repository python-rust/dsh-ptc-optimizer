# Design notes

This document records the implementation and the reasoning behind its safety checks. It
is aimed at contributors; user-facing behavior and installation are covered in the
[README](../README.md). References to DSH source files and internals were taken from
DSH 0.3.0-rc.x.

### What a repair must survive

Every repair runs inside a hook, so a second rule applies on top of provability: the hook
may never be the reason a call fails, and it may never turn a failure into a success. A
listener that does not own the decision resumes the chain exactly once, outside its own
`try`, because a second resume throws an error that replaces the real failure.

- A failure that is annotated keeps its `info`, and its message loses the `Error: `
  envelope the content block carries, because the pipeline rebuilds the message verbatim.
- A path is only normalised when the normal form names the same file. Folding `..` across
  a symbolic link does not: the kernel resolves the link first and its parent second.
- A learned bound comes from a validator message about a field the schema declares as a
  number. Any other text is just text, and a bound that was never real silently truncates.
- A per-call entry is retired on every outcome, including the rejections this plugin throws
  itself, because a thrown rejection ends in a final result and never reaches post-execute.
 - The deadline patch is restored by ownership, not by function identity: a service exposes
  method properties through a proxy, so an installed function is never `===` to the one read
  back, and an identity check either leaks the patch or restores nothing. The patch is written
  to the provider behind the proxy and taken off with `delete`, so the prototype method is
  visible again instead of a shim chain growing by one hop per reload.

A set of failures that kill a PTC-mode tool call before it does any work: escalation
arguments that cannot widen, an omitted binding argument, a program that does not parse,
argument shapes the tool's schema rejects, anchors and paths that do not match the disk,
an out-of-range read window, shell expansions inside a template literal, and a program
killed by its deadline while a human is still answering. Each one is a separate hook and
can be switched off. The order is deliberate: repair what can be proven, and report with
evidence only what cannot.

## 1. Escalation arguments that cannot widen

DSH validates `sandbox_permissions` / `justification` at execution time. A request
naming the call's own mode or a narrower one is not an escalation, and a
justification without a request drives nothing, so both are refused:

```
Error: sandbox escalation to "workspace-write" is not strictly wider than this call's current "danger-full-access" mode
Error: invalid justification: expected a non-empty sentence
```

The plugin listens on `tools/pre-execute`, compares the requested mode with the
policy that applies to that exact call, and removes the pair when it cannot widen
anything. A request that really widens — and carries a reason — stays untouched, so
DSH's own approval flow remains in charge. A pair whose justification is blank is
removed at any mode: none of the enforcing families can grant it, and the PTC
transport validates the pair before its own same-mode shortcut.

## 2. A binding call with no argument

`tools.job_list()` or `tools.job_list(undefined)` has no lossless JSON snapshot, so
the worker rejects it before the host sees the call:

```
binding arguments must be lossless JSON
```

On `tools/execute` the execution copy of a `run_code` program gets a one-line
prelude that clones the `tools` namespace and fills an omitted or `undefined` first
argument with `{}`. The model-visible code, the session log, and the frozen caller
object keep the original text. Two program formats need two preludes —
`function-body` allows a bare assignment, while `scoped-repl` reinstalls a fresh,
non-writable `tools` namespace before every program and needs `Object.defineProperty`.

## 3. A program that cannot be parsed

When a program does not parse — `{ offset: 1, limit: 83 }` written as
`{ offset: 1, 83 }` is the common shape — the runtime's strip pass rejects it and the
whole call reports only `code run failed (exception): Expected a semicolon`, with no
position, because `node:module`'s `stripTypeScriptTypes` does not report one.

The plugin runs the same function inside the same wrapper the runtime uses
(`async function __dsh_program__() { … }`) before dispatch. The wrapper matters — a
function body may use a top-level `return`, and a bare strip would reject it wrongly.

A program it can prove a repair for is repaired and dispatched, because a verified fix
costs the model nothing, while a rejection costs a round trip. The repair is the same
mechanism the locator uses: rewrite every instance of one shape that is invalid in
every context, and keep the result only when the stripper accepts it. So the code that
runs parses by construction and differs from the sent text only where the shape was.
The result then says what changed, at which line, and that only a separator or a
placeholder property name was inserted — the repair is syntactically proven, not
semantically verified. A program with no provable repair is rejected and never
dispatched.

The rejection also locates the spot. Without a parser, the locator looks for shapes
that are invalid in every context: a literal straight after another literal, a bare
value after a comma inside braces, a string that stops at an unescaped quote. It
repairs every instance of one such shape and asks the stripper again, so the reported
line is only claimed when that repair makes the whole program parse — a wrong reading
is never reported. A shape is named without being repaired when the repair would have to
invent data: a bare value in an object literal gets a position but no property name,
because `{ key: "a", "b" }` repaired with a placeholder becomes duplicate keys and the
first value disappears. When the repair leaves another error, a shape that is certainly
invalid is still named (with the note that more errors follow) up to two instances,
because a program full of the same suspicious shape is more likely a scanner artifact
than a finding. A rejection whose shape is unknown keeps the generic guidance: a
guess at a line number costs more than it saves.

One template literal whose boundary is off by one escape — the author wrote `` \` `` where
the literal was meant to close, or a bare `` ` `` where text was meant to continue — makes
the rest of the file prose, and the stripper then complains about whatever it met first
(`Expected ',', got 'async'`, `Unexpected character '：'`). The repair is a single character:
flip the backslash before one backtick. The plugin tries each one and keeps the result only
when exactly one of them makes the whole program parse; when two or more do, the program
does not say which boundary was meant, so nothing is rewritten and the failure names both
candidate lines instead (it applies to `locateProblem` and the rendered message alike).
The escape is removed as often as added, so `applyAll` can delete the character an instance
points at, and a repair that removes one says so in its note.

Some failures still have no shape to recognise. For those the plugin falls back to a
removal proof: it drops lines one at a time and asks the stripper again, so a line whose
absence makes the whole program parse is named without any understanding of the syntax. The
report says the evidence is about removal, not about the fix, and prints no caret because no
column was narrowed. The scan is bounded (260 lines) and only runs on a rejection no reading
explained.

Two more readings are proved by re-parsing rather than by shape, and both are applied only
when exactly one edit makes the whole program parse. A closer that does not match the
delimiter around it (`[a, b}`) is tried with each of the other two closers; a comma directly
before `)` — legal in a call argument list, illegal in a `for` head or a parenthesised
expression — is deleted. When neither has a single proven edit, the position is named and
nothing is changed.

A template literal that is never closed has the mirror shape: `` `cmd …" `` — the author's
fingers typed the string's quote where the template's backtick belonged — reads as one
unterminated template and the stripper reports no position. The repair is again one character,
proved by re-parsing over the first few quotes after the opening backtick; where a later
string would also close the template, both readings parse and nothing is rewritten.

The last reading is the opposite mistake: a string broken across lines. `"…` closed by the quote
at the end of its line reads the following lines as code, and the parser then complains about
the first token it meets (`Expected ',', got 'const'`) with no position. The evidence is an
escape sequence where no string is open — text such as `require(\"fs\")` cannot be read at all
— so the line is named. Nothing is rewritten: the text does not say where the string was
meant to close, and a missing quote has to be added.

Every reading is proved by applying it and re-parsing, and applying a reading rebuilds the
whole program once per instance — so a program with thousands of instances costs quadratic
copies. Measured: a 400 KB program holding 5120 quote candidates copied two gigabytes and held
the event loop for 6.8 seconds. The budget (`REPAIR_WORK`, 24 MiB of copying) is the same idea
as `BOUNDARY_WORK` and `SCAN_BYTES`: past it the reading is reported, never proved.

When none of those readings applies and the stripper still refuses the program without a
position, one count is left that cannot be wrong: the unescaped `"` on each line, outside
comments, templates and single-quoted strings. Pairing means an even number, so a program whose
only odd line is line 35 has one string there that never opened or never closed — which is
where the edit went wrong. The count names the line and quotes it; the fix stays with the
author, because an even count elsewhere says nothing about which quote is the leftover one.

A second shape has the same character: shell parameter expansion inside a template
literal. `${var#prefix}` reaches JavaScript as an interpolation whose expression contains
`#`, which no expression allows, so the whole program fails with `Unexpected token `#`.`
`Expected `}`` — usually far from the real line. Escaping the `$` is the repair, but only
for a substitution the shell would expand: `${name}`, `${name#…}`, `${name%…}`, `${name/…}`,
`${name:…}` and an indexed form of those. A substitution that is a broken expression but
not one of those — `${price +}`, `${a b}`, `${foo.}` — is a typo in JavaScript, and escaping
it would run a program that prints the text instead: those are reported, never rewritten.
## 4. A program that blocks on a human, an answer, or a peer

`run_code` carries an elapsed budget (120 s by default, capped by the deployment), and
several kinds of nested call block instead of spending it: `ask_user_question` waits for
the user, `wait_agent` waits for new input, `trellis_wait` (dsh-trellis) waits for a
subagent run, and an escalation request (`sandbox_permissions` + `justification`) on a
nested shell or file call waits for the user's approval. The budget wins:

```
Error: code run failed (timeout): execution timed out during execution (120000ms); retained variables were preserved
```

The question is lost, and so is its answer — while native mode has no such budget
and simply waits. The runtime contract already supports the native behaviour:
`PtcRunRequest.timeoutMs` accepts `null` for "no deadline", and the node provider
installs no timer at all when `spec.timeoutMs === null`. The tool's argument
validation only lets a model pass a positive number, so the null never reaches the
provider through `run_code`.

The plugin wraps the provider's `resolve()` — the step that turns a request into a
run spec — and resolves a program that references an interactive tool with no
deadline. Every other field is passed through, a spec that is already unbounded is
left alone, and a provider that rejects still throws its own error. The wrapper is
installed once per runtime service, marked so a reload never stacks a second one,
and restored when the plugin unloads.

The check has to happen when the program is resolved, before it runs, so no "a wait is
pending right now" signal exists yet. It looks at the program text with strings,
template literals, and comments blanked. A wait is recognised from a call shape
(`tools.ask_user_question(...)` or an alias call `ask_user_question(...)`), the qualified
reference used to bind an alias (`tools.ask_user_question`), an approval field being set,
or a blocking field with a value that can wait that long. Switching
`unboundedInteractive` off restores the plain budget; `interactiveTools`,
`approvalFields`, and `blockingFields` decide what counts as waiting.

`wait_agent` carries a second timer of its own. Its `timeout_ms` defaults to 30 s and
accepts 10 s through 1 h; when it fires the tool resolves `{ timedOut: true }` instead
of aborting, so lifting the program deadline alone still returns control while the
child is working. The plugin wraps the wait_agent definition a program dispatch
resolved: while that call resolves `{ timedOut: true }`, it can re-enter the official
execute. The official body keeps owning each attempt's inbox subscription, caller
signal, caller disposal, and plugin-unload rejection; new input ends an attempt with
`{ timedOut: false }`. The recorded arguments and `timeout_ms` stay
untouched. A wait outside a program (no program parent) keeps the ordinary timeout.

Re-entering without another subagent is unsafe: queued next-turn input cannot end the
official next-step wait either, so the current turn could never finish. The wrapper
therefore re-enters only while the caller's tree still has a live subagent activation.
It reads `ctx.get('subagents').capacityOf(caller)`: the count includes starting, resident,
stopping, and external child slots, while the tree root consumes none. A child caller's
own slot is subtracted because it cannot wake itself. When no other live subagent
remains, or the service or lookup is unavailable, the wrapper returns the official
`{ timedOut: true }` result instead of re-entering.

The wrapper is active when `unboundedInteractive` is on and `interactiveTools` still
names `wait_agent`; unloading the plugin stops an in-flight loop after its current
attempt and restores the definition it wrapped. A read-only definition is left on the
official behavior with a warning rather than failing the call.

An explicit call budget counts the same way. `timeoutMs: 600000` on a nested shell
command, or `wait: true` on a blocking read, is the author naming a ceiling at least
as long as the program default; resolving the program with no deadline lets the call
reach its own timeout instead of being preempted at 120 s. A budget equal to the
program's counts too: the program timer starts first (the nested call is dispatched
after the program begins), so it fires first and aborts the call — `dsh-tool-bash`
treats a caller abort as `tool call aborted` and kills the job, while without the
program timer its default `promoteOnTimeout` would have left the still-running
command as a background job and returned its id. The budget compared is the one this
`resolve()` would enforce (`run_code`'s own `timeoutMs`, else the provider default);
only a shorter call budget keeps that program deadline. `wait: false` and a bare
reference do not match, because the value is part of the shape.

The scoped-repl prelude is concatenated in front of the program without a newline, so
the program's first line reads `/* dsh-ptc-noargs */ (()=>{…})();const a = await
tools.trellis_wait(...)`. A line filter that drops comment lines would drop that whole
line and make the call invisible. Block comments are stripped before the line filter
instead; the prelude text is a verbatim third-party artifact, so the correction belongs
on the matching side.

An install attempt that finds no `resolve` (for example while the runtime service is
between lifetimes) returns nothing and leaves the slot open, so the next program
retries instead of running forever on the plain budget.


## 5. Arguments the tool's own schema rejects

`limit must be less than or equal to 2000`, `offset must be a number`, a positional
`tools.read("a.ts")`, or the `null`/`undefined` argument that reaches the host as a
non-object — each one is a call that never did any work, and each one is repairable
from the definition the tool registered. On `tools/pre-execute` the plugin reads that
definition and:

- maps positional values onto the declared properties, required ones first — but only
  when at most one property is required. `bash` declares `description` before `command`
  and requires both, so `bash("ls -la", "list files")` has no recoverable order and is
  left for the schema to reject rather than run `list files` as the command;
- coerces a value to the declared type (`offset: "2"`, `multi_select: "true"`);
- clamps a number to a declared `minimum` / `maximum`;
- moves a value supplied under the known alias `text` onto a required string property named
  `content` when the schema declares no `text` property. The only pair is `text` → `content`;
  a tool that declares both, makes `content` optional, or uses another name is left alone.

Argument text that failed to parse is kept by the pipeline as the raw string. It is never
read as a positional value: `{"pattern": "foo",}` mapped onto `pattern` would search for
that literal and could succeed with no matches, so it reaches the schema error instead.

A call that already matches its schema is never rewritten, and every change is noted in
the result.
A cap the schema does not declare — `read`'s line limit comes from configuration, not
from the schema — cannot be applied before the first rejection without guessing. So
the plugin learns it from the tool's own message (`limit must be less than or equal to
2000`) on `tools/post-execute` and clamps from the next call on; the first attempt of
a session still reports the tool's error.

## 6. A read path that does not exist

A missing file is one of the most frequent recoverable failures in a long session.
What the model needs is not the path it named but the directory that holds it. On
`tools/pre-execute`, when a `read` path does not exist, the plugin looks in the nearest
existing directory for an entry with the same name — the wrong-directory case — and reads that file instead, noting
the substitution in the result. When no such entry exists, the failure stands, but the
error message carries the listing that resolves it and up to three real files with
that name found below the directory.

An anchor that cannot be repaired is still explained. `old_string was not found` says nothing
about which of the three cases it is — the text is elsewhere in the file, it differs only in
indentation, or it was never in this version at all — and the model's next move depends on
which. The first non-blank line of the anchor is the cheap discriminator: count its exact
occurrences, then its whitespace-trimmed ones, and when there is exactly one, walk forward
until the file and the anchor disagree and quote both sides of that line. Nothing is
rewritten: a hint is what a repair could not be.

A rejected `apply_patch` gets the same treatment, for the same reason. Its error quotes
only the hunk's first old line after `does not match —`, so that line can exist in the file
while a later old line differs. The note says the old side must be one contiguous block
after each line's single marker (` ` context, `-` removal, `+` addition), that whitespace and
Unicode dash/quote/space variants are normalized, and that a file line which itself starts with
`-` is `-- …` as a removal and ` - …` as context. The patch is never rewritten: which text the
hunk meant is the caller's to prove by reading the file.

A `TypeError: "<…>" is not a function` is explained when the program text shows the shape.
The error quotes the whole string — often several KB of program text — so the message itself
does not name the mistake. Tokenizing the program finds a quoted string or template literal
directly before another template literal: valid tagged-template syntax, which calls the first
string. An unescaped backtick inside a long template produces exactly that; the note gives the
line and column of the second literal and says to escape the backticks that are text. Without
that adjacency nothing is claimed. The scanner collapses the quoted value to `TypeError: "…`
so programs that differ only in that text share one signature.

Two refusals are explained the same way because the tool's own wording points at the wrong
remedy. `spawn bash ENOENT` means the program or the working directory is missing, and names
neither; `bash` resolves `workdir` before the command runs, so a command that would create
its own directory never gets to start. For a local call the plugin stats the named workdir
(a relative one against the workspace root): when it is missing, the result names it, the
nearest existing directory and that directory's entries; when it is a file, it says so.
Remote calls are skipped — the host's own refusal names its directory. And when ripgrep
rejects a pattern for containing `\n`, its own advice is to enable `--multiline`, which the
`grep` tool's schema has no flag for; the note says the tool runs without multiline mode and
that a cross-line match needs a different route (`rg -U` through `bash`, or one-line
searches). Neither pattern is rewritten.

A read aimed at a directory fails as `not a regular file`, which names neither what the path
is nor what to call instead. The plugin stats the resolved path; when it is a directory, the
note says so, lists its entries (the same bounds as the missing-read listing), and points at
`glob` or a shell `ls`. A non-regular file that is not a directory is left to the tool's own message.

An MCP tool result in a PTC program is the object `{ content, structuredContent }`, but the
runtime's `inspect` prints the structured payload directly, so the value looks unwrapped.
When a program assigned a call to `tools.mcp__…` to a variable and then read a field outside
`content`/`structuredContent` off that variable while the failure says a property of
undefined was read, the note names the two envelope fields and the access to correct. Only
variables assigned from an MCP tool are considered; a different undefined dereference gets
nothing.

## DSH 0.3 notes

DSH 0.3.0-rc.1 changed three assumptions the plugin relied on.

`engines.dsh` is a gate, not documentation: `@deepseek-ai/dsh-app-boot` checks it with
`semver.satisfies(version, range, { includePrerelease: true })`, and `^0.2.3-alpha.2` expands to
`<0.3.0-0`, which excludes every 0.3 prerelease. A refused bundle is skipped while the profile
composes, so neither the bundle nor its rows exist and nothing says so in the GUI.

`ctx.tools.get` lost its third argument and gained a root scope: under the PTC root the registry
holds nothing but `run_code`, so a lookup for a nested call answers undefined. The call itself
now carries `definition` (and `schema` on transports with only a schema), which describes what
will actually dispatch — that is the honest source for a schema-driven repair.

`runtime.programFormat` is read through a Cordis proxy that re-wraps function-valued properties,
so a field that reads as a function must be called before it is compared; the format also
decides which prelude is injected, and a silent mismatch there means the no-argument prelude
never applies.

The retained-environment recovery in `environment.js` still matches the 0.2 message, which 0.3
no longer raises. There a mode or workspace change on a live worker disposes it and builds a
fresh one in the same `run` (`execution.ts:101-104`), so the variables disappear and a program
that names one fails with `ReferenceError`. The session is not left guessing: disposal notifies
the owner (`worker.ts:245,263`), and that is what queues the runtime's own
`fresh persistent PTC environment` reminder. Section 7 has the details; the wrapper stays for
providers that still refuse the change.

Delivering that text needs a block decision: the PTC executor hands a failed sub-call
to the program as `new Error(result.error.message)`, so content attached to the
result is discarded. A `tools/post-execute` block rebuilds the error from the content
it supplies, which is the only channel a program reads. Successful calls get their
notes as an extra content block instead.

A job id is session state, not a durable handle: `unknown job <id>` is what a poll returns for
the id of a job that belonged to an earlier session, or for one whose output was already
reported. Nothing in the call can be repaired — only a listing says what is live now — so the
result names `job_list` instead.

One PTC property decides a whole failure class here: a retained environment keeps its **scope**
between programs, so a program that binds `tools` itself (`const tools = [...]` to describe a
request, say) leaves that binding in place. Every later program in the session then reads an
array where the tool object should be, and fails with `tools.bash is not a function` at a line
that looks correct. The plugin names it both ways round: a program that binds `tools` is told
so while it still works, and a `tools.x is not a function` failure is explained only when `x`
is a registered tool — an unknown name fails identically with nothing shadowed, so that case
stays the caller's own mistake. A relative path is resolved against the
workspace root before any of this runs, because that is the base the file tools themselves
use; the repair then only has to decide what to do with the resolved path.
## 7. A retained environment whose sandbox policy changed

`enter_worktree` and `exit_worktree` move the session's working directory, and a
persistent PTC environment is bound at launch to the policy resolved then (mode,
workspace root, session id). What happens to the next `run_code` after a move depends
on the provider, and the two versions do not look alike.

**0.2** rejected it before any program code ran:

```
persistent PTC: release the retained environment before changing its sandbox policy
```

The runtime's contract says the caller releases the owner first, but no tool-path
component did it for a directory change, so every following program failed the same
way — including the `exit_worktree` call that would have moved the session back. The
plugin wraps `runtime.run` and answers only that exact rejection: it releases the
spec's `stateOwner` and runs the same resolved spec once more. Retrying is safe
because the rejection precedes execution, so no side effect can repeat, and because
the fresh worker is launched with the call's own policy. The result says the
environment was released, so a program that referred to a retained variable is not
surprising when it fails.

**0.3** does not reject. A live worker whose mode or workspace root differs is disposed
and replaced inside `run` (`execution.ts:101-104`), so the program runs and the
variables are gone. Not hearing about it, however, is not what happens: disposal runs
`worker.dispose()` → `terminate()`, and `terminate()` calls `stateLost` when the worker
had become ready (`worker.ts:245,263`), so `ptc-runtime/state-lost` does fire and the
registry queues its own `fresh persistent PTC environment` reminder for the next step
(`ptc.ts:225-227,338`). The idle path — the registry releasing the owner on
`workspace-root/change` when no program is running (`ptc.ts:769-774`) — goes through the
same release and therefore the same notification. Verified against 0.3.0-rc.1: entering
a worktree from a program aborts that program, the next program fails with
`ReferenceError`, and the reminder arrives.

So the result observer speaks for the cause: a successful `enter_worktree` or
`exit_worktree` in a session that has run at least one program, under a runtime that
reports `retainsState`, gains a note saying the environment retired with the root, that
files and completed external actions are untouched, and that a kept name fails with
`ReferenceError` until it is rebound. The host's reminder says the environment is fresh
and says nothing about what retired it; this note names the move. The call that moved the
root carries it because that is the only call that knows why; a failure is silent because
nothing moved, and a per-call runtime is silent because nothing could have been lost.
Against a provider that retains state without reporting loss, the note is also the only
warning.

The wrapper stays because a provider that still refuses the change needs it, and it
costs one identity check per run. With the DSH 0.3 provider it cannot fire: the mismatch
that used to raise is handled inside `run` by disposing the worker, so the message never
appears. The `recovered` note in the result observer is silent for the same reason.
Neither should be widened to the message that 0.3 does raise — `... before reusing it
from another Session` — because that one means the environment belongs to a different
session, where releasing it would discard another session's live state.

`PTC_RUNTIME_CONFLICT` alone is not enough: the same code covers "a program is already
running for this owner", and releasing that owner would abort a live program. The
message is compared in full, so a reworded rejection is a new signature to analyse
rather than a silently matching repair. Not retried: a spec without `stateOwner`, an
already-aborted run, a runtime that does not retain state, and a release that throws
(the original rejection stands).

## Why the reserved transport needs its own handling

`dsh-sandbox-noop-escalation@0.2.0` fixes the same escalation failure for registered
tools and can never fix it for `run_code`: it gates on `ctx.tools.get(name, agent)`,
and `run_code` is a reserved name that the tool registry refuses to register. The
lookup is always `undefined`, the plugin skips the tool, and PTC-mode calls keep
failing. This plugin treats the reserved transport as DSH's own escalating tool with
no definition lookup at all, while keeping the definition check for every other tool.

## Limitations

- It never widens access, approves anything, or invents a justification. Its only
  retry is the one after a stale environment is released (section 7); that rejection
  precedes execution, so the retry cannot repeat an effect. It rewrites arguments, an
  execution copy of a program, and a read path; program edits are limited to the
  syntax shapes listed above.
- The prelude covers TypeScript programs only. In `function-body` format it costs one
  line, so user-code line numbers shift by one; `scoped-repl` keeps them.
- `scoped-repl` requires re-injection per program; the environment initializer covers
  a retained environment's first program and its registration is best-effort.
- The environment recovery releases the owner's retained variables; that is the
  documented cost of a sandbox change, and the result says so. It matches the
  rejection text exactly, so a reworded message stops the repair until the scanner
  reports the new signature and the rule is updated.
- The deadline pass is lexical: a call shape, an alias reference, an approval field, or
  a blocking field with a long-enough value lifts the program's deadline. Strings,
  template literals, and comments are blanked first. Turn it off when a hard ceiling
  matters more than waiting on the user.
- `timeoutMs: null` is not only "no elapsed budget": the PTC executor derives the nested
  call allowance from the same field and uses `Infinity` when the deadline is null. That is
  why the matcher blanks strings, template literals and comments before looking for a call —
  a false match costs more than a missed wait.
- A call inside a `${…}` is invisible to the wait matcher: the matcher blanks template
  literals, so `\`x ${await tools.ask_user_question(…)\`` keeps the plain budget and can die
  mid-wait. Blanking the whole literal is the conservative reading — the alternative matches
  text that is not code — and this shape is intentionally not matched.
- The environment initializer is a runtime-wide singleton whose disposer would drain live
  environments for every owner, so its disposer is never held: after the plugin is disabled,
  new environments keep receiving the no-argument prelude until the runtime itself reloads.
- Argument rewriting works because `exec.arguments` is still mutable when `tools/pre-execute`
  runs; DSH documents the input as fixed and the decision type excludes a rewrite. A future
  release that freezes `exec` makes every repair here inert rather than wrong.
- Ignoring the wait_agent timeout depends on that resolved definition's execute staying
  writable and on the subagents service reporting `capacityOf` and `rootOf`. A read-only
  definition logs a warning and keeps the official timeout; a missing service or failed
  capacity lookup also keeps the official timeout. The program deadline is still lifted
  as before.
- The boundary proof is a single-character edit that makes the whole program parse, so it
  ranks with the other hypotheses: unique evidence only. Two parsable readings are reported,
  never guessed between.
- Only escalation fields are recognised as approval waits; any further tool that can
  block belongs in `interactiveTools` (the default list covers the human question, the
  agent wait, and dsh-trellis's `trellis_wait`).
- The syntax pass cannot report a position, because the stripper does not supply one;
  the line it names comes from the shape, not from the stripper.
- Schema-driven repairs rely on the definition being readable from `ctx.tools`. A tool
  registered without a JSON schema keeps its original arguments.
- A learned cap only applies to the same tool and field, and only after the tool named
  the bound once.
- A repaired read path is a guess bounded by "one entry with that name in the nearest
  existing directory"; the result always says which path was read.
- Every capability depends on `tools/pre-execute` / `tools/execute` receiving a
  mutable execution view and on the provider's `resolve()` being wrappable; a
  stricter upstream makes them skip with a warning.

## Credit

The prelude texts and the environment-initializer design come from
[TLEWA/dsh-ptc-noargs](https://github.com/TLEWA/dsh-ptc-noargs) 0.2.1 (MIT); see
THIRD_PARTY_NOTICES.md.
