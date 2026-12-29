import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { inspectImage } from './ghcr-manifest.mjs';

const sourceRef = 'refs/heads/v3.3';
const sourceRepository = 'https://github.com/democratizedspace/dspace';
const imageRepository = 'ghcr.io/democratizedspace/dspace-preview';
const digest = /^sha256:[a-f0-9]{64}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const positiveDigits = /^[1-9][0-9]*$/;

export function previewReceipt({ env, indexBytes, verified }) {
  const {
    SHA,
    VERSION,
    APP_VERSION,
    STAMP,
    EXPECTED_INDEX,
    GITHUB_RUN_ID,
    GITHUB_RUN_ATTEMPT,
  } = env;
  assert.equal(env.GITHUB_REPOSITORY, 'democratizedspace/dspace');
  assert.equal(env.GITHUB_REF, sourceRef);
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(env.GITHUB_ACTOR, 'futuroptimist');
  assert.equal(env.GITHUB_TRIGGERING_ACTOR, 'futuroptimist');
  assert.match(SHA, shaPattern);
  assert.equal(env.GITHUB_SHA, SHA);
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(VERSION, 'v' + APP_VERSION + '+' + SHA.slice(0, 7));
  assert.match(STAMP, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.ok(Number.isFinite(Date.parse(STAMP)));
  assert.match(GITHUB_RUN_ID, positiveDigits);
  assert.match(GITHUB_RUN_ATTEMPT, positiveDigits);
  assert.match(EXPECTED_INDEX, digest);
  assert.equal(
    'sha256:' + createHash('sha256').update(indexBytes).digest('hex'),
    EXPECTED_INDEX
  );
  const index = JSON.parse(indexBytes.toString('utf8'));
  assert.equal(index.schemaVersion, 2);
  assert.equal(index.mediaType, 'application/vnd.oci.image.index.v1+json');
  assert.equal(index.manifests.length, 2);
  const platforms = Object.create(null);
  for (const child of index.manifests) {
    assert.equal(child.mediaType, 'application/vnd.oci.image.manifest.v1+json');
    assert.equal(child.platform.os, 'linux');
    assert.ok(['amd64', 'arm64'].includes(child.platform.architecture));
    assert.equal(platforms[child.platform.architecture], undefined);
    assert.match(child.digest, digest);
    platforms[child.platform.architecture] = child.digest;
  }
  assert.notEqual(platforms.amd64, platforms.arm64);
  assert.deepEqual(verified, {
    indexDigest: EXPECTED_INDEX,
    amd64Digest: platforms.amd64,
    arm64Digest: platforms.arm64,
  });
  return {
    schemaVersion: 1,
    recordType: 'v33-preview-image',
    environment: 'preview',
    sourceRef,
    sourceRepository,
    sourceRevision: SHA,
    runtimeSourceRevision: SHA,
    applicationVersion: APP_VERSION,
    buildVersion: VERSION,
    buildTimestamp: STAMP,
    imageRepository,
    imageTag: 'v3.3-' + SHA,
    imageDigest: EXPECTED_INDEX,
    imageAmd64Digest: platforms.amd64,
    imageArm64Digest: platforms.arm64,
    workflowRunId: GITHUB_RUN_ID,
    workflowRunAttempt: GITHUB_RUN_ATTEMPT,
    verifiedNativeArchitectures: ['amd64', 'arm64'],
  };
}

async function main() {
  const env = process.env;
  assert.match(env.SHA, shaPattern);
  assert.equal(env.GITHUB_SHA, env.SHA);
  assert.equal(env.GITHUB_REF, sourceRef);
  const indexBytes = await readFile(
    env.RUNNER_TEMP + '/native-index/index.json'
  );
  const verified = await inspectImage({
    owner: 'democratizedspace',
    repo: 'dspace-preview',
    tag: 'v3.3-' + env.SHA,
    revision: env.SHA,
    boundedReads: true,
    previewConfigStorage: true,
    username: env.GHCR_GUARD_USERNAME,
    password: env.GHCR_GUARD_PASSWORD, // scan-secrets: ignore (workflow secret reference)
  });
  const receipt = previewReceipt({ env, indexBytes, verified });
  await writeFile(
    'preview-image-receipt.json',
    JSON.stringify(receipt, null, 2) + '\n',
    {
      flag: 'wx',
    }
  );
  console.log(
    'Verified native preview index and wrote exact publication receipt.'
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
