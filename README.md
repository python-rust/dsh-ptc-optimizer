# dsh-ptc-optimizer

[中文](README.zh.md)

A community plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). It catches failing PTC (programmatic tool calling) tool calls and `run_code` programs before they reach the model as bare errors. When a fix can be verified, the plugin applies it to the execution copy; when it cannot, it adds evidence that makes the next attempt cheaper. This plugin is not shipped with DSH.

## Requirements

- DSH `0.3.0-rc.1` up to, but not including, `0.4.0`. The bundle declares `engines.dsh` as `^0.3.0-rc.1`; DSH checks this range at install and load time.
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

Once enabled, the plugin works through DSH tool hooks. It adds no tools, panels, or commands.

| Area | Effect |
| --- | --- |
| Escalation arguments | Removes `sandbox_permissions` and `justification` when they cannot widen the current mode. Requests that can widen still go through DSH's approval flow. |
| Binding calls | Fills an omitted or `undefined` first argument with `{}` in the execution copy of a `run_code` program. |
| Program syntax | Repairs shapes whose fix is proven by re-parsing the program with the runtime's own stripper. When no fix is proven, it reports the line, column, and a code frame. |
| Program deadlines | Resolves a program with no deadline when it calls an interactive tool or sets an approval or blocking field. |
| Subagent waits | A program's `wait_agent` call keeps waiting past its own timeout while another subagent is still live in its tree; once none is, the official timeout result stands. The official tool still owns interruption, cancellation, and cleanup. |
| Argument shapes | Maps positional arguments when the order is unambiguous, moves a `text` argument to `content` when the schema requires `content` and declares no `text`, coerces and clamps values to the registered schema, and derives a required `description` from a command. |
| Paths and anchors | Repairs whitespace-only edit anchors, normalizes path syntax, redirects a read or search to the nearest existing directory when the match is unique, and moves read windows that start past EOF. |
| Result notes | Explains failures that cannot be repaired, such as a missing workdir, reading a directory, JSON cut off by `read`, an MCP result read through the wrong field, a job id from another session, and shell expansions in template strings. |

Repairs apply to the call or program execution, not to the recorded text: the arguments and code the model sent stay as sent. When a repair or note is generated, it describes what changed or what was observed.

The full list of behaviors, their safeguards, and the reasoning behind them is in [docs/DESIGN.md](docs/DESIGN.md).

## Configuration

The plugin has no configuration page. Override the `ptc-optimizer` row in the profile patch, usually `$DSH_HOME/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: ptc-optimizer
  config:
    ptcNoArgs: false
    tools: [bash, write, edit, run_code]
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `tools` | `string[]` | `["bash", "pwsh", "write", "edit", "run_code"]` | Tools whose escalation arguments are checked. An empty array turns this guard off. |
| `ptcNoArgs` | `boolean` | `true` | Program support: prelude, pre-flight parse, and program repairs. `false` turns all of it off. |
| `syntaxCheck` | `boolean` | `true` | Pre-flight parse of `run_code` programs. |
| `syntaxRepair` | `boolean` | `true` | Apply a syntax repair when re-parsing proves it. `false` reports without rewriting. |
| `argRepair` | `boolean` | `true` | Argument, path, and anchor repairs and their result notes. |
| `unboundedInteractive` | `boolean` | `true` | Run programs that wait without a deadline, and let program `wait_agent` calls keep waiting past their own timeout while another subagent is still live. |
| `interactiveTools` | `string[]` | `["ask_user_question", "wait_agent", "trellis_wait"]` | Tool names treated as interactive when they appear in a call shape. |
| `blockingFields` | `string[]` | `["timeoutMs", "wait"]` | Fields whose value means the nested call can block. |
| `approvalFields` | `string[]` | `["sandbox_permissions"]` | Fields that can trigger an approval wait. |

## Behavior and limits

- Repairs avoid invention where possible: a syntax repair must make the program parse, a schema repair must satisfy the declared schema (a field-name alias is used only when the schema declares the target name and not the alias), and a path substitution must have a single match. These checks are syntactic or schema-based, not intent-based; read the result note if a change matters.
- The plugin does not approve escalations, widen permissions, or invent justifications. Requests that really widen go to DSH's approval flow unchanged.
- The interactive-deadline check is lexical. A wait hidden inside a `${…}` template substitution is not matched, and custom blocking tools need to be listed in `interactiveTools` or `blockingFields`.
- A program's `wait_agent` keeps the official inbox rules: new messages, completion notifications, and user steering end it; queued next-turn messages, unrelated inboxes, and agent status changes do not. Its `timeout_ms` validation is unchanged, and a native wait outside a program keeps the official timeout. Inside a program it re-enters only while another subagent is live in the caller's tree; with no other live subagent, the official timeout result stands.
- A read path may be redirected to a same-named file in the nearest existing directory. The result names the path that was read.
- The plugin may read local files named by a call to produce path, anchor, and directory guidance. It makes no network requests and sends no telemetry.
- Turning the plugin off removes its hooks and result notes. A program prelude registered in the running runtime can remain until DSH reloads.

## Development

Tests use the Node.js test runner and need no installed dependencies:

```sh
npm test
```

`npm run scan-errors` reads local DSH session logs under `$DSH_HOME` (or `~/.dsh`) and compares failure signatures. `tools/ptc-error-baseline.json` is generated locally and ignored by Git; create or rebuild it with `node tools/scan-ptc-errors.mjs --init`. The scanner also accepts `--since <days>`, `--verbose`, and `--assist <hours>`. The scanner and its baseline are developer tools; neither is part of the installed bundle (`tools` and `test` are not in `files`).

Runtime code is in `lib/`, display metadata in `locale/`, plugin detail pages and design notes in `docs/`, tests in `test/`, and the developer scanner in `tools/`.

## License

MIT. See [LICENSE](LICENSE). `lib/ptc-noargs.js` contains code from TLEWA/dsh-ptc-noargs (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
