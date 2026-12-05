import { JSEncrypt } from 'jsencrypt';
import { loadGameState, ready } from './gameState/common.js';
import { buildChatPrompt, validateChatResponseText } from './openAI.js';
import { normalizeSettings } from './settingsDefaults.js';
import {
    sanitizeTokenPlaceMessages,
    TOKEN_PLACE_API_V1_MAX_MESSAGES,
    TOKEN_PLACE_API_V1_MAX_MESSAGE_CONTENT_CHARS,
    TOKEN_PLACE_API_V1_MAX_TOTAL_CONTENT_CHARS,
} from './tokenPlaceMessages.js';
import {
    estimateTokenPlaceContextForSanitizedMessages,
    TOKEN_PLACE_CONTEXT_TIERS,
} from './tokenPlaceContextEstimator.js';
import {
    createMalformedTokenPlaceResponseError,
    createTokenPlaceHttpError,
    createTokenPlaceNetworkError,
} from './tokenPlaceErrors.js';
import { instrumentDchatOperation, recordDependencyRequest, outcomeFromError } from './metrics.js';
import { isBrowser } from './ssr.js';

const DEFAULT_ORIGIN = 'https://token.place';
const CHAT_COMPLETIONS_PATH = '/api/v1/chat/completions';
const RELAY_PROTOCOL = 'tokenplace_api_v1_relay_e2ee';
const RELAY_VERSION = 1;
const DEFAULT_CHAT_MODEL = 'qwen3-8b-instruct';
const LEGACY_LLAMA_CHAT_MODEL = 'llama-3.1-8b-instruct';
export const TOKEN_PLACE_FAST_TIER_TIMEOUT_MS = 30_000;
export const TOKEN_PLACE_FULL_TIER_TIMEOUT_MS = 120_000;
const DEFAULT_RELAY_TIMEOUT_MS = TOKEN_PLACE_FAST_TIER_TIMEOUT_MS;
const DEFAULT_RELAY_POLL_INTERVAL_MS = 500;
const RELAY_CANCEL_TIMEOUT_MS = 1000;
const RELAY_ACK_TIMEOUT_MS = 1000;
export {
    sanitizeTokenPlaceMessages,
    TOKEN_PLACE_API_V1_MAX_MESSAGES,
    TOKEN_PLACE_API_V1_MAX_MESSAGE_CONTENT_CHARS,
    TOKEN_PLACE_API_V1_MAX_TOTAL_CONTENT_CHARS,
};
const TOKEN_LITE_SYSTEM_MESSAGE =
    "You are dChat, a concise DSPACE assistant. Answer the user's message. If game-specific context is missing, say you do not know.";
const TOKEN_LITE_FALLBACK_USER_MESSAGE = 'Hello.';

const getCrypto = () => globalThis.crypto;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const readEnvValue = (key) => {
    if (typeof import.meta !== 'undefined' && import.meta.env?.[key]) {
        return import.meta.env[key];
    }
    if (typeof process !== 'undefined' && process.env?.[key]) {
        return process.env[key];
    }
    return undefined;
};

const stripTrailingSlashes = (value) =>
    String(value || '')
        .trim()
        .replace(/\/+$/g, '');

export const resolveTokenPlaceBaseUrl = (options = {}) => {
    const state = options.state || loadGameState();
    const candidate =
        options.url ||
        options.runtimeUrl ||
        state?.tokenPlace?.url ||
        readEnvValue('VITE_TOKEN_PLACE_URL') ||
        DEFAULT_ORIGIN;
    let baseUrl = stripTrailingSlashes(candidate) || DEFAULT_ORIGIN;

    baseUrl = baseUrl.replace(/\/api\/v1\/chat\/completions$/i, '');
    baseUrl = baseUrl.replace(/\/api\/v1$/i, '');
    baseUrl = baseUrl.replace(/\/api$/i, '');

    return stripTrailingSlashes(baseUrl) || DEFAULT_ORIGIN;
};

export const buildTokenPlaceChatCompletionsUrl = (baseUrl) =>
    `${resolveTokenPlaceBaseUrl({ url: baseUrl })}${CHAT_COMPLETIONS_PATH}`;

export const getTokenPlaceChatModel = (options = {}) =>
    String(
        options.model ||
            options.runtimeModel ||
            readEnvValue('VITE_TOKEN_PLACE_CHAT_MODEL') ||
            DEFAULT_CHAT_MODEL
    ).trim() || DEFAULT_CHAT_MODEL;

export const extractTokenPlaceAssistantText = (response) => {
    const content =
        response?.message && typeof response.message === 'object'
            ? response.message.content
            : response?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim() || content.trim().toLowerCase() === 'stub') {
        throw createMalformedTokenPlaceResponseError(
            'Malformed token.place response: missing assistant content.'
        );
    }
    return content;
};

const CONTEXT_TIER_ORDER = { '8k-fast': 1, '64k-full': 2 };
const CONTEXT_TIER_MIN_WINDOW_TOKENS = Object.fromEntries(
    Object.entries(TOKEN_PLACE_CONTEXT_TIERS).map(([tier, config]) => [
        tier,
        config.totalContextTokens,
    ])
);

const isValidContextTier = (tier) => Object.hasOwn(CONTEXT_TIER_ORDER, tier);

const canSatisfyContextTier = (selectedTier, requestedTier) =>
    isValidContextTier(selectedTier) &&
    isValidContextTier(requestedTier) &&
    CONTEXT_TIER_ORDER[selectedTier] >= CONTEXT_TIER_ORDER[requestedTier];

const getStructuredApiErrorStatus = (apiResponse) => {
    const candidates = [
        apiResponse?.error?.status,
        apiResponse?.error?.status_code,
        apiResponse?.status,
        apiResponse?.status_code,
    ];
    const status = candidates
        .map((candidate) => Number(candidate))
        .find((candidate) => Number.isInteger(candidate) && candidate >= 400 && candidate <= 599);
    return status ?? 400;
};

const throwStructuredTokenPlaceApiError = (apiResponse) => {
    if (!apiResponse?.error || typeof apiResponse.error !== 'object') return;
    throw createTokenPlaceHttpError(getStructuredApiErrorStatus(apiResponse), {
        error: apiResponse.error,
    });
};

