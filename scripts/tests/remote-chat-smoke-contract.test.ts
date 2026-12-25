import { EventEmitter } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  chatUiContractFor,
  normalizeProviderConfigContract,
  providerConfigContractForRemoteSmoke,
  validateProviderConfig,
} from '../../frontend/e2e/remote-chat-smoke-contract';
import {
  remoteChatSmokeCompletionMarker,
  writeRemoteChatSmokeCompletion,
} from '../remote-chat-smoke-completion.mjs';
import {
  parseAndValidateArgs,
  publishResult,
  runSmoke,
} from '../run-remote-chat-smoke.mjs';

const revision = '0123456789abcdef0123456789abcdef01234567';
const completeEnv = {
  DSPACE_SMOKE_BASE_URL: 'https://staging.example.test',
  DSPACE_EXPECTED_VERSION: '3.1.1',
  DSPACE_EXPECTED_REVISION: revision,
  DSPACE_EXPECTED_PROVIDER: 'openai',
  DSPACE_EXPECTED_PROVIDER_CONFIG_CONTRACT: 'chat-default-provider-v1',
};

function options(resultFile?: string) {
  return parseAndValidateArgs(
    resultFile
      ? [`--result-file=${resultFile}`, `--runner-revision=${revision}`]
      : [],
    completeEnv
  );
}

function childThat(event: 'close' | 'error', ...args: unknown[]) {
  const child = new EventEmitter();
  queueMicrotask(() => {
    child.emit(event, ...args);
    if (event === 'error') child.emit('close', null, null);
  });
  return child;
}

function completedChild(
  settings: { env: Record<string, string> },
  exitCode: number
) {
  const child = new EventEmitter();
  queueMicrotask(async () => {
    await writeFile(
      settings.env.DSPACE_REMOTE_CHAT_SMOKE_COMPLETION_FILE,
      'dspace-remote-chat-smoke-journey-complete-v1\n'
    );
    child.emit('close', exitCode, null);
  });
  return child;
}

describe('remote chat smoke UI contract selection', () => {
  it('keeps the runtime deployment-default agreement assertion release-aware', async () => {
    const journeySource = await readFile(
      join(process.cwd(), 'frontend/e2e/remote-chat-smoke.spec.ts'),
      'utf8'
    );
    const contractSource = await readFile(
      join(process.cwd(), 'frontend/e2e/remote-chat-smoke-contract.ts'),
      'utf8'
    );
    expect(contractSource).toContain("'LIVE_DEFAULT_PROVIDER_DISAGREEMENT'");
    expect(journeySource.indexOf('validateProviderConfig(')).toBeLessThan(
      journeySource.indexOf("if (expectedProvider === 'openai')")
    );
  });

  it('keeps legacy selection coupled to the complete provider journey', async () => {
    const source = await readFile(
      join(process.cwd(), 'frontend/e2e/remote-chat-smoke.spec.ts'),
      'utf8'
    );
    const validation = source.indexOf('validateProviderConfig(');
    for (const assertion of [
      'const panel = await openExpectedPanel(page)',
      "panel.getByRole('button', { name: 'Send' }).click()",
      "panel.getByText('DSPACE smoke reply.')",
      'evidence.dispatchModelMatches',
    ]) {
      expect(source.indexOf(assertion, validation)).toBeGreaterThan(validation);
    }
    expect(source).toContain(
      'writeRemoteChatSmokeCompletion(completionMarkerFile)'
    );
  });

  it.each([
    ['legacy-build-meta-v1', 'openai', 'legacy-inline-openai-v1'],
    ['legacy-build-meta-v1', 'token-place', 'modern-settings-v1'],
    ['build-info-v1', 'openai', 'modern-settings-v1'],
    ['build-info-v1', 'token-place', 'modern-settings-v1'],
  ] as const)('maps %s + %s to %s', (identityContract, provider, expected) => {
    expect(chatUiContractFor(identityContract, provider)).toBe(expected);
  });
});

