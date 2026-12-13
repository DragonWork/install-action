'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { signedCommit, tagCommit, release, assertMainContains } = require('../scripts/github.cjs');
const { wrapper, compareVersions, repositoryOf, probeReleases, publicationBudget,
  prepareShard, mergePrepared, catalogProgress, assetCandidates, assetFormat, nativeBinary,
  generate, planUpdate } = require('../scripts/update-tools.cjs');
const { main: publishTools } = require('../scripts/publish-tools.cjs');
const { prepare: prepareHistorical, publish: publishHistorical } = require('../scripts/backfill-version.cjs');
const { sample, executable, universal, tar } = require('./fixtures.cjs');
const { binaryPlatforms } = require('../scripts/binaries.cjs');
const { validationMatrix, ciMatrix } = require('../scripts/workflow-matrix.cjs');

test('validation runs only on published platforms and runtime changes retain full CI coverage', () => {
  const { manifest } = sample();
  assert.deepEqual(validationMatrix([manifest]), ['ubuntu-26.04']);
  assert.deepEqual(validationMatrix([{ artifacts: { 'darwin-x64': {}, 'darwin-arm64': {} } }]), ['macos-15-intel', 'macos-15']);
  assert.deepEqual(validationMatrix([]), []);
  assert.throws(() => validationMatrix([{ artifacts: { 'linux-unknown': {} } }]));
  assert.deepEqual(ciMatrix(['scripts/update-tools.cjs']), ['ubuntu-26.04']);
  assert.equal(ciMatrix(['lib/common.cjs']).length, 6);
  assert.equal(ciMatrix(undefined).length, 6);
});

test('validated publications survive later main commits but reject divergent history', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const source = 'a'.repeat(40), current = 'b'.repeat(40);
  let ancestor = source;
  global.fetch = async url => {
    if (url.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: current } });
    assert(url.endsWith(`/compare/${source}...${current}`));
    return Response.json({ merge_base_commit: { sha: ancestor } });
  };
  await assertMainContains('DragonWork/install-action', source);
  ancestor = 'c'.repeat(40);
  await assert.rejects(assertMainContains('DragonWork/install-action', source), /no longer on main/);
});

test('backfilling a verified existing version skips downloads and validation jobs', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'install-action-backfill-'));
  const originalFetch = global.fetch, originalEnv = { ...process.env };
  t.after(async () => {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await fs.rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, { GITHUB_REPOSITORY: 'DragonWork/install-action', GITHUB_REF: 'refs/heads/main',
    CRATE_NAME: 'sample-cli', CRATE_VERSION: '1.0.0', GITHUB_OUTPUT: path.join(root, 'output') });
  const { manifest } = sample();
  global.fetch = async url => {
    assert(url.startsWith('https://api.github.com/repos/DragonWork/install-action/'));
    if (url.includes('/git/ref/')) return Response.json({ object: { type: 'commit', sha: 'a'.repeat(40) } });
    if (url.includes('/commits/')) return Response.json({ commit: { verification: { verified: true } }, author: { login: 'github-actions[bot]' },
      files: [{ filename: 'tools/sample-cli/manifest.json' }, { filename: 'tools/sample-cli/action.yml' }] });
    if (url.includes('/contents/tools/sample-cli/action.yml?ref=')) return Response.json({ content: Buffer.from(wrapper('sample-cli')).toString('base64') });
    assert(url.includes('/contents/tools/sample-cli/manifest.json?ref='));
    return Response.json({ content: Buffer.from(JSON.stringify(manifest)).toString('base64') });
  };
  await prepareHistorical(path.join(root, 'registry'));
  assert.match(await fs.readFile(process.env.GITHUB_OUTPUT, 'utf8'), /work=false/);
  await assert.rejects(fs.stat(path.join(root, 'registry')), { code: 'ENOENT' });
});

