import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  acceptanceTemplate,
  finalizeStagingRelease,
} from './finalize-v310-staging-release.mjs';
import {
  compareStagingEvidence,
  STAGING_RELEASE_RECEIPT_DIR,
} from './verify-v310-staging-release.mjs';

const sha = (digit) => digit.repeat(40);
const digest = (digit) => `sha256:${digit.repeat(64)}`;
const encode = (input) => Buffer.from(JSON.stringify(input));
const rollout = {
  schemaVersion: 3,
  kind: 'dspace-immutable-staging-rollout',
  recordType: 'final',
  app: 'dspace',
  applicationVersion: '3.1.0',
  environment: 'staging',
  rolloutBinding: `sugarkube-immutable-staging:${'1'.repeat(64)}:${digest('2')}`,
  sourceRevision: sha('c'),
  imageDigest: digest('3'),
  imagePlatforms: {
    'linux/amd64': { digest: digest('4'), variant: '' },
    'linux/arm64': { digest: digest('5'), variant: 'v8' },
  },
  chartVersion: '3.1.4',
  chartDigest: digest('6'),
  helmRevision: 33,
  approvedAt: '2026-11-01T12:00:00Z',
  expectedDefaultChatProvider: 'token-place',
  pods: [{ startTime: '2026-11-01T12:02:00Z' }],
};
const liveRuntime = {
  schemaVersion: 1,
  environment: 'staging',
  release: 'dspace',
  namespace: 'dspace',
  applicationVersion: '3.1.0',
  runtimeSourceRevision: rollout.sourceRevision,
  frontendSourceRevision: rollout.sourceRevision,
  defaultProvider: 'token-place',
  journeys: [{ name: '/chat', passed: true }],
};
const rolloutBytes = encode(rollout);
const proof = {
  rolloutEvidenceDigest: `sha256:${createHash('sha256').update(rolloutBytes).digest('hex')}`,
  runtimeVerification: liveRuntime,
};
const template = acceptanceTemplate(rolloutBytes);
const acceptance = {
  ...template,
  acceptedAt: '2026-11-02T12:00:00Z',
  stagingAcceptanceRef: 'qa.md',
  checks: Object.fromEntries(
    Object.keys(template.checks).map((key) => [
      key,
      { passed: true, evidenceRef: `qa.md#${key}` },
    ])
  ),
};
const now = () => '2026-11-02T13:00:00Z';

test('DSPACE finalizer owns v3.1.0 release policy, not generic staging acceptance', async () => {
  for (const invalid of [
    { applicationVersion: '3.1.1' },
    { chartVersion: '3.1.1' },
    { chartVersion: '3.1.2' },
    { chartVersion: '3.1.3' },
    { chartSourceRevision: sha('d') },
    { schemaVersion: 2 },
    { recordType: 'candidate' },
    { environment: 'prod' },
    { rolloutBinding: 'not-a-bound-rollout' },
    { helmRevision: 0 },
  ])
    assert.throws(() => acceptanceTemplate(encode({ ...rollout, ...invalid })));

  let called = 0;
  for (const invalid of [
    { rollOutEvidenceDigest: proof.rolloutEvidenceDigest },
    { acceptedAt: '2026-11-01T12:01:00Z' },
    { acceptedAt: '2026-11-02T14:00:00Z' },
    { chartDigest: digest('7') },
    {
      platformDigests: {
        ...acceptance.platformDigests,
        'linux/arm64': digest('8'),
      },
    },
    {
      checks: {
        ...acceptance.checks,
        soak: { passed: false, evidenceRef: 'qa.md' },
      },
    },
    {
      checks: {
        ...acceptance.checks,
        rollback: { passed: true, evidenceRef: '' },
      },
    },
  ])
    await assert.rejects(() =>
      finalizeStagingRelease(
        rolloutBytes,
        encode({ ...acceptance, ...invalid }),
        () => {
          called++;
        },
        now
      )
    );
  assert.equal(called, 0);
});

test('matching OpenAI rollout and live proof cannot qualify for the release receipt', async () => {
  const raw = encode({ ...rollout, expectedDefaultChatProvider: 'openai' });
  const rolloutEvidenceDigest =
    'sha256:' + createHash('sha256').update(raw).digest('hex');
  const agreedOpenAi = {
    rolloutEvidenceDigest,
    runtimeVerification: { ...liveRuntime, defaultProvider: 'openai' },
  };
  assert.throws(() => acceptanceTemplate(raw), /must default to token-place/);
  let reads = 0;
  await assert.rejects(
    finalizeStagingRelease(
      raw,
      encode({ ...acceptance, rolloutEvidenceDigest }),
      () => {
        reads++;
        return agreedOpenAi;
      },
      now
    ),
    /must default to token-place/
  );
  assert.equal(reads, 0);
});

test('DSPACE receipt requires a fresh staging proof of unchanged exact rollout bytes', async () => {
  for (const invalid of [
    { rolloutEvidenceDigest: digest('9') },
    {
      runtimeVerification: { ...liveRuntime, frontendSourceRevision: sha('d') },
    },
    { runtimeVerification: { ...liveRuntime, environment: 'prod' } },
    { runtimeVerification: { ...liveRuntime, defaultProvider: 'openai' } },
    { runtimeVerification: { ...liveRuntime, journeys: [] } },
    {
      runtimeVerification: {
        ...liveRuntime,
        journeys: [{ name: '/chat', passed: false }],
      },
    },
  ])
    await assert.rejects(
      () =>
        finalizeStagingRelease(
          rolloutBytes,
          encode(acceptance),
          () => ({ ...proof, ...invalid }),
          now
        ),
      /Sugarkube/
    );

  const finalized = await finalizeStagingRelease(
    rolloutBytes,
    encode(acceptance),
    () => proof,
    now
  );
  compareStagingEvidence(finalized, acceptance);
  assert.deepEqual(finalized.checks, {
    qa: true,
    observability: true,
    soak: true,
    rollback: true,
  });
  assert.equal(finalized.finalizedAt, now());
  assert.equal(finalized.helmRevision, 33);
  assert.equal(Object.hasOwn(finalized, 'runtimeVerification'), false);
  assert.equal(Object.hasOwn(finalized, 'acceptedAt'), false);
});

