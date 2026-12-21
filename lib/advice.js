/**
 * One synchronous, read-only failure diagnosis for `tools/post-execute`.
 *
 * The order is fixed so one failure receives at most one short suggestion:
 * 1. a structured refusal, non-call host failure, or explicit refusal wording passes
 *    through untouched; argument validation gets schema advice unless the failure is
 *    CODE_RUN_FAILED, whose program can still be diagnosed;
 * 2. a failed PTC program is reparsed only for a known TypeScript format, only when it
 *    is small enough to judge, and only when the failure does not already prove the
 *    program ran; an unknown runtime/format gets a generic suggestion only on a strong
 *    host parse marker, never from a runtime `SyntaxError`;
 * 3. path and anchor evidence is read from local disk only for the original
 *    arguments of a known local tool, only after a recognized failure shape, only
 *    inside a reliable workspace root, and never from paths found in error text;
 * 4. message-based usage hints fill the remaining shapes, with tokenizing hints
 *    skipped for oversized programs.
 *
 * Success returns undefined, and nothing here edits the call, the program, the
 * result, or the configuration.
 */

import { diagnoseArguments, hostValidator } from './arguments.js';
import { describeAnchorMiss } from './anchors.js';
import { parseDiagnostic } from './diagnostics.js';
import { failureParts, hintForFailure, textOf } from './hints.js';
import {
  describeMissingRead, describeMissingSearchPath, describeMissingWorkdir,
  describeReadDirectory, describeReadWindow, isWorkspaceRoot, resolveLocalPath,
} from './paths.js';
import { describeSyntaxFailure } from './syntax.js';

const RUN_CODE = 'run_code';
const LOCAL_EVIDENCE_TOOLS = new Set(['read', 'edit', 'grep', 'glob', 'bash']);
const SUPPORTED_FORMATS = new Set(['function-body', 'repl', 'script', 'scoped-repl']);
const MAX_MESSAGE_CHARS = 440;
const MAX_PROGRAM_BYTES = 256 * 1024;

/** Tokens that make a tool's own input validation, not a pre-execution refusal. */
const VALIDATION_TOKENS = new Set([
  'ARG', 'ARGS', 'ARGUMENT', 'ARGUMENTS', 'INVALID', 'SCHEMA', 'VALIDATE', 'VALIDATION', 'VALIDATOR',
]);

/** Runtime wrapper kinds that cannot be a TypeScript parse failure. */
const RUNTIME_FAILURE_KINDS = new Set([
  'timeout', 'abort', 'worker-exit', 'invalid-output', 'output-limit', 'protocol', 'sandbox-unavailable',
]);

/** @param {unknown} value */
function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

/**
 * The structured failure identity a host recorded for this result. DSH stores
 * naming and error code under `error.info`; a thrown error may expose them directly.
 * @param {any} result - the failed result.
 * @returns {{ name: string, code: string } | undefined}
 */
function structuredError(result) {
  const failure = record(result?.error);
  const info = record(failure?.info);
  const name = typeof info?.name === 'string' ? info.name : (typeof failure?.name === 'string' ? failure.name : '');
  const code = typeof info?.code === 'string' ? info.code : (typeof failure?.code === 'string' ? failure.code : '');
  return name === '' && code === '' ? undefined : { name, code };
}

/**
 * Whether the call's signal already aborted it. An unreadable signal fails closed so a
 * cancelled call cannot receive diagnosis, local evidence, or a recovery notice.
 * @param {any} exec - the failed call, direct or child.
 * @returns {boolean}
 */
export function isSignalStopped(exec) {
  try {
    return exec?.signal?.aborted === true;
  } catch {
    return true;
  }
}

/**
 * Split an error name or code into case-insensitive words, so both
 * `HostUnavailableError` and `HOST_UNAVAILABLE` yield HOST and UNAVAILABLE.
 * @param {{ name: string, code: string }} identity - structured error identity.
 * @returns {Set<string>}
 */
