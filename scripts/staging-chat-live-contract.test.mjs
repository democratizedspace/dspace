import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  newRelayGuard,
  target,
  verifyTarget,
  verifyLiveApproval,
} from './staging-chat-live-contract.mjs';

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
const paths = {
  selection: '/api/v1/relay/servers/next',
  dispatch: '/api/v1/relay/requests',
  retrieve: '/api/v1/relay/responses/retrieve',
  cancel: '/api/v1/relay/requests/cancel',
};
const fields = {
  request_id: 'fixture-id',
  client_public_key: 'fixture-key',
  cancel_token: 'fixture-cancel',
};
const selectBody = {
  ...fields,
  model: target.model,
  context_tier: 'fixture-context',
};
const dispatchBody = {
  ...fields,
  requested_model: target.model,
  reservation_token: 'fixture-reservation',
  request_deadline_epoch: 1.25,
  requested_context_tier: 'fixture-context',
  server_public_key: 'fixture-server',
  protocol: 'tokenplace_api_v1_relay_e2ee',
  version: 1,
  iv: 'AAAAAAAAAAAAAAAAAAAAAA==',
  ciphertext: 'AA==',
  cipherkey: 'AA==',
};
const retrieveBody = {
  request_id: fields.request_id,
  client_public_key: fields.client_public_key,
  retrieval_credential: 'fixture-credential',
};
const call = (guard, which, p, overrides = {}) =>
  guard.authorize({
    url: target.relay + paths[which],
    method: 'POST',
    headers: {},
    body: JSON.stringify(p),
    ...overrides,
  });
const initial = (guard) => {
  guard.arm();
  assert.equal(call(guard, 'selection', selectBody), 'selection');
  assert.equal(call(guard, 'dispatch', dispatchBody), 'dispatch');
};
test('exact release and runtime only', () => {
  assert.doesNotThrow(() => verifyTarget(build, config));
  assert.throws(
    () => verifyTarget({ ...build, revision: 'other' }, config),
    /candidate-mismatch/
  );
  assert.throws(
    () =>
      verifyTarget(build, {
        ...config,
        tokenPlace: { ...config.tokenPlace, relayProxyAvailable: true },
      }),
    /provider-config-mismatch/
  );
  assert.throws(
    () =>
      verifyTarget(build, {
        ...config,
        tokenPlace: { ...config.tokenPlace, model: 'other' },
      }),
    /provider-config-mismatch/
  );
});
test('release page is read-only; excludes prod, OpenAI, app proxy and unknown endpoints', () => {
  const g = newRelayGuard();
  assert.equal(
    g.authorize({ url: target.origin + '/chat', method: 'GET' }),
    'application'
  );
  for (const url of [
    'https://democratized.space/chat',
    'https://api.openai.com/v1/responses',
    target.relay + '/api/v1/chat/completions',
    target.origin + '/api/chat',
  ]) {
    assert.throws(
      () => call(g, 'selection', selectBody, { url }),
      /unexpected-route/
    );
  }
  assert.throws(
    () =>
      call(g, 'selection', selectBody, {
        url: target.relay + paths.selection + '?x=1',
      }),
    /unexpected-route/
  );
});
test('provider credentials and wrong model are rejected', () => {
  const g = newRelayGuard();
  for (const key of [
    'Authorization',
    'Proxy-Authorization',
    'Cookie',
    'X-API-Key',
  ]) {
    assert.throws(
      () => call(g, 'selection', selectBody, { headers: { [key]: 'fixture' } }),
      /unexpected-provider-credentials/
    );
  }
  assert.throws(
    () => call(g, 'selection', selectBody),
    /relay-request-before-submit/
  );
  g.arm();
  assert.throws(
    () => call(g, 'selection', { ...selectBody, model: 'wrong' }),
    /unexpected-selection/
  );
});
test('one reservation and one dispatch only; wrong request identity is rejected', () => {
  const g = newRelayGuard();
  initial(g);
  assert.throws(() => call(g, 'selection', selectBody), /unexpected-selection/);
  assert.throws(() => call(g, 'dispatch', dispatchBody), /unexpected-dispatch/);
  assert.throws(
    () => call(g, 'retrieve', { ...retrieveBody, request_id: 'wrong' }),
    /request-id-mismatch/
  );
  assert.equal(g.completed(), false);
});
test('queued responses are not completion, ready response with same request is completion', () => {
  const g = newRelayGuard();
  initial(g);
  assert.equal(call(g, 'retrieve', retrieveBody), 'retrieve');
  g.observe('retrieve', 202);
  assert.equal(g.completed(), false);
  assert.equal(call(g, 'retrieve', retrieveBody), 'retrieve');
  g.observe('retrieve', 200);
  assert.equal(g.completed(), true);
  assert.equal(
    call(g, 'retrieve', {
      ...retrieveBody,
      acknowledgement_token: 'fixture-ack',
    }),
    'acknowledgement'
  );
  assert.throws(
    () =>
      call(g, 'retrieve', {
        ...retrieveBody,
        acknowledgement_token: 'fixture-ack',
      }),
    /unexpected-acknowledgement/
  );
});
test('a ready response at the 240th poll passes within the full client budget', () => {
  const g = newRelayGuard();
  initial(g);
  for (let i = 0; i < 239; i++) {
    assert.equal(call(g, 'retrieve', retrieveBody), 'retrieve');
    g.observe('retrieve', 202);
  }
  assert.equal(g.completed(), false);
  assert.equal(call(g, 'retrieve', retrieveBody), 'retrieve');
  g.observe('retrieve', 200);
  assert.equal(g.completed(), true);
  assert.throws(() => call(g, 'dispatch', dispatchBody), /unexpected-dispatch/);
});

