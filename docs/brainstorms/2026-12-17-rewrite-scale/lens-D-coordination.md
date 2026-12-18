# D · Distributed publication of complete cuts

**Move the work to independent projection Durable Objects and let one conditional root commit their proofs.** The root must know which owners participated, what contiguous intervals they covered, and exactly which immutable fragments represent them. The root can verify those facts without sorting a single business document. This gives us a direct experiment in horizontal scaling while retaining one visible namespace.

The [local fan-in driver](../../../poc/mutation-parquet/fanin.mjs) already tests 10 and 100 sources, eight source partitions, one versus four writers, a missing terminal position, and two high-degree vertices. The [catalog](../../../poc/mutation-parquet/catalog.mjs) checks participation before replacing the reader-visible root. The [new projection](../../../packages/runtime/src/projection/README.md) adds scoped authorities, digest chains, generations, immutable pins and typed IDs. Its partition loop currently runs in sequence. Combine the two designs, preserve all new checks, and compare one, four and sixteen workers on identical inputs. The old bursts do not qualify as controls.

For each cut, fix a roster version, policy digest and expected source heads independently of the sink. Every work product binds tenant, environment, namespace, branch, variant, layout version, owner, generation, writer epoch and interval where applicable. A complete published cut may retain prior positions only for sources proven unchanged at that cut. A stalled owner stays visible in freshness and backlog accounting. Keep strict commit ordering on one owner wherever required.

## 1. Give each projection worker a disjoint ownership proof

Group authoritative owners into stable projection partitions. Every partition worker checks its assigned owner intervals against actual sink bytes and its prior terminal digests, resolves document and outgoing-edge winners, and writes immutable runs. It returns a descriptor including roster membership, previous and ending positions, fragment hashes and its predecessor manifest hash. The coordinator compares the union of the descriptors against the complete expected roster and publishes one root. The same root authenticates docs and edges.

For serial fraction `s`, ideal speedup with sixteen workers is `1/(s+(1-s)/16)`. A 10× result requires `s ≤ 4%` even before imbalance. Instrument CPU and wall time separately at worker, barrier and root. First try four workers with a deliberately missing descriptor. Require the previous cut to remain readable and charge orphan uploads before estimating the parallel ceiling.

## 2. Split a single large owner without splitting its authority

An audit worker verifies one owner's ordered interval and computes a deterministic assignment of every position to a projection stripe by full record key. Its manifest commits to the interval digest, stripe identifiers, per-stripe counts and hashes over ordered positions. Each stripe receives all changes to its records, including explicit removals, and returns a sealed result. The coordinator verifies every stripe against the assignment before advancing that owner's position.

This exposes parallel work even under a strict single writer. If a fraction `a` of the interval must pass through the serial auditor, speedup is bounded by `1/a`. Measure double hashing, proof bytes and duplicate work. Drop one stripe and duplicate another with identical row count. The cut must remain unchanged. Then concentrate 80% of changes on one record to expose the imbalance limit.

## 3. Make the cost of idle sources explicit

An owner exports one seal identifying its current generation, epoch, sequence and digest per independently sampled cut. The partition worker compares seals to its prior verified state. Identical seals reuse their immutable data roots. An occupied coordinator can assemble neighboring seals into an authenticated tree with one leaf per owner. A missing leaf demands reconciliation even if the sink stayed silent.

With `N` owners, `M` verified changes per cut and per-source seal cost `c`, the unavoidable sampling charge under this protocol is `N*c/M` per change. Cap the admitted owner count using the fixed freshness deadline and the measured cost of a full sweep. Test 100 owners with one active writer, then suppress the final update to a second writer. Include every owner probe, even idle ones, in the meter.

## 4. Put reusable work behind a versioned reduction tree

A first-level reducer proves exact membership for a fixed subset of source leaves. A parent verifies disjoint expected subsets, their authenticated digests and the complete position vector. Each inner node stores its children by hash. During the next publication, unchanged subtrees retain their objects once fresh seals confirm their positions. Only the final root becomes visible.

A balanced tree of branching factor `b` has depth `ceil(log_b N)`. One changed source rewrites at most that many ancestors in a fixed layout. Dense updates may rewrite every internal node. Count reads, writes, stored historical nodes, barrier depth and recovery cost against a flat manifest. Run the cheapest comparison at 100 owners with 1% and 100% activity. Replace the tree with the flat layout wherever the extra levels dominate.

## 5. Distribute the work of a shared hot target