test('manual backfills accept low-download crates while rejecting yanked or non-CLI versions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'install-action-manual-backfill-'));
  const originalFetch = global.fetch, originalEnv = { ...process.env };
  t.after(async () => {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await fs.rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, { GITHUB_REPOSITORY: 'DragonWork/install-action', GITHUB_REF: 'refs/heads/main',
    CRATE_NAME: 'upki-cli', CRATE_VERSION: '1.0.0', GITHUB_OUTPUT: path.join(root, 'output') });
  const bytes = executable('linux-x64');
  const url = 'https://github.com/example/upki/releases/download/v1.0.0/upki-cli_linux_x64_bin';
  const selected = { num: '1.0.0', yanked: false, bin_names: ['upki'] };
  global.fetch = async request => {
    if (request.includes('/git/ref/tags/')) return Response.json({}, { status: 404 });
    if (request === 'https://crates.io/api/v1/crates/upki-cli') return Response.json({
      crate: { id: 'upki-cli', downloads: 1, repository: 'https://github.com/example/upki' }, versions: [selected],
    });
    if (request === 'https://api.github.com/graphql') return Response.json({ data: { repository: { nameWithOwner: 'example/upki' } } });
    if (request.endsWith('/releases/tags/v1.0.0')) return Response.json({ tag_name: 'v1.0.0', assets: [{
      name: 'upki-cli_linux_x64_bin', state: 'uploaded', size: bytes.length, browser_download_url: url,
    }] });
    if (request.endsWith('/git/ref/heads/crates.io')) return Response.json({ object: { sha: 'a'.repeat(40) } });
    assert.equal(request, url);
    return new Response(bytes);
  };
  const directory = path.join(root, 'registry');
  await prepareHistorical(directory);
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'tools/upki-cli/manifest.json')));
  assert.equal(manifest.version, '1.0.0');
  assert.deepEqual(Object.keys(manifest.artifacts['linux-x64'].binaries), ['upki']);
  assert.match(await fs.readFile(process.env.GITHUB_OUTPUT, 'utf8'), /work=true/);
  selected.yanked = true;
  await assert.rejects(prepareHistorical(path.join(root, 'yanked')), /non-yanked CLI/);
  selected.yanked = false;
  selected.bin_names = [];
  await assert.rejects(prepareHistorical(path.join(root, 'library')), /non-yanked CLI/);
});

test('crate wrappers call the selected engine without embedding its version', () => {
  const text = wrapper('cargo_example');
  assert.match(text, /"\$DW_INSTALL_NODE" "\$DW_INSTALL_ENGINE" "\$DW_MANIFEST"/);
  assert.doesNotMatch(text, /uses:|@main|@v1/);
  assert.throws(() => wrapper('foo\nrun: bad'));
});

test('release selection compares semantic versions and constrains repository URLs', () => {
  assert(compareVersions('2.10.0', '2.9.9') > 0);
  assert(compareVersions('2.10.0', '3.0.0') < 0);
  assert.equal(repositoryOf('https://github.com/orhun/git-cliff.git'), 'orhun/git-cliff');
  assert.equal(repositoryOf('https://github.com.evil.test/orhun/git-cliff'), undefined);
  assert.equal(repositoryOf('https://github.com/example/project/tree/main/crates/cli'), 'example/project');
  assert.equal(repositoryOf('https://github.com/example/project?url=other'), undefined);
});

test('publication batches leave room for API checks and priority lookups', () => {
  assert.equal(publicationBudget(99, 100), 0);
  assert.equal(publicationBudget(900, 100), 100);
  assert.equal(publicationBudget(500, 100), 50);
  assert.equal(publicationBudget(700, 100, true), 50);
});

test('multiple release variants select the ordinary package and platform archive', () => {
  const assets = names => names.map(name => ({ name, state: 'uploaded' }));
  const select = (name, names, platform = 'linux-x64') => assetCandidates(assets(names), platform, name, [name])[0].name;
  assert.equal(select('cargo-binstall', [
    'cargo-binstall-x86_64-unknown-linux-musl.full.tgz',
    'cargo-binstall-x86_64-unknown-linux-musl.tgz',
  ]), 'cargo-binstall-x86_64-unknown-linux-musl.tgz');
  assert.equal(select('zellij', [
    'zellij-no-web-x86_64-unknown-linux-musl.tar.gz',
    'zellij-x86_64-unknown-linux-musl.tar.gz',
  ]), 'zellij-x86_64-unknown-linux-musl.tar.gz');
  assert.equal(select('atuin', [
    'atuin-server-x86_64-unknown-linux-musl.tar.gz',
    'atuin-x86_64-unknown-linux-musl.tar.gz',
  ]), 'atuin-x86_64-unknown-linux-musl.tar.gz');
  assert.equal(select('eza', ['eza_x86_64-unknown-linux-musl.zip', 'eza_x86_64-unknown-linux-musl.tar.gz']),
    'eza_x86_64-unknown-linux-musl.tar.gz');
  assert.equal(select('b3sum', ['b3sum_macos_x64_bin', 'b3sum_linux_x64_bin']), 'b3sum_linux_x64_bin');
  assert.equal(assetFormat('b3sum_windows_x64_bin.exe'), 'binary');
  assert.equal(assetFormat('tool-installer.exe'), null);
  assert.equal(nativeBinary(Buffer.from('not an executable'), 'linux-x64'), false);
  assert.deepEqual(assetCandidates(assets(['tool-x86_64-linux-android.tar.gz']), 'linux-x64', 'tool', ['tool']), []);
  assert.equal(select('android-tools', ['android-tools-x86_64-unknown-linux-musl.tar.gz']),
    'android-tools-x86_64-unknown-linux-musl.tar.gz');
  assert.equal(select('tool', ['tool-linux-1.0.0.tgz']), 'tool-linux-1.0.0.tgz');
  assert.equal(select('tool', ['tool-macos-1.0.0.tgz'], 'darwin-arm64'), 'tool-macos-1.0.0.tgz');
  assert.equal(select('tool', ['tool_1.0.0_amd64.deb']), 'tool_1.0.0_amd64.deb');
  assert.equal(assetFormat('tool-x86_64-unknown-linux-musl'), 'binary');
  assert.equal(assetFormat('tool-linux'), 'binary');
  assert.equal(assetFormat('tool-linux.sha256'), null);
  for (const [extension, format] of Object.entries({ tbz2: 'tar.bz2', 'tar.bz': 'tar.bz2', txz: 'tar.xz', tzst: 'tar.zst', tzstd: 'tar.zst', tar: 'tar' })) {
    assert.equal(assetFormat(`tool-linux-x64.${extension}`), format);
  }
  assert.deepEqual(assetCandidates(assets(['tool-armv7-linux.tar.gz']), 'linux-x64', 'tool', ['tool']), []);
});

