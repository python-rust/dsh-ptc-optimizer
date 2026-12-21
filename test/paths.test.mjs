import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, mock } from 'node:test';
import * as paths from '../lib/paths.js';
import {
  describeMissingRead, describeMissingSearchPath, describeMissingWorkdir, describeReadDirectory,
  describeReadWindow, isWorkspaceRoot, listing, nearestExistingDirectory, resolveLocalPath,
} from '../lib/paths.js';

const root = mkdtempSync(join(tmpdir(), 'ptc-paths-'));
const outside = mkdtempSync(join(tmpdir(), 'ptc-paths-outside-'));
mkdirSync(join(root, 'src', 'gateway'), { recursive: true });
mkdirSync(join(root, 'case'), { recursive: true });
writeFileSync(join(root, 'README.md'), '# title\n');
writeFileSync(join(root, 'src', 'gateway', 'mod.rs'), 'fn main() {}\n');
writeFileSync(join(root, 'src', 'gateway', 'takeover.rs'), '');
writeFileSync(join(root, 'case', 'Data.json'), '{}\n');
writeFileSync(join(root, 'lines.txt'), ['one', 'two', 'three', 'four', 'five', ''].join('\n'));
writeFileSync(join(root, '.hidden'), 'x');
writeFileSync(join(outside, 'secret.txt'), 'secret');
mkdirSync(join(outside, 'private'));
writeFileSync(join(outside, 'private', 'leak.txt'), 'leak');
symlinkSync(outside, join(root, 'escape'));
const large = join(root, 'large');
mkdirSync(large, { recursive: true });
writeFileSync(join(large, 'Data.json'), '{}\n');
for (let i = 0; i < 139; i += 1) writeFileSync(join(large, 'entry-' + String(i).padStart(3, '0') + '.txt'), '');
after(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** Make one path look absent even on a case-insensitive filesystem. */
function withMissingStat(target, fn) {
  const original = fs.statSync;
  const stub = mock.method(fs, 'statSync', function (path, ...args) {
    if (path === target) {
      const error = new Error('ENOENT');
      error.code = 'ENOENT';
      throw error;
    }
    return original.call(fs, path, ...args);
  });
  try {
    return fn();
  } finally {
    stub.mock.restore();
  }
}

describe('isWorkspaceRoot', () => {
  it('accepts an absolute existing directory only', () => {
    assert.equal(isWorkspaceRoot(root), true);
    assert.equal(isWorkspaceRoot(join(root, 'README.md')), false);
    assert.equal(isWorkspaceRoot(join(root, 'missing')), false);
    assert.equal(isWorkspaceRoot('relative'), false);
    assert.equal(isWorkspaceRoot(undefined), false);
  });
});

describe('resolveLocalPath', () => {
  it('resolves relative and absolute paths inside the root', () => {
    assert.equal(resolveLocalPath('src/gateway/mod.rs', root), join(root, 'src', 'gateway', 'mod.rs'));
    assert.equal(resolveLocalPath(join(root, 'README.md'), root), join(root, 'README.md'));
    assert.equal(resolveLocalPath('src/new/deep.txt', root), join(root, 'src', 'new', 'deep.txt'));
  });

  it('refuses paths outside the root, through dot-dot, absolute paths and symlinks', () => {
    assert.equal(resolveLocalPath('../outside/secret.txt', root), undefined);
    assert.equal(resolveLocalPath(join(outside, 'secret.txt'), root), undefined);
    assert.equal(resolveLocalPath('escape/secret.txt', root), undefined);
    assert.equal(resolveLocalPath('escape/missing.txt', root), undefined);
    assert.equal(resolveLocalPath('escape/private/leak.txt', root), undefined);
  });

  it('needs a reliable root', () => {
    assert.equal(resolveLocalPath('README.md', undefined), undefined);
    assert.equal(resolveLocalPath('README.md', join(root, 'missing')), undefined);
    assert.equal(resolveLocalPath(undefined, root), undefined);
  });
});

describe('nearestExistingDirectory', () => {
  it('climbs to the closest directory that exists inside the root', () => {
    assert.equal(nearestExistingDirectory(join(root, 'src', 'missing', 'deep'), root), join(root, 'src'));
    assert.equal(nearestExistingDirectory(join(root, 'missing', 'deep'), root), root);
    assert.equal(nearestExistingDirectory(join(root, 'src'), root), join(root, 'src'));
  });

  it('returns nothing for a missing root or a path outside it', () => {
    assert.equal(nearestExistingDirectory(join(root, 'src'), join(root, 'missing')), undefined);
    assert.equal(nearestExistingDirectory(join(outside, 'private', 'leak.txt'), root), undefined);
  });
});

describe('listing', () => {
  it('sorts visible entries and marks directories', () => {
    assert.deepEqual(listing(join(root, 'src', 'gateway')), ['mod.rs', 'takeover.rs']);
    assert.deepEqual(listing(root), ['README.md', 'case/', 'escape', 'large/', 'lines.txt', 'src/']);
  });

  it('returns nothing for a path that is not a directory', () => {
    assert.deepEqual(listing(join(root, 'nope')), []);
    assert.deepEqual(listing(join(root, 'README.md')), []);
  });

  it('reads only the bounded sample of a large directory', () => {
    let reads = 0;
    const originalOpen = fs.opendirSync;
    const openStub = mock.method(fs, 'opendirSync', function (...args) {
      const handle = originalOpen.apply(fs, args);
      return {
        readSync() {
          reads += 1;
          return handle.readSync();
        },
        closeSync() { return handle.closeSync(); },
      };
    });
    let entries;
    try {
      entries = listing(large);
    } finally {
      openStub.mock.restore();
    }
    assert.equal(entries.length, 128);
    assert.equal(reads, 128);
    assert.deepEqual(entries, [...entries].sort());
  });
});

describe('describeMissingRead', () => {
  it('names the nearest existing directory and its bounded entries', () => {
    const text = describeMissingRead(join(root, 'src', 'gateway', 'missing.rs'), root);
    assert.match(text, /does not exist/);
    assert.match(text, /nearest existing directory inside the workspace is/);
    assert.match(text, /mod\.rs, takeover\.rs/);
  });

  it('points at a same-name sibling in a different case', () => {
    const missing = join(root, 'case', 'data.json');
    const text = withMissingStat(missing, () => describeMissingRead(missing, root));
    assert.match(text, /same letters in a different case/);
    assert.match(text, /Data\.json/);
  });

  it('opens the directory once and never uses readdirSync for the listing and its sibling', () => {
    const missing = join(root, 'case', 'data.json');
    const originalOpen = fs.opendirSync;
    const opens = [];
    const readdirStub = mock.method(fs, 'readdirSync', () => {
      throw new Error('readdirSync must not be used');
    });
    const openStub = mock.method(fs, 'opendirSync', function (...args) {
      opens.push(args[0]);
      return originalOpen.apply(fs, args);
    });
    try {
      const text = withMissingStat(missing, () => describeMissingRead(missing, root));
      assert.match(text, /same letters in a different case/);
    } finally {
      openStub.mock.restore();
      readdirStub.mock.restore();
    }
    assert.deepEqual(opens, [join(root, 'case')]);
  });

  it('does not claim a unique sibling when the directory sample reached its cap', () => {
    const missing = join(large, 'data.json');
    const text = withMissingStat(missing, () => describeMissingRead(missing, root));
    assert.match(text, /listing was bounded/);
    assert.doesNotMatch(text, /same letters in a different case/);
  });

  it('answers a relative path through the root', () => {
    const text = describeMissingRead('src/gateway/other.rs', root);
    assert.match(text, /gateway/);
    assert.match(text, /mod\.rs/);
  });

  it('says nothing when the file exists or the root is unreliable', () => {
    assert.equal(describeMissingRead(join(root, 'README.md'), root), undefined);
    assert.equal(describeMissingRead('README.md', undefined), undefined);
    assert.equal(describeMissingRead('src/gateway/other.rs', undefined), undefined);
    assert.equal(describeMissingRead(undefined, root), undefined);
  });

  it('never reads or lists outside the root', () => {
    assert.equal(describeMissingRead(join(root, 'escape', 'missing.txt'), root), undefined);
    assert.equal(describeMissingRead(join(root, 'escape', 'private', 'leak.txt'), root), undefined);
    assert.equal(describeMissingRead('../outside/secret.txt', root), undefined);
    assert.equal(describeMissingRead(join(outside, 'secret.txt'), root), undefined);
    const text = String(describeMissingRead('../outside/missing.txt', root));
    assert.doesNotMatch(text, /secret\.txt|private/);
  });
});

describe('describeMissingWorkdir', () => {
  it('explains a missing working directory with nearby entries', () => {
    const text = describeMissingWorkdir(join(root, 'src', 'gateway', 'missing'), root);
    assert.match(text, /does not exist/);
    assert.match(text, /nearest existing directory inside the workspace is/);
    assert.match(text, /mod\.rs/);
  });

  it('explains a workdir that exists as a file', () => {
    const text = describeMissingWorkdir(join(root, 'README.md'), root);
    assert.match(text, /exists but is not a directory/);
  });

  it('says nothing for an existing directory or an unsafe path', () => {
    assert.equal(describeMissingWorkdir(join(root, 'src'), root), undefined);
    assert.equal(describeMissingWorkdir(join(root, 'escape', 'missing'), root), undefined);
    assert.equal(describeMissingWorkdir('../outside/missing', root), undefined);
    assert.equal(describeMissingWorkdir(join(root, 'missing'), undefined), undefined);
  });
});

describe('describeReadDirectory', () => {
  it('names the directory and its entries', () => {
    const text = describeReadDirectory(join(root, 'src'), root);
    assert.match(text, /is a directory, not a regular file/);
    assert.match(text, /It holds: gateway\//);
    assert.match(text, /glob/);
  });

  it('says nothing for a file, an outside directory or an unreliable root', () => {
    assert.equal(describeReadDirectory(join(root, 'README.md'), root), undefined);
    assert.equal(describeReadDirectory(join(outside, 'private'), root), undefined);
    assert.equal(describeReadDirectory(join(root, 'escape'), root), undefined);
    assert.equal(describeReadDirectory(join(root, 'src'), undefined), undefined);
  });
});

describe('describeMissingSearchPath', () => {
  it('shows the nearest existing directory without moving the search', () => {
    const text = describeMissingSearchPath(join(root, 'src', 'gateway', 'nope'), root);
    assert.match(text, /search path/);
    assert.match(text, /does not exist/);
    assert.match(text, /mod\.rs/);
    assert.match(text, /was not moved to another directory/);
  });

  it('says nothing when the path exists or leaves the root', () => {
    assert.equal(describeMissingSearchPath(join(root, 'src'), root), undefined);
    assert.equal(describeMissingSearchPath(join(root, 'escape', 'missing'), root), undefined);
    assert.equal(describeMissingSearchPath('../outside/missing', root), undefined);
    assert.equal(describeMissingSearchPath(join(root, 'src'), undefined), undefined);
  });
});

describe('describeReadWindow', () => {
  it('reports the line count and a window ending at the last line', () => {
    const text = describeReadWindow(join(root, 'lines.txt'), 99, 2, root);
    assert.match(text, /has 5 lines/);
    assert.match(text, /offset 99 is past the end/);
    assert.match(text, /starts at line 4/);
  });

  it('clamps the shifted window to line 1 when the limit exceeds the file', () => {
    const text = describeReadWindow(join(root, 'lines.txt'), 10, 50, root);
    assert.match(text, /starts at line 1/);
  });

  it('says nothing for a valid offset, missing file or unsafe root', () => {
    assert.equal(describeReadWindow(join(root, 'lines.txt'), 1, 2, root), undefined);
    assert.equal(describeReadWindow(join(root, 'lines.txt'), 5, 2, root), undefined);
    assert.equal(describeReadWindow(join(root, 'missing.txt'), 99, 2, root), undefined);
    assert.equal(describeReadWindow('../outside/secret.txt', 99, 2, root), undefined);
    assert.equal(describeReadWindow(join(root, 'lines.txt'), 99, 2, undefined), undefined);
  });
});

describe('removed repair exports', () => {
  it('exposes evidence functions only', () => {
    for (const name of ['repairReadPath', 'repairSearchPath', 'normalizePathArg', 'clampReadWindow', 'findNamed']) {
      assert.equal(Object.hasOwn(paths, name), false, name);
    }
    for (const name of ['describeMissingRead', 'describeMissingWorkdir', 'describeReadDirectory', 'describeMissingSearchPath', 'describeReadWindow']) {
      assert.equal(typeof paths[name], 'function', name);
    }
  });
});