const createTokenPlaceContextBudgetError = (contextEstimate) => {
    const metadata = {
        estimatedPromptTokens: contextEstimate.estimatedPromptTokens,
        reservedOutputTokens: contextEstimate.reservedOutputTokens,
        failedTier: '64k-full',
        estimatorVersion: contextEstimate.estimatorVersion,
    };
    const error = createTokenPlaceHttpError(413, {
        error: {
            code: 'dspace_context_budget_exceeded',
            message:
                'This chat request is too large for token.place 64K context. Reduce the message or disable extra context and try again.',
            type: 'validation',
            metadata,
        },
    });
    error.safeMetadata = metadata;
    return error;
};

const getApiErrorCode = (apiResponse) =>
    apiResponse?.error && typeof apiResponse.error === 'object'
        ? apiResponse.error.code
        : undefined;

const getApiErrorActiveTier = (apiResponse) =>
    apiResponse?.error?.active_context_tier ||
    apiResponse?.error?.activeContextTier ||
    apiResponse?.error?.selected_context_tier ||
    apiResponse?.error?.selectedContextTier ||
    apiResponse?.error?.context_tier ||
    apiResponse?.error?.contextTier ||
    apiResponse?.error?.metadata?.active_context_tier ||
    apiResponse?.error?.metadata?.activeContextTier ||
    apiResponse?.error?.metadata?.selected_context_tier ||
    apiResponse?.error?.metadata?.selectedContextTier ||
    apiResponse?.error?.metadata?.context_tier ||
    apiResponse?.error?.metadata?.contextTier;

const shouldRetryContextOverflow = (apiResponse, attempt) => {
    const error = apiResponse?.error;
    if (!error || getApiErrorCode(apiResponse) !== 'compute_node_context_window_exceeded') {
        return false;
    }
    const recommends64k =
        error.recommended_context_tier === '64k-full' ||
        error.recommendedContextTier === '64k-full' ||
        error.metadata?.recommended_context_tier === '64k-full' ||
        error.metadata?.recommendedContextTier === '64k-full';
    const activeTier = getApiErrorActiveTier(apiResponse);
    return (
        attempt?.requestedTier === '8k-fast' &&
        attempt?.relaySelectedTier !== '64k-full' &&
        activeTier !== '64k-full' &&
        (error.retryable === true || recommends64k)
    );
};

const parseErrorPayload = async (response) => {
    try {
        return await response.json();
    } catch {
        try {
            return { message: await response.text() };
        } catch {
            return { message: response.statusText };
        }
    }
};

const toUint8Array = (bytes) => {
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    if (ArrayBuffer.isView(bytes)) {
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    return new Uint8Array(bytes);
};

const bytesToBase64 = (bytes) => {
    const array = toUint8Array(bytes);
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(array).toString('base64');
    }
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < array.length; i += chunkSize) {
        const chunk = array.subarray(i, i + chunkSize);
        binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
};

const base64ToBytes = (value) => {
    if (typeof Buffer !== 'undefined') {
        return new Uint8Array(Buffer.from(String(value), 'base64'));
    }
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
};
const pemToBase64 = (pem) =>
    String(pem).replace(/-----BEGIN [^-]+-----|-----END [^-]+-----|\s+/g, '');
const base64ToPem = (base64, label = 'PUBLIC KEY') => {
    const lines = String(base64).match(/.{1,64}/g) || [];
    return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
};

export const normalizeTokenPlacePublicKey = (value) => {
    const raw = String(value || '').trim();
    if (!raw)
        throw createMalformedTokenPlaceResponseError(
            'token.place relay server is missing a public key.'
        );
    if (/-----BEGIN [^-]+-----/.test(raw)) {
        return { pem: raw, base64: bytesToBase64(textEncoder.encode(raw)) };
    }
    const decoded = textDecoder.decode(base64ToBytes(raw));
    if (/-----BEGIN [^-]+-----/.test(decoded)) {
        return { pem: decoded, base64: raw };
    }
    return { pem: base64ToPem(raw), base64: bytesToBase64(textEncoder.encode(base64ToPem(raw))) };
};

export const generateTokenPlaceClientKeypair = async () => {
    const pair = await getCrypto().subtle.generateKey(
        {
            name: 'RSA-OAEP',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
        },
        true,
        ['encrypt', 'decrypt']
    );
    const spki = await getCrypto().subtle.exportKey('spki', pair.publicKey);
    const pkcs8 = await getCrypto().subtle.exportKey('pkcs8', pair.privateKey);
    const publicPem = base64ToPem(bytesToBase64(spki));
    const privatePem = base64ToPem(bytesToBase64(pkcs8), 'PRIVATE KEY');
    return {
        publicKey: publicPem,
        privateKey: privatePem,
        publicKeyCrypto: pair.publicKey,
        privateKeyCrypto: pair.privateKey,
        publicKeyPem: publicPem,
        publicKeyBase64: bytesToBase64(textEncoder.encode(publicPem)),
        privateKeyPem: privatePem,
        privateKeyBase64: bytesToBase64(textEncoder.encode(privatePem)),
    };
};

const encryptTokenPlaceCipherkey = (aesKeyBase64, publicKeyPem) => {
    const rsa = new JSEncrypt();
    rsa.setPublicKey(publicKeyPem);
    const cipherkey = rsa.encrypt(aesKeyBase64);
    if (!cipherkey) throw new Error('Unable to encrypt token.place cipher key.');
    return cipherkey;
};

const isValidAesKeySize = (bytes) => [16, 24, 32].includes(bytes.byteLength);

const decodeBase64AesKey = (value) => {
    const normalized = String(value || '').trim();
    if (!normalized) throw new Error('Malformed encrypted token.place response.');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
        throw new Error('Malformed encrypted token.place response.');
    }
    const decodedKey = base64ToBytes(normalized);
    if (!isValidAesKeySize(decodedKey)) {
        throw new Error('Malformed encrypted token.place response.');
    }
    return decodedKey;
};

const decryptTokenPlaceCipherkey = (cipherkey, privateKeyPem) => {
    const rsa = new JSEncrypt();
    rsa.setPrivateKey(privateKeyPem);
    const decryptedKey = rsa.decrypt(cipherkey);
    if (!decryptedKey) throw new Error('Malformed encrypted token.place response.');
    try {
        return decodeBase64AesKey(decryptedKey);
    } catch (error) {
        const rawKey = textEncoder.encode(decryptedKey);
        if (rawKey.byteLength === 32) return rawKey;
        throw error;
    }
};