test('native headers determine supported CPUs, including both universal macOS slices', () => {
  for (const platform of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64', 'win32-arm64']) {
    assert.deepEqual(binaryPlatforms(executable(platform)), [platform]);
  }
  for (const wide of [false, true]) assert.deepEqual(binaryPlatforms(universal(wide)), ['darwin-x64', 'darwin-arm64']);
  const truncated = universal();
  truncated.writeUInt32BE(truncated.length + 1, 16);
  assert.deepEqual(binaryPlatforms(truncated), []);
  const object = executable('linux-x64');
  object.writeUInt16LE(1, 16);
  assert.deepEqual(binaryPlatforms(object), []);
  assert.deepEqual(binaryPlatforms(Buffer.from('cafebabe00000034', 'hex')), []);
  assert.equal(nativeBinary(executable('linux-arm64'), 'linux-x64'), false);
});

test('unlabelled CPUs and optional binaries are resolved from executable contents', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const data = new Map([
    ['sample-cli-linux-1.0.0.tgz', tar({ 'sample-cli': executable('linux-x64') })],
    ['sample-cli-macos-1.0.0.tgz', tar({ 'sample-cli': universal() })],
  ]);
  let downloads = 0;
  global.fetch = async url => {
    downloads++;
    return new Response(data.get(url.split('/').at(-1)));
  };
  const release = { repository: 'example/sample-cli', tag_name: 'v1.0.0', assets: [...data].map(([name, bytes]) => ({
    name, state: 'uploaded', size: bytes.length, browser_download_url: `https://github.com/example/sample-cli/releases/download/v1.0.0/${name}`,
  })) };
  release.assets.unshift({ name: 'sample-cli-src.tar.gz', state: 'uploaded', size: 200_000_000,
    browser_download_url: 'https://github.com/example/sample-cli/releases/download/v1.0.0/sample-cli-src.tar.gz' });
  const record = { downloads: 10000, version: '1.0.0', repository: 'https://github.com/example/sample-cli', binaries: ['sample-cli', 'optional-server'] };
  const { manifest } = await generate('sample-cli', null, { record, release });
  assert.deepEqual(Object.keys(manifest.artifacts), ['linux-x64', 'darwin-x64', 'darwin-arm64']);
  assert.deepEqual(Object.keys(manifest.artifacts['linux-x64'].binaries), ['sample-cli']);
  assert.equal(downloads, 2);
  assert.equal(manifest.artifacts['darwin-x64'].sha256, manifest.artifacts['darwin-arm64'].sha256);
});

test('standalone downloads match the requested command in a multi-tool release', async t => {
  const bytes = executable('win32-x64');
  const names = ['x86_64-pc-windows-msvc-cpz.exe', 'x86_64-pc-windows-msvc-rmz.exe'];
  const release = { repository: 'example/fuc', tag_name: '3.2.1', assets: names.map(name => ({
    name, state: 'uploaded', size: bytes.length, browser_download_url: `https://github.com/example/fuc/releases/download/3.2.1/${name}`,
  })) };
  const record = { version: '3.2.1', downloads: 10000, repository: 'https://github.com/example/fuc', binaries: ['rmz'] };
  const fetcher = t.mock.method(global, 'fetch', async url => {
    assert.equal(url, release.assets[1].browser_download_url);
    return new Response(bytes);
  });
  const { manifest } = await generate('rmz', null, { record, release });
  assert.equal(manifest.artifacts['win32-x64'].binaries['rmz.exe'].path, names[1]);
  release.assets.pop();
  await assert.rejects(generate('rmz', null, { record, release }), /No prebuilt/);
  assert.equal(fetcher.mock.callCount(), 1);
});

test('a misleading CPU filename cannot publish the wrong architecture', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const bytes = executable('linux-arm64');
  global.fetch = async () => new Response(bytes);
  await assert.rejects(generate('sample-cli', null, {
    record: { downloads: 10000, version: '1.0.0', repository: 'https://github.com/example/sample-cli', binaries: ['sample-cli'] },
    release: { repository: 'example/sample-cli', tag_name: 'v1.0.0', assets: [{ name: 'sample-cli-linux-x64', state: 'uploaded',
      size: bytes.length, browser_download_url: 'https://github.com/example/sample-cli/releases/download/v1.0.0/sample-cli-linux-x64' }] },
  }), /No prebuilt platform artifacts/);
});

