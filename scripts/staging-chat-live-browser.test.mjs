import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBrowserProbe } from './staging-chat-live-browser.mjs';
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
  chat: { defaultProvider: 'token-place' },
  tokenPlace: {
    url: target.relay,
    model: target.model,
    relayProxyAvailable: false,
  },
  telemetry: { enabled: false },
};
const edgeBeacon =
  'https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092';
const unexpectedBeacon = edgeBeacon + '?unexpected=1';
const fragment = (
  mode,
  scriptUrl
) => `<!doctype html><meta name="dspace-build-revision" content="${target.revision}">
${scriptUrl ? `<script src="${scriptUrl}"></script>` : ''}
<style>.message-bubble, .chat-error, button, textarea { min-height: 20px; min-width: 50px; }</style>
<div data-testid="chat-panel" data-provider="token-place" data-hydrated="true">
<textarea aria-label="Chat message"></textarea><button type="button">Send</button>
<div class="message-bubble assistant"><p>Welcome.</p></div></div>
<script>
document.querySelector('button').onclick = async () => {
  const panel = document.querySelector('[data-testid="chat-panel"]');
  const p = { request_id:'fixture',client_public_key:'fixture' };
  const post = (path, body) => fetch('${target.relay}' + '/api/v1/relay/' + path, {
    method: 'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({...p,...body})
  });
  try {
    await post('servers/next', { model:'${target.model}', cancel_token:'fixture',context_tier:'fixture' });
    const envelope = { requested_model:'${target.model}', reservation_token:'fixture', cancel_token:'fixture',
      server_public_key:'fixture', request_deadline_epoch:1.25, requested_context_tier:'fixture',
      protocol:'tokenplace_api_v1_relay_e2ee', version:1, iv:'AAAAAAAAAAAAAAAAAAAAAA==', ciphertext:'AA==', cipherkey:'AA==' };
    await post('requests', envelope);
    if ('${mode}' === 'duplicate') await post('requests', envelope);
    await post('responses/retrieve', { retrieval_credential:'fixture' });
    if ('${mode}' === 'provider-error') throw new Error('fixture provider error');
    panel.insertAdjacentHTML('afterbegin', '<div class="message-bubble assistant"><p>Fixture reply.</p></div>');
  } catch {
    panel.insertAdjacentHTML('afterbegin', '<div class="chat-error">Fixture failure.</div>');
  }
};
</script>`;
async function fixture(mode) {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  let checks = 0;
  const upstream = [];
  const blocked = [];
  const scriptUrl =
    mode === 'edge-beacon'
      ? edgeBeacon
      : mode === 'unexpected-beacon'
        ? unexpectedBeacon
        : null;
  const observedBrowser = {
    newContext: async (options) => {
      const context = await browser.newContext(options);
      context.on('requestfailed', (request) => {
        if (request.url() === scriptUrl)
          blocked.push(request.failure()?.errorText);
      });
      return context;
    },
  };
  const run = () =>
    runBrowserProbe(observedBrowser, {
      identity: async () => {
        ++checks;
        return [
          mode === 'drift' && checks === 2
            ? { ...build, revision: 'drift' }
            : build,
          config,
        ];
      },
      forward: async (route, op, observe) => {
        if (op === 'application') {
          assert.equal(route.request().url(), target.origin + '/chat');
          return route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: fragment(mode, scriptUrl),
          });
        }
        upstream.push(op);
        observe(200);
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: {
            'access-control-allow-origin': target.origin,
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': 'content-type',
          },
          body: '{}',
        });
      },
    });
  try {
    if (scriptUrl) {
      if (mode === 'edge-beacon') {
        await run();
        assert.equal(upstream.filter((op) => op === 'selection').length, 1);
        assert.equal(upstream.filter((op) => op === 'dispatch').length, 1);
        assert.equal(upstream.filter((op) => op === 'retrieve').length, 1);
      } else {
        await assert.rejects(run, /unexpected-browser-build-or-routing/);
        assert.deepEqual(upstream, []);
      }
      assert.equal(blocked.length, 1);
      assert.match(blocked[0], /^net::ERR_BLOCKED_BY_CLIENT(?:\.Inspector)?$/);
      return;
    }
    if (mode === 'pass') await run();
    else
      await assert.rejects(
        run,
        /candidate-mismatch|provider-completion-not-proven/
      );
    assert.equal(upstream.filter((op) => op === 'dispatch').length, 1);
    assert.equal(upstream.includes('retrieve'), mode !== 'duplicate');
    assert.equal(
      checks,
      mode === 'duplicate' || mode === 'provider-error' ? 1 : 2
    );
  } finally {
    await browser.close();
  }
}
for (const mode of [
  'pass',
  'duplicate',
  'provider-error',
  'drift',
  'edge-beacon',
  'unexpected-beacon',
]) {
  test('browser fixture: ' + mode, { timeout: 30_000 }, () => fixture(mode));
}
