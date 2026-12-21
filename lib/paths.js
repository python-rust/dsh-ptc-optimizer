/**
 * Local path evidence for failed file calls, bounded to a reliable workspace root.
 *
 * Nothing here edits a call, moves a search scope, walks outside the workspace root,
 * or follows a symlink outside it. Every message is derived from the call's own path
 * argument and a bounded look at that path's nearest existing directory inside the
 * root; paths encoded in error text are never used. Without a reliable root the
 * caller must fall back to generic advice instead of reading the filesystem.
 */

/** Entries quoted from one directory. */
const LISTING_LIMIT = 10;

/**
 * Raw directory entries read before the sample stops. Hitting the limit is treated as
 * truncated because the next entry was never inspected, so completeness is never claimed.
 */
const SAMPLE_LIMIT = 128;

/** Widest single entry name quoted into guidance. */
const ENTRY_LIMIT = 64;

/** Largest file whose line count is worth computing for a read window. */
const COUNT_MAX_BYTES = 512 * 1024;

/** Bound on ancestor steps, so no loop can walk forever. */
const MAX_ANCESTOR_STEPS = 64;

/**
 * One directory entry, made safe to quote in model-facing text.
 *
 * A file name is data, not instructions, but names may contain newlines, control
 * characters or text that reads like a harness message. Escaping them keeps the listing
 * a listing.
 * @param {string} name - the entry name as the filesystem reports it.
 * @returns {string} the quoted-safe name.
 */
function quoteEntry(name) {
  const escaped = name.replace(/[\\\u0000-\u001f\u007f]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  return escaped.length > ENTRY_LIMIT ? escaped.slice(0, ENTRY_LIMIT - 1) + '…' : escaped;
}

/**
 * A path made safe to quote, keeping its separators readable.
 * @param {string} value - a filesystem path.
 * @returns {string}
 */
function quotePath(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** @param {unknown} value - a candidate path. */
function isAbsolutePath(value) {
  if (typeof value !== 'string' || value.includes('\u0000')) return false;
  try {
    return pathModule().isAbsolute(value);
  } catch {
    return false;
  }
}

/** @returns {typeof import('node:fs')} the builtin, resolved without a static import. */
function fsModule() {
  return globalThis.process.getBuiltinModule('node:fs');
}

/** @returns {typeof import('node:path')} the builtin, resolved without a static import. */
function pathModule() {
  return globalThis.process.getBuiltinModule('node:path');
}

/**
 * Whether a real path is the root or lies below it.
 * @param {string} rootReal - the real workspace root.
 * @param {string} candidateReal - a real path to test.
 * @returns {boolean}
 */
function insideRoot(rootReal, candidateReal) {
  const relative = pathModule().relative(rootReal, candidateReal);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + pathModule().sep) && !pathModule().isAbsolute(relative));
}

/**
 * Whether a workspace root is usable for local evidence: an absolute existing directory.
 * @param {unknown} root - the workspace root reported by the local sandbox policy.
 * @returns {boolean}
 */
export function isWorkspaceRoot(root) {
  if (!isAbsolutePath(root)) return false;
  try {
    const fs = fsModule();
    return fs.statSync(root).isDirectory() && typeof fs.realpathSync(root) === 'string';
  } catch {
    return false;
  }
}

/**
 * Resolve a call path against a reliable workspace root and require it to stay inside.
 *
 * The nearest existing ancestor is resolved with realpath, so a symlink anywhere between
 * the root and the path (including one planted inside the workspace) cannot redirect the
 * lookup outside the root; `..` segments are checked lexically against both the root
 * spelling and its real path. A missing or non-directory root is not reliable and returns
 * undefined, which tells the caller to give generic advice without reading the disk.
 * @param {unknown} value - the path from the call.
 * @param {unknown} root - the workspace root reported by the local sandbox policy.
 * @returns {string | undefined} an absolute path inside the root, or undefined.
 */
