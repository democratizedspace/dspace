# Continuous processes and aquarium water accounting (v3.2.0 design)

Status: proposed design for the v3.2.0 pilot, after v3.1.1 qualification. This is a planning document,
not an implementation, a deployed feature, a release acceptance result, or a new v3.1.x gate.

## Problem and scope

DSPACE represents work with timed processes that consume inputs and produce outputs. Some real-world
systems instead change as time passes, even while the player is elsewhere. An aquarium is a useful
first example: water evaporates continuously, and the player periodically adds conditioned water to
restore the desired water level. Volume should be a meaningful measurable quantity, not an implicit
property of the inventory item name.

The longer-term game vision extends from Earth-based homes to space habitats, the Moon and Mars.
Measurable resource flows are a reusable foundation for that direction; spacecraft, launches,
habitats and expanded ecosystem simulation are not deliverables of this pilot.

The v3.2.0 pilot introduces two process categories:

- **Discrete processes:** the existing default. An operation has a finite start/end lifecycle (it
  may have a nonzero duration), with bounded inputs and outputs at defined lifecycle transitions.
  Existing process definitions and saved discrete process behavior remain compatible. Top-off is a
  normal discrete process, not a continuous process or an automatic controller.
- **Continuous processes:** an explicitly enabled process accrues resource consumption and creation
  over elapsed active simulation time with a base granularity of one second. A continuous definition
  has **no duration field** or scheduled completion: it remains enabled indefinitely while its
  eligibility conditions hold. It does not wait for a final Collect action before accounting for an
  interval, and it does not create a separate inventory transaction for every wall-clock second.

The first continuous process is evaporation from an opted-in aquarium. The first interacting
discrete process transfers a measured quantity of conditioned water from a source into that
aquarium. The pilot includes water-level presentation and additional quests in the existing
`aquaria` tree. No actual aquarium hardware, pump control, autonomous refill, network service,
cloud scheduler, or production deployment is in scope.

## Current mechanisms and why they cannot be reused unchanged

The existing [item container design](item-containers.md) provides a good starting point:

- Catalog `itemCounts` is a zero-valued allowlist of stored item IDs, not the player's mutable
  balance. The savings jar (the dUSD piggy-bank example) uses this for dUSD.
- `gameState.itemContainerCounts` holds stored amounts by **catalog item ID**, not by instance. Two
  copies of the same savings jar are not two independently addressed runtime balances today.
- `savings-jar-deposit` and `savings-jar-break` in `frontend/src/pages/processes/base.json` use
  `itemCountOperations` (`deposit`, `withdraw` or `withdraw-all`). A withdrawal creates loose
  inventory. Evaporation must not use that withdrawal path to create recoverable water in inventory.
- `frontend/src/utils/gameState/itemContainers.js` provides the existing stored-item allowlist and
  balance helpers. `frontend/src/utils/gameState/processes.js` uses one process record per process
  ID, timestamps, pause/resume timing, a consume snapshot, and a discrete Finish/Collect path.
  Neither the process ID nor the catalog item ID uniquely identifies an individual aquarium.
- `frontend/src/utils/gameState/common.js` persists game state with checksums, managed serialized
  mutations and an IndexedDB authority, with a best-effort localStorage fallback. Current process
  lifecycle functions are not an atomic continuous ledger. The new accounting must use the durable
  mutation authority instead of assuming existing separate save/burn calls are transactional.
- Quest dialogue can require container-scoped items via `requiresItems[].containerItemId` in
  `frontend/src/pages/quests/jsonSchemas/quest.json` and `itemRequirements.js`; that gate addresses a
  catalog balance, not a particular aquarium instance or evidence of a new operation.

The source already has `aquaria/top-off` (Top Off Evaporated Water) after `aquaria/water-change`.
It teaches the existing conditioned-bucket, siphon and temperature-reading workflow, but its
completion does not calculate or change an actual water volume. Existing catalog entries include
`aquarium (150 L)`, `Walstad aquarium (80 L)`, a 19 L (5 gal) empty bucket, and a 19 L bucket of
dechlorinated tap water. Processes such as `prepare-aquarium`, `assemble-walstad-tank`,
`bucket-water-dechlorinated`, `partial-water-change` and `log-walstad-temperature` are discrete.
They remain unchanged until an explicitly reviewed compatibility plan connects them to the new
accounting. In particular, a nominal tank size is not proof that an existing legacy tank actually
holds that volume.

## Data model and resource conservation

Reuse the item-container vocabulary and catalog allowlist. Add opt-in instance-addressed storage
for water-accounted containers rather than redefining existing `itemContainerCounts` or replacing
its savings-jar semantics. The following names and layouts are illustrative, not accepted schemas:

| Scope                         | Required meaning                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Container catalog             | Allowed resource types, unit dimension and supported capacity metadata; defaults still describe capabilities, not live contents.                             |
| Container instance            | Stable instance ID, catalog item ID, ownership, maximum usable water capacity, desired fill level, and stored water quantity.                                |
| Continuous process definition | Explicit kind (no duration), resource input/output rate(s), source/sink or destination, eligibility conditions, and versioned parameters.                    |
| Continuous process run        | Stable run ID, bound aquarium instance ID, definition/version, enabled/running/paused/resource-blocked/stopped state, time cursor and fractional remainders. |
| Discrete top-off receipt      | Unique operation ID, source and destination instance IDs, actual transferred volume, timestamp/checkpoint, and prior/resulting balances.                     |

The pilot should support two independent instances of the same catalog item and one evaporation run
per aquarium, never aggregate their water. Catalog capability, inventory ownership and instance
identity must all be validated by the mutation layer; UI selection is not an authority. A new tank
is registered explicitly, and its measured initial fill is created only through a reconciled
resource transfer or a separately specified initial allotment with its origin recorded. Merely
owning an aquarium item, importing an old save or loading a catalog must not create water or start
an evaporation process. Item transformations and removal must address the same instance and either
preserve its water/run explicitly or account for the disposal of water and close the run; no orphan
water or background run survives a deleted container. Keep unsupported transformations out of the
pilot rather than duplicating an item that represents an active aquarium.

Use a defined volume dimension and integer subunits (suggested millionths of a liter, where 1 L = 1,000,000
volume units). Rates are rational quantities per second; carry integer remainders rather than rounding
each read or repeatedly adding binary floating-point liters. Capacity, balance and desired level are
nonnegative; desired level cannot exceed usable capacity. Enforce bounded integer arithmetic and
reject non-finite values, overflow, incompatible resource units or unsupported
content definitions. If a wider integer type is needed, define a canonical serializable encoding and
migration before persisting it. Visible liters or milliliters are display values, not a second
source of truth.

Evaporation consumes water from a single aquarium, with an explicit environment sink. In the pilot,
that sink is a recorded loss, not a tradable inventory item, a recoverable deposit or a new air
chemistry or condensation model. Continuous processes in general may create resources; define
output destinations and capacity before applying a rate. If a multiple-resource process is later
introduced, only the actual supported amount of work can consume inputs and create outputs. An
atomically rejected or zero-work tick cannot mint outputs. Define stable conflict ordering and
input availability rules before enabling competing continuous runs over the same resource; the
single-run-per-tank pilot avoids that ambiguity.

Water accounting invariant, for a measured system boundary:

`waterAfter = waterBefore + explicitExternalInput - evaporationLoss - explicitExternalOutput`

Here water includes the measured refill source and aquarium. A top-off transfers water internally
and therefore does not change their total. A source bucket conversion is an explicit transfer from
an existing inventory representation, not a new external input. For each committed event, require
that no balance is negative, no capacity is exceeded, and no amount is simultaneously owned by two
representations. A rejected mutation leaves all balances, cursors, receipts and inventory unchanged.

## Deterministic time accounting

One second (1,000 ms) is the base simulation step, not a UI polling mandate. A reconciler evaluates
elapsed active time from persisted checkpoints, advances full seconds and carries the partial-second
remainder. Each run uses the same definition version and parameters throughout that checkpoint
interval. Record explicit rate changes as boundaries, not retroactive edits to past time.

Apply a version change only at a whole active-second boundary. If a second is in
progress, finish it at the old rate before switching. Reconcile to that boundary
under the old version, then convert the remaining fraction exactly with checked
integer arithmetic: `newRemainder = rateRemainder * newDenominator / oldDenominator`.
Validate both rates first. If the conversion overflows or is not integral, reject
the change without altering the old checkpoint or rate. Otherwise commit the
boundary, old and new versions, exact conversion policy, converted remainder and
updated balances atomically. Subsequent elapsed time uses the new version.
With old denominator 4 and stored remainder 1, test that denominator 8 yields remainder 2
and denominator 3 is rejected. With stored remainder 0, both changes yield remainder 0.

Before calculating evaporation, require integer values with `numerator >= 0`,
`denominator > 0`, `0 <= rateRemainder < denominator` and `0 <= timeRemainderMs < 1000`.
Reject invalid inputs without advancing the checkpoint. A zero rate cannot qualify an observation.

