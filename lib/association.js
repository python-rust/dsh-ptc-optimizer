/**
 * Bounded, per-instance correlation between one program execution and the
 * nested tool call whose failure surfaced from it as an uncaught ToolCallError.
 *
 * Evidence is read from host-shaped objects only:
 * - `observe` records a failed nested call after its post-execute chain, keyed
 *   by the parent token and the child's own token, with immutable text snapshots
 *   of its error message, error identity and visible text blocks.
 * - `settle` checks the authoritative `tools/result` result against that snapshot,
 *   so a downstream rewrite, redaction, cancellation or repeated completion cannot
 *   confirm the record.
 * - `take` consumes the root's records (success, failure and ineligible results
 *   alike) and returns the unique confirmed child failure only when the root is a
 *   CODE_RUN_FAILED failure whose direct ToolCallError header equals that child's
 *   message exactly and whose visible body still carries the native `Error: `
 *   envelope.
 *
 * The table belongs to this association instance and is weak-keyed by the host's
 * opaque execution token (a non-registered symbol). Each root has a fixed record
 * cap and every recorded string is length-capped; a root that cannot be represented
 * exactly is poisoned so it yields no hint. Nothing here reads files, parses code,
 * writes logs or mutates exec, result or decision.
 */

const TOOL_CALL_HEAD = 'code run failed (exception): ToolCallError: '
const MAX_RECORDS_PER_ROOT = 32
const MAX_MESSAGE_CHARS = 16 * 1024
const MAX_CONTENT_BLOCKS = 32
const MAX_CONTENT_CHARS = 32 * 1024
const MAX_ROOT_MESSAGE_CHARS = 1024 * 1024
/** Tool failures the host records for an execution the caller cancelled. */
const CANCELLATION_CODES = new Set(['ABORTED', 'ABORTED_BEFORE_DISPATCH'])

/** @param {unknown} value */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Accept only the host's own execution token: a non-registered symbol. Registered
 * symbols are process-global and would let unrelated calls share one key.
 * @param {unknown} value
 * @returns {symbol | undefined}
 */
function localToken(value) {
  if (typeof value !== 'symbol') return undefined
  try {
    return Symbol.keyFor(value) === undefined ? value : undefined
  } catch {
    return undefined
  }
}

/** Read a token property without letting a hostile getter escape. */
function tokenOf(holder, key) {
  try {
    return isRecord(holder) ? localToken(holder[key]) : undefined
  } catch {
    return undefined
  }
}

/** Structured identity snapshot without letting a hostile error object escape. */
function readInfo(failure) {
  try {
    const info = failure.info
    if (info === undefined) return { ok: true, present: false, name: undefined, code: undefined }
    if (!isRecord(info)) return { ok: false }
    const { name, code } = info
    if (typeof name !== 'string' || typeof code !== 'string') return { ok: false }
    return { ok: true, present: true, name, code }
  } catch {
    return { ok: false }
  }
}

/** Whether the final failure carries the same recorded identity. */
function sameInfo(expected, failure) {
  try {
    const actual = readInfo(failure)
    return actual.ok && expected.ok && actual.present === expected.present
      && actual.name === expected.name && actual.code === expected.code
  } catch {
    return false
  }
}

/**
 * Whether a post-execute decision is a plain native accept: no own content or value
 * field (the same untouched decision the host stays free to apply), no block, no
 * malformed context list. Contexts alone do not alter the failure body.
 * @param {unknown} decision
 * @returns {boolean}
 */
function nativeAccept(decision) {
  try {
    if (!isRecord(decision) || decision.kind !== 'accept') return false
    if (Object.hasOwn(decision, 'content') || Object.hasOwn(decision, 'value')) return false
    const contexts = decision.additionalContexts
    if (contexts !== undefined && contexts !== null && !Array.isArray(contexts)) return false
    return true
  } catch {
    return false
  }
}

/** Whether the host signal already aborts this execution; unreadable signals fail closed. */
function signalAborted(exec) {
  try {
    const signal = exec.signal
    if (signal === undefined || signal === null) return false
    return signal.aborted === true
  } catch {
    return true
  }
}

/** Whether a failure identity reports cancellation rather than a tool outcome. */
function cancellationIdentity(info) {
  return info.ok && info.present
    && (info.name === 'AbortError' || CANCELLATION_CODES.has(info.code))
}

/**
 * Snapshot the child's visible text blocks only when they still have the host's
 * native failure shape: bounded all-text blocks, the first exactly `Error: <message>`.
 * Returns undefined for any other shape so the record stays ineligible.
 * @param {any} result
 * @param {string} message
 * @returns {string[] | undefined}
 */