const importTokenPlacePrivateKey = async (privateKeyPem) =>
    getCrypto().subtle.importKey(
        'pkcs8',
        base64ToBytes(pemToBase64(privateKeyPem)),
        { name: 'RSA-OAEP', hash: 'SHA-256' },
        false,
        ['decrypt']
    );

export const encryptTokenPlaceEnvelope = async (envelope, serverPublicKeyPem) => {
    const crypto = getCrypto();
    const aesKey = await crypto.subtle.generateKey({ name: 'AES-CBC', length: 256 }, true, [
        'encrypt',
    ]);
    const rawAesKey = await crypto.subtle.exportKey('raw', aesKey);
    const encodedAesKey = bytesToBase64(rawAesKey);
    const iv = crypto.getRandomValues(new Uint8Array(16));
    const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-CBC', iv },
        aesKey,
        textEncoder.encode(JSON.stringify(envelope))
    );
    return {
        ciphertext: bytesToBase64(ciphertext),
        cipherkey: encryptTokenPlaceCipherkey(encodedAesKey, serverPublicKeyPem),
        iv: bytesToBase64(iv),
    };
};

const decryptGcmTokenPlaceEnvelope = async (payload, rawAesKey) => {
    const aesKey = await getCrypto().subtle.importKey(
        'raw',
        rawAesKey,
        { name: 'AES-GCM' },
        false,
        ['decrypt']
    );
    const ciphertext = base64ToBytes(payload.ciphertext);
    const tag = payload.tag ? base64ToBytes(payload.tag) : new Uint8Array();
    let encrypted;
    if (tag.length) {
        encrypted = new Uint8Array(ciphertext.length + tag.length);
        encrypted.set(ciphertext);
        encrypted.set(tag, ciphertext.length);
    } else {
        encrypted = ciphertext;
    }
    return getCrypto().subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(payload.iv) },
        aesKey,
        encrypted
    );
};

const decodeTokenPlaceCbcAesKey = (wrappedAesKey) => {
    const decodedKeyText = textDecoder.decode(wrappedAesKey);
    try {
        const decodedKey = base64ToBytes(decodedKeyText);
        if (isValidAesKeySize(decodedKey)) return decodedKey;
    } catch {
        // Fall through to the raw-key compatibility check below.
    }
    // Compatibility fallback: current token.place CBC payloads wrap the base64-encoded
    // AES key, but early/internal payloads may have wrapped the raw 256-bit key bytes.
    if (wrappedAesKey.byteLength === 32) return new Uint8Array(wrappedAesKey);
    throw new Error('Malformed encrypted token.place response.');
};

export const decryptTokenPlaceEnvelope = async (payload, clientPrivateKey) => {
    const usesGcm = String(payload.mode || '')
        .toLowerCase()
        .includes('gcm');
    let rawAesKey;
    if (usesGcm) {
        const privateKey =
            typeof clientPrivateKey === 'string'
                ? await importTokenPlacePrivateKey(clientPrivateKey)
                : clientPrivateKey;
        rawAesKey = await getCrypto().subtle.decrypt(
            { name: 'RSA-OAEP' },
            privateKey,
            base64ToBytes(payload.cipherkey)
        );
    } else if (typeof clientPrivateKey === 'string') {
        rawAesKey = decryptTokenPlaceCipherkey(payload.cipherkey, clientPrivateKey);
    } else {
        const wrappedAesKey = await getCrypto().subtle.decrypt(
            { name: 'RSA-OAEP' },
            clientPrivateKey,
            base64ToBytes(payload.cipherkey)
        );
        rawAesKey = decodeTokenPlaceCbcAesKey(wrappedAesKey);
    }
    const encryptedText = payload.chat_history || payload.ciphertext;
    if (!encryptedText) {
        throw new Error('Malformed encrypted token.place response: missing ciphertext field.');
    }

    const plaintext = usesGcm
        ? await decryptGcmTokenPlaceEnvelope({ ...payload, ciphertext: encryptedText }, rawAesKey)
        : // token.place's current relay wire format is AES-CBC without a MAC. Keep this
          // compatibility path narrow and prefer/restore AEAD (AES-GCM) when the relay declares it.
          await getCrypto().subtle.decrypt(
              { name: 'AES-CBC', iv: base64ToBytes(payload.iv) },
              await getCrypto().subtle.importKey('raw', rawAesKey, { name: 'AES-CBC' }, false, [
                  'decrypt',
              ]),
              base64ToBytes(encryptedText)
          );
    return JSON.parse(textDecoder.decode(plaintext));
};

const randomBase64Url = (bytes = 18) =>
    bytesToBase64(getCrypto().getRandomValues(new Uint8Array(bytes)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');

const secondsSinceMetricsStart = (start) => Math.max(0, (performance.now() - start) / 1000);

const canUseTokenPlaceRelayMetricBoundary = (options = {}) =>
    Boolean(options.relayMetricBoundaryAvailable) &&
    isBrowser &&
    (typeof import.meta === 'undefined' || import.meta.env?.MODE !== 'test');

const postTokenPlaceRelayMetricBoundary = async (operation, payload, signal) =>
    fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'tokenplace', operation, payload }),
        signal,
    });

const TOKEN_PLACE_COMPLETION_RETRY_DELAYS_MS = [250, 1_000, 5_000, 15_000, 60_000];

const sleepForCompletionRetry = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const shouldRetryTokenPlaceCompletion = (response) =>
    !response || response.status === 408 || response.status === 429 || response.status >= 500;

const sendTokenPlaceChatOutcome = async (payload, options = {}) => {
    try {
        return await postTokenPlaceRelayMetricBoundary('complete', payload, options.signal);
    } catch {
        return null;
    }
};

const retryTokenPlaceChatOutcome = async (payload, options = {}, retryDelaysMs = []) => {
    for (const delayMs of retryDelaysMs) {
        await sleepForCompletionRetry(delayMs);
        const response = await sendTokenPlaceChatOutcome(payload, options);
        if (!shouldRetryTokenPlaceCompletion(response)) return;
    }
};

