/**
 * dsh-ptc-optimizer
 *
 * A diagnostic adapter for DSH tool results, with a default question-wait guard, a default
 * full-access escalation guard, and opt-in runtime compatibility.
 *
 * The plugin observes `tools/post-execute` and `tools/result` without rewriting programs,
 * permissions, results, or tool values. Its only argument rewrite is the full-access
 * escalation guard (`./full-access.js`): in a `danger-full-access` session it removes
 * `sandbox_permissions` and `justification` before dispatch, where no mode is wider and a
 * malformed pair would otherwise fail a call that can gain nothing. A direct or outer failure
 * receives at most one independent diagnostic text block through the host's native
 * `accept.content` append, so original blocks (including `Error: `), `error`/`info`,
 * `meta`, and existing contexts stay untouched. Program subcalls are never rewritten or
 * diagnosed directly: their failures are observed and may be diagnosed at the root only
 * when the association layer proves an uncaught `ToolCallError` came from that unique
 * child. Unknown, caught, cancelled, rewritten, or ambiguous failures stay silent.
 * Explicit successful runtime recovery keeps its `runtime/recovered` state-loss notice.
 *
 * The question-wait guard is enabled by default: during a real root `run_code` call
 * that can reach an interactive `ask_user_question` binding, time spent waiting for a
 * human is excluded from the execution budget. `waitForUser: false` disables the guard
 * and returns the plugin to diagnostics-only behavior. Independently, the full-access
 * escalation guard is always installed and has no configuration switch. The older compatibility
 * mechanisms (environment recovery, bounded interactive waiting, and the no-argument
 * environment initializer) remain explicit opt-ins in `./runtime.js`.
 */

import { DEFAULT_APPROVAL_FIELDS, DEFAULT_BLOCKING_FIELDS, DEFAULT_INTERACTIVE_TOOLS } from './deadline.js';
import { diagnoseFailure, isSignalStopped, isStructuredStop } from './advice.js';
import { createAssociation } from './association.js';
import { renderDiagnostic } from './diagnostics.js';
import {
  appendDiagnostic,
  captureFailureResult,
  contentHasDiagnostic,
  failureHasDiagnostic,
  failureResultUnchanged,
  hasVisibleFailureText,
  isNativeAccept,
} from './feedback.js';
import { installFullAccessGuard } from './full-access.js';
import { installRuntime } from './runtime.js';

export const name = 'ptc-optimizer';

/**
 * The diagnostic listener is mounted on the plugin context; `tools` remains the declared
 * capability because result policy events belong to the tools service's pipeline.
 */
export const inject = ['tools'];

/** The reserved PTC mode transport name; it is never registered as a tool. */
const RESERVED_TRANSPORT = 'run_code';

/** Sandbox modes from narrowest to widest. */
export const SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access']);

/** The widest mode: nothing can be requested beyond it. */
const WIDEST_MODE = SANDBOX_MODES[SANDBOX_MODES.length - 1];

/** DSH-native tools that implement the escalation contract. */
export const DEFAULT_TOOLS = Object.freeze(['bash', 'pwsh', 'write', 'edit', RESERVED_TRANSPORT]);

/** Codex's shell tool uses the same field names; `use_default` means "no request". */
const NO_REQUEST_VALUES = Object.freeze(['use_default']);

const RANK = new Map(SANDBOX_MODES.map((mode, index) => [mode, index]));

/**
 * The notice added when the runtime compatibility layer reports that it released a
 * retained environment and retried the call. It intentionally describes the real
 * side effect (earlier state is gone) rather than claiming a repair of the call itself.
 */
const RECOVERY_MESSAGE = 'The sandbox policy changed since the retained environment was launched,'
  + ' so the runtime refused to reuse it. The environment was released and the call was retried'
  + ' in a fresh one; variables and resources kept from earlier programs are gone.';

/**
 * Added inside a failure diagnostic when the runtime had already released the retained
 * environment for this call. The call still failed, so this describes the real side
 * effect without claiming the retry succeeded or emitting a second diagnostic.
 */
const RECOVERY_LOSS_NOTE = ' Environment released; variables lost.';

/** Short fallback used when a recovered call failed without a recognizable diagnosis. */
const RESET_ENVIRONMENT_MESSAGE = 'The retained environment was released before this failed call,'
  + ' so its environment variables were reset and earlier program state is gone.';

/** Mirrors MAX_MESSAGE_CHARS in ./diagnostics.js so an added note is never truncated. */
const DIAGNOSTIC_MESSAGE_LIMIT = 480;

