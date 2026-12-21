import { tokenize } from './syntax.js';

/** Programs larger than this are not tokenized or pattern-derived here. */
const MAX_PROGRAM_BYTES = 256 * 1024;

/**
 * Model-facing guidance for the failures that arrive as a message, not as a call.
 *
 * Every function here is pure: it reads the failure text and, when the shape needs it, the
 * program the model sent, and returns the sentence that shortens the next attempt. Nothing
 * is rewritten, executed or learned from this module: advice is evidence only.
 */

/**
 * Join the text blocks of a tool result, for pattern reading only.
 * @param {unknown} content - a result's content blocks.
 * @returns {string}
 */
export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n');
}

/**
 * Split a failure message into the parts that are evidence about the failure itself.
 *
 * DSH appends everything a program printed after a `Captured output:` line; that log is
 * arbitrary text, so message matching stops before it. Stack frames are dropped for the
 * same reason: they name runtime locations rather than the failure's shape, and a failure
 * whose message quotes another error must not inherit that error's advice.
 * @param {unknown} text - the failure message.
 * @returns {{ evidence: string, detail: string, firstLine: string, kind: string | undefined, directToolCall: boolean, hasStack: boolean }}
 */
export function failureParts(text) {
  let raw = typeof text === 'string' ? text : String(text ?? '');
  const captured = raw.search(/\nCaptured output:/);
  if (captured >= 0) raw = raw.slice(0, captured);
  raw = raw.replace(/^Error:\s*/, '');
  const hasStack = /\n[ \t]+at\s/.test(raw);
  if (hasStack) {
    const frames = /\n[ \t]+at\s/.exec(raw);
    raw = raw.slice(0, frames.index);
  }
  const wrapper = /^code run failed \(([^)]+)\):\s*/.exec(raw);
  const kind = wrapper === null ? undefined : wrapper[1].trim().toLowerCase();
  const detail = wrapper === null ? raw : raw.slice(wrapper[0].length);
  const firstLine = detail.split('\n', 1)[0];
  return { evidence: raw, detail, firstLine, kind, directToolCall: /^ToolCallError\b/.test(firstLine), hasStack };
}

/**
 * Explain the construct a ripgrep rejection names.
 *
 * Every one of these means the same thing: a character the model meant literally was read as
 * regex syntax. Naming the character and its escape is the shortest correction, and the
 * pattern is never rewritten here — escaping a `(` that was meant as a group would silently
 * change what the search finds.
 * @param {string} text - the tool's rejection message.
 * @returns {string} model-facing guidance.
 */
export function regexHint(text) {
  const head = 'That is Rust regex syntax, not PCRE.';
  const tail = ' Write a literal character as `\\` + that character, and note that look-around'
    + ' (`(?=`, `(?<=`), backreferences and `\\p{…}` beyond the supported set are not available.';
  if (/unclosed character class|unopened character class/.test(text)) {
    return head + ' A `[` opens a character class: to match a literal `[`, write `\\[` (or `[[]`).' + tail;
  }
  if (/unclosed group|unopened group|unclosed counted repetition|repetition operator missing/.test(text)) {
    return head + ' A `(` or `)` was read as grouping: to match a literal parenthesis, write `\\(` or `\\)`.' + tail;
  }
  if (/repetition|nothing to repeat/.test(text)) {
    return head + ' A `*`, `+` or `?` has no preceding expression to repeat: escape it as `\\*`, `\\+` or `\\?`.' + tail;
  }
  return head + tail;
}

/**
 * Names bash gives a value to and JavaScript does not.
 *
 * A bash special variable interpolated in a template literal is valid JavaScript — the
 * expression is an identifier and an index — so the syntax pass has nothing to reject and the
 * failure arrives as a `ReferenceError` after the program is already gone. Only that error
 * proves the binding is missing, and the program has already run, so this is a note, never a
 * rewrite.
 */
