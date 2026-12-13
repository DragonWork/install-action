'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const timers = require('node:timers/promises');
const { download, validateManifest, ownedDirectory, writeCommand, sha256, archivePath, archiveEntries } = require('../lib/common.cjs');
const { install, main } = require('../lib/install.cjs');
const { checkYanked } = require('../lib/yank.cjs');
const { sample, tar, ar, zip } = require('./fixtures.cjs');

async function temporary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'install-action-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('prebuilt installation verifies both hashes and preserves the binary name', async t => {
  const root = await temporary(t);
  const fixture = sample();
  fixture.manifest.artifacts['linux-x64'].binaries['another-name'] = fixture.manifest.artifacts['linux-x64'].binaries['sample-cli'];
  delete fixture.manifest.artifacts['linux-x64'].binaries['sample-cli'];
  const result = await install(fixture.manifest, root, { fetcher: fixture.fetcher, platform: 'linux-x64' });
  assert.deepEqual(await fs.readFile(path.join(result.bin, 'another-name')), fixture.binary);
  assert.equal(result.version, '1.0.0');
  assert.deepEqual(await fs.readdir(path.dirname(result.bin)), ['bin']);
});

test('standalone executables are checksum-verified and installed directly', async t => {
  const root = await temporary(t);
  const { manifest } = sample();
  const binary = Buffer.concat([Buffer.from([127, 69, 76, 70]), Buffer.alloc(60)]);
  const artifact = manifest.artifacts['linux-x64'];
  Object.assign(artifact, { format: 'binary', sha256: sha256(binary), size: binary.length,
    url: artifact.url.replace('sample-cli.tar.gz', 'sample-cli_linux_x64_bin') });
  artifact.binaries['sample-cli'] = { path: 'sample-cli_linux_x64_bin', sha256: sha256(binary) };
  const result = await install(manifest, root, { platform: 'linux-x64', fetcher: async () => new Response(binary) });
  assert.deepEqual(await fs.readFile(path.join(result.bin, 'sample-cli')), binary);
  artifact.binaries['sample-cli'].sha256 = '0'.repeat(64);
  await assert.rejects(install(manifest, root, { platform: 'linux-x64', fetcher: assert.fail }), /Executable SHA-256/);
});

test('direct pins reject sibling executables before downloading and leave valid platforms usable', async t => {
  const root = await temporary(t);
  const fixture = sample();
  const manifest = { ...fixture.manifest, name: 'second', version: '3.2.1', repository: 'example/toolbox' };
  const linux = manifest.artifacts['linux-x64'];
  const base = 'https://github.com/example/toolbox/releases/download/3.2.1/';
  Object.assign(linux, { url: base + 'bundle.tar.gz', releaseTag: '3.2.1' });
  for (const [platform, cpu] of [['win32-x64', 'x86_64'], ['win32-arm64', 'aarch64']]) {
    const asset = cpu + '-pc-windows-msvc-first.exe';
    const artifact = { ...linux, format: 'binary', url: base + asset,
      binaries: { 'second.exe': { path: asset, sha256: linux.sha256 } } };
    manifest.artifacts[platform] = artifact;
    for (const file of [asset, asset.replace('first', 'second')]) {
      artifact.binaries['second.exe'].path = file;
      await assert.rejects(install(manifest, root, { platform, fetcher: assert.fail }), /Mismatched standalone/);
    }
  }
  assert.deepEqual(await fs.readdir(root), []);
  await install(manifest, root, { platform: 'linux-x64', fetcher: fixture.fetcher });
});

test('standalone pins support crate aliases and reviewed upstream filenames', async t => {
  const root = await temporary(t);
  const bytes = Buffer.from('pinned');
  for (const [repository, name, command, file] of [
    ['dbrgn/tealdeer', 'tealdeer', 'tldr', 'tealdeer-linux-x86_64'],
    ['jameslittle230/stork', 'stork-search', 'stork', 'stork-amazon-linux'],
  ]) {
    const artifact = { format: 'binary', url: `https://github.com/${repository}/releases/download/v1.6.0/${file}`,
      releaseTag: 'v1.6.0', size: bytes.length, sha256: sha256(bytes),
      binaries: { [command]: { path: file, sha256: sha256(bytes) } } };
    const manifest = { schema: 1, name, repository, version: '1.6.0', artifacts: { 'linux-x64': artifact } };
    const { bin } = await install(manifest, root, { platform: 'linux-x64', fetcher: async () => new Response(bytes) });
    assert.deepEqual(await fs.readFile(path.join(bin, command)), bytes);
  }
});