test('automatic generation retains the download threshold for catalog records and live metadata', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  await assert.rejects(generate('upki-cli', null, { record: { downloads: 9999 } }), /fewer than 10,000/);
  let lookups = 0;
  global.fetch = async request => {
    lookups++;
    assert.equal(request, 'https://crates.io/api/v1/crates/upki-cli');
    return Response.json({ crate: { id: 'upki-cli', downloads: 9999 } });
  };
  await assert.rejects(generate('upki-cli', null), /fewer than 10,000/);
  assert.equal(lookups, 1);
});

test('a manual addition below the threshold gets its next release in a scheduled batch', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'install-action-manual-update-'));
  const originalFetch = global.fetch, originalEnv = { ...process.env };
  t.after(async () => {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await fs.rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, { CRATE_NAMES: 'upki-cli', GITHUB_OUTPUT: path.join(root, 'output') });
  for (const key of ['CRATE_BATCH_SIZE', 'CRATE_PROBE_SIZE', 'DISCOVER_RELEASES']) delete process.env[key];
  const bytes = executable('linux-x64');
  const release = (name, repository, tag = 'v1.0.0') => ({ repository, tag_name: tag, assets: [{
    name: `${name}_linux_x64_bin`, state: 'uploaded', size: bytes.length,
    browser_download_url: `https://github.com/${repository}/releases/download/${tag}/${name}_linux_x64_bin`,
  }] });
  const record = { version: '1.0.0', downloads: 10000, binaries: ['sample-cli'], repository: 'https://github.com/example/sample-cli' };
  await fs.writeFile(path.join(root, 'catalog.json'), JSON.stringify({ minimumDownloads: 10000, crates: { 'sample-cli': record } }));
  await fs.writeFile(path.join(root, 'catalog-state.json'), JSON.stringify({ 'sample-cli': {
    version: '1.0.0', resolverRevision: 4, release: release('sample-cli', 'example/sample-cli'),
  } }));
  const nextRelease = release('upki-cli', 'example/upki', 'v1.0.1');
  global.fetch = async (request, options) => {
    if (request.endsWith('/rate_limit')) return Response.json({ resources: { core: { remaining: 1000 } } });
    if (request === 'https://crates.io/api/v1/crates/upki-cli') return Response.json({
      crate: { id: 'upki-cli', downloads: 1, repository: 'https://github.com/example/upki' },
      versions: [
        { num: '3.0.0-beta.1', yanked: false, bin_names: ['upki'] },
        { num: '2.0.0', yanked: true, bin_names: ['upki'] },
        { num: '1.0.0', yanked: false, bin_names: ['upki'] },
      ],
    });
    if (request === 'https://api.github.com/graphql') {
      const { query, variables } = JSON.parse(options.body);
      if (variables?.ids) return Response.json({ data: { nodes: [{ id: 'release', releaseAssets: { nodes: [{
        name: nextRelease.assets[0].name, downloadUrl: nextRelease.assets[0].browser_download_url, size: bytes.length,
      }] } }] } });
      if (query.includes('r0:')) return Response.json({ data: { r0: { nameWithOwner: 'example/upki',
        t0: { id: 'release', tagName: 'v1.0.1', releaseAssets: { totalCount: 1 } } } } });
      return Response.json({ data: { repository: { nameWithOwner: 'example/upki' } } });
    }
    if (request.endsWith('/releases/tags/v1.0.0')) return Response.json(release('upki-cli', 'example/upki'));
    assert([release('upki-cli', 'example/upki'), nextRelease].some(value => value.assets[0].browser_download_url === request));
    return new Response(bytes);
  };
  const plan = await planUpdate(root);
  assert.deepEqual(plan.names, ['upki-cli']);
  const output = path.join(root, 'prepared');
  for (let shard = 0; shard < plan.shards; shard++) {
    const report = await prepareShard(root, output, shard);
    assert.deepEqual(report.failures, {});
  }
  await mergePrepared(root, output);
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'tools/upki-cli/manifest.json')));
  assert.equal(manifest.version, '1.0.0');
  assert.deepEqual(Object.keys(manifest.artifacts['linux-x64'].binaries), ['upki']);
  delete process.env.CRATE_NAMES;
  process.env.CRATE_BATCH_SIZE = '1';
  await fs.writeFile(path.join(root, 'catalog.json'), JSON.stringify({ minimumDownloads: 10000, crates: {
    'sample-cli': record, 'upki-cli': { version: '1.0.1', downloads: 2, binaries: ['upki'], repository: 'https://github.com/example/upki' },
  } }));
  assert.deepEqual((await planUpdate(root)).names, ['upki-cli']);
  assert.deepEqual((await prepareShard(root, output, 0)).failures, {});
  await mergePrepared(root, output);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'tools/upki-cli/manifest.json'))).version, '1.0.1');
});