const BASH_VARIABLES = new Set([
  'PIPESTATUS', 'BASH_REMATCH', 'BASH_SOURCE', 'BASH_LINENO', 'FUNCNAME', 'RANDOM', 'SECONDS',
  'LINENO', 'BASHPID', 'BASH_VERSION', 'BASH_VERSINFO', 'DIRSTACK', 'GROUPS', 'HOSTNAME',
  'OSTYPE', 'MACHTYPE', 'SHELLOPTS', 'EPOCHSECONDS', 'EPOCHREALTIME', 'SRANDOM', 'UID', 'EUID',
  'PPID', 'PWD', 'OLDPWD', 'IFS', 'COLUMNS', 'LINES', 'REPLY', 'OPTARG', 'OPTIND',
]);

/**
 * Explain a bash variable read as a JavaScript binding.
 * @param {string} text - the failure message.
 * @param {string} program - the program source, verbatim as it was sent.
 * @returns {string | undefined} model-facing guidance.
 */
export function bashVariableHint(text, program) {
  const missing = /ReferenceError: ([A-Za-z_$][\w$]*) is not defined/.exec(String(text))?.[1];
  if (missing === undefined) return undefined;
  const source = String(program);
  // The substitution has to be there, and the program must not declare the name itself: a
  // declared name that still raises is a scope bug with a different explanation.
  if (!new RegExp('\\$\\{\\s*' + missing + '\\b').test(source)) return undefined;
  if (new RegExp('\\b(?:const|let|var|function|class)\\s+' + missing + '\\b').test(source)) return undefined;
  const escape = '`\\${' + missing + '}`';
  if (BASH_VARIABLES.has(missing)) {
    return '`${' + missing + '}` is a bash variable, and a template literal is JavaScript: the'
      + ' expression read the JavaScript binding `' + missing + '`, which does not exist. Escape'
      + ' the dollar — ' + escape + ' — so the shell expands it.';
  }
  // A name the program never declares, read as an expression inside a template. The template is
  // almost always a shell command, so the reading is the same one — but it is stated as a
  // conditional, because the text alone cannot prove where that template is finally sent.
  return '`${' + missing + '}` is read as a JavaScript expression, and this program never defines `'
    + missing + '`. If that template literal is a shell command, the variable belongs to the shell:'
    + ' escape the dollar — ' + escape + ' — so the shell expands it instead of JavaScript.';
}

/**
 * Explain a call on `tools.<name>` that is not a function, when the tool really exists.
 *
 * A PTC retained environment shares one scope across programs, so a program that binds
 * `const tools = [...]` leaves that binding in place for every program after it: the runtime's
 * tool object becomes unreachable and the failure surfaces as a TypeError far from the line
 * that caused it. Only a registered tool name proves this reading — an unknown name fails the
 * same way with nothing shadowed — so the caller supplies the registry lookup.
 * @param {string} text - the failure message.
 * @param {(name: string) => boolean} [isRegistered] - whether the runtime knows that tool.
 * @returns {string | undefined} model-facing guidance.
 */
export function shadowedToolsHint(text, isRegistered) {
  const missing = /tools\.([A-Za-z_$][\w$]*) is not a function/.exec(String(text))?.[1];
  if (missing === undefined || isRegistered?.(missing) !== true) return undefined;
  return '`tools` in this session no longer refers to the tool object: a PTC environment keeps its scope'
    + ' between programs, so an earlier program that bound `tools` itself (for example'
    + ' `const tools = [...]` to describe a request) left that binding in place for every program after it.'
    + ' `' + missing + '` is a registered tool, so the call is valid — rename that variable in the program'
    + ' that declares it, and release the environment when you need `tools` back.';
}

/**
 * Explain a job id this session does not know.
 *
 * Jobs live in the session that created them, so an id carried over from an earlier session (or
 * from a transcript shown to the model) resolves to nothing. The id is not a typo the plugin can
 * repair: only a listing says what is live now.
 * @param {string} text - the failure message.
 * @param {string} [name] - the tool that was called.
 * @returns {string | undefined} model-facing guidance.
 */
