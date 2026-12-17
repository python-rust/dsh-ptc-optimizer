/**
 * Path repair for a `read` call: a missing file is the most frequent recoverable
 * tool failure in a long session, and what the model needs is not the file it named
 * but the directory that actually holds it.
 *
 * Two responses, in this order:
 *
 * - rewrite the path when the nearest existing directory holds an entry with the same
 *   name (in any letter case), which is the wrong-directory case and needs no guessing;
 * - otherwise describe the miss: the nearest existing directory with its entries, and
 *   the files with that name that do exist below it. The model reads a listing instead
 *   of guessing again with the next call.
 *
 * Only absolute paths are touched. A relative path resolves against the program's
 * working directory, which this process cannot see, so editing it would be a guess.
 */

/** Directories never worth walking for a suggestion. */
const HEAVY_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'build', '.next', 'out', 'vendor', '.venv', '__pycache__', '.pnpm', 'coverage']);

/** Entries one suggestion search may visit before giving up. */
const SEARCH_BUDGET = 1200;

/** Deepest subtree the search enters. */
const SEARCH_DEPTH = 8;

/** Entries quoted from one directory. */
const LISTING_LIMIT = 14;

/** Widest single entry name quoted into guidance. */
const ENTRY_LIMIT = 80;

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

/** Suggestions quoted for one miss. */
const MATCH_LIMIT = 3;

/** @param {unknown} value - a candidate path. */
function isAbsolutePath(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.includes('\u0000');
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
 * The closest directory that exists on the way up from a missing path.
 * @param {string} target - a path that may not exist.
 * @returns {string | undefined} an existing directory, or undefined when none is reachable.
 */
export function nearestExistingDirectory(target) {
  let current = target;
  for (let depth = 0; depth < 40; depth += 1) {
    try {
      if (fsModule().statSync(current).isDirectory()) return current;
    } catch {
      // missing or unreadable: keep climbing
    }
    const parent = pathModule().dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * Entries of a directory: names only, sorted, directories marked with a slash.
 * @param {string} directory - a directory to list.
 * @returns {string[]} entry names, empty when the directory cannot be read.
 */
export function listing(directory) {
  try {
    return fsModule().readdirSync(directory, { withFileTypes: true })
      .filter(entry => !entry.name.startsWith('.'))
      .map(entry => quoteEntry(entry.name) + (entry.isDirectory() ? '/' : ''))
      .sort();
  } catch {
    return [];
  }
}

/**
 * A sibling with the same name, ignoring letter case, when the directory holds exactly one.
 * @param {string} directory - the nearest existing directory.
 * @param {string} basename - the name that was not found.
 * @returns {string | undefined} the sibling's name, or undefined when it is not unique.
 */
function caseSibling(directory, basename) {
  const wanted = basename.toLowerCase();
  const matches = listing(directory).filter(name => name.toLowerCase() === wanted);
  return matches.length === 1 ? matches[0].replace(/\/$/, '') : undefined;
}

/**
 * Files named `basename` below a directory, within the visit budget.
 * @param {string} root - the directory to search.
 * @param {string} basename - the name to match exactly.
 * @returns {{ matches: string[], truncated: boolean }} found paths and whether the budget ran out.
 */
export function findNamed(root, basename) {
  const fs = fsModule();
  const path = pathModule();
  const matches = [];
  let visits = 0;
  let truncated = false;
  const walk = (directory, depth) => {
    if (depth > SEARCH_DEPTH || matches.length >= MATCH_LIMIT) return;
    if (visits >= SEARCH_BUDGET) { truncated = true; return; }
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      visits += 1;
      if (visits >= SEARCH_BUDGET) { truncated = true; return; }
      if (matches.length >= MATCH_LIMIT) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!HEAVY_DIRS.has(entry.name)) walk(full, depth + 1);
        continue;
      }
      if (entry.name === basename) matches.push(full);
    }
  };
  walk(root, 0);
  return { matches, truncated };
}

/**
 * Repair a read path that does not exist.
 *
 * A relative path is resolved against the workspace root first, which is the same base the
 * file tools use, so the same rule applies to it and the repair is expressed absolutely.
 * @param {unknown} filePath - the path the call named.
 * @param {string | undefined} [root] - the workspace root, when known.
 * @returns {{ path: string, how: string } | undefined} the corrected path, when one is certain.
 */
