/**
 * Anchor repair for `edit`: the file holds a version of the text the model remembered,
 * usually differing only in indentation, trailing whitespace or line endings.
 *
 * `edit` fails when `old_string` is not a literal slice of the file, and the model then
 * re-reads the file and retries. Matching the text after normalising each side turns
 * those retries into the edit the model meant. Safety
 * comes from four rules: return nothing unless the normalised match is unique, return the
 * file's own bytes (never the model's text), require that returned slice to appear
 * exactly once, and widen the slice to the indentation and trailing spaces that the
 * comparison ignored, because `edit` compares literally.
 */

/** Largest file worth scanning for an anchor. */
const MAX_BYTES = 2 * 1024 * 1024;
/**
 * Largest file the whitespace normalisations are attempted on.
 *
 * An exact match is a single `includes`, so it stays available up to MAX_BYTES. The fallbacks
 * build a character map of the whole file, which on a very large file costs more than the round
 * trip it saves, and a file that size is not the one a model edits by hand.
 */
const NORMALIZE_MAX_BYTES = 256 * 1024;

/** @returns {typeof import('node:fs')} the builtin. */
function fsModule() {
  return globalThis.process.getBuiltinModule('node:fs');
}

/**
 * Line endings normalised away, with a map back to raw offsets.
 * @param {string} raw - the file text.
 * @returns {{ text: string, toRaw: number[] }}
 */
function stripCarriageReturns(raw) {
  const text = [];
  const toRaw = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] === '\r' && raw[index + 1] === '\n') continue;
    text.push(raw[index]);
    toRaw.push(index);
  }
  return { text: text.join(''), toRaw };
}

/**
 * Normalise text for comparison, keeping a map back into the input offsets.
 * @param {string} text - text whose line endings are already normalised.
 * @param {'trim' | 'collapse'} mode - per-line trimming, or every whitespace run as one space.
 * @returns {{ flat: string, map: number[] }} the comparable text and each character's origin.
 */
function normalize(text, mode) {
  const flat = [];
  const map = [];
  if (mode === 'trim') {
    const lines = text.split('\n');
    let offset = 0;
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      const start = offset + (line.length - line.trimStart().length);
      for (let position = 0; position < trimmed.length; position += 1) {
        flat.push(trimmed[position]);
        map.push(start + position);
      }
      offset += line.length + 1;
      if (index < lines.length - 1) {
        flat.push('\n');
        map.push(start + trimmed.length);
      }
    });
    return { flat: flat.join(''), map };
  }
  for (let index = 0; index < text.length; index += 1) {
    if (/\s/.test(text[index])) {
      // One space stands for the whole run, mapped to where the run started.
      const runStart = index;
      while (index + 1 < text.length && /\s/.test(text[index + 1])) index += 1;
      flat.push(' ');
      map.push(runStart);
      continue;
    }
    flat.push(text[index]);
    map.push(index);
  }
  return { flat: flat.join(''), map };
}

/**
 * Longest whitespace-free run in a text, when it is long enough to identify the text.
 * @param {string} text - the needle.
 * @returns {string | undefined} the run, or undefined when no run is distinctive.
 */
function longestRun(text) {
  let best = '';
  for (const part of text.split(/\s+/)) {
    if (part.length > best.length) best = part;
  }
  return best.length >= 6 ? best : undefined;
}

/**
 * Every offset where a needle occurs.
 * @param {string} haystack - text to search.
 * @param {string} needle - text to find.
 * @returns {number[]} start offsets.
 */
function offsetsOf(haystack, needle, limit = Number.POSITIVE_INFINITY) {
  const found = [];
  let from = 0;
  while (found.length < limit) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    found.push(at);
    from = at + 1;
  }
  return found;
}

/**
 * Whether everything before an offset on its line is whitespace.
 * @param {string} raw - the file text.
 * @param {number} offset - the offset to test.
 * @returns {boolean}
 */
function isLineIndent(raw, offset) {
  for (let index = offset - 1; index >= 0; index -= 1) {
    const char = raw[index];
    if (char === '\n') return true;
    if (char !== ' ' && char !== '\t') return false;
  }
  return true;
}

/**
 * Whether everything after an offset on its line is whitespace.
 * @param {string} raw - the file text.
 * @param {number} offset - the offset to test.
 * @returns {boolean}
 */
