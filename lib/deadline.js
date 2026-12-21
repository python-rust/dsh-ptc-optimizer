/**
 * Bounded compatibility policy for PTC programs that directly wait on a human.
 *
 * A PTC program runs under an elapsed budget (`run_code` defaults to 120 s, capped by
 * the deployment). A program whose first statement asks the user a question or waits
 * for a peer can spend more than that default. The old policy answered this by
 * rewriting the resolved spec to `timeoutMs: null` when program text looked like it
 * might wait — guessing from tool references, aliases and field names. That removed
 * the program's only budget and could be triggered by text that never ran.
 *
 * The kept compatibility policy is deliberately narrow:
 *
 * - it only exists when `unboundedInteractive` is explicitly enabled;
 * - only the root `run_code` resolve of the current dispatch is eligible, and an
 *   explicit `timeoutMs` is never changed;
 * - the budget is raised only to the host's own cap, bounded at ten minutes
 *   ({@link MAX_BOUNDED_INTERACTIVE_MS}), never to an unbounded `null`; without a
 *   reliable host cap the provider's resolved budget stands;
 * - only a program whose first statement is a direct `await tools.NAME(` call (or
 *   `const name = await tools.NAME(`) to a configured interactive tool that the
 *   request actually binds counts. Later statements, aliases, optional chaining,
 *   strings, templates, regexes, functions and conditions are never inspected; a
 *   missed unusual call only keeps the provider's default budget.
 *
 * `approvalFields` and `blockingFields` remain accepted configuration keys, but the
 * bounded policy never reads argument fields, so they no longer influence timeouts.
 */

import { restoreMethod, unwrapService } from './service-patch.js';
import { tokenize } from './syntax.js';

/**
 * Marks a patched `resolve` and carries that wrapper's live configuration.
 *
 * The wrapper belongs to the runtime service, which outlives a plugin reload. A
 * second load updates the marked object in place instead of stacking a wrapper or
 * skipping its settings.
 */
export const BOUNDED_MARK = Symbol.for('dsh-ptc-optimizer/bounded-interactive-deadline');

/** Largest program budget (ms) this compatibility layer may ever apply. */
export const MAX_BOUNDED_INTERACTIVE_MS = 600000;

/** Default tools whose direct call may block on a human or another run. */
export const DEFAULT_INTERACTIVE_TOOLS = Object.freeze(['ask_user_question', 'wait_agent', 'trellis_wait']);

/**
 * Legacy field lists, kept only so the old configuration keys stay parseable.
 * `timeoutMs`, `wait` and `sandbox_permissions` in a program are ordinary arguments.
 */
export const DEFAULT_BLOCKING_FIELDS = Object.freeze(['timeoutMs', 'wait']);
export const DEFAULT_APPROVAL_FIELDS = Object.freeze(['sandbox_permissions']);

/** Only this leading slice of a program is tokenized. */
const INSPECT_CHARS = 4096;
/** Longer programs are never considered for the bounded policy. */
const MAX_PROGRAM_CHARS = 256 * 1024;
const DECLARATION_WORDS = new Set(['const', 'let', 'var']);

/**
 * The bounded host cap this layer may apply to a program budget.
 *
 * The provider exposes `timeout: { defaultMs, maxMs }`; a Cordis service proxy can
 * hand a getter back as a function, so both shapes are read.
 * @param {any} runtime - the PTC runtime service.
 * @returns {number | undefined} `min(maxMs, 600000)`, or undefined without a reliable cap.
 */
export function reliableHostCap(runtime) {
  let descriptor;
  try {
    descriptor = runtime?.timeout;
    if (typeof descriptor === 'function') descriptor = descriptor.call(runtime);
  } catch {
    return undefined;
  }
  if (descriptor === null || typeof descriptor !== 'object') return undefined;
  const maxMs = descriptor.maxMs;
  if (typeof maxMs !== 'number' || !Number.isFinite(maxMs) || maxMs <= 0) return undefined;
  return Math.min(maxMs, MAX_BOUNDED_INTERACTIVE_MS);
}

/**
 * Whether the program's first statement is a direct call to a bound interactive tool.
 *
 * Recognized leading shapes: `await tools.NAME(` and
 * `const|let|var binding = await tools.NAME(`; comments and whitespace before the
 * statement are skipped by the tokenizer. `tools` must be the global of a request
 * binding that owns `NAME` as a function, and `NAME` must be configured.
 * @param {unknown} program
 * @param {unknown} bindings
 * @param {readonly string[]} tools
 * @returns {boolean}
 */
