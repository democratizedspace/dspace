import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
  forwardPreflight,
  isOptionalBlockedPreflightScript,
  isPreflightRead,
  preflight,
} from './staging-chat-live-preflight.mjs';
import { target } from './staging-chat-live-contract.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.PLAYWRIGHT_MODULE || '@playwright/test'
);
const edgeBeacon =
  'https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092';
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
    '/build-meta.json',
    '/config.json',
    '/_astro/x.js',
    '/assets/x.svg',
    '/scripts/x.js',
  ])
    assert(isPreflightRead(target.origin + path, 'GET'));
  for (const path of ['/chat', '/build-meta.json', '/config.json'])
    assert(isPreflightRead(target.origin + path, 'HEAD'));
  for (const [url, method] of [
    [target.origin + '/chat', 'POST'],
    [target.origin + '/build-meta.json', 'POST'],
    [target.origin + '/config.json', 'POST'],
    [target.origin + '/config.json?extra=1', 'GET'],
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

test('only the observed non-navigation edge script GET is optional and it is never allowed upstream', () => {
  const request = ({
    url = edgeBeacon,
    method = 'GET',
    type = 'script',
    navigation = false,
  } = {}) => ({
    url: () => url,
    method: () => method,
    resourceType: () => type,
    isNavigationRequest: () => navigation,
  });

  assert(isOptionalBlockedPreflightScript(request()));
  assert.equal(isPreflightRead(edgeBeacon, 'GET'), false);
  for (const options of [
    { method: 'POST' },
    { method: 'HEAD' },
    { type: 'image' },
    { type: 'fetch' },
    { navigation: true },
    { url: edgeBeacon + '?v=1' },
    { url: edgeBeacon + '#fragment' },
    { url: edgeBeacon + '/other' },
    { url: edgeBeacon.replace('https:', 'http:') },
    { url: edgeBeacon.replace('https://', 'https://user@') },
    { url: 'https://static.cloudflareinsights.com/beacon.min.js' },
    { url: 'https://static.cloudflareinsights.com.evil.invalid/beacon.min.js' },
    { url: target.relay + '/api/v1/relay/servers/next' },
    { url: 'https://api.openai.com/v1/models' },
  ]) {
    assert.equal(isOptionalBlockedPreflightScript(request(options)), false);
  }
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
  delayedWelcome = false,
  forwardAsset,
  beforeMetadata,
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
        const url = route.request().url();
        seen.push([url, route.request().method()]);
        if (url === target.origin + '/assets/avatar.svg' && forwardAsset) {
          await forwardAsset(route);
          return;
        }
        if (
          url === target.origin + '/build-meta.json' ||
          url === target.origin + '/config.json'
        ) {
          await beforeMetadata?.();
          await route.fulfill({
            json: url.endsWith('/config.json') ? config : build,
          });
          return;
        }
        await route.fulfill({
          status,
          contentType: 'text/html',
          body: `<!doctype html><meta name="dspace-build-revision" content="${revision}">
          <div data-testid="chat-panel" data-provider="token-place" data-hydrated="true"><button type="button">Send</button>${delayedWelcome ? '' : '<div class="message-bubble assistant">Welcome</div>'}</div>${html}`,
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

test('edge analytics is blocked before transport and does not fail a ready Chat page', async () => {
  const html = `<script src="${edgeBeacon}"></script>`;
  assert.deepEqual(await fixture({ html }), {
    result: 'pass',
    seen: [[target.origin + '/chat', 'GET']],
  });
});

test('an unexpected remote script still fails even beside the blocked edge beacon', async () => {
  const html = `<script src="${edgeBeacon}"></script>
    <script src="https://static.cloudflareinsights.com/other.js"></script>`;
  assert.deepEqual(await fixture({ html }), {
    result: 'route-policy',
    seen: [[target.origin + '/chat', 'GET']],
  });
});

test('preflight waits for the welcome after delayed metadata and config reads', async () => {
  const html = `<script>
    // The real panel sets data-hydrated before its async startup finishes.
    setTimeout(async () => {
      const responses = await Promise.all([fetch('/build-meta.json'), fetch('/config.json')]);
      await Promise.all(responses.map((response) => response.json()));
      document.querySelector('[data-testid="chat-panel"]').insertAdjacentHTML(
        'beforeend', '<div class="message-bubble assistant">Welcome</div>');
    }, 350);
  </script>`;
  const { result, seen } = await fixture({ html, delayedWelcome: true });
  assert.equal(result, 'pass');
  assert.deepEqual(
    seen.map(([url, method]) => [new URL(url).pathname, method]).sort(),
    [
      ['/build-meta.json', 'GET'],
      ['/chat', 'GET'],
      ['/config.json', 'GET'],
    ]
  );
});

test('context shutdown does not fail a successful preflight with a pending asset', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const assetRequested = once(server, 'request');
    const url = 'http://127.0.0.1:' + server.address().port + '/avatar.svg';
    const { result } = await fixture({
      html: `<img src="/assets/avatar.svg"><script>
        // Wait for the route to begin forwarding before showing the welcome.
        fetch('/build-meta.json').then(() => {
          document.querySelector('[data-testid="chat-panel"]').insertAdjacentHTML(
            'beforeend', '<div class="message-bubble assistant">Welcome</div>');
        });
      </script>`,
      delayedWelcome: true,
      forwardAsset: async (route) => {
        await route.fetch({ url, timeout: 10_000 });
      },
      beforeMetadata: () => assetRequested,
    });
    assert.equal(result, 'pass');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('an allowlisted asset transport error before shutdown is still a failure', async () => {
  const { promise: assetStarted, resolve: startAsset } =
    Promise.withResolvers();
  const { result } = await fixture({
    html: `<img src="/assets/avatar.svg"><script>
      fetch('/build-meta.json').then(() => {
        document.querySelector('[data-testid="chat-panel"]').insertAdjacentHTML(
          'beforeend', '<div class="message-bubble assistant">Welcome</div>');
      });
    </script>`,
    delayedWelcome: true,
    beforeMetadata: () => assetStarted,
    forwardAsset: async () => {
      startAsset();
      throw new Error(
        'route.fetch: Target page, context or browser has been closed'
      );
    },
  });
  assert.equal(result, 'route-upstream');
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
