import { constants, publicEncrypt, webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';

import { expect, test, type Page, type Request } from '@playwright/test';

import { npcPersonas } from '../src/data/npcPersonas';

import { clearUserData, waitForHydration } from './test-helpers';

type CapturedRequest = {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
};

// Playwright runs this fixture in Node; the package's CJS export resolves there.
const FixtureRSA = createRequire(import.meta.url)(
    'jsencrypt'
) as typeof import('jsencrypt').JSEncrypt;

const encoder = new TextEncoder();
const bytesToBase64 = (bytes: ArrayBuffer | Uint8Array) =>
    Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64');
const base64ToPem = (base64: string) =>
    `-----BEGIN PUBLIC KEY-----\n${base64.match(/.{1,64}/g)?.join('\n') || ''}\n-----END PUBLIC KEY-----`;

async function generateRelayKeypair() {
    const pair = await webcrypto.subtle.generateKey(
        {
            name: 'RSA-OAEP',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
        },
        true,
        ['encrypt', 'decrypt']
    );
    const spki = await webcrypto.subtle.exportKey('spki', pair.publicKey);
    const publicPem = base64ToPem(bytesToBase64(spki));
    const privateKey = await webcrypto.subtle.exportKey('pkcs8', pair.privateKey);
    const privatePem = base64ToPem(bytesToBase64(privateKey)).replaceAll(
        'PUBLIC KEY',
        'PRIVATE KEY'
    );
    return { publicKeyBase64: bytesToBase64(encoder.encode(publicPem)), privatePem };
}

async function encryptRelayEnvelope(envelope: Record<string, unknown>, publicPem: string) {
    const aesKey = await webcrypto.subtle.generateKey({ name: 'AES-CBC', length: 256 }, true, [
        'encrypt',
    ]);
    const rawAesKey = await webcrypto.subtle.exportKey('raw', aesKey);
    const iv = webcrypto.getRandomValues(new Uint8Array(16));
    const ciphertext = await webcrypto.subtle.encrypt(
        { name: 'AES-CBC', iv },
        aesKey,
        encoder.encode(JSON.stringify(envelope))
    );
    const cipherkey = bytesToBase64(
        publicEncrypt(
            { key: publicPem, padding: constants.RSA_PKCS1_PADDING },
            Buffer.from(bytesToBase64(rawAesKey), 'utf8')
        )
    );
    const encodedCiphertext = bytesToBase64(ciphertext);
    return {
        chat_history: encodedCiphertext,
        ciphertext: encodedCiphertext,
        cipherkey,
        iv: bytesToBase64(iv),
    };
}

async function decryptFixtureRequest(body: Record<string, unknown>, privatePem: string) {
    // The isolated compute fixture owns this disposable key pair; no application-private
    // key is exported by the browser, and neither fixture can reach a provider.
    const rsa = new FixtureRSA();
    rsa.setPrivateKey(privatePem);
    const rawKey = rsa.decrypt(String(body.cipherkey));
    expect(rawKey).not.toBe(false);
    const aesKey = await webcrypto.subtle.importKey(
        'raw',
        Buffer.from(String(rawKey), 'base64'),
        { name: 'AES-CBC' },
        false,
        ['decrypt']
    );
    const plaintext = await webcrypto.subtle.decrypt(
        { name: 'AES-CBC', iv: Buffer.from(String(body.iv), 'base64') },
        aesKey,
        Buffer.from(String(body.ciphertext), 'base64')
    );
    return JSON.parse(new TextDecoder().decode(plaintext)) as {
        protocol: string;
        version: number;
        request_id: string;
        client_public_key: string;
        api_v1_request: {
            messages: { role: string; content: string }[];
            stream?: boolean;
        };
    };
}

const decodeClientPublicPem = (value: string) => Buffer.from(value, 'base64').toString('utf8');

const tokenPlacePayload = (includeMetadata: boolean) => ({
    id: 'chatcmpl-e2e-token-place',
    object: 'chat.completion',
    created: 1780000000,
    model: 'qwen3-8b-instruct',
    choices: [{ message: { role: 'assistant', content: 'token.place assistant reply' } }],
    usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
    ...(includeMetadata ? { metadata: { client: 'dspace', provider: 'token.place' } } : {}),
});

async function routeTokenPlaceSuccess(
    page: Page,
    origin = 'https://token.place',
    serverKeyFormat: 'base64' | 'pem' = 'base64',
    includeMetadata = true
) {
    const requests: CapturedRequest[] = [];
    const serverKey = await generateRelayKeypair();
    await page.route(`${origin}/api/v1/relay/servers/next**`, async (route) => {
        requests.push({
            method: route.request().method(),
            url: route.request().url(),
            headers: await route.request().allHeaders(),
            body: route.request().postDataJSON(),
        });
        const requestedTier = route.request().postDataJSON()?.context_tier || '8k-fast';
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                server_public_key:
                    serverKeyFormat === 'pem'
                        ? decodeClientPublicPem(serverKey.publicKeyBase64)
                        : serverKey.publicKeyBase64,
                reservation_token: 'e2e-reservation-proof',
                request_deadline_epoch: 4102444800,
                context_tier: requestedTier,
                selected_profile_id: `e2e-${requestedTier}`,
                selected_model_support: ['qwen3-8b-instruct'],
            }),
        });
    });
    await page.route(`${origin}/api/v1/relay/requests`, async (route) => {
        const request = route.request();
        requests.push({
            method: request.method(),
            url: request.url(),
            headers: await request.allHeaders(),
            body: JSON.parse(request.postData() || '{}'),
        });
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ accepted: true, retrieval_credential: 'e2e-retrieval-proof' }),
        });
    });
    await page.route(`${origin}/api/v1/relay/responses/retrieve`, async (route) => {
        const request = route.request();
        const body = JSON.parse(request.postData() || '{}');
        requests.push({
            method: request.method(),
            url: request.url(),
            headers: await request.allHeaders(),
            body,
        });
        expect(body.retrieval_credential).toBe('e2e-retrieval-proof');
        if (body.acknowledgement_token) {
            expect(body.acknowledgement_token).toBe('e2e-acknowledgement-proof');
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ status: 'acknowledged' }),
            });
            return;
        }
        const encrypted = await encryptRelayEnvelope(
            {
                protocol: 'tokenplace_api_v1_relay_e2ee',
                version: 1,
                request_id: body.request_id,
                client_public_key: body.client_public_key,
                api_v1_response: tokenPlacePayload(includeMetadata),
            },
            decodeClientPublicPem(String(body.client_public_key))
        );
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                ...encrypted,
                acknowledgement_token: 'e2e-acknowledgement-proof',
            }),
        });
    });
    return Object.assign(requests, {
        serverPublicKeyBase64: serverKey.publicKeyBase64,
        decryptDispatch: () => {
            const dispatch = requests.find(
                ({ method, url }) =>
                    method === 'POST' && new URL(url).pathname === '/api/v1/relay/requests'
            );
            expect(dispatch).toBeDefined();
            return decryptFixtureRequest(dispatch!.body, serverKey.privatePem);
        },
    });
}

