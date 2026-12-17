/**
 * Syntax pre-flight for PTC programs: reject what the runtime would reject, and name
 * the exact line when a structural mistake explains the failure.
 *
 * The runtime erases TypeScript with `node:module`'s `stripTypeScriptTypes` inside the
 * wrapper `async function __dsh_program__() { … }`. That function reports a message
 * only, never a position, so a bare rejection leaves the model guessing across a
 * multi-KB program. This pass finds the mistake without a parser by looking for shapes
 * that are invalid in every context — a substitution that cannot be an expression, a
 * quoted string running past its line, a string that stops at an unescaped quote, a
 * literal straight after another one, a bare value inside braces — and keeps only what
 * the stripper confirms: a reading is reported once repairing every instance of it makes
 * the program parse, or when the shape alone is proof. Repair, when it succeeds, is the
 * same mechanism, so the code that runs parses by construction.
 */

import { stripTypeScriptTypes } from 'node:module';

/**
 * The wrapper the PTC runtime strips inside
 * (`dsh-ptc-runtime-node/src/execution.ts`: STRIP_PREFIX/STRIP_SUFFIX). Mirroring it
 * exactly keeps this pass from rejecting a program the runtime would accept — a
 * function body may use a top-level `return`.
 */
const STRIP_PREFIX = 'async function __dsh_program__() {\n';
const STRIP_SUFFIX = '\n}';

/**
 * What the model reads when no shape explains the failure.
 *
 * The quote count is the one thing that still locates a failure with no position: a line whose
 * `"` do not pair up is where the string structure broke, and no runtime error can be blamed
 * for it.
 * @param {string} code - the program source.
 * @returns {string} the guidance, with a line when the count names one.
 */
function noLocationText(code) {
  const odd = oddQuoteLine(String(code), tokenize(String(code)));
  if (odd === undefined) return NO_LOCATION_GUIDANCE;
  return "The program did not parse, so nothing ran and no tool was called. Node's TypeScript"
    + ' stripper reports no position for this error, and no known shape explains it, but line '
    + odd.line + ' holds ' + odd.count + ' `"`, an odd number, so one string on it is left open: `'
    + odd.text.trim().slice(0, 120) + '`. Count the quotes on that line and send the program again.';
}

/** What the model reads when no shape explains the failure. */
const NO_LOCATION_GUIDANCE = "The program did not parse, so nothing ran and no tool was called. "
  + "Node's TypeScript stripper reports no position for this error, and no known shape explains it."
  + ' Re-read the statement you just edited and send the program again.';

/** Token kinds the stripper names in `got '<kind>'`, mapped to this module's kinds. */
const FOUND_KINDS = Object.freeze({
  'string literal': 'string',
  'template literal': 'template',
  ident: 'word',
  identifier: 'word',
  'number literal': 'number',
});

/** Keywords that may legally follow a string in an expression. */
const WORD_OPERATORS = /^(in|instanceof|of)\b/;

/**
 * Reject a program the runtime's own strip pass would reject.
 * @param {unknown} code - the program source as the model wrote it.
 * @returns {string | undefined} the stripper's message, or undefined when it parses.
 */
export function syntaxProblem(code, options = {}) {
  if (typeof stripTypeScriptTypes !== 'function') return undefined;
  try {
    stripTypeScriptTypes(stripTarget(String(code), options.format));
    return undefined;
  } catch (error) {
    // Only a parse failure says anything about the program. Anything else — a changed
    // signature, an option this Node rejects, a non-Error throw — means the stripper did not
    // judge it at all, and rejecting the program on that basis would refuse source the
    // runtime would have run.
    return error instanceof SyntaxError ? error.message : undefined;
  }
}

/**
 * The text the runtime hands to the stripper for one program format.
 *
 * Only a function-body program is wrapped in `async function __dsh_program__() { … }`;
 * the other formats strip the program as it stands, where a top-level `return` is
 * rejected and `import` is accepted. Judging every format by the function-body wrapper
 * both passes programs the runtime refuses and refuses programs it accepts.
 * @param {string} code - the program source.
 * @param {string | undefined} format - the runtime's program format, when known.
 * @returns {string}
 */
function stripTarget(code, format) {
  return format === undefined || format === 'function-body'
    ? STRIP_PREFIX + code + STRIP_SUFFIX
    : code;
}

/**
 * Split source into string, template, identifier and number tokens, skipping whitespace
 * and comments. Everything else becomes a one-character token, so two interesting tokens
 * are adjacent exactly when only whitespace or comments sit between them.
 * @param {string} code - the program source.
 * @returns {{ kind: string, start: number, end: number }[]}
 */