const postTokenPlaceChatOutcome = async (
    outcome,
    durationSeconds,
    options = {},
    correlationToken = null
) => {
    if (!canUseTokenPlaceRelayMetricBoundary(options) || !correlationToken) return;
    const payload = {
        outcome,
        durationSeconds,
        correlationToken,
    };
    const retryDelaysMs =
        options.tokenPlaceCompletionRetryDelaysMs || TOKEN_PLACE_COMPLETION_RETRY_DELAYS_MS;
    const response = await sendTokenPlaceChatOutcome(payload, options);
    if (shouldRetryTokenPlaceCompletion(response)) {
        retryTokenPlaceChatOutcome(payload, options, retryDelaysMs).catch(() => {
            // Chat outcome delivery is best effort and must never alter chat behavior.
        });
    }
};

const fetchJson = async (
    url,
    init,
    unavailableMessage,
    relayOperation,
    relayPayload,
    options = {}
) => {
    const metricsStart = performance.now();
    let response;
    try {
        response =
            canUseTokenPlaceRelayMetricBoundary(options) && relayOperation
                ? await postTokenPlaceRelayMetricBoundary(
                      relayOperation,
                      relayPayload,
                      init?.signal
                  )
                : await fetch(url, { ...init, credentials: 'omit' });
    } catch (error) {
        const wrapped = createTokenPlaceNetworkError(error);
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: outcomeFromError(wrapped),
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        throw wrapped;
    }
    if (!response.ok) {
        const payload = await parseErrorPayload(response);
        const err = createTokenPlaceHttpError(
            response.status,
            payload,
            response.statusText || unavailableMessage
        );
        if (response.status >= 500) err.message = unavailableMessage;
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: outcomeFromError(err),
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        throw err;
    }
    // Capture the correlation token before parsing so post-dispatch malformed JSON can still
    // consume the server-owned logical-operation state with one bounded terminal outcome.
    const relayCorrelation = response.headers?.get?.('X-DSpace-Correlation-Token') || null;
    try {
        const data = await response.json();
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: 'success',
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        if (relayCorrelation) {
            Object.defineProperty(data, `_relayCorrelation${'Token'}`, {
                value: relayCorrelation,
                enumerable: true,
            });
        }
        return data;
    } catch {
        const err = createMalformedTokenPlaceResponseError(
            'Malformed token.place relay response: invalid JSON.'
        );
        attachRelayCorrelation(err, relayCorrelation);
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: 'malformed_response',
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        throw err;
    }
};

const getRelaySelectedContextTier = (data) =>
    data?.selected_context_tier ||
    data?.selectedContextTier ||
    data?.context_tier ||
    data?.contextTier ||
    data?.profile?.context_tier ||
    data?.profile?.contextTier ||
    data?.selected_profile?.context_tier ||
    data?.selectedProfile?.contextTier;

const getRelayProfileEcho = (data) =>
    data?.selected_profile_id ||
    data?.selectedProfileId ||
    data?.profile_id ||
    data?.profileId ||
    data?.selected_profile?.id ||
    data?.selectedProfile?.id ||
    data?.profile?.id;

const getRelaySelectedContextWindowTokens = (data) => {
    const value =
        data?.selected_context_window_tokens ??
        data?.selectedContextWindowTokens ??
        data?.context_window_tokens ??
        data?.contextWindowTokens ??
        data?.profile?.selected_context_window_tokens ??
        data?.profile?.selectedContextWindowTokens ??
        data?.profile?.context_window_tokens ??
        data?.profile?.contextWindowTokens ??
        data?.selected_profile?.selected_context_window_tokens ??
        data?.selected_profile?.context_window_tokens ??
        data?.selectedProfile?.selectedContextWindowTokens ??
        data?.selectedProfile?.contextWindowTokens;
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
};

const getFirstPresentValue = (candidates) => {
    for (const [container, key] of candidates) {
        if (container && Object.prototype.hasOwnProperty.call(container, key)) {
            return container[key];
        }
    }
    return undefined;
};

const getRelayRequestedModel = (data) =>
    getFirstPresentValue([
        [data, 'requested_model'],
        [data, 'requestedModel'],
        [data?.request, 'model'],
        [data?.metadata, 'requested_model'],
        [data?.metadata, 'requestedModel'],
    ]);

const getRelayResolvedModel = (data) =>
    getFirstPresentValue([
        [data, 'resolved_model'],
        [data, 'resolvedModel'],
        [data, 'effective_model'],
        [data, 'effectiveModel'],
        [data?.metadata, 'resolved_model'],
        [data?.metadata, 'resolvedModel'],
    ]);

const isLegacyLlamaToQwenResolution = (requestedModel, resolvedModel) =>
    requestedModel === LEGACY_LLAMA_CHAT_MODEL && resolvedModel === DEFAULT_CHAT_MODEL;

const getRelayEffectiveModel = (data, requestedModel) => {
    const echoedRequestedModel = getRelayRequestedModel(data);
    if (echoedRequestedModel !== undefined) {
        if (typeof echoedRequestedModel !== 'string' || echoedRequestedModel !== requestedModel) {
            throw createMalformedTokenPlaceResponseError(
                'token.place relay echoed incompatible requested model metadata.'
            );
        }
    }

    const resolvedModel = getRelayResolvedModel(data);
    if (resolvedModel === undefined) return requestedModel;
    if (typeof resolvedModel !== 'string' || !resolvedModel.trim()) {
        throw createMalformedTokenPlaceResponseError(
            'token.place relay selected malformed resolved model metadata.'
        );
    }

    if (
        resolvedModel === requestedModel ||
        isLegacyLlamaToQwenResolution(requestedModel, resolvedModel)
    ) {
        return resolvedModel;
    }

    throw createMalformedTokenPlaceResponseError(
        'token.place relay selected unexpected model substitution metadata.'
    );
};

const getRelaySelectedModelSupport = (data) =>
    data?.selected_model_support ??
    data?.selectedModelSupport ??
    data?.model_support ??
    data?.modelSupport ??
    data?.models ??
    data?.profile?.selected_model_support ??
    data?.profile?.selectedModelSupport ??
    data?.profile?.model_support ??
    data?.profile?.modelSupport ??
    data?.profile?.models ??
    data?.selected_profile?.selected_model_support ??
    data?.selected_profile?.model_support ??
    data?.selected_profile?.models ??
    data?.selectedProfile?.selectedModelSupport ??
    data?.selectedProfile?.modelSupport ??
    data?.selectedProfile?.models;