async function blockLiveChatProviders(page: Page, allow: string[] = []) {
    await page.route(
        /https:\/\/(token\.place|staging\.token\.place|api\.openai\.com)\/.*/,
        async (route) => {
            const url = route.request().url();
            if (allow.some((allowed) => url.startsWith(allowed))) {
                await route.fallback();
                return;
            }
            await route.abort('blockedbyclient');
        }
    );
}

async function isolateLocalChatBrowser(page: Page, baseURL: string | undefined) {
    if (!baseURL) throw new Error('Browser relay fixture requires a Playwright baseURL.');
    const local = new URL(baseURL);
    test.skip(
        !['127.0.0.1', 'localhost', '[::1]'].includes(local.hostname),
        'Browser relay fixture runs only against a loopback DSPACE build.'
    );
    // Page-level fixture routes handle the exact mock relay paths first. Every
    // cross-origin request that falls through is blocked, even on an unknown path.
    await page
        .context()
        .route('**/*', (route) =>
            new URL(route.request().url()).origin === local.origin
                ? route.continue()
                : route.abort('blockedbyclient')
        );

    const providerPaths: string[] = [];
    page.on('request', (request) => {
        const url = new URL(request.url());
        if (
            ['token.place', 'staging.token.place', 'api.openai.com'].includes(url.hostname) ||
            url.pathname === '/api/chat' ||
            url.pathname.startsWith('/api/v1/chat/')
        ) {
            providerPaths.push(`${url.origin}${url.pathname}`);
        }
    });
    return providerPaths;
}

