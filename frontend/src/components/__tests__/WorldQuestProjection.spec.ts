import { render, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import quest from '../../pages/quests/json/welcome/howtodoquests.json';
import WorldQuestProjection from '../svelte/world/WorldQuestProjection.svelte';

const { refresh, stateSubscribe, stateUnsubscribe, readyRef } = vi.hoisted(() => {
    const stateUnsubscribe = vi.fn();
    const stateSubscribe = vi.fn((listener) => {
        listener({ quests: {}, inventory: {} });
        return stateUnsubscribe;
    });
    return {
        refresh: vi.fn(),
        stateSubscribe,
        stateUnsubscribe,
        readyRef: { promise: Promise.resolve() as Promise<void> },
    };
});

vi.mock('../../utils/gameState/common.js', () => ({
    get ready() {
        return readyRef.promise;
    },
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
