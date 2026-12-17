/**
 * Deadline handling for PTC programs that stop and wait on a human.
 *
 * A PTC program runs under an elapsed budget (`run_code` defaults to 120 s, capped
 * by the deployment). Two kinds of call inside it hand control to the user:
 *
 * - `ask_user_question` blocks until the user answers;
 * - an escalation request (`sandbox_permissions` + `justification`) on a nested
 *   shell or file call blocks until the user approves it.
 *
 * The budget then decides for the user. Mid-wait the program dies with
 *   code run failed (timeout): execution timed out during execution (120000ms)
 * and both the question and its answer are lost — native mode has no such budget,
 * which is why the same wait works there.
 *
 * The runtime contract already has the answer: `PtcRunRequest.timeoutMs` accepts
 * `null` for "no deadline" (`dsh-ptc-runtime-node`: `spec.timeoutMs === null`
 * installs no timer at all). The tool's own argument validation only lets the model
 * pass a positive number, so the null never reaches the provider through `run_code`.
 * The provider's `resolve()` is where the request becomes a run spec, so a program
 * that may wait on a human is resolved with no deadline instead — the exact
 * behaviour native mode has for the same wait.
 */

import { restoreMethod, unwrapService } from './service-patch.js';
import { tokenize } from './syntax.js';

/**
 * Marks a patched `resolve` and carries that wrapper's live target lists.
 *
 * The wrapper belongs to the runtime service, which outlives a plugin reload. A
 * second load therefore must not skip (its settings would never take effect) and
 * must not stack (two wrappers decide twice), so it updates the marked object in
 * place and the single wrapper keeps reading it.
 */
export const UNBOUNDED_MARK = Symbol.for('dsh-ptc-optimizer/unbounded-deadline');

/**
 * Tools whose call can block the program until a human answers or a waited-for peer
 * completes. `trellis_wait` belongs to the installed dsh-trellis plugin and blocks on a
 * subagent; a program that calls it is waiting on another run, not spending its budget.
 */
export const DEFAULT_INTERACTIVE_TOOLS = Object.freeze(['ask_user_question', 'wait_agent', 'trellis_wait']);

/**
 * Fields whose literal value means the call itself consumes a long wait: a numeric
 * `timeoutMs` on a nested call (a ten-minute shell command, say), or `wait: true` on a
 * job or terminal read. The program cannot honor either under a smaller budget.
 */
export const DEFAULT_BLOCKING_FIELDS = Object.freeze(['timeoutMs', 'wait']);

/** Argument fields whose presence means a nested call will ask the user for approval. */
export const DEFAULT_APPROVAL_FIELDS = Object.freeze(['sandbox_permissions']);

/**
 * A program that could stop and wait on a human.
 *
 * The decision has to be made when the program is resolved, before it runs, so no "is a
 * wait pending right now" signal exists yet. Matching the bare name would be far too
 * eager: a comment, a printed example or a search pattern that mentions the tool would
 * lift the program's only budget, and the runtime derives the sub-call allowance from the
 * same field (`dsh-tool-executor-ptc` uses Infinity when the deadline is null). So the
 * shape is a call — `tools.name(` or an alias call `name(` — or a field being set.
 *
 * Strings, template literals and comments are blanked first: `"ask_user_question("` in a
 * message the program prints, or a comment that reminds the reader to use it, is not a
 * wait, and a false match costs more than the deadline — the executor derives the nested
 * call allowance from the same field (`dsh-tool-executor-ptc` uses Infinity when the
 * deadline is null). A call inside a `${…}` substitution is therefore missed rather than
 * guessed at: the cost of missing it is one timeout, the cost of guessing is a runaway run.
 * @param {unknown} program - the program source the runtime is about to resolve.
 * @param {{ tools?: readonly string[], fields?: readonly string[], blockingFields?: readonly string[], budgetMs?: number }} [targets]
 * @returns {boolean} true when the program may hand control to the user.
 */
export function wantsUnbounded(program, targets = {}) {
  if (typeof program !== 'string') return false;
  const tools = targets.tools ?? [];
  const fields = targets.fields ?? [];
  const code = codeOnly(program);
  // A call of either shape (`tools.name(` or an alias `name(`), or a reference to the binding
  // (`tools.name` not followed by a call), which is how an alias is made.
  const calls = tools.some(tool => {
    const name = escapeRegExp(tool);
    // A call (`tools.name(` or an alias `name(`), or the qualified reference an alias is
    // made from (`tools.name`). A bare mention in a string or a printed example is not a
    // wait, and treating it as one would lift the program's only budget.
    return new RegExp('(?:^|[^\\w$.])' + name + '\\s*\\(').test(code)
      || new RegExp('\\btools\\s*\\.\\s*' + name + '\\b').test(code);
  });
  const sets = fields.some(field => new RegExp('(?:^|[^\\w$])' + escapeRegExp(field) + '\\s*:').test(code));
  // A call that carries its own budget or asks to block. The value is part of the shape:
  // `wait: false` is a non-blocking read, and a `timeoutMs` shorter than the program budget
  // it would replace is not a reason to lift that budget at all. A budget equal to the
  // program budget counts: the program timer starts before the nested call is dispatched,
  // so it fires first, aborts the call (`tool call aborted`) and kills the job — before
  // dsh-tool-bash can promote a still-running foreground command to a background job
  // (`promoteOnTimeout`, on by default).
  const budget = targets.budgetMs ?? DEFAULT_BUDGET_MS;
  const blockingFields = targets.blockingFields ?? [];
  const blocking = blockingFields.some((field) => {
    const pattern = new RegExp('(?:^|[^\\w$])' + escapeRegExp(field) + '\\s*:\\s*(true|\\d+)', 'g');
    for (const match of code.matchAll(pattern)) {
      if (match[1] === 'true') return true;
      if (Number(match[1]) >= budget) return true;
    }
    return false;
  });
  return calls || sets || blocking;
}