async function stubBrowserOpenAI(page: Page, fixtureKey: string, reply: string) {
    const providerEndpoint = 'https://api.openai.com/v1/responses';
    const attempted: Request[] = [];
    page.context().on('request', (request) => attempted.push(request));
    await page.route(
        (url) => url.pathname === '/api/chat',
        (route) => route.abort('blockedbyclient')
    );
    await page.route(providerEndpoint, async (route) => {
        if (route.request().method() === 'OPTIONS') {
            await route.fulfill({
                status: 204,
                headers: {
                    'access-control-allow-origin': '*',
                    'access-control-allow-methods': 'POST',
                    'access-control-allow-headers':
                        route.request().headers()['access-control-request-headers'] ?? '',
                },
            });
            return;
        }
        expect(route.request().method()).toBe('POST');
        expect(route.request().headers().authorization === `Bearer ${fixtureKey}`).toBe(true);
        await route.fulfill({
            headers: { 'access-control-allow-origin': '*' },
            json: {
                id: 'resp_saved_key_fixture',
                object: 'response',
                status: 'completed',
                output: [
                    {
                        id: 'msg_saved_key_fixture',
                        type: 'message',
                        role: 'assistant',
                        status: 'completed',
                        content: [{ type: 'output_text', text: reply, annotations: [] }],
                    },
                ],
            },
        });
    });
    return {
        providerEndpoint,
        async expectKeyOnlyInResponsesAuthorization() {
            const requests = await Promise.all(
                attempted.map(async (request) => ({
                    request,
                    headers: await request.allHeaders(),
                }))
            );
            let authorized = 0;
            let unexpected = 0;
            for (const { request, headers } of requests) {
                const url = request.url();
                if (url.includes(fixtureKey)) unexpected += 1;
                if (request.postDataBuffer()?.includes(fixtureKey)) unexpected += 1;
                for (const [name, value] of Object.entries(headers)) {
                    if (name.includes(fixtureKey)) unexpected += 1;
                    if (!value.includes(fixtureKey)) continue;
                    if (
                        url === providerEndpoint &&
                        request.method() === 'POST' &&
                        name.toLowerCase() === 'authorization' &&
                        value === `Bearer ${fixtureKey}`
                    ) {
                        authorized += 1;
                    } else {
                        unexpected += 1;
                    }
                }
            }
            expect(authorized, 'Responses POST with the expected bearer').toBe(1);
            expect(unexpected, 'unexpected synthetic-key occurrences in browser requests').toBe(0);
        },
    };
}

async function snapshotBrowserStores(page: Page) {
    return page.evaluate(async () => {
        const dump = (storage: Storage) =>
            Object.fromEntries(
                Array.from({ length: storage.length }, (_, i) => {
                    const key = storage.key(i)!;
                    return [key, storage.getItem(key)];
                })
            );
        const indexed = await Promise.all(
            (await indexedDB.databases()).map(async ({ name }) => {
                if (!name) throw new Error('Unnamed IndexedDB database');
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                    const request = indexedDB.open(name);
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                try {
                    return [
                        name,
                        await Promise.all(
                            Array.from(db.objectStoreNames, async (store) => {
                                const records = db.transaction(store).objectStore(store);
                                const read = <T>(request: IDBRequest<T>) =>
                                    new Promise<T>((resolve, reject) => {
                                        request.onsuccess = () => resolve(request.result);
                                        request.onerror = () => reject(request.error);
                                    });
                                const [keys, values] = await Promise.all([
                                    read(records.getAllKeys()),
                                    read(records.getAll()),
                                ]);
                                return { store, keys, values };
                            })
                        ),
                    ];
                } finally {
                    db.close();
                }
            })
        );
        return JSON.stringify({
            local: dump(localStorage),
            session: dump(sessionStorage),
            indexed,
        });
    });
}

async function seedState(page: Page, state: Record<string, unknown>) {
    await page.addInitScript((value) => {
        localStorage.setItem('gameState', JSON.stringify(value));
    }, state);
}

async function openChat(
    page: Page,
    provider: 'token-place' | 'openai' = 'token-place',
    route = '/chat'
) {
    await page.goto(route);
    await waitForHydration(page);
    const chatPanel = page.locator(`[data-testid="chat-panel"][data-provider="${provider}"]`);
    await expect(chatPanel).toHaveAttribute('data-hydrated', 'true');
    return chatPanel;
}

async function sendFromPanel(chatPanel: ReturnType<Page['locator']>, text: string) {
    await chatPanel.getByRole('textbox').fill(text);
    await chatPanel.getByRole('button', { name: 'Send' }).click();
}

