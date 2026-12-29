import { expect, test } from '@playwright/test';
import { clearUserData, waitForHydration } from './test-helpers';

test.describe('Docs search', () => {
    // Allow for sub-pixel rounding differences across browsers.
    const subPixelTolerance = 1;

    test.beforeEach(async ({ page }) => {
        await clearUserData(page);
    });

    test('filters docs list by query and resets on clear', async ({ page }) => {
        await page.goto('/docs');
        await page.waitForLoadState('networkidle');
        await waitForHydration(page);

        const searchInput = page.getByRole('searchbox', { name: /search docs/i });
        const allLinks = page.locator('.docs-grid .doc-link a');
        const baselineLinkCount = await allLinks.count();

        await expect(searchInput).toBeVisible();
        expect(baselineLinkCount).toBeGreaterThan(0);

        await searchInput.fill('quest');

        await expect(
            page.getByRole('link', { name: 'Quest Development Guidelines', exact: true })
        ).toBeVisible();
        await expect(
            page.getByRole('link', { name: 'Quest Schema Requirements', exact: true })
        ).toBeVisible();

        const filteredLinkCount = await allLinks.count();
        expect(filteredLinkCount).toBeGreaterThan(0);
        expect(filteredLinkCount).toBeLessThan(baselineLinkCount);

        await searchInput.fill('');
        await expect(allLinks).toHaveCount(baselineLinkCount);
    });

    test('supports has: feature operators for docs content', async ({ page }) => {
        await page.goto('/docs');
        await page.waitForLoadState('networkidle');
        await waitForHydration(page);

        const searchInput = page.getByRole('searchbox', { name: /search docs/i });
        await searchInput.fill('has:image');

        await expect(page.getByRole('link', { name: 'NPCs', exact: true })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Processes', exact: true })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Mission', exact: true })).toHaveCount(0);

        await searchInput.fill('has:link');

        await expect(page.getByRole('link', { name: 'About', exact: true })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Mission', exact: true })).toHaveCount(0);
    });

    test('shows a body text snippet for full-text matches', async ({ page }) => {
        await page.goto('/docs');
        await page.waitForLoadState('networkidle');
        await waitForHydration(page);

        const searchInput = page.getByRole('searchbox', { name: /search docs/i });
        await searchInput.fill('turbine');

        const solarLink = page.getByRole('link', { name: 'Solar power', exact: true });
        await expect(solarLink).toBeVisible();

        const snippet = solarLink.locator('..').locator('.doc-snippet');
        await expect(snippet).toContainText('Wind');
        await expect(snippet.locator('strong')).toHaveText(/turbines/i);

        await searchInput.fill('');
        await expect(page.locator('.doc-snippet')).toHaveCount(0);
    });

    test('wraps long snippet tokens without overflowing layout', async ({ page }) => {
        await page.goto('/docs');
        await page.waitForLoadState('networkidle');
        await waitForHydration(page);

        const searchInput = page.getByRole('searchbox', { name: /search docs/i });
        await searchInput.fill('docssearchsnippettokenwithoutbreakpoints');

        const docLink = page.getByRole('link', { name: 'Docs search', exact: true });
        await expect(docLink).toBeVisible();

        const snippet = docLink.locator('..').locator('.doc-snippet');
        await expect(snippet).toBeVisible();
        await expect(snippet).toHaveAttribute('title', /docssearchsnippettokenwithoutbreakpoints/i);

        const overflowWrap = await snippet.evaluate((el) => getComputedStyle(el).overflowWrap);
        expect(overflowWrap).toMatch(/anywhere|break-word/);

        const lineClamp = await snippet.evaluate((el) => getComputedStyle(el).webkitLineClamp);
        expect(lineClamp).toBe('2');

        const snippetBox = await snippet.boundingBox();
        const containerBox = await docLink.locator('..').boundingBox();
        expect(snippetBox).not.toBeNull();
        expect(containerBox).not.toBeNull();
        if (snippetBox && containerBox) {
            expect(snippetBox.x + snippetBox.width).toBeLessThanOrEqual(
                containerBox.x + containerBox.width + subPixelTolerance
            );
        }

        const pageFits = await page.evaluate(
            (tolerance) =>
                document.documentElement.scrollWidth <=
                document.documentElement.clientWidth + tolerance,
            subPixelTolerance
        );
        expect(pageFits).toBeTruthy();

        const docLinkBox = await docLink.locator('..').boundingBox();
        expect(docLinkBox).not.toBeNull();

        const viewportWidth =
            page.viewportSize()?.width ?? (await page.evaluate(() => window.innerWidth));
        if (docLinkBox) {
            expect(docLinkBox.x).toBeGreaterThanOrEqual(0);
            expect(docLinkBox.x + docLinkBox.width).toBeLessThanOrEqual(
                viewportWidth + subPixelTolerance
            );
        }
    });

    test('keeps quoted words together when combined with keywords', async ({ page }) => {
        await page.goto('/docs');
        await page.waitForLoadState('networkidle');
        await waitForHydration(page);

        const searchInput = page.getByRole('searchbox', { name: /search docs/i });
        const solar = page.getByRole('link', { name: 'Solar power', exact: true });
        await searchInput.fill('"wind turbines"');
        await expect(solar.locator('..').locator('.doc-snippet strong')).toHaveText(
            'Wind turbines'
        );
        await searchInput.fill('"wind turbines" nighttime');
        await expect(solar).toBeVisible();
        await searchInput.fill('"turbines wind" nighttime');
        await expect(solar).toHaveCount(0);
        await searchInput.fill('turbines wind nighttime');
        await expect(solar).toBeVisible();
    });
});
