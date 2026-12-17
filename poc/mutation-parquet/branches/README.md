# Branches and experiment variants

**A fork is one new reference to an existing immutable commit.** An experiment starts as a variant with the same storage layout. Its owner promotes it explicitly. Creating either costs one commit read and one conditional reference write, independently of the amount of shared data. See the [50-fork benchmark](bench.md) and [integration tests](history.test.mjs).

## First implementation

The [SQLite DO mirror](edge-gitx.md) now runs the pinned GitX codecs in workerd. It stages a Git snapshot and advances the expected ref within a single transaction. The [pack experiment and reader repair](../gitx-review/README.md) cover separate wire protocol work.

[History](history.mjs) is available through `app.history(ns)` from [local.mjs](../local.mjs). It lives in the private bucket beside the original projection. The first capture pins the current Parquet head with source positions. Existing projectors may continue to advance their own heads. History remains at the captured cut until explicitly edited. It does not intercept future DO mutations or write merged values back to authoritative source DOs.

```js
// app has already published team.test using app.flush()
const history = app.history('team.test')
const base = await history.capture('main') // once, on initial import
await history.fork('experiment/red', base, { variant: true })
const red = await history.edit('experiment/red', base, [{
  id: 'dataset:1',
  value: { type: 'Dataset', data: { color: 'red' }, content: '',
    rels: [{ verb: 'type', ref: 'https://schema.org.ai/Dataset' }] }
}])
const audience = await history.backlinks(red, 'https://schema.org.ai/Dataset', 'type')
const published = await history.merge('main', base,
  { branch: 'experiment/red', commit: red }, { promote: true })
```

* An edit supplies the full document and its complete outgoing relationship set. A null value deletes both. One sorted Parquet overlay stores the changed IDs. Untouched documents fall through to older immutable files. At most 64 overlays and 256 commits are traversed. One namespace per capture. The prototype uses small bounded queries. Reverse reads reconstruct the selected history and can scan the entire cut.
* The SHA-256 commit binds the namespace, ordered parents and tree. A tree identifies a complete base or a delta and its predecessor. Each ref binds one namespace and label to a commit with a branch or variant kind. The caller must be authorized to load the entire namespace. Names and hashes provide identity only.
* Both sides of a merge are pinned. The sole best common ancestor is selected from the graph. Disjoint edits combine and identical edits coalesce. Two divergent edits to one ID, including delete versus update, require an explicit resolution. The conflict response publishes nothing. Resubmit both pinned IDs and the chosen values. A repeated merge of an ancestor is a no-op. Multiple best bases fail closed. A concurrent destination edit fails the conditional PUT. Newer work on the source branch is left for a later merge.
* The mutable ref is the sole visibility boundary. Upload immutable files before advancing it. Stale writers can leave unreachable objects, so garbage collection must trace all refs, merge parents, active reader pins and retention windows. Keep the base forever until that exists.

## Centralized sync

[GitX](gitx.md) and [digital-objects](objects.md) read the same six-field record. GitX encodes the Git objects and native Git applies an atomic local ref transaction. The real digital-objects memory provider projects Branch and Snapshot things with ordered parent actions. Both are derived views. Sync parents before descendants. Reconcile each ref against its last acknowledged source commit after a crash. The adapters are offline tests. No Cloudflare Artifacts repository was created.

For a hosted remote use [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) through its Git interface. [gitty-js](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/) is the engine described by Cloudflare. No independently supported importable engine was established. Keep the GitX abstraction and mirror small pointers. A [shallow fork](https://developers.cloudflare.com/changelog/post/2026-12-08-shallow-fork/) is suitable for publishing a clean template. It discards earlier ancestry, so use ordinary branches for mergeable history. At [paid operation rates](https://developers.cloudflare.com/artifacts/platform/pricing/), a million extra pushes would cost $150. Batch updates into release commits. Check [repository limits](https://developers.cloudflare.com/artifacts/platform/limits/) before choosing tenant boundaries.

## Phase two

1. Make a multi-owner commit pin the [catalog](../catalog.mjs) and a complete source vector of owner, generation, highest committed sequence and optional verified export bookmark. Writers must be fenced across owner movement. A common timestamp alone cannot establish a distributed cut.
2. Feed changes from the existing outboxes into sorted overlays, publish a durable ref-change journal and replay missed mirrors. Route a merge through the same source-authorized path with idempotent application and a final visibility barrier. The current direct edit API is for the local experiment.
3. Select variant traffic by a stable experiment assignment and record the chosen commit in telemetry. Keep experiments isolated by namespace, branch and variant, and give promotions explicit authorization and audit history.
4. Compact overlays, preserve active pins, and move reverse reads to a shared base plus branch-specific additions and tombstones with [pending-file pruning](../indexing/README.md). Use [historical exports](../export/fork.md) for bootstrap outside the retained projection history.
