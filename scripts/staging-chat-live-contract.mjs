export const target = Object.freeze({
  origin: 'https://staging.democratized.space',
  relay: 'https://staging.token.place',
  version: '3.1.0',
  revision: 'aaf6ecdbf30248f2ca3877b623e82ba180d3352a',
  model: 'qwen3-8b-instruct',
});

const optionalEdgeBeacon =
  'https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092';

// The staging edge adds this optional script to Chat HTML. Block the load;
// never fetch or fulfill it in either Chat probe.
export function isOptionalBlockedEdgeScript(request) {
  return (
    request.method() === 'GET' &&
    request.resourceType() === 'script' &&
    !request.isNavigationRequest() &&
    request.url() === optionalEdgeBeacon
  );
}

// Match rev37 tokenPlace.js: 120 seconds at its default 500 ms interval.
const maxRetrievalPolls = 240;
const liveEnvironment = 'dspace-staging-chat-live';
const ownerGitHubId = 80668851;

const select = '/api/v1/relay/servers/next';
const dispatch = '/api/v1/relay/requests';
const retrieve = '/api/v1/relay/responses/retrieve';
const cancel = '/api/v1/relay/requests/cancel';
const paths = new Set([select, dispatch, retrieve, cancel]);
const sharedKeys = ['client_public_key', 'request_id'];
const selectionKeys = [...sharedKeys, 'cancel_token', 'model', 'context_tier'];
const dispatchKeys = [
  ...sharedKeys,
  'cancel_token',
  'server_public_key',
  'protocol',
  'version',
  'ciphertext',
  'cipherkey',
  'iv',
  'reservation_token',
  'request_deadline_epoch',
  'requested_model',
  'requested_context_tier',
];
const cancelKeys = [...sharedKeys, 'cancel_token'];
const retrieveKeys = [...sharedKeys, 'retrieval_credential'];
const exactKeys = (body, keys) =>
  Object.keys(body).length === keys.length &&
  keys.every((key) => Object.hasOwn(body, key));
const base64 = (value) =>
  jsonField(value) &&
  value.length % 4 === 0 &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(value);
const jsonField = (v) => typeof v === 'string' && v.length > 0;
const verified = (ok, code) => {
  if (!ok) throw new Error(code);
};

export function verifyLiveApproval(history, dispatcherId) {
  verified(
    dispatcherId === String(ownerGitHubId) && Array.isArray(history),
    'missing-explicit-owner-approval'
  );
  const reviews = history.filter(
    (entry) =>
      Array.isArray(entry?.environments) &&
      entry.environments.some(
        (environment) => environment?.name === liveEnvironment
      )
  );
  verified(
    reviews.length === 1 &&
      reviews[0].state === 'approved' &&
      reviews[0].user?.id === ownerGitHubId,
    'missing-explicit-owner-approval'
  );
}

export function verifyTarget(build, config) {
  verified(
    build?.version === target.version &&
      build.revision === target.revision &&
      build.shortRevision === target.revision.slice(0, 7),
    'candidate-mismatch'
  );
  verified(
    config?.chat?.defaultProvider === 'token-place' &&
      config.tokenPlace?.url === target.relay &&
      config.tokenPlace.model === target.model &&
      config.tokenPlace.relayProxyAvailable === false &&
      config.telemetry?.enabled === false,
    'provider-config-mismatch'
  );
}

export function newRelayGuard() {
  let id;
  let publicKey;
  let cancelProof;
  let retrievalProof;
  let armed = false;
  let selection = false;
  let dispatched = false;
  let polls = 0;
  let completion = false;
  let cancelled = false;
  let ack = false;
  return {
    arm() {
      verified(!armed, 'duplicate-arm');
      armed = true;
    },
    authorize({ url: input, method, headers, body }) {
      const url = new URL(input);
      verified(!url.username && !url.password, 'unexpected-url-credentials');
      if (
        url.origin === target.origin &&
        (method === 'GET' || method === 'HEAD')
      ) {
        return 'application';
      }
      verified(
        url.origin === target.relay &&
          !url.search &&
          !url.hash &&
          paths.has(url.pathname),
        'unexpected-route'
      );
      verified(
        !Object.keys(headers).some((key) =>
          /authorization|cookie|api-key/i.test(key)
        ),
        'unexpected-provider-credentials'
      );
      verified(armed, 'relay-request-before-submit');
      if (method === 'OPTIONS') return 'preflight';
      verified(method === 'POST' && !cancelled, 'unexpected-method-or-state');
      verified(
        typeof body === 'string' && body.length <= 512_000,
        'unexpected-body-size'
      );
      let p;
      try {
        p = JSON.parse(body);
      } catch {
        throw new Error('invalid-json');
      }
      verified(
        jsonField(p?.client_public_key) && jsonField(p?.request_id),
        'missing-request-id'
      );
      if (url.pathname === select) {
        verified(
          !selection &&
            exactKeys(p, selectionKeys) &&
            p.model === target.model &&
            jsonField(p.cancel_token) &&
            jsonField(p.context_tier),
          'unexpected-selection'
        );
        selection = true;
        ({
          request_id: id,
          client_public_key: publicKey,
          cancel_token: cancelProof,
        } = p);
        return 'selection';
      }
      verified(
        id === p.request_id && publicKey === p.client_public_key,
        'request-id-mismatch'
      );
      if (url.pathname === dispatch) {
        verified(
          !dispatched &&
            exactKeys(p, dispatchKeys) &&
            p.requested_model === target.model &&
            jsonField(p.requested_context_tier) &&
            jsonField(p.server_public_key) &&
            p.cancel_token === cancelProof &&
            jsonField(p.reservation_token) &&
            Number.isFinite(p.request_deadline_epoch) &&
            p.request_deadline_epoch > 0 &&
            p.protocol === 'tokenplace_api_v1_relay_e2ee' &&
            p.version === 1 &&
            base64(p.ciphertext) &&
            base64(p.cipherkey) &&
            base64(p.iv) &&
            Buffer.from(p.iv, 'base64').length === 16,
          'unexpected-dispatch'
        );
        dispatched = true;
        return 'dispatch';
      }
      if (url.pathname === cancel) {
        verified(
          !completion &&
            exactKeys(p, cancelKeys) &&
            p.cancel_token === cancelProof,
          'unexpected-cancel'
        );
        cancelled = true;
        return 'cancel';
      }
      verified(
        dispatched &&
          jsonField(p.retrieval_credential) &&
          (!retrievalProof || p.retrieval_credential === retrievalProof),
        'unexpected-retrieval'
      );
      retrievalProof ??= p.retrieval_credential;
      if (jsonField(p.acknowledgement_token)) {
        verified(
          completion &&
            !ack &&
            exactKeys(p, [...retrieveKeys, 'acknowledgement_token']),
          'unexpected-acknowledgement'
        );
        ack = true;
        return 'acknowledgement';
      }
      verified(
        !completion &&
          exactKeys(p, retrieveKeys) &&
          ++polls <= maxRetrievalPolls,
        'unexpected-retrieval-count'
      );
      return 'retrieve';
    },
    observe(operation, status) {
      if (operation === 'retrieve' && status === 200) completion = true;
    },
    completed() {
      return selection && dispatched && completion && !cancelled;
    },
  };
}