test('bulk discovery batches release lookups and records unavailable repositories', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  let calls = 0;
  global.fetch = async (_url, options) => {
    calls++;
    if (JSON.parse(options.body).variables?.ids) {
      return Response.json({ data: { nodes: [{ id: 'release-1', releaseAssets: { nodes: [{
        name: 'tool-x86_64-unknown-linux-musl.tar.gz', downloadUrl: 'https://github.com/example/tool/releases/download/v1.0.0/tool.tar.gz', size: 10, digest: null,
      }] } }], rateLimit: { remaining: 899 } } });
    }
    assert.match(JSON.parse(options.body).query, /release\(tagName:"v1.0.0"\)/);
    assert.doesNotMatch(JSON.parse(options.body).query, /downloadUrl/);
    return Response.json({ data: {
      r0: { nameWithOwner: 'example/tool', t0: { id: 'release-1', tagName: 'v1.0.0', isDraft: false, isPrerelease: false,
        releaseAssets: { totalCount: 1 } } },
      rateLimit: { remaining: 900 },
    } });
  };
  const state = {};
  await probeReleases({ crates: {
    cli: { version: '1.0.0', repository: 'https://github.com/example/cli' },
    other: { version: '1.0.0', repository: 'https://example.com/project' },
  } }, state, {});
  assert.equal(calls, 2);
  assert.equal(state.cli.release.tag_name, 'v1.0.0');
  assert.equal(state.cli.release.repository, 'example/tool');
  assert.match(state.other.reason, /No GitHub/);
});

test('partial API failures remain retryable instead of becoming missing releases', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  global.fetch = async () => Response.json({ data: { r0: null, rateLimit: { remaining: 900 } }, errors: [{
    type: 'RATE_LIMITED', message: 'Release lookup temporarily unavailable', path: ['r0'],
  }] });
  const catalog = { crates: { cli: { version: '1.0.0', repository: 'https://github.com/example/cli' } } };
  const state = {};
  await probeReleases(catalog, state, {});
  assert.equal(state.cli.retryable, true);
  assert.match(state.cli.reason, /temporarily unavailable/);
  assert.equal(catalogProgress(catalog, state, {}).remaining, 1);
  global.fetch = async () => Response.json({ data: { r0: null, rateLimit: { remaining: 900 } }, errors: [{
    type: 'NOT_FOUND', message: 'Could not resolve to a Repository', path: ['r0'],
  }] });
  const missing = {};
  await probeReleases(catalog, missing, {});
  assert.equal(missing.cli.retryable, undefined);
  assert.match(missing.cli.reason, /No public upstream/);
  assert.equal(catalogProgress(catalog, missing, {}).remaining, 0);
});

test('large discovery sets use bounded queries instead of exceeding GitHub resource limits', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  let calls = 0;
  global.fetch = async (_url, options) => {
    const query = JSON.parse(options.body).query;
    const aliases = [...query.matchAll(/(r\d+): repository\(/g)].map(match => match[1]);
    assert(aliases.length <= 10);
    calls++;
    return Response.json({ data: { ...Object.fromEntries(aliases.map(alias => [alias, { nameWithOwner: 'example/cli', t0: null }])),
      rateLimit: { remaining: 900 } } });
  };
  const crates = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`cli-${index}`, {
    version: '1.0.0', repository: 'https://github.com/example/cli',
  }]));
  const state = {};
  await probeReleases({ crates }, state, {}, 11);
  assert.equal(calls, 2);
  assert.equal(Object.keys(state).length, 11);
});

test('renamed repositories and canonical capitalization produce valid manifests', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const binary = executable('linux-x64');
  const url = 'https://github.com/Canonical/sample-cli/releases/download/v1.0.0/sample-cli_linux_x64_bin';
  const release = { tag_name: 'v1.0.0', draft: false, prerelease: false, assets: [{
    name: 'sample-cli_linux_x64_bin', browser_download_url: url, size: binary.length, state: 'uploaded',
  }] };
  let lookups = 0;
  global.fetch = async (request, options) => {
    if (request === 'https://api.github.com/graphql') {
      lookups++;
      assert.match(JSON.parse(options.body).query, /owner:"old-owner"/);
      return Response.json({ data: { repository: { nameWithOwner: 'Canonical/sample-cli' } } });
    }
    if (request === 'https://api.github.com/repos/Canonical/sample-cli/releases/tags/v1.0.0') return Response.json(release);
    assert.equal(request, url);
    return new Response(binary);
  };
  const record = { version: '1.0.0', binaries: ['sample-cli'], downloads: 10000,
    repository: 'https://github.com/old-owner/sample-cli' };
  for (const cached of [undefined, release, { ...release, repository: 'Canonical/sample-cli' }]) {
    const { manifest } = await generate('sample-cli', null, { record, release: cached });
    assert.equal(manifest.repository, 'Canonical/sample-cli');
    assert.equal(manifest.artifacts['linux-x64'].url, url);
  }
  assert.equal(lookups, 2);
});