export function tokenize(code) {
  const tokens = [];
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    if (char === '/' && code[index + 1] === '/') {
      while (index < code.length && code[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && code[index + 1] === '*') {
      index += 2;
      while (index < code.length && !(code[index] === '*' && code[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const start = index;
      index += 1;
      while (index < code.length) {
        if (code[index] === '\\') { index += 2; continue; }
        if (code[index] === char) { index += 1; break; }
        if (char === '`' && code[index] === '$' && code[index + 1] === '{') {
          index += 2;
          let depth = 1;
          while (index < code.length && depth > 0) {
            if (code[index] === '{') depth += 1;
            else if (code[index] === '}') depth -= 1;
            index += 1;
          }
          continue;
        }
        index += 1;
      }
      tokens.push({ kind: char === '`' ? 'template' : 'string', start, end: index });
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = index;
      while (index < code.length && /[A-Za-z0-9_$]/.test(code[index])) index += 1;
      tokens.push({ kind: 'word', start, end: index });
      continue;
    }
    if (/[0-9]/.test(char)) {
      const start = index;
      while (index < code.length && /[0-9._]/.test(code[index])) index += 1;
      tokens.push({ kind: 'number', start, end: index });
      continue;
    }
    if (!/\s/.test(char)) tokens.push({ kind: char, start: index, end: index + 1 });
    index += 1;
  }
  return tokens;
}

/**
 * Spans of `${ … }` inside the template literals of a program.
 *
 * The tokenizer treats a template as one token, so its substitutions are only visible by
 * scanning the raw text: brace depth finds the end of each one, and a quoted string
 * inside a substitution does not count.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ dollar: number, inner: string }[]} each substitution's `$` offset and text.
 */
function templateSubstitutions(code, tokens) {
  const found = [];
  for (const token of tokens) {
    if (token.kind !== 'template') continue;
    for (let index = token.start + 1; index < token.end - 1; index += 1) {
      if (code[index] === '\\') { index += 1; continue; }
      if (code[index] !== '$' || code[index + 1] !== '{') continue;
      const dollar = index;
      let depth = 1;
      let cursor = index + 2;
      for (; cursor < token.end - 1 && depth > 0; cursor += 1) {
        const char = code[cursor];
        if (char === '\\') { cursor += 1; continue; }
        if (char === '"' || char === "'" || char === '`') {
          const quote = char;
          cursor += 1;
          while (cursor < token.end - 1 && code[cursor] !== quote) {
            if (code[cursor] === '\\') cursor += 1;
            cursor += 1;
          }
          continue;
        }
        if (char === '{') depth += 1;
        else if (char === '}') depth -= 1;
      }
      if (depth !== 0) return found;
      found.push({ dollar, inner: code.slice(dollar + 2, cursor - 1) });
      index = cursor - 1;
    }
  }
  return found;
}

/**
 * Substitutions whose text cannot be a JavaScript expression.
 *
 * Shell syntax is the usual reason: `${var#prefix}` and `${var%suffix}` are parameter
 * expansions, and inside a template literal they read as an interpolation whose
 * expression contains `#`. Escaping the `$` is the only reading that keeps the author's
 * intent, because text that cannot be an expression was never one.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string }[]} the `$` offsets to escape.
 */
/**
 * The shell parameter expansions a template literal can carry unchanged.
 *
 * Only these may be escaped: `${var}`, `${var#prefix}`, `${var%25suffix}`, `${arr[0]#…}`,
 * `${var/a/b}`, `${var:?message}`. A substitution that fails to parse but is not one of
 * these is a typo in JavaScript — `${price +}`, `${a b}`, `${foo.}` — and escaping it would
 * turn the program into one that prints the text instead, so it is reported and never
 * rewritten. Text that cannot be an expression was not necessarily meant for a shell.
 */
const SHELL_EXPANSION = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?(?:##?|%%?|\/|:)[^]*$/;

/**
 * Substitutions that are shell parameter expansions rather than broken JavaScript.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string }[]} the `$` offsets to escape.
 */
function badSubstitutionInstances(code, tokens, options = {}) {
  const instances = [];
  for (const substitution of templateSubstitutions(code, tokens)) {
    const inner = substitution.inner.trim();
    if (inner === '' || !SHELL_EXPANSION.test(inner)) continue;
    if (syntaxProblem('const __probe = (' + inner + ');', { format: 'script' }) === undefined) continue;
    instances.push({ offset: substitution.dollar, insert: '\\' });
  }
  return instances;
}

/**
 * A comma directly before a closing parenthesis.
 *
 * `f(a,)` is legal, so this shape is not invalid in every context — but the program being
 * examined was just rejected, and in a rejected program the only reading of `,)` that can
 * parse at all is a trailing comma in a place that does not allow one (`for (x of y,)`,
 * `if (a,)`). Removing it is applied only when that makes the whole program parse, so a
 * legal trailing comma in an argument list is never touched.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string, remove?: boolean }[]}
 */
function closingCommaInstances(code, tokens) {
  const instances = [];
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index].kind !== ',') continue;
    const next = tokens[index + 1];
    if (next.kind !== ')') continue;
    if (/[\r\n]/.test(code.slice(tokens[index].end, next.start))) continue;
    instances.push({ offset: tokens[index].start, insert: '', remove: true });
  }
  return instances;
}

/**
 * Quoted strings that run past the end of their line.
 *
 * A quoted string cannot contain a raw line break (only a template literal can), so any
 * such string is malformed in every context. Closing it where the line ends is the repair
 * to try.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string }[]}
 */
function multilineStringInstances(code, tokens) {
  const instances = [];
  for (const token of tokens) {
    if (token.kind !== 'string') continue;
    const raw = code.slice(token.start, token.end);
    const newline = raw.indexOf('\n');
    if (newline < 0) continue;
    instances.push({ offset: token.start + newline, insert: raw[0] ?? '"' });
  }
  return instances;
}

/**
 * Strings that stop at an unescaped quote and continue as code.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string }[]}
 */
function quoteInstances(code, tokens) {
  const instances = [];
  const continues = (after) => /^[A-Za-z0-9_$/]/.test(after) && !WORD_OPERATORS.test(after);
  for (const token of tokens) {
    if (token.kind !== 'string') continue;
    // The token ends at the first unescaped quote, so the mistake is either before that
    // quote or is that quote: text that keeps going afterwards was meant to be inside.
    if (continues(code.slice(token.end, token.end + 12))) instances.push({ offset: token.end - 1, insert: '\\' });
    const raw = code.slice(token.start, token.end);
    for (let index = 1; index < raw.length - 1; index += 1) {
      if (raw[index] === '\\') { index += 1; continue; }
      if (raw[index] !== raw[0]) continue;
      const after = code.slice(token.start + index + 1, token.start + index + 12);
      if (!continues(after)) continue;
      instances.push({ offset: token.start + index, insert: '\\' });
    }
  }
  return instances;
}

/**
 * Bare values straight after a comma inside braces, where a property needs a name.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string }[]}
 */
function objectValueInstances(code, tokens) {
  const instances = [];
  // Only a comma whose nearest enclosing bracket is a brace separates object members;
  // one inside `call(a, b)` sits in a pair of parentheses that happen to be inside the
  // object, and its next token is an argument rather than a property value.
  const open = [];
  const closes = { '}': '{', ')': '(', ']': '[' };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind === '{' || token.kind === '(' || token.kind === '[') { open.push(token.kind); continue; }
    if (closes[token.kind] !== undefined) {
      if (open.length > 0 && open[open.length - 1] === closes[token.kind]) open.pop();
      continue;
    }
    if (open[open.length - 1] !== '{' || token.kind !== ',') continue;
    const value = tokens[index + 1];
    if (value === undefined) continue;
    if (value.kind !== 'number' && value.kind !== 'string' && value.kind !== 'template') continue;
    const after = tokens[index + 2];
    if (after !== undefined && after.kind === ':') continue;
    instances.push({ offset: value.start, insert: 'key: ' });
  }
  return instances;
}

