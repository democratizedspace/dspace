// Read-only presentation projection. Never forwards a DSPACE save or mutator.
export const WORLD_SOURCE = Object.freeze({
    revision: '0299afcda02ed2d53edb3789d1fae8b654aa0480',
    version: '0.7.1',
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
