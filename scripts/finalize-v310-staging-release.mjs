#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertSugarkubeMainCommit,
  compareStagingEvidence,
  STAGING_RELEASE_RECEIPT_DIR,
  validateV310Tuple,
} from './verify-v310-staging-release.mjs';

const SHA = /^[0-9a-f]{40}$/;
const MAX_INPUT_BYTES = 128 * 1024;
const CHECKS = ['qa', 'observability', 'soak', 'rollback'];
const ACCEPTANCE_KIND = 'dspace-staging-release-acceptance';
const RECEIPT_KIND = 'dspace-finalized-staging-release-evidence';
const REF = /^[A-Za-z0-9_.:/-]{1,256}$/;
const CHECK_REF = /^[A-Za-z0-9_.:/#-]{1,256}$/;

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}
function exactKeys(value, keys) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}
function canonicalTime(value) {
  requireThat(
    matches(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    'Invalid evidence timestamp'
  );
  const date = new Date(value);
  requireThat(
    Number.isFinite(+date) &&
      date.toISOString() === value.replace('Z', '.000Z'),
    'Invalid evidence timestamp'
  );
  return +date;
}
function decode(raw, label) {
  try {
    requireThat(
      Buffer.isBuffer(raw) && raw.length > 0 && raw.length <= MAX_INPUT_BYTES,
      'Invalid input size'
    );
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new Error(`Invalid or oversized ${label}`);
  }
}
function readBounded(path) {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = fstatSync(fd);
    requireThat(
      stat.isFile() && stat.size > 0 && stat.size <= MAX_INPUT_BYTES,
      'Input must be a bounded regular file'
    );
    const buf = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let used = 0;
    while (used < buf.length) {
      const count = readSync(fd, buf, used, buf.length - used);
      if (count === 0) break;
      used += count;
    }
    requireThat(
      used === stat.size,
      'Input changed or exceeded size limit during read'
    );
    return buf.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

function readRollout(raw) {
  const rollout = decode(raw, 'Sugarkube rollout evidence');
  requireThat(
    rollout?.schemaVersion === 3 &&
      rollout.kind === 'dspace-immutable-staging-rollout' &&
      rollout.recordType === 'final' &&
      rollout.environment === 'staging' &&
      rollout.app === 'dspace' &&
      rollout.applicationVersion === '3.1.0' &&
      (!Object.hasOwn(rollout, 'chartSourceRevision') ||
        rollout.chartSourceRevision === rollout.sourceRevision) &&
      matches(
        rollout.rolloutBinding,
        /^sugarkube-immutable-staging:[a-f0-9]{64}:sha256:[a-f0-9]{64}$/
      ) &&
      Number.isSafeInteger(rollout.helmRevision) &&
      rollout.helmRevision > 0 &&
      Array.isArray(rollout.pods) &&
      rollout.pods.length > 0,
    'A finalized bound Sugarkube rollout for DSPACE 3.1.0 is required'
  );
  requireThat(
    rollout.expectedDefaultChatProvider === 'token-place',
    'DSPACE 3.1.0 staging must default to token-place'
  );
  const platforms = ['linux/amd64', 'linux/arm64'];
  requireThat(
    exactKeys(rollout.imagePlatforms, platforms),
    'Rollout requires both image platforms'
  );
  const pair = {
    environment: 'staging',
    applicationVersion: '3.1.0',
    sourceRevision: rollout.sourceRevision,
    imageIndexDigest: rollout.imageDigest,
    platformDigests: Object.fromEntries(
      platforms.map((platform) => [
        platform,
        rollout.imagePlatforms[platform]?.digest,
      ])
    ),
    chartVersion: rollout.chartVersion,
    chartDigest: rollout.chartDigest,
    helmRevision: rollout.helmRevision,
    rolloutEvidenceDigest: `sha256:${createHash('sha256').update(raw).digest('hex')}`,
  };
  validateV310Tuple(pair);
  return { rollout, pair };
}

export function acceptanceTemplate(rolloutBytes) {
  const { pair } = readRollout(rolloutBytes);
  return {
    kind: ACCEPTANCE_KIND,
    schemaVersion: 1,
    ...pair,
    stagingAcceptanceRef: '',
    acceptedAt: '',
    checks: Object.fromEntries(
      CHECKS.map((name) => [name, { passed: false, evidenceRef: '' }])
    ),
  };
}

function verifiedRuntime(value, pair) {
  requireThat(
    exactKeys(value, ['rolloutEvidenceDigest', 'runtimeVerification']) &&
      value.rolloutEvidenceDigest === pair.rolloutEvidenceDigest,
    'Sugarkube live verification did not bind the exact rollout bytes'
  );
  const proof = value.runtimeVerification;
  const expected = {
    schemaVersion: 1,
    environment: 'staging',
    release: 'dspace',
    namespace: 'dspace',
    applicationVersion: '3.1.0',
    runtimeSourceRevision: pair.sourceRevision,
    frontendSourceRevision: pair.sourceRevision,
    defaultProvider: 'token-place',
  };
  requireThat(
    exactKeys(proof, [...Object.keys(expected), 'journeys']) &&
      Object.entries(expected).every(([key, value]) => proof[key] === value),
    'Sugarkube live runtime proof does not match the staging release'
  );
  const journeys = proof.journeys;
  requireThat(
    Array.isArray(journeys) &&
      journeys.some((item) => item?.name === '/chat') &&
      new Set(journeys.map((item) => item?.name)).size === journeys.length &&
      journeys.every(
        (item) =>
          exactKeys(item, ['name', 'passed']) &&
          matches(item.name, /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/) &&
          item.passed === true
      ),
    'Sugarkube live runtime proof lacks passing journeys'
  );
}

export async function finalizeStagingRelease(
  rolloutBytes,
  acceptanceBytes,
  liveVerify,
  now
) {
  const { rollout, pair } = readRollout(rolloutBytes);
  const acceptance = decode(acceptanceBytes, 'staging QA acceptance');
  requireThat(
    exactKeys(acceptance, [
      'kind',
      'schemaVersion',
      ...Object.keys(pair),
      'stagingAcceptanceRef',
      'acceptedAt',
      'checks',
    ]) &&
      acceptance.kind === ACCEPTANCE_KIND &&
      acceptance.schemaVersion === 1 &&
      Object.entries(pair).every(([name, value]) =>
        name === 'platformDigests'
          ? exactKeys(acceptance.platformDigests, Object.keys(value)) &&
            Object.entries(value).every(
              ([key, digest]) => acceptance.platformDigests[key] === digest
            )
          : acceptance[name] === value
      ),
    'Staging QA acceptance does not match the exact rollout pair'
  );
  const accepted = canonicalTime(acceptance.acceptedAt);
  requireThat(
    canonicalTime(rollout.approvedAt) <= accepted &&
      rollout.pods.every((pod) => canonicalTime(pod?.startTime) <= accepted) &&
      accepted <= canonicalTime(now()),
    'Staging acceptance must follow the observed rollout and cannot be in the future'
  );
  requireThat(
    matches(acceptance.stagingAcceptanceRef, REF) &&
      exactKeys(acceptance.checks, CHECKS) &&
      CHECKS.every((name) => {
        const check = acceptance.checks[name];
        return (
          exactKeys(check, ['passed', 'evidenceRef']) &&
          check.passed === true &&
          matches(check.evidenceRef, CHECK_REF)
        );
      }),
    'Owner-reviewed evidence is required for QA, observability, soak and rollback'
  );
  verifiedRuntime(await liveVerify(), pair);
  const receipt = {
    kind: RECEIPT_KIND,
    schemaVersion: 1,
    ...pair,
    stagingAcceptanceRef: acceptance.stagingAcceptanceRef,
    finalizedAt: now(),
    checks: Object.fromEntries(CHECKS.map((name) => [name, true])),
  };
  requireThat(
    accepted <= canonicalTime(receipt.finalizedAt),
    'Clock changed during staging finalization'
  );
  compareStagingEvidence(receipt, pair);
  return receipt;
}

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function trustedCheckout(path, approvedCommit) {
  requireThat(
    matches(approvedCommit, SHA),
    'Supply the full reviewed Sugarkube commit'
  );
  const repo = realpathSync(path);
  requireThat(
    git(repo, 'rev-parse', '--show-toplevel') === repo &&
      git(repo, 'rev-parse', 'HEAD') === approvedCommit &&
      git(repo, 'status', '--porcelain', '--untracked-files=all') === '',
    'Use a clean Sugarkube checkout at its exact reviewed commit'
  );
  await assertSugarkubeMainCommit(approvedCommit);
  return repo;
}

function reverify(repo, rollout, smokeRunner, config) {
  const scratch = mkdtempSync(join(tmpdir(), 'dspace-staging-release-'));
  try {
    const snapshot = join(scratch, 'rollout.json');
    writeFileSync(snapshot, rollout, { flag: 'wx', mode: 0o600 });
    const result = spawnSync(
      'just',
      [
        'dspace-reverify-immutable-staging',
        snapshot,
        smokeRunner,
        ...(config ? [config] : []),
      ],
      {
        cwd: repo,
        timeout: 480_000,
        maxBuffer: MAX_INPUT_BYTES,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    requireThat(
      !result.error && result.status === 0 && !result.signal,
      'Sugarkube live staging re-verification failed'
    );
    return decode(result.stdout, 'Sugarkube live runtime proof');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function storeReceipt(repo, receipt) {
  let directory = repo;
  for (const part of STAGING_RELEASE_RECEIPT_DIR.split('/')) {
    directory = join(directory, part);
    try {
      mkdirSync(directory);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    requireThat(
      lstatSync(directory).isDirectory(),
      'Receipt directory must not be a symlink'
    );
  }
  const path = join(directory, `${receipt.sourceRevision}.json`);
  const scratch = mkdtempSync(join(directory, '.release-receipt-'));
  try {
    const complete = join(scratch, 'receipt.json');
    writeFileSync(complete, `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    // Link in complete bytes without replacing any existing finalized receipt.
    linkSync(complete, path);
    return path;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const modes = ['--acceptance-template', '--finalize'];
  const mode = process.argv[2];
  requireThat(modes.includes(mode), 'Use --acceptance-template or --finalize');
  const { values, tokens } = parseArgs({
    args: process.argv.slice(3),
    tokens: true,
    options: {
      rollout: { type: 'string' },
      acceptance: { type: 'string' },
      sugarkube: { type: 'string' },
      'sugarkube-commit': { type: 'string' },
      'smoke-runner': { type: 'string' },
      config: { type: 'string' },
    },
  });
  requireThat(
    Object.values(values).every((value) => value && !value.startsWith('-')) &&
      tokens.length === Object.keys(values).length,
    'Input options must have a single nonempty value'
  );
  requireThat(values.rollout, 'Supply --rollout');
  const rollout = readBounded(values.rollout);
  if (mode === '--acceptance-template') {
    requireThat(
      Object.keys(values).length === 1,
      'Template mode accepts only --rollout'
    );
    console.log(JSON.stringify(acceptanceTemplate(rollout), null, 2));
    return;
  }
  requireThat(
    values.acceptance &&
      values.sugarkube &&
      values['sugarkube-commit'] &&
      values['smoke-runner'],
    'Supply --acceptance, --sugarkube, --sugarkube-commit, and --smoke-runner'
  );
  const acceptance = readBounded(values.acceptance);
  const repo = await trustedCheckout(
    values.sugarkube,
    values['sugarkube-commit']
  );
  const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const receipt = await finalizeStagingRelease(
    rollout,
    acceptance,
    () =>
      reverify(
        repo,
        rollout,
        resolve(values['smoke-runner']),
        values.config && resolve(values.config)
      ),
    now
  );
  console.log(storeReceipt(repo, receipt));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(
      error?.code
        ? 'Unable to read, verify, or write staging evidence'
        : (error?.message ?? 'Unable to finalize staging evidence')
    );
    process.exitCode = 1;
  });
}
