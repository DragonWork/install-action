'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { assert, VERSION, validateManifest, toolTag, writeCommand, failure } = require('../lib/common.cjs');
const { checkRegistry } = require('./check.cjs');
const { matchesArtifact } = require('../lib/standalone.cjs');
const { compareVersions } = require('./update-tools.cjs');
const { popularity } = require('./popularity.cjs');
const { tagRefs } = require('./github.cjs');

function commands(artifact) {
  return Object.keys(artifact.binaries).map(name => name.replace(/\.exe$/, ''));
}

function catalogIndex(manifests, refs, catalog) {
  assert([2, 3].includes(catalog.schema) && catalog.yanked && typeof catalog.yanked === 'object'
    && !Array.isArray(catalog.yanked), 'Refresh the catalog with yank metadata before building the site.');
  const versions = [...refs.keys()].filter(tag => tag.startsWith('v') && VERSION.test(tag.slice(1)))
    .sort((a, b) => compareVersions(b.slice(1), a.slice(1)));
  assert(versions.length, 'No published installer tag.');
  const engine = { version: versions[0].slice(1), sha: refs.get(versions[0]) };
  assert(/^[a-f0-9]{40}$/.test(engine.sha), 'Invalid installer commit.');
  const tools = manifests.map(manifest => {
    validateManifest(manifest);
    const platforms = Object.keys(manifest.artifacts).filter(platform => matchesArtifact(manifest, manifest.artifacts[platform]));
    const sha = refs.get(toolTag(manifest));
    assert(/^[a-f0-9]{40}$/.test(sha || ''), `Missing version tag for ${manifest.name}.`);
    const yanked = Object.hasOwn(catalog.yanked, manifest.name) ? catalog.yanked[manifest.name] : [];
    const stats = Object.hasOwn(catalog.crates || {}, manifest.name) ? catalog.crates[manifest.name] : {};
    assert(Array.isArray(yanked) && yanked.every(version => typeof version === 'string' && VERSION.test(version)), 'Invalid yank metadata.');
    return {
      name: manifest.name, version: manifest.version, sha,
      ...(manifest.revision && { revision: manifest.revision }),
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
  const allowed = new Set(['index.html', 'style.css', 'catalog.mjs', 'tools.json', '.nojekyll', 'build-id.txt']);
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
  const read = file => fs.readFile(path.join(__dirname, '..', 'site', file), 'utf8');
  const [template, style, script] = await Promise.all([read('index.html'), read('style.css'), read('catalog.mjs')]);
  assert(style.trim() && script.trim() && !/<\/style/i.test(style) && !/<\/script/i.test(script), 'Invalid inline catalog assets.');
  // Rebuilding identical content should keep the deployment and its displayed timestamp.
  const fingerprint = createHash('sha256').update(JSON.stringify(index)).update(template).update(style).update(script);
  index.updatedAt = new Date().toISOString();
  const json = JSON.stringify(index);
  // Pages can serve an empty asset even when the uploaded archive is intact.
  const hash = text => createHash('sha256').update(text).digest('base64');
  const fields = { style, script, styleHash: hash(style), scriptHash: hash(script), catalog: json.replaceAll('<', '\\u003c') };
  const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    assert(Object.hasOwn(fields, key), 'Unknown catalog template field.');
    return fields[key];
  });
  const write = (file, content) => fs.writeFile(path.join(output, file), content);
  await write('index.html', html);
  // Keep the original URLs available for cached HTML and direct downloads.
  await write('style.css', style);
  await write('catalog.mjs', script);
  await write('tools.json', json + '\n');
  await write('.nojekyll', '');
  await write('build-id.txt', fingerprint.digest('hex') + '\n');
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
