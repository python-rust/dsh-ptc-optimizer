import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { clampReadWindow, describeMissingRead, describeMissingWorkdir, describeReadDirectory, findNamed, listing, nearestExistingDirectory, normalizePathArg, repairReadPath } from '../lib/paths.js';

const root = mkdtempSync(join(tmpdir(), 'ptc-paths-'));
mkdirSync(join(root, 'src', 'gateway'), { recursive: true });
writeFileSync(join(root, 'src', 'gateway', 'mod.rs'), 'fn main() {}\n');
writeFileSync(join(root, 'src', 'gateway', 'takeover.rs'), '');
writeFileSync(join(root, 'README.md'), '# title\n');
after(() => { rmSync(root, { recursive: true, force: true }); });

/**
 * Write a file under the scratch root.
 * @param {string} name - a path relative to the root.
 * @param {string} text - the contents.
 * @returns {string} the file's absolute path.
 */
function writeUnder(name, text) {
  const target = join(root, name);
  writeFileSync(target, text);
  return target;
}

describe('nearestExistingDirectory', () => {
  it('climbs to the closest directory that exists', () => {
    assert.equal(nearestExistingDirectory(join(root, 'src', 'missing', 'deep')), join(root, 'src'));
  });

  it('returns the directory itself when it exists', () => {
    assert.equal(nearestExistingDirectory(join(root, 'src')), join(root, 'src'));
  });
});

describe('listing', () => {
  it('sorts entries and marks directories', () => {
    assert.deepEqual(listing(join(root, 'src', 'gateway')), ['mod.rs', 'takeover.rs']);
    assert.deepEqual(listing(join(root)), ['README.md', 'src/']);
  });

  it('returns nothing for a path that is not a directory', () => {
    assert.deepEqual(listing(join(root, 'nope')), []);
  });
});

describe('findNamed', () => {
  it('finds a file by name below a directory', () => {
    assert.deepEqual(findNamed(root, 'mod.rs'), { matches: [join(root, 'src', 'gateway', 'mod.rs')], truncated: false });
  });

  it('reports no match without claiming a truncated search', () => {
    assert.deepEqual(findNamed(root, 'absent.rs'), { matches: [], truncated: false });
  });
});

describe('repairReadPath', () => {
  it('leaves an existing file alone', () => {
    assert.equal(repairReadPath(join(root, 'README.md')), undefined);
  });

  it('never guesses for a relative path', () => {
    assert.equal(repairReadPath('src/gateway/mod.rs'), undefined);
  });

  it('does not invent a path when no sibling matches', () => {
    assert.equal(repairReadPath(join(root, 'src', 'gateway', 'absent.rs')), undefined);
  });
});

