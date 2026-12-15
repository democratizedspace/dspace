import {
  isOptionalBlockedEdgeScript,
  newRelayGuard,
  target,
  verifyTarget,
} from './staging-chat-live-contract.mjs';

const panelSelector =
  '[data-testid="chat-panel"][data-provider="token-place"][data-hydrated="true"]';
const messageSelector = '.message-bubble.assistant';
const prompt =
  'This is a staging smoke test. Please reply with just the word Ready.';

async function readIdentity(context) {
  const load = async (path) => {
    const response = await context.request.get(target.origin + path, {
      maxRedirects: 0,
      maxRetries: 0,
      timeout: 10_000,
    });
    if (response.status() !== 200 || response.url() !== target.origin + path) {
      throw new Error('identity-unavailable');
    }
    try {
      return await response.json();
    } finally {
      await response.dispose();
    }
  };
  return Promise.all(['/build-info.json', '/config.json'].map(load));
}

export async function runBrowserProbe(
  browser,
  { forward, identity = readIdentity }
) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  const guard = newRelayGuard();
  let rejected = false;
  try {
    await context.routeWebSocket('**/*', (socket) => {
      rejected = true;
      socket.close();
    });
    verifyTarget(...(await identity(context)));
    await context.route('**/*', async (route) => {
      try {
        const req = route.request();
        if (isOptionalBlockedEdgeScript(req)) {
          // Optional only for readiness; explicitly block the request.
          await route.abort('blockedbyclient');
          return;
        }
        const operation = guard.authorize({
          url: req.url(),
          method: req.method(),
          headers: await req.allHeaders(),
          body: req.postData(),
        });
        await forward(route, operation, (status) =>
          guard.observe(operation, status)
        );
      } catch {
        rejected = true;
        await route.abort('blockedbyclient').catch(() => {});
      }
    });
    const page = await context.newPage();
    await page.goto(target.origin + '/chat', {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });
    const panel = page.locator(panelSelector);
    await panel.waitFor({ state: 'visible', timeout: 30_000 });
    const marker = await page
      .locator('meta[name="dspace-build-revision"]')
      .getAttribute('content', { timeout: 5_000 });
    if (
      page.url() !== target.origin + '/chat' ||
      marker !== target.revision ||
      rejected
    ) {
      throw new Error('unexpected-browser-build-or-routing');
    }
    const replies = panel.locator(messageSelector);
    await replies.first().waitFor({ state: 'visible', timeout: 10_000 });
    const before = await replies.count();
    await panel
      .getByRole('textbox', { name: 'Chat message' })
      .fill(prompt, { timeout: 5_000 });
    if (rejected) throw new Error('unexpected-browser-routing');
    guard.arm();
    await panel
      .getByRole('button', { name: 'Send', exact: true })
      .click({ timeout: 5_000 });
    await page.waitForFunction(
      ({ panel, reply, count }) => {
        const root = document.querySelector(panel);
        const rows = root?.querySelectorAll(reply);
        return Boolean(
          root?.querySelector('.chat-error') || (rows && rows.length > count)
        );
      },
      { panel: panelSelector, reply: messageSelector, count: before },
      { timeout: 160_000 }
    );
    await replies.first().waitFor({ state: 'visible', timeout: 5_000 });
    const rendered = await replies.first().evaluate((row) => {
      const answer = row.cloneNode(true);
      answer
        .querySelectorAll('.timestamp, details.sources')
        .forEach((n) => n.remove());
      return Boolean(answer.textContent.trim());
    });
    if (
      rejected ||
      !guard.completed() ||
      !rendered ||
      (await replies.count()) !== before + 1 ||
      (await panel.locator('.chat-error').count()) !== 0
    ) {
      throw new Error('provider-completion-not-proven');
    }
    verifyTarget(...(await identity(context)));
    if (rejected || page.url() !== target.origin + '/chat') {
      throw new Error('unexpected-browser-routing');
    }
  } finally {
    await context.close();
  }
}

export async function forwardLive(route, _operation, observe) {
  // Forward the original browser request to the allowlisted upstream. Pass its
  // real response back to Chromium, without following redirects or retrying.
  const response = await route.fetch({
    maxRedirects: 0,
    maxRetries: 0,
    timeout: 20_000,
  });
  try {
    const status = response.status();
    if (status >= 300 && status < 400)
      throw new Error('unexpected-upstream-redirect');
    observe(status);
    await route.fulfill({ response });
  } finally {
    await response.dispose();
  }
}