function identityTokens(identity) {
  const source = identity.name + ' ' + identity.code;
  return new Set(source
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(token => token.toUpperCase()));
}

/**
 * Whether a structured error identity says the call was refused or not run.
 *
 * Approval/Abort/Cancel, Denied/Deny/Permission, unavailable/unsupported dependencies and
 * explicit non-execution gates are decisive regardless of the message text. A bare
 * REJECTED token is not decisive when the same identity names validation: a third-party
 * validator's "rejected" result remains argument evidence.
 * @param {{ name: string, code: string } | undefined} identity - structured error identity.
 * @returns {boolean}
 */
function isStructuredRefusal(identity) {
  if (identity === undefined) return false;
  const tokens = identityTokens(identity);
  if (tokens.has('APPROVAL') || tokens.has('ABORT') || tokens.has('ABORTED')
    || tokens.has('CANCEL') || tokens.has('CANCELLED') || tokens.has('CANCELED')) return true;
  if (tokens.has('DENIED') || tokens.has('DENY') || tokens.has('PERMISSION')
    || tokens.has('EACCES') || tokens.has('EPERM')) return true;
  if (tokens.has('UNAVAILABLE') || tokens.has('UNSUPPORTED')) return true;
  // Auto review is a pre-execute gate: both its denied and failed outcomes say the body
  // was not executed, even though the failed code has no denied/cancelled token.
  if (tokens.has('AUTO') && tokens.has('REVIEW')) return true;
  if (tokens.has('REJECTED') || tokens.has('REJECT')) {
    for (const token of tokens) if (VALIDATION_TOKENS.has(token)) return false;
    return true;
  }
  return false;
}

/**
 * Whether a structured host identity names a failure outside the call's arguments:
 * tool resolution/composition/output, an unknown outcome, or a host reset. These are
 * not repaired by changing the call's input.
 * @param {{ name: string, code: string } | undefined} identity - structured error identity.
 * @returns {boolean}
 */
function isNonCallHostFailure(identity) {
  if (identity === undefined) return false;
  const tokens = identityTokens(identity);
  if (tokens.has('TOOL') && (tokens.has('OUTPUT') || tokens.has('COMPOSITION'))) return true;
  if (tokens.has('TOOL') && tokens.has('UNKNOWN')) return true;
  if (tokens.has('TOOL') && tokens.has('NOT') && (tokens.has('STARTED') || tokens.has('FOUND'))) return true;
  if (tokens.has('CODE') && tokens.has('RESET')) return true;
  return false;
}

/**
 * Whether a structured identity is a program-run failure. Its program can still be
 * diagnosed, but the outer identity is not evidence about the call's own arguments or
 * local files.
 * @param {{ name: string, code: string } | undefined} identity - structured error identity.
 * @returns {boolean}
 */
function isProgramFailure(identity) {
  if (identity === undefined) return false;
  if (identity.code === 'CODE_RUN_FAILED') return true;
  const tokens = identityTokens(identity);
  return tokens.has('CODE') && tokens.has('RUN') && tokens.has('FAILED');
}

/**
 * Whether structured information already identifies argument validation, a program
 * failure, or a third-party validation class. Text-level refusal wording must not
 * override those identities; generic host/third-party errors still get the refusal
 * guard before schema or path evidence.
 * @param {{ name: string, code: string } | undefined} identity - structured error identity.
 * @returns {boolean}
 */
function hasValidationShape(identity) {
  if (identity === undefined) return false;
  if (identity.code === 'INVALID_ARGS' || isProgramFailure(identity)) return true;
  for (const token of identityTokens(identity)) if (VALIDATION_TOKENS.has(token)) return true;
  return false;
}

/**
 * Bound a message in code points so a cut cannot split a surrogate pair.
 * @param {string} message - model-facing text.
 * @returns {string}
 */
function bounded(message) {
  const chars = Array.from(message);
  return chars.length > MAX_MESSAGE_CHARS ? chars.slice(0, MAX_MESSAGE_CHARS - 1).join('') + '…' : message;
}