export function unknownJobHint(text, name) {
  const missing = /unknown job ([\w.:-]+)/.exec(String(text))?.[1];
  if (missing === undefined) return undefined;
  if (name !== undefined && !/^job_/.test(name)) return undefined;
  return '`' + missing + '` is not a job this session knows. Jobs belong to the session that started them,'
    + ' so an id from an earlier session (or from a transcript) cannot be polled. Call `job_list` for the'
    + ' ids that are live now; a finished job reports its output once and is then gone.';
}

/**
 * Explain a query list that exceeds a tool's configured per-call cap.
 *
 * Some tools enforce the query count outside their JSON schema, and truncating the list
 * would silently drop searches. The rejection names the cap; the advice is to split the
 * list.
 * @param {string} text - the failure message.
 * @returns {string | undefined}
 */
function queryLimitHint(text) {
  const capped = /^(?:invalid arguments:\s*)?queries must contain at most (\d+) quer(?:y|ies)/.exec(text);
  if (capped === null) return undefined;
  return 'The `queries` list is limited to ' + capped[1] + ' per call. Split the list into calls of at most '
    + capped[1] + ' queries and merge their results; dropping extras would silently lose searches.';
}

/**
 * Where a program puts a string immediately before a template literal.
 *
 * A quoted string or another template literal used as a tag is valid JavaScript, so
 * the parse pre-flight accepts it; when a template literal ended at an unescaped
 * backtick, the next template starts there and the runtime calls the first string.
 * The resulting `TypeError` quotes the whole string instead of naming the mistake, so
 * the program text is the only place where the boundary is still visible.
 * @param {string} code - the program source.
 * @returns {{ line: number, column: number, kind: 'string' | 'template' } | undefined}
 */
function adjacentTemplateTag(code) {
  const tokens = tokenize(code);
  for (let index = 1; index < tokens.length; index += 1) {
    const tag = tokens[index - 1];
    const template = tokens[index];
    if (template.kind !== 'template' || (tag.kind !== 'template' && tag.kind !== 'string')) continue;
    const before = code.slice(0, template.start);
    return {
      line: before.split('\n').length,
      column: template.start - before.lastIndexOf('\n'),
      kind: tag.kind,
    };
  }
  return undefined;
}

/**
 * Explain an MCP result read as if it were its unwrapped payload.
 *
 * A nested MCP call returns `{ content, structuredContent }`, while `inspect` prints the
 * structured payload directly — so a program that saw the printed value may read a field
 * straight off the result and hit undefined. Only a variable assigned from an MCP tool
 * is considered, and only an access outside the envelope's own fields.
 * @param {string} text - the failure message.
 * @param {string} source - the program text.
 * @returns {string | undefined}
 */