function childContentSnapshot(result, message) {
  try {
    const content = result.content
    if (!Array.isArray(content) || content.length === 0 || content.length > MAX_CONTENT_BLOCKS) return undefined
    const blocks = []
    let chars = 0
    for (let index = 0; index < content.length; index += 1) {
      const block = content[index]
      if (!isRecord(block) || block.type !== 'text') return undefined
      const text = block.text
      if (typeof text !== 'string') return undefined
      chars += text.length
      if (chars > MAX_CONTENT_CHARS) return undefined
      blocks.push(text)
    }
    if (blocks[0] !== 'Error: ' + message) return undefined
    return blocks
  } catch {
    return undefined
  }
}

/** Compare visible text blocks against the recorded snapshot. */
function contentMatches(content, snapshot) {
  try {
    if (!Array.isArray(content) || content.length !== snapshot.length) return false
    for (let index = 0; index < snapshot.length; index += 1) {
      const block = content[index]
      if (!isRecord(block) || block.type !== 'text' || block.text !== snapshot[index]) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Whether a result still carries exactly the recorded failure: native shape, same
 * message, same error identity and same visible text. Used both for the child's
 * authoritative tools/result and for the observed result returned by take.
 * @param {any} result
 * @param {{ message: string, info: object, content: string[] | undefined }} record
 * @returns {boolean}
 */
function failureMatches(result, record) {
  try {
    if (!isRecord(result) || result.isError !== true) return false
    const failure = result.error
    if (!isRecord(failure) || failure.message !== record.message) return false
    if (!sameInfo(record.info, failure)) return false
    if (record.content === undefined) return false
    return contentMatches(result.content, record.content)
  } catch {
    return false
  }
}

/**
 * Whether the root's first visible block is still the host's `Error: <message>` envelope.
 * Later blocks may be host-rendered output appended before post-execute; the error body
 * itself must match the structured message exactly.
 */
function rootBodyMatches(content, message) {
  try {
    if (!Array.isArray(content) || content.length === 0) return false
    const first = content[0]
    if (!isRecord(first) || first.type !== 'text') return false
    const text = first.text
    if (typeof text !== 'string') return false
    return text.length === message.length + 7
      && text.startsWith('Error: ') && text.slice(7) === message
  } catch {
    return false
  }
}

/**
 * Whether the root's direct ToolCallError header carries the child message exactly.
 * The host appends only a newline and stack/captured-output/sandbox/truncation tail;
 * any other continuation is a different exception message and is rejected.
 */
function headerMatches(rootMessage, childMessage) {
  if (typeof childMessage !== 'string' || childMessage.length === 0) return false
  const expected = TOOL_CALL_HEAD + childMessage
  if (!rootMessage.startsWith(expected)) return false
  return rootMessage.length === expected.length || rootMessage.charCodeAt(expected.length) === 10
}

/** Verify that a recorded child still belongs to this root token through opaque identities. */
function ownershipMatches(record, rootToken) {
  try {
    if (!isRecord(record.exec) || record.token === rootToken) return false
    if (tokenOf(record.exec, 'token') !== record.token) return false
    const parent = record.exec.parent
    if (!isRecord(parent) || tokenOf(parent, 'token') !== rootToken) return false
    return record.parentToken === rootToken
  } catch {
    return false
  }
}

/** @returns {{ observe: (exec: any, result: any, decision: any) => void, settle: (exec: any, result: any) => void, take: (exec: any, result: any) => { exec: any, result: any } | undefined, clear: () => void }} */
export function createAssociation() {
  /** @type {WeakMap<symbol, { poisoned: boolean, records: any[] }>} */
  let states = new WeakMap()
  /** Roots whose take or tools/result already ran; late children cannot revive them. */
  let finished = new WeakSet()

  function stateFor(parentToken) {
    let state = states.get(parentToken)
    if (state === undefined) {
      state = { poisoned: false, records: [] }
      states.set(parentToken, state)
    }
    return state
  }

  function poisonState(state) {
    state.poisoned = true
    state.records.length = 0
  }

  function poison(parentToken) {
    if (finished.has(parentToken)) return
    poisonState(stateFor(parentToken))
  }

  function forgetRoot(rootToken) {
    states.delete(rootToken)
    finished.add(rootToken)
  }

  /**
   * Record one failed nested call after its post-execute chain returned. Never
   * mutates exec, result or decision; any failure to represent a failure exactly
   * poisons the root instead of leaving a guessable hole.
   * @param {any} exec
   * @param {any} result
   * @param {any} decision
   */
  function observe(exec, result, decision) {
    if (!isRecord(exec)) return
    let parentToken
    try {
      const parent = exec.parent
      if (parent === undefined) return
      if (!isRecord(parent)) return
      parentToken = localToken(parent.token)
    } catch {
      return
    }
    if (parentToken === undefined || finished.has(parentToken)) return
    try {
      if (!isRecord(result)) { poison(parentToken); return }
      let isError
      try { isError = result.isError } catch { poison(parentToken); return }
      if (isError === false) return
      if (isError !== true) { poison(parentToken); return }
      const childToken = tokenOf(exec, 'token')
      const failure = result.error
      if (childToken === undefined || !isRecord(failure)) { poison(parentToken); return }
      const message = failure.message
      if (typeof message !== 'string' || message.length === 0 || message.length > MAX_MESSAGE_CHARS) {
        poison(parentToken)
        return
      }
      const info = readInfo(failure)
      const content = childContentSnapshot(result, message)
      const decisionOk = nativeAccept(decision)
      const aborted = signalAborted(exec)
      const cancellation = cancellationIdentity(info)
      const state = stateFor(parentToken)
      if (state.poisoned) return
      const existing = state.records.find(item => item.token === childToken)
      if (existing !== undefined) {
        // A second observation for one execution is not a second failure; distrust it.
        existing.eligible = false
        existing.settled = false
        return
      }
      if (state.records.length >= MAX_RECORDS_PER_ROOT) {
        poisonState(state)
        return
      }
      const eligible = content !== undefined && info.ok && decisionOk && !aborted && !cancellation
      state.records.push({
        exec, result, token: childToken, parentToken, message, info, content,
        eligible, settled: false, settleCount: 0,
      })
    } catch {
      poison(parentToken)
    }
  }

  /**
   * Confirm (or reject) one recorded child against the authoritative tools/result
   * result. A root's tools/result also releases its table and marks it finished.
   * @param {any} exec
   * @param {any} result
   */
  function settle(exec, result) {
    if (!isRecord(exec)) return
    let parent
    try { parent = exec.parent } catch { return }
    const token = tokenOf(exec, 'token')
    if (parent === undefined) {
      if (token !== undefined) forgetRoot(token)
      return
    }
    if (!isRecord(parent)) return
    const parentToken = tokenOf(parent, 'token')
    if (parentToken === undefined || token === undefined || finished.has(parentToken)) return
    const state = states.get(parentToken)
    if (state === undefined || state.poisoned) return
    const record = state.records.find(item => item.token === token && item.parentToken === parentToken)
    if (record === undefined) return
    record.settleCount += 1
    if (record.settleCount > 1) {
      record.eligible = false
      record.settled = false
      return
    }
    const matched = !signalAborted(exec) && failureMatches(result, record)
    record.settled = matched
    if (!matched) record.eligible = false
  }

  /**
   * Consume one root's records and return the unique child failure proven by the
   * root's own direct ToolCallError header. Always called for roots, whatever the
   * outcome; consuming here releases every short-lived reference for that root.
   * @param {any} exec
   * @param {any} result
   * @returns {{ exec: any, result: any } | undefined}
   */
  function take(exec, result) {
    if (!isRecord(exec)) return undefined
    let parent
    try { parent = exec.parent } catch { return undefined }
    if (parent !== undefined) return undefined
    const rootToken = tokenOf(exec, 'token')
    if (rootToken === undefined) return undefined
    const state = states.get(rootToken)
    forgetRoot(rootToken)
    if (state === undefined || state.poisoned) return undefined
    try {
      if (signalAborted(exec)) return undefined
      if (!isRecord(result) || result.isError !== true) return undefined
      const failure = result.error
      if (!isRecord(failure)) return undefined
      const message = failure.message
      if (typeof message !== 'string' || message.length === 0 || message.length > MAX_ROOT_MESSAGE_CHARS) {
        return undefined
      }
      const info = readInfo(failure)
      if (!info.ok || !info.present || info.code !== 'CODE_RUN_FAILED') return undefined
      if (!rootBodyMatches(result.content, message)) return undefined
      if (!message.startsWith(TOOL_CALL_HEAD)) return undefined
      let hit
      let matches = 0
      for (const record of state.records) {
        if (!headerMatches(message, record.message)) continue
        matches += 1
        if (matches > 1) return undefined
        hit = record
      }
      if (matches !== 1 || hit === undefined) return undefined
      if (hit.eligible !== true || hit.settled !== true || hit.settleCount !== 1) return undefined
      if (!ownershipMatches(hit, rootToken)) return undefined
      if (!failureMatches(hit.result, hit)) return undefined
      return { exec: hit.exec, result: hit.result }
    } catch {
      return undefined
    } finally {
      state.records.length = 0
    }
  }

  /** Drop every pending root and its records without touching external objects. */
  function clear() {
    states = new WeakMap()
    finished = new WeakSet()
  }

  return { observe, settle, take, clear }
}
