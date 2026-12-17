/*!
 * Verbatim copy of dsh-ptc-noargs 0.2.1 lib/prelude.js —
 * https://github.com/TLEWA/dsh-ptc-noargs (MIT, Copyright (c) 2026 TLEWA).
 * Kept byte-for-byte on purpose: the prelude texts, the marker, and the
 * idempotence handles are load-bearing; local edits would drift away from a
 * shape already validated against both PTC program formats.
 * See THIRD_PARTY_NOTICES.md.
 */
import { tokenize } from './syntax.js';

/**
 * Preludes injected at the start of a TypeScript PTC program.
 *
 * PTC snapshots every binding call's arguments as lossless JSON before it hands
 * the call to the host. A call with no argument (or an explicit undefined) has no
 * such snapshot, so the worker rejects it with "binding arguments must be
 * lossless JSON" before the host ever sees it. Both preludes clone the tools
 * namespace and fill an omitted/undefined first argument with {} - the arguments
 * object every PTC binding expects - without touching the runtime.
 *
 * Two program formats need two shapes:
 *
 * - function-body (DSH <= 0.2.2-rc.x, and alpha with executionMode per-call):
 *   the program is the body of a function, so a bare assignment to the tools
 *   global is allowed. PRELUDE keeps that original shape unchanged.
 * - scoped-repl (DSH 0.2.3-alpha.x default): the program is evaluated inside a
 *   retained context where the runtime reinstalls a FRESH, non-writable tools
 *   namespace before every program (dsh-ptc-runtime-node/src/process.ts:185).
 *   A bare assignment throws "Cannot redefine property: tools" and a top-level
 *   declaration collides with the carried binding, so the scoped prelude
 *   redefines the global with Object.defineProperty and declares nothing at the
 *   top level.
 */
export const PRELUDE_MARKER = '/* dsh-ptc-noargs */';

export const PRELUDE = "/* dsh-ptc-noargs */ tools=(()=>{const s=tools,w={__proto__:null};if(s)for(const k in s){const v=s[k];w[k]=typeof v===\"function\"?(...a)=>{if(a.length===0||a[0]===undefined)a[0]={};return v.apply(s, a)}:v}return w})();\n";

/**
 * Scoped REPL prelude. One statement, no top-level declaration, never throws.
 *
 * - It runs as a user program, so the scoped REPL's declaration scanner must see
 *   nothing to carry into later programs; the whole wrap lives inside an arrow.
 * - It reads the current namespace from globalThis and reinstalls the wrapper
 *   with Object.defineProperty, because the runtime defines tools as a
 *   non-writable (configurable) data property and strict-mode assignment throws.
 * - No identifier is resolved outside try/catch. A program that declares its own
 *   globalThis (or Object, or tools) shadows the prelude's reference into the
 *   temporal dead zone; that reference now lives inside the try, so such a program
 *   still compiles and runs instead of failing before its first statement.
 * - To keep normalizing even then, the prelude keeps a self-registered handle:
 *   whichever run first (the environment initializer, or any unshadowed program)
 *   stores the global object on __ptcNoargsGlobal, and a shadowed run reads the
 *   global object back from it. The handle is a plain, configurable global, never
 *   a top-level declaration, so nothing is carried into later programs.
 * - The wrapper carries a non-enumerable __ptcNoargs marker, so re-running the
 *   prelude (or an environment initializer that already wrapped tools) is a
 *   no-op instead of a second layer.
 * - try/catch is mandatory: a throw here would fail the whole program, and the
 *   same text is also registered as an environment initializer, where a throw
 *   discards the retained environment.
 * - No newline follows: user code keeps its original line numbers.
 */