test('preserves a v3.0.2 OpenAI key through an in-place upgrade', async ({
    page,
    baseURL,
    request: legacyAssets,
}) => {
    const legacyUrl = process.env.DSPACE_LEGACY_OPENAI_URL;
    test.skip(!legacyUrl, 'Requires a loopback build of the pinned v3.0.2 source.');
    const providerPaths = await isolateLocalChatBrowser(page, baseURL);
    const legacy = new URL(legacyUrl!);
    const current = new URL(baseURL!);
    if (
        !['127.0.0.1', 'localhost', '[::1]'].includes(legacy.hostname) ||
        legacy.protocol !== 'http:' ||
        legacy.href !== legacy.origin + '/' ||
        legacy.origin === current.origin
    ) {
        throw new Error('The legacy build must use a different HTTP loopback origin.');
    }

    const fixtureKey = 'not-a-real-openai-key-saved-in-v302';
    const reply = 'The legacy local key worked.';
    const openAI = await stubBrowserOpenAI(page, fixtureKey, reply);
    // Serve the old build at the current origin temporarily, without seeding
    // browser storage, redirecting the browser or forwarding any credentials.
    const isCurrentOrigin = (url: URL) => url.origin === current.origin;
    await page.route(isCurrentOrigin, async (route) => {
        const request = route.request();
        const requested = new URL(request.url());
        if (request.method() !== 'GET' || requested.pathname.startsWith('/api/')) {
            await route.abort('blockedbyclient');
            return;
        }
        const asset = new URL(legacy);
        asset.pathname = requested.pathname;
        asset.search = requested.search;
        const response = await legacyAssets.get(asset.toString(), { maxRedirects: 0 });
        try {
            expect(response.ok()).toBe(true);
            await route.fulfill({ response });
        } finally {
            await response.dispose();
        }
    });
    await page.goto('/chat');
    const oldForm = page.locator('form').filter({
        has: page.getByRole('button', { name: 'Submit', exact: true }),
    });
    await oldForm.getByRole('textbox').fill(fixtureKey);
    await oldForm.getByRole('button', { name: 'Submit', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit API Key', exact: true })).toBeVisible();
    await page.reload();
    await page.getByRole('button', { name: 'Edit API Key', exact: true }).click();
    await expect(oldForm.getByRole('textbox')).toHaveValue(fixtureKey);

    await page.goto('about:blank');
    await page.unroute(isCurrentOrigin);
    await page.goto('/settings');
    await waitForHydration(page);
    await page.locator('input[name="chat-provider"][value="openai"]').check();
    await expect(page.getByRole('status')).toHaveText('Chat provider saved: OpenAI.');
    await expect(page.getByTestId('openai-key-status')).toHaveText('OpenAI API key configured.');
    const chatPanel = await openChat(page, 'openai');
    await sendFromPanel(chatPanel, 'Use the key saved before the upgrade');
    await expect(chatPanel.getByText(reply, { exact: true })).toBeVisible();
    expect(providerPaths).toEqual([openAI.providerEndpoint]);
    await openAI.expectKeyOnlyInResponsesAuthorization();
});

test.describe('Chat provider routing', () => {
    test.beforeEach(async ({ page }) => {
        await clearUserData(page);
    });

    test('fresh profile uses the OpenAI deployment default and remains key-gated', async ({
        page,
    }) => {
        test.skip(
            process.env.DSPACE_DEFAULT_CHAT_PROVIDER !== 'openai',
            'requires the OpenAI deployment-default web server'
        );
        let providerCalls = 0;
        await page.route(/https:\/\/(token\.place|api\.openai\.com)\/.*/, async (route) => {
            providerCalls += 1;
            await route.abort();
        });

        for (const route of ['/chat', '/dchat']) {
            await clearUserData(page);
            const chatPanel = await openChat(page, 'openai', route);
            await sendFromPanel(chatPanel, 'Verify the deployment default key gate');
            await expect(chatPanel.locator('.chat-error')).toHaveAttribute(
                'data-error-type',
                'missing-key'
            );
            expect(providerCalls).toBe(0);
        }
    });

    test('OpenAI deployment default handles missing persisted, invalid persisted, unrelated save, and explicit override', async ({
        page,
    }) => {
        test.skip(
            process.env.DSPACE_DEFAULT_CHAT_PROVIDER !== 'openai',
            'requires the OpenAI deployment-default web server'
        );

        for (const settings of [{}, { chatProvider: 'invalid' }]) {
            await clearUserData(page);
            await seedState(page, {
                settings,
                _meta: { chatProviderExplicit: true, lastUpdated: Date.now() },
            });
            await openChat(page, 'openai');
        }

        await clearUserData(page);
        await seedState(page, {
            settings: { chatProvider: 'token-place' },
            _meta: { chatProviderExplicit: false, lastUpdated: Date.now() },
        });
        await page.goto('/settings');
        await waitForHydration(page);
        await expect(page.getByText('The deployment default is OpenAI.')).toBeVisible();
        await page.getByLabel('OpenAI API key', { exact: true }).fill('sk-unrelated-save');
        await page.getByRole('button', { name: 'Save OpenAI API key' }).click();
        await page.reload();
        await waitForHydration(page);
        await expect(page.locator('input[name="chat-provider"][value="openai"]')).toBeChecked();
        await expect
            .poll(() =>
                page.evaluate(() => {
                    const saved = JSON.parse(localStorage.getItem('gameState') || '{}');
                    return saved._meta?.chatProviderExplicit;
                })
            )
            .toBe(false);

        await clearUserData(page);
        await seedState(page, {
            settings: { chatProvider: 'token-place' },
            _meta: { chatProviderExplicit: true, lastUpdated: Date.now() },
        });
        await openChat(page, 'token-place');
    });

    test('fresh profile defaults to token.place API v1 without auth or OpenAI key UI', async ({
        page,
        baseURL,
    }) => {
        const providerPaths = await isolateLocalChatBrowser(page, baseURL);
        const requests = await routeTokenPlaceSuccess(page, 'https://token.place', 'pem');
        await blockLiveChatProviders(page, ['https://token.place/api/v1/relay/']);

        const chatPanel = await openChat(page, 'token-place');
        await expect(page.locator('[data-testid="chat-panel"]')).toHaveCount(1);
        await expect(page.getByLabel('OpenAI API key', { exact: true })).toHaveCount(0);
        await expect(page.getByText(/OpenAI API Key Settings/i)).toHaveCount(0);

        const question = 'How do I start my first quest?';
        await expect(chatPanel.getByText(/token\.place.*(?:API key|credentials?)/i)).toHaveCount(0);
        await sendFromPanel(chatPanel, question);
        await expect(chatPanel.getByText('token.place assistant reply')).toBeVisible();

        const requestUrls = requests.map((request) => new URL(request.url));
        expect(requestUrls.map((url) => `${url.origin}${url.pathname}`)).toEqual([
            'https://token.place/api/v1/relay/servers/next',
            'https://token.place/api/v1/relay/requests',
            'https://token.place/api/v1/relay/responses/retrieve',
            'https://token.place/api/v1/relay/responses/retrieve',
        ]);
        expect(providerPaths).toEqual(requestUrls.map((url) => `${url.origin}${url.pathname}`));
        expect(requestUrls[0].search).toBe('');
        expect(requests[0].body.context_tier).toMatch(/^(8k-fast|64k-full)$/);
        expect(requests[0].body.model).toBe('qwen3-8b-instruct');
        expect(requests[0].method).toBe('POST');
        const request = requests[1];
        expect(request.method).toBe('POST');
        expect(request.headers.authorization).toBeUndefined();
        expect(request.body).toEqual({
            protocol: 'tokenplace_api_v1_relay_e2ee',
            version: 1,
            server_public_key: requests.serverPublicKeyBase64,
            client_public_key: expect.any(String),
            request_id: expect.any(String),
            ciphertext: expect.any(String),
            cipherkey: expect.any(String),
            iv: expect.any(String),
            cancel_token: requests[0].body.cancel_token,
            reservation_token: 'e2e-reservation-proof',
            request_deadline_epoch: 4102444800,
            requested_context_tier: requests[0].body.context_tier,
            requested_model: requests[0].body.model,
        });
        expect(request.body.client_public_key).toBe(requests[0].body.client_public_key);
        expect(request.body.request_id).toBe(requests[0].body.request_id);
        for (const exchange of requests) {
            expect(exchange.headers).not.toHaveProperty('authorization');
            expect(exchange.headers).not.toHaveProperty('cookie');
        }
        const polling = {
            client_public_key: request.body.client_public_key,
            request_id: request.body.request_id,
            retrieval_credential: 'e2e-retrieval-proof',
        };
        expect(requests.slice(2).map(({ method }) => method)).toEqual(['POST', 'POST']);
        expect(requests[2].body).toEqual(polling);
        expect(requests[3].body).toEqual({
            ...polling,
            acknowledgement_token: 'e2e-acknowledgement-proof',
        });
        const decrypted = await requests.decryptDispatch();
        expect(decrypted).toMatchObject({
            protocol: request.body.protocol,
            version: request.body.version,
            request_id: request.body.request_id,
            client_public_key: request.body.client_public_key,
        });
        expect([undefined, false]).toContain(decrypted.api_v1_request.stream);
        expect(decrypted.api_v1_request.messages).toContainEqual({
            role: 'user',
            content: question,
        });
        expect(Buffer.from(request.body.iv, 'base64')).toHaveLength(16);
        expect(request.body).not.toHaveProperty('mode');
        expect(request.body).not.toHaveProperty('tag');
        const serializedBody = JSON.stringify(request.body);
        expect(serializedBody).not.toContain(question);
        expect(serializedBody).not.toMatch(/apiKey|sk-/i);
        expect(serializedBody).not.toMatch(/raw save|inventory details/i);
        expect(JSON.stringify(request.headers)).not.toMatch(/authorization|apiKey|sk-/i);
    });

    test('default runtime token.place base URL overrides stale saved staging URL', async ({
        page,
    }) => {
        await seedState(page, {
            settings: { chatProvider: 'token-place' },
            tokenPlace: { url: 'https://staging.token.place/api' },
        });
        const requests = await routeTokenPlaceSuccess(page);
        await blockLiveChatProviders(page, ['https://token.place/api/v1/relay/']);

        const chatPanel = await openChat(page, 'token-place');
        await sendFromPanel(chatPanel, 'Use runtime token.place');
        await expect(chatPanel.getByText('token.place assistant reply')).toBeVisible();

        const selectionUrl = new URL(requests[0].url);
        expect(`${selectionUrl.origin}${selectionUrl.pathname}`).toBe(
            'https://token.place/api/v1/relay/servers/next'
        );
        expect(requests[0].body.context_tier).toMatch(/^(8k-fast|64k-full)$/);
        expect(requests[0].url).not.toContain('/api/api/v1/relay');
    });

    test('provider preference persists after selecting OpenAI and saving a fake key', async ({
        page,
    }) => {
        await page.goto('/settings');
        await waitForHydration(page);
        await page.locator('input[name="chat-provider"][value="openai"]').check();
        await page.getByLabel('OpenAI API key', { exact: true }).fill('sk-fake-e2e-openai-key');
        await page.getByRole('button', { name: 'Save OpenAI API key' }).click();
        await expect(page.getByTestId('openai-key-status')).toHaveText(
            'OpenAI API key configured.'
        );

        await page.reload();
        await waitForHydration(page);
        await expect(page.locator('input[name="chat-provider"][value="openai"]')).toBeChecked();

        const chatPanel = await openChat(page, 'openai');
        await expect(chatPanel).toHaveAttribute('data-provider', 'openai');
    });

    test('can opt back into OpenAI without reentering a saved key', async ({ page, baseURL }) => {
        const providerPaths = await isolateLocalChatBrowser(page, baseURL);
        const fixtureKey = 'not-a-real-openai-key-existing-save';
        const reply = 'Existing local key worked.';
        const openAI = await stubBrowserOpenAI(page, fixtureKey, reply);

        await page.goto('/settings');
        await waitForHydration(page);
        await page.locator('input[name="chat-provider"][value="openai"]').check();
        await expect(page.getByRole('status')).toHaveText('Chat provider saved: OpenAI.');
        await page.getByLabel('OpenAI API key', { exact: true }).fill(fixtureKey);
        await page.getByRole('button', { name: 'Save OpenAI API key' }).click();
        await expect(page.getByText('OpenAI API key saved.', { exact: true })).toBeVisible();
        await page.locator('input[name="chat-provider"][value="token-place"]').check();
        await expect(page.getByRole('status')).toHaveText('Chat provider saved: token.place.');
        await page.reload();
        await waitForHydration(page);
        await expect(
            page.locator('input[name="chat-provider"][value="token-place"]')
        ).toBeChecked();
        await page.locator('input[name="chat-provider"][value="openai"]').check();
        await expect(page.getByRole('status')).toHaveText('Chat provider saved: OpenAI.');
        await expect(page.getByTestId('openai-key-status')).toHaveText(
            'OpenAI API key configured.'
        );

        const chatPanel = await openChat(page, 'openai');
        await sendFromPanel(chatPanel, 'Use the existing local key');
        await expect(chatPanel.getByText(reply)).toBeVisible();
        expect(providerPaths).toEqual([openAI.providerEndpoint]);
        await openAI.expectKeyOnlyInResponsesAuthorization();
    });

    test('OpenAI is optional and gated when selected without a key', async ({ page }) => {
        let tokenPlaceCalls = 0;
        let openAiCalls = 0;
        await page.route('https://token.place/api/v1/relay/**', async (route) => {
            tokenPlaceCalls += 1;
            await route.abort();
        });
        await page.route('https://api.openai.com/**', async (route) => {
            openAiCalls += 1;
            await route.abort();
        });

        await page.goto('/settings');
        await waitForHydration(page);
        await page.locator('input[name="chat-provider"][value="openai"]').check();
        await expect(page.getByRole('status')).toHaveText('Chat provider saved: OpenAI.');
        await expect(page.getByLabel('OpenAI API key', { exact: true })).toBeVisible();
        await expect
            .poll(async () =>
                page.evaluate(() => {
                    const state = JSON.parse(localStorage.getItem('gameState') || '{}');
                    return {
                        apiKey: state.openAI?.apiKey ?? '',
                        chatProvider: state.settings?.chatProvider,
                    };
                })
            )
            .toEqual({ apiKey: '', chatProvider: 'openai' });

        const chatPanel = await openChat(page, 'openai');
        await expect(chatPanel).toHaveAttribute('data-provider', 'openai');
        await sendFromPanel(chatPanel, 'OpenAI should be gated');

        const banner = chatPanel.locator('.chat-error');
        await expect(banner).toHaveAttribute('data-error-type', 'missing-key');
        await expect(banner).toContainText(/OpenAI requires an API key/i);
        await expect(banner.getByRole('link', { name: 'Open Settings' })).toHaveAttribute(
            'href',
            '/settings'
        );
        expect(tokenPlaceCalls).toBe(0);
        expect(openAiCalls).toBe(0);
    });

    test('switching back to token.place clears OpenAI routing and sends through token.place', async ({
        page,
    }) => {
        await seedState(page, {
            settings: { chatProvider: 'openai' },
            openAI: { apiKey: 'sk-fake-e2e-openai-key' },
        });
        const requests = await routeTokenPlaceSuccess(page);
        await blockLiveChatProviders(page, ['https://token.place/api/v1/relay/']);

        await page.goto('/settings');
        await waitForHydration(page);
        await page.getByRole('button', { name: 'Clear API key' }).click();
        await page.locator('input[name="chat-provider"][value="token-place"]').check();
        await expect(page.getByRole('status')).toHaveText('Chat provider saved: token.place.');
        await expect
            .poll(async () =>
                page.evaluate(() => {
                    const state = JSON.parse(localStorage.getItem('gameState') || '{}');
                    return state.settings?.chatProvider;
                })
            )
            .toBe('token-place');

        const chatPanel = await openChat(page, 'token-place');
        await sendFromPanel(chatPanel, 'Back to default provider');
        await expect(chatPanel.getByText('token.place assistant reply')).toBeVisible();
        expect(requests.some((request) => request.url.endsWith('/api/v1/relay/requests'))).toBe(
            true
        );
    });

    test('default token.place flow completes without response metadata and keeps relay proofs transient', async ({
        page,
        baseURL,
    }) => {
        const providerPaths = await isolateLocalChatBrowser(page, baseURL);
        const requests = await routeTokenPlaceSuccess(page, 'https://token.place', 'base64', false);
        const browserLogs: string[] = [];
        page.on('console', (message) => browserLogs.push(message.text()));
        page.on('pageerror', (error) => browserLogs.push(error.message));
        await blockLiveChatProviders(page, ['https://token.place/api/v1/relay/']);
        const localKey = 'e2e-private-openai-canary';
        await seedState(page, {
            settings: { chatProvider: 'token-place', showChatDebugPayload: true },
        });

        await page.goto('/settings');
        await waitForHydration(page);
        await page.locator('input[name="chat-provider"][value="openai"]').check();
        await page.getByLabel('OpenAI API key', { exact: true }).fill(localKey);
        await page.getByRole('button', { name: 'Save OpenAI API key' }).click();
        await expect(page.getByTestId('openai-key-status')).toHaveText(
            'OpenAI API key configured.'
        );
        await page.locator('input[name="chat-provider"][value="token-place"]').check();
        await expect(page.getByRole('status')).toHaveText('Chat provider saved: token.place.');

        const chatPanel = await openChat(page, 'token-place');
        const hydro = npcPersonas.find(({ id }) => id === 'hydro')!;
        const personaSelect = chatPanel.getByRole('combobox', { name: 'Talk to' });
        await personaSelect.selectOption(hydro.id);
        await expect(personaSelect).toHaveValue(hydro.id);
        await expect(chatPanel.locator('.persona-summary')).toHaveText(hydro.summary);
        await expect(
            chatPanel.locator('.persona-selector').getByAltText(`${hydro.name} portrait`)
        ).toHaveAttribute('src', hydro.avatar);
        await expect(chatPanel.locator('.assistant').first()).toContainText(hydro.welcomeMessage!);

        const question = 'What are the current game routes?';
        await sendFromPanel(chatPanel, question);
        await expect(chatPanel.getByText('token.place assistant reply')).toBeVisible();
        const decrypted = await requests.decryptDispatch();
        expect(
            decrypted.api_v1_request.messages.some(
                ({ role, content }) => role === 'system' && content.includes(hydro.systemPrompt!)
            )
        ).toBe(true);
        expect(
            decrypted.api_v1_request.messages.some(
                ({ role, content }) => role === 'system' && content.includes('Docs grounding')
            )
        ).toBe(true);
        expect(JSON.stringify(decrypted)).not.toContain(localKey);
        expect(JSON.stringify(requests)).not.toContain(localKey);
        expect(providerPaths.some((url) => new URL(url).hostname === 'api.openai.com')).toBe(false);
        const sources = chatPanel.getByTestId('sources-used').first();
        await expect(sources).toBeVisible();
        await sources.locator('summary').click();
        await expect(sources.locator('[data-source-type="route"] a')).toHaveAttribute(
            'href',
            /\/docs\/routes/
        );
        await expect(page.getByTestId('debug-provider-row')).toContainText('token-place');
        await page.getByRole('button', { name: 'Show prompt' }).click();
        await expect(page.getByRole('button', { name: 'Hide prompt' })).toBeVisible();

        const debugPanel = chatPanel.getByTestId('chat-debug-panel');
        const debugMessages = debugPanel.getByTestId('chat-debug-message');
        const dispatchedMessages = decrypted.api_v1_request.messages;
        await expect(debugMessages).toHaveCount(dispatchedMessages.length);
        const displayedMessages = await debugMessages.evaluateAll((rows) =>
            rows.map((row) => ({
                role: row.querySelector('.debug-role')?.textContent?.trim(),
                content: row.querySelector('pre')?.textContent?.trim(),
            }))
        );
        expect(displayedMessages).toEqual(dispatchedMessages);
        expect(displayedMessages.at(-1)).toEqual({ role: 'user', content: question });
        await expect(debugMessages.filter({ hasText: 'Docs grounding' }).first()).toHaveAttribute(
            'data-kind',
            'rag'
        );

        const cancellationProof = requests.find(
            ({ url }) => new URL(url).pathname === '/api/v1/relay/requests'
        )?.body.cancel_token;
        expect(typeof cancellationProof).toBe('string');
        expect(String(cancellationProof).length).toBeGreaterThan(0);
        const debugText = await debugPanel.innerText();
        expect(debugText).not.toContain(localKey);

        const storesBeforeReload = await snapshotBrowserStores(page);
        await page.reload();
        await waitForHydration(page);
        const storesAfterReload = await snapshotBrowserStores(page);
        for (const stores of [storesBeforeReload, storesAfterReload]) {
            expect(stores).toContain('dspaceGameState');
            expect(stores).toContain('token-place');
            expect(stores).toContain(localKey);
        }
        for (const proof of [
            String(cancellationProof),
            'e2e-retrieval-proof',
            'e2e-acknowledgement-proof',
        ]) {
            expect(debugText).not.toContain(proof);
            expect(browserLogs.join('\n')).not.toContain(proof);
            expect(storesBeforeReload).not.toContain(proof);
            expect(storesAfterReload).not.toContain(proof);
        }
        expect(browserLogs.join('\n')).not.toContain(localKey);
        expect(debugText).not.toMatch(/token\.place is deferred|chat uses OpenAI|OpenAI-only/i);
        expect(
            JSON.stringify(
                requests.find((request) => request.url.endsWith('/api/v1/relay/requests'))?.body
            )
        ).not.toContain(question);
    });
});
