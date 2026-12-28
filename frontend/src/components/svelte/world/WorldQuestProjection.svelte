<script>
    import { onMount } from 'svelte';
    import {
        ready,
        state,
        syncGameStateFromLocalIfStale,
    } from '../../../utils/gameState/common.js';
    import { subscribeWorldQuest } from '../../../utils/world/previewHost.mjs';

    export let quest;

    let snapshot = null;
    let unsubscribe;
    let mounted = false;

    // Use the same guarded canonical mirror reconciliation as the text quest UI.
    // A storage event may arrive before all mirror keys agree; the canonical helper
    // rejects partial receipts, and subsequent storage events or focus recheck.
    function refreshFromCanonicalMirror() {
        if (mounted) syncGameStateFromLocalIfStale();
    }

    onMount(() => {
        mounted = true;
        void ready.then(() => {
            if (!mounted) return;
            window.addEventListener('storage', refreshFromCanonicalMirror);
            window.addEventListener('focus', refreshFromCanonicalMirror);
            refreshFromCanonicalMirror();
            unsubscribe = subscribeWorldQuest({
                source: state,
                quest,
                onSnapshot: (next) => {
                    snapshot = next;
                },
            });
        });
        return () => {
            mounted = false;
            window.removeEventListener('storage', refreshFromCanonicalMirror);
            window.removeEventListener('focus', refreshFromCanonicalMirror);
            unsubscribe?.();
        };
    });
</script>

<section aria-label={'World projection for ' + quest.title} data-hydrated={snapshot !== null}>
    <h3>{quest.title}</h3>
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
</section>