Assign a hot target and verb several deterministic source-key stripes. The source worker seals exactly which stripes received changes, including empty contributions. Each reducer checks that all expected contributors arrived before committing its stripe descriptor. The reverse root records coverage by source partition. During lag, the authoritative outgoing fragments remain available for reconciliation. A new stripe layout builds alongside the old layout and becomes eligible only after complete coverage validation.

The busiest stripe bounds speedup by total work divided by its own work. At 16 stripes, a single stripe holding 25% of work caps the gain at 4×. Measure busiest-worker duration, empty descriptors, bytes rewritten during resharding and duplicate reducer attempts. Compare uniform links with a single hot repository. Kill one reducer immediately after an unlink.

## 6. Assign work using measured locality under explicit placement policy

Keep a stable mapping from projection jobs to preferred execution locations for each permitted jurisdiction. Derive placements from observed processing duration and source affinity. Label ingress observations separately from actual execution observations. Freeze the mapping for a trial. Reassign only disposable projection work at a fenced checkpoint. Keep owner routes and data generations unchanged.

The optimistic reduction in barrier time is the previous slowest partition duration divided by the fastest achievable slowest duration. Include rehydration, extra reads and abandoned partition outputs. Run the same warmed and cold worksets with fixed and locality-informed placement. If placements cannot be observed reliably, report the experiment as unverified. Hold the exact same permitted locations across arms.

## 7. Serialize only ordered publication descriptors

Where publication order is an accepted contract, a namespace sequencer assigns dense offsets to committed, independently verified source intervals. The identity is the scope, generation, owner, bounds and complete interval digest. Store the assigned offsets and descriptor together. Readers resume at any position inside a descriptor by adding its relative offset. A duplicate descriptor recovers its original range. An overlap with a different digest stops publication.

For a sequencer sustaining `D` descriptors per second with mean width `W`, the ordered publication ceiling is `D*W` changes per second. Charge duplicate checks, retained descriptors and restart reads. Reverse the order in which two owners finish, drop the sequencer reply, restart and resume halfway through the second interval. Document publication order separately from the earlier independent commit instants.

## 8. Let competing compactions preserve verified progress

A background worker claims a bounded set of immutable inputs at a pinned base. It writes replacement fragments and a canonical digest over winners, explicit removals and covered source intervals. The publisher accepts a replacement only if its inputs remain the exact covered prefix of the current partition. Newer suffixes stay attached in order. Changed generations or incompatible predecessors trigger a fresh task.

For `K` equal-cost partitions and one changing prefix, reuse can save at most `K-1` partition rebuilds during a race. Track compaction debt, input bytes, rebase checks and abandoned work. Force an edit between compaction upload and publication. Compare both pins against independent replay. Run through multiple maintenance cycles so work cannot disappear beyond the measurement window.

## 9. Export restart points as complete cut manifests

A recovery worker exports a validated checkpoint containing all source descriptors, fragment hashes, scope policy and the exact log boundary. A replacement projector verifies every dependency, loads the checkpoint, then consumes the independently audited suffix. Authority stays external. A history-discarding restore obtains a new generation and publishes a replacement base.

For `H` historic changes and `T` changes after the checkpoint, replay work can shrink by at most `H/T` before checkpoint transfer and validation. Charge recurring export creation, storage through the recovery horizon, restart CPU and full source verification. Destroy only the synthetic projector state, withhold one exported shard and omit the last sink interval. The repair must recover from history or explicitly stay unavailable.

## 10. Fence retries at the work-product boundary

Give each projection attempt a deterministic job identifier over its predecessor, source interval, layout and codec version. A resumed worker validates any existing immutable product before recomputing. A competing result is acceptable only if the complete semantic digest matches and every source seal still applies. One compare-and-swap admits the final root. Record both successful and abandoned attempts.

With `A` attempts over the same verified work, perfect reuse can remove at most `A-1` rebuilds. Count lookup overhead on the no-failure path and retained orphan bytes on the failure path. Interrupt between each upload and descriptor acceptance, replay duplicate work on a second worker and race a stale writer against a newer generation.

## Decision

Start with mechanism 1 and a flat descriptor root. Reuse the local fan-in shapes with a fresh public owner control, independent sink verification and exact reads at every qualified cut. Instrument the maximum worker load, coordinator fraction, pending age and maintenance debt. Choose mechanism 2 for skew inside one owner or mechanism 5 for hot reducer skew. Use the [paired scoring contract](../../../poc/mutation-parquet/handoff/SCORE.md) for hour-long finalists. Count verified mutations only after all required history, complete authorized answers, repair and rollback checks pass.