/**
 * Literals sitting next to each other with no separator, which no context allows.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string }[]}
 */
function literalInstances(code, tokens) {
  const instances = [];
  const literal = kind => kind === 'string' || kind === 'number' || kind === 'template';
  for (let index = 1; index < tokens.length; index += 1) {
    const previous = tokens[index - 1];
    const current = tokens[index];
    if (!literal(previous.kind) || !literal(current.kind)) continue;
    if (!/^\s*$/.test(code.slice(previous.end, current.start))) continue;
    instances.push({ offset: previous.end, insert: ',' });
  }
  return instances;
}

/** Backtick candidates one proof may test, so one rejection cannot hold the event loop. */
const BOUNDARY_BUDGET = 60;

/** Largest total program text the boundary probe may re-parse, in bytes (see the probe). */
const BOUNDARY_WORK = 4 * 1024 * 1024;
/**
 * Bytes of copying one candidate repair may cost before it is not attempted.
 *
 * `applyAll` rebuilds the whole program once per instance, so a reading with thousands of
 * instances is quadratic: a 400 KB program with 5120 quotes copied two gigabytes and held the
 * event loop for 6.8 seconds in a benchmark. Every other search here has a budget; this one
 * needs the same guard, and past it the program is reported rather than repaired.
 */
const REPAIR_WORK = 24 * 1024 * 1024;

/** Quotes the unterminated-template probe may try, before giving up on the shape. */
const UNTERMINATED_BUDGET = 20;

/**
 * A template literal's boundary off by one escape.
 *
 * Two mistakes look the same to the stripper: an escaped backtick that was meant to close
 * the literal (`\`` where `` ` `` was wanted), and a bare backtick that was meant as text.
 * Both are one character away from a program that parses, so the proof is that single edit:
 * flip the backslash before one backtick and ask the stripper again. Only the sole
 * candidate that resolves the whole program is returned — when two edits both parse, the
 * program does not say which was meant, and the failure stays a located line.
 * @param {string} code - the program source.
 * @param {object} [options] - stripper options.
 * @returns {{ offset: number, insert: string }[]} the single proven edit, or nothing.
 */
function templateBoundaryProbe(code, options = {}) {
  const candidates = [];
  for (let index = 0; index < code.length; index += 1) {
    if (code[index] !== '`') continue;
    let slashes = 0;
    while (index - slashes - 1 >= 0 && code[index - slashes - 1] === '\\') slashes += 1;
    // An odd run escapes the backtick; removing its last backslash frees it. An even run
    // leaves it bare; adding one escapes it.
    const edit = slashes % 2 === 1
      ? { at: index - 1, remove: true }
      : { at: index, remove: false };
    candidates.push({ ...edit, backtick: index });
    if (candidates.length > BOUNDARY_BUDGET) return { instances: [], lines: [] };
  }
  if (candidates.length === 0) return { instances: [], lines: [] };
  // Every candidate re-parses the whole program. The count alone is not the cost: this runs
  // synchronously on the host's event loop, so a budget on the total work keeps one
  // pathological program from stalling every other session.
  if (code.length * candidates.length > BOUNDARY_WORK) return { instances: [], lines: [] };
  const proven = candidates.filter((edit) => {
    const repaired = edit.remove
      ? code.slice(0, edit.at) + code.slice(edit.at + 1)
      : code.slice(0, edit.at) + '\\' + code.slice(edit.at);
    return syntaxProblem(repaired, options) === undefined;
  });
  const lines = [...new Set(proven.map(edit => code.slice(0, edit.backtick).split('\n').length))];
  if (proven.length !== 1) return { instances: [], lines };
  const edit = proven[0];
  return {
    instances: [edit.remove ? { offset: edit.at, insert: '', remove: true } : { offset: edit.at, insert: '\\' }],
    lines,
  };
}