/** The `run_code` budget when a runtime does not report its own. */
const DEFAULT_BUDGET_MS = 120000;

/**
 * The program with every string, template literal and comment blanked out.
 *
 * Offsets do not matter here, only which characters can carry code, so blanked spans become
 * spaces and newlines are kept. Comments are removed by the tokenizer already; the textual
 * pass that follows can only meet real comment markers, because any marker inside a string
 * or template was blanked with it.
 * @param {string} program - the program source.
 * @returns {string}
 */
function codeOnly(program) {
  const chars = [...program];
  const blank = (from, to) => {
    for (let index = from; index < to && index < chars.length; index += 1) {
      if (chars[index] !== '\n') chars[index] = ' ';
    }
  };
  for (const token of tokenize(program)) {
    if (token.kind === 'string' || token.kind === 'template') blank(token.start, token.end);
  }
  // One linear pass: the obvious `/\*[\s\S]*?\*/` backtracks to the end of the program on
  // every `/*` that is never closed, which turns an unterminated comment into seconds of
  // main-thread work for every other agent.
  let index = 0;
  while (index < chars.length) {
    if (chars[index] === '/' && chars[index + 1] === '*') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 2;
      while (index < chars.length && !(chars[index] === '*' && chars[index + 1] === '/')) {
        if (chars[index] !== '\n') chars[index] = ' ';
        index += 1;
      }
      if (index < chars.length) {
        chars[index] = ' ';
        chars[index + 1] = ' ';
        index += 2;
      }
      continue;
    }
    if (chars[index] === '/' && chars[index + 1] === '/') {
      while (index < chars.length && chars[index] !== '\n') {
        chars[index] = ' ';
        index += 1;
      }
      continue;
    }
    index += 1;
  }
  return chars.join('');
}

/**
 * Text with regex metacharacters escaped, for building a literal pattern.
 * @param {string} value - a literal name.
 * @returns {string} the escaped text.
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
/**
 * Resolve human-waiting programs without any deadline.
 *
 * The wrapper delegates every other field and only replaces a numeric budget, so a
 * provider that already has no deadline, or one that rejects the request, keeps its own
 * behaviour. Idempotent: a patched `resolve` is never wrapped twice; a later install only
 * refreshes the target lists the existing wrapper reads.
 *
 * Ownership decides restoration. The runtime service is a Cordis proxy that wraps function
 * properties, so the installed function is never identical to what `service.resolve`
 * returns; the mark is the identity, and the token decides which plugin instance may undo
 * the patch. A disposing instance that no longer owns the wrapper leaves it alone.
 * @param {any} runtime - the PTC runtime service (`ctx.get('ptcRuntime')`).
 * @param {{ tools?: readonly string[], fields?: readonly string[], blockingFields?: readonly string[], budgetMs?: number }} [targets]
 * @returns {(() => void) | undefined} restores the original method; undefined when the
 *   runtime has no `resolve` to wrap, so the caller keeps the install attempt open.
 */
export function installUnboundedDeadline(runtime, targets = {}) {
  // The patch belongs to the provider, not to the proxy this call was handed.
  const provider = unwrapService(runtime);
  const resolve = provider?.resolve;
  if (typeof resolve !== 'function') return undefined;
  const token = Symbol('ptc-optimizer/deadline-owner');
  const marked = resolve[UNBOUNDED_MARK];
  if (marked !== undefined && typeof marked === 'object') {
    if (targets.tools !== undefined) marked.tools = [...targets.tools];
    if (targets.fields !== undefined) marked.fields = [...targets.fields];
    if (targets.blockingFields !== undefined) marked.blockingFields = [...targets.blockingFields];
    if (targets.budgetMs !== undefined) marked.budgetMs = targets.budgetMs;
    marked.owner = token;
    return () => {
      if (marked.owner !== token) return;
      marked.owner = undefined;
      restoreMethod(provider, 'resolve', resolve, marked.hadOwn === true, marked.original);
    };
  }
  const live = {
    tools: [...(targets.tools ?? [])], fields: [...(targets.fields ?? [])],
    blockingFields: [...(targets.blockingFields ?? [])], budgetMs: targets.budgetMs,
    owner: token, original: resolve, hadOwn: Object.hasOwn(provider, 'resolve'),
  };
  const wrapped = function resolveWithUnboundedDeadline(request) {
    const spec = resolve.call(this, request);
    if (spec === null || typeof spec !== 'object' || typeof spec.timeoutMs !== 'number') return spec;
    // The budget this call would actually enforce — the run_code timeoutMs or the
    // provider default resolved here — not the service default seen at install time.
    const budget = { ...live, budgetMs: spec.timeoutMs };
    return wantsUnbounded(request?.program, budget) ? { ...spec, timeoutMs: null } : spec;
  };
  wrapped[UNBOUNDED_MARK] = live;
  provider.resolve = wrapped;
  return () => {
    if (live.owner !== token) return;
    live.owner = undefined;
    restoreMethod(provider, 'resolve', wrapped, live.hadOwn, live.original);
  };
}