function isLineTrail(raw, offset) {
  for (let index = offset; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === '\n' || char === '\r') return true;
    if (char !== ' ' && char !== '\t') return false;
  }
  return true;
}

/**
 * Match a needle against the file after both sides are normalised the same way.
 * @param {{ raw: string, text: string, toRaw: number[] }} file - the file as raw and normalised text.
 * @param {string} needle - the model's text, line endings normalised.
 * @param {'trim' | 'collapse'} mode - normalisation to apply to both sides.
 * @returns {{ text: string, how: string } | undefined} the file's own text for that region.
 */
function matchNormalized(file, needle, mode) {
  const left = normalize(file.text, mode);
  // The needle's own edge whitespace carries no information once both sides are
  // normalised, and keeping it would let a leading space match the boundary between two
  // otherwise identical lines.
  const right = normalize(needle.trim(), mode);
  if (right.flat.length === 0) return undefined;
  const hits = offsetsOf(left.flat, right.flat, 2);
  if (hits.length !== 1) return undefined;
  // A file without carriage returns needs no map: normalised offsets are raw offsets.
  const toRaw = (offset) => (file.toRaw === undefined ? offset : file.toRaw[offset]);
  let start = toRaw(left.map[hits[0]]);
  let end = toRaw(left.map[hits[0] + right.flat.length - 1]) + 1;
  // `edit` compares literally, so the slice must carry the whitespace the comparison
  // ignored: the first line's indentation and the last line's trailing spaces. Only
  // whitespace that reaches the line start (or end) belongs to this region — a space
  // between two tokens on the same line is another token's separator, and taking it would
  // glue the neighbouring text to the replacement.
  while (start > 0 && isLineIndent(file.raw, start) && (file.raw[start - 1] === ' ' || file.raw[start - 1] === '\t')) start -= 1;
  while (end < file.raw.length && isLineTrail(file.raw, end) && (file.raw[end] === ' ' || file.raw[end] === '\t')) end += 1;
  const exact = file.raw.slice(start, end);
  if (offsetsOf(file.raw, exact, 2).length !== 1) return undefined;
  return {
    text: exact,
    how: mode === 'trim'
      ? 'the file matches once indentation and trailing spaces are ignored'
      : 'the file matches once whitespace differences are ignored',
  };
}

/**
 * Repairs already computed, keyed by the file identity and the requested anchor.
 *
 * A model that retries the same edit pays for one scan instead of two; the map is small
 * because the matched slice and its explanation are all it holds.
 */
const remembered = new Map();

/** @param {string} key - file identity plus anchor. @param {() => object | undefined} compute */
function rememberMatch(key, compute) {
  const hit = remembered.get(key);
  if (hit !== undefined || remembered.has(key)) return hit;
  const value = compute();
  while (remembered.size >= 8) {
    const oldest = remembered.keys().next();
    if (oldest.done === true) break;
    remembered.delete(oldest.value);
  }
  remembered.set(key, value);
  return value;
}

/**
 * Repair the `old_string` of an edit against the file it names.
 * @param {string} filePath - the file the edit targets, already resolved.
 * @param {string} oldString - the text the call asked for.
 * @returns {{ text: string, how: string } | undefined} the file's own text, when one region matches.
 */
export function repairEditAnchor(filePath, oldString) {
  if (typeof filePath !== 'string' || typeof oldString !== 'string') return undefined;
  if (oldString.length === 0) return undefined;
  let raw;
  let key;
  try {
    const stat = fsModule().statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    raw = fsModule().readFileSync(filePath, 'utf8');
    key = filePath + '\u0000' + stat.size + '\u0000' + stat.mtimeMs + '\u0000' + oldString;
  } catch {
    return undefined;
  }
  return rememberMatch(key, () => {
    // The tool compares raw bytes, so its own comparison is the one that matters here:
    // an LF needle against a CRLF file still fails and is worth repairing.
    if (raw.includes(oldString)) return undefined;
    if (raw.length > NORMALIZE_MAX_BYTES) return undefined;
    return matchFile(filePath, raw, oldString);
  });
}

