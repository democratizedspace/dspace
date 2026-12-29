import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DocsIndex from '../svelte/DocsIndex.svelte';

const SECTIONS_FIXTURE = [
    {
        title: 'The basics',
        links: [
            { title: 'About', href: '/docs/about', features: ['link'] },
            { title: 'Mission', href: '/docs/mission', keywords: ['vision'], features: [] },
        ],
    },
    {
        title: 'Quests',
        links: [
            {
                title: 'Quest Development Guidelines',
                href: '/docs/quest-guidelines',
                slug: 'quest-guidelines',
                keywords: ['quest', 'turbine'],
                features: ['link'],
            },
            {
                title: 'Quest Schema Requirements',
                href: '/docs/quest-schema',
                slug: 'quest-schema',
                keywords: ['schema', 'quest'],
                features: ['link', 'image'],
            },
        ],
    },
];

const createFetchResponse = (bodyBySlug = {}) =>
    Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ bodyBySlug }),
    });

describe('DocsIndex search operators', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.stubGlobal(
            'fetch',
            vi.fn().mockImplementation(() => createFetchResponse())
        );
    });

    it('renders default browse view from lightweight payload without fetching corpus', () => {
        const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;

        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        expect(screen.getByRole('link', { name: 'About' })).not.toBeNull();
        expect(screen.getByRole('link', { name: 'Mission' })).not.toBeNull();
        expect(screen.getByRole('link', { name: 'Quest Development Guidelines' })).not.toBeNull();
        expect(screen.getByRole('link', { name: 'Quest Schema Requirements' })).not.toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('renders an accessible search box for docs', () => {
        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        expect(searchBox).not.toBeNull();
        expect(searchBox.getAttribute('id')).toBe('docs-search-input');
    });

    it('filters links using the search query', async () => {
        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        await fireEvent.input(searchBox, { target: { value: 'quest' } });

        expect(screen.queryByRole('link', { name: 'About' })).toBeNull();
        expect(
            screen.getByRole('link', {
                name: 'Quest Development Guidelines',
            })
        ).not.toBeNull();
    });

    it('applies has:link operator filters', async () => {
        const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;

        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        await fireEvent.input(searchBox, { target: { value: 'has:link' } });

        expect(screen.getByRole('link', { name: 'About' })).not.toBeNull();
        expect(screen.queryByRole('link', { name: 'Mission' })).toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('loads deferred corpus once and reuses it for subsequent keyword searches', async () => {
        const fetchSpy = vi.fn().mockImplementation(() =>
            createFetchResponse({
                'quest-guidelines': 'Playbooks include turbine setup and after-action validation.',
                'quest-schema':
                    'Schema docs describe quest image metadata and docssearchsnippettokenwithoutbreakpoints.',
            })
        );
        vi.stubGlobal('fetch', fetchSpy);

        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        await fireEvent.input(searchBox, { target: { value: 'turbine' } });
        expect(
            await screen.findByRole('link', { name: 'Quest Development Guidelines' })
        ).not.toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        await fireEvent.input(searchBox, { target: { value: 'after-action' } });
        expect(
            await screen.findByRole('link', { name: 'Quest Development Guidelines' })
        ).not.toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('uses cached body text immediately for later keyword searches', async () => {
        const fetchSpy = vi.fn().mockImplementation(() =>
            createFetchResponse({
                'quest-guidelines': 'Cached turbine guidance for docs search.',
            })
        );
        vi.stubGlobal('fetch', fetchSpy);

        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        await fireEvent.input(searchBox, { target: { value: 'cached' } });
        expect(
            await screen.findByRole('link', { name: 'Quest Development Guidelines' })
        ).not.toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        await fireEvent.input(searchBox, { target: { value: 'guidance' } });
        expect(
            await screen.findByRole('link', { name: 'Quest Development Guidelines' })
        ).not.toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('retries corpus loading after an initial fetch failure', async () => {
        const fetchSpy = vi
            .fn()
            .mockRejectedValueOnce(new Error('temporary failure'))
            .mockImplementationOnce(() =>
                createFetchResponse({
                    'quest-guidelines': 'Playbooks include turbine setup and validation.',
                })
            );
        vi.stubGlobal('fetch', fetchSpy);

        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        await fireEvent.input(searchBox, { target: { value: 'playbooksx' } });
        expect(screen.queryByRole('link', { name: 'Quest Development Guidelines' })).toBeNull();

        await fireEvent.input(searchBox, { target: { value: 'has:link' } });
        await fireEvent.input(searchBox, { target: { value: 'playbooks' } });
        expect(
            await screen.findByRole('link', { name: 'Quest Development Guidelines' })
        ).not.toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('treats non-ok corpus responses as retryable failures', async () => {
        const fetchSpy = vi
            .fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 503,
                json: () => Promise.resolve({ bodyBySlug: {} }),
            })
            .mockImplementationOnce(() =>
                createFetchResponse({
                    'quest-guidelines': 'Recovered corpus content after retry.',
                })
            );
        vi.stubGlobal('fetch', fetchSpy);

        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        await fireEvent.input(searchBox, { target: { value: 'recoveredx' } });
        expect(screen.queryByRole('link', { name: 'Quest Development Guidelines' })).toBeNull();

        await fireEvent.input(searchBox, { target: { value: 'has:link' } });
        await fireEvent.input(searchBox, { target: { value: 'recovered' } });
        expect(
            await screen.findByRole('link', { name: 'Quest Development Guidelines' })
        ).not.toBeNull();
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('skips corpus fetch when fetch is unavailable in the runtime', async () => {
        vi.stubGlobal('fetch', undefined);

        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });
        await fireEvent.input(searchBox, { target: { value: 'playbooks' } });

        expect(screen.getByText('No docs found for "playbooks".')).not.toBeNull();

        await fireEvent.input(searchBox, { target: { value: 'playbooks again' } });
        expect(screen.getByText('No docs found for "playbooks again".')).not.toBeNull();
    });

    it('combines text queries with has:image operator filters', async () => {
        const fetchSpy = vi.fn().mockImplementation(() =>
            createFetchResponse({
                'quest-guidelines': 'Quest development procedures.',
                'quest-schema': 'Quest schema includes image requirements.',
            })
        );
        vi.stubGlobal('fetch', fetchSpy);

        render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        await fireEvent.input(searchBox, { target: { value: 'quest has:image' } });

        expect(
            screen.getByRole('link', {
                name: 'Quest Schema Requirements',
            })
        ).not.toBeNull();
        expect(
            screen.queryByRole('link', {
                name: 'Quest Development Guidelines',
            })
        ).toBeNull();
    });

    it('shows snippets for mixed keyword and has: queries', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockImplementation(() =>
                createFetchResponse({
                    'quest-guidelines':
                        'Quest playbooks include turbine setup and guided link collections.',
                })
            )
        );

        const { container } = render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });

        await fireEvent.input(searchBox, { target: { value: 'playbooks has:link' } });

        await waitFor(() => expect(container.querySelector('.doc-snippet')).not.toBeNull());
        const snippet = container.querySelector('.doc-snippet');
        expect(snippet?.textContent?.toLowerCase()).toContain('playbooks');
    });

    it('preserves long-token snippet behavior after deferred corpus loading', async () => {
        const longToken =
            'docssearchsnippettokenwithoutbreakpoints1234567890abcdefghijklmnopqrstuvwxyz';

        vi.stubGlobal(
            'fetch',
            vi.fn().mockImplementation(() =>
                createFetchResponse({
                    'quest-schema': `Token coverage ${longToken} remains visible in snippets.`,
                })
            )
        );

        const { container } = render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });

        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });
        await fireEvent.input(searchBox, {
            target: { value: 'docssearchsnippettokenwithoutbreakpoints' },
        });

        await waitFor(() => expect(container.querySelector('.doc-snippet')).not.toBeNull());
        const snippet = container.querySelector('.doc-snippet');
        expect(snippet?.getAttribute('title')).toContain(longToken);
        expect(snippet?.textContent).toContain('docssearchsnippettokenwithoutbreakpoints');
    });

    it('matches quoted phrases in order and requires every other keyword', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockImplementation(() =>
                createFetchResponse({
                    'quest-guidelines': 'A 3D printed rocket engine for testing.',
                    'quest-schema': 'A 3D printed rocket with an electric engine.',
                })
            )
        );
        const { container } = render(DocsIndex, { props: { sections: SECTIONS_FIXTURE } });
        const searchBox = screen.getByRole('searchbox', { name: /search docs/i });
        await fireEvent.input(searchBox, { target: { value: '"rocket engine" 3D printed' } });
        expect(
            await screen.findByRole('link', { name: 'Quest Development Guidelines' })
        ).not.toBeNull();
        expect(screen.queryByRole('link', { name: 'Quest Schema Requirements' })).toBeNull();

        await fireEvent.input(searchBox, { target: { value: '"rocket engine" has:link' } });
        expect(container.querySelector('.doc-snippet strong')?.textContent).toBe('rocket engine');

        await fireEvent.input(searchBox, { target: { value: '"rocket engine" 3D ceramic' } });
        expect(screen.queryByRole('link', { name: 'Quest Development Guidelines' })).toBeNull();
        await fireEvent.input(searchBox, { target: { value: 'rocket engine 3D printed' } });
        expect(screen.getByRole('link', { name: 'Quest Schema Requirements' })).not.toBeNull();
    });
});