test('ZIP installation handles streaming entries and unrelated Unicode files on every runner', async t => {
  const root = await temporary(t);
  const { manifest, binary } = sample();
  for (const compressed of [true, false]) {
    const files = { 'sample-cli': binary, 'static/字幕.txt': 'unrelated content', '../outside': 'never extracted' };
    const archive = zip(files, compressed);
    const artifact = manifest.artifacts['linux-x64'];
    Object.assign(artifact, { format: 'zip', sha256: sha256(archive), size: archive.length });
    artifact.binaries['sample-cli'].path = 'sample-cli';
    const file = path.join(root, `fixture-${compressed}.zip`);
    await fs.writeFile(file, archive);
    const entries = await archiveEntries(file, 'zip');
    assert.equal(entries.length, Object.keys(files).length);
    assert(entries.includes('sample-cli'));
    if (process.platform === 'win32') assert(entries.includes('static/字幕.txt'));
    const result = await install(manifest, root, { platform: 'linux-x64', fetcher: async () => new Response(archive) });
    assert.deepEqual(await fs.readFile(path.join(result.bin, 'sample-cli')), binary);
    assert.deepEqual(await fs.readdir(path.dirname(result.bin)), ['bin']);
    artifact.binaries['sample-cli'].sha256 = '0'.repeat(64);
    await assert.rejects(install(manifest, root, { platform: 'linux-x64', fetcher: async () => new Response(archive) }), /Executable SHA-256/);
    artifact.binaries['sample-cli'].sha256 = sha256(binary);
  }
  assert.equal(await fs.stat(path.join(root, 'outside')).catch(() => null), null);
});

test('relative archive prefixes work without permitting parent traversal', async t => {
  const root = await temporary(t);
  const { manifest, binary } = sample();
  const member = './sample-cli';
  const archive = tar({ [member]: binary });
  Object.assign(manifest.artifacts['linux-x64'], { sha256: sha256(archive), size: archive.length });
  manifest.artifacts['linux-x64'].binaries['sample-cli'].path = member;
  const result = await install(manifest, root, { platform: 'linux-x64', fetcher: async () => new Response(archive) });
  assert.deepEqual(await fs.readFile(path.join(result.bin, 'sample-cli')), binary);
  assert.equal(archivePath('./../escape'), false);
  assert.equal(archivePath('.//absolute'), false);
});

test('Debian packages install only the pinned binary without running package scripts', async t => {
  const root = await temporary(t);
  const { manifest, binary } = sample();
  const bytes = ar({
    'debian-binary': Buffer.from('2.0\n'),
    'control.tar.gz': tar({ postinst: '#!/bin/sh\nexit 99\n' }),
    'data.tar.gz': tar({ './usr/bin/sample-cli': binary }),
  });
  const artifact = manifest.artifacts['linux-x64'];
  Object.assign(artifact, { format: 'deb', sha256: sha256(bytes), size: bytes.length });
  artifact.binaries['sample-cli'].path = './usr/bin/sample-cli';
  const result = await install(manifest, root, { platform: 'linux-x64', fetcher: async () => new Response(bytes) });
  assert.deepEqual(await fs.readFile(path.join(result.bin, 'sample-cli')), binary);
  assert.deepEqual(await fs.readdir(path.dirname(result.bin)), ['bin']);
  const broken = bytes.subarray(0, bytes.length - 1);
  Object.assign(artifact, { sha256: sha256(broken), size: broken.length });
  await assert.rejects(install(manifest, root, { platform: 'linux-x64', fetcher: async () => new Response(broken) }), /Truncated Debian/);
});

test('namespaced and zero-patch upstream tags keep the exact crate version', () => {
  const { manifest } = sample();
  const artifact = manifest.artifacts['linux-x64'];
  for (const tag of ['sample-cli/v1.0.0', 'sample-cli@1.0.0', 'v1.0']) {
    artifact.releaseTag = tag;
    artifact.url = `https://github.com/example/sample-cli/releases/download/${encodeURIComponent(tag)}/sample-cli.tar.gz`;
    assert.equal(validateManifest(manifest).version, '1.0.0');
  }
  artifact.releaseTag = 'sample-cli/v2.0.0';
  assert.throws(() => validateManifest(manifest), /release tag/);
});

test('an archive checksum failure never installs an executable', async t => {
  const root = await temporary(t);
  const fixture = sample();
  fixture.manifest.artifacts['linux-x64'].sha256 = '0'.repeat(64);
  await assert.rejects(install(fixture.manifest, root, { fetcher: fixture.fetcher, platform: 'linux-x64' }), /Archive SHA-256/);
  assert.deepEqual(await fs.readdir(root), []);
});

