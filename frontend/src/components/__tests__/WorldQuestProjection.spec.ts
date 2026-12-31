import { render, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import quest from '../../pages/quests/json/welcome/howtodoquests.json';
import WorldQuestProjection from '../svelte/world/WorldQuestProjection.svelte';

const { refresh, stateSubscribe, stateUnsubscribe, readyRef, mountWorld, dispose } = vi.hoisted(
    () => {
        const stateUnsubscribe = vi.fn();
        const stateSubscribe = vi.fn((listener) => {
            listener({ quests: {}, inventory: {} });
            return stateUnsubscribe;
        });
        const dispose = vi.fn();
        const mountWorld = vi.fn(() => ({ dispose, ready: Promise.resolve('active') }));
        return {
            mountWorld,
            dispose,
            refresh: vi.fn(),
            stateSubscribe,
            stateUnsubscribe,
            readyRef: { promise: Promise.resolve() as Promise<void> },
        };
    }
);

vi.mock('@democratizedspace/world', () => ({ mountWorld }));

vi.mock('../../utils/gameState/common.js', () => ({
    get ready() {
        return readyRef.promise;
    },
    getWorldProjectionEpoch: () => '0',
    state: { subscribe: stateSubscribe },
    syncGameStateFromLocalIfStale: refresh,
}));

describe('WorldQuestProjection canonical cross-tab refresh lifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        readyRef.promise = Promise.resolve();
    });

    it('reconciles after readiness and storage/focus events, and unsubscribes on unmount', async () => {
        const { container, unmount } = render(WorldQuestProjection, { props: { quest } });
        await waitFor(() => {
            expect(container.querySelector('[data-hydrated="true"]')).not.toBeNull();
        });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(refresh).toHaveBeenCalledWith();
        expect(stateSubscribe).toHaveBeenCalledTimes(1);
        refresh.mockClear();

        // Let the canonical helper's authoritative checksum guard filter irrelevant events.
        // Do not pass the StorageEvent as its optional expected-checksum argument.
        for (const key of ['unrelated', 'gameState', 'gameStateLite', 'gameStateChecksum', null]) {
            window.dispatchEvent(new StorageEvent('storage', { key }));
        }
        window.dispatchEvent(new Event('focus'));
        expect(refresh).toHaveBeenCalledTimes(6);
        expect(refresh.mock.calls.every((args) => args.length === 0)).toBe(true);

        unmount();
        expect(stateUnsubscribe).toHaveBeenCalledTimes(1);
        window.dispatchEvent(new StorageEvent('storage', { key: 'gameStateLite' }));
        window.dispatchEvent(new Event('focus'));
        expect(refresh).toHaveBeenCalledTimes(6);
    });

    it('constructs the renderer adapter inside the client and tears down its lifetime', async () => {
        const { container, unmount } = render(WorldQuestProjection, {
            props: { quest, mode: 'quest-preview' },
        });
        await waitFor(() => expect(mountWorld).toHaveBeenCalledTimes(1));
        const [element, adapter, options] = mountWorld.mock.calls[0] as unknown as [
            HTMLElement,
            {
                subscribe: (
                    fn: (value: unknown) => void,
                    selection: { questId: string }
                ) => () => void;
            },
            { mode: string; signal: AbortSignal; scene: { questId: string } },
        ];
        expect(element).toBe(container.querySelector('[data-world-host="quest-preview"]'));
        expect(container.querySelector('h3')).toBeNull();
        expect(container.querySelector('h4')?.textContent).toBe('3D item preview');
        expect(container.querySelector('section')?.getAttribute('aria-label')).toBe(
            'World projection for ' + quest.title
        );
        expect(Object.keys(adapter)).toEqual(['subscribe']);
        expect(options.scene).toEqual({ questId: quest.id });
        const received = vi.fn();
        const stop = adapter.subscribe(received, options.scene);
        expect(received).toHaveBeenCalledTimes(1);
        expect(received.mock.calls[0][0]).toMatchObject({
            questId: quest.id,
            revision: 1,
            status: 'available',
            items: [],
        });
        stop();
        unmount();
        expect(options.signal.aborted).toBe(true);
        expect(dispose).toHaveBeenCalledTimes(1);
    });

    it('keeps an independent quest heading in the full immersive preview', async () => {
        const { container, unmount } = render(WorldQuestProjection, {
            props: { quest, mode: 'immersive-preview' },
        });
        await waitFor(() => expect(mountWorld).toHaveBeenCalledTimes(1));
        expect(container.querySelector('h3')?.textContent).toBe(quest.title);
        expect(container.querySelector('h4')).toBeNull();
        expect(container.querySelector('section')?.getAttribute('aria-label')).toBe(
            'World projection for ' + quest.title
        );
        unmount();
    });

    it('disposes on pagehide and rehydrates from current state on a persisted pageshow', async () => {
        const { container, unmount } = render(WorldQuestProjection, {
            props: { quest, mode: 'quest-preview' },
        });
        await waitFor(() => expect(mountWorld).toHaveBeenCalledTimes(1));
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(stateUnsubscribe).toHaveBeenCalledTimes(1);
        await waitFor(() =>
            expect(container.querySelector('[data-hydrated="false"]')).not.toBeNull()
        );
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await waitFor(() => expect(mountWorld).toHaveBeenCalledTimes(2));
        expect(stateSubscribe).toHaveBeenCalledTimes(2);
        unmount();
        expect(dispose).toHaveBeenCalledTimes(2);
        expect(stateUnsubscribe).toHaveBeenCalledTimes(2);
    });

    it('does not install listeners or subscribe when unmounted before readiness', async () => {
        let resolve!: () => void;
        readyRef.promise = new Promise<void>((done) => {
            resolve = done;
        });
        const { unmount } = render(WorldQuestProjection, { props: { quest } });
        unmount();
        resolve();
        await readyRef.promise;
        await Promise.resolve();
        window.dispatchEvent(new StorageEvent('storage', { key: 'gameStateLite' }));
        window.dispatchEvent(new Event('focus'));
        expect(refresh).not.toHaveBeenCalled();
        expect(stateSubscribe).not.toHaveBeenCalled();
    });
});