test('previous URL validation misses are automatically resolved again', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'install-action-repository-'));
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  t.after(async () => {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await fs.rm(root, { recursive: true, force: true });
  });
  for (const key of ['CRATE_NAMES', 'DISCOVER_RELEASES', 'CRATE_PROBE_SIZE', 'CRATE_BATCH_SIZE', 'GITHUB_OUTPUT']) delete process.env[key];
  await fs.writeFile(path.join(root, 'catalog.json'), JSON.stringify({ minimumDownloads: 10000, crates: {
    cli: { version: '1.0.0', downloads: 10000, binaries: ['cli'], repository: 'https://github.com/old-owner/cli' },
  } }));
  await fs.writeFile(path.join(root, 'catalog-state.json'), JSON.stringify({ cli: {
    version: '1.0.0', resolverRevision: 2, reason: 'Invalid release asset URL.', retryable: false,
    retryAfter: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  } }));
  global.fetch = async (request, options) => {
    if (request.endsWith('/rate_limit')) return Response.json({ resources: { core: { remaining: 1000 } } });
    assert.equal(request, 'https://api.github.com/graphql');
    if (JSON.parse(options.body).variables?.ids) return Response.json({ data: { nodes: [{ id: 'release-cli',
      releaseAssets: { nodes: [{ name: 'cli_linux_x64_bin', downloadUrl: 'https://github.com/Canonical/cli/releases/download/v1.0.0/cli_linux_x64_bin', size: 64 }] },
    }], rateLimit: { remaining: 899 } } });
    return Response.json({ data: { r0: { nameWithOwner: 'Canonical/cli', t0: {
      id: 'release-cli', tagName: 'v1.0.0', isDraft: false, isPrerelease: false, releaseAssets: { totalCount: 1 },
    } }, rateLimit: { remaining: 900 } } });
  };
  const plan = await planUpdate(root);
  assert.deepEqual(plan.names, ['cli']);
  assert.equal(plan.candidates.cli.release.repository, 'Canonical/cli');
});

test('publication requests a signed Conventional Commit only on the selected branch', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  let request;
  global.fetch = async (url, options) => {
    request = JSON.parse(options.body);
    assert.equal(url, 'https://api.github.com/graphql');
    return Response.json({ data: { createCommitOnBranch: { commit: { oid: 'b'.repeat(40), signature: { isValid: true } } } } });
  };
  const result = await signedCommit('DragonWork/install-action', 'crates.io', 'a'.repeat(40),
    'chore(git-cliff): update to 2.14.2', { 'tools/git-cliff/manifest.json': '{}' });
  assert.equal(result, 'b'.repeat(40));
  assert.equal(request.variables.input.branch.branchName, 'crates.io');
  assert.equal(request.variables.input.expectedHeadOid, 'a'.repeat(40));
  assert.equal(request.variables.input.fileChanges.additions[0].path, 'tools/git-cliff/manifest.json');
  await assert.rejects(signedCommit('DragonWork/install-action', 'other', 'a'.repeat(40), 'chore: update', {}), /branch/);
  await assert.rejects(signedCommit('DragonWork/install-action', 'main', 'a'.repeat(40), 'chore: update', {}), /branch/);
  await assert.rejects(signedCommit('DragonWork/install-action', 'crates.io', 'a'.repeat(40), 'Update tool', {}), /Conventional/);
});

test('publication refuses an unverified commit', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  global.fetch = async () => Response.json({ data: { createCommitOnBranch: { commit: { oid: 'b'.repeat(40), signature: null } } } });
  await assert.rejects(signedCommit('DragonWork/install-action', 'crates.io', 'a'.repeat(40), 'chore: update', {}), /not verified/);
});

test('tag publication never moves an existing tag', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const methods = [];
  global.fetch = async (_url, options) => {
    methods.push(options.method);
    return Response.json({ object: { type: 'commit', sha: 'b'.repeat(40) } });
  };
  await assert.rejects(tagCommit('DragonWork/install-action', 'git-cliff/v1.0.0', 'a'.repeat(40)), /different commit/);
  assert.deepEqual(methods, ['GET']);
});

