/**
 * dsh-ptc-optimizer
 *
 * A read-only diagnostic adapter for DSH tool results.
 *
 * The plugin registers one `tools/post-execute` listener and nothing else. It never
 * rewrites call arguments, programs, permissions, or timeouts, and it never replaces
 * a tool value. A failed result whose structure is recognized receives exactly one
 * bounded diagnostic marker from `./advice.js`; an unrecognized failure normally passes
 * through unchanged. A failure that carries `result.meta` always passes through untouched,
 * because turning it into a block would drop the host metadata. A call whose retained
 * environment was released before a failed retry still reports that real side effect:
 * inside its existing marker, or as one `runtime/suggested` marker when no diagnosis
 * matched. A successful result stays untouched unless the runtime compatibility layer
 * reports a real recovery, which adds one `runtime/recovered` diagnostic.
 *
 * Downstream post-execute decisions are authoritative: a later listener's block or
 * content/value replacement is passed through as-is. When this listener has to turn an
 * accepted failure into a diagnostic block, it preserves the failure identity (`info`) and
 * merges the contexts both sides produced, because the host keeps only contexts attached
 * to the blocking decision itself.
 *
 * Optional compatibility mechanisms (environment recovery, bounded interactive waiting,
 * and the no-argument environment initializer) live in `./runtime.js` and are installed
 * only for their explicit opt-in configuration.
 */

import { DEFAULT_APPROVAL_FIELDS, DEFAULT_BLOCKING_FIELDS, DEFAULT_INTERACTIVE_TOOLS } from './deadline.js';
import { diagnoseFailure } from './advice.js';
import { parseDiagnostic, renderDiagnostic } from './diagnostics.js';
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
 * Defaults keep every capability on the diagnostic side: analysis is enabled, while every
 * action that changes a call, program, timeout, or runtime stays off unless explicitly opted in.
 * @param {{ tools?: unknown, argRepair?: unknown, syntaxCheck?: unknown, syntaxRepair?: unknown, ptcNoArgs?: unknown, unboundedInteractive?: unknown, recoverEnvironment?: unknown, interactiveTools?: unknown, approvalFields?: unknown, blockingFields?: unknown } | undefined} config
 * @returns {{ tools: string[], ptcNoArgs: boolean, syntaxCheck: boolean, syntaxRepair: boolean, argRepair: boolean, unboundedInteractive: boolean, recoverEnvironment: boolean, interactiveTools: string[], approvalFields: string[], blockingFields: string[] }}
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
    interactiveTools: nameList(config, 'interactiveTools', DEFAULT_INTERACTIVE_TOOLS),
    approvalFields: nameList(config, 'approvalFields', DEFAULT_APPROVAL_FIELDS),
    blockingFields: nameList(config, 'blockingFields', DEFAULT_BLOCKING_FIELDS),
  };
}

export { syntaxProblem } from './syntax.js';

/** Describe an unknown thrown value for a warning line. @param {unknown} error */
function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Log one internal skip without letting a missing logger turn it into a call failure. */
function warn(ctx, message) {
  try {
    ctx?.logger?.warn?.(message);
  } catch {
    // A logger failure must never affect the intercepted result.
  }
}

/**
 * Join the text blocks of a result content array.
 * @param {unknown} content - content blocks, or already joined text.
 * @returns {string}
 */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'object' && block !== null && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/**
 * Whether this content or text already carries a diagnostic marker.
 *
 * Another copy of the plugin, or a persisted feedback block, can leave a marker behind;
 * adding a second one would make one failure look like several independent events.
 * @param {unknown} value - content blocks or raw text.
 * @returns {boolean}
 */