For a fixed-rate evaporation run, with elapsed active milliseconds `elapsedMs`, previous
partial-second remainder `timeRemainderMs`, loss rate `numerator / denominator` volume units per second,
previous rate remainder `rateRemainder`, and current tank volume `volume`, calculate:

```text
activeMs = timeRemainderMs + elapsedMs
seconds = floor(activeMs / 1000)
nextTimeRemainderMs = activeMs mod 1000
rateUnits = rateRemainder + seconds * numerator
requestedLoss = floor(rateUnits / denominator)
nextRateRemainder = rateUnits mod denominator
actualLoss = min(volume, requestedLoss)
volumeAfter = volume - actualLoss
```

Use checked integer arithmetic (or equivalent bounded quotient/remainder decomposition). In the
fixed-rate pilot, aggregating many elapsed seconds at once is equivalent to applying each second
individually; no per-second loop or timer is needed. Derive elapsed time and commit its cursor,
remainders, actual loss and resulting water balance together. The persisted cursor advances even
if the tank is already empty. Once the tank runs dry, cap the actual loss at available water,
clear unpaid loss plus the partial-second and fractional rate remainders, and enter an explicit
resource-blocked state. Continue moving the observed time cursor while dry, without accruing active
time or charging dry-interval losses against a later refill. If still enabled, the discrete refill
re-evaluates eligibility and resumes water accounting at its own committed boundary. This does not
create a new run or set a completion time.

For illustration only (not a chosen game-balancing or real aquarium evaporation rate): a tank
containing 80 L loses 25 volume units per two seconds. Four seconds removes 50 volume units; two
separate one-second observations remove 12 then 13 volume units, with the same 25 volume unit result
as a single two-second reconciliation. A 24-hour uninterrupted interval would request 1.08 L of
loss, limited to the available volume. The pilot's actual rate, desired fill level, player time
scale and threshold for a useful tutorial require balancing and review; do not infer them from
this example or from the real-life aquarium named in the catalog.

### Offline catch-up, clock and lifecycle

- Load/reload and tab focus reconcile from the durable time cursor, including elapsed time while
  the game was closed, rather than trusting timer callbacks. Rendering may display a projected
  balance, but a process or quest gate uses a reconciled committed state. No background browser
  execution is required for offline progress.
- Reconcile the target tank to the effective event timestamp before performing a discrete refill,
  pause, resume, rate change or removal. Full elapsed ticks at that timestamp precede the discrete
  operation; future ticks see the post-operation balance. Use one logical timestamp per operation.
- Active time excludes explicit intentional simulation pause intervals, not browser suspension or
  leaving the page. Pause first reconciles active time and persists state, resume establishes a new
  clock origin without replaying paused time, and fractional active time is retained. Whether a
  player-facing pause is permitted for passive evaporation is a game-design choice; it must not
  silently stop because a component unmounts. A discrete top-off's pause/cancel behavior remains
  separate from passive evaporation.
- While running, elapsed time is nonnegative. Backward clock changes must not rewind the durable
  cursor or duplicate previously applied seconds. Reconcile only when a valid time observation
  advances the cursor. Use monotonic in-session observations where available and a persisted wall
  clock checkpoint for offline gaps. Do not pretend client time is trusted server time.
- A large forward gap must be processed in bounded work, not trigger millions of writes, and must
  never drive negative volume. For the fixed-rate pilot use the closed-form accumulation and the
  available-volume cap. Decide and document a supported wall-clock gap/clock anomaly policy before
  implementing; any intentionally deferred interval remains visible and auditable, never silently
  erased or repeatedly applied. Invalid timestamps must produce a recoverable failure, not a
  free refill, reset or loss of the cursor.
- Explicitly enabling a continuous process creates an indefinite run only for an eligible owned
  container; disabling closes that run after reconciliation. Restart is explicit, with a new run ID
  and cursor; it must not reset the tank balance. Insufficient input or unavailable output capacity
  blocks active accumulation with a visible reason, without disabling the run; eligibility is
  rechecked at a committed resource mutation. Duplicate starts for the same active aquarium are
  rejected or idempotent. No automatic new run is created when timing, validation or storage fails.

## Atomic persistence and recovery

Treat each reconciliation or discrete operation as a managed mutation against a fresh authoritative
snapshot. In a single durable work unit, validate ownership, definition version, cursor, capacity,
resource availability and expected state checksum; update source, sink/destination, container and
inventory balances plus the associated cursor/receipt. An interrupted transaction must either
commit all of these fields or preserve the old checkpoint. A retry of a committed operation ID must
not transfer water or claim a receipt twice. On a stale checksum or conflicting tab, reload current
committed state and recompute from the new cursor; do not replay an obsolete delta.