/**
 * Wrap one diagnosis after bounding its message.
 * @param {'arguments' | 'syntax' | 'path' | 'anchor' | 'usage'} category - marker category.
 * @param {'suggested' | 'candidate'} action - marker action.
 * @param {string} message - model-facing text.
 */
function diagnostic(category, action, message) {
  // A syntax candidate is already bounded with its "not applied or executed" tail
  // reserved; bounding it again here could cut that safety sentence off.
  if (action === 'candidate') return { category, action, message };
  return { category, action, message: bounded(message) };
}

/**
 * The definition that describes this exact call.
 * @param {any} ctx - the plugin context.
 * @param {any} exec - the intercepted call.
 * @returns {any}
 */
function definitionOf(ctx, exec) {
  try {
    const captured = exec?.definition ?? exec?.schema;
    if (captured !== undefined) return captured;
  } catch {
    return undefined;
  }
  try {
    return ctx?.tools?.get?.(exec?.name, exec?.agent);
  } catch {
    return undefined;
  }
}

/**
 * The local workspace root this call runs in, when the sandbox policy names one.
 * @param {any} ctx - the plugin context.
 * @param {any} exec - the intercepted call.
 * @returns {string | undefined}
 */
function workspaceRoot(ctx, exec) {
  try {
    const policy = ctx?.get?.('sandboxPolicy')?.resolve?.(exec?.agent === undefined ? {} : { session: exec.agent.session });
    return typeof policy?.workspaceRoot === 'string' ? policy.workspaceRoot : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The PTC runtime service, when present.
 * @param {any} ctx - the plugin context.
 * @returns {any}
 */
function runtimeOf(ctx) {
  try {
    return ctx?.get?.('ptcRuntime');
  } catch {
    return undefined;
  }
}

/**
 * Read one runtime field, supporting a getter that arrives as a function.
 * @param {any} runtime - the runtime service.
 * @param {string} key - the field name.
 * @returns {any}
 */
function runtimeValue(runtime, key) {
  if (runtime === undefined || runtime === null) return undefined;
  try {
    const value = runtime[key];
    return typeof value === 'function' ? value.call(runtime) : value;
  } catch {
    return undefined;
  }
}

/**
 * Whether this failure was a structured approval/refusal or a cancellation that must pass
 * through without call-shape advice.
 * @param {{ name: string, code: string } | undefined} identity - structured error identity.
 * @param {string} text - the failure text without the Error envelope.
 * @returns {boolean}
 */
function isInterrupted(identity, text) {
  if (isStructuredRefusal(identity)) return true;
  return isCancellationText(text);
}

/**
 * Whether the failure is the host rejecting the call arguments.
 * @param {{ name: string, code: string } | undefined} identity - structured error identity.
 * @param {string} text - the failure text without the Error envelope.
 * @returns {boolean}
 */
function isArgumentValidationFailure(identity, text) {
  if (identity?.code === 'INVALID_ARGS') return true;
  // A structured refusal has already returned above. When the recorded identity does
  // not name the failure (a generic or third-party tool error), the explicit message
  // shape is still the only argument evidence available.
  return /\binvalid arguments\s*:/.test(text);
}

/**
 * Cancellation/abort wording, constrained so a filename such as `aborted.txt` is not
 * mistaken for a cancellation.
 * @param {string} text - the failure text.
 * @returns {boolean}
 */
function isCancellationText(text) {
  if (/(?:^|\n)\s*(?:tool call\s+)?(?:aborted|cancell?ed)(?![\w./\\-])/i.test(text)) return true;
  if (/(?:^|\n)\s*code run failed \(\s*(?:abort(?:ed)?|cancel(?:led|ed))\s*\)/i.test(text)) return true;
  if (/\b(?:tool call|call|command|operation|program|run|request|execution)\s+(?:was\s+|is\s+)?(?:aborted|cancell?ed)(?![\w./\\-])/i.test(text)) return true;
  return /\b(?:aborted|cancell?ed)\s+(?:before dispatch|by (?:the )?user|while|without)\b/i.test(text);
}

/**
 * Explicit refusal wording usable when the result has no structured identity that already
 * classifies it. It runs before schema and path evidence; a bare filename such as
 * `aborted.txt` does not match.
 * @param {string} text - the failure text.
 * @returns {boolean}
 */
function isExplicitRefusalText(text) {
  if (/(?:permission denied|access denied|operation not permitted|not permitted to|\bEACCES\b|\bEPERM\b)/i.test(text)) return true;
  if (/\bthe user rejected\b/i.test(text)) return true;
  if (/\brequires approval\b|\bno approval (?:channel|service|agent)\b/i.test(text)) return true;
  if (/\bapproval\b[^\n]{0,80}\b(?:cancelled|canceled|rejected|denied|unavailable|required)\b/i.test(text)) return true;
  if (/\bsandbox\b[^\n]{0,60}\bdenied\b/i.test(text)) return true;
  return isCancellationText(text);
}

/**
 * The single stop rule shared by diagnosis and the recovery fallback: a strong refusal
 * or interruption identity wins first, then a non-call host failure, and finally explicit
 * refusal wording unless a real validation identity claims the failure.
 * @param {{ name: string, code: string } | undefined} identity - structured error identity.
 * @param {string} text - failure evidence without the Error envelope or logs.
 * @returns {boolean}
 */
function isStopFailure(identity, text) {
  if (isInterrupted(identity, text)) return true;
  if (isNonCallHostFailure(identity)) return true;
  return !hasValidationShape(identity) && isExplicitRefusalText(text);
}

/**
 * Whether a failed call must pass through without advice or a recovery hint. This is the
 * same stop rule diagnosis uses, and it checks an aborted signal before reading the result.
 * @param {any} result - the failed result.
 * @param {any} exec - the failed call, direct or child.
 * @returns {boolean}
 */
export function isStructuredStop(result, exec) {
  try {
    if (isSignalStopped(exec)) return true;
    const rawContent = textOf(result?.content);
    const rawMessage = typeof result?.error?.message === 'string' ? result.error.message : '';
    const rawText = rawContent !== '' ? rawContent : rawMessage;
    return isStopFailure(structuredError(result), failureParts(rawText.replace(/^Error:\s*/, '')).evidence);
  } catch {
    return true;
  }
}

/**
 * Strong host markers for a TypeScript program parse failure. Weak wording such as
 * `Unexpected` or a `SyntaxError` from JSON.parse is not enough when the runtime did not
 * name TypeScript and a supported format, because those can describe a runtime exception.
 * @param {string} text - the failure text.
 * @returns {boolean}
 */
function hasStrongParseSignal(text) {
  return /code run failed \(\s*syntax error\s*\)|ERR_INVALID_TYPESCRIPT_SYNTAX/.test(text);
}

/**
 * Whether the failure itself proves the program already ran and threw a runtime error.
 *
 * The check is anchored to the failure detail: an error that merely quotes `TypeError:`
 * or `ToolCallError:`, or that pretends to be a parse error, is not runtime evidence.
 * The host's explicit syntax or unsupported-erasure marker wins, and a bare TypeScript parse
 * message remains parse evidence so it can be diagnosed without a `SyntaxError` prefix.
 * @param {{ evidence: string, firstLine: string, kind: string | undefined, directToolCall: boolean, hasStack: boolean }} parts - the parsed failure evidence.
 * @returns {boolean}
 */
function hasRuntimeFailureEvidence(parts) {
  if (parts.kind !== undefined && RUNTIME_FAILURE_KINDS.has(parts.kind)) return true;
  if (parts.kind === 'syntax error') return false;
  if (parts.directToolCall) return true;
  if (/\bERR_(?:INVALID|UNSUPPORTED)_TYPESCRIPT_SYNTAX\b/.test(parts.evidence)) return false;
  const first = parts.firstLine;
  const errorClass = /^((?:[A-Za-z_$][\w$]*)?Error|DOMException)\b/.exec(first);
  if (errorClass !== null) {
    if (errorClass[1] !== 'SyntaxError') return true;
    // JSON.parse, RegExp and URI helpers throw SyntaxError while the program is running.
    if (/\b(?:JSON|Invalid regular expression|Invalid group|URI malformed|URIError)\b/.test(first)) return true;
    return parts.hasStack;
  }
  if (parts.hasStack) return true;
  if (/^(?:Unexpected (?:end of JSON input|token .* (?:in JSON|is not valid JSON))|Expected .* in JSON|JSON\.parse\b|Invalid regular expression\b|URI malformed\b)/.test(first)) return true;
  return /^(?:Cannot (?:read|access) properties|Cannot read property|Assignment to constant variable|Maximum call stack size exceeded|binding arguments must be lossless JSON|binding resolution must be lossless JSON)\b/.test(first);
}

/**
 * Recognize the local failure shape from the tool name, original arguments and error text.
 * No filesystem call happens here: this only decides whether the failure belongs to one of
 * the shapes whose evidence is worth reading, so an unknown error never probes the disk.
 * @param {string} name - the tool name.
 * @param {Record<string, any>} args - the original call arguments.
 * @param {string} text - the failure text.
 * @returns {'window' | 'directory' | 'missing' | 'anchor' | 'search' | 'workdir' | undefined}
 */
function localFailureKind(name, args, text) {
  if (name === 'read') {
    if (typeof args.file_path !== 'string') return undefined;
    if (typeof args.offset === 'number' && /offset\b[^\n]*\bis out of range\b/.test(text)) return 'window';
    if (/not a regular file/.test(text)) return 'directory';
    if (/not found\b/.test(text)) return 'missing';
    return undefined;
  }
  if (name === 'edit') {
    if (typeof args.file_path !== 'string' || typeof args.old_string !== 'string') return undefined;
    return /old_string was not found/.test(text) ? 'anchor' : undefined;
  }
  if (name === 'grep' || name === 'glob') {
    if (typeof args.path !== 'string') return undefined;
    return /IO error for operation on|No such file or directory|does not exist|ENOENT/.test(text) ? 'search' : undefined;
  }
  if (name === 'bash') {
    if (typeof args.workdir !== 'string') return undefined;
    return /the program or the working directory does not exist \(spawn bash ENOENT\)/.test(text) ? 'workdir' : undefined;
  }
  return undefined;
}

/**
 * Short advice for a recognized path or anchor failure when the root is not reliable.
 * No filesystem call is made on this path.
 * @param {'window' | 'directory' | 'missing' | 'anchor' | 'search' | 'workdir'} kind - the shape.
 * @returns {string}
 */
function genericLocalMessage(kind) {
  if (kind === 'anchor') {
    return 'The `old_string` is not a literal slice of the file as written. Re-read the target region and copy its exact text before retrying.';
  }
  if (kind === 'window') return 'The offset is past the end of the file, so the read returned no content. Choose a start line within the file and resend the call.';
  if (kind === 'directory') return 'That path is a directory, not a regular file; `read` returns file contents only. Use `glob` with that path or a shell listing to inspect it.';
  if (kind === 'missing') return 'The file the call named was not found. Check the path you meant before retrying.';
  if (kind === 'search') return 'The search path the call named does not exist. Check the directory you meant; the search scope was not changed.';
  return '`bash` could not start (spawn ENOENT): the program or the working directory does not exist. Check `workdir` and the command before retrying.';
}

/**
 * Collect bounded local evidence from the call's original arguments only.
 *
 * `host !== undefined` forbids local file evidence outright. The failure shape is checked
 * before the root is probed, so an unknown error or a refusal never touches the disk. With a
 * reliable root, only the exact tool, error shape and original path arguments are used, and
 * paths outside the root (including through symlinks or `..`) are refused by the path
 * helpers. Without a reliable root the result is only a generic sentence that names no disk
 * contents.
 * @param {any} ctx - the plugin context.
 * @param {any} exec - the failed call.
 * @param {string} text - the failure text.
 * @returns {{ category: 'path' | 'anchor', action: 'suggested', message: string } | undefined}
 */
function localEvidence(ctx, exec, text) {
  if (exec?.host !== undefined) return undefined;
  const name = exec?.name;
  if (typeof name !== 'string' || !LOCAL_EVIDENCE_TOOLS.has(name)) return undefined;
  if (isExplicitRefusalText(text)) return undefined;
  const args = record(exec.arguments);
  if (args === undefined) return undefined;
  const kind = localFailureKind(name, args, text);
  if (kind === undefined) return undefined;
  const category = kind === 'anchor' ? 'anchor' : 'path';
  const root = workspaceRoot(ctx, exec);
  if (root === undefined || !isWorkspaceRoot(root)) {
    return { category, action: 'suggested', message: bounded(genericLocalMessage(kind)) };
  }
  let specific;
  if (kind === 'window') specific = describeReadWindow(args.file_path, args.offset, args.limit, root);
  else if (kind === 'directory') specific = describeReadDirectory(args.file_path, root);
  else if (kind === 'missing') specific = describeMissingRead(args.file_path, root);
  else if (kind === 'search') specific = describeMissingSearchPath(args.path, root);
  else if (kind === 'workdir') specific = describeMissingWorkdir(args.workdir, root);
  else if (kind === 'anchor') {
    const target = resolveLocalPath(args.file_path, root);
    specific = target === undefined ? undefined : describeAnchorMiss(target, args.old_string);
  }
  if (specific === undefined) return undefined;
  return { category, action: 'suggested', message: bounded(specific) };
}

/**
 * Parse-failure diagnosis for a small program. A known TypeScript language and supported
 * format are decided only by reparsing the program itself, regardless of the message
 * wording. Unknown languages and formats get a generic suggestion only on a strong host
 * parse marker, never from `Expected`/`Unexpected` or a JSON.parse `SyntaxError`.
 * @param {any} ctx - the plugin context.
 * @param {string} program - the program source.
 * @param {string} text - the failure text.
 * @param {boolean} syntaxRepair - whether a verified candidate may be offered.
 * @returns {{ category: string, action: string, message: string } | undefined}
 */
function syntaxEvidence(ctx, program, text, syntaxRepair) {
  const runtime = runtimeOf(ctx);
  const language = runtimeValue(runtime, 'language');
  if (language !== undefined && language !== null && language !== 'typescript') return undefined;
  if (language === 'typescript') {
    const format = runtimeValue(runtime, 'programFormat');
    if (typeof format === 'string' && SUPPORTED_FORMATS.has(format)) {
      const advice = describeSyntaxFailure(program, { format }, { candidate: syntaxRepair });
      return advice === undefined ? undefined : diagnostic('syntax', advice.action, advice.message);
    }
  }
  if (!hasStrongParseSignal(text)) return undefined;
  if (language !== 'typescript') {
    return diagnostic('syntax', 'suggested', 'The program reported a parse failure, but the runtime did not name its language, so no location or candidate is offered. Re-read the statement you last edited and resend the program.');
  }
  return diagnostic('syntax', 'suggested', 'The program reported a parse failure, but the runtime did not name a supported program format, so no location or candidate is offered. Re-read the statement you last edited and resend the program.');
}

/**
 * Diagnose one failed tool call, synchronously and without side effects.
 * @param {any} ctx - the plugin context.
 * @param {any} exec - the failed call.
 * @param {any} result - the failed result (`isError === true`).
 * @param {any} config - the resolved plugin configuration.
 * @returns {{ category: string, action: string, message: string } | undefined}
 */
export function diagnoseFailure(ctx, exec, result, config) {
  if (exec === null || typeof exec !== 'object') return undefined;
  // Cancellation is a stop for direct and nested calls alike: check the signal before
  // reading the result, consulting the host, or touching local files.
  if (isSignalStopped(exec)) return undefined;
  if (result?.isError !== true) return undefined;
  try {
    const rawContent = textOf(result?.content);
    const rawMessage = typeof result?.error?.message === 'string' ? result.error.message : '';
    const rawText = rawContent !== '' ? rawContent : rawMessage;
    if (rawText === '') return undefined;
    // An inner call may already carry a marker (for example a nested PTC tool failure
    // surfaced through the outer program error); do not add a second one.
    if (parseDiagnostic(rawContent) !== undefined || parseDiagnostic(rawMessage) !== undefined) return undefined;
    const text = rawText.replace(/^Error:\s*/, '');
    const parts = failureParts(text);
    const evidence = parts.evidence;
    const identity = structuredError(result);
    const runtimeFailure = hasRuntimeFailureEvidence(parts);
    if (isStopFailure(identity, evidence)) return undefined;
    // A root program failure (including runtime evidence recorded without CODE_RUN_FAILED)
    // says nothing about the call's own arguments or local files. A child exec passed with
    // the outer result is the exact matched child, not the program call itself; its own
    // arguments and local files remain evidence.
    const programOnly = exec.parent === undefined
      && (isProgramFailure(identity) || (exec.name === RUN_CODE && runtimeFailure));
    const argRepair = config?.argRepair !== false;
    const syntaxCheck = config?.syntaxCheck !== false;
    const syntaxRepair = config?.syntaxRepair !== false;
    const tools = Array.isArray(config?.tools) ? config.tools : [];

    // 1. Actual schema / argument validation failures take priority.
    if (argRepair && !programOnly && isArgumentValidationFailure(identity, evidence)) {
      const schemaDiagnosis = diagnoseArguments(definitionOf(ctx, exec), exec.arguments, hostValidator);
      if (schemaDiagnosis !== undefined) return diagnostic('arguments', schemaDiagnosis.action, schemaDiagnosis.message);
    }

    const args = record(exec.arguments);
    const rawProgram = exec.name === RUN_CODE && typeof args?.code === 'string' ? args.code : undefined;
    // Parsing, locating and tokenizing scale with program size; an oversized program is
    // not handed to those paths at all. Text-only hints still run with no program.
    const program = rawProgram !== undefined && Buffer.byteLength(rawProgram, 'utf8') <= MAX_PROGRAM_BYTES
      ? rawProgram
      : undefined;

    // 2. A real parse failure of a PTC program gets its located spot and, when
    //    enabled and the format is known, a verified candidate; nothing is applied or executed.
    //    A failure that already proves the program ran is not reparsed.
    if (syntaxCheck && program !== undefined && !runtimeFailure) {
      const syntaxDiagnosis = syntaxEvidence(ctx, program, evidence, syntaxRepair);
      if (syntaxDiagnosis !== undefined) return syntaxDiagnosis;
    }

    // 3. Path and anchor evidence is local-only and allowed only when argRepair is on.
    if (argRepair && !programOnly) {
      const local = localEvidence(ctx, exec, evidence);
      if (local !== undefined) return local;
    }

    // 4. Usage hints; arguments/anchor hints follow argRepair like their evidence.
    let isToolRegistered;
    try {
      if (typeof ctx?.tools?.get === 'function') {
        isToolRegistered = name => {
          try {
            return ctx.tools.get(name, exec.agent) !== undefined;
          } catch {
            return false;
          }
        };
      }
    } catch {
      isToolRegistered = undefined;
    }
    const hint = hintForFailure({
      text,
      program,
      name: exec.name,
      isToolRegistered,
      allowEscalation: tools.includes(exec.name),
    });
    if (hint !== undefined && (argRepair || (hint.category !== 'arguments' && hint.category !== 'anchor'))) {
      return diagnostic(hint.category, 'suggested', hint.message);
    }
    return undefined;
  } catch {
    // Diagnosis is advisory and must never change the call outcome.
    return undefined;
  }
}
