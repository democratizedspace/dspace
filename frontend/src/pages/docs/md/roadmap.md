---
title: 'Roadmap'
slug: 'roadmap'
---

This roadmap keeps legacy v3 milestone checklist phrasing for historical continuity and also calls out
current shipped status where relevant.

## 2026

- [ ] [custom quests](/docs/custom-quest-system) (historical milestone: shipped in April 2026)
- [ ] 10x more quests (historical milestone: shipped in April 2026)
- [ ] Top-down isometric base building prototype (late 2026 target, shifted beyond launch)
- [ ] [DSPACE v3.1.0 release](/docs/changelog/20261101) (unpublished draft; November 1, 2026 tentative, readiness first): token.place default `/chat` path and
      observability release gates remain active until staging evidence, immutable artifacts, and
      production promotion are recorded

## 2027 and beyond

- [ ] guilds (full membership mechanics beyond the current Metaguild framing)
- [ ] locations gameplay systems
- [ ] smarter dChat with deeper live game-context awareness
- [ ] Multiplayer remains a long-term research area; updates will follow once prototypes reach
      community testing

## Long-term gameplay vision

DSPACE begins on Earth, with the player's house as the starting point for learning and building.
The longer-term progression is to develop the infrastructure needed to live beyond Earth, rather
than treating space exploration as an isolated milestone. The v3.1.1 documentation should make
this direction explicit; it does not commit to shipping any of the later gameplay stages in v3.1.1.

1. **Earth and the home.** Build a foundation through practical quests, energy, fabrication,
   aquaria, agriculture, resource storage and everyday infrastructure.
2. **Sustainable systems and closed resource loops.** Expand the base into interconnected systems
   that can account for the resources they consume and create over time. The tentative v3.2.0 scope
   includes base-building and a measured aquarium water-volume pilot; these are foundations, not
   a complete ecosystem or space-habitat simulation.
3. **Access to orbit.** Progress toward in-game launch vehicles and travel from Earth into orbit.
   The current educational model-rocketry content is not playable orbital or space-based suborbital
   travel; the latter remains future gameplay.
4. **Build and inhabit space habitats.** Develop orbital habitats and eventually bases on the Moon
   and Mars. Resource loops, power, storage, life support, fabrication and operations learned on
   Earth should remain meaningful while players build and inhabit these locations.

This is a direction of travel, not a release calendar. Each stage needs its own design, prototype
and qualification before it becomes a shipped feature. See [About DSPACE](/docs/about) and
[our mission](/docs/mission) for the educational context.

## Shipped in v3 (April 2026)

- [x] DSPACE v3 released
- [x] OpenAI-backed NPC chat personas shipped in `/chat` for v3.0
- [x] Utility destinations shipped in the More menu (`/stats`, `/leaderboard`, `/titles`,
      `/toolbox`, `/settings`, `/gamesaves`, `/cloudsync`, `/contentbackup`)

See [v3 release state](/docs/v3-release-state), the
[April 2026 changelog](/changelog#20260401), and the
[v3.1.0 observability gate](../../../../../docs/design/observability-v3.1.md) repository
design document for active release planning details.

## Historical milestones

### 2025

The bulk of 2025 was spent developing and stabilizing DSPACE v3 for 2026 delivery.

### 2024

Maintenance and groundwork leading into v3.

### 2023

- [x] in-game guided model rocket hop (servo + camera upgrade)
- [x] AI-enabled NPCs (chat supports persona-powered conversations)
- [x] content update (suborbital launch checklist for rockets)
- [x] [DSPACE v2 release notes](/changelog#20230630)

### Early releases (2022-2023)

- [x] goldfish aquarium
- [x] rocket with a parachute
- [x] dSolar
- [x] basic income
- [x] EV charger
- [x] carbon offsets
- [x] 1kwh battery
- [x] Big [docs](/docs) update
- [x] Make a test print
- [x] [Quest system](/docs/quest-trees)
- [x] [Docs page](/docs)
