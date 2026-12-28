# World integration workstream (v3.3 branch)

This is an integration spike against the authoritative DSPACE text game, not a release or
production deployment. Keep the v3.3 branch separate from main/v3.1.0 and v3.1.1; do not
publish tags, change Helm versions or image coordinates, or declare the v3.3 release cut
until the release owner decides the exact version. Bring forward subsequent approved
base-game fixes deliberately and rerun compatibility tests.

The target design is
[World's embeddable integration](https://github.com/democratizedspace/world/blob/0299afcda02ed2d53edb3789d1fae8b654aa0480/docs/design/embeddable-world-integration.md).
World is currently a private package with route-global inspection/exploration entrypoints.
The future consumable package must expose a lifecycle-bound renderer and ship exact GLBs
and manifests rather than editable Blender assets. No npm or package publication is implied.

## First contract

The experimental /play route is only a read-only readiness surface. DSPACE's Svelte store
is authoritative for the current local save: inventory currently contains aggregate counts
by catalog ID, not physical-instance IDs. The projection never invents or materializes
items, and accepts no commands. It sends only the selected supported quest's visible
status, validated dialogue step and known owned catalog counts. Locked quests suppress
details; each mount independently subscribes, receives an immutable full initial snapshot
and later snapshots, and disposes its subscription and browser refresh listeners. A mounted
preview reconciles cross-tab storage events and focus through the existing guarded
canonical game-state mirror helper (never combines partial receipts). Revision numbers are
local to the mount, not persistent save revisions. A reset/import from the store reprojects all values.
SSR and older browsers retain text content; no renderer or WebGL dependency is loaded.

The source compatibility script reads the exact World v0.7.1 Git checkout, actual exported
catalog, manifest mapping, and GLB header/length/SHA-256. It checks each mapped item against
the actual DSPACE catalog and three canonical quest JSON definitions without copying the
asset files or depending on a floating npm branch. Run:

```sh
node --test tests/worldPreviewHost.test.mjs
node scripts/verify-world-integration.mjs ../world-exact
```

The integration workflow checks the pinned external source with read-only credentials policy
and no LFS hydration. Existing PR validation is extended to v3.3; branch image publication,
semantic release and Helm publication triggers remain unchanged.

## Subsequent increments

1. Extract a native World container-mount API and qualify a packed private artifact from
   exact source. Test asset URL resolution, multiple mounts, unmount, no global input
   interception and disabled/lost WebGL. Replace the temporary textual /play readiness
   view with that package, using the same host seam. Do not copy standalone DOM scripts
   or embed the private ChatGPT site as a substitute for a package.
2. Add persistent per-instance/placement identity in DSPACE, with an explicitly reviewed
   migration from aggregate inventory. Use canonical process and quest operations;
   specify atomic/idempotent command receipts, concurrency and save/reset boundaries
   before enabling gameplay mutations. Standalone World synthetic proof is not this host.
3. Mount independently in selected text quest pages as passive orthographic displays,
   with authorized visibility and non-WebGL fallback. Verify two-way text/immersive
   behavior and no duplicate grants, process executions or physical placements.
4. Evaluate separately approved preview isolation: current owner-private ChatGPT Site
   remains a walkthrough of merged World, and a separate Sugarkube subdomain can later
   exercise DSPACE branch artifacts using isolated state, origin and credentials. No
   hostname/DNS, deployment, registry publication, service account or access change is
   part of this PR. Keep existing staging/prod release and soak unchanged.

Required before claiming integration: actual compatible packed install and two-way canonical
host journey, browser lifecycle/keyboard/touch/gamepad/accessibility/performance,
persistence/placement parity, and an approved isolated deployment.
