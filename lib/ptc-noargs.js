/*!
 * Based on dsh-ptc-noargs 0.2.1 lib/prelude.js —
 * https://github.com/TLEWA/dsh-ptc-noargs (MIT, Copyright (c) 2026 TLEWA).
 * The scoped-repl prelude text, the marker, and the idempotence handles are
 * kept byte-for-byte: they are load-bearing for the scoped-repl format that
 * DSH 0.4 uses. The pre-0.4 function-body prelude is not carried because the
 * plugin targets DSH 0.4 only. See THIRD_PARTY_NOTICES.md.
 */

/**
 * Scoped REPL prelude. One statement, no top-level declaration, never throws.
 *
 * PTC snapshots every binding call's arguments as lossless JSON before it hands
 * the call to the host. A call with no argument (or an explicit undefined) has no
 * such snapshot, so the worker rejects it with "binding arguments must be
 * lossless JSON" before the host ever sees it. The prelude clones the tools
 * namespace and fills an omitted/undefined first argument with {} - the arguments
 * object every PTC binding expects - without touching the runtime.
 *
 * DSH 0.4 evaluates every Node PTC program in `scoped-repl`: the program runs
 * inside a retained context where the runtime reinstalls a FRESH, non-writable
 * tools namespace before every program. A bare assignment throws "Cannot
 * redefine property: tools" and a top-level declaration collides with the
 * carried binding, so the prelude redefines the global with
 * Object.defineProperty and declares nothing at the top level.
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
 * Program handed to PtcRuntime.registerEnvironmentInitializer.
 *
 * The initializer runs once per retained environment, before its first program,
 * so it covers that first program; later programs in the same environment get a
 * fresh namespace from the runtime and are not covered. Registering it is
 * best-effort: the seam exists only on runtimes that also report
 * programFormat === 'scoped-repl'.
 */
export const ENVIRONMENT_INITIALIZER = SCOPED_REPL_PRELUDE;