/**
 * A backslash outside any string, followed by a quote character.
 *
 * JavaScript reserves the escape for string contents; outside one it cannot be read at all,
 * so the text there is being parsed as code while the author meant it to continue a string.
 * The usual cause is a string literal broken across lines, and no repair is possible from the
 * program alone: the text says neither where the string was meant to close nor what joins
 * the pieces (a missing quote has to be added), so this is reported and never rewritten.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string }[]} the stray backslashes.
 */
function strayEscapeInstances(code, tokens) {
  const found = [];
  // A quoted token that contains a raw newline is already the artifact of this mistake: the
  // scanner ran past the line because the closing quote on that line was read as escaped.
  // Everything after that newline is therefore outside any legal string, whatever the token
  // says, and the backslashes there are the evidence.
  for (const token of tokens) {
    if (token.kind !== 'string') continue;
    const text = code.slice(token.start, token.end);
    const lineEnd = text.indexOf('\n');
    if (lineEnd < 0) continue;
    for (let index = token.start + lineEnd; index < token.end - 1; index += 1) {
      if (code[index] !== '\\') continue;
      const next = code[index + 1];
      if (next !== '"' && next !== "'") continue;
      found.push({ offset: index, insert: '' });
      break;
    }
    if (found.length > 0) return found;
  }
  let tokenIndex = 0;
  for (let index = 0; index < code.length - 1; index += 1) {
    if (code[index] !== '\\') continue;
    const next = code[index + 1];
    if (next !== '"' && next !== "'" && next !== '`') continue;
    // Tokens are sorted, so the cursor only moves forward across the whole scan.
    while (tokenIndex < tokens.length && tokens[tokenIndex].end <= index) tokenIndex += 1;
    const token = tokens[tokenIndex];
    if (token !== undefined && (token.kind === 'string' || token.kind === 'template')
      && index > token.start && index < token.end) continue;
    found.push({ offset: index, insert: '' });
  }
  return found;
}

/**
 * A template literal that is never closed, with the quote that was meant to close it.
 *
 * `\`cmd …` written up to a `"` instead of a backtick reads as one unterminated template, and
 * the stripper then reports no position at all. The repair is a single character — the quote
 * that should have been a backtick — and it is proved by re-parsing, so it is applied only
 * when exactly one such quote makes the whole program parse.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @param {object} [options] - stripper options.
 * @returns {{ instance?: { offset: number, insert: string, remove: boolean }, at?: number }}
 */
function unterminatedTemplateEdit(code, tokens, options = {}) {
  const open = tokens.find(token => token.kind === 'template'
    && token.end === code.length && code[code.length - 1] !== '`');
  if (open === undefined) return {};
  const candidates = [];
  for (let index = open.start + 1; index < code.length && candidates.length < UNTERMINATED_BUDGET; index += 1) {
    if (code[index] === '"' || code[index] === "'") candidates.push(index);
  }
  if (candidates.length === 0) return {};
  if (code.length * candidates.length > BOUNDARY_WORK) return { at: candidates[0] };
  const proven = candidates.filter(at => syntaxProblem(
    applyAll(code, [{ offset: at, insert: '`', remove: true }]), options,
  ) === undefined);
  if (proven.length === 1) return { instance: { offset: proven[0], insert: '`', remove: true }, at: proven[0] };
  return { at: proven[0] ?? candidates[0] };
}

/**
 * The unterminated-template reading, once the closing quote has been proved.
 * @param {{ offset: number, insert: string, remove: boolean }} instance
 * @returns {{ certain: boolean, instances: { offset: number, insert: string, remove: boolean }[], explanation: string }}
 */
function unterminatedTemplateReading(instance) {
  return {
    certain: false,
    instances: [instance],
    explanation: 'the template literal opened earlier is never closed: this quote is where it was meant'
      + ' to end, and a backtick there is the only character that makes the whole program parse',
  };
}
/** Which opener each closer must match. */
const CLOSERS = { ')': '(', ']': '[', '}': '{' };

/**
 * A closer that does not match the innermost open delimiter.
 *
 * `[a, b}` is one character away from a program that parses, and the edit is proved the same
 * way the template boundary is: try each other closer, keep the one that makes the whole
 * program parse, and only when exactly one does. A second mismatch anywhere leaves nothing
 * that parses, so the shape is reported without being rewritten.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @param {object} [options] - stripper options.
 * @returns {{ instance?: { offset: number, insert: string, remove: boolean }, at?: number }}
 *   the single proven edit, or the position of a mismatch that could not be proven.
 */
function delimiterEdit(code, tokens, options = {}) {
  const open = [];
  for (const token of tokens) {
    if (token.kind === '(' || token.kind === '[' || token.kind === '{') { open.push(token); continue; }
    if (token.kind !== ')' && token.kind !== ']' && token.kind !== '}') continue;
    const innermost = open[open.length - 1];
    if (innermost !== undefined && innermost.kind === CLOSERS[token.kind]) { open.pop(); continue; }
    const proven = [')', ']', '}'].filter((alternative) => {
      if (alternative === token.kind) return false;
      const instance = { offset: token.start, insert: alternative, remove: true };
      return syntaxProblem(applyAll(code, [instance]), options) === undefined;
    });
    if (proven.length !== 1) return { at: token.start };
    return { instance: { offset: token.start, insert: proven[0], remove: true }, at: token.start };
  }
  return {};
}

