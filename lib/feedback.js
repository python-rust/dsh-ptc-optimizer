/**
 * Append diagnostics to native accept decisions and preserve the original result.
 *
 * The host applies `accept.content` by swapping only the content array on the
 * authored result; `isError`, `error`, `meta`, and contexts remain the host's own
 * values. This module never builds a block decision, never re-creates contexts, and
 * never edits original blocks. It reads result fields through own data descriptors and
 * keeps a bounded, accessor-free snapshot of a failure to notice a downstream rewrite
 * between entering and leaving the post-execute waterfall. Top-level getters are never
 * invoked; accessors, unreadable, or over-limit data fails closed and no diagnostic is
 * appended.
 */

import { types as utilTypes } from 'node:util';
import { parseDiagnostic } from './diagnostics.js';

const MAX_SNAPSHOT_NODES = 1024;
const MAX_SNAPSHOT_DEPTH = 16;
const UNSAFE_SNAPSHOT = Symbol('ptc-optimizer.unsafe-snapshot');

/** @param {unknown} value */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read one own data property without invoking accessors or proxy traps. Missing and
 * inherited properties read as undefined; an accessor or unreadable descriptor is unsafe.
 * @param {unknown} value
 * @param {string} key
 * @returns {{ ok: boolean, value: unknown }}
 */
function ownData(value, key) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return { ok: true, value: undefined };
  if (utilTypes.isProxy(value)) return { ok: false, value: undefined };
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) return { ok: true, value: undefined };
    if (!('value' in descriptor)) return { ok: false, value: undefined };
    return { ok: true, value: descriptor.value };
  } catch {
    return { ok: false, value: undefined };
  }
}

/**
 * Copy a bounded, accessor-free plain data tree. Accessors, proxies, functions, custom
 * prototypes, cycles, and over-limit graphs return the unsafe sentinel so the caller can
 * fail closed. Strings are kept by reference; no getter or custom serialization runs.
 * @param {unknown} value
 * @param {{ nodes: number, ancestors: WeakSet<object> }} state
 * @param {number} depth
 * @returns {any}
 */
function snapshotValue(value, state, depth) {
  if (depth > MAX_SNAPSHOT_DEPTH) return UNSAFE_SNAPSHOT;
  state.nodes += 1;
  if (state.nodes > MAX_SNAPSHOT_NODES) return UNSAFE_SNAPSHOT;
  if (value === null) return null;
  const type = typeof value;
  if (type === 'function') return UNSAFE_SNAPSHOT;
  if (type !== 'object') return value;
  if (utilTypes.isProxy(value)) return UNSAFE_SNAPSHOT;
  if (state.ancestors.has(value)) return UNSAFE_SNAPSHOT;
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) return UNSAFE_SNAPSHOT;
      const length = Object.getOwnPropertyDescriptor(value, 'length');
      if (length === undefined || !('value' in length) || !Number.isSafeInteger(length.value) || length.value < 0) {
        return UNSAFE_SNAPSHOT;
      }
      if (length.value > MAX_SNAPSHOT_NODES - state.nodes) return UNSAFE_SNAPSHOT;
      const keys = Reflect.ownKeys(value);
      if (keys.length !== length.value + 1) return UNSAFE_SNAPSHOT;
      const copy = new Array(length.value);
      for (let index = 0; index < length.value; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) return UNSAFE_SNAPSHOT;
        const child = snapshotValue(descriptor.value, state, depth + 1);
        if (child === UNSAFE_SNAPSHOT) return UNSAFE_SNAPSHOT;
        Object.defineProperty(copy, index, { value: child, enumerable: true, writable: true, configurable: true });
      }
      return copy;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return UNSAFE_SNAPSHOT;
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_SNAPSHOT_NODES - state.nodes) return UNSAFE_SNAPSHOT;
    const copy = Object.create(null);
    for (const key of keys) {
      if (typeof key !== 'string') return UNSAFE_SNAPSHOT;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable) return UNSAFE_SNAPSHOT;
      const child = snapshotValue(descriptor.value, state, depth + 1);
      if (child === UNSAFE_SNAPSHOT) return UNSAFE_SNAPSHOT;
      Object.defineProperty(copy, key, { value: child, enumerable: true, writable: true, configurable: true });
    }
    return copy;
  } catch {
    return UNSAFE_SNAPSHOT;
  } finally {
    state.ancestors.delete(value);
  }
}

/**
 * Compare two snapshots produced by snapshotValue; both walks are already bounded.
 * @param {any} left
 * @param {any} right
 * @param {number} depth
 * @returns {boolean}
 */
function sameData(left, right, depth) {
  if (depth > MAX_SNAPSHOT_DEPTH) return false;
  if (left === null || typeof left !== 'object') return Object.is(left, right);
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameData(left[index], right[index], depth + 1)) return false;
    }
    return true;
  }
  if (right === null || typeof right !== 'object' || Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !sameData(left[key], right[key], depth + 1)) return false;
  }
  return true;
}

/** Join the text blocks of a content array. */
function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/**
 * Whether content or text already contains a valid diagnostic marker.
 * @param {unknown} value - content blocks or raw text.
 * @returns {boolean}
 */
