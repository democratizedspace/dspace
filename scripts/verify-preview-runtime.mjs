import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

const base = 'http://127.0.0.1:8080';
const notice = 'Chat is unavailable in this public integration preview.';

export async function verifyPreviewRuntime({
  sha,
  version,
  stamp,
  request = fetch,
}) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  assert.match(version, /^v\d+\.\d+\.\d+\+[a-f0-9]{7}$/);
  assert.match(stamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(new Date(stamp).toISOString(), stamp.replace(/Z$/, '.000Z'));
  const applicationVersion = version.slice(1).split('+')[0];
  assert.equal(version, 'v' + applicationVersion + '+' + sha.slice(0, 7));
  const image = 'ghcr.io/democratizedspace/dspace-preview:v3.3-' + sha;
  const get = (path, options = {}) =>
    request(base + path, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
  const read = async (path) => {
    const r = await get(path);
    assert.equal(r.status, 200, path);
    return r;
  };
  // This verification runs inside a --network none image, not in a host browser.
  const health = await (await read('/healthz')).json();
  assert.equal(health.status, 'ready');
  assert.equal(health.env, 'preview');
  assert.equal(health.version, version);
  assert.equal(health.buildIdentity?.revision, sha);
  assert.equal(health.buildIdentity?.version, applicationVersion);
  assert.equal(health.buildIdentity?.image, image);
  assert.equal(health.buildIdentity?.buildTimestamp, stamp);
  const build = await (await read('/build-info.json')).json();
  assert.equal(build.revision, sha);
  assert.equal(build.version, applicationVersion);
  assert.equal(build.image, image);
  assert.equal(build.buildTimestamp, stamp);
  const cfg = await (await read('/config.json')).json();
  assert.equal(cfg.chat.available, false);
  assert.equal(cfg.tokenPlace.url, 'https://chat-disabled.invalid');
  assert.equal(cfg.tokenPlace.relayProxyAvailable, false);
  assert.equal(cfg.telemetry.enabled, false);
  const home = await (await read('/')).text();
  assert.ok(
    home.includes('name="dspace-build-revision" content="' + sha + '"')
  );
  assert.ok(home.includes('data-cheats-available="false"'));
  for (const path of ['/chat', '/dchat']) {
    const response = await read(path);
    assert.equal(response.headers.has('set-cookie'), false);
    assert.ok((await response.text()).includes(notice), path);
  }
  const unauthorized = await get('/api/chat', {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(unauthorized.status, 403);
  assert.equal((await unauthorized.json()).error, 'chat_proxy_unauthorized');
  // Exercise even a correctly signed test-only cookie; preview must refuse it
  // before parsing provider payloads or invoking a provider/rate-limit fetch.
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const id = 'A'.repeat(22) + '_' + 'B'.repeat(22);
  const sig = createHmac('sha256', 'fixture-signing')
    .update(id + '.' + expires)
    .digest('base64url');
  const response = await get('/api/chat', {
    method: 'POST',
    headers: {
      origin: base,
      cookie: 'dspace_chat_proxy_session=' + id + '.' + expires + '.' + sig,
      'content-type': 'application/json',
      'x-dspace-chat-proxy-authorization': 'fixture-authorization',
    },
    body: JSON.stringify({ provider: 'tokenplace', operation: 'dispatch' }),
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, 'chat_proxy_unauthorized');
}

if (process.argv.includes('--run')) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const r = await fetch(base + '/healthz', {
        signal: AbortSignal.timeout(2000),
      });
      if (r.status === 200) break;
    } catch {
      // Container still starting. No external requests or retries of providers.
    }
    if (Date.now() >= deadline)
      throw Error('Preview runtime did not become ready');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await verifyPreviewRuntime({
    sha: process.env.EXPECTED_SHA,
    version: process.env.EXPECTED_VERSION,
    stamp: process.env.EXPECTED_STAMP,
  });
  console.log(
    'Verified isolated native preview runtime, disabled Chat and no production provider'
  );
}
