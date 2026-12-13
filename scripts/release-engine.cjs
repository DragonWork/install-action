'use strict';

const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const { assert, VERSION, failure } = require('../lib/common.cjs');
const { api, release, assertMainContains } = require('./github.cjs');

function releaseNotes(tag, head) {
  const tags = execFileSync('git', ['tag', '--merged', head, '--sort=-version:refname'], { encoding: 'utf8' });
  const previous = tags.split('\n').find(name => name !== tag && name.startsWith('v') && VERSION.test(name.slice(1)));
  const range = previous ? `${previous}..${head}` : head;
  const notes = execFileSync('git-cliff', ['--no-exec', '--config', 'cliff.toml', '--tag', tag, range],
    { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert(notes.startsWith(`## What's Changed in ${tag}\n`) && notes.includes('/commit/'), 'Missing installer release notes.');
  return notes;
}

async function main() {
  assert(process.env.GITHUB_REF === 'refs/heads/main', 'Release only from main.');
  const repository = process.env.GITHUB_REPOSITORY;
  assert(repository === 'DragonWork/install-action', 'Unexpected publication repository.');
  const current = JSON.parse(await fs.readFile('package.json', 'utf8'));
  const version = process.env.RELEASE_VERSION || current.version;
  assert(VERSION.test(version), 'Provide a semantic installer version.');
  assert(version === current.version, 'Commit the requested version in package.json before releasing.');
  const existing = await api(`/repos/${repository}/git/ref/tags/v${version}`, { optional: true });
  const ref = existing ? `v${version}` : (process.env.RELEASE_SHA || process.env.GITHUB_SHA);
  const commit = await api(`/repos/${repository}/commits/${ref}`);
  const head = commit.sha;
  await assertMainContains(repository, head);
  assert(commit.commit.verification.verified, 'The installer commit must have a verified signature.');
  await release(repository, `v${version}`, head, releaseNotes(`v${version}`, head), true);
  console.log(`v${version}: ${head}`);
}

if (require.main === module) main().catch(failure);
module.exports = { releaseNotes };