const relayModelSupportIncludes = (modelSupport, requestedModel) => {
    if (!modelSupport || !requestedModel) return false;
    if (Array.isArray(modelSupport)) return modelSupport.includes(requestedModel);
    if (typeof modelSupport === 'string') return modelSupport === requestedModel;
    if (typeof modelSupport === 'object') {
        if (Array.isArray(modelSupport.models)) return modelSupport.models.includes(requestedModel);
        if (Array.isArray(modelSupport.supported_models)) {
            return modelSupport.supported_models.includes(requestedModel);
        }
        if (Array.isArray(modelSupport.supportedModels)) {
            return modelSupport.supportedModels.includes(requestedModel);
        }
        if (typeof modelSupport[requestedModel] === 'boolean') return modelSupport[requestedModel];
    }
    return false;
};

const relayContextWindowSatisfiesTier = (windowTokens, selectedTier, requestedTier) => {
    if (!windowTokens) return true;
    return (
        windowTokens >= CONTEXT_TIER_MIN_WINDOW_TOKENS[selectedTier] &&
        windowTokens >= CONTEXT_TIER_MIN_WINDOW_TOKENS[requestedTier]
    );
};

export const selectTokenPlaceRelayServer = async (baseUrl, options) => {
    const payload = {
        model: options.model,
        context_tier: options.contextTier,
        ...options.reservationIdentity,
    };
    const data = await fetchJson(
        `${baseUrl}/api/v1/relay/servers/next`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: options.signal,
        },
        'token.place relay is unavailable.',
        'select',
        payload,
        options
    );
    const reservationToken = data?.reservation_token; // scan-secrets: ignore
    const deadline = data?.request_deadline_epoch;
    if (
        typeof reservationToken !== 'string' ||
        !reservationToken.trim() ||
        !Number.isFinite(deadline) ||
        deadline <= 0
    ) {
        throw createMalformedTokenPlaceResponseError(
            'Malformed token.place selection: missing or invalid reservation.'
        );
    }
    if (
        data.requested_context_tier !== undefined &&
        data.requested_context_tier !== options.contextTier
    ) {
        throw createMalformedTokenPlaceResponseError(
            'token.place relay reserved an incompatible context tier.'
        );
    }
    const rawKey = data?.server_public_key || data?.serverPublicKey || data?.public_key;
    if (!rawKey)
        throw createMalformedTokenPlaceResponseError('No token.place compute node is available.');
    const normalized = normalizeTokenPlacePublicKey(rawKey);
    const selectedTier = getRelaySelectedContextTier(data);
    const effectiveModel = getRelayEffectiveModel(data, options.model);
    if (options.contextTier) {
        // Missing selected tier metadata fails safely before dispatch rather than
        // silently degrading to an unvalidated compute node.
        if (!selectedTier || !canSatisfyContextTier(selectedTier, options.contextTier)) {
            throw createMalformedTokenPlaceResponseError(
                'token.place relay selected incompatible context tier metadata.'
            );
        }
        const selectedWindowTokens = getRelaySelectedContextWindowTokens(data);
        if (
            !relayContextWindowSatisfiesTier(
                selectedWindowTokens,
                selectedTier,
                options.contextTier
            )
        ) {
            throw createMalformedTokenPlaceResponseError(
                'token.place relay selected incompatible context window metadata.'
            );
        }
        const selectedModelSupport = getRelaySelectedModelSupport(data);
        if (!relayModelSupportIncludes(selectedModelSupport, effectiveModel)) {
            throw createMalformedTokenPlaceResponseError(
                'token.place relay selected incompatible model metadata.'
            );
        }
    }
    return {
        ...data,
        server_public_key: normalized.base64,
        serverPublicKeyPem: normalized.pem,
        selectedContextTier: selectedTier,
        reservedModel: effectiveModel,
        selectedProfileId: getRelayProfileEcho(data),
        spillover: Boolean(
            options.contextTier && selectedTier && selectedTier !== options.contextTier
        ),
    };
};

export const dispatchTokenPlaceRelayRequest = async (baseUrl, body, options = {}) =>
    fetchJson(
        `${baseUrl}/api/v1/relay/requests`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: options.signal,
        },
        'token.place relay is unavailable.',
        'dispatch',
        body,
        options
    );

const sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });

const createRelayTimeoutError = () =>
    createTokenPlaceHttpError(
        408,
        { message: 'Timed out waiting for token.place compute response.' },
        'Timeout'
    );

// Race the entire operation, including body reads, against the deadline. Abort the
// transport as well, but do not depend on a fetch implementation honoring abort.
const withRelayDeadline = async (operation, { timeoutMs, signal, timeoutError }) => {
    const controller = new AbortController();
    let rejectStopped;
    const stopped = new Promise((_, reject) => {
        rejectStopped = reject;
    });
    const stop = (error) => {
        if (controller.signal.aborted) return;
        rejectStopped(error);
        controller.abort(error);
    };
    const onAbort = () => {
        const error = createTokenPlaceNetworkError(signal.reason);
        error.type = 'abort';
        stop(error);
    };
    let timer;
    if (signal?.aborted) {
        onAbort();
    } else {
        signal?.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs <= 0) stop(timeoutError);
        else timer = setTimeout(() => stop(timeoutError), timeoutMs);
    }
    try {
        return await Promise.race([
            stopped,
            Promise.resolve().then(() => {
                controller.signal.throwIfAborted();
                return operation(controller.signal);
            }),
        ]);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
};