export function repairReadPath(filePath, root) {
  const resolved = resolvePath(filePath, root);
  if (resolved === undefined || !isAbsolutePath(resolved)) return undefined;
  filePath = resolved;
  const fs = fsModule();
  const path = pathModule();
  try {
    if (fs.statSync(filePath).isFile()) return undefined;
  } catch {
    // not found: try to place it
  }
  // Only the directory the call named can answer this: a same-named file further up is a
  // different file that happens to share a name, and reading it would return other content.
  const directory = path.dirname(filePath);
  try {
    if (!fs.statSync(directory).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const sibling = caseSibling(directory, path.basename(filePath));
  if (sibling === undefined) return undefined;
  const candidate = path.join(directory, sibling);
  try {
    if (!fs.statSync(candidate).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return { path: candidate, how: 'the nearest existing directory holds an entry with that name' };
}

/**
 * Explain a missing read path with the listing that resolves it.
 * @param {unknown} filePath - the path the call named.
 * @param {string | undefined} [root] - the workspace root a relative path is based on.
 * @returns {string | undefined} model-facing guidance, or undefined when nothing useful is known.
 */
export function describeMissingRead(filePath, root) {
  const resolved = resolvePath(filePath, root);
  if (resolved === undefined || !isAbsolutePath(resolved)) return undefined;
  filePath = resolved;
  const path = pathModule();
  const directory = nearestExistingDirectory(path.dirname(filePath));
  if (directory === undefined) return undefined;
  const basename = path.basename(filePath);
  const entries = listing(directory);
  const shown = entries.slice(0, LISTING_LIMIT).join(', ');
  const more = entries.length > LISTING_LIMIT ? ` (${entries.length - LISTING_LIMIT} more omitted)` : '';
  const parts = [`The file does not exist, so the call returned no content. The nearest existing directory is ${directory}`];
  // An empty directory and an unreadable one both list nothing, and saying which is which
  // keeps the message from suggesting a permission problem that is not there.
  let readable = true;
  try {
    fsModule().readdirSync(directory);
  } catch {
    readable = false;
  }
  parts.push(entries.length > 0
    ? ` and it holds: ${shown}${more}.`
    : readable ? ' and it holds no visible entries.' : ' and it could not be listed.');
  const found = findNamed(directory, basename);
  if (found.matches.length > 0) parts.push(` Files named ${basename} do exist below it: ${found.matches.join(', ')}.`);
  else if (!found.truncated) parts.push(` No file named ${basename} exists below it (searched ${SEARCH_BUDGET} entries).`);
  else parts.push(` No file named ${basename} was found before the search budget ran out.`);
  return parts.join('');
}
/**
 * Explain a spawn failure that names a missing working directory.
 *
 * `spawn ... ENOENT` cannot tell a missing program from a missing directory and names
 * neither. `bash` resolves `workdir` before the command starts, so a command that would
 * create its own working directory never gets to run. This check settles which side was
 * missing, but only for a local call: a remote execution host's refusal is worded
 * separately and its filesystem is not this one.
 * @param {unknown} workdir - the working directory the call named.
 * @param {string | undefined} [root] - the workspace root a relative path is based on.
 * @returns {string | undefined} model-facing guidance, or undefined when the directory exists or cannot be resolved.
 */
export function describeMissingWorkdir(workdir, root) {
  const resolved = resolvePath(workdir, root);
  if (resolved === undefined || !isAbsolutePath(resolved)) return undefined;
  const fs = fsModule();
  try {
    const info = fs.statSync(resolved);
    if (info.isDirectory()) return undefined;
    return `The \`workdir\` ${resolved} exists but is not a directory, so the command could not start. Pass an existing directory as \`workdir\`.`;
  } catch {
    // missing: the spawn failure can now be attributed to the directory
  }
  const path = pathModule();
  const directory = nearestExistingDirectory(path.dirname(resolved));
  if (directory === undefined) return undefined;
  const entries = listing(directory);
  const shown = entries.slice(0, LISTING_LIMIT).join(', ');
  const more = entries.length > LISTING_LIMIT ? ` (${entries.length - LISTING_LIMIT} more omitted)` : '';
  let readable = true;
  try { fs.readdirSync(directory); } catch { readable = false; }
  const holds = entries.length > 0
    ? ` and it holds: ${shown}${more}.`
    : readable ? ' and it holds no visible entries.' : ' and it could not be listed.';
  return `The \`workdir\` ${resolved} does not exist, so \`bash\` could not start — it resolves the working directory`
    + ` before the command runs, so a command that would create it cannot run in it yet. The nearest existing directory is ${directory}`
    + holds + ' Create it in an earlier call or pass an existing directory.';
}
/**
 * Explain a read that named a directory.
 *
 * `read` returns file contents only, and its refusal (`not a regular file`) does not say
 * what the path is or where to go next. The listing is the next call the model would make.
 * @param {unknown} filePath - the path the call named.
 * @param {string | undefined} [root] - the workspace root a relative path is based on.
 * @returns {string | undefined} model-facing guidance, or undefined when the path is not an existing directory.
 */
export function describeReadDirectory(filePath, root) {
  const resolved = resolvePath(filePath, root);
  if (resolved === undefined || !isAbsolutePath(resolved)) return undefined;
  const fs = fsModule();
  let info;
  try { info = fs.statSync(resolved); } catch { return undefined; }
  if (!info.isDirectory()) return undefined;
  const entries = listing(resolved);
  const shown = entries.slice(0, LISTING_LIMIT).join(', ');
  const more = entries.length > LISTING_LIMIT ? ` (${entries.length - LISTING_LIMIT} more omitted)` : '';
  let readable = true;
  try { fs.readdirSync(resolved); } catch { readable = false; }
  const holds = entries.length > 0
    ? `It holds: ${shown}${more}.`
    : readable ? 'It holds no visible entries.' : 'It could not be listed.';
  return `\`${resolved}\` is a directory, not a regular file, and \`read\` only returns file contents. ${holds}`
    + ' Use \`glob\` with that path or a shell \`ls\` to look inside.';
}
/**
 * Resolve a call path the way the tool will: absolute paths stay, relative ones join the
 * workspace root.
 * @param {unknown} value - the path from the call.
 * @param {string | undefined} root - the workspace root, when known.
 * @returns {string | undefined} an absolute path, or undefined when it cannot be resolved.
 */
export function resolvePath(value, root) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (isAbsolutePath(value)) return value;
  if (typeof root !== 'string' || root.length === 0) return undefined;
  return pathModule().join(root, value);
}

/**
 * Repair the `path` of a search call that does not exist.
 *
 * A search over a missing directory fails outright, and the usual cause is a path that
 * belongs to another checkout, another branch, or a directory the model believed existed.
 * The nearest existing ancestor is the honest replacement: the search still runs, over the
 * closest real scope, and the note says what happened.
 * @param {unknown} value - the path from the call.
 * @param {string | undefined} root - the workspace root, when known.
 * @returns {{ path: string, how: string } | undefined} the directory to search instead.
 */
export function repairSearchPath(value, root) {
  const resolved = resolvePath(value, root);
  if (resolved === undefined) return undefined;
  const fs = fsModule();
  try {
    // `grep` and `glob` accept a file or a directory, so anything that exists is already a
    // scope the call meant; only a missing path is worth replacing.
    fs.statSync(resolved);
    return undefined;
  } catch {
    // missing: fall back to the closest scope that exists
  }
  const path = pathModule();
  const ancestor = nearestExistingDirectory(path.dirname(resolved));
  if (ancestor === undefined) return undefined;
  if (typeof root === 'string' && root.length > 0) {
    const inside = ancestor === root || ancestor.startsWith(root + path.sep);
    if (!inside) return undefined;
  }
  return { path: ancestor, how: 'that path does not exist, so the search ran over the closest existing directory' };
}
/** Largest file whose line count is worth computing for a window repair. */
// Counting lines reads the whole file, so the budget is the cost bound, not a limit of the
// reader: past it the window is left alone, which is what happens without the repair anyway.
const COUNT_MAX_BYTES = 512 * 1024;

/** Line counts already computed, keyed by path and the file identity they describe. */
const counts = new Map();

/** @param {string} key - path plus size and mtime. @param {number} lines - its line count. */
function rememberCount(key, lines) {
  while (counts.size >= 32) {
    const oldest = counts.keys().next();
    if (oldest.done === true) break;
    counts.delete(oldest.value);
  }
  counts.set(key, lines);
}

/**
 * Number of lines in a file, counted the way the reader counts them.
 * @param {string} filePath - an existing file.
 * @returns {number | undefined} the line count, or undefined when it cannot be known cheaply.
 */
export function lineCount(filePath) {
  const fs = fsModule();
  try {
    // One stat, and a cache keyed by the identity of the file at that moment: a program
    // that reads the same large file repeatedly must not rescan it every time.
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return undefined;
    if (stat.size > COUNT_MAX_BYTES) return undefined;
    const key = filePath + '\u0000' + stat.size + '\u0000' + stat.mtimeMs;
    const remembered = counts.get(key);
    if (remembered !== undefined) return remembered;
    // Counted over bytes rather than decoded text: no UTF-8 decode, no split array, and
    // `indexOf` runs in native code. A trailing newline ends the last line instead of
    // starting another one.
    const bytes = fs.readFileSync(filePath);
    let breaks = 0;
    for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) breaks += 1;
    const lines = bytes.length === 0 ? 0 : (bytes[bytes.length - 1] === 10 ? breaks : breaks + 1);
    rememberCount(key, lines);
    return lines;
  } catch {
    return undefined;
  }
}

/**
 * Move a read window that starts past the end of the file back onto the file.
 *
 * `offset` beyond the last line fails outright (`offset 74 is out of range for … (69
 * lines)`), and the model then guesses a smaller number. The window is shifted so it
 * still ends at the last line, which keeps the caller's `limit` meaningful: an offset
 * that overshoots by one page still returns the page it wanted.
 * @param {unknown} filePath - the resolved path the call names.
 * @param {unknown} offset - the requested first line.
 * @param {unknown} limit - the requested window size.
 * @returns {{ offset: number, lines: number, how: string } | undefined} the corrected window.
 */
export function clampReadWindow(filePath, offset, limit) {
  if (typeof filePath !== 'string' || typeof offset !== 'number' || !Number.isFinite(offset)) return undefined;
  // Only a window that starts late can be out of range, and the first line never is, so the
  // file is not touched for the common `offset: 1` or a negative/zero attempt.
  if (offset <= 1) return undefined;
  const lines = lineCount(filePath);
  if (lines === undefined || lines === 0) return undefined;
  if (offset >= 1 && offset <= lines) return undefined;
  const size = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : lines;
  const shifted = Math.max(1, lines - size + 1);
  return {
    offset: shifted,
    lines,
    how: 'the file has ' + lines + ' lines, so the window was moved back to start at line ' + shifted,
  };
}
/**
 * Normalise a path argument: doubled slashes, `.` segments and a trailing slash, and —
 * only when it is provably the same file — `..` segments as well.
 *
 * `spec/../spec/techdocs/a.md` is the same file as `spec/techdocs/a.md`, but the tool
 * checks every parent on the way, so a `..` whose own directory is missing makes the
 * whole call fail (`parent traversal crosses a missing directory`).
 *
 * `..` is only folded when no component it steps over is a symbolic link. The kernel
 * resolves a symlinked directory first and its parent second, so `link/../a` can name a
 * different file than `a`; the tool follows the kernel, and a repair that changes which
 * file is read or written is not a repair. Checking each component costs one `lstat` per
 * segment and only happens on paths that contain `..`.
 * @param {unknown} value - the path from the call.
 * @returns {{ path: string, how: string } | undefined} the normalised path when it differs.
 */
export function normalizePathArg(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (!value.includes('/') || value.includes('\0')) return undefined;
  const path = pathModule();
  const absolute = value.startsWith('/');
  // A relative path resolves against the session's working directory, which this process
  // does not have; the symlink check would then be about a different tree. Only an
  // absolute path can be proven to keep naming the same file.
  if (value.includes('..') && (!absolute || hasSymlinkOnTheWay(value))) return undefined;
  const segments = value.split('/');
  const kept = [];
  let changed = false;
  segments.forEach((segment, index) => {
    // The empty segment in front of an absolute path is its root, not a separator error.
    if (segment === '' && index === 0 && absolute) { return; }
    if (segment === '') { changed = true; return; }
    if (segment === '.') { changed = true; return; }
    if (segment === '..') {
      changed = true;
      if (kept.length > 0 && kept[kept.length - 1] !== '..') kept.pop();
      else if (!absolute) kept.push('..');
      return;
    }
    kept.push(segment);
  });
  if (!changed) return undefined;
  const joined = (absolute ? '/' : '') + kept.join('/');
  const normalised = joined === '' ? (absolute ? '/' : '.') : joined;
  if (normalised === value) return undefined;
  return { path: normalised, how: 'the redundant `.` and `..` segments were resolved before the call' };
}

/**
 * Whether folding `..` could name a different file, because the directory it leaves is a
 * symlink.
 *
 * Only the directory immediately before each `..` matters: folding removes exactly that
 * pair, and the kernel answers `link/..` with the physical parent of the link's target.
 * A symlink earlier in the path is spelled identically in both forms, so it cannot make
 * them disagree. A component that is missing, or that is not a directory, cannot be
 * traversed by the tool either — it fails there — so folding past it is refused too.
 * @param {string} value - an absolute or relative path containing `..`.
 * @returns {boolean} true when folding `..` could change which file the path names.
 */
function hasSymlinkOnTheWay(value) {
  const fs = fsModule();
  const absolute = value.startsWith('/');
  const stack = [];
  for (const segment of value.split('/')) {
    if (segment === '' && absolute && stack.length === 0) continue;
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') { stack.push(segment); continue; }
    const leaving = stack.pop();
    if (leaving === undefined || leaving === '..') { stack.push('..'); continue; }
    const spelled = (absolute ? '/' : '') + [...stack, leaving].join('/');
    try {
      const stat = fs.lstatSync(spelled);
      if (stat.isSymbolicLink()) return true;
      // `file/..` is ENOTDIR for the tool and a plain parent for the folded path, so a
      // regular file in that position also makes the two spellings name different things.
      if (!stat.isDirectory()) return true;
    } catch {
      // Missing: the tool refuses to traverse a directory that does not exist, so folding
      // past it would turn a failing call into a call on a different path.
      return true;
    }
  }
  return false;
}