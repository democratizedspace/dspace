import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WORLD_SOURCE } from '../frontend/src/utils/world/previewHost.mjs';
import { verifyPackageDirectory } from '../frontend/scripts/verify-world-installed.mjs';

const read = (relative) =>
  readFileSync(new URL(`../${relative}`, import.meta.url));
const provenance = JSON.parse(
  read('frontend/vendor/world-0.15.0-provenance.json')
);
const hash = (value) => createHash('sha256').update(value).digest('hex');

test('the pinned package transport is immutable and its reviewed pack has exactly 48 members', () => {
  assert.equal(provenance.sourceCommit, WORLD_SOURCE.revision);
  assert.equal(provenance.version, WORLD_SOURCE.version);
  assert.equal(
    provenance.sourceRepository,
    'https://github.com/democratizedspace/world'
  );
  assert.match(provenance.sourceCommit, /^[0-9a-f]{40}$/);
  assert.match(provenance.sourceTree, /^[0-9a-f]{40}$/);
  assert.match(provenance.sha256, /^[0-9a-f]{64}$/);
  assert.match(provenance.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
  assert.equal(provenance.members.length, 48);
  const paths = new Set(provenance.members.map(({ path }) => path));
  assert.equal(paths.size, 48);
  assert.equal([...paths].filter((path) => path.endsWith('.glb')).length, 15);
  assert.equal([...paths].filter((path) => path.endsWith('.blend')).length, 0);
  assert(
    paths.has('LICENSE') &&
      paths.has('docs/licenses/stats.js.txt') &&
      paths.has('package.json')
  );
  for (const member of provenance.members) {
    assert.match(member.sha256, /^[a-f0-9]{64}$/);
    assert(Number.isSafeInteger(member.bytes) && member.bytes > 0);
  }
  const host = JSON.parse(read('frontend/package.json'));
  const specifier = `git+https://github.com/democratizedspace/world.git#${WORLD_SOURCE.revision}`;
  const transport = `https://codeload.github.com/democratizedspace/world/tar.gz/${WORLD_SOURCE.revision}`;
  assert.equal(host.dependencies[provenance.name], specifier);
  assert.equal(provenance.dependencySpecifier, specifier);
  assert.equal(provenance.lockedTransport, transport);
  const lock = read('pnpm-lock.yaml').toString();
  assert(
    lock.includes(`specifier: ${specifier}\n        version: ${transport}`)
  );
  assert(
    lock.includes(
      `'@democratizedspace/world@${transport}':\n    resolution: {tarball: ${transport}}`
    )
  );
  assert(
    host.scripts.prebuild.includes('node scripts/verify-world-installed.mjs')
  );
  assert(
    read('Dockerfile')
      .toString()
      .includes('RUN node frontend/scripts/verify-world-installed.mjs')
  );
});

test('installed package validation rejects changed, extra, and missing bytes or invalid paths', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-member-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from('exact fixture');
  const entries = [
    { path: 'web/fixture.mjs', bytes: bytes.length, sha256: hash(bytes) },
  ];
  mkdirSync(join(root, 'web'));
  const file = join(root, 'web', 'fixture.mjs');
  writeFileSync(file, bytes);
  assert.equal(verifyPackageDirectory(root, entries), 1);
  writeFileSync(file, Buffer.from('changed bytes'));
  assert.throws(
    () => verifyPackageDirectory(root, entries),
    /integrity mismatch/
  );
  writeFileSync(file, bytes);
  const extra = join(root, 'hidden.blend');
  writeFileSync(extra, bytes);
  assert.throws(
    () => verifyPackageDirectory(root, entries),
    /Unexpected World package path/
  );
  rmSync(extra);
  const extraDir = join(root, 'unreviewed');
  mkdirSync(extraDir);
  assert.throws(
    () => verifyPackageDirectory(root, entries),
    /Unexpected World package directory/
  );
  rmSync(extraDir, { recursive: true });
  rmSync(file);
  assert.throws(
    () => verifyPackageDirectory(root, entries),
    /Missing World package member/
  );
  assert.throws(
    () => verifyPackageDirectory(root, [{ ...entries[0], path: '../outside' }]),
    /Invalid World provenance member/
  );
});