/**
 * The delimiter reading, once a single closer has been proven.
 * @param {{ offset: number, insert: string, remove: boolean }} instance
 * @returns {{ certain: boolean, instances: { offset: number, insert: string, remove: boolean }[], explanation: string }}
 */
function delimiterReading(instance) {
  return {
    certain: false,
    instances: [instance],
    explanation: 'the delimiter opened around this position is closed with a different character,'
      + ' and `' + instance.insert + '` is the only closer that makes the whole program parse',
  };
}
/**
 * The boundary reading as a reading, once it has been proven.
 * @param {{ instances: { offset: number, insert: string, remove?: boolean }[], lines: number[] }} probe
 * @returns {{ certain: boolean, instances: { offset: number, insert: string, remove?: boolean }[], explanation: string }}
 */
function boundaryReading(probe) {
  return {
    certain: false,
    instances: probe.instances,
    explanation: 'this backtick is off by one escape: it closes the template literal where the text was meant to continue (or is text where the literal was meant to close), and this single edit is the only one that parses',
  };
}

/**
 * A separator the stripper asked for, inserted after every token of the kind it named.
 * @param {string} message - the stripper's message.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ offset: number, insert: string }[]}
 */
function separatorInstances(message, tokens) {
  const expected = /Expected '([^']+)', got '([^']+)'/.exec(message);
  if (expected === null) return [];
  const separator = expected[1];
  const kind = FOUND_KINDS[expected[2]];
  if (kind === undefined) return [];
  if (separator !== ',' && separator !== ';') return [];
  const instances = [];
  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index].kind !== kind) continue;
    instances.push({ offset: tokens[index - 1].end, insert: separator });
  }
  return instances;
}

/**
 * Apply every instance of one reading.
 *
 * An instance inserts text, or removes the single character it points at (`remove`), which
 * is what an escape that has to go looks like.
 * @param {string} code @param {{ offset: number, insert: string, remove?: boolean }[]} instances
 */
/**
 * Whether applying this reading fits the copying budget.
 * @param {string} code - the program source.
 * @param {{ offset: number }[]} instances - the edits one reading would apply.
 * @returns {boolean}
 */
function affordable(code, instances) {
  return code.length * instances.length <= REPAIR_WORK;
}

function applyAll(code, instances) {
  let out = code;
  for (const instance of [...instances].sort((left, right) => right.offset - left.offset)) {
    const drop = instance.remove === true ? 1 : 0;
    out = out.slice(0, instance.offset) + instance.insert + out.slice(instance.offset + drop);
  }
  return out;
}

/**
 * The readings of one failure, most specific first.
 *
 * `certain` marks a shape that is invalid in every context: repairing all its instances
 * must change the parse outcome, so naming it needs no confirmation. The generic
 * separator reading is a hypothesis and only counts once it resolves the whole failure.
 * @param {string} source - the rejected program.
 * @param {string} message - the stripper's message for it.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ certain: boolean, instances: { offset: number, insert: string }[], explanation: string }[]}
 */
function readingsFor(source, message, tokens, options = {}) {
  return [
    {
      certain: true,
      instances: badSubstitutionInstances(source, tokens),
      explanation: 'a `${…}` inside this template literal cannot be a JavaScript expression (shell `${var#…}` and `${var%…}` expansions reach a template unchanged), so the `$` has to be escaped for the shell to receive it',
    },
    {
      certain: true,
      instances: multilineStringInstances(source, tokens),
      explanation: 'this quoted string runs past the end of its line, and a quoted string cannot hold a raw line break (a template literal can)',
    },
    {
      certain: true,
      instances: quoteInstances(source, tokens),
      explanation: 'this string stops at a quote that had to be escaped, so the text after it runs on as code',
    },
    {
      // Named, never repaired: the name a model meant is not recoverable from the program, and
      // a placeholder like `key:` turns `{ key: "a", "b" }` into duplicate keys, so the first
      // value is silently dropped and the program runs on different data than it was sent with.
      certain: true,
      repair: false,
      instances: objectValueInstances(source, tokens),
      explanation: 'a bare value follows a comma inside an object literal, and a property needs a name in front of it (`limit: 83`, not `83`)',
    },
    {
      certain: false,
      instances: closingCommaInstances(source, tokens),
      explanation: 'a comma sits directly before `)`, which only a call argument list allows; removing it is the only reading that parses',
    },
    {
      certain: true,
      instances: literalInstances(source, tokens),
      explanation: 'two literals sit next to each other with no separator, which no JavaScript or TypeScript context allows',
    },
    {
      certain: false,
      instances: separatorInstances(message, tokens),
      explanation: 'the token before it has no separator, so the two run into each other',
    },
  ];
}

/** Lines a removal search may try on one rejection. */
const SCAN_BUDGET = 260;

/** Source bytes a removal search may hand to the stripper, so a huge program cannot
 * turn one rejection into seconds of scanning. */
const SCAN_BYTES = 24 * 1024 * 1024;

