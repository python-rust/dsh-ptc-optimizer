# dsh-ptc-optimizer

[中文](README.zh.md)

A community plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). When a PTC (programmatic tool calling) tool call or `run_code` program fails in a recognizable way, it adds at most one diagnostic: a compact marker plus a short explanation of what failed and what to try next. The default path changes nothing before a call runs and attempts no retry, so a failed call stays failed. This plugin is not shipped with DSH.

## Requirements

- DSH `0.3.0-rc.1` up to, but not including, `0.4.0`, built for the `0.3.0-rc.4` APIs. The bundle declares `engines.dsh` as `^0.3.0-rc.1`; DSH checks this range at install and load time.
- Node.js `^24.22.3 || >=26.13.1`, the same range DSH declares. The plugin has no runtime dependencies and no build step or install scripts.

## Install

### In DSH

1. Open **Plugins** in the sidebar.
2. Select **Add plugin**, or choose **Install a third-party plugin** from the menu beside it.
3. Enter `github:python-rust/dsh-ptc-optimizer` and confirm. To pin a revision, append `#<commit>`, for example `github:python-rust/dsh-ptc-optimizer#<40-character-commit>`.
4. Select **Enable now** after installation, or turn on **PTC call optimizer** on the bundle page.

### From the CLI

Install the plugin into the profile you launch DSH with:

```sh
dsh plugin --profile <profile> add github:python-rust/dsh-ptc-optimizer
```

To work from a checkout instead, point the profile at the local directory:

```sh
git clone https://github.com/python-rust/dsh-ptc-optimizer
dsh plugin --profile <profile> add ./dsh-ptc-optimizer
```

DSH does not offer registry-style updates for Git installs. Install a newer commit to upgrade.

## What it does

Once enabled, the plugin works through DSH tool hooks. It adds no tools, panels, or commands, makes no network requests, and sends no telemetry. By default it acts only after a call finishes: a successful call is left untouched, and a failed result can receive one diagnostic. The failure itself is kept, along with DSH's existing sandbox, approval, block, replace, and redaction handling.

| Category | What a diagnostic covers |
| --- | --- |
| `arguments` | Failed argument validation and tool argument limits. Reports missing or undeclared top-level fields, type mismatches, or a query list over the tool's cap; when a complete schema validator accepts a lossless conversion of top-level numeric or boolean fields, the diagnostic is a `candidate`. A complex root schema is declined entirely. |
| `syntax` | A `run_code` program that failed to parse on a TypeScript runtime. Names the reported location and, with `syntaxRepair`, can add a candidate reading proven by re-parsing the whole program. On a TypeScript runtime with a supported format, a failed call is re-parsed rather than judged by its error text, so a valid program that failed for another reason (such as `JSON.parse`) gets no syntax diagnosis. An unknown runtime language or an unsupported or missing format gets only a generic suggestion, without a location or candidate, and only for an explicit syntax-error signal such as `code run failed (syntax error)` or `ERR_INVALID_TYPESCRIPT_SYNTAX`; a different named language gets no syntax diagnosis. Programs over 256 KiB (UTF-8 bytes) are not parsed for syntax advice; text-only hints can still run. The program is never rewritten. |
| `path` | A read or search path that does not exist, a read path that is a directory, a read offset past the end, or a missing working directory, with nearby entries when a reliable workspace root exists. Paths are never rewritten. |
| `anchor` | An edit `old_string` that does not match the file or matches more than once, naming where the anchor and the file diverge. Nothing is rewritten. |
| `runtime` | Retained-environment recovery and runtime state, including the `recovered` marker after a successful opt-in recovery. |
| `usage` | PTC usage failures, such as escalation arguments that cannot widen, binding calls without a lossless argument, a rejected patch hunk, JSON cut by `read`, MCP result envelopes, regex syntax, and a shadowed `tools` binding. |

Every diagnostic carries a marker in a fixed form:

```
[ptc-diag v1 <category>/<action>] <message>
```

Rendered diagnostics are single lines whose message is in English. Examples:

```
[ptc-diag v1 arguments/suggested] missing required field `file_path`; suggestion only, arguments were not changed
[ptc-diag v1 arguments/candidate] shadow candidate (validated, not executed): convert `limit` to an integer
[ptc-diag v1 runtime/suggested] The retained environment was released before this failed call, so its environment variables were reset and earlier program state is gone.
```