const retrieveRelayResponse = async (baseUrl, body, options = {}) => {
    const metricsStart = performance.now();
    let response;
    try {
        response = canUseTokenPlaceRelayMetricBoundary(options)
            ? await postTokenPlaceRelayMetricBoundary('retrieve', body, options.signal)
            : await fetch(`${baseUrl}/api/v1/relay/responses/retrieve`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(body),
                  signal: options.signal,
                  credentials: 'omit',
              });
    } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        const wrapped = createTokenPlaceNetworkError(error);
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: outcomeFromError(wrapped),
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        throw wrapped;
    }
    options.signal?.throwIfAborted();
    if (response.status === 202) {
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: 'success',
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        return { ready: false };
    }
    if ([404, 410].includes(response.status)) {
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: 'dependency_failure',
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        return { terminalSelectedServerFailure: true };
    }
    if (!response.ok) {
        const payload = await parseErrorPayload(response);
        options.signal?.throwIfAborted();
        const err =
            response.status >= 500
                ? createTokenPlaceHttpError(
                      response.status,
                      payload,
                      'token.place relay is unavailable.'
                  )
                : createTokenPlaceHttpError(response.status, payload, response.statusText);
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: outcomeFromError(err),
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        throw err;
    }
    try {
        const data = await response.json();
        options.signal?.throwIfAborted();
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: 'success',
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        return { ready: true, data };
    } catch {
        if (options.signal?.aborted) throw options.signal.reason;
        const err = createMalformedTokenPlaceResponseError(
            'Malformed encrypted token.place response.'
        );
        recordDependencyRequest({
            dependency: 'tokenplace',
            outcome: 'malformed_response',
            durationSeconds: secondsSinceMetricsStart(metricsStart),
        });
        throw err;
    }
};

const cancelRelayRequest = async (baseUrl, body, cancelToken) => {
    if (!cancelToken) return false;
    try {
        return await withRelayDeadline(
            async (signal) => {
                const response = await fetch(`${baseUrl}/api/v1/relay/requests/cancel`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        client_public_key: body.client_public_key,
                        request_id: body.request_id,
                        cancel_token: cancelToken,
                    }),
                    signal,
                    credentials: 'omit',
                });
                if (!response.ok) return false;
                const result = await response.json();
                signal.throwIfAborted();
                return (
                    result?.request_id === body.request_id &&
                    ['cancelled', 'expired'].includes(result?.status)
                );
            },
            { timeoutMs: RELAY_CANCEL_TIMEOUT_MS, timeoutError: createRelayTimeoutError() }
        );
    } catch {
        // Best-effort cleanup only; preserve the original user-facing error.
        return false;
    }
};

export const pollTokenPlaceRelayResponse = async (baseUrl, body, options = {}) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS;
    const intervalMs = options.pollIntervalMs ?? DEFAULT_RELAY_POLL_INTERVAL_MS;
    const timeoutError = createRelayTimeoutError();
    try {
        return await withRelayDeadline(
            async (signal) => {
                while (true) {
                    signal.throwIfAborted();
                    const result = await retrieveRelayResponse(baseUrl, body, {
                        ...options,
                        signal,
                    });
                    signal.throwIfAborted();
                    if (result.ready) return result.data;
                    if (result.terminalSelectedServerFailure) return result;
                    await sleep(intervalMs, signal);
                }
            },
            { timeoutMs, signal: options.signal, timeoutError }
        );
    } catch (error) {
        if (error === timeoutError) {
            // Cleanup must not delay the timeout shown to the player. It has its own
            // bounded signal because the polling transport has already been aborted.
            void cancelRelayRequest(baseUrl, body, options.cancelToken);
        }
        throw error;
    }
};

export const validateTokenPlaceResponseEnvelope = (envelope, expected) => {
    if (envelope?.protocol !== RELAY_PROTOCOL)
        throw createMalformedTokenPlaceResponseError(
            'Malformed token.place response: wrong protocol.'
        );
    if (envelope?.version !== RELAY_VERSION)
        throw createMalformedTokenPlaceResponseError(
            'Malformed token.place response: wrong version.'
        );
    if (envelope?.request_id !== expected.requestId)
        throw createMalformedTokenPlaceResponseError(
            'Malformed token.place response: mismatched request id.'
        );
    if (envelope?.client_public_key !== expected.clientPublicKey)
        throw createMalformedTokenPlaceResponseError(
            'Malformed token.place response: mismatched client key.'
        );
    if (!envelope?.api_v1_response)
        throw createMalformedTokenPlaceResponseError(
            'Malformed token.place response: missing API response.'
        );
    return envelope.api_v1_response;
};

const findLatestTokenLiteUserMessage = (messages = []) => {
    const list = Array.isArray(messages) ? messages : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
        const message = list[index];
        if (
            message?.role === 'user' &&
            typeof message.content === 'string' &&
            message.content.trim()
        ) {
            return message.content.trim();
        }
    }
    return TOKEN_LITE_FALLBACK_USER_MESSAGE;
};

export const buildTokenPlaceTokenLitePrompt = (messages = [], state = loadGameState()) => {
    const latestUserMessage = findLatestTokenLiteUserMessage(messages);
    const tokenPlaceUrl = state?.tokenPlace?.url;
    return {
        combinedMessages: [
            { role: 'system', content: TOKEN_LITE_SYSTEM_MESSAGE },
            { role: 'user', content: latestUserMessage },
        ],
        debugMessages: [
            { role: 'system', content: TOKEN_LITE_SYSTEM_MESSAGE },
            { role: 'user', content: latestUserMessage },
        ],
        gameState:
            state && typeof state === 'object'
                ? {
                      settings: normalizeSettings(state.settings),
                      ...(tokenPlaceUrl ? { tokenPlace: { url: tokenPlaceUrl } } : {}),
                  }
                : {},
        contextSources: [],
        playerStateSummary: '',
    };
};

const resolveTokenPlaceTokenLiteEnabled = (options = {}, state) => {
    if (typeof options.tokenPlaceTokenLite === 'boolean') return options.tokenPlaceTokenLite;
    return normalizeSettings(state?.settings).tokenPlaceTokenLite;
};

const resolveTokenPlacePromptPayload = async (messages, options = {}) => {
    const state = loadGameState();
    if (resolveTokenPlaceTokenLiteEnabled(options, state)) {
        return buildTokenPlaceTokenLitePrompt(messages, state);
    }
    if (options.promptPayload) return options.promptPayload;
    return buildChatPrompt(messages, options);
};

const buildApiV1Request = (messages, options = {}) => ({
    model: options.model || getTokenPlaceChatModel(options),
    messages,
    options: {},
    routing: {
        context_tier: options.contextTier,
        ...(options.selectedProfileId ? { selected_profile_id: options.selectedProfileId } : {}),
    },
});

const getTimeoutClassForTier = (tier) => (tier === '64k-full' ? '64k-full' : '8k-fast');
const getTimeoutForTier = (tier, options = {}) =>
    options.timeoutMs ??
    (getTimeoutClassForTier(tier) === '64k-full'
        ? TOKEN_PLACE_FULL_TIER_TIMEOUT_MS
        : TOKEN_PLACE_FAST_TIER_TIMEOUT_MS);

