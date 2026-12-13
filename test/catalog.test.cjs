'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { buildCatalog, catalogIndex } = require('../scripts/build-catalog.cjs');
const { sample } = require('./fixtures.cjs');
const { popularity } = require('../scripts/popularity.cjs');

test('catalog builds a self-contained page and only content changes require a deployment', async t => {
  const directory = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'install-action-pages-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  const output = path.join(directory, '_site');
  const refs = new Map([['v1.0.0', 'a'.repeat(40)]]);
  await fs.writeFile(path.join(directory, 'catalog.json'), JSON.stringify({ schema: 3, yanked: {}, modified: '2020-01-01' }));
  const start = Date.now();
  const build = () => buildCatalog({ directory, output, refs });
  const fingerprint = () => fs.readFile(path.join(output, 'build-id.txt'), 'utf8');
  await build();
  const data = JSON.parse(await fs.readFile(path.join(output, 'tools.json')));
  assert(Date.parse(data.updatedAt) >= start && Date.parse(data.updatedAt) <= Date.now());
  await t.test('the page embeds the catalog and permits only its own inline assets', async () => {
    const html = await fs.readFile(path.join(output, 'index.html'), 'utf8');
    assert.doesNotMatch(html, /<link rel="stylesheet"|<script[^>]+src=|unsafe-inline|\{\{\w+\}\}/);
    const embedded = html.match(/<script id="catalog-data" type="application\/json">([\s\S]*?)<\/script>/)[1];
    assert.deepEqual(JSON.parse(embedded), data);
    for (const [type, file, tag] of [['style', 'style.css', 'style'], ['script', 'catalog.mjs', 'script type="module"']]) {
      const source = await fs.readFile(path.join(__dirname, '..', 'site', file), 'utf8');
      assert(source.trim() && html.includes(`<${tag}>${source}</${type}>`));
      const hash = createHash('sha256').update(source).digest('base64');
      assert(html.includes(`${type}-src 'sha256-${hash}'`));
    }
  });
  const original = await fingerprint();
  await build();
  assert.equal(await fingerprint(), original);
  refs.set('v1.1.0', 'b'.repeat(40));
  await build();
  assert.notEqual(await fingerprint(), original);
});

test('catalog pins come from installer and tool version tags, with yank status retained', () => {
  const { manifest } = sample();
  const refs = new Map([
    ['v1.0.3', 'a'.repeat(40)], ['v1.1.0', 'b'.repeat(40)],
    ['sample-cli/v1.0.0', 'c'.repeat(40)], ['other/v99.0.0', 'd'.repeat(40)],
  ]);
  const data = catalogIndex([manifest], refs, { schema: 2, yanked: { 'sample-cli': ['1.0.0'] } });
  assert.deepEqual(data.engine, { version: '1.1.0', sha: 'b'.repeat(40) });
  assert.equal(data.tools[0].sha, 'c'.repeat(40));
  assert.equal(data.tools[0].yanked, true);
  refs.delete('sample-cli/v1.0.0');
  assert.throws(() => catalogIndex([manifest], refs, { schema: 2, yanked: {} }), /Missing version tag/);
  manifest.name = 'constructor';
  refs.set('constructor/v1.0.0', 'e'.repeat(40));
  assert.equal(catalogIndex([manifest], refs, { schema: 2, yanked: {} }).tools[0].yanked, false);
});

test('the catalog omits mismatched standalone pins without hiding valid platforms', () => {
  const { manifest } = sample();
  const linux = manifest.artifacts['linux-x64'];
  manifest.artifacts['win32-x64'] = {
    ...linux, format: 'binary', url: linux.url.replace('sample-cli.tar.gz', 'other-x64.exe'),
    binaries: { 'sample-cli.exe': { path: 'other-x64.exe', sha256: linux.sha256 } },
  };
  const other = structuredClone(manifest);
  other.name = 'other';
  delete other.artifacts['linux-x64'];
  other.artifacts['win32-x64'].binaries = { 'other.exe': { path: 'other-x64.exe', sha256: linux.sha256 } };
  const refs = new Map([['v1.0.0', 'a'.repeat(40)], ['sample-cli/v1.0.0', 'b'.repeat(40)], ['other/v1.0.0', 'c'.repeat(40)]]);
  const tools = (...items) => catalogIndex(items, refs, { schema: 3, yanked: {} }).tools;
  assert.deepEqual(tools(manifest)[0].platforms, ['linux-x64']);
  assert.deepEqual(tools(manifest, other).map(tool => tool.platforms), [['win32-x64'], ['linux-x64']]);
  other.version = '1.1.0';
  other.artifacts['win32-x64'].releaseTag = 'v1.1.0';
  other.artifacts['win32-x64'].url = other.artifacts['win32-x64'].url.replace('v1.0.0', 'v1.1.0');
  refs.set('other/v1.1.0', 'd'.repeat(40));
  delete manifest.artifacts['linux-x64'];
  assert.deepEqual(tools(manifest, other).map(tool => tool.name), ['other']);
});