export function callsConfirmedInteractiveTool(program, bindings, tools) {
  if (typeof program !== 'string' || program.length === 0 || program.length > MAX_PROGRAM_CHARS) return false;
  if (!Array.isArray(bindings) || bindings.length === 0 || !Array.isArray(tools) || tools.length === 0) return false;
  const interactive = new Set(tools.filter(tool => typeof tool === 'string' && tool.length > 0));
  if (interactive.size === 0) return false;
  let tokens;
  try {
    tokens = tokenize(program.slice(0, INSPECT_CHARS));
  } catch {
    return false;
  }
  const word = index => (tokens[index]?.kind === 'word' ? program.slice(tokens[index].start, tokens[index].end) : undefined);
  let cursor;
  if (word(0) === 'await') cursor = 1;
  else if (DECLARATION_WORDS.has(word(0) ?? '') && tokens[1]?.kind === 'word'
    && tokens[2]?.kind === '=' && word(3) === 'await') cursor = 4;
  else return false;
  const global = word(cursor);
  if (global === undefined || tokens[cursor + 1]?.kind !== '.') return false;
  const name = word(cursor + 2);
  if (name === undefined || tokens[cursor + 3]?.kind !== '(' || !interactive.has(name)) return false;
  try {
    for (const binding of bindings) {
      if (binding === null || typeof binding !== 'object' || binding.global !== global) continue;
      const functions = binding.functions;
      if (functions === null || typeof functions !== 'object') continue;
      if (Object.hasOwn(functions, name) && typeof functions[name] === 'function') return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Resolve interactive programs to the bounded host cap instead of no deadline.
 *
 * `claim(request, provider)` says whether this resolve is the root `run_code`
 * dispatch's own resolve; `true` allows a budget raise and `{ bound, tools? }` claims
 * the call with dispatch-specific settings (`bound: false` claims without a raise and
 * `tools` overrides `targets.tools` for this dispatch). `record(spec)` receives the
 * exact spec the wrapper returns, so recovery can tell the dispatch's own spec from
 * any nested or later one. The wrapper never changes an
 * explicit `timeoutMs`, never exceeds the host cap, never returns `null`, and treats
 * any analysis failure as "leave the spec alone". Idempotent: a patched `resolve` is
 * never wrapped twice, and the owner token decides which instance may restore it.
 * @param {any} runtime - the PTC runtime service (`ctx.get('ptcRuntime')`).
 * @param {{ tools?: readonly string[], claim?: (request: any, provider: any) => boolean | { bound?: boolean, tools?: readonly string[] } | undefined, record?: (spec: any) => void }} [targets]
 * @returns {(() => void) | undefined} restores the original method; undefined when
 *   the runtime has no `resolve` to wrap.
 */
export function installBoundedInteractiveDeadline(runtime, targets = {}) {
  const provider = unwrapService(runtime);
  const resolve = provider?.resolve;
  if (typeof resolve !== 'function') return undefined;
  const token = Symbol('ptc-optimizer/bounded-deadline-owner');
  const marked = resolve[BOUNDED_MARK];
  if (marked !== undefined && typeof marked === 'object') {
    if (targets.tools !== undefined) marked.tools = [...targets.tools];
    if (targets.claim !== undefined) marked.claim = targets.claim;
    if (targets.record !== undefined) marked.record = targets.record;
    marked.runtime = runtime;
    marked.owner = token;
    return () => {
      if (marked.owner !== token) return;
      marked.owner = undefined;
      marked.retired = true;
      restoreMethod(provider, 'resolve', resolve, marked.hadOwn === true, marked.original);
    };
  }
  const live = {
    tools: [...(targets.tools ?? [])], claim: targets.claim, record: targets.record, runtime,
    owner: token, original: resolve, hadOwn: Object.hasOwn(provider, 'resolve'), retired: false,
  };
  const wrapped = function resolveWithBoundedInteractiveBudget(request) {
    const spec = resolve.call(this, request);
    if (live.retired === true) return spec;
    let claimed = false;
    let mayBound = false;
    let tools = live.tools;
    try {
      if (typeof live.claim === 'function') {
        const outcome = live.claim(request, provider);
        if (outcome === true) {
          claimed = true;
          mayBound = true;
        } else if (outcome !== null && typeof outcome === 'object') {
          claimed = true;
          mayBound = outcome.bound === true;
          if (Array.isArray(outcome.tools)) tools = outcome.tools;
        }
      }
    } catch {
      claimed = false;
    }
    if (!claimed) return spec;
    let finalSpec = spec;
    try {
      if (mayBound && spec !== null && typeof spec === 'object'
        && request !== null && typeof request === 'object' && request.timeoutMs === undefined
        && typeof spec.timeoutMs === 'number' && Number.isFinite(spec.timeoutMs)) {
        const cap = reliableHostCap(live.runtime);
        if (cap !== undefined && spec.timeoutMs < cap
          && callsConfirmedInteractiveTool(request.program, request.bindings, tools)) {
          finalSpec = { ...spec, timeoutMs: cap };
        }
      }
    } catch {
      // Analysis must never fail or replace the host's resolved spec.
      finalSpec = spec;
    }
    try {
      live.record?.(finalSpec);
    } catch {
      // Losing the recovery note must never fail the host's resolve.
    }
    return finalSpec;
  };
  wrapped[BOUNDED_MARK] = live;
  provider.resolve = wrapped;
  return () => {
    if (live.owner !== token) return;
    live.owner = undefined;
    live.retired = true;
    restoreMethod(provider, 'resolve', wrapped, live.hadOwn, live.original);
  };
}
