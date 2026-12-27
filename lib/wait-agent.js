/**
 * Make wait_agent program calls wait until new input while a live subagent can
 * still produce it, instead of returning at their own timeout.
 *
 * The official wait_agent tool resolves `{ timedOut: true }` when its timeout_ms
 * expires and `{ timedOut: false }` when the caller's next-step inbox gets new
 * input. A program that passes a short timeout therefore gets control back while
 * the child is still working. Re-entering the official execute while it reports
 * a timeout keeps every settlement owned by that tool: its inbox subscription
 * still ends the wait on messages, completion notifications, and user steering,
 * and its cancellation, caller-disposal, and plugin-unload paths still reject.
 *
 * Re-entering is useful only while another subagent activation in the caller's
 * tree is live. With none left, no completion or message can end the wait, and
 * queued next-turn input does not end the official next-step wait either, so the
 * loop would keep the whole turn blocked. The wrapper therefore checks the
 * caller's tree after each timeout and returns the official `{ timedOut: true }`
 * result when no other live subagent remains.
 *
 * Rewriting timeout_ms would only replace one finite timer with another (the
 * official argument range caps it at one hour) and would change what the call
 * records. The definition wrapper below loops only on the official
 * `{ timedOut: true }` shape and only for calls made by a program; native calls
 * keep the tool's own timeout behavior.
 */

/** The official subagent inbox-wait tool handled here. */
export const WAIT_AGENT_NAME = 'wait_agent';

/**
 * Whether the caller's tree still holds another live subagent activation.
 *
 * The subagent capacity includes starting, resident, stopping, and external
 * children, but excludes the tree root. A child caller occupies one slot itself
 * and is removed because it cannot wake itself. A missing service or a failed
 * lookup reports no live subagent, so the wait keeps its official timeout.
 * @param {any} ctx - cordis context carrying the subagents service.
 * @param {any} caller - the program's calling Agent.
 * @returns {boolean} true when another live subagent can still wake the caller.
 */
export function hasLiveSubagent(ctx, caller) {
  if (caller === undefined || caller === null) return false;
  let subagents;
  try {
    subagents = ctx?.get?.('subagents');
  } catch {
    return false;
  }
  if (typeof subagents?.capacityOf !== 'function' || typeof subagents?.rootOf !== 'function') return false;
  try {
    const running = subagents.capacityOf(caller)?.running;
    if (!Number.isInteger(running) || running <= 0) return false;
    const root = subagents.rootOf(caller);
    // The root consumes no slot; every child, including this caller, occupies one.
    return root === caller || running > 1;
  } catch {
    return false;
  }
}

/**
 * Build the wrapper registry for one plugin load.
 *
 * `wrap` mutates the resolved tool definition in place; the wrapper can then
 * re-enter the definition execute without changing the recorded arguments or
 * re-running tool policy. `dispose` stops any in-flight loop after its current
 * attempt and restores only an execute function this registry installed.
 * @param {{ hasLiveSubagent?: (exec: any) => boolean }} [options]
 *   Re-enter only while this returns true. The callback runs after each official
 *   timeout; an omitted callback, false, or a thrown check keeps the official
 *   timeout result.
 * @returns {{ wrap: (definition: any) => void, dispose: () => void }}
 */
export function createWaitAgentUnbounded(options = {}) {
  const checkLive = typeof options?.hasLiveSubagent === 'function' ? options.hasLiveSubagent : undefined;
  /** @type {Map<any, { execute: (...args: any[]) => Promise<any>, wrapper: (...args: any[]) => Promise<any> }>} */
  const wrapped = new Map();
  let active = true;

  /** @param {any} definition - the definition the dispatch resolved. */
  function wrap(definition) {
    if (!active || definition === null || typeof definition !== 'object') return;
    if (definition.name !== WAIT_AGENT_NAME || typeof definition.execute !== 'function') return;
    const current = wrapped.get(definition);
    if (current !== undefined && definition.execute === current.wrapper) return;
    const execute = definition.execute;
    const wrapper = async function waitAgentWithoutTimeout(args, exec) {
      // A program call carries its enclosing execution; native calls do not.
      // This wrapper can be installed because a program used the shared
      // definition, so larger native calls must still see the original timeout.
      if (exec?.parent === undefined) return execute.call(this, args, exec);
      for (;;) {
        const value = await execute.call(this, args, exec);
        // Cancellation and plugin unload make the next attempt pointless. The
        // tool pipeline owns the canonical cancelled result for this attempt.
        if (!active || exec.signal?.aborted) return value;
        if (value === null || typeof value !== 'object' || value.timedOut !== true) return value;
        if (checkLive === undefined) return value;
        try {
          // Re-entering with no live subagent would wait for input that no one can
          // send; the official timeout result keeps the turn able to finish.
          if (checkLive(exec) !== true) return value;
        } catch {
          return value;
        }
      }
    };
    try {
      definition.execute = wrapper;
    } catch (error) {
      throw new Error('could not wrap ' + WAIT_AGENT_NAME + ': ' + (error instanceof Error ? error.message : String(error)), { cause: error });
    }
    wrapped.set(definition, { execute, wrapper });
  }

  function dispose() {
    active = false;
    for (const [definition, { execute, wrapper }] of wrapped) {
      if (definition.execute !== wrapper) continue;
      try {
        definition.execute = execute;
      } catch {
        // A read-only definition cannot be restored; the inactive wrapper still
        // stops looping after its current attempt.
      }
    }
    wrapped.clear();
  }

  return { wrap, dispose };
}