test('a revised manifest requires its own immutable tag and keeps the crate version', async () => {
  const { installationSteps } = await import('../site/catalog.mjs');
  const { manifest } = sample();
  const refs = new Map([['v1.2.3', 'a'.repeat(40)], ['sample-cli/v1.0.0', 'b'.repeat(40)]]);
  const build = () => catalogIndex([manifest], refs, { schema: 3, yanked: { 'sample-cli': ['1.0.0'] } });
  manifest.revision = 1;
  assert.throws(build, /Missing version tag/);
  refs.set('sample-cli/v1.0.0+rev.1', 'c'.repeat(40));
  const { engine, tools: [tool] } = build();
  assert.equal(tool.version, '1.0.0');
  assert(tool.yanked);
  assert(installationSteps(engine, tool).includes(`@${'c'.repeat(40)} # sample-cli/v1.0.0+rev.1`));
  manifest.revision = 0;
  assert.throws(build, /Invalid manifest revision/);
  assert.throws(() => installationSteps(engine, { ...tool, revision: '1\nrun: bad' }));
});

test('search combines crate names, executable names, and platform filters', async () => {
  const { filterTools } = await import('../site/catalog.mjs');
  const tools = [
    { name: 'git-cliff', binaries: ['git-cliff', 'git-cliff-mangen'], platforms: ['linux-x64', 'darwin-arm64'], popularity: 2 },
    { name: 'b3sum', binaries: ['b3sum'], platforms: ['linux-x64'], popularity: 1 },
  ];
  assert.deepEqual(filterTools(tools, ' GIT cliff ', 'darwin-arm64'), [tools[0]]);
  assert.deepEqual(filterTools(tools, 'mangen', ''), [tools[0]]);
  assert.deepEqual(filterTools(tools, 'b3sum', 'darwin-arm64'), []);
  assert.deepEqual(filterTools(tools, '', ''), tools);
  assert.deepEqual(filterTools(tools, '', '', 'name'), [tools[1], tools[0]]);
});

test('popularity favors current use, retains lifetime use, and caps release activity', () => {
  const active = { recentDownloads: 10000, downloads: 100000, recentVersions: 4 };
  const dormant = { recentDownloads: 10, downloads: 1000000, recentVersions: 0 };
  assert(popularity(active) > popularity(dormant));
  assert(popularity({ ...active, downloads: 200000 }) > popularity(active));
  assert(popularity(active) > popularity({ ...active, recentVersions: 0 }));
  assert.equal(popularity({ ...active, recentVersions: 12 }), popularity({ ...active, recentVersions: 10000 }));
  assert.equal(popularity({ downloads: -1, recentDownloads: NaN }), 0);
  const { manifest } = sample();
  const other = { ...manifest, name: 'another-cli' };
  const refs = new Map([['v1.1.0', 'a'.repeat(40)], ['sample-cli/v1.0.0', 'b'.repeat(40)], ['another-cli/v1.0.0', 'c'.repeat(40)]]);
  const index = catalogIndex([manifest, other], refs, { schema: 3, yanked: {}, crates: {
    'sample-cli': active, 'another-cli': dormant,
  } });
  assert.deepEqual(index.tools.map(tool => tool.name), ['sample-cli', 'another-cli']);
  assert.equal(index.tools[0].recentDownloads, active.recentDownloads);
});

test('copyable steps use independent full SHAs and reject malformed references', async () => {
  const { installationSteps } = await import('../site/catalog.mjs');
  const engine = { version: '1.1.0', sha: 'a'.repeat(40) };
  const tool = { name: 'git-cliff', version: '2.14.2', sha: 'b'.repeat(40) };
  const snippet = installationSteps(engine, tool);
  assert(snippet.includes(`DragonWork/install-action@${engine.sha} # v1.1.0`));
  assert(snippet.includes(`DragonWork/install-action/tools/git-cliff@${tool.sha} # git-cliff/v2.14.2`));
  assert.throws(() => installationSteps(engine, { ...tool, sha: 'main' }));
  assert.throws(() => installationSteps(engine, { ...tool, name: 'git-cliff\nrun: injected' }));
});
