import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import './finalize-v310-staging-release.test.mjs';
import {
  compareStagingEvidence,
  fetchTrustedEvidence,
  parseReleaseApproval,
} from './verify-v310-staging-release.mjs';

const sha = (char) => char.repeat(40);
const digest = (char) => `sha256:${char.repeat(64)}`;
const evidenceCommit = sha('c');
const head = sha('d');
const owner = 'futuroptimist';
const approvals = {
  body: `## Release\n\nDSPACE-Staging-Evidence-Commit: ${evidenceCommit}\n`,
  author: owner,
  actor: owner,
  triggeringActor: owner,
};
const expected = {
  sourceRevision: sha('b'),
  imageIndexDigest: digest('1'),
  platformDigests: { 'linux/amd64': digest('2'), 'linux/arm64': digest('3') },
  chartVersion: '3.1.4',
  chartDigest: digest('4'),
};
const receipt = {
  ...expected,
  schemaVersion: 1,
  kind: 'dspace-finalized-staging-release-evidence',
  environment: 'staging',
  applicationVersion: '3.1.0',
  helmRevision: 32,
  stagingAcceptanceRef: 'https://github.com/futuroptimist/sugarkube/issues/123',
  finalizedAt: '2026-12-01T12:00:00Z',
  rolloutEvidenceDigest: digest('5'),
  checks: { qa: true, observability: true, soak: true, rollback: true },
};

test('approval is owner-run, single, canonical and pins a full Sugarkube commit', () => {
  assert.equal(parseReleaseApproval(approvals), evidenceCommit);
  for (const prop of ['author', 'actor', 'triggeringActor'])
    assert.throws(
      () => parseReleaseApproval({ ...approvals, [prop]: 'other' }),
      /owner/
    );
  for (const body of [
    '',
    approvals.body.repeat(2),
    approvals.body.replace('Commit:', 'Commit: '),
    approvals.body.replace(evidenceCommit, evidenceCommit.slice(0, 7)),
    approvals.body.replace(evidenceCommit, './main'),
  ])
    assert.throws(
      () => parseReleaseApproval({ ...approvals, body }),
      /pointer|commit/
    );
});

test('staging receipt must bind every release field and all four passing checks', () => {
  assert.doesNotThrow(() => compareStagingEvidence(receipt, expected));
  for (const key of [
    'sourceRevision',
    'imageIndexDigest',
    'chartVersion',
    'chartDigest',
  ]) {
    const changed =
      key === 'sourceRevision'
        ? sha('f')
        : key === 'chartVersion'
          ? '3.1.5'
          : digest('f');
    assert.throws(
      () => compareStagingEvidence({ ...receipt, [key]: changed }, expected),
      /does not match/
    );
  }
  for (const platform of Object.keys(expected.platformDigests)) {
    assert.throws(
      () =>
        compareStagingEvidence(
          {
            ...receipt,
            platformDigests: {
              ...receipt.platformDigests,
              [platform]: digest('f'),
            },
          },
          expected
        ),
      /does not match/
    );
  }
  for (const modified of [
    { ...receipt, kind: 'preflight' },
    { ...receipt, environment: 'prod' },
    { ...receipt, finalizedAt: '2026-02-30T00:00:00Z' },
    { ...receipt, helmRevision: 0 },
    { ...receipt, stagingAcceptanceRef: '' },
    ...['3.1.1', '3.1.2', '3.1.3'].map((chartVersion) => ({
      ...receipt,
      chartVersion,
    })),
    { ...receipt, additionalField: 'not allowed' },
    { ...receipt, platformDigests: { 'linux/amd64': digest('2') } },
    { ...receipt, checks: { ...receipt.checks, soak: false } },
    { ...receipt, checks: { qa: true, soak: true, rollback: true } },
    expected,
    null,
  ])
    assert.throws(() => compareStagingEvidence(modified, expected));
});