test('a binary checksum failure never installs an executable', async t => {
  const root = await temporary(t);
  const fixture = sample();
  fixture.manifest.artifacts['linux-x64'].binaries['sample-cli'].sha256 = '0'.repeat(64);
  await assert.rejects(install(fixture.manifest, root, { fetcher: fixture.fetcher, platform: 'linux-x64' }), /Executable SHA-256/);
  assert.deepEqual(await fs.readdir(root), []);
});

test('an unavailable platform fails without downloading or building source', async t => {
  const root = await temporary(t);
  const fixture = sample();
  await assert.rejects(install(fixture.manifest, root, { platform: 'win32-arm64',
    fetcher: async () => { throw new Error('Unexpected download'); } }), /No pinned prebuilt binary/);
  assert.deepEqual(await fs.readdir(root), []);
});

test('download rejects untrusted redirects and oversized responses', async () => {
  let calls = 0;
  await assert.rejects(download('https://github.com/example/asset', {
    fetcher: async () => { calls++; return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }); },
  }), /Untrusted asset host/);
  assert.equal(calls, 1);
  await assert.rejects(download('https://github.com/example/asset', {
    fetcher: async () => new Response('too large'), limit: 3,
  }), /size limit/);
});

test('pinned downloads assemble chunks and cancel as soon as the declared size is exceeded', async () => {
  let cancelled = false;
  const fetcher = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('abc'));
      controller.enqueue(Buffer.from('def'));
      controller.close();
    },
    cancel() { cancelled = true; },
  }));
  const url = 'https://github.com/example/asset';
  const bytes = await download(url, { size: 6, expected: sha256('abcdef'), fetcher });
  assert.equal(bytes.toString(), 'abcdef');
  await assert.rejects(download(url, { size: 2, fetcher }), /Archive size/);
  assert.equal(cancelled, true);
  await assert.rejects(download(url, { size: 7, fetcher }), /Archive size/);
  await assert.rejects(download(url, { size: 6, limit: 5, fetcher: assert.fail }), /archive size/);
});

test('timed-out bodies restart from the release URL with fresh deadlines and intact hashes', async t => {
  const pauses = [], messages = [], requests = [];
  t.mock.method(timers, 'setTimeout', async delay => { pauses.push(delay); });
  t.mock.method(console, 'warn', message => { messages.push(message); });
  const source = 'https://github.com/example/asset';
  const target = 'https://release-assets.githubusercontent.com/asset';
  const bytes = Buffer.from('complete pinned archive');
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const result = await download(source, { expected: sha256(bytes), size: bytes.length,
    fetcher: async (url, options) => {
      requests.push({ url, signal: options.signal });
      if (url === source) return new Response(null, { status: 302, headers: { location: target } });
      if (requests.length === 2) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('partial')); },
        pull(controller) { controller.error(timeout); },
      }));
      return new Response(bytes);
    },
  });
  assert.deepEqual(result, bytes);
  assert.deepEqual(requests.map(request => request.url), [source, target, source, target]);
  assert.equal(requests[0].signal, requests[1].signal);
  assert.notEqual(requests[0].signal, requests[2].signal);
  assert.deepEqual(pauses, [2000]);
  assert.match(messages[0], /attempt 2\/3.*timeout/);
});

test('temporary HTTP errors cancel their bodies and honor bounded Retry-After delays', async t => {
  const pauses = [];
  t.mock.method(timers, 'setTimeout', async delay => { pauses.push(delay); });
  t.mock.method(console, 'warn', () => {});
  for (const status of [408, 429, 500, 502, 503, 504]) {
    let calls = 0, cancelled = false;
    const bytes = await download('https://github.com/example/asset', { fetcher: async () => {
      if (calls++ === 0) return new Response(new ReadableStream({
        cancel() { cancelled = true; },
      }), { status, headers: { 'retry-after': '3' } });
      return new Response('complete');
    } });
    assert.equal(bytes.toString(), 'complete');
    assert.equal(calls, 2);
    assert.equal(cancelled, true);
  }
  assert.deepEqual(pauses, Array(6).fill(3000));
  await assert.rejects(download('https://github.com/example/asset', {
    fetcher: async () => new Response(null, { status: 429, headers: { 'retry-after': '61' } }),
  }), /HTTP 429/);
  assert.equal(pauses.length, 6);
});

test('repeated network failures stop after three attempts and identify the original asset', async t => {
  const pauses = [];
  t.mock.method(timers, 'setTimeout', async delay => { pauses.push(delay); });
  t.mock.method(console, 'warn', () => {});
  let calls = 0;
  const error = new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
  await assert.rejects(download('https://github.com/example/asset', { fetcher: async () => {
    calls++;
    throw error;
  } }), failure => {
    assert.match(failure.message, /Could not download https:\/\/github.com\/example\/asset: fetch failed/);
    assert.equal(failure.cause, error);
    return true;
  });
  assert.equal(calls, 3);
  assert.deepEqual(pauses, [2000, 4000]);
});

