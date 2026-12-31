import { test, expect, type Page } from '@playwright/test';
import {
    clearUserData,
    flushGameStateWrites,
    navigateWithRetry,
    waitForHydration,
} from './test-helpers';

async function completeWelcomeQuest(page: Page) {
    await navigateWithRetry(page, '/quests/welcome/howtodoquests');
    await waitForHydration(page);
    await page.getByRole('button', { name: 'A quest, you say? Tell me more.' }).click();
    await page.getByRole('button', { name: 'I got this, no need for a tutorial!' }).click();

    const options = page.locator('[data-testid="chat-panel"] .options');
    const option = options
        .locator('div')
        .filter({
            has: page.getByRole('button', { name: "What's this?" }),
        })
        .first();
    const claim = option.getByRole('button', { name: 'Claim' });
    await expect(claim).toBeEnabled();
    await claim.click();
    await expect(claim).toBeDisabled();
    const skip = page.getByRole('button', { name: 'Alright, now can I skip?' });
    await expect(skip).toBeEnabled();
    await skip.click();
    await page.getByRole('button', { name: 'Bye, dChat!' }).click();
    await expect(page.getByRole('heading', { name: 'Quest Complete!' })).toBeVisible();
    // The completion UI reflects in-memory state before async managed persistence finishes.
    // Wait for the same canonical write barrier used by other saved-quest journeys before
    // navigating away or asserting the other tab's read-only projection.
    await flushGameStateWrites(page);
    await expect
        .poll(() =>
            page.evaluate(() => {
                const saved = JSON.parse(localStorage.getItem('gameState') || '{}');
                const mirror = JSON.parse(localStorage.getItem('gameStateLite') || '{}');
                return {
                    finished: saved.quests?.['welcome/howtodoquests']?.finished === true,
                    owned: saved.inventory?.['a5395e29-1862-4eb7-8517-5d161635e032'],
                    mirrorAgrees:
                        Boolean(mirror.checksum) && mirror.checksum === saved._meta?.checksum,
                };
            })
        )
        .toEqual({ finished: true, owned: 1, mirrorAgrees: true });
}

test('actual text quest ownership flows into the read-only World route without duplicate grants', async ({
    page,
}) => {
    test.setTimeout(120000);
    await clearUserData(page);
    await navigateWithRetry(page, '/play');
    const welcome = page.getByRole('region', { name: 'World projection for How to do quests' });
    const solar = page.getByRole('region', { name: 'World projection for Set up a solar panel' });
    const item = welcome.locator('[data-world-item="a5395e29-1862-4eb7-8517-5d161635e032"]');
    await expect(welcome.locator('[data-world-status]')).toHaveAttribute(
        'data-world-status',
        'available'
    );
    await expect(solar.locator('[data-world-status]')).toHaveAttribute(
        'data-world-status',
        'locked'
    );
    await expect(item).toHaveCount(0);
    await expect(welcome.locator('canvas')).toBeVisible({ timeout: 45000 });
    await expect(welcome.locator('[data-world-part=status]')).toHaveAttribute(
        'data-state',
        'ready'
    );
    await expect(welcome.locator('[data-world-part=app-version]')).toHaveText('World v0.15.0');
    const beforeCamera = await page.evaluate(() => localStorage.getItem('gameStateChecksum'));
    await welcome.getByRole('button', { name: 'God View' }).click();
    await expect(welcome.getByRole('button', { name: 'God View' })).toHaveAttribute(
        'aria-pressed',
        'true'
    );
    await expect(welcome.getByRole('button', { name: 'Interact' })).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('gameStateChecksum'))).toBe(beforeCamera);

    await completeWelcomeQuest(page);
    const compact = page.getByRole('region', { name: 'World projection for How to do quests' });
    await compact.scrollIntoViewIfNeeded();
    await expect(compact.locator('canvas')).toBeVisible({ timeout: 45000 });
    await expect(compact.locator('[data-world-item]')).toHaveAttribute(
        'data-world-item',
        'a5395e29-1862-4eb7-8517-5d161635e032'
    );

    await navigateWithRetry(page, '/play');
    await expect(welcome.locator('[data-world-status]')).toHaveAttribute(
        'data-world-status',
        'completed'
    );
    await expect(solar.locator('[data-world-status]')).toHaveAttribute(
        'data-world-status',
        'available'
    );
    await expect(item).toHaveText('smart-plug: 1 owned (placement unresolved)');
    await expect(welcome.locator('[data-world-part=status]')).toHaveAttribute(
        'data-state',
        'ready',
        { timeout: 45000 }
    );
    await page.reload();
    await expect(item).toHaveText('smart-plug: 1 owned (placement unresolved)');
    await expect(welcome.locator('[data-world-part=status]')).toHaveAttribute(
        'data-state',
        'ready',
        { timeout: 45000 }
    );
});

