# World integration workstream (v3.3 branch)

This is an integration spike against the authoritative DSPACE text game, not a release or
production deployment. Keep the v3.3 branch separate from main/v3.1.0 and v3.1.1; do not
publish tags, change Helm versions or image coordinates, or declare the v3.3 release cut
until the release owner decides the exact version. Bring forward subsequent approved
base-game fixes deliberately and rerun compatibility tests.

The target design is
[World's embeddable integration](https://github.com/democratizedspace/world/blob/ca8e61b0a88eee466e24beca63e0d1f18b715023/docs/design/embeddable-world-integration.md).
The v0.15.0 upstream renderer package is private, but its reviewed source is public.
The integration uses the exact packed runtime, not an npm registry publication or private
Site embed. No new gameplay authority is introduced.

## Read-only renderer slice

The experimental `/play` route mounts an immersive homestead spectator and retains three
text projections. The real text quest pages for `welcome/howtodoquests`, `energy/solar` and
`energy/charge-controller-setup` mount passive orthographic examples of authorized owned
items. Both use the same initialized canonical Svelte store, not a second save or renderer
state. SSR renders independent text, including a truthful waiting state before hydration.

The client constructs a synchronous read-only `subscribe` adapter within the Svelte island;
no functions or live saves cross Astro's serialized props. The renderer receives only the
selected quest's visible status, validated dialogue step, known owned catalog counts, and
explicit unresolved placement. Locked quests suppress all counts and asset work. The welcome
spectator can view the enclosed homestead, but no canonical door or ocean-reveal permission
exists in this slice, so the host always supplies closed doors and concealed ocean. Movement,
camera and settings are presentation only; the adapter has no command or persistence method.

Each mount has an opaque ephemeral session and monotonically increasing local revisions.
Import, reset, rollback, credential-epoch change and accepted cross-tab mirror replacement
rotate the session; the latter is deliberately conservative because a mirror can represent a
replacement. A long-lived selection is renewed before the package’s bounded retired-session
limit. Never infer placement, ownership, or narrative grants from visuals. The existing
mirror reconciliation guard rejects partial receipts. Disposal aborts pending work, releases
World and unsubscribes the independent text overlay and refresh listeners. Native route
pagehide disposes the renderer; a persisted pageshow reinitializes from the current store.

## Exact package provenance

The dependency is pinned to World commit `ca8e61b0a88eee466e24beca63e0d1f18b715023`, tree
`9108b9beed5421a0dd365f02c12ae409eb8a01d5`, qualified by World #34 and natural main CI.
A clean local `npm pack --ignore-scripts` from that source produced a deterministic 724607-byte
artifact with 48 regular files (15 self-contained GLBs and no editable Blender sources).
The reviewed archive's exact SHA-256, integrity and per-member byte hashes are preserved in
`frontend/vendor/world-0.15.0-provenance.json`. The local archive is a reference artifact,
not a binary committed to DSPACE or published to a registry.

The ordinary pnpm Git dependency uses the full immutable commit, resolving to the exact
GitHub source tarball URL in the lockfile. A separate installed-package check matched all 48
members to the reviewed local pack, with no extra files. Before every frontend production
build and the production dependency container stage, `verify-world-installed.mjs` requires
the exact member set, sizes and SHA-256 values and fails on any addition, omission, symlink,
or alteration. Thus the source transport cannot silently broaden the distributed runtime or
replace qualified assets, and no new Git LFS, credentials, registry publication, or tool
permissions are needed. Update the source pin, provenance and lockfile together in a later
explicitly reviewed integration increment.

```sh
node --test tests/worldPreviewHost.test.mjs tests/worldPackagePin.test.mjs
node scripts/verify-world-integration.mjs ../world-exact
node frontend/scripts/verify-world-installed.mjs
```

The existing v3.3 integration workflow checks the pinned checkout with read-only credentials
policy and no LFS hydration; it compares every packed member to the exact source and canonical
catalog mappings. The ordinary E2E group exercises the actual served Astro production build,
not a standalone custom ESM fixture. Browser checks must demonstrate real canvas activation,
metadata resolution, truthful locked/no-asset fallback and same-store text ownership. A source
or pack pass does not establish deployment or a completed playable game.

## Subsequent increments

1. Add persistent per-instance/placement identity in DSPACE, with an explicitly reviewed
   migration from aggregate inventory. Use canonical process and quest operations; specify
   atomic/idempotent command receipts, concurrency and save/reset boundaries before enabling
   gameplay mutations. Standalone World synthetic proof is not this host.
2. Verify two-way text/immersive commands and no duplicate grants, process executions or
   physical placements once the separately authorized command capability exists. Preserve
   compact passive text controls and accessible non-WebGL fallback.
3. Evaluate separately approved preview isolation. No hostname/DNS, deployment, registry
   publication, service account or access changes are part of this slice. Keep existing
   staging/prod release and soak unchanged.

Required before claiming full playable integration: actual compatible packed install and
host browser lifecycle/input/accessibility/performance, two-way canonical quest progression,
persistence/placement parity, and an approved isolated deployment.