test('download retries never bypass checksum, size, HTTP or redirect validation', async t => {
  t.mock.method(timers, 'setTimeout', async () => { assert.fail('Must not retry a permanent failure'); });
  const source = 'https://github.com/example/asset';
  for (const options of [
    { expected: '0'.repeat(64) },
    { size: 99 },
    { limit: 3 },
    { headers: { 'content-length': '100' }, limit: 99 },
    { status: 404 },
    { status: 403 },
    { status: 302, headers: { location: 'https://example.com/asset' } },
  ]) {
    let calls = 0;
    const { status = 200, headers, ...settings } = options;
    await assert.rejects(download(source, { ...settings, fetcher: async () => {
      calls++;
      return new Response('complete', { status, headers });
    } }));
    assert.equal(calls, 1);
  }
});

test('manifest validation rejects paths, floating versions and missing hashes', () => {
  const fixture = sample();
  for (const mutate of [
    m => { m.version = 'latest'; },
    m => { m.name = '../escape'; },
    m => { m.artifacts['linux-x64'].sha256 = ''; },
    m => { m.artifacts['linux-x64'].binaries['sample-cli'].path = '../escape'; },
    m => { m.artifacts['linux-x64'].url = 'https://example.com/tool.tar.gz'; },
  ]) {
    const manifest = structuredClone(fixture.manifest);
    mutate(manifest);
    assert.throws(() => validateManifest(manifest));
  }
});

test('cleanup checks the exact directory and workflow commands reject newlines', async t => {
  const parent = await temporary(t);
  const child = await fs.mkdtemp(path.join(parent, 'dragonwork-install-'));
  assert.equal(await ownedDirectory(child, parent, 'dragonwork-install-'), await fs.realpath(child));
  await assert.rejects(ownedDirectory(parent, parent, 'dragonwork-install-'), /Unsafe/);
  await assert.rejects(writeCommand(path.join(parent, 'env'), 'NAME', 'value\nINJECT=true'), /Invalid/);
});

test('a yanked crate warns and still installs the verified pinned binary', async t => {
  const parent = await temporary(t);
  const root = await fs.mkdtemp(path.join(parent, 'dragonwork-install-'));
  const fixture = sample();
  const platform = `${process.platform}-${process.arch}`;
  fixture.manifest.artifacts = { [platform]: fixture.manifest.artifacts['linux-x64'] };
  const file = path.join(parent, 'manifest.json');
  await fs.writeFile(file, JSON.stringify(fixture.manifest));
  const originalFetch = global.fetch, originalLog = console.log, originalArgv = process.argv;
  const originalEnv = { ...process.env };
  t.after(() => {
    global.fetch = originalFetch;
    console.log = originalLog;
    process.argv = originalArgv;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  });
  const messages = [];
  console.log = message => messages.push(message);
  global.fetch = async url => url.startsWith('https://crates.io/')
    ? Response.json({ version: { crate: 'sample-cli', num: '1.0.0', yanked: true } }) : fixture.fetcher();
  process.argv = [process.execPath, 'install.cjs', file];
  Object.assign(process.env, { DW_INSTALL_PROTOCOL: '1', DW_INSTALL_ROOT: root, DW_INSTALL_PARENT: parent,
    GITHUB_PATH: path.join(parent, 'path'), GITHUB_OUTPUT: path.join(parent, 'output') });
  await main();
  const bin = (await fs.readFile(process.env.GITHUB_PATH, 'utf8')).trim();
  assert.deepEqual(await fs.readFile(path.join(bin, 'sample-cli')), fixture.binary);
  assert(messages.some(message => message.startsWith('::warning::') && message.includes('is yanked')));
  assert.match(await fs.readFile(process.env.GITHUB_OUTPUT, 'utf8'), /version=1\.0\.0/);
});

test('registry outages and malformed yank metadata warn without blocking pinned installs', async () => {
  const { manifest } = sample();
  for (const fetcher of [
    async () => new Response('', { status: 503 }),
    async () => { throw new Error('request timed out'); },
    async () => Response.json({ version: { crate: 'different', num: '1.0.0', yanked: true } }),
  ]) {
    const messages = [];
    assert.equal(await checkYanked(manifest, { fetcher, report: message => messages.push(message) }), null);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /Continuing with the checksum-pinned prebuilt binary/);
  }
  const messages = [];
  assert.equal(await checkYanked(manifest, { fetcher: async () => Response.json({ version: {
    crate: 'sample-cli', num: '1.0.0', yanked: false,
  } }), report: message => messages.push(message) }), false);
  assert.deepEqual(messages, []);
});