describe('remote chat smoke provider config contracts', () => {
  const tokenPlace = {
    tokenPlace: { url: 'https://token.place', model: 'qwen3-8b-instruct' },
  };

  it('normalizes only explicit supported provider config contracts', () => {
    expect(normalizeProviderConfigContract(' chat-default-provider-v1 ')).toBe(
      'chat-default-provider-v1'
    );
    expect(
      normalizeProviderConfigContract('legacy-no-default-provider-v1')
    ).toBe('legacy-no-default-provider-v1');
    expect(() => normalizeProviderConfigContract(undefined)).toThrow(
      'must select a supported provider config contract'
    );
    expect(() => normalizeProviderConfigContract('automatic')).toThrow(
      'must select a supported provider config contract'
    );
  });

  it('uses a harmless current-contract placeholder when remote smoke is inactive', () => {
    expect(providerConfigContractForRemoteSmoke(false, undefined)).toBe(
      'chat-default-provider-v1'
    );
  });

  it.each([undefined, 'automatic'])(
    'rejects %s when remote smoke is active',
    (selector) => {
      expect(() =>
        providerConfigContractForRemoteSmoke(true, selector)
      ).toThrow('must select a supported provider config contract');
    }
  );

  it.each([
    'chat-default-provider-v1',
    'legacy-no-default-provider-v1',
  ] as const)(
    'preserves the explicit %s selector in active smoke mode',
    (selector) => {
      expect(providerConfigContractForRemoteSmoke(true, selector)).toBe(
        selector
      );
    }
  );

  it('rejects unsupported contracts instead of treating them as legacy', () => {
    expect(() =>
      validateProviderConfig(tokenPlace, 'automatic' as never, 'openai')
    ).toThrow('unsupported provider config contract');
  });

  it.each([
    ['missing', undefined],
    ['unknown', 'automatic'],
  ])(
    'rejects a %s receiver selector before legacy validation',
    (_description, selector) => {
      const legacyConfig = { chat: {}, tokenPlace: undefined };
      expect(() => {
        const contract = normalizeProviderConfigContract(selector);
        validateProviderConfig(legacyConfig, contract, 'openai');
      }).toThrow('must select a supported provider config contract');
    }
  );

  it('accepts the current contract only with an exact default provider', () => {
    expect(() =>
      validateProviderConfig(
        { ...tokenPlace, chat: { defaultProvider: 'token-place' } },
        'chat-default-provider-v1',
        'token-place',
        'https://token.place',
        'qwen3-8b-instruct'
      )
    ).not.toThrow();
    for (const config of [
      tokenPlace,
      { ...tokenPlace, chat: { defaultProvider: 'openai' } },
    ]) {
      expect(() =>
        validateProviderConfig(
          config,
          'chat-default-provider-v1',
          'token-place',
          'https://token.place',
          'qwen3-8b-instruct'
        )
      ).toThrow('LIVE_DEFAULT_PROVIDER_DISAGREEMENT');
    }
  });

  it('accepts the finalized 3.1.1 config shape only with exact token.place coordinates', () => {
    expect(() =>
      validateProviderConfig(
        tokenPlace,
        'legacy-no-default-provider-v1',
        'token-place',
        'https://token.place',
        'qwen3-8b-instruct'
      )
    ).not.toThrow();
    for (const config of [
      {
        tokenPlace: { ...tokenPlace.tokenPlace, url: 'https://other.example' },
      },
      { tokenPlace: { ...tokenPlace.tokenPlace, model: 'other-model' } },
      { tokenPlace: { url: 'not-a-url', model: 'qwen3-8b-instruct' } },
      { ...tokenPlace, chat: { defaultProvider: 'token-place' } },
    ]) {
      expect(() =>
        validateProviderConfig(
          config,
          'legacy-no-default-provider-v1',
          'token-place',
          'https://token.place',
          'qwen3-8b-instruct'
        )
      ).toThrow();
    }
  });
});