/** The root wrapper DSH adds when a program throws an uncaught ToolCallError. */
const TOOL_CALL_FAILURE_PREFIX = 'code run failed (exception): ToolCallError: ';

/** The native pre-dispatch binding rejection with no corresponding child result. */
const BINDING_ARGUMENTS_MESSAGE = 'binding arguments must be lossless JSON';

/** Upper bound for roots whose observed child-failure flag is remembered. */
const MAX_TRACKED_ROOTS = 256;

/**
 * Attach the lost-environment note to an existing diagnosis without letting the
 * diagnostics message bound truncate the note.
 * @param {string} message - diagnosis message.
 * @returns {string}
 */
function withRecoveryLossNote(message) {
  const chars = Array.from(message);
  const room = DIAGNOSTIC_MESSAGE_LIMIT - Array.from(RECOVERY_LOSS_NOTE).length;
  if (chars.length <= room) return message + RECOVERY_LOSS_NOTE;
  return chars.slice(0, Math.max(0, room - 1)).join('') + '…' + RECOVERY_LOSS_NOTE;
}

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
 * Classify one call's escalation fields for diagnostic advice.
 *
 * This is a pure compatibility helper: `strip` and `keep` describe whether a field pair
 * could ever widen the standing mode, but the plugin does not remove or rewrite anything.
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
  // The PTC transport is stricter still and validates the pair before its same-mode
  // shortcut, so a blank justification fails there even when the mode already matches.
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
  // A real escalation: DSH asks the user for it, so it is never touched.
  if (RANK.get(mode) > RANK.get(current)) return { kind: 'keep', reason: 'widening' };
  // A narrower request cannot take effect either: DSH refuses it instead of confining the
  // call, and no tool can run below the session's own mode.
  return { kind: 'strip', keys: both(), reason: mode === current ? 'same-mode' : 'narrower-mode' };
}

/**
 * True when the registered definition advertises DSH's native escalation contract, so a
 * third-party tool that merely reuses the field names is not treated as escalating.
 * @param {unknown} definition
 */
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
 * The definition this exact call dispatches, as far as the registry can tell.
 *
 * Prefer the definition captured on the execution: it is the one that actually describes
 * the call (including a nested program binding), while the registry is keyed by the
 * selected root and may not know a nested tool name.
 * @param {any} ctx - the plugin context.
 * @param {any} exec - the intercepted call.
 * @returns {any} the registered definition, when the registry has one.
 */
function definitionFor(ctx, exec) {
  if (exec?.definition !== undefined) return exec.definition;
  if (exec?.schema !== undefined) return exec.schema;
  return ctx.tools.get(exec.name, exec.agent);
}

/**
 * Whether this call belongs to a tool that advertises the escalation pair.
 * @param {any} ctx - the cordis context.
 * @param {any} exec - the call.
 * @returns {boolean}
 */