test('operator CLI runs only the pinned Sugarkube verifier and does not write failed evidence', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dspace-staging-release-cli-'));
  try {
    const repo = join(scratch, 'Sugarkube checkout');
    const bin = join(scratch, 'bin');
    mkdirSync(repo);
    mkdirSync(bin);
    const git = (...args) =>
      execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    writeFileSync(join(repo, 'justfile'), 'fixture\n');
    git('add', 'justfile');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'commit',
      '--quiet',
      '-m',
      'fixture'
    );
    const commit = git('rev-parse', 'HEAD');
    const input = join(scratch, 'rollout evidence.json');
    const qa = join(scratch, 'accepted QA.json');
    const smoke = join(scratch, 'approved smoke runner.mjs');
    const config = join(scratch, 'smoke config.json');
    const calls = join(scratch, 'calls');
    const receiptPath = join(
      repo,
      STAGING_RELEASE_RECEIPT_DIR,
      `${rollout.sourceRevision}.json`
    );
    const hook = join(scratch, 'github.mjs');
    writeFileSync(input, rolloutBytes);
    writeFileSync(qa, encode(acceptance));
    writeFileSync(calls, '');
    writeFileSync(
      hook,
      `
      globalThis.fetch = async (url) => {
        if (url === "https://api.github.com/repos/futuroptimist/sugarkube/git/ref/heads/main")
          return Response.json({ref:"refs/heads/main",object:{type:"commit",sha:"${commit}"}});
        throw new Error("Unexpected network call");
      };\n`
    );
    writeFileSync(
      join(bin, 'just'),
      `#!/usr/bin/env node
      const fs = require('node:fs');
      const crypto = require('node:crypto');
      const args = process.argv.slice(2);
      if (args[0] !== 'dspace-reverify-immutable-staging' ||
          args[2] !== process.env.SMOKE_PATH || args[3] !== process.env.CONFIG_PATH)
        process.exit(7);
      fs.appendFileSync(process.env.MOCK_CALLS, 'called\\n');
      if (process.env.MOCK_FAIL === 'command') process.exit(8);
      const digest = crypto.createHash('sha256').update(fs.readFileSync(args[1])).digest('hex');
      const bound = process.env.MOCK_FAIL === 'digest' ? '${digest('9')}' : 'sha256:' + digest;
      const runtimeVerification = ${JSON.stringify(liveRuntime)};
      if (process.env.MOCK_FAIL === 'openai') runtimeVerification.defaultProvider = 'openai';
      process.stdout.write(JSON.stringify({ rolloutEvidenceDigest: bound, runtimeVerification }));
    `,
      { mode: 0o700 }
    );
    const run = (args, fail = '') =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(
            new URL('./finalize-v310-staging-release.mjs', import.meta.url)
          ),
          ...args,
        ],
        {
          cwd: scratch,
          encoding: 'utf8',
          env: {
            HOME: process.env.HOME,
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            NODE_OPTIONS: `--import=${hook}`,
            MOCK_CALLS: calls,
            MOCK_FAIL: fail,
            SMOKE_PATH: smoke,
            CONFIG_PATH: config,
          },
        }
      );
    const generated = run(['--acceptance-template', '--rollout', input]);
    assert.equal(generated.status, 0, generated.stderr);
    assert.deepEqual(JSON.parse(generated.stdout), template);
    assert.equal(readFileSync(calls, 'utf8'), '');
    assert.equal(existsSync(receiptPath), false);
    assert.notEqual(
      run(['--acceptance-template', '--rollout', input, '--rollout', input])
        .status,
      0
    );

    const args = [
      '--finalize',
      '--rollout',
      input,
      '--acceptance',
      qa,
      '--sugarkube',
      repo,
      '--smoke-runner',
      smoke,
      '--config',
      config,
    ];
    assert.notEqual(run([...args, '--sugarkube-commit', sha('a')]).status, 0);
    assert.equal(readFileSync(calls, 'utf8'), '');
    for (const failure of ['command', 'digest']) {
      assert.notEqual(
        run([...args, '--sugarkube-commit', commit], failure).status,
        0
      );
      assert.equal(existsSync(receiptPath), false);
    }
    const openAi = encode({
      ...rollout,
      expectedDefaultChatProvider: 'openai',
    });
    writeFileSync(input, openAi);
    writeFileSync(
      qa,
      encode({
        ...acceptance,
        rolloutEvidenceDigest:
          'sha256:' + createHash('sha256').update(openAi).digest('hex'),
      })
    );
    const rejected = run([...args, '--sugarkube-commit', commit], 'openai');
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /must default to token-place/);
    assert.equal(existsSync(receiptPath), false);
    assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 2);
    writeFileSync(input, rolloutBytes);
    writeFileSync(qa, encode(acceptance));

    const result = run([...args, '--sugarkube-commit', commit]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), receiptPath);
    assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 3);
    const bytes = readFileSync(receiptPath, 'utf8');
    compareStagingEvidence(JSON.parse(bytes), acceptance);
    assert.notEqual(run([...args, '--sugarkube-commit', commit]).status, 0);
    assert.equal(readFileSync(receiptPath, 'utf8'), bytes);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