test('tool publication skips existing tags and recovers missing tags without GitHub Releases', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'install-action-publish-'));
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  t.after(async () => {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await fs.rm(root, { recursive: true, force: true });
  });
  const { manifest } = sample();
  const folder = path.join(root, 'tools', manifest.name);
  await fs.mkdir(folder, { recursive: true });
  const files = {
    'manifest.json': JSON.stringify(manifest, null, 2) + '\n',
    'action.yml': wrapper(manifest.name),
  };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(folder, file), content);
  Object.assign(process.env, {
    CRATES_DIR: root, GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'DragonWork/install-action',
    CRATES_HEAD: 'a'.repeat(40), GITHUB_SHA: 'c'.repeat(40),
  });
  const calls = [];
  let existingTag = true, tagManifest = files['manifest.json'];
  global.fetch = async (url, options) => {
    calls.push({ url, method: options.method });
    assert(!url.includes('/releases'), 'Tool publication must not require GitHub Releases.');
    if (options.method === 'POST') {
      assert.equal(url, 'https://api.github.com/repos/DragonWork/install-action/git/refs');
      assert.deepEqual(JSON.parse(options.body), { ref: 'refs/tags/sample-cli/v1.0.0', sha: 'b'.repeat(40) });
      existingTag = true;
      return Response.json({ ref: 'refs/tags/sample-cli/v1.0.0' });
    }
    assert.equal(options.method, 'GET');
    if (url.includes('/contents/')) {
      const name = new URL(url).pathname.split('/').at(-1);
      if (!(name in files)) return Response.json({}, { status: 404 });
      const content = name === 'manifest.json' && url.endsWith('b'.repeat(40)) ? tagManifest : files[name];
      return Response.json({ content: Buffer.from(content).toString('base64') });
    }
    if (url.includes('/heads/main')) return Response.json({ object: { sha: 'c'.repeat(40) } });
    if (url.includes('/heads/crates.io')) return Response.json({ object: { sha: 'a'.repeat(40) } });
    if (url.includes('/commits?')) return Response.json([{ sha: 'b'.repeat(40) }]);
    if (url.includes('/commits/')) return Response.json({ sha: 'b'.repeat(40), commit: { verification: { verified: true } },
      files: [{ filename: 'tools/sample-cli/manifest.json' }] });
    if (url.includes('/git/ref/tags/')) return existingTag
      ? Response.json({ object: { type: 'commit', sha: 'b'.repeat(40) } }) : Response.json({}, { status: 404 });
    throw new Error(`Unexpected API request: ${url}`);
  };
  await publishTools({ tags: new Set(['sample-cli/v1.0.0']) });
  await publishTools({ tags: new Set() });
  assert(calls.length > 0);
  assert(calls.every(call => call.method === 'GET'));
  calls.length = 0;
  existingTag = false;
  await publishTools({ tags: new Set() });
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  calls.length = 0;
  process.env.CHANGED_CRATES = 'sample-cli';
  const tags = new Set(['sample-cli/v1.0.0']);
  await publishTools({ tags });
  tagManifest = '{}';
  await assert.rejects(publishTools({ tags }), /Refusing to replace/);
  assert(calls.every(call => call.method === 'GET'));

  const artifact = manifest.artifacts['linux-x64'];
  artifact.format = 'binary';
  artifact.url = artifact.url.replace('sample-cli.tar.gz', 'other-linux-x64');
  artifact.binaries['sample-cli'] = { path: 'other-linux-x64', sha256: artifact.sha256 };
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(publishTools({ tags: new Set() }), /Mismatched standalone/);
  assert(calls.every(call => call.method === 'GET'));
});

test('preparation workers merge distinct tools and defer temporary failures', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'install-action-matrix-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'registry');
  const output = path.join(root, 'prepared');
  await fs.mkdir(directory);
  const names = ['alpha', 'constructor', 'broken'];
  const record = { version: '1.0.0', downloads: 10000 };
  const catalog = { minimumDownloads: 10000, crates: Object.fromEntries(names.map(name => [name, record])) };
  const plan = { names, shards: 3, candidates: Object.fromEntries(names.map(name => [name, {
    previous: null, targetVersion: '1.0.0', record,
  }])) };
  for (const [file, data] of Object.entries({ 'catalog.json': catalog, 'catalog-state.json': {}, 'update-plan.json': plan })) {
    await fs.writeFile(path.join(directory, file), JSON.stringify(data));
  }
  const generator = async name => {
    if (name === 'broken') throw new Error('fetch failed');
    const manifest = sample().manifest;
    manifest.name = name;
    return { manifest };
  };
  await Promise.all([0, 1, 2].map(shard => prepareShard(directory, output, shard, generator)));
  const progress = await mergePrepared(directory, output);
  assert.deepEqual((await fs.readdir(path.join(directory, 'tools'))).sort(), ['alpha', 'constructor']);
  assert.equal(progress.remaining, 1);
  assert.equal(progress.runnable, 0);
  assert(Date.parse(progress.nextRetryAt) > Date.now());
  const state = JSON.parse(await fs.readFile(path.join(directory, 'catalog-state.json')));
  assert.equal(state.broken.retryable, true);
  const later = catalogProgress(catalog, state, { alpha: record, constructor: record }, Date.parse(progress.nextRetryAt) + 1);
  assert.equal(later.runnable, 1);
  const bad = JSON.parse(await fs.readFile(path.join(output, 'worker-1.json')));
  bad.attempted.push('alpha');
  await fs.writeFile(path.join(output, 'worker-1.json'), JSON.stringify(bad));
  await assert.rejects(mergePrepared(directory, output), /overlap|unplanned/);
});