export function watchesEscalation(ctx, exec) {
  // The reserved transport is DSH's own and can never be registered by a package, so
  // no definition lookup can succeed for it; treat it as escalating for analysis.
  if (exec.name === RESERVED_TRANSPORT) return true;
  try {
    return advertisesEscalation(definitionFor(ctx, exec));
  } catch {
    // The registry could not answer for this agent, so nothing is known about the tool.
    // Watching it is the safe default: the classifier only produces diagnostic reasons.
    return true;
  }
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
 * Read one boolean switch, keeping the legacy type error.
 * @param {{ [key: string]: unknown } | undefined} config - the raw plugin config.
 * @param {string} key - the config key.
 * @param {boolean} fallback - the default value.
 * @returns {boolean}
 */
function booleanOption(config, key, fallback) {
  const value = record(config)?.[key];
  if (value !== undefined && typeof value !== 'boolean') throw new TypeError(`ptc-optimizer: config.${key} must be a boolean`);
  return value ?? fallback;
}

/**
 * Normalize user config.
 *
 * Diagnostics and the independent question-wait guard are on by default. The legacy
 * compatibility switches that install runtime changes stay off unless explicitly opted in.
 * @param {{ tools?: unknown, argRepair?: unknown, syntaxCheck?: unknown, syntaxRepair?: unknown, ptcNoArgs?: unknown, unboundedInteractive?: unknown, recoverEnvironment?: unknown, waitForUser?: unknown, interactiveTools?: unknown, approvalFields?: unknown, blockingFields?: unknown } | undefined} config
 * @returns {{ tools: string[], ptcNoArgs: boolean, syntaxCheck: boolean, syntaxRepair: boolean, argRepair: boolean, unboundedInteractive: boolean, recoverEnvironment: boolean, waitForUser: boolean, interactiveTools: string[], approvalFields: string[], blockingFields: string[] }}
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
  return {
    tools,
    ptcNoArgs: booleanOption(config, 'ptcNoArgs', false),
    syntaxCheck: booleanOption(config, 'syntaxCheck', true),
    syntaxRepair: booleanOption(config, 'syntaxRepair', true),
    argRepair: booleanOption(config, 'argRepair', true),
    unboundedInteractive: booleanOption(config, 'unboundedInteractive', false),
    recoverEnvironment: booleanOption(config, 'recoverEnvironment', false),
    // Waiting for a human is excluded from the execution budget by default; the legacy
    // compatibility switches above keep their explicit opt-in defaults.
    waitForUser: booleanOption(config, 'waitForUser', true),
    interactiveTools: nameList(config, 'interactiveTools', DEFAULT_INTERACTIVE_TOOLS),
    approvalFields: nameList(config, 'approvalFields', DEFAULT_APPROVAL_FIELDS),
    blockingFields: nameList(config, 'blockingFields', DEFAULT_BLOCKING_FIELDS),
  };
}

export { syntaxProblem } from './syntax.js';

/** Describe an unknown thrown value for a warning line. @param {unknown} error */
function describe(error) {
  if (error instanceof Error && typeof error.message === 'string' && error.message !== '') return error.message;
  return typeof error === 'string' && error !== '' ? error : 'unknown error';
}

/** Report a contained diagnostic/association failure without changing the host result. */
function warn(ctx, message) {
  try {
    ctx?.logger?.warn?.(message);
  } catch {
    // A logger failure must never change a tool outcome.
  }
}

/** @param {unknown} value */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Roots are model-direct or outer calls; parent presence alone identifies a child. */
function isRoot(exec) {
  return isRecord(exec) && exec.parent === undefined;
}

/** Program subcalls are recognized only by their parent record, never by call ids. */
function isChild(exec) {
  return isRecord(exec) && exec.parent !== undefined;
}

/** Whether the root error is the wrapper around an uncaught child ToolCallError. */
function isToolCallFailure(result) {
  const message = result?.error?.message;
  return typeof message === 'string' && message.startsWith(TOOL_CALL_FAILURE_PREFIX);
}

/**
 * Whether the root error is the native pre-dispatch binding rejection, which has no
 * corresponding child dispatch or child result. Only this exact ToolCallError head
 * may receive a root usage hint after association finds no child evidence.
 * @param {any} result - the failed root result.
 * @returns {boolean}
 */
function isNativeBindingFailure(result) {
  const message = result?.error?.message;
  if (typeof message !== 'string' || !message.startsWith(TOOL_CALL_FAILURE_PREFIX)) return false;
  const rest = message.slice(TOOL_CALL_FAILURE_PREFIX.length);
  if (!rest.startsWith(BINDING_ARGUMENTS_MESSAGE)) return false;
  const tail = rest.slice(BINDING_ARGUMENTS_MESSAGE.length);
  return tail === '' || /^\r?\n/.test(tail);
}

/**
 * Add one diagnostic to the settled call without changing its identity or failure state.
 * Only direct/root failures are eligible, and only the host's native accept decision
 * without replacement content/value can be extended. The returned decision swaps only
 * `content`; the host retains error, info, metadata, and result contexts.
 * @param {any} ctx - the plugin context.
 * @param {any} exec - the settled call.
 * @param {any} result - the dispatch result.
 * @param {any} decision - the decision returned by `next()`.
 * @param {ReturnType<typeof resolveConfig>} config - resolved configuration.
 * @param {boolean} recovered - whether the runtime reported a real recovery for this call.
 * @param {any} matched - associated child failure from the root take, or undefined.
 * @param {boolean} hadChildFailure - whether any child of this root failed at observe.
 * @param {any} baseline - pre-downstream failure snapshot.
 * @returns {any} the decision to report.
 */
function adapt(ctx, exec, result, decision, config, recovered, matched, hadChildFailure, baseline) {
  if (typeof decision !== 'object' || decision === null || typeof decision.kind !== 'string') return decision;
  if (!isRoot(exec)) return decision;
  // An aborted signal suppresses every diagnosis and recovery notice, including one
  // derived from a child failure or a real recovery.
  if (isSignalStopped(exec)) return decision;
  if (result?.isError === true) {
    if (!isNativeAccept(decision)) return decision;
    if (baseline === undefined || !failureResultUnchanged(baseline, result)) return decision;
    if (!hasVisibleFailureText(result?.content)) return decision;
    if (failureHasDiagnostic(result)) return decision;
    let diagnosis;
    if (matched !== undefined) {
      if (!isRecord(matched) || !isRecord(matched.exec) || !isRecord(matched.result)) return decision;
      // Only a uniquely associated, uncaught child failure is diagnosed here with the
      // child's original definition and result. The root wrapper is not used to guess.
      diagnosis = diagnoseFailure(ctx, matched.exec, matched.result, config);
      if (diagnosis === undefined) return decision;
    } else if (isToolCallFailure(result)) {
      // A ToolCallError wrapper with no unique association is never turned into a
      // child diagnosis. Only the genuine pre-dispatch binding usage error, observed
      // with no child failure at all, keeps its evidence-backed root usage hint.
      if (hadChildFailure || !isNativeBindingFailure(result)) return decision;
      diagnosis = diagnoseFailure(ctx, exec, result, config);
      if (diagnosis === undefined) return decision;
    } else {
      diagnosis = diagnoseFailure(ctx, exec, result, config);
      if (diagnosis === undefined) {
        if (!recovered || isStructuredStop(result, exec)) return decision;
        diagnosis = { category: 'runtime', action: 'suggested', message: RESET_ENVIRONMENT_MESSAGE };
      }
    }
    if (recovered && typeof diagnosis.message === 'string' && diagnosis.message !== '') {
      // Keep the real state-loss fact inside the existing marker, whether an advice
      // suggestion or a verified candidate; one call still emits at most one marker.
      diagnosis = { ...diagnosis, message: withRecoveryLossNote(diagnosis.message) };
    }
    const diagnostic = renderDiagnostic(diagnosis);
    if (typeof diagnostic !== 'string' || diagnostic === '') return decision;
    return appendDiagnostic(decision, result.content, diagnostic);
  }
  if (!recovered) return decision;
  if (!isNativeAccept(decision)) return decision;
  if (contentHasDiagnostic(result?.content)) return decision;
  const diagnostic = renderDiagnostic({ category: 'runtime', action: 'recovered', message: RECOVERY_MESSAGE });
  if (typeof diagnostic !== 'string' || diagnostic === '') return decision;
  return appendDiagnostic(decision, result?.content, diagnostic);
}

/**
 * Consume the runtime recovery flag for this call, even when its diagnostic is not
 * emitted. The read clears the runtime's per-call flag so a later call cannot inherit it.
 * @param {any} ctx - the plugin context.
 * @param {{ takeRecovery?: (exec: any) => boolean } | undefined} runtime - installed runtime adapter.
 * @param {any} exec - the settled call.
 * @returns {boolean}
 */
function takeRecovery(ctx, runtime, exec) {
  if (typeof runtime?.takeRecovery !== 'function') return false;
  try {
    return runtime.takeRecovery(exec) === true;
  } catch (error) {
    warn(ctx, 'ptc-optimizer: skipped the runtime recovery flag: ' + describe(error));
    return false;
  }
}

/**
 * Install the plugin: resolve config, start the optional runtime adapter, create the
 * child-failure association, and register the diagnostic/result observers.
 * @param {any} ctx - the cordis context.
 * @param {any} [config] - raw plugin config.
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config);
  let disposeGuard = () => {};
  try {
    disposeGuard = installFullAccessGuard(ctx);
  } catch (error) {
    // The guard is additive: its absence must not disable result diagnostics.
    warn(ctx, 'ptc-optimizer: full-access escalation guard unavailable: ' + describe(error));
  }
  let runtime;
  try {
    runtime = installRuntime(ctx, settings);
  } catch (error) {
    // A runtime compatibility failure must not disable result diagnostics.
    warn(ctx, 'ptc-optimizer: runtime compatibility unavailable: ' + describe(error));
    runtime = undefined;
  }
  let association;
  try {
    association = createAssociation();
  } catch {
    // Association is a best-effort observer; diagnostics still run without it.
    association = undefined;
  }
  // One short-lived flag per active root: whether any child failed when observed.
  // This lets the root wrapper fall back only to a proven pre-dispatch usage hint.
  const rootChildFailures = new Map();
  const noteRootChildFailure = (token) => {
    if (token === undefined || token === null) return;
    rootChildFailures.delete(token);
    rootChildFailures.set(token, true);
    while (rootChildFailures.size > MAX_TRACKED_ROOTS) {
      const oldest = rootChildFailures.keys().next().value;
      rootChildFailures.delete(oldest);
    }
  };
  const consumeRootChildFailure = (token) => {
    if (token === undefined || token === null) return false;
    const seen = rootChildFailures.get(token) === true;
    rootChildFailures.delete(token);
    return seen;
  };
  const noteChildFailure = (exec, result) => {
    try {
      if (result?.isError !== true) return;
      const parent = exec?.parent;
      if (!isRecord(parent)) return;
      noteRootChildFailure(parent.token);
    } catch (error) {
      // Child evidence is advisory; a hostile descriptor is treated as no evidence.
    }
  };
  const observeChild = (exec, result, decision, baseline) => {
    // A failed child whose failure fields were changed in place by the downstream
    // chain must not be observed as a native failure: association would otherwise
    // snapshot the rewritten body and treat it as authoritative. Passing a
    // non-native decision keeps the record ineligible while the real decision is
    // returned untouched to the host.
    let observed = decision;
    try {
      if (result?.isError === true && (baseline === undefined || !failureResultUnchanged(baseline, result))) {
        observed = { kind: 'block' };
      }
    } catch {
      observed = { kind: 'block' };
    }
    try {
      association?.observe?.(exec, result, observed);
    } catch {
      // Association failures suppress child diagnosis; they never affect the host.
    }
  };
  const settleResult = (exec, result) => {
    try {
      association?.settle?.(exec, result);
    } catch {
      // Settlement is best-effort and never observable to the call.
    }
  };
  const takeRoot = (exec, result) => {
    try {
      return association?.take?.(exec, result);
    } catch {
      return undefined;
    }
  };
  const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
    let baseline;
    try {
      baseline = captureFailureResult(result);
    } catch (error) {
      warn(ctx, 'ptc-optimizer: skipped a result diagnostic: ' + describe(error));
      baseline = undefined;
    }
    let decision;
    let recovered = false;
    let matched;
    let hadChildFailure = false;
    try {
      decision = await next();
    } finally {
      // Always consume the runtime flag and root association state, even when next()
      // throws or downstream returns a decision that will not receive feedback.
      recovered = takeRecovery(ctx, runtime, exec);
      if (isRoot(exec)) {
        hadChildFailure = consumeRootChildFailure(exec?.token);
        matched = takeRoot(exec, result);
      }
    }
    try {
      if (isChild(exec)) {
        noteChildFailure(exec, result);
        observeChild(exec, result, decision, baseline);
        return decision;
      }
      return adapt(ctx, exec, result, decision, settings, recovered, matched, hadChildFailure, baseline);
    } catch (error) {
      // Diagnostics are advisory: a failing matcher may never change the call's outcome.
      warn(ctx, 'ptc-optimizer: skipped a result diagnostic: ' + describe(error));
      return decision;
    }
  });
  const offResult = ctx.on('tools/result', (exec, result) => {
    settleResult(exec, result);
    if (isRoot(exec)) {
      try {
        rootChildFailures.delete(exec?.token);
      } catch {
        // A result observer must not throw into the host's emit path.
      }
    }
  });
  if (typeof ctx.effect === 'function') {
    // The disposer is async because runtime disposal may await a provider teardown;
    // both listeners and the association state are removed even when one step fails.
    ctx.effect(() => async () => {
      try {
        if (typeof offPost === 'function') offPost();
      } catch (error) {
        warn(ctx, 'ptc-optimizer: failed to remove the diagnostic listener: ' + describe(error));
      }
      try {
        if (typeof offResult === 'function') offResult();
      } catch (error) {
        warn(ctx, 'ptc-optimizer: failed to remove the result observer: ' + describe(error));
      }
      try {
        association?.clear?.();
      } catch {
        // Clearing private association state cannot change host state.
      }
      try {
        rootChildFailures.clear();
      } catch {
        // Clearing a private map cannot change host state.
      }
      try {
        disposeGuard();
      } catch (error) {
        warn(ctx, 'ptc-optimizer: failed to remove the full-access escalation guard: ' + describe(error));
      }
      try {
        await runtime?.dispose?.();
      } catch (error) {
        warn(ctx, 'ptc-optimizer: failed to dispose runtime compatibility: ' + describe(error));
      }
    });
  }
}
