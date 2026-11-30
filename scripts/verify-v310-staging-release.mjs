#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readLocalCoordinates } from './check-release-consistency.mjs';
import { inspectChart, inspectImage } from './ghcr-manifest.mjs';

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SEMVER = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const REPOSITORY = 'futuroptimist/sugarkube';
export const STAGING_RELEASE_RECEIPT_DIR =
  'deployment-evidence/dspace/staging/release-candidates';
const POINTER = 'DSPACE-Staging-Evidence-Commit:';
const OWNER = 'futuroptimist';
const MAX_RECEIPT_BYTES = 16 * 1024;
const BOUND_FIELDS = [
  'sourceRevision',
  'imageIndexDigest',
  'chartVersion',
  'chartDigest',
];

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}
function valid(value, pattern, label) {
  requireThat(
    typeof value === 'string' && pattern.test(value),
    `Invalid ${label}`
  );
  return value;
}
function exactKeys(value, keys, label) {
  requireThat(
    value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
    `Missing or unexpected ${label} fields`
  );
}

export function parseReleaseApproval({ body, author, actor, triggeringActor }) {
  requireThat(
    [author, actor, triggeringActor].every((login) => login === OWNER),
    'DSPACE v3.1.0 approval requires the release owner to author and run release publication'
  );
  requireThat(typeof body === 'string', 'Missing release notes');
  const lines = body
    .split(/\r?\n/)
    .filter((line) => line.trimStart().startsWith(POINTER));
  requireThat(
    lines.length === 1,
    'Release notes must pin exactly one staging evidence commit'
  );
  const [prefix, commit] = lines[0].split(' ');
  requireThat(
    lines[0] === `${POINTER} ${commit}` && prefix === POINTER,
    'Malformed staging evidence pointer'
  );
  return valid(commit, SHA, 'Sugarkube staging evidence commit');
}

function authorizeEvent(release, event, eventName, actor, triggeringActor) {
  requireThat(
    release.tag_name === 'v3.1.0' &&
      release.draft === false &&
      Number.isSafeInteger(release.id) &&
      release.id > 0 &&
      typeof release.published_at === 'string' &&
      release.published_at.length > 0,
    'This gate requires a published DSPACE v3.1.0 Release'
  );
  const pin = (data) =>
    parseReleaseApproval({
      body: data.body,
      author: data.author?.login,
      actor,
      triggeringActor,
    });
  const evidenceCommit = pin(release);
  let confirmed;
  if (eventName === 'release') {
    const snapshot = event.release;
    requireThat(
      event.action === 'published' &&
        event.sender?.login === OWNER &&
        snapshot?.id === release.id &&
        snapshot.tag_name === release.tag_name &&
        snapshot.draft === false &&
        snapshot.published_at === release.published_at,
      'Missing matching owner publication event'
    );
    confirmed = pin(snapshot);
  } else if (eventName === 'workflow_dispatch') {
    requireThat(
      event.inputs?.release_tag === release.tag_name,
      'Recovery release tag mismatch'
    );
    confirmed = valid(
      event.inputs.staging_evidence_commit,
      SHA,
      'owner-confirmed staging evidence commit for recovery'
    );
  } else {
    throw new Error('Unsupported event for DSPACE v3.1.0 publication');
  }
  requireThat(
    confirmed === evidenceCommit,
    'Owner-approved staging evidence commit does not match current release notes'
  );
  return evidenceCommit;
}