describe('remote chat smoke result contract', () => {
  it('publishes the completion marker idempotently for Playwright retries', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-completion-'));
    const markerFile = join(directory, 'completion');

    await writeRemoteChatSmokeCompletion(markerFile);
    await writeRemoteChatSmokeCompletion(markerFile);

    expect(await readFile(markerFile, 'utf8')).toBe(
      remoteChatSmokeCompletionMarker
    );
    if (process.platform !== 'win32') {
      expect((await stat(markerFile)).mode & 0o777).toBe(0o600);
    }
  });

  it('leaves an existing result untouched on validation failure', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
    const resultFile = join(directory, 'result.json');
    await writeFile(resultFile, 'existing-result\n');
    expect(() =>
      parseAndValidateArgs([`--result-file=${resultFile}`], completeEnv)
    ).toThrow('--result-file and --runner-revision');
    expect(await readFile(resultFile, 'utf8')).toBe('existing-result\n');
  });

  it('atomically replaces a result with the exact successful schema and restrictive mode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
    const resultFile = join(directory, 'result.json');
    await writeFile(resultFile, '{"stale":true}\n');

    const outcome = await runSmoke(options(resultFile), {
      spawnImpl: (_command, _args, settings) =>
        completedChild(settings, 0) as never,
      publishResultImpl: (file, sha, passed) =>
        publishResult(file, sha, passed, () => 1785988800123),
    });

    expect(outcome).toEqual({ kind: 'completed', exitCode: 0 });
    const raw = await readFile(resultFile, 'utf8');
    expect(raw).toBe(
      `${JSON.stringify({
        schemaVersion: 1,
        journey: '/chat',
        passed: true,
        executedAt: 1785988800,
        runnerRevision: revision,
        transport: 'intercepted',
        mutationEnabled: false,
      })}\n`
    );
    expect(Object.keys(JSON.parse(raw))).toEqual([
      'schemaVersion',
      'journey',
      'passed',
      'executedAt',
      'runnerRevision',
      'transport',
      'mutationEnabled',
    ]);
    if (process.platform !== 'win32') {
      expect((await stat(resultFile)).mode & 0o777).toBe(0o600);
    }
  });

  it('publishes passed false and retains a completed child failure status', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
    const resultFile = join(directory, 'result.json');
    const outcome = await runSmoke(options(resultFile), {
      spawnImpl: (_command, _args, settings) =>
        completedChild(settings, 17) as never,
    });
    expect(outcome).toEqual({ kind: 'completed', exitCode: 17 });
    expect(JSON.parse(await readFile(resultFile, 'utf8')).passed).toBe(false);
  });

  it.each([
    ['launch failure', () => childThat('error', new Error('spawn failed'))],
    ['signal', () => childThat('close', null, 'SIGTERM')],
  ])('preserves an existing result after %s', async (_name, spawnImpl) => {
    const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
    const resultFile = join(directory, 'result.json');
    await writeFile(resultFile, 'existing-result\n');
    const relaySignal = vi.fn();
    await runSmoke(options(resultFile), {
      spawnImpl: spawnImpl as never,
      relaySignal,
    });
    expect(await readFile(resultFile, 'utf8')).toBe('existing-result\n');
  });

  it('does not create a result when launch never completes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
    const resultFile = join(directory, 'result.json');
    await runSmoke(options(resultFile), {
      spawnImpl: () => childThat('error', new Error('spawn failed')) as never,
    });
    await expect(readFile(resultFile)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each([0, 1])(
    'preserves an existing result when Playwright exits %i before a test body runs',
    async (childExitCode) => {
      const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
      const resultFile = join(directory, 'result.json');
      await writeFile(resultFile, 'existing-result\n');
      const outcome = await runSmoke(options(resultFile), {
        spawnImpl: () => childThat('close', childExitCode, null) as never,
      });
      expect(outcome).toEqual({ kind: 'incomplete', exitCode: 1 });
      expect(await readFile(resultFile, 'utf8')).toBe('existing-result\n');
    }
  );

  it('creates no result when a numeric exit has no completion evidence', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
    const resultFile = join(directory, 'result.json');
    const outcome = await runSmoke(options(resultFile), {
      spawnImpl: () => childThat('close', 9, null) as never,
    });
    expect(outcome).toEqual({ kind: 'incomplete', exitCode: 9 });
    await expect(readFile(resultFile)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each([
    ['malformed', async (file: string) => writeFile(file, 'not-the-marker')],
    ['oversized', async (file: string) => writeFile(file, 'x'.repeat(1024))],
    [
      'stale',
      async (file: string) => {
        await writeFile(file, 'dspace-remote-chat-smoke-journey-complete-v1\n');
        await utimes(file, 1, 1);
      },
    ],
  ])(
    'rejects and cleans up %s completion evidence',
    async (_name, writeEvidence) => {
      const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
      const resultFile = join(directory, 'result.json');
      let markerFile = '';
      const outcome = await runSmoke(options(resultFile), {
        spawnImpl: (_command, _args, settings) => {
          markerFile = settings.env.DSPACE_REMOTE_CHAT_SMOKE_COMPLETION_FILE;
          const child = new EventEmitter();
          queueMicrotask(async () => {
            await writeEvidence(markerFile);
            child.emit('close', 0, null);
          });
          return child as never;
        },
      });
      expect(outcome).toEqual({ kind: 'incomplete', exitCode: 1 });
      await expect(stat(markerFile)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(resultFile)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  );

  it('preserves an existing result when launch throws synchronously', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
    const resultFile = join(directory, 'result.json');
    await writeFile(resultFile, 'existing-result\n');
    const outcome = await runSmoke(options(resultFile), {
      spawnImpl: () => {
        throw new Error('spawn failed');
      },
    });
    expect(outcome).toMatchObject({ kind: 'launch-failure', exitCode: 1 });
    expect(await readFile(resultFile, 'utf8')).toBe('existing-result\n');
  });

  it('fails closed when publication fails after completion', async () => {
    const outcome = await runSmoke(options('/unwritten/result.json'), {
      spawnImpl: (_command, _args, settings) =>
        completedChild(settings, 0) as never,
      publishResultImpl: async () => {
        throw new Error('sensitive implementation detail');
      },
    });
    expect(outcome).toEqual({ kind: 'publication-failure', exitCode: 1 });
  });

  it.each([true, false])(
    'isolates scheduled Playwright output and cleans it up (completed=%s)',
    async (completed) => {
      const directory = await mkdtemp(join(tmpdir(), 'dspace-chat-result-'));
      const resultFile = join(directory, 'result.json');
      await writeFile(resultFile, 'existing-result\n');
      let evidenceDirectory = '';
      const outcome = await runSmoke(options(resultFile), {
        spawnImpl: (_command, args, settings) => {
          const markerFile =
            settings.env.DSPACE_REMOTE_CHAT_SMOKE_COMPLETION_FILE;
          evidenceDirectory = dirname(markerFile);
          const output = join(evidenceDirectory, 'artifacts');
          expect(args).toEqual([
            './node_modules/@playwright/test/cli.js',
            'test',
            'e2e/remote-chat-smoke.spec.ts',
            '--project=chromium',
            '--output',
            output,
            '--reporter=list',
          ]);
          const child = new EventEmitter();
          queueMicrotask(async () => {
            await mkdir(output);
            await writeFile(join(output, '.last-run.json'), '{}');
            if (completed) await writeRemoteChatSmokeCompletion(markerFile);
            child.emit('close', 0, null);
          });
          return child as never;
        },
      });
      await expect(stat(evidenceDirectory)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      if (completed) {
        expect(outcome).toEqual({ kind: 'completed', exitCode: 0 });
        expect(JSON.parse(await readFile(resultFile, 'utf8')).passed).toBe(
          true
        );
      } else {
        expect(outcome).toEqual({ kind: 'incomplete', exitCode: 1 });
        expect(await readFile(resultFile, 'utf8')).toBe('existing-result\n');
      }
    }
  );

  it('keeps legacy execution serial, intercepted, mutation-disabled, and output-free', async () => {
    let invocation:
      | { args: string[]; settings: { env: Record<string, string> } }
      | undefined;
    const outcome = await runSmoke(options(), {
      spawnImpl: (_command, args, settings) => {
        invocation = { args, settings } as typeof invocation;
        return childThat('close', 0, null) as never;
      },
    });
    expect(outcome).toEqual({ kind: 'completed', exitCode: 0 });
    expect(invocation?.args).toEqual([
      './node_modules/@playwright/test/cli.js',
      'test',
      'e2e/remote-chat-smoke.spec.ts',
      '--project=chromium',
    ]);
    expect(invocation?.settings.env).toMatchObject({
      PW_WORKERS: '1',
      REMOTE_CHAT_SMOKE: '1',
    });
  });
});