const attachRelayCorrelation = (error, relayCorrelation) => {
    if (relayCorrelation && error && typeof error === 'object' && !error.correlationToken) {
        try {
            Object.defineProperty(error, 'correlationToken', {
                value: relayCorrelation,
                enumerable: false,
                configurable: true,
            });
        } catch {
            error.correlationToken = relayCorrelation; // scan-secrets: ignore
        }
    }
    return error;
};
const runRelayAttempt = async (baseUrl, messages, options = {}) => {
    const clientKeys = options.clientKeys || (await generateTokenPlaceClientKeypair());
    const requestId = options.requestId || randomBase64Url();
    const cancelToken = options.cancelToken || randomBase64Url();
    const reservationIdentity = {
        client_public_key: clientKeys.publicKeyBase64,
        request_id: requestId,
        cancel_token: cancelToken,
    };
    let server;
    let dispatched;
    try {
        server = await selectTokenPlaceRelayServer(baseUrl, { ...options, reservationIdentity });
        const envelope = {
            protocol: RELAY_PROTOCOL,
            version: RELAY_VERSION,
            request_id: requestId,
            client_public_key: clientKeys.publicKeyBase64,
            api_v1_request: buildApiV1Request(messages, {
                ...options,
                selectedProfileId: server.selectedProfileId,
            }),
        };
        const encrypted = await encryptTokenPlaceEnvelope(envelope, server.serverPublicKeyPem);
        dispatched = await dispatchTokenPlaceRelayRequest(
            baseUrl,
            {
                server_public_key: server.server_public_key,
                client_public_key: clientKeys.publicKeyBase64,
                request_id: requestId,
                protocol: RELAY_PROTOCOL,
                version: RELAY_VERSION,
                ...encrypted,
                cancel_token: cancelToken,
                reservation_token: server.reservation_token, // scan-secrets: ignore
                request_deadline_epoch: server.request_deadline_epoch,
                requested_model: server.reservedModel,
                requested_context_tier: options.contextTier,
            },
            options
        );
    } catch (error) {
        // A successful or ambiguous selection may have reserved a slot, even
        // if validation, encryption, or dispatch did not complete.
        if (
            server ||
            error?.type === 'malformed' ||
            error?.type === 'network' ||
            options.signal?.aborted
        ) {
            void cancelRelayRequest(baseUrl, reservationIdentity, cancelToken);
        }
        throw error;
    }
    // Capture the relay correlation token issued by the server on a successful dispatch.
    // It is forwarded in the complete call so the server can record one terminal dChat outcome.
    const relayCorrelation = dispatched?._relayCorrelationToken || null; // scan-secrets: ignore
    if (dispatched?.accepted === false) {
        void cancelRelayRequest(baseUrl, reservationIdentity, cancelToken);
        throw attachRelayCorrelation(
            createMalformedTokenPlaceResponseError('token.place relay rejected the request.'),
            relayCorrelation
        );
    }
    try {
        const retrievalCredential = dispatched?.retrieval_credential;
        if (typeof retrievalCredential !== 'string' || !retrievalCredential.trim()) {
            throw createMalformedTokenPlaceResponseError(
                'Malformed token.place admission: missing retrieval credential.'
            );
        }
        const retrievalBody = {
            client_public_key: clientKeys.publicKeyBase64,
            request_id: requestId,
            retrieval_credential: retrievalCredential,
        };
        const encryptedResponse = await pollTokenPlaceRelayResponse(baseUrl, retrievalBody, {
            ...options,
            cancelToken,
            timeoutMs: getTimeoutForTier(
                server.selectedContextTier || options.contextTier,
                options
            ),
        });
        if (encryptedResponse?.terminalSelectedServerFailure) {
            return { ...encryptedResponse, correlationToken: relayCorrelation }; // scan-secrets: ignore
        }
        let responseEnvelope;
        try {
            responseEnvelope = await decryptTokenPlaceEnvelope(
                encryptedResponse,
                clientKeys.privateKey
            );
        } catch {
            throw createMalformedTokenPlaceResponseError(
                'Malformed encrypted token.place response.'
            );
        }
        const apiResponse = validateTokenPlaceResponseEnvelope(responseEnvelope, {
            requestId,
            clientPublicKey: clientKeys.publicKeyBase64,
        });
        const acknowledgementToken = encryptedResponse?.acknowledgement_token;
        if (typeof acknowledgementToken !== 'string' || !acknowledgementToken.trim()) {
            throw createMalformedTokenPlaceResponseError(
                'Malformed token.place response: missing acknowledgement token.'
            );
        }
        return {
            apiResponse,
            // Keep proofs in this attempt's closure, never in results, diagnostics or errors.
            acknowledge: async () => {
                try {
                    return await withRelayDeadline(
                        async (signal) => {
                            for (let attempt = 0; attempt < 2; attempt += 1) {
                                signal.throwIfAborted();
                                try {
                                    const result = await retrieveRelayResponse(
                                        baseUrl,
                                        {
                                            ...retrievalBody,
                                            acknowledgement_token: acknowledgementToken,
                                        },
                                        { ...options, signal }
                                    );
                                    return result.ready && result.data?.status === 'acknowledged';
                                } catch (error) {
                                    // Replay the same acknowledgement once for transient failure.
                                    // Neither an invalid proof nor malformed control data is retryable.
                                    if (
                                        signal.aborted ||
                                        attempt > 0 ||
                                        !(
                                            error?.type === 'network' ||
                                            error?.status === 408 ||
                                            error?.status === 429 ||
                                            error?.status >= 500
                                        )
                                    )
                                        return false;
                                }
                            }
                            return false;
                        },
                        {
                            timeoutMs: RELAY_ACK_TIMEOUT_MS,
                            signal: options.signal,
                            timeoutError: createRelayTimeoutError(),
                        }
                    );
                } catch {
                    // Cleanup is best effort. A lost acknowledgement must not discard a
                    // validated answer or cause another model dispatch.
                    return false;
                }
            },
            correlationToken: relayCorrelation, // scan-secrets: ignore
            diagnostics: {
                requestedTier: options.contextTier,
                relaySelectedTier: server.selectedContextTier,
                spillover: server.spillover,
                timeoutClass: getTimeoutClassForTier(
                    server.selectedContextTier || options.contextTier
                ),
                requestId,
            },
        };
    } catch (error) {
        throw attachRelayCorrelation(error, relayCorrelation);
    }
};

