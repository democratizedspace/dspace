import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { previewReceipt } from '../scripts/preview-image-receipt.mjs';
import { verifyPreviewRuntime } from '../scripts/verify-preview-runtime.mjs';

const workflow = parse(
  readFileSync('.github/workflows/v33-preview-image.yml', 'utf8')
);
const caller = parse(readFileSync('.github/workflows/ci-image.yml', 'utf8'));
const sourceSha = 'a'.repeat(40);
const ownerContext = {
  GITHUB_REPOSITORY: 'democratizedspace/dspace',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF_TYPE: 'branch',
  GITHUB_REF: 'refs/heads/v3.3',
  GITHUB_WORKFLOW_REF:
    'democratizedspace/dspace/.github/workflows/ci-image.yml@refs/heads/v3.3',
  GITHUB_ACTOR: 'futuroptimist',
  GITHUB_TRIGGERING_ACTOR: 'futuroptimist',
  GITHUB_SHA: sourceSha,
  CANONICAL_BRANCH_INPUT: 'main',
  RELEASE_TAG: '',
  STAGING_EVIDENCE_COMMIT: '',
};

describe('manual-only preview workflow', () => {
  it('keeps the default-known workflow inputs and only calls the reusable preview on selected v3.3', () => {
    expect(workflow.on).toEqual({ workflow_call: null });
    expect(workflow.permissions).toEqual({});
    expect(caller.on.workflow_dispatch.inputs.branch.options).toEqual([
      'v3',
      'main',
    ]);
    expect(caller.jobs.preview.uses).toBe(
      './.github/workflows/v33-preview-image.yml'
    );
    expect(caller.jobs.preview.if).toBe(
      "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/v3.3'"
    );
    expect(caller.jobs.preview.permissions).toEqual({
      contents: 'read',
      packages: 'write',
    });
    expect(caller.jobs.preview.secrets).toBeUndefined();
  });

  it('requires exact owner, triggering owner, ref, workflow and canonical input emptiness before checkout or tokens', () => {
    const { guard } = workflow.jobs;
    expect(guard.permissions).toEqual({});
    expect(guard.steps).toHaveLength(1);
    expect(guard.steps[0].uses).toBeUndefined();
    const run = (env = {}) =>
      spawnSync('bash', ['-c', guard.steps[0].run], {
        env: { ...process.env, ...ownerContext, ...env },
      }).status;
    expect(run()).toBe(0);
    for (const overrides of [
      { GITHUB_REPOSITORY: 'fork/dspace' },
      { GITHUB_REPOSITORY: 'Democratizedspace/dspace' },
      { GITHUB_EVENT_NAME: 'pull_request' },
      { GITHUB_EVENT_NAME: 'push' },
      { GITHUB_EVENT_NAME: 'release' },
      { GITHUB_REF: 'refs/heads/V3.3' },
      { GITHUB_REF: 'refs/heads/main' },
      { GITHUB_REF_TYPE: 'tag' },
      { GITHUB_ACTOR: 'other' },
      { GITHUB_TRIGGERING_ACTOR: 'other' },
      {
        GITHUB_WORKFLOW_REF:
          'democratizedspace/dspace/.github/workflows/other.yml@refs/heads/v3.3',
      },
      { GITHUB_SHA: 'deadbeef' },
      { CANONICAL_BRANCH_INPUT: 'v3' },
      { RELEASE_TAG: 'v3.1.0' },
      { STAGING_EVIDENCE_COMMIT: sourceSha },
    ])
      expect(run(overrides), JSON.stringify(overrides)).not.toBe(0);
  });

  it('uses native tests and same-run config-verified OCI bytes; only final job can write a single isolated tag', () => {
    const { source, native, index, publish } = workflow.jobs;
    expect(source.needs).toBe('guard');
    expect(native.needs).toBe('source');
    expect(index.needs).toEqual(['source', 'native']);
    expect(publish.needs).toEqual(['source', 'index']);
    expect(native.strategy.matrix.include).toEqual([
      { arch: 'amd64', runner: 'ubuntu-24.04' },
      { arch: 'arm64', runner: 'ubuntu-24.04-arm' },
    ]);
    for (const job of [source, native, index]) {
      expect(job.permissions).toEqual({ contents: 'read' });
      expect(JSON.stringify(job)).not.toMatch(/--push|login-action|secrets\./);
    }
    expect(publish.permissions).toEqual({
      contents: 'read',
      packages: 'write',
    });
    expect(publish.concurrency).toEqual({
      group: 'dspace-isolated-v33-preview',
      'cancel-in-progress': false,
    });
    for (const job of [source, native, index, publish]) {
      expect(job.steps[0].with['persist-credentials']).toBe(false);
    }
    const nativeRun = native.steps.map((s) => s.run || '').join('\n');
    expect(nativeRun.match(/docker buildx build/g)).toHaveLength(1);
    for (const marker of [
      'type=oci',
      'type=docker',
      'tested-config',
      '--network none',
      'verify-preview-runtime.mjs',
      'verify-build-sha.mjs',
      'verify-chat-build-stamp.mjs',
    ])
      expect(nativeRun).toContain(marker);
    const publishRun = publish.steps.map((s) => s.run || '').join('\n');
    expect(publishRun).toContain('prepare-native-image-index.py');
    expect(publishRun).toContain('test "$digest" = "$EXPECTED_INDEX"');
    expect(publishRun).toContain(
      'check-absent --owner democratizedspace --repo dspace-preview'
    );
    expect(publishRun.match(/crane push/g)).toHaveLength(1);
    expect(publishRun).toContain(
      'ghcr.io/democratizedspace/dspace-preview:v3.3-$SHA'
    );
    expect(publishRun).not.toMatch(
      /ghcr\.io\/democratizedspace\/dspace:|crane tag|latest_tag|actions:\s*write/
    );
    expect(JSON.stringify(publish)).toContain('dspace-v33-preview-receipt-');
    expect(JSON.stringify(publish)).toContain('preview-image-receipt.json');
  });
});

