import { test, expect } from '@playwright/test';
import { clearUserData, navigateWithRetry, waitForHydration } from './test-helpers';

test('actual text quest ownership flows into the read-only World route without duplicate grants', async ({
    page,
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
    await expect(welcome.locator('canvas')).toHaveCount(0);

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
    await page.reload();
    await expect(item).toHaveText('smart-plug: 1 owned (placement unresolved)');
});