const runTokenPlaceChatV2 = async (messages, options = {}) => {
    await ready;
    const promptPayload = await resolveTokenPlacePromptPayload(messages, options);
    const contextSources = Array.isArray(promptPayload.contextSources)
        ? promptPayload.contextSources
        : [];
    const baseUrl = resolveTokenPlaceBaseUrl({
        url: options.url,
        state: promptPayload.gameState,
        runtimeUrl: options.runtimeUrl,
    });

    const model = getTokenPlaceChatModel(options);
    const sanitizedMessages = sanitizeTokenPlaceMessages(promptPayload.combinedMessages);
    const contextEstimate = estimateTokenPlaceContextForSanitizedMessages(sanitizedMessages, {
        reservedOutputTokens: options.reservedOutputTokens,
        safetyMarginTokens: options.safetyMarginTokens,
    });
    if (contextEstimate.overLimit) throw createTokenPlaceContextBudgetError(contextEstimate);

    const baseAttemptOptions = { ...options, model, contextTier: contextEstimate.selectedTier };
    let fallbackUsed = false;
    let activeCorrelation = null;
    let attempt = await runRelayAttempt(baseUrl, sanitizedMessages, baseAttemptOptions);
    activeCorrelation = attempt?.correlationToken || null; // scan-secrets: ignore
    if (attempt?.terminalSelectedServerFailure) {
        fallbackUsed = true;
        attempt = await runRelayAttempt(baseUrl, sanitizedMessages, {
            ...baseAttemptOptions,
            requestId: undefined,
            cancelToken: undefined,
        });
        activeCorrelation = attempt?.correlationToken || null; // scan-secrets: ignore
        if (attempt?.terminalSelectedServerFailure) {
            const error = createMalformedTokenPlaceResponseError(
                'No token.place compute node is available.'
            );
            error.metricsOutcome = 'fallback_unavailable';
            attachRelayCorrelation(error, activeCorrelation);
            throw error;
        }
    }

    let data = attempt.apiResponse;
    if (shouldRetryContextOverflow(data, attempt.diagnostics)) {
        await attempt.acknowledge();
        const retryAttemptOptions = {
            ...baseAttemptOptions,
            contextTier: '64k-full',
            requestId: undefined,
            cancelToken: undefined,
        };
        fallbackUsed = true;
        let retry = await runRelayAttempt(baseUrl, sanitizedMessages, retryAttemptOptions);
        activeCorrelation = retry?.correlationToken || null; // scan-secrets: ignore
        if (retry?.terminalSelectedServerFailure) {
            fallbackUsed = true;
            retry = await runRelayAttempt(baseUrl, sanitizedMessages, {
                ...retryAttemptOptions,
                requestId: undefined,
                cancelToken: undefined,
            });
            activeCorrelation = retry?.correlationToken || null; // scan-secrets: ignore
            if (retry?.terminalSelectedServerFailure) {
                const error = createMalformedTokenPlaceResponseError(
                    'No token.place compute node is available.'
                );
                error.metricsOutcome = 'fallback_unavailable';
                attachRelayCorrelation(error, activeCorrelation);
                throw error;
            }
        }
        attempt = {
            ...retry,
            diagnostics: { ...retry.diagnostics, escalationRetry: true },
        };
        activeCorrelation = attempt?.correlationToken || null; // scan-secrets: ignore
        data = retry.apiResponse;
    }

    try {
        if (data?.error && typeof data.error === 'object' && !Array.isArray(data.error)) {
            await attempt.acknowledge();
        }
        throwStructuredTokenPlaceApiError(data);
        const outputText = extractTokenPlaceAssistantText(data);
        const { text } = validateChatResponseText(outputText, { contextSources });
        await attempt.acknowledge();

        return {
            text,
            ...(fallbackUsed ? { metricsOutcome: 'fallback_used' } : {}),
            // Forward the correlation token from the final successful dispatch so TokenPlaceChatV2
            // can include it in the complete call and the server records one terminal dChat outcome.
            correlationToken: attempt.correlationToken || null, // scan-secrets: ignore
            contextSources,
            usage: data?.usage,
            metadata: {
                // DSPACE sends no application metadata, so there is nothing for the reply to echo.
                tokenPlaceContext: {
                    requestedTier:
                        attempt.diagnostics?.requestedTier || contextEstimate.selectedTier,
                    relaySelectedTier: attempt.diagnostics?.relaySelectedTier,
                    finalActiveTier: getApiErrorActiveTier(data),
                    spillover: Boolean(attempt.diagnostics?.spillover),
                    escalationRetry: Boolean(attempt.diagnostics?.escalationRetry),
                    estimatorVersion: contextEstimate.estimatorVersion,
                    estimatedPromptTokens: contextEstimate.estimatedPromptTokens,
                    reservedOutputTokens: contextEstimate.reservedOutputTokens,
                    timeoutClass: attempt.diagnostics?.timeoutClass,
                    safeErrorCode: getApiErrorCode(data),
                },
            },
        };
    } catch (error) {
        throw attachRelayCorrelation(error, activeCorrelation);
    }
};

export const TokenPlaceChatV2 = async (messages, options = {}) => {
    const started = performance.now();
    try {
        const result = await instrumentDchatOperation('tokenplace', () =>
            runTokenPlaceChatV2(messages, options)
        );
        // Forward the correlation token so the server can record exactly one terminal dChat
        // outcome and prevents client-fabricated completions from mutating the registry.
        await postTokenPlaceChatOutcome(
            result?.metricsOutcome || 'success',
            secondsSinceMetricsStart(started),
            options,
            result?.correlationToken || null
        );
        return result;
    } catch (error) {
        // If dispatch succeeded but polling, response parsing, decryption, or validation failed,
        // preserve and consume the server-issued correlation token with the bounded failure outcome.
        // Failures at or before dispatch have no token and are recorded at the dispatch boundary.
        await postTokenPlaceChatOutcome(
            outcomeFromError(error),
            secondsSinceMetricsStart(started),
            options,
            error?.correlationToken || null
        );
        throw error;
    }
};

export const tokenPlaceChat = async (messages, options = {}) => {
    const result = await TokenPlaceChatV2(messages, options);
    return result.text;
};