Serialize mutations across tabs using the existing managed storage model and handle a failed
checkpoint without presenting an optimistic view as an accepted balance. If durable IndexedDB
storage or required serialization is unavailable, the pilot must fail closed for these metered
mutations with a clear recovery action. Existing best-effort gameplay fallback behavior outside the
pilot is not changed. Do not use an unchecked localStorage value as an independent authority over
metered balances. Include the new state in schema validation, checksums, import budgets and
backup/restore/cloud-sync compatibility. Old saves without metered containers remain playable with
no fabricated contents or active runs. A deliberate restore must establish an explicit recovered
cursor/definition version policy and must not merge two competing elapsed-time histories or invent
water. Preserve rollback/compatibility of old clients or explicitly gate unsupported imports until
the implementation establishes safe handling.

## Discrete refill lifecycle

The existing 19 L conditioned-water bucket item supplies a familiar in-game source. An implementation
may convert a whole eligible inventory bucket into an instance-addressed measured source with exactly
19 L of water and the corresponding bucket ownership; that conversion consumes the inventory bucket
representation once. The partial remaining water belongs to the source, never both the source and
an inventory count. Closing an emptied source may return exactly one empty bucket, but must never
return both that bucket and its former filled representation. Existing fractional legacy bucket
counts must not be rounded up or silently reinterpreted; explicitly account for them in a reviewed
compatibility strategy or leave them unchanged and unsupported by the pilot conversion. No existing
legacy process recipe or bucket quantity is automatically migrated.

The player selects a target instance and conditioned source, observes its reconciled volume, and
chooses a bounded transfer up to the deficit below the desired fill level. At completion of the
discrete process, settle intervening evaporation first, revalidate the transfer and apply it once.
If source water or destination headroom changed during the process, the pilot should reject and
require a newly acknowledged amount rather than hide a short transfer, silently overflow, or create
water. If the process is timed, specify reservation/release or fresh validation semantics before
starting it; cancellation must not move water. Show actual transferred volume and remaining source
volume. Example: 1.08 L deficit + 19 L available source means transferring 1.08 L and retaining
17.92 L, not consuming an entire bucket to add an arbitrary amount. No autonomous refill or second
continuous process competes with evaporation during this pilot.

In game, source eligibility comes from the conditioned-water catalog capability, not the player's
claim that an arbitrary resource is safe. The legacy recipe and dialogue are game abstractions;
this design neither validates those as real aquarium water-treatment advice nor controls physical
hardware.

## Aquaria quest additions and presentation

Preserve current `aquaria/top-off`, its prerequisite/reward and existing completionist requirements.
Add a proposed follow-on branch under the existing aquaria quest tree after that introduction.
Names and sequencing below are design proposals; validate actual quest IDs, difficulty, dependency
closure, hardening scores, documentation and generated manifests at implementation time.

