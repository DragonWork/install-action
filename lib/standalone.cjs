'use strict';

const { assert } = require('./common.cjs');

// A release can contain standalone executables for several crates.
function standaloneBinary(asset, crate, binaries) {
  const suffix = /^(?:v?\d+|x86|x64|amd64|arm64|aarch64|linux|win(?:dows|32|64)?|darwin|macos|osx|apple|gnu|musl|universal|static|bin|exe|cli)$/i;
  const matches = name => {
    const match = new RegExp(`(?:^|[-_.])${RegExp.escape(name)}(?:$|[-_.]+([^-_.]+))`, 'i').exec(asset);
    return match && (!match[1] || suffix.test(match[1]));
  };
  const named = binaries.filter(matches).sort((a, b) => b.length - a.length);
  return named[0] || (binaries.length === 1 && matches(crate) ? binaries[0] : undefined);
}

// Older releases used these upstream filenames for the indicated commands.
// Keep exceptions out of discovery so they cannot select a new release asset.
const legacyNames = new Map([
  ['AmrDeveloper/GQL/gitql/gitql', 'gql'],
  ['ArkForgeLabs/Astra/lua-astra/astra', 'astra-luau'],
  ['FaceFTW/shell-toy/shell-toy/sh-toy', 'sh-toy-lite'],
  ['SludgePhD/CICD/sludge-cicd/sludge-cicd', 'cicd'],
  ['jameslittle230/stork/stork-search/stork', 'stork-amazon'],
  ['raphamorim/rio/rioterm/rio', 'rio-portable'],
]);

function matchesArtifact(manifest, artifact) {
  if (artifact.format !== 'binary') return true;
  const asset = decodeURIComponent(new URL(artifact.url).pathname.split('/').at(-1));
  const names = Object.keys(artifact.binaries);
  if (names.length !== 1 || artifact.binaries[names[0]].path !== asset) return false;
  const command = names[0].replace(/\.exe$/, '');
  const alias = legacyNames.get(`${manifest.repository}/${manifest.name}/${command}`);
  return Boolean(standaloneBinary(asset, manifest.name, [command])
    || (alias && standaloneBinary(asset, alias, [alias])));
}

function checkArtifacts(manifest, platforms = Object.keys(manifest.artifacts)) {
  for (const platform of platforms) {
    const artifact = manifest.artifacts[platform];
    assert(matchesArtifact(manifest, artifact),
      `Mismatched standalone executable for ${manifest.name} ${manifest.version} on ${platform}. Choose a corrected tool pin.`);
  }
}

module.exports = { standaloneBinary, matchesArtifact, checkArtifacts };
