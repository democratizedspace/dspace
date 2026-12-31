// Read-only presentation projection. Never forwards a DSPACE save or mutator.
export const WORLD_SOURCE = Object.freeze({
    revision: 'ca8e61b0a88eee466e24beca63e0d1f18b715023',
    version: '0.15.0',
});

const mappedItems = Object.freeze([
    {
        id: 'a5395e29-1862-4eb7-8517-5d161635e032',
        asset: 'smart-plug',
        quests: ['welcome/howtodoquests'],
    },
    {
        id: 'cfe87611-623a-45b0-9243-422cd8a73a16',
        asset: 'battery-pack-200wh',
        quests: ['energy/solar', 'energy/charge-controller-setup'],
    },
    {
        id: '02b32152-a7b2-458e-9643-7b754c722165',
        asset: 'portable-solar-panel',
        quests: ['energy/solar', 'energy/charge-controller-setup'],
    },
    {
        id: '67a682f8-a8a4-4a14-8806-5ccd3620fd3b',
        asset: 'solar-charge-controller',
        quests: ['energy/solar', 'energy/charge-controller-setup'],
    },
    {
        id: '3720a674-e205-4950-aa1d-b10dca1885ca',
        asset: 'small-solar-enclosure',
        quests: ['energy/solar'],
    },
    {
        id: '0ccc4a37-b719-4f7c-ba73-9e4becdcd778',
        asset: 'fused-cable-kit',
        quests: ['energy/charge-controller-setup'],
    },
]);

export const WORLD_QUEST_IDS = Object.freeze([
    'welcome/howtodoquests',
    'energy/solar',
    'energy/charge-controller-setup',
]);

function own(object, key) {
    return object && Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Project only accepted catalog counts and known dialogue progress; no inferred placements. */
export function projectWorldQuest(gameState, quest) {
    if (!WORLD_QUEST_IDS.includes(quest?.id)) throw new Error('Unsupported World quest');
    const progress = own(gameState?.quests, quest.id);
    const locked = (quest.requiresQuests ?? []).some(
        (id) => own(gameState?.quests, id)?.finished !== true
    );
    const status = locked ? 'locked' : progress?.finished === true ? 'completed' : 'available';
    const step =
        !locked && quest.dialogue.some((entry) => entry.id === progress?.stepId)
            ? progress.stepId
            : null;
    const items = locked
        ? []
        : mappedItems.flatMap(({ id, asset, quests }) => {
              if (!quests.includes(quest.id)) return [];
              const count = own(gameState?.inventory, id);
              return Number.isFinite(count) && count > 0
                  ? [Object.freeze({ itemId: id, assetId: asset, count, placement: 'unresolved' })]
                  : [];
          });
    return Object.freeze({
        schemaVersion: 1,
        questId: quest.id,
        status,
        dialogueStepId: step,
        items: Object.freeze(items),
    });
}

/**
 * Full immutable snapshots, with subscribe-and-initial synchronous delivery (Svelte store
 * contract). Revision is local to this mount, not a persisted gameplay revision. No commands,
 * credentials, saves, raw state, or inferred instance IDs escape this boundary.
 */
export function subscribeWorldQuest({ source, quest, onSnapshot }) {
    let active = true;
    let previous;
    let revision = 0;
    const unsubscribe = source.subscribe((gameState) => {
        if (!active) return;
        const projection = projectWorldQuest(gameState, quest);
        const key = JSON.stringify(projection);
        if (key === previous) return;
        previous = key;
        onSnapshot(Object.freeze({ ...projection, revision: ++revision }));
    });
    return () => {
        if (!active) return;
        active = false;
        unsubscribe();
    };
}

/**
 * Package adapter constructed only in the hydrated client. The bound canonical
 * quest is the only permissible selection. An opaque session is regenerated on
 * authoritative replacement and is independent of account/credential identifiers.
 */
export function createWorldHostAdapter({
    source,
    quest,
    mode,
    readEpoch,
    createSessionId,
    onSessionLimit,
}) {
    if (
        !WORLD_QUEST_IDS.includes(quest?.id) ||
        !['quest-preview', 'immersive-preview'].includes(mode)
    ) {
        throw new Error('Unsupported World host selection');
    }
    if (mode === 'immersive-preview' && quest.id !== WORLD_QUEST_IDS[0]) {
        throw new Error('Immersive preview is limited to the welcome homestead');
    }
    return Object.freeze({
        subscribe(onSnapshot, selection) {
            if (selection.questId !== quest.id) throw new Error('World quest is not authorized');
            let active = true;
            let previous;
            // Allocate the first opaque session before registering the store
            // callback so an unavailable secure RNG cannot leak a subscription.
            let epoch = readEpoch();
            let sessionId = createSessionId();
            let revision = 0;
            let sessions = 1;
            const unsubscribe = source.subscribe((gameState) => {
                if (!active) return;
                const nextEpoch = readEpoch();
                if (nextEpoch !== epoch) {
                    epoch = nextEpoch;
                    sessionId = createSessionId();
                    // The package bounds retired sessions per selection. Renew the
                    // same authorized selection before reaching that hard ceiling.
                    if (++sessions === 32) onSessionLimit?.();
                    revision = 0;
                    previous = undefined;
                }
                const projection = projectWorldQuest(gameState, quest);
                const key = JSON.stringify(projection);
                if (key === previous) return;
                previous = key;
                // No canonical placement, door, or ocean-reveal authority exists
                // in this host slice. The read-only welcome spectator starts in
                // the enclosed homestead; never infer narrative from inventory.
                const scene =
                    mode === 'immersive-preview' && projection.status !== 'locked'
                        ? Object.freeze({
                              homesteadAllowed: true,
                              revealOcean: false,
                              openDoors: Object.freeze([]),
                          })
                        : undefined;
                onSnapshot(
                    Object.freeze({
                        ...projection,
                        sessionId,
                        revision: ++revision,
                        ...(scene ? { scene } : {}),
                    })
                );
            });
            return () => {
                if (!active) return;
                active = false;
                unsubscribe();
            };
        },
    });
}