/**
 * Explain why an edit's anchor missed, when the file itself says.
 *
 * The tool reports only `old_string was not found`, which says nothing about whether the text
 * is missing entirely, sits at one place with different whitespace, or sits in an older version
 * of the file. The first non-blank line of the anchor is the cheapest evidence: its exact
 * occurrences, then its whitespace-trimmed ones, tell which of those it is — and where.
 * Nothing is rewritten here: a hint is what a repair could not be.
 * @param {string} filePath - the file the edit targets, already resolved.
 * @param {string} oldString - the anchor the call supplied.
 * @returns {string | undefined} one sentence, or nothing when the file cannot say.
 */
export function describeAnchorMiss(filePath, oldString) {
  if (typeof filePath !== 'string' || typeof oldString !== 'string' || oldString.length === 0) return undefined;
  let raw;
  try {
    const stat = fsModule().statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    raw = fsModule().readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
  const fileLines = raw.replace(/\r\n/g, '\n').split('\n');
  const anchorLines = oldString.replace(/\r\n/g, '\n').split('\n');
  const probe = anchorLines.find(line => line.trim() !== '');
  if (probe === undefined) return undefined;
  const exact = offsetsOf(fileLines, probe);
  if (exact.length > 0) {
    const at = exact[0];
    const where = 'line ' + (at + 1);
    if (exact.length > 1) return 'The anchor is not in the file as written, and its first line `' + probe.trim() + '` appears' + ' on ' + exact.length + ' lines (' + exact.map(index => index + 1).slice(0, 4).join(', ') + '), so the block has to be identified by more than that line.';
    const drift = firstDifference(anchorLines, fileLines, at);
    if (drift !== undefined) return 'The anchor is not in the file as written, but its first line starts at ' + where + '; ' + drift;
    return 'The anchor is not in the file as written, although its first line is at ' + where + ' — the block that follows differs from that point on.';
  }
  const trimmed = fileLines.filter(line => line.trim() === probe.trim()).length;
  if (trimmed > 0) {
    return 'The anchor is not in the file as written, but its first line matches ' + trimmed
      + ' line(s) once leading and trailing whitespace is ignored — the indentation differs.';
  }
  return 'The anchor is not in this file at all: none of its lines matches the first non-blank line `'
    + probe.trim().slice(0, 80) + '`, so it may belong to an older version of the file or to another file.';
}

/**
 * The first line at which an anchor and the file stop agreeing.
 * @param {string[]} anchorLines - the anchor, split on newlines.
 * @param {string[]} fileLines - the file, split on newlines.
 * @param {number} at - the zero-based file line where the first anchor line matched.
 * @returns {string | undefined} a sentence naming the line and the difference.
 */
function firstDifference(anchorLines, fileLines, at) {
  for (let index = 1; index < anchorLines.length; index += 1) {
    const fileLine = fileLines[at + index];
    const anchorLine = anchorLines[index];
    if (fileLine === anchorLine) continue;
    const place = 'line ' + (at + index + 1);
    if (fileLine === undefined) return 'the file ends at line ' + (at + anchorLines.length - 1) + ', before the anchor does.';
    if (fileLine.trim() === anchorLine.trim()) return place + ' holds the same text with different indentation.';
    return place + ' holds `' + fileLine.trim().slice(0, 60) + '` where the anchor has `' + anchorLine.trim().slice(0, 60) + '`.';
  }
  return undefined;
}
/**
 * Try both normalisations against one file's text.
 * @param {string} filePath - the file, for the message only.
 * @param {string} raw - the file's text.
 * @param {string} oldString - the anchor the call supplied.
 * @returns {{ text: string, how: string } | undefined}
 */
function matchFile(filePath, raw, oldString) {
  const needle = oldString.replace(/\r\n/g, '\n');
  // Normalising never removes or reorders a non-space character, so a match requires every
  // whitespace-free run of the needle to appear in the file. Testing the longest run is a
  // sound cheap filter: text the file plainly does not hold never builds the offset maps.
  const run = longestRun(needle);
  if (run !== undefined && !raw.includes(run)) return undefined;
  // Without a carriage return the text is already its own normal form, so the offset map
  // is the part that can be skipped on a large file.
  const stripped = raw.includes('\r')
    ? stripCarriageReturns(raw)
    : { text: raw, toRaw: undefined };
  const file = { path: filePath, raw, text: stripped.text, toRaw: stripped.toRaw };
  return matchNormalized(file, needle, 'trim') ?? matchNormalized(file, needle, 'collapse');
}