export function validateV310Tuple(tuple) {
  valid(tuple.sourceRevision, SHA, 'source revision');
  valid(tuple.imageIndexDigest, DIGEST, 'image index digest');
  valid(tuple.chartVersion, SEMVER, 'chart version');
  requireThat(
    !['3.1.1', '3.1.2', '3.1.3'].includes(tuple.chartVersion),
    'A historical chart may not be selected'
  );
  valid(tuple.chartDigest, DIGEST, 'chart digest');
  exactKeys(
    tuple.platformDigests,
    ['linux/amd64', 'linux/arm64'],
    'platform digest'
  );
  const amd64 = valid(
    tuple.platformDigests['linux/amd64'],
    DIGEST,
    'AMD64 manifest digest'
  );
  const arm64 = valid(
    tuple.platformDigests['linux/arm64'],
    DIGEST,
    'ARM64 manifest digest'
  );
  requireThat(
    new Set([amd64, arm64, tuple.imageIndexDigest]).size === 3,
    'The image index and two platform manifest digests must be distinct'
  );
}
export function compareStagingEvidence(receipt, expected) {
  exactKeys(
    receipt,
    [
      'schemaVersion',
      'kind',
      'environment',
      'applicationVersion',
      ...BOUND_FIELDS,
      'platformDigests',
      'helmRevision',
      'stagingAcceptanceRef',
      'finalizedAt',
      'rolloutEvidenceDigest',
      'checks',
    ],
    'staging evidence'
  );
  requireThat(
    receipt.schemaVersion === 1 &&
      receipt.kind === 'dspace-finalized-staging-release-evidence' &&
      receipt.environment === 'staging' &&
      receipt.applicationVersion === '3.1.0',
    'A finalized staging release evidence record for DSPACE 3.1.0 is required'
  );
  requireThat(
    Number.isSafeInteger(receipt.helmRevision) && receipt.helmRevision > 0,
    'Invalid staged Helm revision'
  );
  valid(
    receipt.stagingAcceptanceRef,
    /^[A-Za-z0-9_.:/-]{1,256}$/,
    'staging acceptance reference'
  );
  valid(
    receipt.finalizedAt,
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
    'finalization time'
  );
  const parsed = new Date(receipt.finalizedAt);
  requireThat(
    Number.isFinite(+parsed) &&
      parsed.toISOString() === receipt.finalizedAt.replace('Z', '.000Z'),
    'Invalid finalization time'
  );
  valid(receipt.rolloutEvidenceDigest, DIGEST, 'rollout evidence digest');
  const required = ['qa', 'observability', 'soak', 'rollback'];
  exactKeys(receipt.checks, required, 'staging check');
  requireThat(
    required.every((key) => receipt.checks[key] === true),
    'Every staging check must pass'
  );
  validateV310Tuple(receipt);
  validateV310Tuple(expected);
  for (const field of BOUND_FIELDS) {
    requireThat(
      receipt[field] === expected[field],
      `Staged ${field} does not match release inputs`
    );
  }
  for (const platform of ['linux/amd64', 'linux/arm64']) {
    requireThat(
      receipt.platformDigests[platform] === expected.platformDigests[platform],
      `Staged ${platform} digest does not match release inputs`
    );
  }
}

async function readGithub(endpoint, request = fetch) {
  const response = await request(
    `https://api.github.com/repos/${REPOSITORY}/${endpoint}`,
    {
      redirect: 'error',
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15_000),
    }
  );
  requireThat(
    response.ok && response.body,
    `Sugarkube GitHub API failed (HTTP ${response.status})`
  );
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    requireThat(
      bytes <= 4 * 1024 * 1024,
      'Sugarkube GitHub API response is too large'
    );
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function assertSugarkubeMainCommit(commit, request = fetch) {
  valid(commit, SHA, 'Sugarkube commit');
  const branch = await readGithub('git/ref/heads/main', request);
  requireThat(
    branch.ref === 'refs/heads/main' && branch.object?.type === 'commit',
    'Invalid Sugarkube main ref'
  );
  const main = valid(branch.object.sha, SHA, 'Sugarkube main commit');
  if (main !== commit) {
    const comparison = await readGithub(
      `compare/${commit}...${main}?per_page=1`,
      request
    );
    requireThat(
      comparison.status === 'ahead' &&
        comparison.behind_by === 0 &&
        comparison.base_commit?.sha === commit &&
        comparison.merge_base_commit?.sha === commit,
      'Pinned commit is not on canonical Sugarkube main'
    );
  }
}

