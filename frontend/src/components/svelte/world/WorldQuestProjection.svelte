<script>
    import { onMount } from 'svelte';
    import {
        getWorldProjectionEpoch,
        ready,
        state,
        syncGameStateFromLocalIfStale,
    } from '../../../utils/gameState/common.js';
    import {
        createWorldHostAdapter,
        subscribeWorldQuest,
    } from '../../../utils/world/previewHost.mjs';

    export let quest;
    /** @type {'quest-preview' | 'immersive-preview' | null} */
    export let mode = null;

    let worldContainer;
    let viewport;
    let rendererFailed = false;

    let snapshot = null;
    let unsubscribe;
    let mounted = false;

    // Use the same guarded canonical mirror reconciliation as the text quest UI.
    // A storage event may arrive before all mirror keys agree; the canonical helper
    // rejects partial receipts, and subsequent storage events or focus recheck.
    function refreshFromCanonicalMirror() {
        if (mounted) syncGameStateFromLocalIfStale();
    }

    function refreshWhenVisible() {
        if (document.visibilityState === 'visible') refreshFromCanonicalMirror();
    }

    onMount(() => {
        mounted = true;
        let lifetime;
        let refreshInterval;

        function deactivate() {
            lifetime?.abort();
            viewport?.dispose();
            viewport = undefined;
            window.removeEventListener('storage', refreshFromCanonicalMirror);
            window.removeEventListener('focus', refreshFromCanonicalMirror);
            document.removeEventListener('visibilitychange', refreshWhenVisible);
            clearInterval(refreshInterval);
            refreshInterval = undefined;
            unsubscribe?.();
            unsubscribe = undefined;
            snapshot = null;
        }

        function activate() {
            if (!mounted || (lifetime && !lifetime.signal.aborted)) return;
            const active = new AbortController();
            lifetime = active;
            rendererFailed = false;
            void ready
                .then(async () => {
                    if (!mounted || active.signal.aborted) return;
                    window.addEventListener('storage', refreshFromCanonicalMirror);
                    window.addEventListener('focus', refreshFromCanonicalMirror);
                    document.addEventListener('visibilitychange', refreshWhenVisible);
                    refreshFromCanonicalMirror();
                    // A final storage notification can be missed while a canonical local
                    // write is pending or mirror keys disagree. Use the same guarded 3s
                    // reconciliation cadence as QuestChat, without reading/writing raw saves.
                    refreshInterval = setInterval(refreshFromCanonicalMirror, 3000);
                    unsubscribe = subscribeWorldQuest({
                        source: state,
                        quest,
                        onSnapshot: (next) => {
                            snapshot = next;
                        },
                    });
                    if (!mode) return;
                    const { mountWorld } = await import('@democratizedspace/world');
                    if (!mounted || active.signal.aborted) return;
                    const adapter = createWorldHostAdapter({
                        source: state,
                        quest,
                        mode,
                        readEpoch: getWorldProjectionEpoch,
                        createSessionId: () => crypto.randomUUID(),
                        onSessionLimit: () =>
                            queueMicrotask(() => {
                                if (!mounted || active.signal.aborted) return;
                                viewport?.setScene({ questId: quest.id });
                            }),
                    });
                    viewport = mountWorld(worldContainer, adapter, {
                        mode,
                        scene: { questId: quest.id },
                        signal: active.signal,
                    });
                })
                .catch(() => {
                    if (mounted && !active.signal.aborted) rendererFailed = true;
                });
        }

        // Astro's full-page routes may be restored from the browser back-forward
        // cache without a new component mount. Destroy the old renderer on pagehide
        // and resubscribe from the canonical store on persisted pageshow.
        function restore(event) {
            if (event.persisted) activate();
        }
        window.addEventListener('pagehide', deactivate);
        window.addEventListener('pageshow', restore);
        activate();
        return () => {
            mounted = false;
            window.removeEventListener('pagehide', deactivate);
            window.removeEventListener('pageshow', restore);
            deactivate();
        };
    });
</script>

<section aria-label={'World projection for ' + quest.title} data-hydrated={snapshot !== null}>
    {#if mode === 'quest-preview'}
        <h4>3D item preview</h4>
    {:else}
        <h3>{quest.title}</h3>
    {/if}
    {#if snapshot}
        <p data-world-status={snapshot.status}>Quest: {snapshot.status}</p>
        {#if snapshot.dialogueStepId}
            <p>Dialogue step: {snapshot.dialogueStepId}</p>
        {/if}
        {#if snapshot.items.length}
            <ul>
                {#each snapshot.items as item (item.itemId)}
                    <li data-world-item={item.itemId}>
                        {item.assetId}: {item.count} owned (placement unresolved)
                    </li>
                {/each}
            </ul>
        {:else}
            <p>No mapped inventory visible for this quest.</p>
        {/if}
    {:else}
        <p>Waiting for the current game state.</p>
    {/if}
    {#if mode}
        <p>The visual preview is optional. Continue with the text quests to change progress.</p>
        <div bind:this={worldContainer} data-world-host={mode}></div>
        {#if rendererFailed}
            <p role="status">World rendering unavailable. Continue using the text quest.</p>
        {/if}
    {/if}
</section>
