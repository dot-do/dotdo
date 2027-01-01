# Materializing Durable Object mutations into Parquet

December 17, 2026 · standalone experiment · synthetic inputs

**[Cloudflare-only historical analytics with Basin SQL (R2 SQL)](basin/README.md)** · Private Iceberg pipeline, [optional QueryEngine](../../packages/analytics/README.md) and parallel checks against local Parquet.

**Latest round** · [Managed and self-hosted transfers](mobility/README.md) · [Placement evidence](mobility/where.md) · [Cost detector](placement/README.md) · [GitX on a SQLite DO](branches/edge-gitx.md) · [GitX pack experiments](gitx-review/README.md)

**Architecture** · [Forks, variants and merges](branches/README.md) · [Time travel](export/fork.md) · [Verified Pipeline deliveries](transport/notice.md) · [WebSockets](socket/README.md)

**Earlier measurements** · [Performance and cost optimization](OPTIMIZATION.md) · [K2 versus Pipelines](transport/README.md) · [Streaming by owner](sort/OWNERS.md)

Call `app.history(ns)` after publication to create branch history. The first local implementation pins the existing source cut and supports private Parquet overlays, isolated variants, explicit promotion and two-parent merges. The [GitX mirror](branches/gitx.md) and [digital-objects graph](branches/objects.md) are local adapters. Full tests require native Git and the initialized `vm/gitx` submodule. Set `DIGITAL_OBJECTS_SOURCE` to the sibling package’s `src/memory-provider.ts` path for that optional integration.

The second hosted campaign reached 2,564 mutations/s through reverse publication with 5,000 rows and 100 sources, up from a matched 1,174/s control. A larger 15,000-row workload reached a median 6,393/s in the inline variant. The comparisons below document the first campaign and its different publication boundary.

**A namespace can span many owners. Give it one published view of docs and outgoing relationships. Build the incoming index across namespaces on its own schedule.** Reads can stay exact at the selected source versions while that index catches up. The most consequential cost change in this experiment comes from storing ordered batches in the projector instead of updating SQLite for every mutation.

[Cloudflare runs](hosted/README.md) · [Mac Studio capacity](SCALE.md) · [Monthly costs](COSTS.md) · [Initial experiments, sibling research and local development](BASELINE.md)

## Architecture

```mermaid
flowchart LR
  S[Source DOs and committed outboxes] -->|ordered direct batches| P[Projection DOs by stable owner]
  S -->|versions| L[Pipelines and immutable history]
  L -->|replay and audit| G[General projector]
  L --> CH[ClickHouse for analytics]
  G --> F[Immutable docs and outgoing rels]
  P --> F
  F -->|file references and source positions| H[Namespace snapshot]
  F -->|changed outgoing files| I[Shared reverse Parquet by target]
  H --> W[Worker queries]
  I --> W
  H --> M[Mapper DOs and reduction]
  H -->|approved public fields| A[Static release for point reads]
```