function mcpEnvelopeHint(text, source) {
  if (!/Cannot read properties of undefined \(reading '[^']+'\)/.test(text)) return undefined;
  for (const match of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?tools\.mcp__[\w$]+\s*\(/g)) {
    const name = match[1];
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const access = new RegExp('\\b' + escaped + '\\.(?!content\\b|structuredContent\\b|isError\\b|_meta\\b)([A-Za-z_$][\\w$]*)').exec(source);
    if (access === null) continue;
    return `\`${name}\` is the result object of an MCP tool call, so \`${name}.${access[1]}\` is undefined:`
      + ` the payload is under \`${name}.structuredContent\` (text blocks under \`${name}.content\`).`
      + ' \`inspect\` shows the structured payload directly and makes the value look unwrapped —'
      + ` read \`${name}.structuredContent.${access[1]}\`.`;
  }
  return undefined;
}
/**
 * Explain JSON.parse receiving markup from a web fetch.
 *
 * A fetch can return an HTML error or login page even for an API-looking URL; the
 * body kind and status code are on the fetch result, not in the JSON.parse message.
 * Only a program that parses a body is considered.
 * @param {string} text - the failure message.
 * @param {string} source - the program text.
 * @returns {string | undefined}
 */
function htmlJsonHint(text, source) {
  if (!/Unexpected token '<'|Unexpected token < in JSON at position/.test(text)) return undefined;
  if (!/JSON\.parse/.test(source)) return undefined;
  const head = '`JSON.parse` received HTML or other `<`-prefixed markup, not JSON.';
  if (/\btools\.web_fetch\b/.test(source)) {
    return head
      + ' In a PTC program `web_fetch` returns the raw result (`statusCode`, `body.kind`, `body.content`),'
      + ' so check `statusCode` and `body.kind` before parsing. An HTML error page is not JSON even when the URL'
      + ' looks like an API endpoint.';
  }
  return head + ' Inspect where the string came from before parsing it as JSON.';
}

/**
 * Explain a JSON.parse failure whose input contains the replacement character.
 *
 * A command result keeps only the tail of each stream once output exceeds the cap, so
 * `cat` of a large file can begin mid-document; a cut UTF-8 sequence shows up as U+FFFD.
 * The same character can also mean the program decoded binary bytes as text. The note
 * separates those cases by where the string came from.
 * @param {string} text - the failure message.
 * @param {string} source - the program text.
 * @returns {string | undefined}
 */
function invalidJsonTextHint(text, source) {
  if (!/Unexpected token '\uFFFD'|Unexpected token \uFFFD in JSON/.test(text)) return undefined;
  if (!/JSON\.parse/.test(source)) return undefined;
  const marker = 'the replacement character (U+FFFD)';
  if (/\.(?:stdout|stderr)\.text\b/.test(source)) {
    return '`JSON.parse` received command output, not the full file. A command result keeps only the tail'
      + ' of each stream once its output exceeds the cap, and a cut multi-byte character shows as '
      + marker + ', so `cat` of a large JSON file can start mid-document. Parse the file itself'
      + ' instead: `const fs = await import("node:fs/promises"); const d = JSON.parse(await fs.readFile(path, "utf8"))`.';
  }
  return '`JSON.parse` received text containing ' + marker + ', which marks invalid UTF-8 or a'
    + ' byte sequence cut mid-character. The string is not valid JSON text: binary data needs its'
    + ' own reader, and a document cut short must be read from its source rather than a truncated slice.';
}

/**
 * Explain V8's rejection of an inline regex flag.
 *
 * JavaScript has no inline-flag syntax. The "Invalid group" message names neither the
 * construct nor where the flags belong, so name both when the program contains that shape.
 * @param {string} text - the failure message.
 * @param {string} source - the program text.
 * @returns {string | undefined}
 */
function inlineRegexFlagHint(text, source) {
  if (!/Invalid regular expression: .*Invalid group/.test(text)) return undefined;
  const flags = /\(\?([a-z-]+)[):]/.exec(source);
  if (flags === null) return undefined;
  return 'JavaScript regex syntax has no inline flags: `(?' + flags[1] + ')` inside a pattern is rejected'
    + ' as `Invalid group`. Move the flag out of the pattern — after the closing slash (`/pattern/i`) for'
    + ' a literal, or into the second argument of `new RegExp(pattern, "i")` for a built pattern.';
}

/**
 * Explain a sandbox escalation refusal that names the call’s own argument shape.
 *
 * Only explicit argument-shape refusals match. Approval cancellations or unavailable
 * approval channels are not call-shape mistakes, and nothing here implies that a wider
 * request will be approved — DSH’s own approval remains the only path for that.
 * @param {string} text - the failure message.
 * @returns {string | undefined}
 */
function escalationHint(text) {
  if (/^(?:invalid escalation: sandbox_permissions requires a justification|invalid escalation: justification is only valid together with sandbox_permissions|invalid justification: expected a non-empty sentence)/.test(text)) {
    return 'A sandbox escalation needs `sandbox_permissions` and a non-blank `justification` together, and a genuinely wider request still goes through DSH\'s own approval. If this call does not need a wider mode, omit both fields; otherwise send the pair with a real reason.';
  }
  if (/^sandbox_permissions and justification are not available in this composition/.test(text)) {
    return 'This tool composition does not offer `sandbox_permissions` or `justification`; omit both fields. A real widening request still goes through DSH\'s own approval only where the tool advertises it.';
  }
  if (/^(?:sandbox escalation to "[^"]+" is not strictly wider|unsupported sandbox escalation from "[^"]+" to "[^"]+")/.test(text)) {
    return 'The requested sandbox mode cannot widen this call\'s standing mode, so DSH refuses it. If the call can run under the current mode, omit `sandbox_permissions` and `justification`; a genuinely wider request still goes through DSH\'s own approval.';
  }
  return undefined;
}

/**
 * Explain a PTC binding rejection when the argument is missing or not lossless JSON.
 *
 * The rejection is the same for an omitted argument, an explicit `undefined`, and an
 * object containing `undefined` at any depth. The advice states both conditions; it never
 * claims a compatibility prelude ran, because installation of that compatibility layer is
 * separate and only covers the formats it supports.
 * @param {string} text - the failure message.
 * @returns {string | undefined}
 */
function noArgsHint(text) {
  if (!/^binding arguments must be lossless JSON\b/.test(text)) return undefined;
  return 'A PTC binding call passed no argument or `undefined` (or an object holding `undefined`), which has no lossless JSON snapshot. If the argument was omitted, pass `{}` explicitly, and make sure no value inside the object is `undefined`.';
}

/**
 * Whether the failure itself is the script parser rejecting a static import/export, not
 * another exception that happens to quote that sentence. A real scoped-REPL failure keeps
 * the parser's location/caret stack and a `SyntaxError:` heading, so the stack form is
 * accepted only when its first line itself is the parser's `filename:line`; direct one-line
 * failures are accepted as well.
 * @param {string} firstLine - the first line of the failure detail.
 * @param {string} evidence - the failure evidence without logs or stack frames.
 * @returns {boolean}
 */
function staticImportFailure(firstLine, evidence) {
  return /^(?:SyntaxError:\s*)?'import' and 'export' may appear only with 'sourceType: module'(?=\s|$)/.test(firstLine)
    || (/^[^\n]+:\d+$/.test(firstLine)
      && /\n\nSyntaxError: 'import' and 'export' may appear only with 'sourceType: module'(?=\s|$)/.test(evidence));
}

/**
 * The one suggestion a failed call earns from its own message.
 *
 * Each shape is a mistake the message states plainly and a correction the model cannot read
 * out of it. At most one suggestion is returned: the first shape that matches is the
 * shortest, most specific reading of the failure. Nothing is rewritten or executed.
 * @param {{ text: string, program?: string, name?: string, isToolRegistered?: (name: string) => boolean, allowEscalation?: boolean }} failure
 *   what the call reported, plus whether escalation advice is enabled for this call.
 * @returns {{ category: 'arguments' | 'anchor' | 'usage', message: string } | undefined}
 */
export function hintForFailure({ text, program, name, isToolRegistered, allowEscalation = false }) {
  const parts = failureParts(text);
  const message = parts.evidence;
  // Parsing and tokenizing scale with program size; an oversized program contributes no
  // program-shaped hint, so the text-only shapes can still be checked cheaply.
  const source = typeof program === 'string' && Buffer.byteLength(program, 'utf8') <= MAX_PROGRAM_BYTES
    ? program
    : undefined;
  const firstLine = parts.firstLine;
  // The two envelopes that cover a real schema or binding refusal can precede a hint's
  // own wording. Strip only those known wrappers, never arbitrary quoted text.
  const statement = firstLine.replace(/^ToolCallError:\s*/, '').replace(/^invalid arguments:\s*/, '');
  const directJsonFailure = /^(?:SyntaxError\b|Unexpected token\b)/.test(firstLine);
  if (allowEscalation && !(name === 'run_code' && parts.directToolCall)) {
    const escalation = escalationHint(statement);
    if (escalation !== undefined) return { category: 'usage', message: escalation };
  }
  if (name === undefined || name === 'run_code') {
    const noArgs = noArgsHint(statement);
    if (noArgs !== undefined) return { category: 'usage', message: noArgs };
  }
  const job = unknownJobHint(message, name);
  if (job !== undefined) return { category: 'usage', message: job };
  if (name !== 'run_code') {
    const queryLimit = queryLimitHint(statement);
    if (queryLimit !== undefined) return { category: 'arguments', message: queryLimit };
  }
  if (isToolRegistered !== undefined
    && /^(?:TypeError:\s*)?tools\.[A-Za-z_$][\w$]* is not a function\b/.test(firstLine)) {
    const shadowed = shadowedToolsHint(message, isToolRegistered);
    if (shadowed !== undefined) return { category: 'usage', message: shadowed };
  }
  if (name === undefined || name === 'grep') {
    if (/grep pattern rejected by ripgrep/.test(firstLine)) return { category: 'usage', message: regexHint(message) };
    if (/the literal "\\n" is not allowed in a regex/.test(firstLine)) {
      // ripgrep’s own advice is to enable --multiline, which this tool’s schema has no
      // flag for: the model would have to guess at a way to satisfy it. Say what is true
      // of the grep tool instead of repeating the rg message.
      return { category: 'usage', message: 'The `grep` tool runs ripgrep without multiline mode and exposes no flag to enable it, so a pattern'
        + ' containing \`\\n\` cannot match across lines here. Search one line at a time, or run \`rg -U\` through'
        + ' `bash` when a match really spans lines.' };
    }
  }
  if (source !== undefined && /^(?:SyntaxError\b.*)?Invalid regular expression:/.test(firstLine)) {
    const inlineFlags = inlineRegexFlagHint(message, source);
    if (inlineFlags !== undefined) return { category: 'usage', message: inlineFlags };
  }
  if (source !== undefined
    && /^(?:TypeError:\s*)?Cannot read properties of undefined \(reading '(?:text|stdout|stderr)'\)/.test(firstLine)
    && /\.stdout\.text|\.stderr\.text/.test(source)) {
    // Only a foreground result carries stdout and stderr; a background launch or a rejected
    // call does not, and `.stdout.text` then reads through undefined.
    return { category: 'usage', message: 'A result carries `stdout` and `stderr` only when its `kind` is'
      + ' `foreground`. Check `result.kind` first (or pass `run_in_background: false`) before'
      + ' reading `.stdout.text`.' };
  }
  if (source !== undefined
    && /^(?:TypeError:\s*)?Cannot read properties of undefined \(reading '[^']+'\)/.test(firstLine)) {
    const envelope = mcpEnvelopeHint(message, source);
    if (envelope !== undefined) return { category: 'usage', message: envelope };
  }
  const htmlJson = source === undefined || !directJsonFailure ? undefined : htmlJsonHint(message, source);
  if (htmlJson !== undefined) return { category: 'usage', message: htmlJson };
  const invalidJson = source === undefined || !directJsonFailure ? undefined : invalidJsonTextHint(message, source);
  if (invalidJson !== undefined) return { category: 'usage', message: invalidJson };
  if (source !== undefined && /^SyntaxError\b/.test(firstLine) && /JSON/.test(message)
    && /JSON\.parse/.test(source) && /tools\.read\b/.test(source)) {
    // Either read cap can cut a JSON document: the per-line cap leaves an unterminated
    // string, and the per-call byte cap leaves a syntax error at the end of the window.
    return { category: 'usage', message: '`JSON.parse` received a `read` result. `read` caps each line at 2000 characters and each call at'
      + ' about 50 KB by default, so JSON assembled from its `lines` can be a partial window even when no'
      + ' line is long; `totalLines` still reports the whole file. Read the file through `bash` (`jq` or'
      + ' a short script) instead of rebuilding JSON from `read` lines.' };
  }
  if (source !== undefined && /^ReferenceError\b/.test(firstLine)) {
    const bash = bashVariableHint(message, source);
    if (bash !== undefined) return { category: 'usage', message: bash };
  }
  if (source !== undefined && /^ToolCallError\b/.test(firstLine) && /Promise\.all\s*\(/.test(source)) {
    // `Promise.all` rejects with the first failure and drops the values the other calls
    // already produced; the batch is not cancelled, so those results were cheap to lose but
    // are gone. Only the program text and the failure identify this shape.
    return { category: 'usage', message: '`Promise.all` rejects as soon as one of its calls fails, so the calls that'
      + ' already succeeded are discarded with it. Use `Promise.allSettled` (or a `.catch` per'
      + ' call) when a failure is optional.' };
  }
  if (source !== undefined
    && (name === undefined || name === 'run_code')
    && staticImportFailure(firstLine, message)) {
    // A PTC program is evaluated as a script, where a static import is not a statement that
    // can appear at all; the dynamic form is an expression and works.
    return { category: 'usage', message: 'A PTC program is evaluated as a script, so a static `import` cannot appear in it.'
      + ' Use the dynamic form, `const mod = await import("node:fs")`, or a tool call instead.' };
  }
  if (source !== undefined && /^TypeError\b/.test(firstLine) && /TypeError: "[\s\S]*" is not a function/.test(message)) {
    const tag = adjacentTemplateTag(source);
    if (tag !== undefined) {
      return { category: 'usage', message: '`TypeError: "<…>" is not a function` means JavaScript called a string, and the quoted text is'
        + ' that string. Here ' + (tag.kind === 'template' ? 'two template literals' : 'a quoted string and a template literal')
        + ' sit next to each other at line ' + tag.line + ', column ' + tag.column + ', which parses as a tagged template:'
        + ' a template literal ends at an unescaped backtick and the next one becomes its template, so the first string'
        + ' is used as the tag. Escape each backtick that belongs to the text — or build that content without a'
        + ' template literal — and send the program again.' };
    }
  }
  if (name === 'apply_patch') {
    // The rejection quotes only the hunk’s first old line, so that line can exist in the file
    // while a later old line differs. The markers are the whole correction: one prefix char per
    // hunk line, and a file line starting with '-' needs a second dash to be removed.
    const hunk = /hunk at patch line \d+ \((oldLines|context)\) does not match/.exec(message);
    if (hunk !== null) {
      const normalized = 'leading/trailing whitespace and some Unicode dash/quote/space variants are normalized';
      return hunk[1] === 'context'
        ? { category: 'usage', message: '`apply_patch` rejected the whole patch before changing anything: the `@@` context text is matched as one file line (' + normalized
          + '). The text after `does not match —` is that context line; re-read the target and copy it.' }
        : { category: 'usage', message: '`apply_patch` rejected the whole patch before changing anything: the hunk\'s old side must appear as one'
          + ' contiguous block. Each hunk line starts with a marker (` ` context, `-` removal, `+` addition); the rest is literal.'
          + ' The text after `does not match —` is only the hunk\'s'
          + ' first old line, so a later line can differ. Re-read and copy the target\'s lines: a file line starting with `-` is'
          + ' `-- …` as a removal and ` - …` as context.' };
    }
  }
  if (name === 'edit' && /old_string matched \d+ times/.test(message)) {
    // The anchor is real but not unique. Which occurrence was meant cannot be recovered from
    // the call, so the advice names the two ways to make it unambiguous — never a rewrite.
    const times = /old_string matched (\d+) times/.exec(message)?.[1];
    return { category: 'anchor', message: '`old_string` appears ' + (times ?? 'more than once') + ' times in that file, so the edit cannot say which one it'
      + ' meant. Include the surrounding lines so the anchor is unique, or pass `replace_all: true` if'
      + ' every occurrence should change.' };
  }
  if (name === 'read' && /binary file|invalid UTF-8/.test(message)) {
    // The reader renders text only, so naming the byte-level alternatives shortens the next
    // attempt without pretending the content was readable. The reader refuses two shapes: a
    // file its sniff calls binary, and bytes that do not decode as UTF-8.
    return { category: 'usage', message: '`read` renders text, so binary content is refused rather than decoded. Inspect it through `bash`: `file` for the type, `xxd` or `od` for the bytes, `strings` for the printable runs.' };
  }
  return undefined;
}