The action says what the diagnostic is:

- `suggested`: advice for the next attempt. Nothing was applied.
- `candidate`: a shadow candidate that passed full schema validation or a re-parse of the whole program, used only by the `arguments` and `syntax` categories. It was not executed; it only names a change the caller can make.
- `recovered`: an opt-in runtime setting actually released a retained environment, retried the call once, and the retried call returned a successful tool result. Variables and resources kept from earlier programs are gone. It reports the runtime recovery, not that the business goal was reached. A retry whose promise rejects records no recovery; a retried call that still fails gets its failure diagnostic (or a `runtime/suggested` release note) instead of `recovered`.

`suggested` is available in every category; `candidate` only in `arguments` and `syntax`; `recovered` only in `runtime`. Markers contain only the format version, category, and action. They never include original arguments, program text, or file contents. A failure without a marker is not counted as assisted, and counts of markers are proxy metrics rather than success rates.

If no diagnostic applies, the failed result is returned unchanged. A successful call gets no diagnostic, except for the `recovered` marker when a runtime compatibility setting really released the retained environment, retried once, and the retried result was a success.

## Configuration

The plugin has no configuration page. Override the `ptc-optimizer` row in the profile patch, usually `$DSH_HOME/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: ptc-optimizer
  config:
    tools: [bash, write, edit, run_code]
    argRepair: true
    syntaxCheck: true
    syntaxRepair: true
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `tools` | `string[]` | `["bash", "pwsh", "write", "edit", "run_code"]` | Tools whose escalation failures get advice. An empty array turns that advice off. |
| `argRepair` | `boolean` | `true` | Analyze failed arguments, paths, and anchors and emit their diagnostics. No argument, path, or anchor is rewritten. |
| `syntaxCheck` | `boolean` | `true` | Parse a `run_code` program after a syntax failure to report its location. There is no pre-flight parse and no rewrite. |
| `syntaxRepair` | `boolean` | `true` | With `syntaxCheck`, add a candidate reading proven by re-parsing. Marked `candidate`, never applied. |
| `ptcNoArgs` | `boolean` | `false` | Opt-in compatibility: register DSH's environment initializer for a `scoped-repl` runtime once, covering the first program of each environment only. |
| `unboundedInteractive` | `boolean` | `false` | Opt-in compatibility: raise a `run_code` call's budget to `min(runtime.timeout.maxMs, 600000)` ms when its first top-level statement directly awaits a configured interactive tool through the request's binding namespace (usually `tools`), the call sets no `timeoutMs`, and DSH reports a reliable limit. |
| `recoverEnvironment` | `boolean` | `false` | Opt-in compatibility: release a retained environment after the exact pre-execution policy-conflict rejection in the root `run_code` dispatch and retry once. |
| `interactiveTools` | `string[]` | `["ask_user_question", "wait_agent", "trellis_wait"]` | Tools whose direct calls count as interactive for `unboundedInteractive`. |
| `blockingFields` | `string[]` | `["timeoutMs", "wait"]` | Accepted for configuration compatibility; no longer changes timeouts or waits. |
| `approvalFields` | `string[]` | `["sandbox_permissions"]` | Accepted for configuration compatibility; no longer changes timeouts or waits. |

## Upgrading from earlier versions

Earlier releases rewrote calls before they ran. By default this release only diagnoses failures: the pre-execution hooks and automatic rewrites are removed from the default path, and the optional compatibility switches below cover only the limited runtime cases they name.

- Old automatic escalation-argument removal, per-program binding preludes, positional argument mapping, the `text` → `content` alias, coercion, clamping, truncation, derived `description`, cross-call learned caps, anchor, path, search and read-window changes, syntax rewriting, unbounded deadline lifting (replaced by the bounded `unboundedInteractive` compatibility below), and `wait_agent` extension are gone. A failure that would have been rewritten stays a failure, with a diagnostic where one applies. By default the plugin no longer writes `exec.arguments`, programs, tool definitions, permissions, or timeouts. With an opt-in compatibility switch enabled, bounded budget raising or runtime-environment changes can still occur as described below.
- Config keys keep their names, types, and type checks. `argRepair`, `syntaxCheck`, and `syntaxRepair` keep the default `true` and now enable analysis only. `tools` now controls escalation advice.
- `ptcNoArgs` now defaults to `false`. An old `true` enables only the scoped-repl environment initializer once per runtime; it no longer injects a prelude into every program, so binding calls after the first program of an environment are not normalized.
- `unboundedInteractive` now defaults to `false`. An old `true` enables only the bounded budget raise described above. It no longer lifts deadlines by matching field names, never sets a `null` deadline, changes no `wait_agent` definition, and does nothing without a reliable host limit.
- `recoverEnvironment` is new and defaults to `false`. Set it to `true` to keep the old pre-execution environment recovery for the exact policy-conflict rejection, with one retry after a successful release. DSH 0.3 providers usually rebuild the environment themselves instead of rejecting, so this switch mainly covers providers that still reject.
- The developer scanner is read-only: it neither reads nor writes `tools/ptc-error-baseline.json`, and `--init` prints migration guidance instead of writing a baseline.

## Behavior and limits

- No automatic repair and no retry by default. By default calls, programs, permissions, and timeouts stay as sent, and a failed call stays failed. With `unboundedInteractive` enabled, the effective program budget can be raised as described below without changing an explicit `timeoutMs`; that is the only timeout change. The only retry is the once-only environment retry after a release when `recoverEnvironment: true` matches.
- At most one diagnostic per failed call. A failed result that carries `meta` is left untouched, because replacing it with a blocking decision would drop host metadata. If a downstream listener already blocked or replaced the failure content, the result passes through unchanged, and an existing marker is not duplicated. Unknown failures and successful calls are unchanged.
- Structured failure identities take priority. Approval, cancellation/abort, permission/denied, unavailable/unsupported, auto-review, and host-rejection errors pass through without a diagnosis even when their text looks like an argument or path failure; a rejection identity that also names validation is not a refusal. Without a structured refusal identity, leading abort/cancel text still suppresses diagnosis, refusal text still suppresses local evidence, and an explicit `INVALID_ARGS` code or `invalid arguments:` message can still reach argument diagnosis.
- Local evidence is considered only for failures of the local tools `read`, `edit`, `grep`, `glob`, and `bash`, and only when `argRepair` is on and the call is not a remote-host call (`exec.host` is unset). Remote-host calls, unrecognized tools or failure shapes, and refusals skip local evidence before any root check. Only the path arguments the call supplied are used, never paths parsed out of error text; paths outside the root, including through symlinks or `..`, are refused. Directory evidence samples at most 128 raw entries and quotes up to 10 sorted visible entries; only a missing read can name one regular file whose name differs only by letter case, and only when the sample is complete. Without a reliable root, the plugin only verifies whether the host-reported root is an existing absolute directory; it does not resolve the target path or list a directory, and the diagnostic stays generic. Unrelated file content is not quoted. Nothing is written to disk, and no real log is recorded.
- Compatibility settings are separate from diagnostics and off by default. When one is enabled, the plugin also registers a read-only `tools/execute` observer and installs the matching runtime-provider wrappers; it does not directly rewrite submitted arguments, and program text and tool definitions stay unchanged. The opt-in budget switch can still raise the effective runtime budget through its wrapper. A failure in the compatibility layer does not stop a diagnostic or the original call. When an instance unloads or its runtime provider is replaced, its retired wrappers and observer stop acting; when instances share a runtime, a surviving instance reinstalls the policy before the next root `run_code` dispatch.
- Schema diagnosis is conservative and top-level only. The root schema must be simple and object-rooted; a complex or unrecognized root schema (for example `$ref`, `anyOf`, `oneOf`, `allOf`, `nullable`, or `patternProperties`) is declined entirely, including suggestions. With a complete validator available from the DSH installation, an `arguments` diagnostic is a `candidate` only when the original arguments fail validation and lossless conversion of top-level fields — canonical integer text to `number`/`integer`, or "true"/"false" to `boolean` — makes the full schema pass; without that validator, only suggestions are given and no `candidate` is produced. Within a simple root, unknown field structures, nested values, and unions are left to the validator rather than guessed at, and messages name fields and expected types without echoing supplied values.
- `ptcNoArgs` covers `scoped-repl` programs with TypeScript and a runtime that supports the environment initializer; `function-body` programs are not covered. It runs once before the first program of each environment, and later programs in the same environment do not get it. The initializer's disposer drains shared runtime state when the plugin unloads or the runtime provider is replaced, affecting every session on that runtime; if draining fails it is retried later while the host blocks new executions.
- `unboundedInteractive` recognizes only a program of at most 256 Ki UTF-16 code units whose first top-level statement is exactly `await <namespace>.NAME(` or `const`/`let`/`var x = await <namespace>.NAME(` after optional whitespace or comments, where the request binds `<namespace>` (usually `tools`) as a global with an own function `NAME` listed in the configured interactive tools. Only the first 4096 UTF-16 code units are tokenized. Aliases, `return`, optional chaining, destructuring, later statements, nested or conditional calls, and field keys such as `timeoutMs`, `wait`, and `sandbox_permissions` do not count. Only the first resolve of the root `run_code` dispatch is eligible, and it must pass through the tracked runtime provider, name the dispatch's own program, and not name another agent as state owner; a non-matching resolve leaves the claim available. An explicit `timeoutMs` (including `null`) on the call always wins, even when the resolve request omits it. The raise is to `min(runtime.timeout.maxMs, 600000)` ms when `runtime.timeout.maxMs` is a reliable positive finite host maximum, the call sets no `timeoutMs`, and the resolved budget is below that cap; without a reliable cap, or when the current budget already meets or exceeds it, the budget is unchanged. `approvalFields` and `blockingFields` do not extend waits.
- `recoverEnvironment` matches only the exact pre-execution `PTC_RUNTIME_CONFLICT` policy rejection during the active root `run_code` dispatch, needs a run that was not aborted, a run spec resolved by that dispatch whose program is the call's code, the call's agent as state owner, and a provider that retains state and can release it. A failed release keeps the original error, and an abort during release skips the retry. The `recovered` marker appears only when the release and retry happened, the retried run resolved without throwing, and the tool result was a success. A rejected retry records no recovery. A retried call that still fails never gets `recovered`: it keeps one marker, with ` Environment released; variables lost.` appended to its suggestion or candidate, or a `runtime/suggested` release note when no diagnosis matched. The marker reports the runtime recovery, not that the business goal was reached.
- `wait_agent` keeps its official timeout and behavior; the plugin no longer wraps or re-enters it.
- Turning the plugin off removes its hooks and diagnostics. If `ptcNoArgs` registered the runtime initializer, unloading also drains the shared runtime as described above.

## Development

Tests use the Node.js test runner and need no installed dependencies:

```sh
npm test
```

Tests use synthetic fixtures in temporary directories and never read real session logs or modify a baseline. `npm run scan-errors` reads local DSH session logs under `$DSH_HOME` (or `~/.dsh`) and is read-only. It aggregates structured diagnostic markers, host error codes, and low-cardinality unknown failures, keeps result failures and subcall failures apart, reads both current and released v3 log shapes, and limits the report to the requested time window. A marker counts only when it is the plugin-appended final diagnostic block; marker-looking text in raw tool output or a nested error does not count. It reports same-group repeat counts and a "next call to the same tool succeeded" proxy; these are proxy metrics, not retries, shared root causes, real savings, or success rates. A `runtime/recovered` marker on a successful call is counted separately as a recovery, and a failed result is never counted as recovered. It never writes files and neither reads nor writes `tools/ptc-error-baseline.json`; an existing baseline is left untouched. The scanner accepts `--since <days>`, `--assist [hours]` (default `24`), `--verbose`, and `--help`; the old `--init` prints migration guidance, scans nothing, and writes nothing. JSONL and zstd-compressed session logs are supported. The scanner is a developer tool; neither `tools` nor `test` is part of the installed bundle (`files`).

Runtime code is in `lib/`, display metadata in `locale/`, plugin detail pages and design notes in `docs/`, tests in `test/`, and the developer scanner in `tools/`.

## License

MIT. See [LICENSE](LICENSE). `lib/ptc-noargs.js` contains code from TLEWA/dsh-ptc-noargs (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