test('live requires an owner dispatch and one explicit approval by the same owner', () => {
  const ownerId = '80668851';
  const approved = {
    state: 'approved',
    environments: [{ name: 'dspace-staging-chat-live' }],
    user: { id: 80668851 },
  };
  assert.doesNotThrow(() => verifyLiveApproval([approved], ownerId));
  for (const [history, dispatcher] of [
    [[], ownerId],
    [{ message: 'Not Found' }, ownerId],
    [[approved], undefined],
    [[approved], '111'],
    [[approved], 80668851],
    [[{ ...approved, environments: [{ name: 'staging' }] }], ownerId],
    [[{ ...approved, user: { id: 111, login: 'futuroptimist' } }], ownerId],
    [[{ ...approved, state: 'rejected' }], ownerId],
    [[approved, approved], ownerId],
    [[approved, { ...approved, state: 'rejected' }], ownerId],
  ]) {
    assert.throws(
      () => verifyLiveApproval(history, dispatcher),
      /missing-explicit-owner-approval/
    );
  }
});

test('a cancellation or exhausted retrieval budget cannot pass', () => {
  const g = newRelayGuard();
  initial(g);
  for (let i = 0; i < 240; i++) {
    assert.equal(call(g, 'retrieve', retrieveBody), 'retrieve');
    g.observe('retrieve', 202);
  }
  assert.throws(
    () => call(g, 'retrieve', retrieveBody),
    /unexpected-retrieval-count/
  );
  assert.equal(call(g, 'cancel', fields), 'cancel');
  assert.throws(
    () => call(g, 'retrieve', retrieveBody),
    /unexpected-method-or-state/
  );
  assert.equal(g.completed(), false);
});

test('plaintext or malformed ciphertext cannot be dispatched', () => {
  const g = newRelayGuard();
  g.arm();
  assert.throws(() => g.arm(), /duplicate-arm/);
  assert.throws(() => call(g, 'dispatch', dispatchBody), /request-id-mismatch/);
  assert.equal(call(g, 'selection', selectBody), 'selection');
  assert.throws(
    () => call(g, 'dispatch', { ...dispatchBody, prompt: 'fixture plaintext' }),
    /unexpected-dispatch/
  );
  assert.throws(
    () => call(g, 'dispatch', { ...dispatchBody, iv: 'AA==' }),
    /unexpected-dispatch/
  );
  assert.equal(call(g, 'dispatch', dispatchBody), 'dispatch');
});