export async function fetchTrustedEvidence(
  evidenceCommit,
  sourceRevision,
  request = fetch
) {
  valid(sourceRevision, SHA, 'source revision');
  await assertSugarkubeMainCommit(evidenceCommit, request);
  const path = `${STAGING_RELEASE_RECEIPT_DIR}/${sourceRevision}.json`;
  const file = await readGithub(
    `contents/${path}?ref=${evidenceCommit}`,
    request
  );
  requireThat(
    file.type === 'file' &&
      file.path === path &&
      Number.isSafeInteger(file.size) &&
      file.size > 0 &&
      file.size <= MAX_RECEIPT_BYTES &&
      file.encoding === 'base64' &&
      typeof file.content === 'string',
    'Staging evidence is not a bounded file at the approved commit'
  );
  const encoded = file.content.replace(/\n/g, '');
  const bytes = Buffer.from(encoded, 'base64');
  requireThat(
    bytes.toString('base64') === encoded && bytes.length === file.size,
    'Malformed staging evidence file'
  );
  const blobSha = createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
  requireThat(blobSha === file.sha, 'Staging evidence blob hash mismatch');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function env(name) {
  const value = process.env[name];
  requireThat(Boolean(value), `Missing ${name}`);
  return value;
}

async function inspectCandidate(sourceRevision) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  requireThat(
    head === sourceRevision,
    'Checkout must be the exact proposed release source'
  );
  requireThat(
    execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      encoding: 'utf8',
    }).trim() === '',
    'Tracked files in the candidate checkout must be clean'
  );
  const { applicationVersion, chartVersion } = readLocalCoordinates();
  requireThat(
    applicationVersion === '3.1.0',
    'This preflight is only for DSPACE 3.1.0'
  );
  const chartTagSource = execFileSync(
    'git',
    ['rev-parse', `refs/tags/chart-v${chartVersion}^{commit}`],
    { encoding: 'utf8' }
  ).trim();
  requireThat(
    chartTagSource === sourceRevision,
    'Chart Git tag must identify the proposed release source'
  );
  const imageTag = valid(
    env('IMAGE_TAG'),
    /^(main|v3)-[0-9a-f]{7}$/,
    'immutable image tag'
  );
  requireThat(
    imageTag.endsWith(`-${sourceRevision.slice(0, 7)}`),
    'Image tag does not match release source'
  );
  const registry = {
    owner: 'democratizedspace',
    username: env('GHCR_GUARD_USERNAME'),
    password: env('GHCR_GUARD_PASSWORD'),
    revision: sourceRevision,
    boundedReads: true,
  };
  const [image, chart] = await Promise.all([
    inspectImage({ ...registry, repo: 'dspace', tag: imageTag }),
    inspectChart({
      ...registry,
      repo: 'charts/dspace',
      tag: chartVersion,
      version: chartVersion,
      appVersion: applicationVersion,
    }),
  ]);
  return {
    sourceRevision,
    imageIndexDigest: image.indexDigest,
    platformDigests: {
      'linux/amd64': image.amd64Digest,
      'linux/arm64': image.arm64Digest,
    },
    chartVersion,
    chartDigest: chart.digest,
  };
}

async function main() {
  const [mode, ...extra] = process.argv.slice(2);
  requireThat(
    extra.length === 0 &&
      ['--owner-preflight', '--before-alias'].includes(mode),
    'Use --owner-preflight or --before-alias'
  );
  const sourceRevision = valid(env('SOURCE_SHA'), SHA, 'source revision');
  let evidenceRef;
  if (mode === '--owner-preflight') {
    evidenceRef = valid(
      env('STAGING_EVIDENCE_COMMIT'),
      SHA,
      'Sugarkube staging evidence commit'
    );
  } else {
    const release = JSON.parse(readFileSync(env('RELEASE_JSON_PATH'), 'utf8'));
    const event = JSON.parse(readFileSync(env('GITHUB_EVENT_PATH'), 'utf8'));
    evidenceRef = authorizeEvent(
      release,
      event,
      env('GITHUB_EVENT_NAME'),
      env('RELEASE_ACTOR'),
      env('RELEASE_TRIGGERING_ACTOR')
    );
  }
  const receipt = await fetchTrustedEvidence(evidenceRef, sourceRevision);
  const expected =
    mode === '--owner-preflight'
      ? await inspectCandidate(sourceRevision)
      : {
          sourceRevision,
          imageIndexDigest: env('IMAGE_DIGEST'),
          platformDigests: {
            'linux/amd64': env('AMD64_DIGEST'),
            'linux/arm64': env('ARM64_DIGEST'),
          },
          chartVersion: env('CHART_VERSION'),
          chartDigest: env('CHART_DIGEST'),
        };
  compareStagingEvidence(receipt, expected);
  console.log(
    `DSPACE 3.1.0 staging evidence matches the exact release tuple (Sugarkube ${evidenceRef}).`
  );
  console.log(JSON.stringify(expected));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  });
}