export function resolveLocalPath(value, root) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\u0000')) return undefined;
  if (!isAbsolutePath(root)) return undefined;
  const fs = fsModule();
  const path = pathModule();
  let rootReal;
  try {
    if (!fs.statSync(root).isDirectory()) return undefined;
    rootReal = fs.realpathSync(root);
  } catch {
    return undefined;
  }
  const resolved = path.resolve(root, value);
  if (!insideRoot(rootReal, resolved) && !insideRoot(path.resolve(root), resolved)) return undefined;
  let current = resolved;
  for (let depth = 0; depth < MAX_ANCESTOR_STEPS; depth += 1) {
    let present = false;
    try {
      fs.lstatSync(current);
      present = true;
    } catch {
      present = false;
    }
    if (present) {
      let real;
      try {
        real = fs.realpathSync(current);
      } catch {
        return undefined;
      }
      return insideRoot(rootReal, real) ? resolved : undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * The closest directory that exists on the way up from a path, never above the root.
 * @param {string} target - an absolute path inside the root.
 * @param {string} root - the workspace root.
 * @returns {string | undefined} an existing directory inside the root.
 */
export function nearestExistingDirectory(target, root) {
  if (!isAbsolutePath(root) || !isAbsolutePath(target)) return undefined;
  const fs = fsModule();
  const path = pathModule();
  let rootReal;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return undefined;
  }
  let current = target;
  for (let depth = 0; depth < MAX_ANCESTOR_STEPS; depth += 1) {
    try {
      if (fs.statSync(current).isDirectory()) {
        const real = fs.realpathSync(current);
        return insideRoot(rootReal, real) ? current : undefined;
      }
    } catch {
      // missing or unreadable: keep climbing, but stop at the root
    }
    if (!insideRoot(rootReal, current) && !insideRoot(path.resolve(root), current)) return undefined;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * Read at most SAMPLE_LIMIT entries once from one directory, without loading the rest.
 *
 * The handle is opened with `opendirSync` and closed in a finally block. Directory
 * iteration order is filesystem-defined; callers sort what they quote.
 * @param {string} directory - the directory to sample.
 * @returns {{ entries: import('node:fs').Dirent[], truncated: boolean, readable: boolean }}
 */
function sampleDirectory(directory) {
  let handle;
  try {
    handle = fsModule().opendirSync(directory);
  } catch {
    return { entries: [], truncated: false, readable: false };
  }
  const entries = [];
  try {
    for (let count = 0; count < SAMPLE_LIMIT; count += 1) {
      const entry = handle.readSync();
      if (entry === null) return { entries, truncated: false, readable: true };
      entries.push(entry);
    }
    return { entries, truncated: true, readable: true };
  } catch {
    return { entries: [], truncated: true, readable: false };
  } finally {
    try {
      handle.closeSync();
    } catch {
      // The handle is already abandoned; there is no recovery path for a close failure.
    }
  }
}

/**
 * Entries of a bounded sample: names only, sorted, directories marked with a slash.
 * At most SAMPLE_LIMIT raw directory entries are read, so a large directory is not scanned.
 * @param {string} directory - a directory to list.
 * @returns {string[]} sampled entry names, empty when the directory cannot be read.
 */
export function listing(directory) {
  return sampleDirectory(directory).entries
    .filter(entry => !entry.name.startsWith('.'))
    .map(entry => quoteEntry(entry.name) + (entry.isDirectory() ? '/' : ''))
    .sort();
}

/**
 * A regular file in the sampled entries whose name matches, ignoring letter case.
 * A truncated sample cannot prove uniqueness, so it returns nothing.
 * @param {{ entries: import('node:fs').Dirent[], truncated: boolean, readable: boolean }} sample - one directory sample.
 * @param {string} basename - the name that was not found.
 * @returns {string | undefined} the quoted sibling name when the complete sample proves it unique.
 */
function caseSibling(sample, basename) {
  if (!sample.readable || sample.truncated) return undefined;
  const wanted = basename.toLowerCase();
  const matches = sample.entries.filter(entry => !entry.name.startsWith('.') && entry.name.toLowerCase() === wanted);
  return matches.length === 1 && matches[0].isFile() ? quoteEntry(matches[0].name) : undefined;
}

/**
 * Whether a path is absent, as opposed to present or unreadable.
 * @param {string} resolved - an absolute path inside the root.
 * @returns {boolean}
 */
function isMissingPath(resolved) {
  try {
    fsModule().statSync(resolved);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
  }
}

/**
 * Describe the entries of one already-sampled directory for an evidence sentence.
 * @param {{ entries: import('node:fs').Dirent[], truncated: boolean, readable: boolean }} sample - one directory sample.
 * @returns {string} a clause ending with a period.
 */
function describeEntries(sample) {
  const entries = sample.entries
    .filter(entry => !entry.name.startsWith('.'))
    .map(entry => quoteEntry(entry.name) + (entry.isDirectory() ? '/' : ''))
    .sort();
  const shown = entries.slice(0, LISTING_LIMIT).map(quotePath).join(', ');
  let more = '';
  if (sample.truncated) more = ' (more entries may exist; the listing was bounded)';
  else if (entries.length > LISTING_LIMIT) more = ` (${entries.length - LISTING_LIMIT} more omitted)`;
  if (entries.length > 0) return ` and it holds: ${shown}${more}.`;
  if (!sample.readable) return ' and it could not be listed.';
  if (sample.truncated) return ' and it holds no visible entries in the bounded listing.';
  return ' and it holds no visible entries.';
}

/**
 * Explain a missing read path with the bounded listing that resolves it.
 * @param {unknown} filePath - the path the call named.
 * @param {unknown} root - the local workspace root.
 * @returns {string | undefined} model-facing guidance, or undefined when the root is unreliable or the path is not missing inside it.
 */
export function describeMissingRead(filePath, root) {
  const resolved = resolveLocalPath(filePath, root);
  if (resolved === undefined || !isMissingPath(resolved)) return undefined;
  const path = pathModule();
  const directory = nearestExistingDirectory(path.dirname(resolved), root);
  if (directory === undefined) return undefined;
  const basename = path.basename(resolved);
  const parts = [`The file ${quotePath(resolved)} does not exist, so the call returned no content. The nearest existing directory inside the workspace is ${quotePath(directory)}`];
  const sample = sampleDirectory(directory);
  parts.push(describeEntries(sample));
  const sibling = caseSibling(sample, basename);
  if (sibling !== undefined) parts.push(` A regular file with the same letters in a different case exists there: ${sibling}.`);
  return parts.join('');
}

/**
 * Explain a spawn failure that names a missing working directory.
 *
 * `spawn ... ENOENT` cannot tell a missing program from a missing directory and names
 * neither. A missing workdir is only reported when the directory really is missing inside
 * the local workspace root; the directory is never created and the tool is not retried.
 * @param {unknown} workdir - the working directory the call named.
 * @param {unknown} root - the local workspace root.
 * @returns {string | undefined} model-facing guidance.
 */
export function describeMissingWorkdir(workdir, root) {
  const resolved = resolveLocalPath(workdir, root);
  if (resolved === undefined) return undefined;
  const fs = fsModule();
  try {
    const info = fs.statSync(resolved);
    if (info.isDirectory()) return undefined;
    return `The \`workdir\` ${quotePath(resolved)} exists but is not a directory, so the command could not start. Pass an existing directory as \`workdir\`.`;
  } catch {
    // missing: the spawn failure can now be attributed to the directory
  }
  const path = pathModule();
  const directory = nearestExistingDirectory(path.dirname(resolved), root);
  if (directory === undefined) return undefined;
  return `The \`workdir\` ${quotePath(resolved)} does not exist, so \`bash\` could not start — it resolves the working directory`
    + ` before the command runs, so a command that would create it cannot run in it yet. The nearest existing directory inside the workspace is ${quotePath(directory)}`
    + describeEntries(sampleDirectory(directory)) + ' Create it in an earlier call or pass an existing directory.';
}

/**
 * Explain a read that named a directory.
 * @param {unknown} filePath - the path the call named.
 * @param {unknown} root - the local workspace root.
 * @returns {string | undefined} model-facing guidance.
 */
export function describeReadDirectory(filePath, root) {
  const resolved = resolveLocalPath(filePath, root);
  if (resolved === undefined) return undefined;
  let info;
  try { info = fsModule().statSync(resolved); } catch { return undefined; }
  if (!info.isDirectory()) return undefined;
  const holds = describeEntries(sampleDirectory(resolved)).replace(/^ and it holds/, 'It holds').replace(/^ and /, 'It ');
  return `\`${quotePath(resolved)}\` is a directory, not a regular file, and \`read\` only returns file contents. ${holds}`
    + ' Use \`glob\` with that path or a shell \`ls\` to look inside.';
}

/**
 * Explain a search call whose original path does not exist inside the workspace root.
 *
 * The root cause is checked on disk from the call's own path; the search scope is not
 * replaced or widened. The nearest existing directory inside the workspace and its bounded
 * entries are evidence only.
 * @param {unknown} value - the path from the call.
 * @param {unknown} root - the local workspace root.
 * @returns {string | undefined} model-facing guidance.
 */
export function describeMissingSearchPath(value, root) {
  const resolved = resolveLocalPath(value, root);
  if (resolved === undefined || !isMissingPath(resolved)) return undefined;
  const path = pathModule();
  const directory = nearestExistingDirectory(path.dirname(resolved), root);
  if (directory === undefined) return undefined;
  return `The search path ${quotePath(resolved)} does not exist, so the search could not use it. The nearest existing directory inside the workspace is ${quotePath(directory)}`
    + describeEntries(sampleDirectory(directory)) + ' Check the path you meant; the search was not moved to another directory.';
}

/**
 * Number of lines in a file, counted the way the reader counts them.
 * @param {string} filePath - an existing file inside the root.
 * @returns {number | undefined} the line count, or undefined when it cannot be known cheaply.
 */
function lineCount(filePath) {
  const fs = fsModule();
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > COUNT_MAX_BYTES) return undefined;
    const bytes = fs.readFileSync(filePath);
    let breaks = 0;
    for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) breaks += 1;
    return bytes.length === 0 ? 0 : (bytes[bytes.length - 1] === 10 ? breaks : breaks + 1);
  } catch {
    return undefined;
  }
}

/**
 * Explain a read whose offset starts past the end of the file.
 *
 * The window is not moved. The file's line count and the start a same-sized window would
 * need to end at its last line are evidence only.
 * @param {unknown} filePath - the path the call names.
 * @param {unknown} offset - the requested first line.
 * @param {unknown} limit - the requested window size.
 * @param {unknown} root - the local workspace root.
 * @returns {string | undefined} model-facing guidance.
 */
export function describeReadWindow(filePath, offset, limit, root) {
  const resolved = resolveLocalPath(filePath, root);
  if (resolved === undefined) return undefined;
  if (typeof offset !== 'number' || !Number.isFinite(offset) || offset <= 1) return undefined;
  const lines = lineCount(resolved);
  if (lines === undefined || lines === 0 || offset <= lines) return undefined;
  const size = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : lines;
  const shifted = Math.max(1, lines - size + 1);
  return `The file ${quotePath(resolved)} has ${lines} line${lines === 1 ? '' : 's'}, so offset ${offset} is past the end and the request failed. A window of ${size} line${size === 1 ? '' : 's'} ending at the last line starts at line ${shifted}.`;
}