function fixtures({
  fileEdits = {},
  compareEdits = {},
  acceptedReceipt = receipt,
  mainHead = head,
  fileFailure = false,
} = {}) {
  const path = `deployment-evidence/dspace/staging/release-candidates/${expected.sourceRevision}.json`;
  const bytes = Buffer.from(JSON.stringify(acceptedReceipt));
  const repo = 'https://api.github.com/repos/futuroptimist/sugarkube';
  return {
    [`${repo}/git/ref/heads/main`]: {
      ref: 'refs/heads/main',
      object: { type: 'commit', sha: mainHead },
    },
    [`${repo}/compare/${evidenceCommit}...${head}?per_page=1`]: {
      status: 'ahead',
      behind_by: 0,
      base_commit: { sha: evidenceCommit },
      merge_base_commit: { sha: evidenceCommit },
      ...compareEdits,
    },
    [`${repo}/contents/${path}?ref=${evidenceCommit}`]: fileFailure
      ? null
      : {
          type: 'file',
          path,
          size: bytes.length,
          encoding: 'base64',
          content: bytes.toString('base64'),
          sha: createHash('sha1')
            .update(`blob ${bytes.length}\0`)
            .update(bytes)
            .digest('hex'),
          ...fileEdits,
        },
  };
}
function request(map, seen) {
  return async (url, options) => {
    assert.equal(options.redirect, 'error');
    seen?.push(url);
    assert.ok(Object.hasOwn(map, url), url);
    return Response.json(map[url], { status: map[url] ? 200 : 404 });
  };
}

test('only read canonical pinned bytes on main; deny forks, ambiguous refs and corrupted blobs', async () => {
  const seen = [];
  assert.deepEqual(
    await fetchTrustedEvidence(
      evidenceCommit,
      expected.sourceRevision,
      request(fixtures(), seen)
    ),
    receipt
  );
  assert.equal(seen.length, 3);
  assert.deepEqual(
    await fetchTrustedEvidence(
      evidenceCommit,
      expected.sourceRevision,
      request(fixtures({ mainHead: evidenceCommit }))
    ),
    receipt
  );
  await assert.rejects(
    fetchTrustedEvidence(
      'other/repo/main',
      expected.sourceRevision,
      request({})
    ),
    /Invalid/
  );
  for (const opts of [
    { compareEdits: { status: 'diverged', behind_by: 2 } },
    { compareEdits: { merge_base_commit: { sha: sha('f') } } },
    { fileFailure: true },
    { fileEdits: { content: 'e30=' } },
    { fileEdits: { size: 32_000 } },
    { fileEdits: { sha: sha('f') } },
    { fileEdits: { type: 'symlink' } },
    { fileEdits: { path: 'different.json' } },
  ])
    await assert.rejects(
      fetchTrustedEvidence(
        evidenceCommit,
        expected.sourceRevision,
        request(fixtures(opts))
      )
    );
});

const workflow = readFileSync(
  new URL('../.github/workflows/ci-image.yml', import.meta.url),
  'utf8'
);
const job = workflow.split('  semantic-release:')[1];
const alias = job
  .split('      - name: Publish semantic alias exactly once')[1]
  .split('      - name: Verify semantic alias digest equality')[0];
const script = alias
  .split('        run: |\n')[1]
  .split('\n')
  .map((line) => line.slice(10))
  .join('\n');

test('the actual alias step binds the checked provenance outputs after the authoritative absence guard', () => {
  assert.ok(job.includes("github.event_name == 'release'"));
  assert.ok(job.includes("github.event_name == 'workflow_dispatch'"));
  assert.ok(
    job.indexOf('Refuse an existing semantic tag (final)') <
      job.indexOf('Publish semantic alias exactly once')
  );
  assert.ok(
    job.includes(
      'run: node scripts/check-release-consistency.mjs --pre-semantic'
    )
  );
  for (const binding of [
    'SOURCE_SHA: ${{ steps.source.outputs.source_sha }}',
    'IMAGE_DIGEST: ${{ steps.immutable_image.outputs.indexDigest }}',
    'AMD64_DIGEST: ${{ steps.immutable_image.outputs.amd64Digest }}',
    'ARM64_DIGEST: ${{ steps.immutable_image.outputs.arm64Digest }}',
    'CHART_VERSION: ${{ steps.coordinates.outputs.chartVersion }}',
    'CHART_DIGEST: ${{ steps.chart.outputs.chartDigest }}',
  ])
    assert.ok(alias.includes(binding), binding);
  assert.match(
    script,
    /node scripts\/verify-v310-staging-release\.mjs --before-alias[\s\S]*docker buildx imagetools create/
  );
});

