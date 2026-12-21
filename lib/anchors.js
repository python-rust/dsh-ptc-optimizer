/**
 * Read-only evidence for an edit whose `old_string` was not found.
 *
 * The file is compared with the anchor to say where the text diverges: a line-ending
 * difference, indentation or trailing whitespace, a different line, a repeated first
 * line, or text that is not in the file. Nothing is rewritten and no file content beyond
 * the single differing line is quoted.
 */

/** Largest file worth scanning for an anchor. */
const MAX_BYTES = 2 * 1024 * 1024;

/** Largest file the whitespace normalisations are attempted on. */
const NORMALIZE_MAX_BYTES = 256 * 1024;

/** Widest file or anchor snippet quoted into guidance. */
const SNIPPET_LIMIT = 60;

/** @returns {typeof import('node:fs')} the builtin. */
function fsModule() {
  return globalThis.process.getBuiltinModule('node:fs');
}

/**
 * Make one piece of text safe to quote in model-facing guidance.
 * @param {unknown} value - text from the file or the anchor.
 * @param {number} limit - widest output in characters.
 * @returns {string}
 */
function quoteSnippet(value, limit = SNIPPET_LIMIT) {
  const escaped = String(value).replace(/[\u0000-\u001f\u007f]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  return escaped.length > limit ? escaped.slice(0, limit - 1) + '…' : escaped;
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
 * @param {number} [limit] - stop after this many occurrences.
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
 * Find a needle in the file after both sides are normalised the same way.
 *
 * A candidate is only returned when the normalised region is unique and its raw slice is
 * itself unique, so evidence never points at an ambiguous or invented region.
 * @param {{ raw: string, text: string, toRaw: number[] | undefined }} file - raw and normalised text.
 * @param {string} needle - the model's text, line endings normalised.
 * @param {'trim' | 'collapse'} mode - normalisation to apply to both sides.
 * @returns {{ start: number, end: number, how: string } | undefined}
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
  const toRaw = (offset) => (file.toRaw === undefined ? offset : file.toRaw[offset]);
  let start = toRaw(left.map[hits[0]]);
  let end = toRaw(left.map[hits[0] + right.flat.length - 1]) + 1;
  // `edit` compares literally, so the slice must carry the whitespace the comparison
  // ignored: the first line's indentation and the last line's trailing spaces. Only
  // whitespace that reaches the line start (or end) belongs to this region — a space
  // between two tokens on the same line is another token's separator, and taking it would
  // glue the neighbouring text to the region.
  while (start > 0 && isLineIndent(file.raw, start) && (file.raw[start - 1] === ' ' || file.raw[start - 1] === '\t')) start -= 1;
  while (end < file.raw.length && isLineTrail(file.raw, end) && (file.raw[end] === ' ' || file.raw[end] === '\t')) end += 1;
  const exact = file.raw.slice(start, end);
  if (offsetsOf(file.raw, exact, 2).length !== 1) return undefined;
  return {
    start,
    end,
    how: mode === 'trim'
      ? 'indentation and trailing spaces are ignored'
      : 'whitespace differences are ignored',
  };
}

/**
 * Try both normalisations against one file's text.
 * @param {string} raw - the file's text.
 * @param {string} oldString - the anchor the call supplied.
 * @returns {{ start: number, end: number, how: string } | undefined}
 */
function matchFile(raw, oldString) {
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
  const file = { raw, text: stripped.text, toRaw: stripped.toRaw };
  return matchNormalized(file, needle, 'trim') ?? matchNormalized(file, needle, 'collapse');
}

/**
 * The 1-based line number containing a raw offset.
 * @param {string} raw - the file's raw text.
 * @param {number} offset - a raw offset.
 * @returns {number}
 */
function lineAt(raw, offset) {
  let line = 1;
  for (let index = 0; index < offset && index < raw.length; index += 1) {
    if (raw[index] === '\n') line += 1;
  }
  return line;
}

/**
 * Describe a line range as `line N` or `lines N–M`.
 * @param {number} first - first line.
 * @param {number} last - last line.
 * @returns {string}
 */
function lineRange(first, last) {
  return first === last ? 'line ' + first : 'lines ' + first + '–' + last;
}

/**
 * The first line at which an anchor and the file stop agreeing.
 * @param {string[]} anchorLines - the anchor, split on newlines.
 * @param {string[]} fileLines - the file, split on newlines.
 * @param {number} at - the zero-based file line where the anchor's first non-blank line matched.
 * @param {number} startIndex - the anchor line index of that first non-blank line.
 * @returns {string | undefined} a sentence naming the line and the difference.
 */
function firstDifference(anchorLines, fileLines, at, startIndex) {
  for (let index = startIndex + 1; index < anchorLines.length; index += 1) {
    const offset = index - startIndex;
    const fileLine = fileLines[at + offset];
    const anchorLine = anchorLines[index];
    if (fileLine === anchorLine) continue;
    const place = 'line ' + (at + offset + 1);
    if (fileLine === undefined) return 'the file ends at line ' + (at + offset) + ', before the anchor does.';
    if (fileLine.trim() === anchorLine.trim()) return place + ' holds the same text with different indentation.';
    return place + ' holds `' + quoteSnippet(fileLine.trim()) + '` where the anchor has `' + quoteSnippet(anchorLine.trim()) + '`.';
  }
  return undefined;
}

/**
 * Explain why an edit's anchor missed, when the file itself says.
 *
 * The tool reports only `old_string was not found`, which says nothing about whether the text
 * is missing entirely, sits at one place with different whitespace or line endings, or sits
 * in an older version of the file. The first non-blank line of the anchor and a unique
 * whitespace-normalised match are the cheapest evidence. Nothing is rewritten and no
 * candidate anchor text is applied: a finding is evidence the model can act on.
 * @param {string} filePath - the file the edit targets, already resolved inside the root.
 * @param {string} oldString - the anchor the call supplied.
 * @returns {string | undefined} a short explanation, or nothing when the file cannot say.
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
  // If the file changed since the failed edit and now holds the anchor, there is no miss.
  if (raw.includes(oldString)) return undefined;
  const lfOld = oldString.replace(/\r\n/g, '\n');
  const lfRaw = raw.replace(/\r\n/g, '\n');
  const lfLines = lfRaw.split('\n');
  const anchorLines = lfOld.split('\n');
  const lfAt = lfRaw.indexOf(lfOld);
  if (lfAt >= 0) {
    const start = lineAt(lfRaw, lfAt);
    const end = start + anchorLines.length - 1;
    return 'The anchor is not in the file as written, but it matches ' + lineRange(start, end)
      + ' once line endings are normalized' + (raw.includes('\r\n') ? ' (the file uses CRLF line endings)' : '') + '.';
  }
  const probeIndex = anchorLines.findIndex(line => line.trim() !== '');
  if (probeIndex < 0) return undefined;
  const probe = anchorLines[probeIndex];
  const label = probeIndex === 0 ? 'its first line' : 'its first non-blank line';
  // Search whole lines rather than substrings: a line that merely contains the probe is
  // not the first-line match the model meant. A hit is aligned only when every anchor line
  // before the probe also precedes it in the file, so leading blank lines cannot shift the
  // difference onto the wrong anchor line.
  const probeHits = [];
  lfLines.forEach((line, index) => { if (line === probe) probeHits.push(index); });
  if (probeHits.length > 0) {
    const aligned = probeHits.filter(at => at >= probeIndex
      && anchorLines.slice(0, probeIndex).every((line, offset) => lfLines[at - probeIndex + offset] === line));
    if (aligned.length === 0) {
      return 'The anchor is not in the file as written, although ' + label + ' `' + quoteSnippet(probe.trim()) + '` appears at line '
        + (probeHits[0] + 1) + '; the lines before it do not line up there, so the block is not aligned with the anchor.';
    }
    if (aligned.length > 1) {
      return 'The anchor is not in the file as written, and ' + label + ' `' + quoteSnippet(probe.trim()) + '` appears on '
        + aligned.length + ' lines (' + aligned.map(index => index - probeIndex + 1).slice(0, 4).join(', ')
        + '), so the block has to be identified by more than that line.';
    }
    const at = aligned[0];
    const blockStart = at - probeIndex;
    const drift = firstDifference(anchorLines, lfLines, at, probeIndex);
    if (drift !== undefined) return 'The anchor is not in the file as written, but its block starts at line ' + (blockStart + 1) + '; ' + drift;
    return 'The anchor is not in the file as written, although its block starts at line ' + (blockStart + 1) + ' — the block that follows differs from that point on.';
  }
  // The first non-blank line differs only in whitespace: check whether the whole anchor still
  // matches once indentation, trailing spaces or internal whitespace runs are normalised.
  if (raw.length <= NORMALIZE_MAX_BYTES) {
    const matched = matchFile(raw, oldString);
    if (matched !== undefined) {
      const start = lineAt(raw, matched.start);
      const end = lineAt(raw, Math.max(matched.start, matched.end - 1));
      return 'The anchor is not in the file literally, but it matches ' + lineRange(start, end)
        + ' once ' + matched.how + '; the file text there is a candidate, not a change.';
    }
  }
  const trimmed = lfLines.filter(line => line.trim() === probe.trim()).length;
  if (trimmed > 0) {
    return 'The anchor is not in the file as written, but ' + label + ' matches ' + trimmed
      + ' line(s) once leading and trailing whitespace is ignored — the whitespace differs.';
  }
  return 'The anchor is not in this file at all: none of its lines matches the first non-blank line `'
    + quoteSnippet(probe.trim(), 80) + '`, so it may belong to an older version of the file or to another file.';
}