test('installer publication still creates a GitHub Release without moving its tag', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const writes = [];
  global.fetch = async (url, options) => {
    if (url.includes('/git/ref/tags/')) return Response.json({ object: { type: 'commit', sha: 'a'.repeat(40) } });
    if (url.includes('/releases/tags/')) return Response.json({}, { status: 404 });
    writes.push({ url, method: options.method, body: JSON.parse(options.body) });
    return Response.json({ id: 1 });
  };
  await release('DragonWork/install-action', 'v1.0.0', 'a'.repeat(40), 'notes');
  assert.equal(writes.length, 1);
  assert(writes[0].url.endsWith('/releases'));
  assert.equal(writes[0].body.body, 'notes');
  assert.equal(writes[0].method, 'POST');
});

test('backfills preserve verified version tags and register only newer tools', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'install-action-historical-'));
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  t.after(async () => {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await fs.rm(root, { recursive: true, force: true });
  });
  const { manifest } = sample();
  const folder = path.join(root, 'tools', manifest.name);
  await fs.mkdir(folder, { recursive: true });
  const files = { 'manifest.json': JSON.stringify(manifest, null, 2) + '\n', 'action.yml': wrapper(manifest.name) };
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(folder, file), content);
  Object.assign(process.env, { GITHUB_REPOSITORY: 'DragonWork/install-action', GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: 'c'.repeat(40), CRATE_NAME: manifest.name, CRATE_VERSION: manifest.version });
  const writes = [];
  let verified = false, tagExists = false, registeredVersion = '1.1.0';
  global.fetch = async (url, options) => {
    assert(!url.includes('/releases'));
    assert(['GET', 'POST'].includes(options.method));
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      writes.push(url);
      if (url.endsWith('/graphql')) {
        const input = body.variables.input;
        assert.equal(input.expectedHeadOid, 'a'.repeat(40));
        assert.equal(input.branch.branchName, 'crates.io');
        assert.equal(input.message.headline, 'feat(sample-cli): register 1.0.0 in catalog');
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: 'c'.repeat(40), signature: { isValid: true } } } } });
      }
      if (url.endsWith('/git/trees')) {
        assert.equal(body.base_tree, 'd'.repeat(40));
        assert(body.tree.every(file => file.path.startsWith('tools/sample-cli/')));
        return Response.json({ sha: 'e'.repeat(40) });
      }
      if (url.endsWith('/git/commits')) {
        assert.deepEqual(body.parents, ['a'.repeat(40)]);
        assert.equal(body.message, 'chore(sample-cli): backfill 1.0.0');
        assert(!('author' in body) && !('committer' in body) && !('signature' in body));
        return Response.json({ sha: 'b'.repeat(40), verification: { verified } });
      }
      assert(url.endsWith('/git/refs'));
      assert.deepEqual(body, { ref: 'refs/tags/sample-cli/v1.0.0', sha: 'b'.repeat(40) });
      tagExists = true;
      return Response.json({});
    }
    if (url.includes('/heads/main')) return Response.json({ object: { sha: 'c'.repeat(40) } });
    if (url.includes('/heads/crates.io')) return Response.json({ object: { sha: 'a'.repeat(40) } });
    if (url.includes('/git/ref/tags/')) return tagExists
      ? Response.json({ object: { type: 'commit', sha: 'b'.repeat(40) } }) : Response.json({}, { status: 404 });
    if (url.includes('/git/commits/')) return Response.json({ tree: { sha: 'd'.repeat(40) } });
    if (url.includes('/commits/')) return Response.json({ author: { login: 'github-actions[bot]' },
      commit: { verification: { verified } }, files: [{ filename: 'tools/sample-cli/manifest.json' }] });
    if (url.includes('/contents/')) {
      const file = new URL(url).pathname.split('/').at(-1);
      if (file === 'manifest.json' && url.endsWith('a'.repeat(40))) {
        return Response.json({ content: Buffer.from(JSON.stringify({ version: registeredVersion })).toString('base64') });
      }
      return Response.json({ content: Buffer.from(files[file]).toString('base64') });
    }
    throw new Error(`Unexpected API request: ${url}`);
  };
  await assert.rejects(publishHistorical(root), /did not verify/);
  assert.equal(tagExists, false);
  verified = true;
  await publishHistorical(root);
  assert.equal(tagExists, true);
  writes.length = 0;
  await publishHistorical(root);
  assert.deepEqual(writes, []);
  registeredVersion = '0.9.0';
  await publishHistorical(root);
  assert.deepEqual(writes, ['https://api.github.com/graphql']);
});