/** Wall-clock budget for one removal search. The stripper is synchronous, so this is the
 * longest the event loop can be held by a single rejection. */
const SCAN_MS = 60;

/**
 * Locate a failure by proof of removal: find a line whose absence lets the program parse.
 *
 * Some failures have no shape to recognise — one stray backtick that closes a template
 * early turns the rest of the file into nonsense, and the stripper then complains about
 * whatever it met first. Removing lines and asking the stripper again needs no
 * understanding at all: a line that has to go for the program to parse is where the
 * mistake is. Lines holding quotes, backticks or backslashes are tried first, because the
 * mistake almost always lives on one of them.
 * @param {string} source - the rejected program.
 * @returns {{ line: number, previousLineText: string, lineText: string, nextLineText: string } | undefined}
 */
function locateByRemoval(source, options = {}) {
  const lines = source.split('\n');
  if (lines.length < 2) return undefined;
  const suspicious = [];
  const rest = [];
  lines.forEach((line, index) => {
    const likely = line.includes('`') || line.includes('\\') || line.includes('"') || line.includes("'");
    (likely ? suspicious : rest).push(index);
  });
  const order = [...suspicious, ...rest].slice(0, SCAN_BUDGET);
  const deadline = Date.now() + SCAN_MS;
  let spent = 0;
  for (const index of order) {
    // Both budgets matter: bytes bound the work on a large program, time bounds it when
    // the stripper is slow for its own reasons. Nothing else can run while this loops.
    if (spent > SCAN_BYTES || Date.now() > deadline) break;
    const without = [...lines.slice(0, index), ...lines.slice(index + 1)].join('\n');
    // Removing the only statement leaves nothing to parse; that is not evidence about the
    // line, so a program with no other content is left to the generic guidance.
    if (without.trim() === '') continue;
    spent += without.length;
    if (syntaxProblem(without, options) !== undefined) continue;
    return {
      line: index + 1,
      previousLineText: lines[index - 1] ?? '',
      lineText: lines[index] ?? '',
      nextLineText: lines[index + 1] ?? '',
    };
  }
  return undefined;
}

/**
 * Locate the failure, most specific reading first.
 *
 * A reading is reported only once repairing every instance of it makes the program parse,
 * so a named line is always a demonstrated one. Everything else falls back to the removal
 * proof, which is verified the same way; a program whose mistake neither explains gets the
 * generic guidance rather than a guess.
 * @param {string} code - the rejected program.
 * @param {string} message - the stripper's message for it.
 * @returns {{ line: number, column: number, explanation: string, insert: string, count: number, previousLineText: string, lineText: string, nextLineText: string, remaining: boolean, removal?: boolean } | undefined}
 */
