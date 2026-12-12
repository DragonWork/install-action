'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { assert, VERSION, validateManifest, writeCommand, failure } = require('../lib/common.cjs');
const { checkRegistry } = require('./check.cjs');
const { compareVersions, standaloneBinary } = require('./update-tools.cjs');
const { popularity } = require('./popularity.cjs');
const { tagRefs } = require('./github.cjs');

function commands(artifact) {
  return Object.keys(artifact.binaries).map(name => name.replace(/\.exe$/, ''));
}

function repositoryCommands(manifests) {
  const repositories = new Map();
  for (const manifest of manifests) {
    validateManifest(manifest);
    if (!repositories.has(manifest.repository)) repositories.set(manifest.repository, new Set());
    const names = repositories.get(manifest.repository);
    for (const artifact of Object.values(manifest.artifacts)) {
      for (const name of commands(artifact)) names.add(name);
    }
  }
  return repositories;
}

function catalogIndex(manifests, refs, catalog) {
  assert([2, 3].includes(catalog.schema) && catalog.yanked && typeof catalog.yanked === 'object'
    && !Array.isArray(catalog.yanked), 'Refresh the catalog with yank metadata before building the site.');
  const versions = [...refs.keys()].filter(tag => tag.startsWith('v') && VERSION.test(tag.slice(1)))
    .sort((a, b) => compareVersions(b.slice(1), a.slice(1)));
  assert(versions.length, 'No published installer tag.');
  const engine = { version: versions[0].slice(1), sha: refs.get(versions[0]) };
  assert(/^[a-f0-9]{40}$/.test(engine.sha), 'Invalid installer commit.');
  const repositories = repositoryCommands(manifests);
  const tools = manifests.map(manifest => {
    const platforms = Object.keys(manifest.artifacts).filter(platform => {
      const artifact = manifest.artifacts[platform];
      if (artifact.format !== 'binary') return true;
      // Older pins may name a sibling command from a different release of the same repository.
      const asset = decodeURIComponent(new URL(artifact.url).pathname.split('/').at(-1));
      return standaloneBinary(asset, manifest.name, commands(artifact))
        || !standaloneBinary(asset, manifest.name, [...repositories.get(manifest.repository)]);
    });
    const sha = refs.get(`${manifest.name}/v${manifest.version}`);
    assert(/^[a-f0-9]{40}$/.test(sha || ''), `Missing version tag for ${manifest.name}.`);
    const yanked = Object.hasOwn(catalog.yanked, manifest.name) ? catalog.yanked[manifest.name] : [];
    const stats = Object.hasOwn(catalog.crates || {}, manifest.name) ? catalog.crates[manifest.name] : {};
    assert(Array.isArray(yanked) && yanked.every(version => typeof version === 'string' && VERSION.test(version)), 'Invalid yank metadata.');
    return {
      name: manifest.name, version: manifest.version, sha,
      platforms: platforms.sort(),
      binaries: [...new Set(platforms.flatMap(platform => commands(manifest.artifacts[platform])))].sort(),
      yanked: yanked.includes(manifest.version),
      popularity: popularity(stats),
      recentDownloads: stats.recentDownloads ?? null,
    };
  }).filter(tool => tool.platforms.length).sort((a, b) => b.popularity - a.popularity || a.name.localeCompare(b.name, 'en'));
  assert(new Set(tools.map(tool => tool.name)).size === tools.length, 'Duplicate catalog tool.');
  return { schema: 1, engine, tools };
}

async function buildCatalog({ directory = path.resolve('registry'), output = path.resolve('_site'), refs } = {}) {
  const manifests = await checkRegistry(directory);
  const catalog = JSON.parse(await fs.readFile(path.join(directory, 'catalog.json'), 'utf8'));
  const index = catalogIndex(manifests, refs || await tagRefs(), catalog);
  const assets = ['index.html', 'style.css', 'catalog.mjs'];
  const allowed = new Set([...assets, 'tools.json', '.nojekyll', 'build-id.txt']);
  await fs.mkdir(output, { recursive: true });
  const stat = await fs.lstat(output);
  assert(stat.isDirectory() && !stat.isSymbolicLink()
    && (!process.getuid || stat.uid === process.getuid()), 'Unsafe site output directory.');
  const destination = await fs.realpath(output);
  assert(destination !== await fs.realpath(path.join(__dirname, '..', 'site'))
    && destination !== await fs.realpath(directory), 'Site output must not overwrite its source.');
  for (const entry of await fs.readdir(output, { withFileTypes: true })) {
    assert(allowed.has(entry.name) && entry.isFile(), 'Site output contains unrelated files.');
  }
  for (const file of assets) await fs.copyFile(path.join(__dirname, '..', 'site', file), path.join(output, file));
  await fs.writeFile(path.join(output, '.nojekyll'), '');
  // Rebuilding identical content should keep the deployment and its displayed timestamp.
  const fingerprint = createHash('sha256').update(JSON.stringify(index));
  for (const file of assets) fingerprint.update(await fs.readFile(path.join(output, file)));
  index.updatedAt = new Date().toISOString();
  await fs.writeFile(path.join(output, 'tools.json'), JSON.stringify(index) + '\n');
  await fs.writeFile(path.join(output, 'build-id.txt'), fingerprint.digest('hex') + '\n');
  console.log(`Built catalog: ${index.tools.length} tools; installer v${index.engine.version}.`);
  return index;
}

async function changed() {
  const expected = (await fs.readFile(path.join(process.env.SITE_DIR || '_site', 'build-id.txt'), 'utf8')).trim();
  let previous;
  try {
    const response = await fetch('https://dragonwork.github.io/install-action/build-id.txt', {
      cache: 'no-cache', redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) previous = (await response.text()).trim();
  } catch { /* Deploy when the existing fingerprint cannot be read. */ }
  await writeCommand(process.env.GITHUB_OUTPUT, 'changed', String(previous !== expected));
}

if (require.main === module) (process.argv[2] === 'changed' ? changed() : buildCatalog({
  directory: path.resolve(process.env.CRATES_DIR || 'registry'),
  output: path.resolve(process.env.SITE_DIR || '_site'),
})).catch(failure);
module.exports = { catalogIndex, buildCatalog, tagRefs };
