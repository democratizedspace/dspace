import { createHmac } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as getRuntimeConfig } from '../frontend/src/pages/config.json.ts';
import { GET as getHealthz } from '../frontend/src/pages/healthz.ts';
import { GET as getLivez } from '../frontend/src/pages/livez.ts';
import {
  getAuthorizedChatProxyIdentity,
  resolveRuntimeOpenAIChatProxyConfig,
  chatProxySessionCookieOptions,
  createChatProxySessionCookie,
  resolveRuntimeDefaultChatProvider,
  verifyChatProxySessionCookie,
} from '../frontend/src/utils/runtimeEndpoints.ts';

const ORIGINAL_FLAGS = process.env.DSPACE_FEATURE_FLAGS;
const ORIGINAL_OFFLINE = process.env.DSPACE_OFFLINE_WORKER_ENABLED;
const ORIGINAL_TELEMETRY = process.env.DSPACE_TELEMETRY_ENABLED;
const ORIGINAL_VERSION = process.env.DSPACE_VERSION;
const ORIGINAL_TOKEN_PLACE_URL = process.env.DSPACE_TOKEN_PLACE_URL;
const ORIGINAL_TOKEN_PLACE_MODEL = process.env.DSPACE_TOKEN_PLACE_CHAT_MODEL;
const ORIGINAL_CHAT_PROXY_CREDENTIAL = process.env['DSPACE_CHAT_PROXY_TOKEN']; // scan-secrets: ignore
const ORIGINAL_RATE_LIMIT_URL =
  process.env.DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_URL;
const ORIGINAL_RATE_LIMIT_CREDENTIAL =
  process.env['DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_TOKEN']; // scan-secrets: ignore
const ORIGINAL_CHAT_PROXY_PUBLIC_ACCESS =
  process.env.DSPACE_CHAT_PROXY_PUBLIC_ACCESS;
const ORIGINAL_DEFAULT_CHAT_PROVIDER = process.env.DSPACE_DEFAULT_CHAT_PROVIDER;
const ORIGINAL_CHAT_PROXY_AUTHORIZATION_VALUE =
  process.env['DSPACE_CHAT_PROXY_' + 'AUTHORIZATION_TOKEN']; // scan-secrets: ignore

