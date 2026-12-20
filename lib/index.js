/**
 * dsh-ptc-optimizer
 *
 * Two PTC-mode argument failures that make a call die before it does anything.
 *
 * 1. sandbox_permissions / justification that cannot widen anything. Models whose
 *    native shell tool has the same field names (GPT/Codex-style ones) fill the
 *    pair on every call. DSH accepts it only when it names the call's own mode or
 *    a strictly wider one, and only with a non-empty justification; otherwise the
 *    call is refused with
 *      sandbox escalation to "workspace-write" is not strictly wider than this
 *      call's current "danger-full-access" mode
 *      invalid justification: expected a non-empty sentence
 *    This plugin removes the pair in `tools/pre-execute` when it provably cannot
 *    widen the call. A request that really widens is never touched, so DSH's own
 *    approval still handles it.
 *
 * 2. A PTC binding call with no argument: `tools.job_list()` or
 *    `tools.job_list(undefined)`. The worker snapshots every binding call's
 *    arguments as lossless JSON before the host sees the call, and `undefined`
 *    has no such snapshot, so it answers
 *      binding arguments must be lossless JSON
 *    The prelude in ./ptc-noargs.js, injected into the execution copy of the
 *    program by the `tools/execute` waterfall, fills an omitted/undefined first
 *    argument with `{}` — the arguments object every binding expects.
 *
 * Why a second guard instead of dsh-sandbox-noop-escalation@0.2.0: that plugin
 * gates on `ctx.tools.get(name, agent)`. The PTC mode transport `run_code` is a
 * RESERVED name — `ToolsService.register()` throws for it ("reserved for the PTC
 * mode presentation transport") and `PtcExecutor` holds its definition in a
 * private field — so the lookup returns undefined for exactly the tool every
 * PTC-mode call goes through, and the plugin silently skips it. Here the reserved
 * name is treated as DSH's own escalating transport with no definition lookup;
 * every other tool keeps the registry-definition check, so a third-party tool that
 * merely reuses the field names is still left alone.
 */

import { stripTypeScriptTypes } from 'node:module';
import { DEFAULT_APPROVAL_FIELDS, DEFAULT_BLOCKING_FIELDS, DEFAULT_INTERACTIVE_TOOLS, installUnboundedDeadline } from './deadline.js';
import { installRetainedEnvironmentRecovery } from './environment.js';
import { declaresToolsHint, notesFor, textOf } from './hints.js';
import { unwrapService } from './service-patch.js';
import { deriveRequiredDescription, learnBound, propertySpecs, repairArguments } from './arguments.js';
import { describeAnchorMiss, repairEditAnchor } from './anchors.js';
import { clampReadWindow, describeMissingRead, describeMissingWorkdir, describeReadDirectory, normalizePathArg, repairReadPath, repairSearchPath, resolvePath } from './paths.js';
import { formatSyntaxRejection, repairSyntax, syntaxProblem } from './syntax.js';
import { ENVIRONMENT_INITIALIZER, PRELUDE_MARKER, hasModuleStatement, injectPrelude, injectScopedReplPrelude } from './ptc-noargs.js';
import { WAIT_AGENT_NAME, createWaitAgentUnbounded, hasLiveSubagent } from './wait-agent.js';

export const name = 'ptc-optimizer';

/**
 * Rejection for a program whose first statement is a static `import` or `export`.
 *
 * A PTC program is evaluated as a script, so the statement cannot exist there at all; the
 * dynamic form is an expression and works. Rejecting here keeps the message about the model's
 * own line rather than about the stripper's wrapper.
 */
const MODULE_REJECTION = 'code run failed (syntax error): a PTC program is evaluated as a script, so a static import'
  + ' or export cannot appear in it.\nUse the dynamic form instead — `const { readFileSync } = await import("node:fs")`'
  + ' — or a tool call.\nThe program did not run and no tool was called; send it again without the static statement.';

/**
 * `tools` carries both hooks: the pre-execute guard and the execute prelude.
 * `sandboxPolicy` is read lazily, so a composition without it keeps the
 * no-argument fix instead of losing the whole plugin.
 */
export const inject = ['tools'];

/** The reserved PTC mode transport name; it is never registered as a tool. */
const RESERVED_TRANSPORT = 'run_code';

/** Sandbox modes from narrowest to widest. */
export const SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access']);

/** The widest mode: nothing can be requested beyond it, so any request is a no-op. */
const WIDEST_MODE = SANDBOX_MODES[SANDBOX_MODES.length - 1];

/** DSH-native tools that implement the escalation contract. */
export const DEFAULT_TOOLS = Object.freeze(['bash', 'pwsh', 'write', 'edit', RESERVED_TRANSPORT]);

/** Codex's shell tool uses the same field names; `use_default` means "no request". */
const NO_REQUEST_VALUES = Object.freeze(['use_default']);

const RANK = new Map(SANDBOX_MODES.map((mode, index) => [mode, index]));

/** @param {unknown} value */
function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

/**
 * Normalize a mode spelling: models occasionally send `Workspace-Write` or padded text.
 * @param {unknown} value
 * @returns {string | undefined} the lower-case trimmed spelling, or undefined.
 */
function spelling(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : undefined;
}

/** True for a mode spelling DSH recognizes. @param {unknown} value */
export function isSandboxMode(value) {
  return RANK.has(spelling(value));
}

/** True when a `sandbox_permissions` value asks for nothing at all. @param {unknown} value */
export function isNoRequest(value) {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  const text = value.trim().toLowerCase();
  return text === '' || NO_REQUEST_VALUES.includes(text);
}

