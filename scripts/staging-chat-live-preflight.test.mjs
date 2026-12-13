import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
  forwardPreflight,
  isPreflightRead,
  preflight,
} from './staging-chat-live-preflight.mjs';
import { target } from './staging-chat-live-contract.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.PLAYWRIGHT_MODULE || '@playwright/test'
);
const build = {
  version: target.version,
  revision: target.revision,
  shortRevision: target.revision.slice(0, 7),
};
const config = {
  telemetry: { enabled: false },
  chat: { defaultProvider: 'token-place' },
  tokenPlace: {
    url: target.relay,
    model: target.model,
    relayProxyAvailable: false,
  },
};

test('preflight rejects providers, API paths, mutations and redirect-shaped URLs', () => {
  for (const path of [
    '/chat',
    '/_astro/x.js',
    '/assets/x.svg',
    '/scripts/x.js',
  ])
    assert(isPreflightRead(target.origin + path, 'GET'));
  assert(isPreflightRead(target.origin + '/chat', 'HEAD'));
  for (const [url, method] of [
    [target.origin + '/chat', 'POST'],
    [target.origin + '/api/chat', 'GET'],
    [target.origin + '/build-info.json', 'GET'],
    [target.origin + '/assets/%2fapi', 'GET'],
    [target.origin + '/assets/a?redirect=https://api.openai.com', 'GET'],
    [target.origin + '/chat', 'OPTIONS'],
    [target.relay + '/api/v1/relay/servers/next', 'GET'],
    ['https://api.openai.com/v1/chat/completions', 'POST'],
    ['https://credential@staging.democratized.space/chat', 'GET'],
  ])
    assert.equal(isPreflightRead(url, method), false, url);
});

test('redirect is not followed or fulfilled', async () => {
  const url = target.origin + '/chat';
  let disposed = false;
  const route = {
    request: () => ({ url: () => url }),
    fetch: async (options) => {
      assert.equal(options.maxRedirects, 0);
      assert.equal(options.maxRetries, 0);
      return {
        status: () => 302,
        url: () => url,
        dispose: async () => {
          disposed = true;
        },
      };
    },
    fulfill: async () => assert.fail('redirect must not be fulfilled'),
  };
  await assert.rejects(forwardPreflight(route), /preflight-redirect/);
  assert(disposed);
});

async function fixture({
  html = '',
  status = 200,
  revision = target.revision,
  identity,
} = {}) {
  const seen = [];
  const result = await preflight(
    () =>
      chromium.launch({
        headless: true,
        executablePath: process.env.CHROMIUM_PATH || undefined,
      }),
    {
      load:
        identity ||
        (async (_c, path) => {
          assert(['/build-info.json', '/config.json'].includes(path));
          return path === '/build-info.json' ? build : config;
        }),
      forward: async (route) => {
        seen.push([route.request().url(), route.request().method()]);
        await route.fulfill({
          status,
          contentType: 'text/html',
          body: `<!doctype html><meta name="dspace-build-revision" content="${revision}">
          <div data-testid="chat-panel" data-provider="token-place" data-hydrated="true">Ready</div>${html}`,
        });
      },
    }
  );
  return { result, seen };
}

test('preflight reaches a hydrated exact Chat page without a send', async () => {
  assert.deepEqual(await fixture(), {
    result: 'pass',
    seen: [[target.origin + '/chat', 'GET']],
  });
});

test('attempted relay GET, OpenAI GET, and same-origin POST are blocked before transport', async () => {
  const html = `<img src="${target.relay}/api/v1/relay/servers/next">
    <img src="https://api.openai.com/v1/models">
    <script>fetch('/api/chat', {method:'POST'}).catch(() => {});</script>`;
  assert.deepEqual(await fixture({ html }), {
    result: 'route-policy',
    seen: [[target.origin + '/chat', 'GET']],
  });
});

test('browser launch and staging HTTP failure have different fixed codes', async () => {
  assert.equal(
    await preflight(async () => {
      throw new Error('do not emit');
    }),
    'chromium-launch'
  );
  assert.equal((await fixture({ status: 503 })).result, 'page-load');
});

test('runtime fetch and rendered marker failures have different fixed codes', async () => {
  assert.deepEqual(
    await fixture({
      identity: async (_c, path) => {
        if (path === '/config.json') throw new Error('do not emit');
        return build;
      },
    }),
    { result: 'runtime-config', seen: [] }
  );
  assert.equal((await fixture({ revision: 'wrong' })).result, 'build-marker');
});

test('unexpected config is reported without disclosing details', async () => {
  assert.deepEqual(
    await fixture({
      identity: async (_c, path) =>
        path === '/build-info.json'
          ? build
          : { ...config, chat: { defaultProvider: 'openai' } },
    }),
    { result: 'provider-config', seen: [] }
  );
});