export const SCOPED_REPL_PRELUDE = '/* dsh-ptc-noargs */ (()=>{try{let g;try{g=globalThis}catch{}if(g===null||typeof g!=="object")try{g=__ptcNoargsGlobal}catch{}if(g===null||typeof g!=="object")return;try{Object.defineProperty(g,"__ptcNoargsGlobal",{value:g,configurable:true})}catch{}const s=g.tools;if(!s||s.__ptcNoargs)return;const w={__proto__:null};for(const k in s){const v=s[k];w[k]=typeof v==="function"?(...a)=>{if(a.length===0||a[0]===undefined)a[0]={};return v.apply(s,a)}:v}Object.defineProperty(w,"__ptcNoargs",{value:true});Object.defineProperty(g,"tools",{value:w,configurable:true,enumerable:true})}catch{}})();';

/**
 * True when the program's first statement is a static `import` or `export`.
 *
 * Such a program is a module, and the prelude cannot be prepended to it: the import would
 * stop being the first statement and the runtime would reject the whole program with
 * `'import' and 'export' may appear only with 'sourceType: module'` — pointing at the
 * prelude instead of at the line the model wrote. Leading comments are skipped, because a
 * program that opens with a note above its import is just as much a module.
 * @param {string} code - the program source.
 * @returns {boolean}
 */
export function startsWithModuleStatement(code) {
  let rest = String(code);
  for (;;) {
    const trimmed = rest.replace(/^\s+/, '');
    if (trimmed.startsWith('//')) {
      const newline = trimmed.indexOf('\n');
      if (newline < 0) return false;
      rest = trimmed.slice(newline + 1);
      continue;
    }
    if (trimmed.startsWith('/*')) {
      const close = trimmed.indexOf('*/');
      if (close < 0) return false;
      rest = trimmed.slice(close + 2);
      continue;
    }
    return /^(?:import|export)\b/.test(trimmed);
  }
}

/**
 * Whether the program holds a static `import` or `export` anywhere at top level.
 *
 * Only the leading statement used to matter, because the prelude was prepended and broke the
 * module reading at line 1. A later statement fails the same way for the same reason — the
 * transport evaluates a script — and the failure lands on a line the model did not edit last.
 * The token stream makes the check exact: strings, templates and comments are single tokens,
 * so a word at depth zero really is a statement keyword there.
 * @param {string} code - the program source.
 * @returns {boolean}
 */
export function hasModuleStatement(code) {
  const source = String(code);
  const tokens = tokenize(source);
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind === '{' || token.kind === '(' || token.kind === '[') {
      depth += 1;
      continue;
    }
    if (token.kind === '}' || token.kind === ')' || token.kind === ']') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || token.kind !== 'word') continue;
    // A dot before the word makes it a property name (`x.import`), not a statement.
    if (token.start > 0 && source[token.start - 1] === '.') continue;
    const word = source.slice(token.start, token.end);
    if (word !== 'import' && word !== 'export') continue;
    const next = tokens[index + 1];
    const after = next === undefined ? '' : source.slice(next.start, next.end);
    // `import(` and `import.meta` are expressions and run in a script.
    if (word === 'import' && (after === '(' || after === '.')) continue;
    return true;
  }
  return false;
}

/**
 * Program handed to PtcRuntime.registerEnvironmentInitializer.
 *
 * The initializer runs once per retained environment, before its first program,
 * so it covers that first program; later programs get a fresh namespace from the
 * runtime and rely on the per-program prelude again. Registering it is
 * best-effort: the seam exists only on runtimes that also report
 * programFormat === 'scoped-repl'.
 */
export const ENVIRONMENT_INITIALIZER = SCOPED_REPL_PRELUDE;

/**
 * Prefix a TypeScript function-body program with the prelude, unless it was
 * already injected.
 * @param {string} code - TypeScript function-body source.
 * @returns {string} Program source with the normalization prelude.
 */
export function injectPrelude(code) {
	return code.startsWith(PRELUDE_MARKER) ? code : PRELUDE + code;
}

/**
 * Prefix a scoped REPL program with the prelude, unless it was already injected.
 * @param {string} code - TypeScript scoped REPL program source.
 * @returns {string} Program source with the normalization prelude.
 */
export function injectScopedReplPrelude(code) {
	return code.startsWith(PRELUDE_MARKER) ? code : SCOPED_REPL_PRELUDE + code;
}
