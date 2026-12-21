import { tokenize } from './syntax.js';

/**
 * Model-facing guidance for the failures that arrive as a message, not as a call.
 *
 * Every function here is pure: it reads the failure text and, when the shape needs it, the
 * program the model sent, and returns the sentence that shortens the next attempt. Nothing
 * is rewritten from this module — a note is what a repair could not be.
 */

/**
 * Join the text blocks of a tool result, for pattern reading only.
 * @param {unknown} content - a result's content blocks.
 * @returns {string}
 */
export function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n');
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
 * Warn that a program bound `tools` itself.
 *
 * The binding is not local to the program: it persists in the environment and shadows the
 * runtime's tool object, which turns every later call into `tools.x is not a function`. The
 * note is attached while the program still works, because after the next program runs the
 * cause is several messages away from the symptom.
 * @returns {string} model-facing warning.
 */
export function declaresToolsHint() {
  return 'This program binds `tools` itself. A PTC environment keeps its scope between programs, so that'
    + ' binding stays in place and replaces the tool object for every later program in this session.'
    + ' Name it something else (for example `toolSpecs`) unless you mean to shadow `tools` for good.';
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
 * Some tools enforce the query count outside their JSON schema, so no pre-flight repair
 * can learn the cap, and truncating the list would silently drop searches. The rejection
 * names the cap; the note tells the caller to split the list.
 * @param {string} text - the failure message.
 * @returns {string | undefined}
 */
function queryLimitHint(text) {
  const capped = /queries must contain at most (\d+) quer(?:y|ies)/.exec(text);
  if (capped === null) return undefined;
  return 'The `queries` list is limited to ' + capped[1] + ' per call, so this call did not run.'
    + ' Split the list into calls of at most ' + capped[1] + ' queries and merge their results;'
    + ' dropping the extra entries here would silently lose searches.';
}

/**
 * Explain the memory MCP server rejecting a call for its missing `content` field.
 *
 * The server takes the fact under `content`; callers sometimes send the same string
 * as `text`. The pre-flight alias repair handles that when the tool definition is
 * available, but if the server's validation still reaches the model, the missing
 * field is the only thing its message names; name the alias the model may have used.
 * @param {string} text - the failure message.
 * @param {string} [name] - the tool that was called.
 * @returns {string | undefined}
 */
function memoryContentHint(text, name) {
  // Older sessions used the unsuffixed name. Only recommend the current tool.
  const missing = /validation error for (memory_write(?:_team)?)Arguments\s+content\s+Field required\b/.exec(text);
  if (missing === null) return undefined;
  // run_code can report a nested tool failure; direct calls must match the validator.
  const called = name?.replace(/^mcp__[\w.-]+?__/, '');
  if (name !== 'run_code' && called !== undefined && called !== missing[1]) return undefined;
  const tool = /Error executing tool (\S+):/.exec(text)?.[1];
  if (tool !== undefined && tool !== missing[1]) return undefined;
  return 'The `memory_write_team` tool requires its value in `content`; `text` is not a declared field.';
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
      + ' of each stream once its output exceeds the cap — the rendered result says'
      + ' `[output truncated; full output: <path>]` — and a cut multi-byte character shows as '
      + marker + ', so `cat` of a large JSON file can start mid-document. Parse the file itself'
      + ' instead: `const fs = await import("node:fs/promises"); const d = JSON.parse(await fs.readFile(path, "utf8"))`;'
      + ' or run a script that reads and parses the file and prints only the part you need.';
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
 * The notes a failed call earns from its own message.
 *
 * Each shape is a mistake the message states plainly and a correction the model cannot read
 * out of it: a Rust-regex rejection, a JavaScript regex inline flag, a `.stdout.text` on a
 * result that has none, a `read` result assembled into a capped JSON window, a query list over
 * a tool's per-call cap, a `memory_write_team` argument missing its `content` field, a bash variable
 * read as JavaScript, JSON.parse input containing U+FFFD from truncated command output or
 * binary text, a `Promise.all` that dropped the batch, a static
 * `import` in a program evaluated as a script, a rejected `apply_patch` hunk whose quoted preview
 * is only its first old line, and binary content refused by the text reader. Anything else
 * returns an empty list.
 * @param {{ text: string, program?: string, name?: string, isToolRegistered?: (name: string) => boolean }} failure
 *   what the call reported.
 * @returns {string[]} the notes, in order.
 */
export function notesFor({ text, program, name, isToolRegistered }) {
  const notes = [];
  const source = typeof program === 'string' ? program : undefined;
  const job = unknownJobHint(text, name);
  if (job !== undefined) notes.push(job);
  const queryLimit = queryLimitHint(text);
  if (queryLimit !== undefined) notes.push(queryLimit);
  const memoryContent = memoryContentHint(text, name);
  if (memoryContent !== undefined) notes.push(memoryContent);
  if (isToolRegistered !== undefined) {
    const shadowed = shadowedToolsHint(text, isToolRegistered);
    if (shadowed !== undefined) notes.push(shadowed);
  }
  if (/grep pattern rejected by ripgrep/.test(text)) notes.push(regexHint(text));
  if (/the literal "\\n" is not allowed in a regex/.test(text)) {
    // ripgrep's own advice is to enable --multiline, which this tool's schema has no
    // flag for: the model would have to guess at a way to satisfy it. Say what is true
    // of the grep tool instead of repeating the rg message.
    notes.push('The `grep` tool runs ripgrep without multiline mode and exposes no flag to enable it, so a pattern'
      + ' containing \`\\n\` cannot match across lines here. Search one line at a time, or run `rg -U` through'
      + ' `bash` when a match really spans lines.');
  }
  if (source !== undefined) {
    const inlineFlags = inlineRegexFlagHint(text, source);
    if (inlineFlags !== undefined) notes.push(inlineFlags);
  }
  if (source !== undefined
    && /Cannot read properties of undefined \(reading '(?:text|stdout|stderr)'\)/.test(text)
    && /\.stdout\.text|\.stderr\.text/.test(source)) {
    // Only a foreground result carries stdout and stderr; a background launch or a rejected
    // call does not, and `.stdout.text` then reads through undefined.
    notes.push('A result carries `stdout` and `stderr` only when its `kind` is'
      + ' `foreground`. Check `result.kind` first (or pass `run_in_background: false`) before'
      + ' reading `.stdout.text`.');
  }
  if (source !== undefined) {
    const envelope = mcpEnvelopeHint(text, source);
    if (envelope !== undefined) notes.push(envelope);
  }
  const htmlJson = source === undefined ? undefined : htmlJsonHint(text, source);
  if (htmlJson !== undefined) notes.push(htmlJson);
  const invalidJson = source === undefined ? undefined : invalidJsonTextHint(text, source);
  if (invalidJson !== undefined) notes.push(invalidJson);
  if (source !== undefined && htmlJson === undefined && invalidJson === undefined && /SyntaxError/.test(text) && /JSON/.test(text)
    && /JSON\.parse/.test(source) && /tools\.read\b/.test(source)) {
    // Either read cap can cut a JSON document: the per-line cap leaves an unterminated
    // string, and the per-call byte cap leaves a syntax error at the end of the window.
    notes.push('`JSON.parse` received a `read` result. `read` caps each line at 2000 characters and each call at'
      + ' about 50 KB by default, so JSON assembled from its `lines` can be a partial window even when no'
      + ' line is long; `totalLines` still reports the whole file. Read the file through `bash` (`jq` or'
      + ' a short script) instead of rebuilding JSON from `read` lines.');
  }
  if (source !== undefined) {
    const bash = bashVariableHint(text, source);
    if (bash !== undefined) notes.push(bash);
  }
  if (source !== undefined && /ToolCallError/.test(text) && /Promise\.all\s*\(/.test(source)) {
    // `Promise.all` rejects with the first failure and drops the values the other calls
    // already produced; the batch is not cancelled, so those results were cheap to lose but
    // are gone. Only the program text and the failure identify this shape.
    notes.push('`Promise.all` rejects as soon as one of its calls fails, so the calls that'
      + ' already succeeded are discarded with it. Use `Promise.allSettled` (or a `.catch` per'
      + ' call) when a failure is optional.');
  }
  if (source !== undefined && /'import' and 'export' may appear only with 'sourceType: module'/.test(text)) {
    // A PTC program is evaluated as a script, where a static import is not a statement that
    // can appear at all; the dynamic form is an expression and works.
    notes.push('A PTC program is evaluated as a script, so a static `import` cannot appear in it.'
      + ' Use the dynamic form, `const mod = await import("node:fs")`, or a tool call instead.');
  }
  if (source !== undefined && /TypeError: "[\s\S]*" is not a function/.test(text)) {
    const tag = adjacentTemplateTag(source);
    if (tag !== undefined) {
      notes.push('`TypeError: "<…>" is not a function` means JavaScript called a string, and the quoted text is'
        + ' that string. Here ' + (tag.kind === 'template' ? 'two template literals' : 'a quoted string and a template literal')
        + ' sit next to each other at line ' + tag.line + ', column ' + tag.column + ', which parses as a tagged template:'
        + ' a template literal ends at an unescaped backtick and the next one becomes its template, so the first string'
        + ' is used as the tag. Escape each backtick that belongs to the text — or build that content without a'
        + ' template literal — and send the program again.');
    }
  }
  if (name === 'apply_patch') {
    // The rejection quotes only the hunk's first old line, so that line can exist in the file
    // while a later old line differs. The markers are the whole correction: one prefix char per
    // hunk line, and a file line starting with '-' needs a second dash to be removed.
    const hunk = /hunk at patch line \d+ \((oldLines|context)\) does not match/.exec(text);
    if (hunk !== null) {
      const normalized = 'leading/trailing whitespace and some Unicode dash/quote/space variants are normalized';
      notes.push(hunk[1] === 'context'
        ? '`apply_patch` rejected the whole patch before changing anything: the `@@` context text is matched as one file line (' + normalized
          + '). The text after `does not match —` is that context line; re-read the target and copy it.'
        : '`apply_patch` rejected the whole patch before changing anything: the hunk\'s old side must appear in the file as one'
          + ' contiguous block. Each hunk line\'s first character is a marker (` ` context, `-` removal, `+` addition), and the'
          + ' text after it is matched literally — ' + normalized + '. The text after `does not match —` is only the hunk\'s'
          + ' first old line, so it can exist in the file while a later line differs. Re-read the target and copy its lines: a'
          + ' file line that itself starts with `-` is `-- …` as a removal and ` - …` as context.');
    }
  }
  if (name === 'edit' && /old_string matched \d+ times/.test(text)) {
    // The anchor is real but not unique. Which occurrence was meant cannot be recovered from
    // the call, so the note names the two ways to make it unambiguous — never a rewrite.
    const times = /old_string matched (\d+) times/.exec(text)?.[1];
    notes.push('`old_string` appears ' + (times ?? 'more than once') + ' times in that file, so the edit cannot say which one it'
      + ' meant. Include the surrounding lines so the anchor is unique, or pass `replace_all: true` if'
      + ' every occurrence should change.');
  }
  if (name === 'read' && /binary file|invalid UTF-8/.test(text)) {
    // The reader renders text only, so naming the byte-level alternatives shortens the next
    // attempt without pretending the content was readable. The reader refuses two shapes: a
    // file its sniff calls binary, and bytes that do not decode as UTF-8.
    notes.push('`read` renders text, so binary content is refused rather than decoded. Inspect it through `bash`: `file` for the type, `xxd` or `od` for the bytes, `strings` for the printable runs.');
  }
  return notes;
}
