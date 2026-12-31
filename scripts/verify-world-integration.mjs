import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  WORLD_SOURCE,
  WORLD_QUEST_IDS,
  projectWorldQuest,
} from '../frontend/src/utils/world/previewHost.mjs';

// An explicit immutable source checkout, not a registry dependency or arbitrary asset URL.
const worldCheckout = process.argv[2];
if (!worldCheckout) throw new Error('Provide an exact World checkout');
const git = (...args) =>
  execFileSync('git', ['-C', worldCheckout, ...args], {
    encoding: 'utf8',
  }).trim();
if (git('rev-parse', 'HEAD') !== WORLD_SOURCE.revision)
  throw new Error('World source pin mismatch');
if (git('status', '--porcelain', '--untracked-files=no'))
  throw new Error('World tracked source differs from pin');
const read = (file) =>
  JSON.parse(readFileSync(join(worldCheckout, file), 'utf8'));
const provenance = JSON.parse(
  readFileSync('frontend/vendor/world-0.15.0-provenance.json', 'utf8')
);
if (
  provenance.sourceCommit !== WORLD_SOURCE.revision ||
  git('rev-parse', 'HEAD^{tree}') !== provenance.sourceTree
)
  throw new Error('World package source tree mismatch');
for (const { path, bytes, sha256 } of provenance.members) {
  if (
    !/^[a-zA-Z0-9._/-]+$/.test(path) ||
    path.startsWith('/') ||
    path.split('/').includes('..')
  )
    throw new Error('Invalid packed member path');
  const payload = readFileSync(join(worldCheckout, path));
  if (
    payload.length !== bytes ||
    createHash('sha256').update(payload).digest('hex') !== sha256
  )
    throw new Error('Packed member source mismatch: ' + path);
}
console.log(
  'Verified ' +
    provenance.members.length +
    ' packed members against exact source'
);
const pkg = read('package.json');
if (
  pkg.name !== '@democratizedspace/world' ||
  pkg.version !== WORLD_SOURCE.version
)
  throw new Error('World package identity mismatch');

const { itemVariants } = await import(
  pathToFileURL(join(worldCheckout, 'web/item-catalog.mjs')).href
);
const actualMappings = new Map();
for (const entry of itemVariants) {
  const manifest = read(entry.manifest);
  const variant = manifest.geometry.variants.find((v) => v.id === entry.id);
  if (
    manifest.assetId !== entry.family ||
    variant.runtime.path !== entry.runtime
  )
    throw new Error('Asset identity mismatch');
  const bytes = readFileSync(join(worldCheckout, entry.runtime));
  if (
    bytes.subarray(0, 4).toString() !== 'glTF' ||
    bytes.readUInt32LE(4) !== 2 ||
    bytes.readUInt32LE(8) !== bytes.length ||
    createHash('sha256').update(bytes).digest('hex') !== variant.runtime.sha256
  ) {
    throw new Error('GLB identity mismatch: ' + entry.runtime);
  }
  if (manifest.mapping.kind === 'item') {
    const id = manifest.mapping.canonicalId;
    if (
      actualMappings.has(id) &&
      actualMappings.get(id).asset !== entry.family
    ) {
      throw new Error('Conflicting World item identity: ' + id);
    }
    actualMappings.set(id, {
      asset: entry.family,
      quests: manifest.mapping.usage
        .filter((usage) => usage.kind === 'quest')
        .map((usage) => usage.id),
      definition: manifest.mapping.definition.path,
    });
  }
}

for (const [id, mapping] of actualMappings) {
  if (
    !/^frontend\/src\/pages\/inventory\/json\/items\/[a-z]+\.json$/.test(
      mapping.definition
    )
  ) {
    throw new Error('Noncanonical DSPACE item source path');
  }
  const catalog = JSON.parse(readFileSync(mapping.definition, 'utf8'));
  if (!catalog.some((item) => item.id === id))
    throw new Error('Canonical DSPACE ID missing: ' + id);
}

for (const questId of WORLD_QUEST_IDS) {
  const quest = JSON.parse(
    readFileSync('frontend/src/pages/quests/json/' + questId + '.json', 'utf8')
  );
  const state = {
    quests: Object.fromEntries(
      (quest.requiresQuests || []).map((id) => [id, { finished: true }])
    ),
    inventory: Object.fromEntries(
      [...actualMappings.keys()].map((id) => [id, 1])
    ),
  };
  const snapshot = projectWorldQuest(state, quest);
  const actual = snapshot.items
    .map((item) => [item.itemId, item.assetId])
    .sort();
  const expected = [...actualMappings]
    .filter(([, m]) => m.quests.includes(questId))
    .map(([id, m]) => [id, m.asset])
    .sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error('Quest asset mapping drift: ' + questId);
  console.log(
    questId + ': ' + actual.length + ' exact canonical mapped item types'
  );
}
console.log(
  'Verified World ' +
    pkg.version +
    ' ' +
    WORLD_SOURCE.revision +
    ': ' +
    itemVariants.length +
    ' exact runtime GLBs'
);