export function locateProblem(code, message, options = {}) {
  const source = String(code);
  const tokens = tokenize(source);
  const lines = source.split('\n');
  const at = (offset) => {
    let line = 1;
    let start = 0;
    for (const text of lines) {
      if (offset < start + text.length + 1) return { line, column: offset - start + 1 };
      start += text.length + 1;
      line += 1;
    }
    return { line: lines.length, column: 1 };
  };
  const describe = (instance, reading, remaining) => {
    const where = at(instance.offset);
    return {
      line: where.line,
      column: where.column,
      explanation: reading.explanation,
      insert: instance.insert.trim(),
      count: reading.instances.length,
      previousLineText: lines[where.line - 2] ?? '',
      lineText: lines[where.line - 1] ?? '',
      nextLineText: lines[where.line] ?? '',
      remaining,
    };
  };
  for (const reading of readingsFor(source, message, tokens, options)) {
    if (reading.instances.length === 0) continue;
    // A hypothesis is only named when one edit resolves the whole program: applying several
    // at once can parse through a combination the program never suggested, and would also
    // rewrite the legal instances of that shape alongside the one that was wrong.
    if (!reading.certain && reading.instances.length !== 1) continue;
    // Too many instances to copy and re-parse: the reading is named but never proved, which
    // is the same outcome as a failed proof and costs nothing.
    if (!affordable(source, reading.instances)) continue;
    if (syntaxProblem(applyAll(source, reading.instances), options) !== undefined) continue;
    return describe(reading.instances[0], reading, false);
  }
  // A mismatched closer costs two parses; a backtick boundary costs up to sixty. Both run only
  // after the cheap readings found nothing, and only once per call.
  const delimiter = delimiterEdit(source, tokens, options);
  if (delimiter.instance !== undefined) return describe(delimiter.instance, delimiterReading(delimiter.instance), false);
  const unterminated = unterminatedTemplateEdit(source, tokens, options);
  if (unterminated.instance !== undefined) {
    return describe(unterminated.instance, unterminatedTemplateReading(unterminated.instance), false);
  }
  if (unterminated.at !== undefined) {
    const where = at(unterminated.at);
    return {
      line: where.line,
      column: where.column,
      explanation: 'the template literal opened earlier is never closed, and this quote is the first place it could end',
      insert: '',
      count: 1,
      noRepair: true,
      advice: 'close the template literal with a backtick, and check that the rest of the statement is complete',
      previousLineText: lines[where.line - 2] ?? '',
      lineText: lines[where.line - 1] ?? '',
      nextLineText: lines[where.line] ?? '',
      remaining: false,
    };
  }
  if (delimiter.at !== undefined) {
    const where = at(delimiter.at);
    return {
      line: where.line,
      column: where.column,
      explanation: 'this closer does not match the delimiter opened around it, and no single replacement makes the program parse',
      insert: '',
      count: 1,
      noRepair: true,
      advice: 'open and close the delimiters around that position as one pair',
      previousLineText: lines[where.line - 2] ?? '',
      lineText: lines[where.line - 1] ?? '',
      nextLineText: lines[where.line] ?? '',
      remaining: false,
    };
  }
  // Only now, and only once: the probe parses the whole program per backtick, so an error the
  // cheap readings already explained must not pay for it.
  // Several backtick edits each make the program parse: the program does not say which
  // boundary was meant, so nothing is rewritten, but the disagreement itself is a precise
  // diagnosis — the literal ends on one of these lines and the author expected another.
  const boundary = templateBoundaryProbe(source, options);
  if (boundary.instances.length === 1 && syntaxProblem(applyAll(source, boundary.instances), options) === undefined) {
    return describe(boundary.instances[0], boundaryReading(boundary), false);
  }
  if (boundary.instances.length === 0 && boundary.lines.length > 1) {
    const named = boundary.lines.slice(0, 4).join(', ');
    return {
      line: boundary.lines[0],
      column: 1,
      explanation: 'the template literal ends on one of these lines, and the program parses if exactly one of their backticks is escaped or unescaped — the boundary is off by one escape, so check line ' + named,
      insert: '',
      count: 1,
      ambiguous: true,
      previousLineText: lines[boundary.lines[0] - 2] ?? '',
      lineText: lines[boundary.lines[0] - 1] ?? '',
      nextLineText: lines[boundary.lines[0]] ?? '',
      remaining: false,
    };
  }
  const removed = locateByRemoval(source, options);
  if (removed === undefined) {
    // Last reading: a string broken across lines leaves escape sequences where no string is
    // open. Nothing is rewritten, but the line and the cause are provable.
    const stray = strayEscapeInstances(source, tokens);
    if (stray.length === 0) return undefined;
    const where = at(stray[0].offset);
    return {
      line: where.line,
      column: where.column,
      explanation: 'this `\\` sits outside any string, so the line is read as code: the quote that ended line '
        + (where.line - 1) + ' closed that string, and a JavaScript string literal cannot span lines',
      insert: '',
      count: stray.length,
      noRepair: true,
      advice: 'close the string there, joining the pieces with `+` and `\\n` or using a template literal',
      previousLineText: lines[where.line - 2] ?? '',
      lineText: lines[where.line - 1] ?? '',
      nextLineText: lines[where.line] ?? '',
      remaining: false,
    };
  }
  // The line is proven by removal; if a shape that is invalid in every context also sits on
  // that line, name the shape and its column instead of describing the whole line.
  for (const reading of readingsFor(source, message, tokens, options)) {
    if (!reading.certain || reading.instances.length === 0) continue;
    if (at(reading.instances[0].offset).line !== removed.line) continue;
    return describe(reading.instances[0], reading, true);
  }
  return {
    line: removed.line,
    column: 1,
    explanation: 'the program parses once this line is removed, so look there for an unescaped quote or backtick, a stray backslash, or a bracket that closes too early',
    insert: '',
    count: 1,
    previousLineText: removed.previousLineText,
    lineText: removed.lineText,
    nextLineText: removed.nextLineText,
    remaining: false,
    removal: true,
  };
}

/**
 * Repair a rejected program when a reading explains it, and say what changed.
 *
 * Only a reading whose full repair makes the program parse is applied, so the code that
 * runs still parses by construction. A shape that is invalid in every context may be
 * repaired in any number of places; the generic separator reading must be a single
 * insertion, because a comma that happens to parse is weaker evidence than a shape that
 * cannot exist.
 * @param {string} code - the rejected program.
 * @param {string} message - the stripper's message for it.
 * @returns {{ code: string, explanation: string, insert: string, count: number, line: number, column: number } | undefined}
 */
export function repairSyntax(code, message, options = {}) {
  const source = String(code);
  const tokens = tokenize(source);
  const lines = source.split('\n');
  const boundary = templateBoundaryProbe(source, options);
  const delimiter = delimiterEdit(source, tokens, options);
  const unterminated = unterminatedTemplateEdit(source, tokens, options);
  const readings = [
    ...readingsFor(source, message, tokens, options),
    boundaryReading(boundary),
    ...delimiter.instance === undefined ? [] : [delimiterReading(delimiter.instance)],
    ...unterminated.instance === undefined ? [] : [unterminatedTemplateReading(unterminated.instance)],
  ];
  for (const reading of readings) {
    if (reading.repair === false) continue;
    if (reading.instances.length === 0) continue;
    if (!reading.certain && reading.instances.length !== 1) continue;
    if (!affordable(source, reading.instances)) continue;
    const repaired = applyAll(source, reading.instances);
    if (syntaxProblem(repaired, options) !== undefined) continue;
    const offset = reading.instances[0].offset;
    let line = 1;
    let start = 0;
    for (const text of lines) {
      if (offset < start + text.length + 1) break;
      start += text.length + 1;
      line += 1;
    }
      return {
        code: repaired,
        explanation: reading.explanation,
        insert: reading.instances[0].insert.trim(),
        // A deletion has no replacement; a delimiter edit replaces the character in place.
        removed: reading.instances[0].remove === true && reading.instances[0].insert === '',
        removedChar: reading.instances[0].remove === true ? source[offset] : undefined,
        replacedWith: reading.instances[0].remove === true && reading.instances[0].insert !== ''
          ? reading.instances[0].insert
          : undefined,
        count: reading.instances.length,
        line,
        column: offset - start + 1,
      };
  }
  return undefined;
}