export function contentHasDiagnostic(value) {
  const text = typeof value === 'string' ? value : textOfContent(value);
  if (text === '') return false;
  try {
    return parseDiagnostic(text) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Whether a failed result already carries a marker in its visible body or error text.
 * @param {any} result - the failed dispatch result.
 * @returns {boolean}
 */
export function failureHasDiagnostic(result) {
  if (contentHasDiagnostic(result?.content)) return true;
  const message = result?.error?.message;
  return typeof message === 'string' && contentHasDiagnostic(message);
}

/**
 * Read and snapshot the fields this plugin inspects for eligibility through own data
 * descriptors. The top-level isError, content, error, meta, and additionalContexts getters
 * are never invoked. A non-failure, proxy, accessor, or unsafe/unreadable/over-limit field
 * graph returns undefined so both capture and comparison fail closed.
 * @param {unknown} result
 * @returns {any}
 */
function readFailureSnapshot(result) {
  if (utilTypes.isProxy(result) || !isRecord(result)) return undefined;
  const isError = ownData(result, 'isError');
  if (!isError.ok || isError.value !== true) return undefined;
  const content = ownData(result, 'content');
  const error = ownData(result, 'error');
  const meta = ownData(result, 'meta');
  const contexts = ownData(result, 'additionalContexts');
  if (!content.ok || !error.ok || !meta.ok || !contexts.ok) return undefined;
  const info = ownData(error.value, 'info');
  if (!info.ok) return undefined;
  const state = { nodes: 0, ancestors: new WeakSet() };
  const snapshots = {
    content: snapshotValue(content.value, state, 0),
    error: snapshotValue(error.value, state, 0),
    errorInfo: snapshotValue(info.value, state, 0),
    meta: snapshotValue(meta.value, state, 0),
    contexts: snapshotValue(contexts.value, state, 0),
  };
  if (Object.values(snapshots).some(snapshot => snapshot === UNSAFE_SNAPSHOT)) return undefined;
  return {
    isError: true,
    contentRef: content.value,
    content: snapshots.content,
    errorRef: error.value,
    error: snapshots.error,
    errorInfoRef: info.value,
    errorInfo: snapshots.errorInfo,
    metaRef: meta.value,
    meta: snapshots.meta,
    contextsRef: contexts.value,
    contexts: snapshots.contexts,
  };
}

/**
 * Snapshot a failure result before the downstream waterfall runs.
 *
 * Only the fields this plugin inspects for eligibility are copied, into a bounded plain
 * data snapshot that catches nested in-place edits without running getters or custom
 * serializers. A non-failure or unsafe/unreadable/over-limit result returns undefined;
 * a later failure cannot be proven untouched.
 * @param {any} result - the dispatch result before downstream listeners run.
 * @returns {any} baseline, or undefined when the input is not a failure result.
 */
export function captureFailureResult(result) {
  return readFailureSnapshot(result);
}

/**
 * Whether a failure result is still the same object graph the listener received.
 * A replaced or nested-mutated content, error, metadata, or context field is treated as
 * a downstream rewrite; the plugin then leaves the result and the decision untouched.
 * The comparison is bounded and read-only; unreadable or unsafe data fails closed.
 * @param {any} baseline - value from captureFailureResult.
 * @param {any} result - value observed after the downstream waterfall returned.
 * @returns {boolean}
 */
export function failureResultUnchanged(baseline, result) {
  if (baseline === undefined) return false;
  try {
    const current = readFailureSnapshot(result);
    if (current === undefined) return false;
    return current.contentRef === baseline.contentRef
      && current.errorRef === baseline.errorRef
      && current.errorInfoRef === baseline.errorInfoRef
      && current.metaRef === baseline.metaRef
      && current.contextsRef === baseline.contextsRef
      && sameData(baseline.content, current.content, 0)
      && sameData(baseline.error, current.error, 0)
      && sameData(baseline.errorInfo, current.errorInfo, 0)
      && sameData(baseline.meta, current.meta, 0)
      && sameData(baseline.contexts, current.contexts, 0);
  } catch {
    return false;
  }
}

/**
 * Whether a decision is the host's untouched native accept: no replacement content
 * or value. A downstream `additionalContexts` field is allowed and preserved by the
 * returned decision; the host itself merges result and decision contexts.
 * @param {any} decision - settled post-execute decision.
 * @returns {boolean}
 */
export function isNativeAccept(decision) {
  return isRecord(decision) && decision.kind === 'accept'
    && !Object.hasOwn(decision, 'content') && !Object.hasOwn(decision, 'value');
}

/**
 * Whether a failed result still has visible text in its original content.
 * The error message is never used to recover a hidden or emptied body.
 * @param {unknown} content - result content blocks.
 * @returns {boolean}
 */
export function hasVisibleFailureText(content) {
  if (!Array.isArray(content)) return false;
  return content.some(block => isRecord(block) && block.type === 'text'
    && typeof block.text === 'string' && block.text.trim() !== '');
}

/**
 * Append one independent diagnostic block by replacing only `accept.content`.
 * Original blocks are kept in order and by reference, including any `Error: `
 * envelope. The returned decision keeps any downstream `additionalContexts` and
 * adds none of its own; the host retains the original `error`, `meta`, and contexts.
 * @param {any} decision - native accept decision.
 * @param {unknown} content - original result content blocks.
 * @param {string} diagnostic - rendered one-line diagnostic marker.
 * @returns {any} accept decision with appended content, or the original decision.
 */
export function appendDiagnostic(decision, content, diagnostic) {
  if (!isNativeAccept(decision)) return decision;
  const blocks = Array.isArray(content) ? content : [];
  return {
    ...decision,
    content: [...blocks, { type: 'text', text: '\n' + diagnostic }],
  };
}