test('with registry/check outputs populated, run real alias step: zero writes on missing/mismatched evidence', () => {
  const cwd = new URL('..', import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), 'v310-release-test-'));
  const calls = join(dir, 'alias-calls');
  const approvalFile = join(dir, 'dspace-release-approval.json');
  const hook = join(dir, 'fetch.mjs');
  const eventFile = join(dir, 'event.json');
  try {
    writeFileSync(
      join(dir, 'docker'),
      '#!/bin/sh\nset -eu\nprintf "%s\\n" "$*" >> "$MOCK_DOCKER_CALLS"\n',
      { mode: 0o700 }
    );
    const run = ({
      candidate = receipt,
      body = approvals.body,
      semanticTag = 'v3.1.0',
      fileFailure = false,
      eventName = 'release',
      publishedBody = body,
      confirmedCommit = '',
    } = {}) => {
      writeFileSync(calls, '');
      const release = {
        id: 13,
        tag_name: 'v3.1.0',
        draft: false,
        published_at: '2026-12-01T12:00:00Z',
        body,
        author: { login: owner },
      };
      writeFileSync(approvalFile, JSON.stringify(release));
      writeFileSync(
        eventFile,
        JSON.stringify(
          eventName === 'release'
            ? {
                action: 'published',
                sender: { login: owner },
                release: { ...release, body: publishedBody },
              }
            : {
                inputs: {
                  release_tag: release.tag_name,
                  staging_evidence_commit: confirmedCommit,
                },
              }
        )
      );
      const map = fixtures({ acceptedReceipt: candidate, fileFailure });
      writeFileSync(
        hook,
        `const map = ${JSON.stringify(map)};\n globalThis.fetch = (url) => Promise.resolve(Response.json(map[url] ?? null, {status:map[url] ? 200 : 404}));`
      );
      return spawnSync('bash', ['-c', script], {
        cwd,
        encoding: 'utf8',
        env: {
          HOME: process.env.HOME,
          PATH: `${dir}${delimiter}${process.env.PATH}`,
          NODE_OPTIONS: `--import=${hook}`,
          MOCK_DOCKER_CALLS: calls,
          RUNNER_TEMP: dir,
          GITHUB_EVENT_PATH: eventFile,
          GITHUB_EVENT_NAME: eventName,
          RELEASE_ACTOR: owner,
          RELEASE_TRIGGERING_ACTOR: owner,
          SEMANTIC_TAG: semanticTag,
          IMAGE_TAG: `main-${expected.sourceRevision.slice(0, 7)}`,
          SOURCE_SHA: expected.sourceRevision,
          IMAGE_DIGEST: expected.imageIndexDigest,
          AMD64_DIGEST: expected.platformDigests['linux/amd64'],
          ARM64_DIGEST: expected.platformDigests['linux/arm64'],
          CHART_VERSION: expected.chartVersion,
          CHART_DIGEST: expected.chartDigest,
        },
      });
    };
    for (const params of [
      { candidate: { ...receipt, chartDigest: digest('e') } },
      {
        candidate: {
          ...receipt,
          platformDigests: {
            ...receipt.platformDigests,
            'linux/arm64': digest('e'),
          },
        },
      },
      { candidate: { ...receipt, kind: 'preflight' } },
      { body: 'No owner pointer' },
      { publishedBody: approvals.body.replace(evidenceCommit, sha('e')) },
      { eventName: 'workflow_dispatch', confirmedCommit: sha('e') },
      { eventName: 'workflow_dispatch' },
      { fileFailure: true },
    ]) {
      const result = run(params);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(readFileSync(calls, 'utf8'), '');
    }
    const passed = run();
    assert.equal(passed.status, 0, passed.stderr);
    const mutation = readFileSync(calls, 'utf8').trim().split('\n');
    assert.equal(mutation.length, 1);
    assert.match(
      mutation[0],
      /imagetools create --tag ghcr.io\/democratizedspace\/dspace:v3\.1\.0 /
    );
    assert.match(mutation[0], new RegExp(`@${expected.imageIndexDigest}$`));
    const recovery = run({
      eventName: 'workflow_dispatch',
      confirmedCommit: evidenceCommit,
    });
    assert.equal(recovery.status, 0, recovery.stderr);
    assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 1);
    const laterRelease = run({ semanticTag: 'v3.1.1', fileFailure: true });
    assert.equal(laterRelease.status, 0, laterRelease.stderr);
    assert.match(readFileSync(calls, 'utf8'), /dspace:v3\.1\.1 /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
