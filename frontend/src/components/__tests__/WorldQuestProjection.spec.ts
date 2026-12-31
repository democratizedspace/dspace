import { render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import quest from '../../pages/quests/json/welcome/howtodoquests.json';
import solarQuest from '../../pages/quests/json/energy/solar.json';
import WorldQuestProjection from '../svelte/world/WorldQuestProjection.svelte';

const {
    refresh,
    stateSubscribe,
    stateUnsubscribe,
    readyRef,
    mountWorld,
    dispose,
    setScene,
    epoch,
} = vi.hoisted(() => {
    const stateUnsubscribe = vi.fn();
    const stateSubscribe = vi.fn((listener) => {
        listener({ quests: {}, inventory: {} });
        return stateUnsubscribe;
    });
    const dispose = vi.fn();
    const setScene = vi.fn();
    const mountWorld = vi.fn(() => ({ dispose, setScene, ready: Promise.resolve('active') }));
    return {
        mountWorld,
        dispose,
        setScene,
        epoch: { value: '0' },
        refresh: vi.fn(),
        stateSubscribe,
        stateUnsubscribe,
        readyRef: { promise: Promise.resolve() as Promise<void> },
    };
});

vi.mock('@democratizedspace/world', () => ({ mountWorld }));

vi.mock('../../utils/gameState/common.js', () => ({
    get ready() {
        return readyRef.promise;
    },
    getWorldProjectionEpoch: () => epoch.value,
    state: { subscribe: stateSubscribe },
    syncGameStateFromLocalIfStale: refresh,
}));

describe('WorldQuestProjection canonical cross-tab refresh lifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        readyRef.promise = Promise.resolve();
        epoch.value = '0';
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
        // Duplicate persisted pageshow must not allocate another active lifetime.
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await Promise.resolve();
        expect(mountWorld).toHaveBeenCalledTimes(1);
        expect(stateSubscribe).toHaveBeenCalledTimes(1);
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

    it('renews only the authorized scene at the session limit and cancels stale renewal', async () => {
        const { unmount } = render(WorldQuestProjection, {
            props: { quest, mode: 'quest-preview' },
        });
        await waitFor(() => expect(mountWorld).toHaveBeenCalledTimes(1));
        const [, adapter, options] = mountWorld.mock.calls[0] as unknown as [
            HTMLElement,
            {
                subscribe: (
                    fn: (value: unknown) => void,
                    selection: { questId: string }
                ) => () => void;
            },
            { scene: { questId: string } },
        ];
        const received = vi.fn();
        const stop = adapter.subscribe(received, options.scene);
        const canonicalListener = stateSubscribe.mock.calls[1][0];
        for (let i = 1; i <= 31; i++) {
            epoch.value = String(i);
            canonicalListener({ quests: {}, inventory: {} });
        }
        expect(received).toHaveBeenCalledTimes(32);
        expect(setScene).not.toHaveBeenCalled();
        await Promise.resolve();
        expect(setScene).toHaveBeenCalledExactlyOnceWith({ questId: quest.id });
        stop();
        // An independent fresh subscription can reach the limit too; a queued
        // renewal must not touch the disposed viewport after unmount.
        const stopAgain = adapter.subscribe(vi.fn(), options.scene);
        const freshListener = stateSubscribe.mock.calls[2][0];
        for (let i = 32; i <= 62; i++) {
            epoch.value = String(i);
            freshListener({ quests: {}, inventory: {} });
        }
        unmount();
        stopAgain();
        await Promise.resolve();
        expect(setScene).toHaveBeenCalledTimes(1);
    });

    it('keeps canonical text available when renderer mounting fails and recovers on restore', async () => {
        mountWorld.mockImplementationOnce(() => {
            throw new Error('render unavailable');
        });
        const { container, unmount } = render(WorldQuestProjection, {
            props: { quest, mode: 'quest-preview' },
        });
        await waitFor(() =>
            expect(container.querySelector('[role="status"]')?.textContent).toContain(
                'World rendering unavailable'
            )
        );
        expect(container.querySelector('[data-world-status]')?.textContent).toBe(
            'Quest: available'
        );
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await waitFor(() => expect(mountWorld).toHaveBeenCalledTimes(2));
        expect(container.querySelector('[role="status"]')).toBeNull();
        expect(container.querySelector('[data-world-status]')?.textContent).toBe(
            'Quest: available'
        );
        unmount();
    });

    it('does not mount the asynchronously loaded renderer after pagehide', async () => {
        let resolve!: () => void;
        readyRef.promise = new Promise<void>((done) => {
            resolve = done;
        });
        const { unmount } = render(WorldQuestProjection, {
            props: { quest, mode: 'quest-preview' },
        });
        resolve();
        await Promise.resolve();
        expect(stateSubscribe).toHaveBeenCalledTimes(1);
        expect(mountWorld).not.toHaveBeenCalled();
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        await import('@democratizedspace/world');
        await Promise.resolve();
        expect(mountWorld).not.toHaveBeenCalled();
        expect(stateUnsubscribe).toHaveBeenCalledTimes(1);
        unmount();
    });

    it('renders each canonical status and never leaks mapped inventory while locked', async () => {
        const itemId = 'cfe87611-623a-45b0-9243-422cd8a73a16';
        const { container, unmount } = render(WorldQuestProjection, {
            props: { quest: solarQuest, mode: 'quest-preview' },
        });
        await waitFor(() => expect(mountWorld).toHaveBeenCalledTimes(1));
        const canonicalListener = stateSubscribe.mock.calls[0][0];
        canonicalListener({ quests: {}, inventory: { [itemId]: 2 } });
        await waitFor(() =>
            expect(container.querySelector('[data-world-status]')?.textContent).toBe(
                'Quest: locked'
            )
        );
        expect(container.querySelector('[data-world-item]')).toBeNull();
        canonicalListener({
            quests: { [quest.id]: { finished: true }, [solarQuest.id]: { stepId: 'materials' } },
            inventory: { [itemId]: 2 },
        });
        await waitFor(() =>
            expect(container.querySelector('[data-world-status]')?.textContent).toBe(
                'Quest: available'
            )
        );
        expect(container.querySelector('[data-world-item]')?.textContent).toContain(
            'battery-pack-200wh: 2 owned'
        );
        expect(container.textContent).toContain('Dialogue step: materials');
        canonicalListener({
            quests: { [quest.id]: { finished: true }, [solarQuest.id]: { finished: true } },
            inventory: { [itemId]: 2 },
        });
        await waitFor(() =>
            expect(container.querySelector('[data-world-status]')?.textContent).toBe(
                'Quest: completed'
            )
        );
        unmount();
    });

    it('rechecks the guarded mirror after a lost final storage notification and stops on pagehide', async () => {
        vi.useFakeTimers();
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        const { container, unmount } = render(WorldQuestProjection, { props: { quest } });
        let finalRefreshCount = 0;
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(stateSubscribe).toHaveBeenCalledTimes(1);
            expect(refresh).toHaveBeenCalledTimes(1);
            expect(container.querySelector('[data-world-status]')?.textContent).toBe(
                'Quest: available'
            );
            // A guarded canonical refresh may reject the last event while the mirror
            // keys disagree or a local transaction is still pending.
            refresh.mockReturnValue(false);
            window.dispatchEvent(new StorageEvent('storage', { key: 'gameStateChecksum' }));
            expect(refresh).toHaveBeenCalledTimes(2);
            const canonicalListener = stateSubscribe.mock.calls[0][0];
            refresh.mockImplementationOnce(() => {
                canonicalListener({ quests: { [quest.id]: { finished: true } }, inventory: {} });
                return true;
            });
            // No new storage events or focus; only the existing canonical helper
            // can reconcile the next coherent mirror on the periodic recheck.
            await vi.advanceTimersByTimeAsync(2999);
            expect(refresh).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(1);
            await tick();
            expect(refresh).toHaveBeenCalledTimes(3);
            expect(container.querySelector('[data-world-status]')?.textContent).toBe(
                'Quest: completed'
            );
            visibility.mockReturnValue('hidden');
            document.dispatchEvent(new Event('visibilitychange'));
            expect(refresh).toHaveBeenCalledTimes(3);
            visibility.mockReturnValue('visible');
            document.dispatchEvent(new Event('visibilitychange'));
            expect(refresh).toHaveBeenCalledTimes(4);
            window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
            await vi.advanceTimersByTimeAsync(9000);
            document.dispatchEvent(new Event('visibilitychange'));
            expect(refresh).toHaveBeenCalledTimes(4);
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
            await vi.advanceTimersByTimeAsync(0);
            expect(refresh).toHaveBeenCalledTimes(5);
            await vi.advanceTimersByTimeAsync(3000);
            expect(refresh).toHaveBeenCalledTimes(6);
        } finally {
            unmount();
            await vi.advanceTimersByTimeAsync(9000);
            document.dispatchEvent(new Event('visibilitychange'));
            finalRefreshCount = refresh.mock.calls.length;
            visibility.mockRestore();
            vi.useRealTimers();
            refresh.mockReset();
        }
        expect(finalRefreshCount).toBe(6);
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