| Proposed quest                 | Player experience and completion evidence                                                                                                                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aquaria/measure-water-level`  | Register a measured tank, explicitly fill it from an eligible measured source, and inspect its current/desired/max water volume. Verify the committed balance belongs to that instance.                                            |
| `aquaria/observe-evaporation`  | Observe the first positive committed loss after quest entry on the selected tank. Explain how continuous loss differs from a discrete action.                                                                                      |
| `aquaria/restore-water-level`  | Prepare an eligible refill source and complete a discrete measured top-off, checking the actual transferred quantity, target level, remaining source, and absence of overflow. Verify a fresh committed transfer on the same tank. |
| `aquaria/maintain-water-level` | Revisit after elapsed time (including a closed-page or reload example), reconcile, and repeat the measured refill without replaying old loss. Verify distinct checkpoint/transfer evidence, not stockpiled generic items.          |

On entry to a loss gate, reconcile through the entry time and atomically save the selected
tank ID, run ID, quest attempt ID and resulting checkpoint sequence as the baseline.
Require a positive rate and available water. A rate of 1/4 unit per second with zero
remainder takes four active seconds to register the first unit. Zero-loss checkpoints
advance time without completing the gate.

For that attempt, save the first later checkpoint with `actualLoss > 0` as a bounded
receipt in the same transaction as the water change. Include the three IDs, previous and
new sequence numbers, interval boundaries and actual loss. Require the previous sequence
to be at least the baseline and the interval to start at or after entry. Advance quest
progress and mark the receipt consumed atomically with that write. Retries and duplicate
delivery cannot grant progress twice. Keep one receipt per gate and attempt, replacing it
on a new attempt. A tank or run change requires a fresh baseline. Test failed commits,
stale receipts, zero rates, negative numerators and denominators at or below zero.

A quest gate must refer to the selected aquarium and actual committed post-entry event/checkpoint,
not merely possession of the correct bucket or a stale temperature-reading item. Extend the
existing quest/instance evidence schema as needed and add proof against pre-satisfied or repeated
gates. Do not introduce a hidden dependency on the pilot for players using old saves. Whether
these quests enter later completionist awards is a separate release-scope decision.

The aquarium item/detail view should show current volume, target and capacity, water deficit, rate,
run status, last reconciled simulation time and discrete top-off action/receipt. Multiple identical
catalog items must be distinguishable. The continuous process view explains why evaporation has no
traditional Collect action, and links to the measured top-off process and aquaria quests. Offscreen
or paused rendering does not alter timing. Integrate with the new v3.1.1 wiki navigation after that
release, rather than adding a new documentation completeness requirement to its QA plan.

## Acceptance and test design for implementation

The following are proposed v3.2.0 pilot acceptance criteria, not checked results:

1. Source/schema tests keep absent process kind discrete by default; existing discrete timing,
   input burn, Collect, cancel, pause/resume, savings-jar deposits/withdrawals and old saves retain
   behavior. New kind/units/allowlist references validate strictly; invalid data fails closed. Continuous definitions reject a duration field, never schedule completion, and distinguish resource-blocked from explicitly paused or disabled.
2. Pure ledger tests compare one-second steps, irregular observation partitions, and one long
   offline catch-up for the same total active time. Verify fractional seconds and rational rate
   remainders, pause/resume boundaries, rate version changes, clock rollback/forward anomalies,
   zero loss, stop/restart, dry-tank saturation, no dry-interval debt and checked overflow.
3. Conservation tests cover explicit initial fill, insufficient source, capacity/target checks,
   exact and partial refill, cancelled/rejected transfers, empty-bucket return once, and preservation
   of any legacy fractional bucket counts. Assert total measured water changes only by recorded
   external input/output or actual evaporation loss; no negatives, overflows or duplicated water.
4. Persistence and race tests use actual IndexedDB transactions with forced failures before commit,
   retries after commit, stale competing tabs, reloads, and source/destination changes during a
   discrete process. Verify replay-safe receipts/cursors and independent identical tank instances;
   test unavailable durable storage without weakening existing fallback gates.
5. Browser journey: acquire and register a tank/source, observe loss after elapsed active time,
   top off discretely, reload or simulate a closed interval, observe reconciled loss, refill again,
   and confirm balances and quest evidence persisted. Cover UI unit display, separate tank identity,
   invalid/raw source, empty tank, insufficient quantity, stale/failed storage and responsive UI.
   Use a controlled test clock or isolated fixture; neither wait real days nor operate hardware.
6. Quest validation checks acyclic prerequisites, valid links/process references, hardening score,
   and actual post-entry instance-bound receipts. Include deterministic generated manifests and wiki
   links, ensure current `aquaria/top-off` and old completionist gates are preserved, and prevent
   completion from pre-existing generic inventory. See [quest process necessity simulation](quest-process-necessity-simulation.md).
7. Performance: a single multi-day fixed-rate reconciliation is bounded by the active run count,
   rather than elapsed seconds; no growing per-second transaction log or mounted timer per tank.
   Benchmark representative multiple tanks and slow-device reload; define numeric budgets before
   implementation and retain the same deterministic results under batching.

## Deferred and unresolved choices

- Select actual evaporation rates, usable tank capacity and target levels, tutorial pacing, water
  subunit/serialization and supported clock gap policy. Define any future time acceleration or
  explicit simulation pause behavior without enabling inadvertent offline bypass.
- Choose the exact instance-ownership schema and migration/import/version contract before assigning
  stable content IDs; define how legacy stacked items and tank transformations enter or leave the
  metered model. Existing saves must not silently acquire or lose water.
- Water chemistry/concentration, dissolved oxygen, salinity, temperature-dependent rates, plant
  growth, animal health or mortality, substrate and ecological effects are deferred until after the
  initial v3.2.0 pilot. This feature establishes only measurable water volume and resource timing;
  a dry tank does not simulate livestock death. No hidden damage or biological effects are implied.
- Later continuous processes may convert several resources, share inputs, create byproducts, or
  interact with real gameplay systems. Define deterministic conflict ordering, output-capacity
  constraints and versioned balancing before enabling them. Autonomous game refill and all
  physical hardware integration are separately scoped, not part of this pilot.