describe('preview receipt and isolated runtime contract', () => {
  const fixtures = ['b', 'c'].map((value) => 'sha256:' + value.repeat(64));
  const bytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: ['amd64', 'arm64'].map((architecture, i) => ({
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: fixtures[i],
        platform: { os: 'linux', architecture },
      })),
    })
  );
  const indexDigest =
    'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const env = {
    ...ownerContext,
    SHA: sourceSha,
    VERSION: 'v3.1.0+aaaaaaa',
    APP_VERSION: '3.1.0',
    STAMP: '2026-12-27T12:00:00Z',
    EXPECTED_INDEX: indexDigest,
    GITHUB_RUN_ID: '10',
    GITHUB_RUN_ATTEMPT: '2',
  };
  const verified = {
    indexDigest,
    amd64Digest: fixtures[0],
    arm64Digest: fixtures[1],
  };

  it('creates only exact reviewed source and verified digest receipt, fails closed for mismatches', () => {
    const r = previewReceipt({ env, indexBytes: bytes, verified });
    expect(r).toMatchObject({
      schemaVersion: 1,
      recordType: 'v33-preview-image',
      environment: 'preview',
      sourceRevision: sourceSha,
      runtimeSourceRevision: sourceSha,
      sourceRef: 'refs/heads/v3.3',
      imageRepository: 'ghcr.io/democratizedspace/dspace-preview',
      imageTag: 'v3.3-' + sourceSha,
      imageDigest: indexDigest,
      imageAmd64Digest: fixtures[0],
      imageArm64Digest: fixtures[1],
      verifiedNativeArchitectures: ['amd64', 'arm64'],
    });
    for (const override of [
      { SHA: 'f'.repeat(40) },
      { GITHUB_EVENT_NAME: 'push' },
      { VERSION: 'v3.3.0+aaaaaaa' },
      { EXPECTED_INDEX: fixtures[0] },
    ])
      expect(() =>
        previewReceipt({
          env: { ...env, ...override },
          indexBytes: bytes,
          verified,
        })
      ).toThrow();
    expect(() =>
      previewReceipt({
        env,
        indexBytes: bytes,
        verified: { ...verified, arm64Digest: fixtures[0] },
      })
    ).toThrow();
  });

  it('verifies preview disabled UI and transport exclusively over loopback, and rejects a live proxy', async () => {
    const seen: string[] = [];
    const requests: RequestInit[] = [];
    const json = (data: unknown, status = 200) =>
      Response.json(data, { status });
    const request = async (url: string, options?: RequestInit) => {
      const parsed = new URL(url);
      expect(parsed.origin).toBe('http://127.0.0.1:8080');
      seen.push(parsed.pathname);
      if (parsed.pathname === '/healthz')
        return json({
          status: 'ready',
          env: 'preview',
          version: env.VERSION,
          buildIdentity: {
            revision: sourceSha,
            version: env.APP_VERSION,
            buildTimestamp: env.STAMP,
            image: 'ghcr.io/democratizedspace/dspace-preview:v3.3-' + sourceSha,
          },
        });
      if (parsed.pathname === '/build-info.json')
        return json({
          revision: sourceSha,
          version: env.APP_VERSION,
          buildTimestamp: env.STAMP,
          image: 'ghcr.io/democratizedspace/dspace-preview:v3.3-' + sourceSha,
        });
      if (parsed.pathname === '/config.json')
        return json({
          chat: { available: false },
          tokenPlace: {
            url: 'https://chat-disabled.invalid',
            relayProxyAvailable: false,
          },
          telemetry: { enabled: false },
        });
      if (parsed.pathname === '/')
        return new Response(
          'data-cheats-available="false" name="dspace-build-revision" content="' +
            sourceSha +
            '"'
        );
      if (['/chat', '/dchat'].includes(parsed.pathname))
        return new Response(
          'Chat is unavailable in this public integration preview.'
        );
      if (parsed.pathname === '/api/chat') {
        if (options) requests.push(options);
        return json({ error: 'chat_proxy_unauthorized' }, 403);
      }
      throw Error('unexpected route');
    };
    await verifyPreviewRuntime({
      sha: sourceSha,
      version: env.VERSION,
      stamp: env.STAMP,
      request,
    });
    expect(seen).toEqual([
      '/healthz',
      '/build-info.json',
      '/config.json',
      '/',
      '/chat',
      '/dchat',
      '/api/chat',
      '/api/chat',
    ]);
    expect(requests).toHaveLength(2);
    expect(requests.map((r) => r.method)).toEqual(['POST', 'POST']);
    expect(requests[0].body).toBe('{}');
    expect(new Headers(requests[0].headers).has('cookie')).toBe(false);
    expect(new Headers(requests[1].headers).get('cookie')).toMatch(
      /^dspace_chat_proxy_session=/
    );
    const failures = [
      ['/api/chat', () => json({ ok: true })],
      ['/', () => new Response('data-cheats-available="true"')],
      [
        '/build-info.json',
        () =>
          json({
            revision: sourceSha,
            version: env.VERSION, // Incorrect display version instead of package version.
            buildTimestamp: env.STAMP,
            image: 'ghcr.io/democratizedspace/dspace-preview:v3.3-' + sourceSha,
          }),
      ],
      [
        '/build-info.json',
        () =>
          json({
            revision: sourceSha,
            version: env.APP_VERSION,
            buildTimestamp: '2026-01-01T00:00:00Z',
            image: 'ghcr.io/democratizedspace/dspace-preview:v3.3-' + sourceSha,
          }),
      ],
    ] as const;
    for (const [path, response] of failures) {
      await expect(
        verifyPreviewRuntime({
          sha: sourceSha,
          version: env.VERSION,
          stamp: env.STAMP,
          request: async (url: string) =>
            new URL(url).pathname === path ? response() : request(url),
        })
      ).rejects.toThrow();
    }
  });
});