function hasDiagnostic(value) {
  const text = typeof value === 'string' ? value : textOf(value);
  if (text === '') return false;
  try {
    return parseDiagnostic(text) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Whether the failed result still carries text that can be preserved as-is.
 *
 * An empty or non-text content array may be the result of an upstream redaction or
 * projection that hid the error body; the raw `error.message` must not be used to
 * reconstruct it.
 * @param {unknown} content - result content blocks.
 * @returns {boolean}
 */
function hasPreservableText(content) {
  if (!Array.isArray(content)) return false;
  return content.some(block => typeof block === 'object' && block !== null
    && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '');
}

/**
 * Build feedback that keeps every original block and appends one diagnostic block.
 *
 * The leading `Error: ` envelope is removed from the first non-empty text block because the
 * host rebuilds a blocked failure's message from these blocks without that envelope.
 * Whitespace-only text blocks before it are kept as-is. Non-text blocks (images,
 * resources) stay in their original order and are never replaced by text.
 * @param {unknown[]} content - the original result content blocks.
 * @param {string} diagnostic - the rendered diagnostic text.
 * @returns {unknown[] | undefined} feedback blocks, or undefined when no text is present.
 */
function failureFeedback(content, diagnostic) {
  const blocks = [];
  let firstText = true;
  let hasText = false;
  for (const block of content) {
    if (typeof block === 'object' && block !== null && block.type === 'text' && typeof block.text === 'string') {
      const nonEmpty = block.text.trim() !== '';
      let text = block.text;
      if (nonEmpty) {
        hasText = true;
        if (firstText) {
          firstText = false;
          text = text.replace(/^Error: /, '');
        }
      }
      blocks.push(text === block.text ? block : { ...block, text });
    } else {
      blocks.push(block);
    }
  }
  if (!hasText) return undefined;
  // A leading newline keeps the marker at the start of a line even when a renderer
  // concatenates blocks without a separator.
  blocks.push({ type: 'text', text: '\n' + diagnostic });
  return blocks;
}

/**
 * Compose the diagnostic decision for an accepted failure.
 *
 * The host rebuilds a blocked result's failure message from `feedback` and drops the
 * original result's `additionalContexts`; it keeps only the decision's own contexts, so
 * both sides' contexts are carried here alongside the failure identity.
 * @param {any} decision - the accepted post-execute decision.
 * @param {any} result - the failed dispatch result.
 * @param {unknown[]} feedback - the original blocks plus the diagnostic.
 * @returns {any} block decision.
 */
function failureDecision(decision, result, feedback) {
  const contexts = [
    ...(Array.isArray(result?.additionalContexts) ? result.additionalContexts : []),
    ...(Array.isArray(decision?.additionalContexts) ? decision.additionalContexts : []),
  ];
  const info = typeof result?.error === 'object' && result.error !== null ? result.error.info : undefined;
  return {
    kind: 'block',
    feedback,
    ...info === undefined ? {} : { info },
    ...contexts.length === 0 ? {} : { additionalContexts: contexts },
  };
}

/**
 * Add one diagnostic to the settled call without changing its identity or failure state.
 * @param {any} ctx - the plugin context.
 * @param {any} exec - the settled call.
 * @param {any} result - the dispatch result.
 * @param {any} decision - the decision returned by `next()`.
 * @param {ReturnType<typeof resolveConfig>} config - resolved configuration.
 * @param {boolean} recovered - whether the runtime reported a real recovery for this call.
 * @returns {any} the decision to report.
 */
function adapt(ctx, exec, result, decision, config, recovered) {
  if (typeof decision !== 'object' || decision === null || typeof decision.kind !== 'string') return decision;
  if (result?.isError === true) {
    // Blocking a failure rebuilds the decision as feedback and drops result.meta. Metadata
    // is host state, so leave any result that carries it completely untouched, even when
    // that means dropping a diagnostic.
    if (result?.meta !== undefined) return decision;
    // A downstream listener already blocked the failure or replaced its content. Its
    // decision is authoritative, and rebuilding a block here could restore text a
    // redaction was meant to hide.
    if (decision.kind !== 'accept') return decision;
    if (Object.hasOwn(decision, 'content') || Object.hasOwn(decision, 'value')) return decision;
    // Only annotate when the failed result still exposes original text; an emptied or
    // non-text body may be an upstream redaction, and `error.message` must not be used to
    // bring the hidden error back.
    if (!hasPreservableText(result?.content)) return decision;
    if (hasDiagnostic(result.content) || hasDiagnostic(result?.error?.message)) return decision;
    let diagnosis = diagnoseFailure(ctx, exec, result, config);
    if (diagnosis === undefined) {
      if (!recovered) return decision;
      // The environment release is a real side effect the model must know about even
      // when the failure itself has no captured diagnosis. This stays one
      // runtime/suggested marker and never claims a successful recovery.
      diagnosis = { category: 'runtime', action: 'suggested', message: RESET_ENVIRONMENT_MESSAGE };
    } else if (recovered && typeof diagnosis.message === 'string' && diagnosis.message !== '') {
      // Keep the release visible inside the existing marker, whether it is a suggestion
      // or a candidate, so one failed call never produces two markers.
      diagnosis = { ...diagnosis, message: withRecoveryLossNote(diagnosis.message) };
    }
    const diagnostic = renderDiagnostic(diagnosis);
    if (typeof diagnostic !== 'string' || diagnostic === '') return decision;
    const feedback = failureFeedback(result.content, diagnostic);
    if (feedback === undefined) return decision;
    return failureDecision(decision, result, feedback);
  }
  if (!recovered) return decision;
  // Success with a real runtime recovery: append the marker only when the accepted
  // decision leaves the result's content in effect. A replaced content, a replaced value,
  // or a downstream block is authoritative and is passed through untouched.
  if (decision.kind !== 'accept' || Object.hasOwn(decision, 'content') || Object.hasOwn(decision, 'value')) return decision;
  const content = Array.isArray(result?.content) ? result.content : [];
  if (hasDiagnostic(content)) return decision;
  const diagnostic = renderDiagnostic({ category: 'runtime', action: 'recovered', message: RECOVERY_MESSAGE });
  if (typeof diagnostic !== 'string' || diagnostic === '') return decision;
  return { ...decision, content: [...content, { type: 'text', text: '\n' + diagnostic }] };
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
 * Install the plugin: resolve config, start the optional runtime adapter, and register the
 * single post-execute diagnostic listener.
 * @param {any} ctx - the cordis context.
 * @param {any} [config] - raw plugin config.
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config);
  let runtime;
  try {
    runtime = installRuntime(ctx, settings);
  } catch (error) {
    // A runtime compatibility failure must not disable result diagnostics.
    warn(ctx, 'ptc-optimizer: runtime compatibility unavailable: ' + describe(error));
    runtime = undefined;
  }
  const off = ctx.on('tools/post-execute', async (exec, result, next) => {
    let decision;
    let recovered = false;
    try {
      decision = await next();
    } finally {
      // Always take the flag, even when next() threw or another listener replaced the
      // result, so it cannot leak into a follow-up call.
      recovered = takeRecovery(ctx, runtime, exec);
    }
    try {
      return adapt(ctx, exec, result, decision, settings, recovered);
    } catch (error) {
      // Diagnostics are advisory: a failing matcher may never change the call's outcome.
      warn(ctx, 'ptc-optimizer: skipped a result diagnostic: ' + describe(error));
      return decision;
    }
  });
  if (typeof ctx.effect === 'function') {
    // The disposer is async because runtime disposal may await an initializer/provider
    // teardown; it captures its own rejections so plugin unload never rejects.
    ctx.effect(() => async () => {
      try {
        if (typeof off === 'function') off();
      } catch (error) {
        warn(ctx, 'ptc-optimizer: failed to remove the diagnostic listener: ' + describe(error));
      }
      try {
        await runtime?.dispose?.();
      } catch (error) {
        warn(ctx, 'ptc-optimizer: failed to dispose runtime compatibility: ' + describe(error));
      }
    });
  }
}