/** Widest rendered source line, so one long line cannot flood the result. */
const FRAME_WIDTH = 120;

/**
 * Clip one source line around a position and report how much was cut from its left.
 * @param {string} lineText - the full line.
 * @param {number} column - 1-based position to keep visible.
 * @returns {{ text: string, shift: number }} the clipped text and the offset it starts at.
 */
function clipLine(lineText, column) {
  if (lineText.length <= FRAME_WIDTH) return { text: lineText, shift: 0 };
  const shift = Math.max(0, Math.min(column - 1 - Math.floor(FRAME_WIDTH / 3), lineText.length - FRAME_WIDTH));
  const clipped = lineText.slice(shift, shift + FRAME_WIDTH);
  return { text: (shift > 0 ? '…' : '') + clipped + (shift + FRAME_WIDTH < lineText.length ? '…' : ''), shift };
}

/**
 * Render the located spot as a short code frame with a caret under the column.
 * @param {{ line: number, column: number, previousLineText: string, lineText: string, nextLineText: string, removal?: boolean }} located
 * @returns {string} the frame.
 */
function frameFor(located) {
  const focused = clipLine(located.lineText, located.column);
  const caretOffset = (located.column - 1 - focused.shift) + (focused.shift > 0 ? 1 : 0);
  const rows = [
    located.previousLineText === '' ? undefined : '  ' + String(located.line - 1).padStart(4) + ' | ' + clipLine(located.previousLineText, located.column).text,
    '> ' + String(located.line).padStart(4) + ' | ' + focused.text,
    located.removal === true ? undefined : '  ' + ' '.repeat(4) + ' | ' + ' '.repeat(Math.max(0, caretOffset)) + '^',
    located.nextLineText === '' ? undefined : '  ' + String(located.line + 1).padStart(4) + ' | ' + clipLine(located.nextLineText, located.column).text,
  ];
  return rows.filter(row => row !== undefined).join('\n');
}

/**
 * Model-facing rejection text: the stripper's message plus the located spot.
 * @param {string} code - the rejected program.
 * @param {string} message - the stripper's message for it.
 * @returns {string} the error message for the tool result.
 */
/**
 * The one line of a program that holds an odd number of `"` in code position.
 *
 * When the stripper refuses a program and reports no position, the cause is usually a string
 * whose quotes stopped pairing up — a leftover `"` from an edit. Counting cannot be wrong
 * about the count; only the reading of it is a hypothesis, so this names the line and leaves
 * the fix to the author.
 * @param {string} code - the program source.
 * @param {ReturnType<typeof tokenize>} tokens - the program's tokens.
 * @returns {{ line: number, count: number, text: string } | undefined}
 */
function oddQuoteLine(code, tokens) {
  const lines = code.split('\n');
  const counts = new Map();
  let line = 1;
  let cursor = 0;
  for (const token of tokens) {
    // Only tokens before the quote matter for its line number, and newlines inside comments
    // and templates still count, so advance line by line rather than by token kind.
    while (cursor < token.start) {
      if (code[cursor] === '\n') line += 1;
      cursor += 1;
    }
    if (token.kind !== 'string') continue;
    if (code[token.start] !== '"') continue;
    const body = code.slice(token.start, token.end);
    // Only the opening quote is on this line when the token runs on: either it closes on a
    // later line, or it never closes, and the leftover quote is the one being counted.
    const closed = !body.includes('\n') && body.length > 1 && body[body.length - 1] === '"';
    counts.set(line, (counts.get(line) ?? 0) + (closed ? 2 : 1));
  }
  const odd = [...counts.entries()].filter(([, count]) => count % 2 === 1);
  if (odd.length !== 1) return undefined;
  const [at, count] = odd[0];
  return { line: at, count, text: lines[at - 1] ?? '' };
}
export function formatSyntaxRejection(code, message, options = {}) {
  const head = 'code run failed (syntax error): ' + message;
  const located = locateProblem(code, message, options);
  if (located === undefined) return head + '\n' + noLocationText(code);
  const places = located.count > 1 ? ' (' + located.count + ' places in this program have it)' : '';
  const follow = located.ambiguous === true
    ? 'The program parses under either reading, so nothing was changed: choose the line that'
      + ' keeps the template literal open where the text belongs, close it where it ends, and'
      + ' send the program again.'
    : located.remaining
    ? 'That spot is certain, but the program holds at least one more syntax error.'
    : located.removal === true
      ? 'That is a proof about removal, not about the fix: change that line rather than dropping it.'
      : located.noRepair === true
        ? 'That explains the failure but cannot be repaired from the text alone, so nothing was changed: '
          + (located.advice ?? 'fix that spot in the program you send') + '.'
        : 'Fixing it makes the whole program parse.';
  return [
    head,
    'line ' + located.line + ', column ' + located.column + ': ' + located.explanation + places + '.',
    frameFor(located),
    follow,
    'The program did not parse, so nothing ran and no tool was called. Fix that spot and send the program again.',
  ].join('\n');
}