test('an open World preview reflects canonical progress saved in another tab without reload', async ({
    page,
    context,
}) => {
    test.setTimeout(60000);
    await clearUserData(page);
    await navigateWithRetry(page, '/play');
    const welcome = page.getByRole('region', { name: 'World projection for How to do quests' });
    const solar = page.getByRole('region', { name: 'World projection for Set up a solar panel' });
    const item = welcome.locator('[data-world-item="a5395e29-1862-4eb7-8517-5d161635e032"]');
    await expect(welcome.locator('[data-world-status]')).toHaveAttribute(
        'data-world-status',
        'available'
    );
    await expect(solar.locator('[data-world-status]')).toHaveAttribute(
        'data-world-status',
        'locked'
    );
    await expect(item).toHaveCount(0);

    // Both pages use the actual browser's shared IndexedDB/localStorage and real quest actions.
    // Leave the preview document mounted throughout; never reload or write state from the test.
    const questTab = await context.newPage();
    try {
        await completeWelcomeQuest(questTab);
        await expect(welcome.locator('[data-world-status]')).toHaveAttribute(
            'data-world-status',
            'completed',
            { timeout: 10000 }
        );
        await expect(solar.locator('[data-world-status]')).toHaveAttribute(
            'data-world-status',
            'available'
        );
        await expect(item).toHaveText('smart-plug: 1 owned (placement unresolved)');
    } finally {
        await questTab.close();
    }
});

test('built SSR quest has independent text fallback and locked quest starts no World assets', async ({
    page,
    request,
}) => {
    test.setTimeout(60000);
    const response = await request.get('/quests/energy/solar');
    expect(response.ok()).toBeTruthy();
    const html = await response.text();
    expect(html).toContain('Waiting for the current game state.');
    expect(html).toContain('Set up a solar panel');
    await clearUserData(page);
    const assets: string[] = [];
    page.on('request', (req) => {
        if (
            /\.glb(?:[?#]|$)|(?:homestead-layout|solar-charge-controller|portable-solar-panel)[^/]*\.json/.test(
                req.url()
            )
        )
            assets.push(req.url());
    });
    await navigateWithRetry(page, '/quests/energy/solar');
    const compact = page.getByRole('region', { name: 'World projection for Set up a solar panel' });
    await expect(compact.getByRole('heading', { level: 4, name: '3D item preview' })).toBeVisible();
    await expect(page.locator('h3')).toHaveCount(1);
    await compact.scrollIntoViewIfNeeded();
    await expect(compact.locator('[data-world-status]')).toHaveAttribute(
        'data-world-status',
        'locked'
    );
    await expect(
        compact.getByText('World preview locked. Continue with the host quest.')
    ).toBeVisible();
    await expect(compact.locator('canvas')).toHaveCount(0);
    expect(assets).toEqual([]);
    await navigateWithRetry(page, '/quests/welcome/howtodoquests');
    await waitForHydration(page);
    await expect(
        page.getByRole('button', { name: 'A quest, you say? Tell me more.' })
    ).toBeEnabled();
    await expect(page.locator('[data-world-host="quest-preview"] canvas')).toHaveCount(0);
});

test('WebGL unavailable leaves the actual text quest and owned item summary usable', async ({
    page,
}) => {
    test.setTimeout(120000);
    await page.addInitScript(() => {
        const original = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type: string, ...args: unknown[]) {
            if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') return null;
            return Reflect.apply(original, this, [type, ...args]);
        } as typeof original;
    });
    await clearUserData(page);
    await completeWelcomeQuest(page);
    const compact = page.getByRole('region', { name: 'World projection for How to do quests' });
    await compact.scrollIntoViewIfNeeded();
    await expect(
        compact.getByText('World rendering unavailable. Continue using the host’s text controls.')
    ).toBeVisible({ timeout: 45000 });
    await expect(compact.locator('[data-world-item]')).toHaveText(
        'smart-plug: 1 owned (placement unresolved)'
    );
    await expect(compact.locator('canvas')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Quest Complete!' })).toBeVisible();
});