Source DOs retain write authority. Consume the full `versions` mutation rows. The combined `events` view omits the document body and relationship deltas. Keep the direct path for low lag and reconcile against the source log. The [replay test](replay.mjs) simulates rolled files. The [transport tests](transport/README.md) used isolated K2 and Pipelines streams. The direct projection runs needed neither service nor ClickHouse. See the [architecture research](BASELINE.md#evidence-behind-the-design) for the Stack, Platform, datasets.do and ParqueDB work.

Each projection writer sorts and compresses its own immutable Parquet segments. [Catalog](catalog.mjs) conditionally publishes a small set of references plus one position per source. It checks for missing or regressed sources. A single logical `[ns]/docs` or `[ns]/rels` can span multiple physical files. [Mapper DOs](mapreduce.mjs) read pinned partitions and return partial results. The final reducer checks that every expected partition contributed once.

## What actually ran

| Workload | Result | Boundary |
|---|---|---|
| [Mac Studio](SCALE.md) | 10,000 durable names and 110,000 documents verified after restart | 1,000 names per wave, 16 in-flight calls, thin source DOs |
| [Local, one logical namespace](results/incremental-fanin.json) | 100 sources, 6,130 mutations/s with one writer and 18,530/s with four | Medians of three 8,000-document bursts, including namespace catalog publication, both directions local |
| [Hosted on Semantics.dev](hosted/results-1797511945668.json) | 100 sources, 830/s with one writer and 1,009/s with four. Best single writer was 1,166/s with 10 sources | 5,000 mutations per burst, batches of 50, up to eight senders at a time. Four writers used four independent namespace prefixes |
| [Hosted shared target](hosted/results-1797512189575.json) | 5,000 links from 100 sources published in 5.166 s. Shared index took another 3.960 s | Four source heads, one hot URL. Initial reverse file was 53,525 bytes |
| [Hosted strict batches](hosted/results-1797512531137.json) | 5,000 mutations in 4.191 s to source publication, 6.011 s including indexing. 208 projector SQL writes | 100 sources, four writers, four prefixes, 50 per batch. 1,193/s through source publication, 832/s through reverse sync |
| [Local strict batches](results/packed.json) | 100 sources to one writer at 14,369/s including reverse sync, versus 7,916/s with the general writer | One 5,000-row run per layout, one logical namespace, one hot URL, batches of 50 |

The local four-writer run with an additional target index published 13,380/s at the median. Its [old shuffle design](BASELINE.md#relationships-as-indexes) duplicates the local inverse rows. The newer shared layout stores only outgoing edges at each writer. The general [single-writer controls](results/incremental-baseline.json) and [initial whole-file measurements](BASELINE.md) use different workloads.

These bursts do not establish a sustained rate or a maximum. The prior 792 appends/s result measured offered append traffic. This test includes source logging, projection, encoding and publication. The two hosted shared-index runs used different points of presence and different source bucket counts. Strict batches used one bucket per table and entered via CMH. The general writer used four and entered via ORD. That changes upload counts and point-read sizes. Read the [hosted methodology and cleanup receipts](hosted/README.md) before comparing rates. The same-namespace distributed catalog still runs locally in Node with private workerd partitions. The hosted runs used real SQLite DOs and R2.

## How much writing remains?

The [sparse edit control](results/amplification.json) starts with 8,192 docs and 8,182 live edges. It publishes each of twelve document edits and four link moves separately. Counts below exclude initial seeding.

| Physical layout | Parquet bytes | Head bytes | Total PUTs |
|---|---:|---:|---:|
| Full rewrite, local inverse | 41,718,674 | 10,336 | 36 |
| Incremental, local inverse | 50,131 | 19,744 | 36 |
| Incremental, shared inverse | 56,274 | 24,152 | 44 |
| Incremental, shared inverse after eight pending edge rows | 51,551 | 20,714 | 38 |
| Incremental, outgoing only | 49,940 | 19,692 | 36 |

The shared layout cut Parquet bytes by **99.87%** against whole-file rewrites. Immediate reverse publication added eight PUTs. With `reverseMinRows: 8`, the four moves shared one 1,611-byte reverse delta and a 974-byte manifest. All intermediate reads were checked. That cost two extra PUTs over outgoing only. The twelve document-only edits left every relationship descriptor untouched. At 8,192 docs a [single document edit](results/incremental-growth.json) wrote 2,189 bytes, down from [2,551,303](results/growth.json). A read of that newest key including the head took 2,658 bytes. Older keys can require checking every overlay.

[Projector](projector.mjs) stores the current winners, tombstones and a revision index. A small change writes a sorted delta alongside its base. By default the fifth append folds the changes since the base together. A quarter of the base's row count in changed keys triggers a full rewrite. [Readers](reader.mjs) stop at the newest exact key. Other scans merge by primary key before filtering mutable columns or dropping tombstones. Tests cover stale pins, interrupted publication, out-of-order changes, compaction and filesystem export.

Each successful publication saves the head ETag in SQLite in the same transaction that clears dirty partitions. The next publication rebuilds every partition if the head is missing or its ETag differs from the checkpoint. The first publication also scans all partitions. The earlier measurements below predate this checkpoint read and write.

### Avoiding per-mutation SQLite writes

The general path tolerates late, duplicated and differently batched deliveries. In the [meter sample](results/cost-sample.json), 100 existing docs each refreshing one edge cost 904 projector writes with local inverse rows or 704 with the global index, plus two dirty-row deletes. The [strict writer](packed-projector.mjs) stores the entire source batch in one SQLite row with a unique index. For an accepted 100-row batch the local cursor reported **two writes plus one checkpoint at publication**. Source storage and eventual retirement are separate.

The strict path requires generation 1, stable source ownership, owner-prefixed document IDs, an immutable type per ID enforced by the owner, contiguous per-owner batches and byte-identical retries. The [local source](bulk.mjs) and strict writer both enforce a maximum of 500 mutations and 1 MiB of serialized UTF-8 per batch. If the source rejects an oversized batch, split it and retry from the same sequence.

A source with a gap has to resend its missing prefix. A changed batch boundary or conflict fails explicitly. Replay unordered Pipeline files through the general projector or first reconstruct and verify the original batches. The two writers need separate destinations. They cannot concurrently own the same head.

Each strict writer owns one namespace and branch and a single bucket per table. Each flush processes up to 8 MiB of new UTF-8 batches. SQLite records the published head’s ETag and batch position. The head carries a rolling digest per owner. After a lost checkpoint, the writer rereads the entire published prefix to verify those digests. This allows a different arrival order across owners while rejecting changed bytes or batch boundaries. Older heads need their original SQLite checkpoint to acquire digests on the next write.

The writer loads old Parquet only when rebuilding after four deltas, at 25% overlay rows, or near the size cap. The [tests](packed.test.mjs) include a failed commit, restart, redelivery, tombstones and reconstruction. Both writers retain all history. **Safe archival and pruning are prerequisites for steady state.** With the assumed 800 bytes per change and 100/s, a 10 GB log would fill in roughly 35 hours.

### Monthly sensitivity

The [calculator](cost.mjs) estimates the following 30-day totals for 100 updates/s, a maximum batch of 100, one existing edge per mutation, a 10-second publication interval, 24 hours of hot history, otherwise unused paid allowances and fully active objects. These are scenarios based on public [DO](https://developers.cloudflare.com/durable-objects/platform/pricing/), [R2](https://developers.cloudflare.com/r2/pricing/) and [Worker](https://developers.cloudflare.com/workers/platform/pricing/) rates. They exclude application writes, end-user queries, archive delivery, ClickHouse and operational overhead.

| Source DOs per writer | Changes per source batch | General, shared reverse | Strict, shared reverse |
|---:|---:|---:|---:|
| 1 | 100 | $2,054.61 | $26.77 |
| 10 | 100 | $2,092.11 | $64.27 |
| 100 | 10 | $2,526.10 | $558.26 |

At 100 owners and one-second publication the model falls to one change per source batch and rises to $2,210/month on the strict path. At 10-second publication and 10% active time it falls to $171/month. Batch fill and time active matter more than the number of possible object IDs. [COSTS.md](COSTS.md) gives every 10× step from 1 through 1M updates/s, read costs and the assumptions behind the extrapolation. No invoice or sustained volume is implied.

## Correct backlinks when compaction lags

The private [reverse index](reverse.mjs) spans the source namespaces and branches in one storage bucket. The target never needs a registered namespace. A shared manifest at `reverse/current.json` lists immutable runs by target host and records the exact outgoing files covered in each source partition. A reader first pins the authorized source heads. It then follows these rules.

1. If the covered files are a prefix of the pin, use the shared index and merge the uncovered outgoing files. A deletion in that tail hides an older reverse row immediately at the new source position.
2. If the pin predates the index, a source file was replaced, or the source opted out, ignore shared rows for that scope and read its outgoing files. The distributed catalog calls each participating peer at its own pinned position.
3. Resolve each edge by source namespace, branch, raw target, verb and source ID. Missing referenced objects, invalid ranges and exhausted budgets fail the query. No partial success is returned.

**Exactness is relative to the pinned, published source positions.** This gives a vector of source prefixes. It cannot see unpublished writes, infer a missing source, or provide a transaction across owners. Explicitly remove the original raw ref when changing a relationship. A document tombstone alone does not remove links. The application must authorize every source before constructing the allowlist. A public URL confers no permission to inspect private sources.

On [real R2](hosted/results-1797512189575.json), all 5,000 backlinks to `schema.org.ai/Dataset` were visible, with 1,250 in the first scope. After deleting one edge, both the lagging and caught-up queries returned exactly 4,999 and 1,249 respectively. The full initial query took 799 ms and 26 GETs, including five heads. Restricting to one namespace still read the whole matching partition.

Two optimizations address different costs.

* [Coalescing](results/coalesce.json) reduced that shape locally from 26 to 6 GETs by reading the 53,525-byte reverse file in a single range. This cost four extra bytes on a hit. A verb miss read 35,841 extra bytes, so `coalesce: true` is opt-in. The limit defaults to 64 KiB and applies to both reverse and pending files.
* [Pinning](results/backlinks.json) across 100 namespaces cost 100 source head GETs once. A fresh lookup for 800 datasets took 106 total GETs. Each lookup reusing those source positions took six. Reuse is appropriate within a traversal or explicitly versioned session. Refresh the pin to see newer publications.

## Try it locally

Run from this folder with Node 22.19+ and loopback access. The tests use local Miniflare and synthetic data.

After `npm ci`, use `node handoff/check.ts` for the full local check including analytics, parity, replay, Git integrity and Basin fixtures. It requires a sibling `primitives.org.ai` checkout or `PRIMITIVES_ROOT`. The [GitX pack experiment](gitx-review/README.md#reproduce) has its own dependencies and test command.

```sh
npm ci
npm test
npm run demo
npm run replay
npm run amplification
npm run backlinks
node coalesce.mjs
npm run packed
npm run fanin
node cost.mjs
node cost.mjs '{"sourcesPerWriter":100}'
```

The [demo](demo.mjs) persists local SQLite and R2 state, exports ordinary Parquet files to `.local/export` and checks filesystem reads against Worker results. Pass `snapshot` to `readLocal(dir, query)` to read a prior export while its files are retained. The [packed example](packed.mjs) uses `start({ packed: true, policy: { defaults: { reverseEdges: 'global' } } })` followed by `app.produce(batch)` and `app.flush()`. Repeat flushes until the pending list is empty for large inputs. The [original guide](BASELINE.md#local-development) covers the optional sibling parity and public Snippet checks. Never publish the private shared reverse files as public assets. The public demo releases only approved fields.

### Policy and query examples

```js
import { start } from './local.mjs'

const app = await start({
  shards: 4,
  policy: {
    defaults: { reverseEdges: 'global', maxDeltas: 4, compactRatio: 0.25 },
    namespaces: {
      'low.example': { reverseMinRows: 100 },
      'archive.example': { reverseEdges: false },
      'isolated.example': { reverseEdges: 'local' },
    },
    reverse: { buckets: 8, maxDeltas: 2, compactRatio: 0.20 },
  },
})
```

[Policy](policy.mjs) defaults to `'local'` to preserve existing behavior. `'global'` shares an independently compacted index. `false` skips extra inverse writes and scans outgoing edges on demand. `reverseMinRows` counts pending outgoing file rows per source scope. `maxDeltas: 0` selects whole-file replacement. A mode change on restart marks the general writer for republication. After changing the bucket count of the shared index, rebuild with `compactReverse()`.

Both writers attach [private lookup hints](indexing/README.md) to small sets of outgoing URL and verb pairs in global deltas. Exact backlink queries can skip unrelated updates while the shared index catches up. This adds up to 64 fingerprints and a checksum per delta to the private source head. Earlier head-size measurements predate these hints.

```js
// After ingesting committed mutations, and with scopes chosen by trusted code
await app.flush({ deferReverse: true })
const sources = ['team0.example', 'team1.example']
const view = await app.pinBacklinks(sources)
const datasets = await view.lookup({ target: 'schema.org.ai/Dataset', verb: 'type' })
const project = await view.lookup({ target: 'github.com/vercel/next.js', match: 'base' })
const github = await view.lookup({ target: 'github.com', match: 'domain', coalesce: true })
await app.flushReverse()    // catch up eligible sources, including failed or deferred work
await app.compactReverse()  // rebuild from current sources, including below-threshold scopes
await app.close()
```

[Target matching](targets.mjs) treats bare DNS names as HTTPS. Exact comparison includes scheme, path, query and fragment. Base matching includes descendants separated by a slash and excludes `next.js-old`. Domain matching uses the exact host and nondefault port. Case is significant in paths. URL comparison does not rename edges or deduplicate equivalent raw spellings. No target is fetched. The [runnable fixture](backlinks.mjs) verifies 800 exact repository links, 1,600 base matches and 2,400 domain matches across 100 namespaces.

## What still limits scale

* The projection and reverse builders are bounded and block during some I/O. A single target host maps to one reverse bucket. Extra buckets alone cannot split a celebrity target. Split heavy targets by verb and source hash, keep a directory of occupied stripes, and page a pinned merge of all stripes. Do this before the 16,384-key partition guard. The present reader also enforces 256 Parquet ranges and 8 MiB by default.
* A global list is logically shared. One mutable key for all writes would bottleneck. Route changes to independent reducers, batch their immutable receipts and publish a versioned directory. For a new placement, fence old owners, catch up, verify coverage and switch the directory atomically. The POC uses one conditional reverse head per bucket store. Its explicit catch-up command enumerates source heads. A production scheduler needs durable work tracking.
* Keep old runs until all pins, replays and retention windows permit retirement. Test loss of a projector, stale owner recovery, delayed batches, key movement and unauthorized sources before allowing real tenants. Use a sustained hosted ramp at fixed offered rates and compare backlog age, verified source lag, CPU, read latency and metered operations with the current path. Short bursts do not answer those questions.
