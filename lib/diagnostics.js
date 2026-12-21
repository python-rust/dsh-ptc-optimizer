/**
 * One structured, low-cardinality diagnostic marker shared by the plugin and the
 * read-only session scanner.
 *
 * The marker carries only a format version, a category, and an action. Messages never
 * belong inside the marker, and the marker is written at the start of a line so prose
 * that merely mentions the bracket form is not mistaken for an emitted diagnostic.
 *
 * Actions are deliberately distinct: `suggested` is advice only, `candidate` is a
 * validated shadow candidate that was not executed, and `recovered` means the runtime
 * actually recovered the call. A failure without a valid marker is never treated as
 * assisted by any consumer.
 */

/** Categories a diagnostic may use. */
const CATEGORIES = new Set(['arguments', 'syntax', 'path', 'anchor', 'runtime', 'usage']);

/** Actions a diagnostic may use. */
const ACTIONS = new Set(['suggested', 'candidate', 'recovered']);

/**
 * Actions each category may combine with. A shadow candidate exists only for
 * arguments and syntax, where it must come from a full validation or reparse; paths
 * and anchors are advice only; only the runtime can report an actual recovery.
 */
const ALLOWED = new Map([
  ['arguments', new Set(['suggested', 'candidate'])],
  ['syntax', new Set(['suggested', 'candidate'])],
  ['path', new Set(['suggested'])],
  ['anchor', new Set(['suggested'])],
  ['runtime', new Set(['suggested', 'recovered'])],
  ['usage', new Set(['suggested'])],
]);

/** Longest message rendered, counted in code points so a cut cannot split a surrogate pair. */
const MAX_MESSAGE_CHARS = 480;

/** Marker prefix every rendered diagnostic starts with. */
const PREFIX = '[ptc-diag v1 ';

/**
 * A marker at the current position, followed by a space, a line break, or the end of
 * text. Captured tokens are validated against CATEGORIES, ACTIONS, and ALLOWED below;
 * the pattern itself is sticky so parsing never copies the surrounding log text.
 */
const MARKER = /\[ptc-diag v1 ([^\]\s/]+)\/([^\]\s/]+)\](?=[ \t\r\n]|$)/y;

/** @param {unknown} category @param {unknown} action @returns {boolean} */
function isAllowed(category, action) {
  return CATEGORIES.has(category) && ACTIONS.has(action) && ALLOWED.get(category).has(action);
}

/**
 * Match a complete, allowed marker starting exactly at `index`.
 * @param {string} text
 * @param {number} index
 * @returns {{ category: string, action: string, end: number } | undefined}
 */
function markerAt(text, index) {
  if (!text.startsWith(PREFIX, index)) return undefined;
  MARKER.lastIndex = index;
  const match = MARKER.exec(text);
  if (match === null || !isAllowed(match[1], match[2])) return undefined;
  return { category: match[1], action: match[2], end: MARKER.lastIndex };
}

/**
 * Render one diagnostic as a single line starting with a stable marker.
 *
 * @param {{ category: string, action: string, message: string }} diagnostic - the
 *   structured diagnostic; `message` is normalized to one line and bounded.
 * @returns {string} `[ptc-diag v1 <category>/<action>] <message>`.
 * @throws {TypeError} when the category, action, combination, or message is invalid.
 */
export function renderDiagnostic(diagnostic) {
  const { category, action, message } = diagnostic ?? {};
  if (!CATEGORIES.has(category)) {
    throw new TypeError('diagnostic category must be one of: ' + [...CATEGORIES].join(', '));
  }
  if (!ACTIONS.has(action)) {
    throw new TypeError('diagnostic action must be one of: ' + [...ACTIONS].join(', '));
  }
  if (!isAllowed(category, action)) {
    throw new TypeError('diagnostic action "' + action + '" is not valid for category "' + category + '"');
  }
  if (typeof message !== 'string') throw new TypeError('diagnostic message must be a string');
  // Control characters and line breaks are collapsed so the marker stays on the first line
  // and a message can never fabricate another marker line.
  const normalized = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[ \t]+/g, ' ').trim();
  if (normalized === '') throw new TypeError('diagnostic message must not be empty');
  const chars = Array.from(normalized);
  const bounded = chars.length > MAX_MESSAGE_CHARS
    ? chars.slice(0, MAX_MESSAGE_CHARS).join('') + '…'
    : normalized;
  return PREFIX + category + '/' + action + '] ' + bounded;
}

/**
 * Find the first valid diagnostic marker in text. The marker must start a line;
 * surrounding prose, blank lines, and text before or after it are allowed.
 *
 * @param {unknown} text - result text that may contain a rendered diagnostic.
 * @returns {{ category: string, action: string } | undefined} the parsed marker, or
 *   undefined when no strictly well-formed and allowed marker is present.
 */
export function parseDiagnostic(text) {
  if (typeof text !== 'string' || text === '') return undefined;
  let start = 0;
  for (;;) {
    const marker = markerAt(text, start);
    if (marker !== undefined) return { category: marker.category, action: marker.action };
    const newline = text.indexOf('\n', start);
    if (newline === -1) return undefined;
    start = newline + 1;
  }
}

/**
 * Parse only the diagnostic block this plugin appends to a content array.
 *
 * The last content block must be a standalone text block in the exact appended form:
 * a leading newline, a complete allowed marker, one space, and a non-empty single-line
 * advice without leading/trailing whitespace or control characters. Marker-looking text
 * inside raw tool output, a non-final block, or a nested error forwarded as one text
 * body never qualifies. Use parseDiagnostic for ordinary text and nested error dedup.
 *
 * @param {unknown} content - a v4 result/subcall content array, or a v3 wrapper's content.
 * @returns {{ category: string, action: string } | undefined}
 */
export function parseDiagnosticBlock(content) {
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const block = content[content.length - 1];
  if (typeof block !== 'object' || block === null || Array.isArray(block)) return undefined;
  if (block.type !== 'text' || typeof block.text !== 'string') return undefined;
  const text = block.text;
  if (!text.startsWith('\n')) return undefined;
  const marker = markerAt(text, 1);
  if (marker === undefined) return undefined;
  const after = text.slice(marker.end);
  if (after.length < 2 || after[0] !== ' ') return undefined;
  const advice = after.slice(1);
  if (advice.trim() !== advice || /[\u0000-\u001f\u007f]/.test(advice)) return undefined;
  return { category: marker.category, action: marker.action };
}
