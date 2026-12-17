import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Whether the npm file list ships a path, including directory and single-glob entries. */
function ships(relativePath) {
  return pkg.files.some((entry) => {
    if (entry === relativePath) return true;
    if (entry === 'lib' && relativePath.startsWith('lib/')) return true;
    if (entry === 'docs' && relativePath.startsWith('docs/')) return true;
    if (entry === 'locale/*.json' && /^locale\/[^/]+\.json$/.test(relativePath)) return true;
    return false;
  });
}

/** Parse the locale files the plugin manager reads without activating the plugin. */
function meta(locale) {
  return JSON.parse(readFileSync(join(root, locale), 'utf8'));
}

/** The single image line an official detail document may contain. */
function detailImage(document) {
  const lines = document.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  assert.equal(lines.length, 1, 'a detail document holds exactly one image line');
  const match = /^!\[([^\]]+)\]\(([^)]+)\)$/.exec(lines[0]);
  assert.ok(match, 'the line is a Markdown image with alt text');
  return match[2];
}

/** Self-contained feature and icon artwork constraints from the DSH plugin guide. */
function assertDrawing(file, width, height) {
  assert.ok(statSync(join(root, file)).size <= 5 * 1024 * 1024, file + ' stays under the image limit');
  const svg = readFileSync(join(root, file), 'utf8');
  assert.match(svg, new RegExp('<svg[^>]*width="' + width + '"[^>]*height="' + height + '"'));
  for (const banned of ['<script', '<style', '<text', '<foreignObject', '<image', ' onload=']) {
    assert.equal(svg.includes(banned), false, file + ' must not contain ' + banned);
  }
  assert.equal(/href="https?:|url\(https?:/.test(svg), false, file + ' must not load remote resources');
}

describe('DSH bundle manifest', () => {
  it('is a distributable Host-only bundle', () => {
    assert.equal(pkg.private, undefined, 'a Git or npm package intended for other users must not be private');
    assert.equal(pkg.type, 'module');
    assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
    assert.equal(pkg.dsh.manifestVersion, 1);
    assert.ok(existsSync(join(root, 'cordis.patch.yml')), 'the declared patch exists');
    assert.equal(pkg.exports['./icon'], './icon.svg');
    assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
    assert.equal(pkg.exports['.'], './lib/index.js');
  });

  it('declares a concrete DSH range with a prerelease lower bound', () => {
    assert.match(pkg.engines.dsh, /^\^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    assert.match(pkg.license, /^MIT$/);
  });

  it('ships every runtime module, locale, document and asset', () => {
    for (const file of readdirSync(join(root, 'lib')).filter((name) => name.endsWith('.js'))) {
      assert.ok(ships('lib/' + file), file + ' is missing from files');
    }
    for (const file of readdirSync(join(root, 'locale')).filter((name) => name.endsWith('.json'))) {
      assert.ok(ships('locale/' + file), file + ' is missing from files');
    }
    for (const file of ['cordis.patch.yml', 'icon.svg', 'README.md', 'README.zh.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
      assert.ok(ships(file), file + ' is missing from files');
    }
    for (const file of readdirSync(join(root, 'docs'))) {
      assert.ok(ships('docs/' + file), 'docs/' + file + ' is missing from files');
    }
  });

  it('keeps the developer scanner and local baseline out of the package', () => {
    assert.equal(ships('tools/scan-ptc-errors.mjs'), false);
    assert.equal(ships('test/scan.test.mjs'), false);
    const ignored = readFileSync(join(root, '.gitignore'), 'utf8');
    assert.match(ignored, /^tools\/ptc-error-baseline\.json$/m);
  });
});

describe('display metadata', () => {
  it('has title, description and a safe single-image detail page in every locale', () => {
    for (const locale of ['locale/en.json', 'locale/zh.json']) {
      const { meta: display } = meta(locale);
      assert.ok(display.title.trim().length > 0, locale + ' needs a title');
      assert.ok(display.description.trim().length > 0, locale + ' needs a description');
      assert.match(display.description, /Plugins|插件/, locale + ' names where to enable the plugin');
      assert.match(display.detail, /^docs\/[A-Za-z0-9._-]+\.md$/, locale + ' names a relative Markdown document');
      assert.equal(isAbsolute(display.detail), false);
      assert.equal(normalize(display.detail).startsWith('..'), false);
      assert.ok(existsSync(join(root, display.detail)), display.detail + ' exists');
      const document = readFileSync(join(root, display.detail), 'utf8');
      const image = detailImage(document);
      assert.equal(isAbsolute(image), false, 'the detail image is relative');
      assert.equal(normalize(image).startsWith('..'), false, 'the detail image stays inside the package');
      assert.ok(existsSync(join(root, 'docs', image)), image + ' exists beside the detail document');
      assertDrawing(join('docs', image), 640, 300);
    }
  });

  it('provides a 36-unit icon that stays under the icon size limit', () => {
    assert.ok(statSync(join(root, 'icon.svg')).size <= 256 * 1024);
    assertDrawing('icon.svg', 36, 36);
  });
});