describe('runtime endpoints', () => {
  beforeEach(() => {
    delete process.env.DSPACE_FEATURE_FLAGS;
    delete process.env.DSPACE_OFFLINE_WORKER_ENABLED;
    delete process.env.DSPACE_TELEMETRY_ENABLED;
    delete process.env.DSPACE_VERSION;
    delete process.env.DSPACE_TOKEN_PLACE_URL;
    delete process.env.DSPACE_TOKEN_PLACE_CHAT_MODEL;
    delete process.env['DSPACE_CHAT_PROXY_TOKEN'];
    delete process.env.DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_URL;
    delete process.env['DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_TOKEN'];
    delete process.env.DSPACE_CHAT_PROXY_PUBLIC_ACCESS;
    delete process.env.DSPACE_DEFAULT_CHAT_PROVIDER;
    delete process.env['DSPACE_CHAT_PROXY_' + 'AUTHORIZATION_TOKEN'];
  });

  afterEach(() => {
    if (ORIGINAL_FLAGS === undefined) {
      delete process.env.DSPACE_FEATURE_FLAGS;
    } else {
      process.env.DSPACE_FEATURE_FLAGS = ORIGINAL_FLAGS;
    }

    if (ORIGINAL_OFFLINE === undefined) {
      delete process.env.DSPACE_OFFLINE_WORKER_ENABLED;
    } else {
      process.env.DSPACE_OFFLINE_WORKER_ENABLED = ORIGINAL_OFFLINE;
    }

    if (ORIGINAL_TELEMETRY === undefined) {
      delete process.env.DSPACE_TELEMETRY_ENABLED;
    } else {
      process.env.DSPACE_TELEMETRY_ENABLED = ORIGINAL_TELEMETRY;
    }

    if (ORIGINAL_VERSION === undefined) {
      delete process.env.DSPACE_VERSION;
    } else {
      process.env.DSPACE_VERSION = ORIGINAL_VERSION;
    }

    if (ORIGINAL_TOKEN_PLACE_URL === undefined) {
      delete process.env.DSPACE_TOKEN_PLACE_URL;
    } else {
      process.env.DSPACE_TOKEN_PLACE_URL = ORIGINAL_TOKEN_PLACE_URL;
    }

    if (ORIGINAL_TOKEN_PLACE_MODEL === undefined) {
      delete process.env.DSPACE_TOKEN_PLACE_CHAT_MODEL;
    } else {
      process.env.DSPACE_TOKEN_PLACE_CHAT_MODEL = ORIGINAL_TOKEN_PLACE_MODEL;
    }

    if (ORIGINAL_CHAT_PROXY_CREDENTIAL === undefined) {
      delete process.env['DSPACE_CHAT_PROXY_TOKEN'];
    } else {
      process.env['DSPACE_CHAT_PROXY_TOKEN'] = ORIGINAL_CHAT_PROXY_CREDENTIAL;
    }

    if (ORIGINAL_RATE_LIMIT_URL === undefined) {
      delete process.env.DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_URL;
    } else {
      process.env.DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_URL =
        ORIGINAL_RATE_LIMIT_URL;
    }

    if (ORIGINAL_RATE_LIMIT_CREDENTIAL === undefined) {
      delete process.env['DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_TOKEN'];
    } else {
      process.env['DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_TOKEN'] =
        ORIGINAL_RATE_LIMIT_CREDENTIAL;
    }

    if (ORIGINAL_CHAT_PROXY_PUBLIC_ACCESS === undefined) {
      delete process.env.DSPACE_CHAT_PROXY_PUBLIC_ACCESS;
    } else {
      process.env.DSPACE_CHAT_PROXY_PUBLIC_ACCESS =
        ORIGINAL_CHAT_PROXY_PUBLIC_ACCESS;
    }

    if (ORIGINAL_CHAT_PROXY_AUTHORIZATION_VALUE === undefined) {
      delete process.env['DSPACE_CHAT_PROXY_' + 'AUTHORIZATION_TOKEN'];
    } else {
      process.env['DSPACE_CHAT_PROXY_' + 'AUTHORIZATION_TOKEN'] =
        ORIGINAL_CHAT_PROXY_AUTHORIZATION_VALUE;
    }
    if (ORIGINAL_DEFAULT_CHAT_PROVIDER === undefined) {
      delete process.env.DSPACE_DEFAULT_CHAT_PROVIDER;
    } else {
      process.env.DSPACE_DEFAULT_CHAT_PROVIDER = ORIGINAL_DEFAULT_CHAT_PROVIDER;
    }
  });

  it('exposes production token.place defaults when runtime env is absent', async () => {
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.tokenPlace).toStrictEqual({
      url: 'https://token.place',
      model: 'qwen3-8b-instruct',
      relayProxyAvailable: false,
    });
    expect(body.chat).toStrictEqual({ defaultProvider: 'token-place' });
  });

  it.each(['token-place', 'openai'] as const)(
    'resolves accepted Chat provider %s',
    (provider) => {
      expect(resolveRuntimeDefaultChatProvider(provider)).toBe(provider);
    }
  );

  it.each(['', ' openai', 'openai ', 'OPENAI', 'token.place', 'unknown'])(
    'rejects malformed explicit Chat provider %j',
    (provider) => {
      expect(() => resolveRuntimeDefaultChatProvider(provider)).toThrow(
        'DSPACE_DEFAULT_CHAT_PROVIDER must be exactly'
      );
    }
  );

  it('fails /config.json closed for an invalid explicit Chat provider', async () => {
    process.env.DSPACE_DEFAULT_CHAT_PROVIDER = 'invalid';
    const response = await getRuntimeConfig();
    expect(response.status).toBe(503);
    expect(await response.json()).toStrictEqual({
      error: 'config_unavailable',
    });
  });

  it('exposes the configured OpenAI deployment default', async () => {
    process.env.DSPACE_DEFAULT_CHAT_PROVIDER = 'openai';
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    expect((await response.json()).chat).toStrictEqual({
      defaultProvider: 'openai',
    });
  });

  const proxyFixture = {
    DSPACE_CHAT_PROXY_TOKEN: 'fixture-session-signing-value', // scan-secrets: ignore
    DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_URL: 'https://redis.example.test',
    DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_TOKEN: 'fixture-redis-value', // scan-secrets: ignore
    DSPACE_CHAT_PROXY_PUBLIC_ACCESS: 'true',
    DSPACE_CHAT_PROXY_AUTHORIZATION_TOKEN: 'fixture-upstream-only-value', // scan-secrets: ignore
  };

  it.each(Object.keys(proxyFixture))(
    'does not advertise the relay proxy when %s alone is absent',
    async (missing) => {
      for (const [name, value] of Object.entries(proxyFixture)) {
        if (name !== missing) process.env[name] = value;
      }
      const response = await getRuntimeConfig();
      expect(response.status).toBe(200);
      expect((await response.json()).tokenPlace.relayProxyAvailable).toBe(
        false
      );
    }
  );

  it('advertises the configured proxy without serializing private configuration', async () => {
    Object.assign(process.env, proxyFixture);
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body).tokenPlace.relayProxyAvailable).toBe(true);
    for (const [name, value] of Object.entries(proxyFixture)) {
      expect(body).not.toContain(name);
      if (name !== 'DSPACE_CHAT_PROXY_PUBLIC_ACCESS')
        expect(body).not.toContain(value);
    }
  });

  it('parses chat proxy sessions with the fixed identity and nonce format', () => {
    process.env['DSPACE_CHAT_PROXY_TOKEN'] = 'test-chat-proxy-token'; // scan-secrets: ignore
    process.env.DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_URL =
      'https://redis.example.test';
    process.env['DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_TOKEN'] =
      'test-rate-limit-token'; // scan-secrets: ignore
    process.env.DSPACE_CHAT_PROXY_PUBLIC_ACCESS = 'true';
    process.env['DSPACE_CHAT_PROXY_' + 'AUTHORIZATION_TOKEN'] =
      'authorized-test-user'; // scan-secrets: ignore

    const identity = 'abc_defghiJKLMN01234_X';
    expect(identity).toHaveLength(22);

    const cookie = createChatProxySessionCookie(identity, 1_700_000_000_000);
    expect(cookie).toMatch(
      /^[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{22}\.[0-9]+\.[A-Za-z0-9_-]+$/
    );
    expect(verifyChatProxySessionCookie(cookie, 1_700_000_001_000)).toBe(
      identity
    );
  });

  it('scopes chat proxy session cookies so both SSR chat and API requests can read them', () => {
    expect(chatProxySessionCookieOptions('https:')).toStrictEqual({
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
      path: '/',
      maxAge: 60 * 60,
    });
    expect(chatProxySessionCookieOptions('http:')).toMatchObject({
      secure: false,
      path: '/',
    });
  });

  it('rejects legacy anonymous chat proxy session IDs', () => {
    process.env['DSPACE_CHAT_PROXY_TOKEN'] = 'test-chat-proxy-token'; // scan-secrets: ignore
    process.env.DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_URL =
      'https://redis.example.test';
    process.env['DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_TOKEN'] =
      'test-rate-limit-token'; // scan-secrets: ignore
    process.env.DSPACE_CHAT_PROXY_PUBLIC_ACCESS = 'true';
    process.env['DSPACE_CHAT_PROXY_' + 'AUTHORIZATION_TOKEN'] =
      'authorized-test-user'; // scan-secrets: ignore

    const legacyId = 'abcdefghijklmnopqrstuv';
    const expiresAt = Math.floor(1_700_000_000_000 / 1000) + 60 * 60;
    const signature = createHmac(
      'sha256',
      process.env['DSPACE_CHAT_PROXY_TOKEN'] || ''
    )
      .update(`${legacyId}.${expiresAt}`)
      .digest('base64url');

    expect(
      verifyChatProxySessionCookie(
        `${legacyId}.${expiresAt}.${signature}`,
        1_700_000_001_000
      )
    ).toBeNull();
  });

  it('exposes normalized runtime token.place URL and model overrides', async () => {
    process.env.DSPACE_TOKEN_PLACE_URL = 'https://staging.token.place/api/v1/';
    process.env.DSPACE_TOKEN_PLACE_CHAT_MODEL = 'staging-chat-model';

    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.tokenPlace).toStrictEqual({
      url: 'https://staging.token.place',
      model: 'staging-chat-model',
      relayProxyAvailable: false,
    });
  });

  it('enables the offline worker by default', async () => {
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.offlineWorker?.enabled).toBe(true);
  });

  it('disables the offline worker when the flag is set to false', async () => {
    process.env.DSPACE_FEATURE_FLAGS = 'offlineWorker.enabled=false';
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.offlineWorker?.enabled).toBe(false);
    expect(body.featureFlags).toContain('offlineWorker.enabled=false');
  });

  it('honors the explicit offline worker env override', async () => {
    process.env.DSPACE_OFFLINE_WORKER_ENABLED = '0';
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.offlineWorker?.enabled).toBe(false);
  });

  it('disables telemetry collection by default', async () => {
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.telemetry?.enabled).toBe(false);
  });

  it('enables telemetry when the feature flag is opted in', async () => {
    process.env.DSPACE_FEATURE_FLAGS = 'telemetry.enabled=true';
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.telemetry?.enabled).toBe(true);
    expect(body.featureFlags).toContain('telemetry.enabled=true');
  });

  it('disables telemetry when the feature flag is explicitly opted out', async () => {
    process.env.DSPACE_FEATURE_FLAGS = 'telemetry.enabled=false';
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.telemetry?.enabled).toBe(false);
    expect(body.featureFlags).toContain('telemetry.enabled=false');
  });

  it('honors the explicit telemetry env override', async () => {
    process.env.DSPACE_TELEMETRY_ENABLED = '1';
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.telemetry?.enabled).toBe(true);
  });

  it('prefers the telemetry env override over the feature flag', async () => {
    process.env.DSPACE_FEATURE_FLAGS = 'telemetry.enabled=true';
    process.env.DSPACE_TELEMETRY_ENABLED = '0';
    const response = await getRuntimeConfig();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.telemetry?.enabled).toBe(false);
    expect(body.featureFlags).toContain('telemetry.enabled=true');
  });

  it('isolates public preview even when accidentally supplied provider credentials', async () => {
    const values = {
      DSPACE_ENV: 'staging',
      DSPACE_CHAT_PROXY_PUBLIC_ACCESS: 'true',
      DSPACE_CHAT_PROXY_TOKEN: 'fixture-signing', // scan-secrets: ignore (non-secret test fixture)
      DSPACE_CHAT_PROXY_AUTHORIZATION_TOKEN: 'fixture-authorization', // scan-secrets: ignore (non-secret test fixture)
      DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_URL: 'https://fixture.invalid',
      DSPACE_CHAT_PROXY_RATE_LIMIT_REDIS_TOKEN: 'fixture-redis', // scan-secrets: ignore (non-secret test fixture)
      DSPACE_TOKEN_PLACE_URL: 'https://fixture.invalid',
      DSPACE_TELEMETRY_ENABLED: 'true',
      OPENAI_API_KEY: 'fixture-openai', // scan-secrets: ignore (non-secret test fixture)
    };
    try {
      for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
      const request = new Request('https://fixture.invalid/chat', {
        headers: {
          'x-dspace-chat-proxy-authorization': 'fixture-authorization',
        },
      });
      const identity = getAuthorizedChatProxyIdentity(request);
      expect(identity).toBeTruthy();
      const cookie = createChatProxySessionCookie(identity);
      expect(cookie).toBeTruthy();
      vi.stubEnv('DSPACE_ENV', ' preview ');
      expect(getAuthorizedChatProxyIdentity(request)).toBeNull();
      expect(createChatProxySessionCookie(identity)).toBeNull();
      expect(verifyChatProxySessionCookie(cookie)).toBeNull();
      expect(resolveRuntimeOpenAIChatProxyConfig().enabled).toBe(false);
      const body = await (await getRuntimeConfig()).json();
      expect(body.chat.available).toBe(false);
      expect(body.tokenPlace.url).toBe('https://chat-disabled.invalid');
      expect(body.tokenPlace.relayProxyAvailable).toBe(false);
      expect(body.telemetry.enabled).toBe(false);
      for (const env of ['staging', 'production']) {
        vi.stubEnv('DSPACE_ENV', env);
        expect(verifyChatProxySessionCookie(cookie)).toBe(identity);
        expect(
          (await (await getRuntimeConfig()).json()).chat.available
        ).toBeUndefined();
        expect(resolveRuntimeOpenAIChatProxyConfig().enabled).toBe(true);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('marks runtime config responses as non-cacheable', async () => {
    const response = await getRuntimeConfig();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toContain('application/json');
  });

  it('returns ok health and liveness payloads', async () => {
    process.env.DSPACE_VERSION = 'test-version';

    const healthResponse = await getHealthz();
    const liveResponse = await getLivez();

    for (const res of [healthResponse, liveResponse]) {
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status === 'ready' || body.status === 'alive').toBe(true);
      expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
      expect(body.version).toBe('test-version');
      expect(body.features).toStrictEqual([]);
    }
  });
});