describe('describeMissingRead', () => {
  it('names the directory, its entries and where the name does exist', () => {
    const text = describeMissingRead(join(root, 'src', 'gateway', 'missing.rs'));
    assert.match(text, /does not exist/);
    assert.match(text, /nearest existing directory is /);
    assert.match(text, /mod\.rs, takeover\.rs/);
    assert.match(text, /No file named missing\.rs exists below it/);
  });

  it('points at the real file when only the directory was wrong', () => {
    const text = describeMissingRead(join(root, 'src', 'mod.rs'));
    assert.match(text, /Files named mod\.rs do exist below it: .*src\/gateway\/mod\.rs/);
  });

  it('says nothing for a path it cannot reason about', () => {
    assert.equal(describeMissingRead('relative/missing.rs'), undefined);
    assert.equal(describeMissingRead(undefined), undefined);
  });
});
describe('describeReadDirectory', () => {
  it('names the directory and lists its entries', () => {
    const text = describeReadDirectory(join(root, 'src'));
    assert.match(text, /is a directory, not a regular file/);
    assert.match(text, /It holds: gateway\//);
    assert.match(text, /glob/);
  });

  it('says nothing for a regular file', () => {
    assert.equal(describeReadDirectory(join(root, 'README.md')), undefined);
  });

  it('resolves a relative path against the workspace root', () => {
    const text = describeReadDirectory('src', root);
    assert.match(text, /is a directory/);
    assert.equal(describeReadDirectory('src'), undefined, 'without a root there is no base');
  });
});

describe('describeMissingWorkdir', () => {
  it('names the missing directory and what its parent holds', () => {
    const text = describeMissingWorkdir(join(root, 'src', 'gateway', 'missing'));
    assert.match(text, /does not exist/);
    assert.match(text, /workdir/);
    assert.match(text, /nearest existing directory is .*src\/gateway/);
    assert.match(text, /mod\.rs, takeover\.rs/);
    assert.match(text, /Create it in an earlier call/);
  });

  it('says nothing when the workdir exists', () => {
    assert.equal(describeMissingWorkdir(join(root, 'src')), undefined);
  });

  it('names a workdir that exists but is not a directory', () => {
    const text = describeMissingWorkdir(join(root, 'README.md'));
    assert.match(text, /not a directory/);
  });

  it('resolves a relative workdir against the workspace root', () => {
    const text = describeMissingWorkdir('src/gateway/missing', root);
    assert.match(text, /does not exist/);
    assert.equal(describeMissingWorkdir('src/gateway/missing'), undefined, 'without a root there is no base');
  });
});
describe('clampReadWindow', () => {
  it('moves an offset past the end back onto the file', () => {
    const file = join(root, 'src', 'gateway', 'mod.rs');
    const window = clampReadWindow(file, 74, 10);
    assert.equal(window.lines, 1);
    assert.equal(window.offset, 1);
    assert.match(window.how, /the file has 1 lines/);
  });

  it('keeps the requested window size when the file is long enough', () => {
    const file = writeUnder('long.txt', Array.from({ length: 69 }, (_, index) => 'line ' + (index + 1)).join('\n') + '\n');
    const window = clampReadWindow(file, 74, 50);
    assert.equal(window.offset, 20, 'the window must still end at the last line');
  });

  it('leaves an offset that is inside the file alone', () => {
    assert.equal(clampReadWindow(join(root, 'long.txt'), 5, 10), undefined);
  });

  it('says nothing when the file or the offset is unusable', () => {
    assert.equal(clampReadWindow(join(root, 'absent.rs'), 74, 10), undefined);
    assert.equal(clampReadWindow(join(root, 'long.txt'), undefined, 10), undefined);
  });
});
describe('normalizePathArg', () => {
  it('resolves a parent segment that the tool would otherwise have to walk', () => {
    const spelled = root + '/src/gateway/../gateway/mod.rs';
    assert.equal(normalizePathArg(spelled).path, root + '/src/gateway/mod.rs');
  });

  it('refuses to fold past a directory that does not exist', () => {
    // The tool fails on the missing directory; folding would silently name another path.
    assert.equal(normalizePathArg(root + '/gone/../README.md'), undefined);
  });

  it('refuses to fold past a component that is a file', () => {
    // `README.md/..` is ENOTDIR for the tool and a plain parent for the folded path.
    assert.equal(normalizePathArg(root + '/README.md/../src'), undefined);
  });

  it('resolves a doubled slash and a trailing slash', () => {
    assert.equal(normalizePathArg('/Users//x/a/').path, '/Users/x/a');
  });

  it('leaves a relative path with parents alone, because its base is not known here', () => {
    assert.equal(normalizePathArg('../x/./y'), undefined);
    assert.equal(normalizePathArg('a/../b'), undefined);
    assert.equal(normalizePathArg('./a//b').path, 'a/b', 'the reducible parts still collapse');
  });

  it('says nothing about a path that is already normal', () => {
    assert.equal(normalizePathArg('/Users/x/a.md'), undefined);
    assert.equal(normalizePathArg('a.md'), undefined);
    assert.equal(normalizePathArg(undefined), undefined);
  });

  it('answers a missing relative path in terms of the workspace root', () => {
    const root = mkdtempSync(join(tmpdir(), 'ptc-rel-'));
    mkdirSync(join(root, 'pkg'), { recursive: true });
    writeFileSync(join(root, 'pkg', 'readme.md'), '# x');
    const described = describeMissingRead('pkg/other.md', root);
    assert.match(String(described), /pkg/, 'the listing is the resolved directory');
    assert.match(String(described), /readme\.md/);
    assert.equal(describeMissingRead('pkg/other.md', undefined), undefined, 'without a root there is no base');
    // A file that exists needs no repair, and a relative path is only understood through the root.
    assert.equal(repairReadPath('pkg/readme.md', root), undefined);
    rmSync(root, { recursive: true, force: true });
  });
});