/** True when a justification carries no reason (blank, or whitespace only). @param {unknown} value */
function isBlankReason(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

/**
 * Decide what to do with one call's escalation fields.
 *
 * - `none`: the call carries neither field.
 * - `strip`: the fields cannot widen the current mode; remove `keys`.
 * - `keep`: leave the call untouched for DSH to approve or reject.
 *
 * @param {Record<string, unknown>} args - the call arguments.
 * @param {unknown} currentMode - the call's standing sandbox mode, when known.
 * @returns {{ kind: 'none' } | { kind: 'strip', keys: string[], reason: string } | { kind: 'keep', reason: string }}
 */
export function classify(args, currentMode) {
  const hasMode = args.sandbox_permissions !== undefined;
  const hasReason = args.justification !== undefined;
  if (!hasMode && !hasReason) return { kind: 'none' };
  const both = () => (hasReason ? ['sandbox_permissions', 'justification'] : ['sandbox_permissions']);
  // Asking for nothing is a no-op whatever the current mode is.
  if (hasMode && isNoRequest(args.sandbox_permissions)) return { kind: 'strip', keys: both(), reason: 'no-request-value' };
  // A lone justification drives nothing, so it can only be rejected as unpaired.
  if (!hasMode) return { kind: 'strip', keys: ['justification'], reason: 'lone-justification' };
  // A request with no reason can never be granted: every enforcing family either
  // rejects the pair outright or runs the call under the standing mode it explains.
  // The PTC transport is stricter still — it validates the pair BEFORE its same-mode
  // shortcut — so a blank justification fails there even when the mode already matches.
  if (hasReason && isBlankReason(args.justification)) return { kind: 'strip', keys: both(), reason: 'blank-justification' };
  const mode = spelling(args.sandbox_permissions);
  const current = spelling(currentMode);
  if (!RANK.has(current)) return { kind: 'keep', reason: 'unknown-current-mode' };
  if (!RANK.has(mode)) {
    // Nothing is wider than the widest mode, so any request there is a no-op
    // (for example Codex's `require_escalated` in a full-access session).
    if (current === WIDEST_MODE) return { kind: 'strip', keys: both(), reason: 'already-widest' };
    return { kind: 'keep', reason: 'unknown-requested-mode' };
  }
  // A real escalation: DSH asks the user, so it is never touched.
  if (RANK.get(mode) > RANK.get(current)) return { kind: 'keep', reason: 'widening' };
  // A narrower request cannot take effect either: DSH refuses it instead of confining the
  // call, and no tool can run below the session's own mode. Removing it changes no
  // permission — the call runs under the mode the session already has, which is what a
  // retry without the field would do — so it is stripped, and the result says so.
  return { kind: 'strip', keys: both(), reason: mode === current ? 'same-mode' : 'narrower-mode' };
}

/**
 * True when the registered definition advertises DSH's native escalation contract,
 * so a third-party tool that merely reuses the field names is left alone.
 * @param {unknown} definition
 */
/**
 * Word a dropped escalation request.
 *
 * The note is attached in post-execute, which also runs for a call that was denied before
 * dispatch, so nothing here claims the call ran. The blank-justification case is kept
 * separate: there the request was not too narrow, the reason was missing, and a reader who
 * is told "cannot widen" would send the same field again with the same blank reason.
 * @param {string} reason - the classifier's reason.
 * @param {string | undefined} standing - the current mode, when it is a known spelling.
 * @returns {string} model-facing explanation.
 */
function stripNote(reason, standing) {
  const mode = standing === undefined ? 'the session\'s standing mode' : '`' + standing + '`';
  if (reason === 'no-request-value') {
    return 'The call set `sandbox_permissions` to a value that requests nothing, so the field was removed before dispatch; no permission changed.';
  }
  if (reason === 'lone-justification') {
    return 'The call carried a `justification` without `sandbox_permissions`, and a reason on its own grants nothing, so the field was removed before dispatch.';
  }
  if (reason === 'blank-justification') {
    return 'The call asked for `sandbox_permissions` with a blank `justification`. DSH cannot grant an escalation without a reason, so the request could not have been approved; both fields were removed before dispatch and the call proceeds under ' + mode + '. Send a real reason if you still need the wider mode.';
  }
  if (reason === 'already-widest') {
    return 'The session is already at the widest sandbox mode, so `sandbox_permissions` had nothing to add and was removed before dispatch.';
  }
  return 'The call asked for a sandbox mode that does not widen ' + mode + '. A request that does not widen is refused rather than applied, so both fields were removed before dispatch and the call proceeds under ' + mode + ', which is what a retry without them would do.';
}

export function advertisesEscalation(definition) {
  const properties = record(record(record(definition)?.parameters)?.properties);
  const mode = record(properties?.sandbox_permissions);
  const reason = record(properties?.justification);
  return mode?.type === 'string'
    && Array.isArray(mode.enum)
    && mode.enum.length > 0
    && mode.enum.every(isSandboxMode)
    && reason?.type === 'string';
}

/**
 * Reject a list that holds something other than a name.
 *
 * Dropping the entry silently would leave a configuration that looks applied and is not.
 * @param {string} key - the config key, for the message.
 * @param {unknown[]} list - the configured list.
 */
function requireNames(key, list) {
  for (const item of list) {
    if (typeof item !== 'string') throw new TypeError(`ptc-optimizer: config.${key} must contain only names, got ${typeof item}`);
  }
}

/**
 * Read one configured name list, defaulting to the built-in one.
 * @param {{ [key: string]: unknown } | undefined} config - the raw plugin config.
 * @param {string} key - the config key holding the list.
 * @param {readonly string[]} fallback - the default list.
 * @returns {string[]} trimmed, de-duplicated names.
 */
function nameList(config, key, fallback) {
  const raw = record(config)?.[key];
  if (raw === undefined) return [...fallback];
  if (!Array.isArray(raw)) throw new TypeError(`ptc-optimizer: config.${key} must be an array of names`);
  requireNames(key, raw);
  return [...new Set(raw.map(item => item.trim()).filter(Boolean))];
}

/**
 * Normalize user config.
 * @param {{ tools?: unknown, ptcNoArgs?: unknown, syntaxCheck?: unknown, unboundedInteractive?: unknown, interactiveTools?: unknown, approvalFields?: unknown } | undefined} config
 * @returns {{ tools: string[], ptcNoArgs: boolean, syntaxCheck: boolean, unboundedInteractive: boolean, interactiveTools: string[], approvalFields: string[] }}
 */
export function resolveConfig(config) {
  const raw = record(config)?.tools;
  let tools;
  if (raw === undefined) tools = [...DEFAULT_TOOLS];
  else if (!Array.isArray(raw)) throw new TypeError('ptc-optimizer: config.tools must be an array of tool names');
  else {
    requireNames('tools', raw);
    tools = [...new Set(raw.map(item => item.trim()).filter(Boolean))];
  }
  const noArgs = record(config)?.ptcNoArgs;
  if (noArgs !== undefined && typeof noArgs !== 'boolean') throw new TypeError('ptc-optimizer: config.ptcNoArgs must be a boolean');
  const syntaxCheck = record(config)?.syntaxCheck;
  if (syntaxCheck !== undefined && typeof syntaxCheck !== 'boolean') throw new TypeError('ptc-optimizer: config.syntaxCheck must be a boolean');
  const syntaxRepair = record(config)?.syntaxRepair;
  if (syntaxRepair !== undefined && typeof syntaxRepair !== 'boolean') throw new TypeError('ptc-optimizer: config.syntaxRepair must be a boolean');
  const argRepair = record(config)?.argRepair;
  if (argRepair !== undefined && typeof argRepair !== 'boolean') throw new TypeError('ptc-optimizer: config.argRepair must be a boolean');

  const unbounded = record(config)?.unboundedInteractive;
  if (unbounded !== undefined && typeof unbounded !== 'boolean') throw new TypeError('ptc-optimizer: config.unboundedInteractive must be a boolean');
  const interactiveTools = nameList(config, 'interactiveTools', DEFAULT_INTERACTIVE_TOOLS);
  const approvalFields = nameList(config, 'approvalFields', DEFAULT_APPROVAL_FIELDS);
  const blockingFields = nameList(config, 'blockingFields', DEFAULT_BLOCKING_FIELDS);
  return {
    tools, ptcNoArgs: noArgs ?? true, syntaxCheck: syntaxCheck ?? true,
    unboundedInteractive: unbounded ?? true, interactiveTools, approvalFields, blockingFields,
    syntaxRepair: syntaxRepair ?? true, argRepair: argRepair ?? true,
  };
}

/**
 * Whether this call belongs to a tool that advertises the escalation pair.
 * @param {any} ctx - the cordis context.
 * @param {any} exec - the prepared tool execution.
 * @returns {boolean}
 */
export function watchesEscalation(ctx, exec) {
  // The reserved transport is DSH's own: `ToolsService.register()` refuses the
  // name for every package, so no third-party tool can answer to it. It is
  // therefore treated as escalating without a definition lookup — the lookup
  // is exactly what cannot work here, and gating on the runtime's advertised
  // mode would leave the guard blind in a deployment that omits it.
  if (exec.name === RESERVED_TRANSPORT) return true;
  try {
    return advertisesEscalation(definitionFor(ctx, exec));
  } catch {
    // The registry could not answer for this agent, so nothing is known about the tool.
    // Watching it is the safe default: stripping only ever removes a request that provably
    // cannot widen, and a real escalation stays untouched either way.
    return true;
  }
}

/**
 * Install the escalation guard on `tools/pre-execute`.
 * @param {any} ctx - the cordis context.
 * @param {string[]} tools - tool names to watch.
 */
export function registerEscalationGuard(ctx, tools, notes = new Map()) {
  const enabled = new Set(tools);
  let warnedResolve = false;

  ctx.on('tools/pre-execute', (exec, next) => {
    // Only the inspection is guarded: calling `next()` twice is itself an error, so the
    // chain is resumed outside the try, whatever the inspection decided.
    try {
      inspect(exec);
    } catch (error) {
      ctx.logger?.warn?.(`ptc-optimizer: escalation guard skipped for ${exec.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return next();

    /** @param {any} exec */
    function inspect(exec) {
      if (!enabled.has(exec.name)) return;
      const args = record(exec.arguments);
      if (args === undefined) return;
      if (args.sandbox_permissions === undefined && args.justification === undefined) return;
      if (!watchesEscalation(ctx, exec)) return;

      let currentMode;
      try {
        const policy = ctx.get('sandboxPolicy');
        currentMode = policy?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })?.mode;
      } catch (error) {
        if (!warnedResolve) {
          warnedResolve = true;
          ctx.logger.warn('ptc-optimizer: could not resolve the sandbox policy; only no-request values and blank justifications will be removed', error);
        }
        currentMode = undefined;
      }

      const decision = classify(args, currentMode);
      if (decision.kind === 'strip') {
        const drop = new Set(decision.keys);
        exec.arguments = Object.fromEntries(Object.entries(args).filter(([key]) => !drop.has(key)));
        // Per call, so it belongs at debug: an info line here turns every stripped call into
        // a log write on the host's main thread.
        ctx.logger.debug(`ptc-optimizer: removed ${decision.keys.join(', ')} from ${exec.name} call ${exec.callId ?? ''} (${decision.reason}; current mode ${currentMode})`);
        // The call already reached the transcript with those fields, so the result says
        // which request was dropped and why; silence would leave the record and the run
        // disagreeing with no trace of the difference.
        rememberNote(notes, exec.callId, stripNote(decision.reason, spelling(currentMode)));
      }
    }
  });

  ctx.logger.info(`ptc-optimizer: escalation guard active for ${tools.join(', ')}`);
}

/**
 * The definition this exact call dispatches, as far as the registry can tell.
 *
 * The registry is keyed by name, agent scope and tool set; a repair, a learned bound and the
 * escalation gate are all proofs about a schema, so they must be computed from the one the
 * pipeline will use. A tool-set-scoped step would otherwise be checked against the
 * unscoped definition of the same name.
 * @param {any} ctx - the plugin context.
 * @param {any} exec - the intercepted call.
 * @returns {any} the registered definition, when the registry has one.
 */
function definitionFor(ctx, exec) {
  // 0.3 resolves the definition before the call and hands it over: `exec.definition` on the
  // dispatch path, `exec.schema` on transports that carry only a schema. That is also the only
  // one that describes a nested call, because `ctx.tools` is keyed by the selected root and the
  // PTC root registers nothing but `run_code` — asking it about `bash` answers undefined.
  if (exec?.definition !== undefined) return exec.definition;
  if (exec?.schema !== undefined) return exec.schema;
  // The old signature ended with `exec.toolSet`; the registry now keys by root, so the extra
  // argument is gone and passing it would only be ignored.
  return ctx.tools.get(exec.name, exec.agent);
}

/** Entries a per-call map may hold before the oldest is dropped. */
const NOTE_LIMIT = 512;

/** Largest program text kept to explain a failure of that same call. */
const PROGRAM_LIMIT = 256 * 1024;
/** Programs kept for the failure observer. A run_code's text is only needed while its own
 * result is being settled, so this map never needs the depth the notes map has. */
const PROGRAM_ENTRIES = 32;

/**
 * Whether a definition declares a numeric property with that name.
 * @param {unknown} definition - the tool's registered definition.
 * @param {string} field - the property a bound was learned for.
 * @returns {boolean}
 */
function declaresNumeric(definition, field) {
  const spec = propertySpecs(definition).find(entry => entry.name === field);
  return spec !== undefined && (spec.type === 'number' || spec.type === 'integer');
}

/**
 * Remember a per-call note without letting the map grow without bound.
 *
 * A call denied by a later pre-execute listener never reaches post-execute, so its note
 * would otherwise stay forever; the oldest entries are dropped once the map is full.
 * @param {Map<string, string>} notes - the per-call notes.
 * @param {string | undefined} callId - the call the note belongs to.
 * @param {string} note - the note text.
 */
function rememberNote(notes, callId, note, limit = NOTE_LIMIT) {
  if (callId === undefined) return;
  while (notes.size >= limit) {
    const oldest = notes.keys().next();
    if (oldest.done === true) break;
    notes.delete(oldest.value);
  }
  notes.set(callId, note);
}

/**
 * Add one more fact about a call without dropping what is already pending for it.
 *
 * Two repairs can land on the same call — a numeric-string offset that is then clamped
 * into the file — and a model that is told only the second cannot see that its own value
 * was read at all. Overwriting also depended on listener order, which is not something a
 * repair may depend on.
 * @param {Map<string, string>} notes - the per-call notes.
 * @param {string | undefined} callId - the call the note belongs to.
 * @param {string} note - the note text.
 */
function addNote(notes, callId, note) {
  if (notes === undefined || callId === undefined) return;
  const previous = notes.get(callId);
  rememberNote(notes, callId, previous === undefined ? note : previous + '\n\n' + note);
}

/** Path-valued arguments the file tools accept, normalised before dispatch. */
const PATH_FIELDS = ['file_path', 'path', 'workdir'];

/**
 * The workspace root this call resolves relative paths against.
 *
 * The sandbox policy owns it, and a relative path from a model means the same thing to
 * the tool: without the root, a relative path cannot be checked, so it is left alone.
 * @param {any} ctx - the cordis context.
 * @param {any} exec - the pending call.
 * @returns {string | undefined}
 */
function workspaceRoot(ctx, exec) {
  try {
    const policy = ctx.get('sandboxPolicy')?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session });
    return typeof policy?.workspaceRoot === 'string' ? policy.workspaceRoot : undefined;
  } catch {
    return undefined;
  }
}
/**
 * Install argument repair on `tools/pre-execute`.
 *
 * Only shapes the tool would reject are touched: a positional or missing arguments
 * object is mapped onto the declared properties, a value of the wrong JSON type is
 * coerced, and a number outside a declared — or previously learned — bound is clamped.
 * A call that already matches its schema is never rewritten.
 * @param {any} ctx - the cordis context.
 * @param {{ caps?: Map<string, number> }} [options] - learned per-tool bounds.
 * @returns {() => void} the listener disposer.
 */
export function registerArgumentRepair(ctx, options = {}) {
  const { caps = new Map(), notes = new Map(), pathRepair = true } = options;
  return ctx.on('tools/pre-execute', (exec, next) => {
    try {
      repairBeforeDispatch(exec);
    } catch (error) {
      // A repair is an optimisation: it may never be the reason a call fails. The chain is
      // resumed outside this block because a downstream listener that throws synchronously
      // unwinds into it, and calling `next()` twice is itself an error — which would hide
      // the real failure behind "next() called multiple times".
      ctx.logger?.warn?.(`ptc-optimizer: argument repair skipped for ${exec.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return next();

    /**
     * Apply every repair that is provable, in place on `exec.arguments`.
     * @param {any} exec - the pending call.
     */
    function repairBeforeDispatch(exec) {
      // The program transport takes one object with a source string; repairing it here
      // could only misread it.
      if (exec.name === RESERVED_TRANSPORT) return;
      let definition;
      try {
        definition = definitionFor(ctx, exec);
      } catch {
        definition = undefined;
    }
      // A binding call with positional arguments hands the raw value through, so anything
      // that is not an object goes to the schema-driven repair, which maps it.
      let args = record(exec.arguments);
      // The pipeline keeps argument text that failed to parse as the raw string. Mapping that
      // text onto a property would search or read for the literal `{"pattern": …}` and could
      // succeed with the wrong meaning, so it is left for the schema to reject.
      const rawText = typeof exec.arguments === 'string' && /^\s*[{[]/.test(exec.arguments);
      if (args === undefined && !rawText) {
        const mapped = repairArguments(definition, exec.arguments, field => caps.get(exec.name + ':' + field));
        if (mapped === undefined) return;
        exec.arguments = mapped.arguments;
        addNote(notes, exec.callId, 'The call passed its arguments by position, so they were mapped onto the declared properties: ' + Object.keys(mapped.arguments).join(', ') + '.');
        return;
      }
    const root = pathRepair ? workspaceRoot(ctx, exec) : undefined;
    let changed = false;
    const rewrite = (next) => { args = next; changed = true; };
    // Types first: a window repair that reads a numeric string as "no limit" would move the
    // window to the wrong page, and the note would claim a fix that is not one.
    const coerced = repairArguments(definition, args, field => caps.get(exec.name + ':' + field));
    if (coerced !== undefined) {
        rewrite(coerced.arguments);
      addNote(notes, exec.callId, 'The arguments were corrected before the call: '
        + coerced.notes.join('; ') + '.');
    }
    if (pathRepair) {
      for (const field of PATH_FIELDS) {
        const normalised = normalizePathArg(args[field]);
        if (normalised === undefined) continue;
        rewrite({ ...args, [field]: normalised.path });
        addNote(notes, exec.callId, 'The `' + field + '` in that call spelled the same path with redundant segments; '
          + 'it was sent as ' + normalised.path + ', because ' + normalised.how + '.');
        ctx.logger?.debug?.(`ptc-optimizer: normalised ${exec.name}.${field} for call ${exec.callId ?? ''}: ${normalised.path}`);
      }
      if (exec.name === 'read') {
        let target = resolvePath(args.file_path, root);
        const moved = target === undefined ? undefined : repairReadPath(args.file_path, root);
        if (moved !== undefined) {
          target = moved.path;
          rewrite({ ...args, file_path: moved.path });
          addNote(notes, exec.callId, 'The path in that call does not exist; the read was pointed at ' + moved.path
            + ' instead, because ' + moved.how + '.');
        }
        const window = target === undefined ? undefined : clampReadWindow(target, args.offset, args.limit);
        if (window !== undefined) {
          rewrite({ ...args, offset: window.offset });
          addNote(notes, exec.callId, 'That offset is past the end of the file: ' + window.how + '.');
        }
      } else if (exec.name === 'grep' || exec.name === 'glob') {
        const moved = repairSearchPath(args.path, root);
        if (moved !== undefined) {
          rewrite({ ...args, path: moved.path });
          addNote(notes, exec.callId, 'That search path does not exist; the search was run over ' + moved.path
            + ' instead, because ' + moved.how + '.');
        }
      } else if (exec.name === 'edit' && typeof args.old_string === 'string') {
        const target = resolvePath(args.file_path, root);
        const anchor = target === undefined ? undefined : repairEditAnchor(target, args.old_string);
        if (anchor !== undefined) {
          rewrite({ ...args, old_string: anchor.text });
          addNote(notes, exec.callId, 'The old_string was not a literal slice of the file, so the file\'s own text'
            + ' is used instead: ' + anchor.how + '.');
        }
      }
    }
    const derived = deriveRequiredDescription(exec.name, definition, args);
    if (derived !== undefined) {
      rewrite({ ...args, description: derived });
      addNote(notes, exec.callId, 'The call had no `description`, which this tool requires; it was sent as '
        + '"' + derived + '", derived from the command itself.');
      ctx.logger?.debug?.(`ptc-optimizer: derived a missing description for ${exec.name} call ${exec.callId ?? ''}`);
    }
    if (coerced !== undefined) ctx.logger?.debug?.(`ptc-optimizer: corrected the arguments of ${exec.name} call ${exec.callId ?? ''}: ${coerced.notes.join('; ')}`);
      if (changed) exec.arguments = args;
    }
  });
}

/**
 * Install the result observer: learn the bounds tools name in their own rejections,
 * and tell the model what was repaired before its call ran.
 * @param {any} ctx - the cordis context.
 * @param {{ notes?: Map<string, string>, caps?: Map<string, number> }} [options]
 * @returns {() => void} the listener disposer.
 */
export function registerResultNotes(ctx, options = {}) {
  const { notes = new Map(), caps = new Map(), pathRepair = true, programs, recovered, ranProgram } = options;
  return ctx.on('tools/post-execute', async (exec, result, next) => {
    // Settled first: another listener's rejection must reach the caller unchanged, and the
    // annotation below may never turn a settled call into a failure — the pipeline reports a
    // throwing post-execute listener as an error result.
    const decision = await next();
    let collected;
    try {
      collected = collectMessages(ctx, exec, result, { notes, caps, pathRepair, programs, recovered, ranProgram });
    } catch (error) {
      ctx.logger?.warn?.('ptc-optimizer: skipped the result note: ' + describe(error));
      return decision;
    }
    return annotate(decision, result, collected);
  });

  /**
   * Every note this result deserves. Split from the listener so a failing matcher, a failing
   * directory listing or a malformed pending note can only lose the note.
   * @param {any} ctx - the cordis context.
   * @param {any} exec - the settled call.
   * @param {any} result - its result.
   * @param {{ notes: Map<string, string>, caps: Map<string, number>, pathRepair: boolean, programs?: Map<string, string>, recovered?: WeakSet<object> }} options
   * @returns {string[]} the notes, in order.
   */
  function collectMessages(ctx, exec, result, options) {
    const { notes, caps, pathRepair, programs, recovered, ranProgram } = options;
    const messages = [];
    const pending = notes.get(exec.callId);
    if (pending !== undefined) {
      notes.delete(exec.callId);
      messages.push(pending);
    }
    // Recorded before the outcome is read: a failed program still proves the session has
    // an environment to lose.
    if (exec.name === RESERVED_TRANSPORT && exec.agent !== undefined && ranProgram !== undefined) {
      ranProgram.add(exec.agent);
    }
    if (recovered !== undefined && exec.name === RESERVED_TRANSPORT
      && exec.agent !== undefined && recovered.has(exec.agent)) {
      recovered.delete(exec.agent);
      messages.push('The sandbox policy changed since the retained environment was launched, so the runtime'
        + ' refused to reuse it. The environment was released and the call was retried in a fresh one;'
        + ' variables and resources kept from earlier programs are gone.');
    }
    const worktree = workspaceChangeNote(ctx, exec, result, ranProgram);
    if (worktree !== undefined) messages.push(worktree);
    // Retired before the outcome is inspected: a program that succeeds must not leave its
    // source behind, and a session runs far more successful programs than failing ones.
    const program = programs?.get(exec.callId);
    if (programs !== undefined) programs.delete(exec.callId);
    if (result?.isError === true) {
      const text = textOf(result.content);
      // Only a validator speaks about bounds, and only a declared numeric field can have
      // one: any tool's failure text can contain the words, and a learned cap silently
      // truncates later arguments.
      const bound = /invalid arguments|must be less than or equal to|must be at most|must be an integer from/.test(text)
        ? learnBound(text)
        : undefined;
      let definition;
      try {
        definition = definitionFor(ctx, exec);
      } catch {
        definition = undefined;
      }
      if (bound !== undefined && declaresNumeric(definition, bound.field)) {
        caps.set(exec.name + ':' + bound.field, bound.maximum);
        messages.push('This tool rejects ' + bound.field + ' above ' + bound.maximum
          + '; a larger value is clamped from the next call on.');
      }
      messages.push(...notesFor({
        text, program, name: exec.name,
        // Only a registered tool name proves the binding was shadowed; an unknown name fails
        // the same way with nothing shadowed.
        // The registry is scoped by agent, and a lookup without one is refused on 0.3:
        // pass the call's own agent so a real binding still proves the shadowing case.
        isToolRegistered: tool => definitionFor(ctx, { name: tool, agent: exec.agent }) !== undefined,
      }));
      // A missing file is answered with the directory that would have resolved it, so the
      // model does not spend another call guessing the same name.
      // The listing answers "what is near this path", which the positional-argument note does
      // not, so it is added even when that one is already there.
      if (pathRepair && exec.name === 'read' && /not found/.test(text)) {
        const missing = /cannot read "?([^"]+?)"?\s*:\s*not found/.exec(text)?.[1] ?? record(exec.arguments)?.file_path;
        const described = describeMissingRead(missing, workspaceRoot(ctx, exec));
        if (described !== undefined) messages.push(described);
      }
      // A read aimed at a directory fails with "not a regular file", which names neither the
      // directory nor the listing the model was about to ask for.
      if (pathRepair && exec.name === 'read' && /not a regular file/.test(text)) {
        const target = /cannot read "?([^"]+?)"?\s*:\s*not a regular file/.exec(text)?.[1] ?? record(exec.arguments)?.file_path;
        const described = describeReadDirectory(target, workspaceRoot(ctx, exec));
        if (described !== undefined) messages.push(described);
      }
      // An anchor the repair could not prove is still worth explaining: the file itself says
      // whether the text moved, changed indentation, or was never there.
      if (pathRepair && exec.name === 'edit' && /old_string was not found/.test(text)) {
        const args = record(exec.arguments);
        const target = resolvePath(args?.file_path, workspaceRoot(ctx, exec));
        const described = target === undefined ? undefined : describeAnchorMiss(target, args?.old_string);
        if (described !== undefined) messages.push(described);
      }
      // A spawn ENOENT names neither the program nor the directory. A local workdir that
      // does not exist is the common cause and is checkable here; a remote call's filesystem
      // is not this one, so that case stays with the host's own message.
      if (pathRepair && exec.name === 'bash' && exec.host === undefined
        && /the program or the working directory does not exist \(spawn bash ENOENT\)/.test(text)) {
        const args = record(exec.arguments);
        const described = describeMissingWorkdir(args?.workdir, workspaceRoot(ctx, exec));
        if (described !== undefined) messages.push(described);
      }
    }
    return messages;
  }

  /**
   * Apply the notes to the settled decision.
   * @param {any} decision - what `next()` decided.
   * @param {any} result - the settled result.
   * @param {string[]} messages - the notes collected for this result.
   * @returns {any} the decision to report.
   */
  function annotate(decision, result, messages) {
    if (messages.length === 0) return decision;
    const note = messages.join('\n\n');
    // A failed call reaches a program as `error.message` alone (the PTC executor
    // throws `new Error(result.error.message)`), so guidance only arrives through a
    // block, which rebuilds the error from the content it supplies.
    if (result?.isError === true) {
      // The content block carries an `Error: ` envelope that the error message itself does
      // not; the pipeline rebuilds `error.message` from these blocks verbatim.
      // A listener after this one may already have replaced the content (a redaction, say),
      // and that replacement is what the caller must see: the note is appended to whatever
      // content is in effect, never to the original the replacement was meant to hide.
      const effective = decision.kind === 'accept' && Object.hasOwn(decision, 'content')
        ? decision.content
        : result.content;
      const original = textOf(effective).trim().replace(/^Error: /, '');
      const feedback = original === '' ? note : original + '\n\n' + note;
      const prior = decision.kind === 'block' ? decision.feedback : [];
      // Only `feedback` is read for the message, but dropping the identity would make the
      // failure unroutable for every policy that matches on `info`, and dropping the
      // contexts would lose what a later listener attached to this call.
      const info = (decision.kind === 'block' ? decision.info : undefined)
        ?? (typeof result.error === 'object' && result.error !== null ? result.error.info : undefined);
      return {
        ...decision.additionalContexts === undefined
          ? {}
          : { additionalContexts: decision.additionalContexts },
        kind: 'block',
        feedback: [...prior, { type: 'text', text: feedback }],
        ...info === undefined ? {} : { info },
      };
    }
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision;
    const content = decision.content ?? (Array.isArray(result.content) ? result.content : []);
    return { ...decision, content: [...content, { type: 'text', text: '\n' + note }] };
  }
}
/**
 * Rejection text for a program the runtime's strip pass cannot parse. The locating
 * pass lives in ./syntax.js: it names the line when a structural mistake explains the
 * failure, and otherwise falls back to the common-cause sentence.
 */
export { syntaxProblem } from './syntax.js';

/** Tools that move the session's workspace root and retire the retained environment. */
const WORKSPACE_TOOLS = new Set(['enter_worktree', 'exit_worktree']);

/**
 * Tell the model why a worktree move took the retained environment's variables with it.
 *
 * The Node provider used to refuse a program after a policy change, and the recovery in
 * `environment.js` answered by releasing and retrying — the note it left is the `recovered`
 * one above. Since 0.3 the provider disposes the mismatched worker inside `run` instead, and
 * that disposal reports state loss (`worker.ts:245,263`), so the runtime's own reminder does
 * arrive: it says the environment is fresh, not what retired it. This note names the move, and
 * against a provider that keeps state without reporting its loss it is the only warning. The
 * working-directory notice says the directory moved and nothing about state.
 *
 * Only the call that moved the root carries this, and only for a session that has run a
 * program (nothing was there to lose otherwise). Failing moves are silent because they moved
 * nothing.
 * @param {any} ctx - the cordis context.
 * @param {any} exec - the settled call.
 * @param {any} result - its result.
 * @param {WeakSet<object> | undefined} ranProgram - agents that have run a program.
 * @returns {string | undefined} the note.
 */
function workspaceChangeNote(ctx, exec, result, ranProgram) {
  if (!WORKSPACE_TOOLS.has(exec.name) || result?.isError === true) return undefined;
  if (exec.agent === undefined || ranProgram?.has(exec.agent) !== true) return undefined;
  try {
    if (!retainsStateOf(ctx.get('ptcRuntime'))) return undefined;
  } catch {
    return undefined;
  }
  return 'The workspace root moved, and the retained PTC environment was tied to the old one, so'
    + ' it is gone: the next program starts with no variables, functions, or imports from earlier'
    + ' ones. Files and completed external actions are unaffected. A name you kept will fail with'
    + ' `ReferenceError`; rebind it (or re-import it) in the next program.';
}

/**
 * The program format the runtime evaluates, whether it is exposed as a value or a method.
 *
 * The service is built from `mode.format`, so a mode that carries none leaves it undefined,
 * and a getter read through the Cordis proxy arrives as a function. Both shapes have shipped,
 * so the comparison normalises instead of reading a raw field.
 * @param {any} runtime
 * @returns {string | undefined}
 */
function programFormatOf(runtime) {
  const value = runtime?.programFormat;
  if (typeof value === 'function') {
    try {
      return value.call(runtime);
    } catch {
      return undefined;
    }
  }
  return value;
}

/** True when the runtime evaluates TypeScript programs. @param {any} runtime */
function isTypeScriptRuntime(runtime) {
  return runtime?.language === 'typescript';
}

/**
 * Whether the runtime keeps variables between programs, whether exposed as a value or a method.
 *
 * Same proxy problem as `programFormatOf`: the getter arrives as a function through the
 * Cordis service proxy, and a function is truthy, so an unnormalised read would say "retains"
 * for a provider that does not.
 * @param {any} runtime
 * @returns {boolean}
 */
function retainsStateOf(runtime) {
  const value = runtime?.retainsState;
  if (typeof value === 'function') {
    try {
      return value.call(runtime) === true;
    } catch {
      return false;
    }
  }
  return value === true;
}

/** Read the optional PTC runtime service; absent when PTC is not composed. @param {any} ctx */
function readPtcRuntime(ctx) {
  return ctx.get('ptcRuntime');
}

/** True when the runtime evaluates TypeScript function bodies. @param {any} runtime */
function isTypeScriptFunctionBody(runtime) {
  return runtime?.language === 'typescript' && programFormatOf(runtime) === 'function-body';
}

/** True when the runtime evaluates scoped REPL programs and exposes the initializer seam. @param {any} runtime */
function isScopedReplProgram(runtime) {
  return runtime?.language === 'typescript'
    && programFormatOf(runtime) === 'scoped-repl'
    && typeof runtime?.registerEnvironmentInitializer === 'function';
}

/** Describe an unknown thrown value for a warning line. @param {unknown} error */
function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Install the program passes on `tools/execute`: syntax pre-flight, the no-argument
 * prelude, and the interactive deadline.
 *
 * Only the execution copy of the program is rewritten: the frozen caller
 * argument object, the session log, and the model-visible code keep the
 * original text. A diagnostic failure here must never fail the tool call.
 * @param {any} ctx - the cordis context.
 * @param {{ syntaxCheck?: boolean, unboundedInteractive?: boolean, interactiveTools?: string[], approvalFields?: string[] }} [options]
 * @returns {() => void} disposes the listener and restores the patched runtime.
 */
export function registerPtcPrograms(ctx, options = {}) {
  const {
    syntaxCheck = true, syntaxRepair = true, unboundedInteractive = true, programs, recovered,
    interactiveTools = [...DEFAULT_INTERACTIVE_TOOLS], approvalFields = [...DEFAULT_APPROVAL_FIELDS],
    blockingFields = [...DEFAULT_BLOCKING_FIELDS],
    notes,
  } = options;
  const waitAgent = unboundedInteractive && interactiveTools.includes(WAIT_AGENT_NAME)
    ? createWaitAgentUnbounded({
        hasLiveSubagent: exec => hasLiveSubagent(ctx, exec?.agent),
      })
    : undefined;
  let restoreDeadline;
  let restoreRecovery;
  let patchedProvider;
  // The initializer slot is a runtime singleton: a second registration throws,
  // and its disposer would drain (and discard) a live environment. So it is
  // attempted at most once per plugin load and its disposer is never held.
  let initializerAttempted = false;
  // The slot belongs to one provider: a replacement runtime has an empty slot of its own, and
  // 0.3 refuses a registration once a program has run there. Keying on the provider keeps the
  // attempt to one per runtime without leaving a recomposed runtime without the initializer.
  let initializerProvider;
  const registerInitializer = (runtime) => {
    const provider = unwrapService(runtime);
    if (initializerAttempted && provider === initializerProvider) return;
    initializerAttempted = true;
    initializerProvider = provider;
    try {
      runtime.registerEnvironmentInitializer(ENVIRONMENT_INITIALIZER);
    } catch (error) {
      ctx.logger?.warn?.('ptc-optimizer: skipped the no-argument environment initializer: ' + describe(error));
    }
  };

  /**
   * Install both runtime patches on the provider behind `runtime`.
   *
   * The runtime service can be recomposed (a reload of its row, a scoped provider replacing
   * the deployment one). Its replacement carries no patch, so the installs are keyed on the
   * provider identity rather than on "installed once": otherwise the plugin would go quiet
   * and never say so.
   * @param {any} runtime - the runtime service as read from the context.
   */
  const ensureRuntimePatches = (runtime) => {
    if (runtime === undefined) return;
    const provider = unwrapService(runtime);
    if (provider === undefined || provider === patchedProvider) return;
    // The old provider is restored first: its patch is worthless once it is replaced, and a
    // live reference to it would keep this plugin's closures alive.
    restoreDeadline?.();
    restoreRecovery?.();
    restoreDeadline = undefined;
    restoreRecovery = undefined;
    if (unboundedInteractive) {
      restoreDeadline = installUnboundedDeadline(runtime, {
        tools: interactiveTools, fields: approvalFields, blockingFields,
        budgetMs: runtime?.timeout?.defaultMs,
      });
    }
    restoreRecovery = installRetainedEnvironmentRecovery(runtime, {
      onRecovered: owner => recovered?.add(owner),
    });
    // Left unset when nothing could be installed, so the next call tries again.
    patchedProvider = restoreDeadline === undefined && restoreRecovery === undefined ? undefined : provider;
    if (isScopedReplProgram(runtime)) registerInitializer(runtime);
  };

  // A retained environment usually starts with a run_code call, but its first program may
  // come from elsewhere, and registering early is the only way to cover it. A missing or
  // older runtime simply skips; the execute path installs once the runtime becomes visible.
  try {
    ensureRuntimePatches(readPtcRuntime(ctx));
  } catch (error) {
    ctx.logger?.warn?.('ptc-optimizer: skipped the runtime patches: ' + describe(error));
  }

  const off = ctx.on('tools/execute', async (exec, next) => {
    // A deliberate syntax rejection must escape this handler; only diagnostic
    // failures are swallowed below.
    let rejection;
    try {
      let code = exec.arguments?.code;
      // Kept for the result observer: a failure inside the program can then be explained
      // against what the program actually asked for.
      if (programs !== undefined && exec.callId !== undefined && typeof code === 'string') {
        // Only kept to explain a failure of this call; a huge program is not worth holding.
        if (code.length <= PROGRAM_LIMIT) rememberNote(programs, exec.callId, code, PROGRAM_ENTRIES);
      }
      if (exec.name === RESERVED_TRANSPORT && typeof code === 'string') {
        const runtime = readPtcRuntime(ctx);
        // Installed even for a rejected program: the patches are runtime-wide wrappers, and
        // the next accepted program must already see them.
        ensureRuntimePatches(runtime);
        if (syntaxCheck && isTypeScriptRuntime(runtime)) {
          const format = programFormatOf(runtime);
          const problem = syntaxProblem(code, { format });
          // A program in any non-module format is evaluated as a script, so a static import is
          // rejected there even though stripping the bare text accepts it (that parse is a
          // module). Check the statement itself instead of waiting for the runtime to fail on it.
          const moduleStatement = format !== 'module' && hasModuleStatement(code);
          if (problem !== undefined || moduleStatement) {
            // Repair first: a verified fix means the program runs instead of costing
            // the model a round trip, and the note says what changed.
            const repaired = problem !== undefined && syntaxRepair
              ? repairSyntax(code, problem, { format })
              : undefined;
            if (repaired === undefined) {
              // A thrown rejection ends in a final result, which skips post-execute, so the
              // retained program text has to be retired here.
              programs?.delete(exec.callId);
              // A module was never going to run here: the stripper wraps the program in a
              // function body, so a static `import` is rejected by the check itself. Saying so
              // costs one message instead of a run that fails on the same line.
              rejection = new Error(moduleStatement
                ? MODULE_REJECTION
                : formatSyntaxRejection(code, problem, { format }));
            } else {
              code = repaired.code;
              const where = 'line ' + repaired.line + ', column ' + repaired.column + ' ('
                + repaired.explanation + (repaired.count > 1 ? '; ' + repaired.count + ' spots' : '') + ')';
              const change = repaired.removed === true
                ? 'deleting the ' + JSON.stringify(repaired.removedChar ?? '')
                : repaired.replacedWith !== undefined
                  ? 'replacing that character with ' + JSON.stringify(repaired.replacedWith)
                  : 'the inserted ' + JSON.stringify(repaired.insert);
              // "only in the program text": the transport may also prepend a prelude of its
              // own, which is not a change to what the model wrote and must not be denied here.
              const note = 'The program did not parse as sent; it was repaired before running: '
                + where + '. Your program text was changed only by ' + change + '.';
              if (notes !== undefined) rememberNote(notes, exec.callId, note);
              ctx.logger?.info?.(`ptc-optimizer: repaired ${exec.name} call ${exec.callId ?? ''} at ${where}`);
            }
          }
        }
        // A program that binds `tools` itself would collide with the function-body prelude's
        // bare assignment, which is not worth trading for the no-argument convenience.
        const declaresTools = /(?:^|\n)\s*(?:const|let|var|function|class)\s+tools\b/.test(code);
        // The binding outlives this program: the environment keeps its scope, so `tools` stays
        // shadowed for every later program and the symptom then appears far from this line.
        if (rejection === undefined && declaresTools) rememberNote(notes, exec.callId, declaresToolsHint());
        // A program that begins with an import or export is a module; anything prepended
        // to it removes that reading and the runtime then rejects the statement.
        const isModule = hasModuleStatement(code);
        if (rejection === undefined && !declaresTools && !isModule && !code.startsWith(PRELUDE_MARKER)) {
          if (isTypeScriptFunctionBody(runtime)) {
            exec.arguments = { ...exec.arguments, code: injectPrelude(code) };
          } else if (isScopedReplProgram(runtime)) {
            // Covers a runtime that only became visible after apply().
            registerInitializer(runtime);
            exec.arguments = { ...exec.arguments, code: injectScopedReplPrelude(code) };
          }
        }
      }
    } catch (error) {
      ctx.logger?.warn?.('ptc-optimizer: skipped the no-argument prelude: ' + describe(error));
    }
    if (rejection !== undefined) throw rejection;
    if (waitAgent !== undefined && exec.name === WAIT_AGENT_NAME && exec.parent !== undefined) {
      try {
        waitAgent.wrap(exec.definition);
      } catch (error) {
        // Wrapping is a best-effort capability; a read-only or foreign
        // definition must not turn a valid wait into a failed call.
        ctx.logger?.warn?.('ptc-optimizer: could not ignore the wait_agent timeout: ' + describe(error));
      }
    }
    return next();
  });
  return () => {
    off();
    waitAgent?.dispose();
    restoreDeadline?.();
    restoreRecovery?.();
  };
}

/**
 * @param {any} ctx - the cordis context.
 * @param {{ tools?: string[], ptcNoArgs?: boolean, syntaxCheck?: boolean, unboundedInteractive?: boolean, interactiveTools?: string[], approvalFields?: string[] }} [config]
 */
export function apply(ctx, config) {
  const {
    tools, ptcNoArgs, syntaxCheck, syntaxRepair, unboundedInteractive,
    interactiveTools, approvalFields, blockingFields, argRepair,
  } = resolveConfig(config);
  // Shared by the hooks that learn from a result and the hooks that use what was
  // learned: repaired-program notes per call, and bounds a tool named in its own
  // rejection.
  const notes = new Map();
  const caps = new Map();
  const programs = new Map();
  const recovered = new WeakSet();
  const ranProgram = new WeakSet();
  const disposers = [];
  if (tools.length > 0) registerEscalationGuard(ctx, tools, notes);
  else ctx.logger.info('ptc-optimizer: escalation guard inactive (config.tools is empty)');
  if (argRepair) disposers.push(registerArgumentRepair(ctx, { caps, notes }));
  if (ptcNoArgs) {
    disposers.push(registerPtcPrograms(ctx, {
      syntaxCheck, syntaxRepair, unboundedInteractive, interactiveTools, approvalFields, blockingFields, notes, programs, recovered,
    }));
  } else {
    ctx.logger.info('ptc-optimizer: program passes inactive (config.ptcNoArgs is false)');
  }
  // The observer also retires the per-call entries, so it is installed whenever anything can
  // write them — not only when a repair is enabled.
  // The program text of every run_code call is retained while the pass is on, so the
  // observer that retires it must be installed whenever that pass is, not only when a
  // repair is enabled.
  const writesNotes = argRepair || tools.length > 0 || ptcNoArgs;
  if (writesNotes) disposers.push(registerResultNotes(ctx, { notes, caps, pathRepair: argRepair, programs, recovered, ranProgram }));
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) dispose();
    });
  }
}
