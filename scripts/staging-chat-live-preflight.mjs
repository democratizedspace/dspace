import { pathToFileURL } from 'node:url';
import { target, verifyTarget } from './staging-chat-live-contract.mjs';

const paths = new Set([
  '/chat',
  // The hydrated panel and offline-worker bootstrap read these exact paths.
  '/build-meta.json',
  '/config.json',
  '/favicon.ico',
  '/manifest.webmanifest',
  '/cache-version.js',
]);
const panel =
  '[data-testid="chat-panel"][data-provider="token-place"][data-hydrated="true"]';

const optionalEdgeBeacon =
  'https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092';

// The staging edge adds this optional script to Chat HTML. Block the load;
// do not send analytics traffic or let it stand in for Chat readiness.
export function isOptionalBlockedPreflightScript(request) {
  return (
    request.method() === 'GET' &&
    request.resourceType() === 'script' &&
    !request.isNavigationRequest() &&
    request.url() === optionalEdgeBeacon
  );
}

export function isPreflightRead(input, method) {
  const url = new URL(input);
  return (
    url.origin === target.origin &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (method === 'GET' || method === 'HEAD') &&
    (paths.has(url.pathname) ||
      (/^\/(?:_astro|assets|scripts)\/[a-zA-Z0-9_./@+%-]+$/.test(
        url.pathname
      ) &&
        !/%(?:2f|5c|2e|25)/i.test(url.pathname)))
  );
}

export async function forwardPreflight(route) {
  const response = await route.fetch({
    maxRedirects: 0,
    maxRetries: 0,
    timeout: 12_000,
  });
  try {
    if (
      response.url() !== route.request().url() ||
      (response.status() >= 300 && response.status() < 400)
    ) {
      throw new Error('preflight-redirect');
    }
    await route.fulfill({ response });
  } finally {
    await response.dispose();
  }
}

async function readIdentity(context, path) {
  const url = target.origin + path;
  const response = await context.request.get(url, {
    maxRedirects: 0,
    maxRetries: 0,
    timeout: 10_000,
  });
  try {
    if (response.url() !== url || response.status() !== 200) {
      throw new Error('preflight-identity-unavailable');
    }
    return await response.json();
  } finally {
    await response.dispose();
  }
}

// Read-only mode has no relay guard to arm, submit action, provider URL to
// forward to, trace, or reply capture. Return only fixed diagnostic codes.
export async function preflight(
  launch,
  { load = readIdentity, forward = forwardPreflight } = {}
) {
  let stage = 'chromium-launch';
  let browser;
  let context;
  let routingFailure;
  let closingAfterPass = false;
  let result;
  try {
    browser = await launch();
    stage = 'browser-context';
    context = await browser.newContext({
      acceptDownloads: false,
      serviceWorkers: 'block',
    });
    await context.routeWebSocket('**/*', (socket) => {
      routingFailure ??= 'route-policy';
      socket.close();
    });
    await context.route('**/*', async (route) => {
      try {
        const request = route.request();
        if (!isPreflightRead(request.url(), request.method())) {
          if (!isOptionalBlockedPreflightScript(request)) {
            routingFailure ??= 'route-policy';
          }
          await route.abort('blockedbyclient');
          return;
        }
        await forward(route);
      } catch (error) {
        if (error?.message === 'preflight-redirect') {
          routingFailure ??= 'route-policy';
        } else if (
          !closingAfterPass ||
          typeof error?.message !== 'string' ||
          error.message.split('\n', 1)[0] !==
            'route.fetch: Target page, context or browser has been closed'
        ) {
          routingFailure ??= 'route-upstream';
        }
        await route.abort('blockedbyclient').catch(() => {});
      }
    });
    stage = 'build-info';
    const build = await load(context, '/build-info.json');
    stage = 'runtime-config';
    const config = await load(context, '/config.json');
    stage = 'release-identity';
    try {
      verifyTarget(build, config);
    } catch (error) {
      if (error?.message === 'provider-config-mismatch')
        stage = 'provider-config';
      throw error;
    }
    stage = 'page-load';
    const page = await context.newPage();
    const response = await page.goto(target.origin + '/chat', {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });
    if (response?.status() !== 200 || page.url() !== target.origin + '/chat') {
      throw new Error('preflight-page-unavailable');
    }
    stage = 'build-marker';
    const marker = await page
      .locator('meta[name="dspace-build-revision"]')
      .getAttribute('content', { timeout: 5_000 });
    if (marker !== target.revision) {
      throw new Error('preflight-page-identity');
    }
    stage = 'hydration';
    const chat = page.locator(panel);
    await chat.waitFor({ state: 'visible', timeout: 30_000 });
    // The hydrated marker is set before async startup; a fresh context starts
    // with a local welcome only after initialization. Do not interact with Send.
    stage = 'chat-ready';
    await chat
      .locator('.message-bubble.assistant')
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 });
    result = 'pass';
  } catch {
    result = stage;
  } finally {
    // Closing the context can cancel an in-flight allowlisted route.fetch.
    // Ignore only its close error after readiness; policy and upstream
    // failures observed during the check still take precedence.
    closingAfterPass = result === 'pass';
    try {
      await context?.close();
    } catch {
      if (result === 'pass') result = 'cleanup';
    }
    try {
      await browser?.close();
    } catch {
      if (result === 'pass') result = 'cleanup';
    }
  }
  return routingFailure ?? result;
}

async function main() {
  if (
    process.argv.length !== 3 ||
    process.argv[2] !== 'inspect-one-staging-aaf6ecd'
  ) {
    return 'scope';
  }
  return preflight(async () => {
    const { chromium } = await import('@playwright/test');
    return chromium.launch({ headless: true, timeout: 15_000 });
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = await main().catch(() => 'runner-io');
  console.log('STAGING_CHAT_PREFLIGHT=' + result);
  if (result !== 'pass') process.exitCode = 1;
}
