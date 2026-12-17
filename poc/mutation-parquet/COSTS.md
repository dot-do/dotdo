# What the mutation projection costs

December 17, 2026 · USD per 30 days · Cloudflare Workers Paid, Standard R2, one account

The [optimization round](OPTIMIZATION.md#monthly-cost-search) extends this baseline with `node cost.mjs --sweep`. See [transport economics](transport/README.md#capacity-and-economics) for separate K2 and Pipeline rates and retention limits.

**At 100 updates/s the model puts $2,549 of $2,568/month into SQLite row writes.** Each update refreshes a document and an existing edge in both directions. Sending 100 updates per call saves about $675/month compared with single sends. Building the reverse index from outgoing Parquet brings the batched total down another $513 to **$2,055/month**. A strictly ordered source that can retry exact batches could use the packed projector at **$26.77/month**, assuming safe retirement of both logs after one day. The prototype still retains them indefinitely.

This is a planning scenario. The measured inputs are local SQLite cursor counts and file sizes. Prices are public list rates. No production traffic, account usage, discounts or invoice is implied.

## Monthly scenarios

These are **updates to existing keys**, one Worker → source log DO → projection DO path per namespace, local reverse edges, one bucket per table, one publication every 10 seconds. Each namespace has 8,192 docs and a writer processing up to 100 mutations/s. Rates above 100 use more independent namespaces. The 100/s sizing assumption keeps a day's modelled source log below 10 GB. It says nothing about the maximum speed of a DO.

Each batch column is a separate monthly bill including the $5 plan once and all unused allowances. The last column uses the same batch of up to 100 but rewrites both files every publication.

| Mutations/s | Writers | Batch 1 | Batch 10 | Batch 100 | Batch 500 | Full rewrite |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1 | $18.25 | $17.65 | $17.65 | $17.65 | $17.86 |
| 10 | 1 | $294 | $234 | $230 | $230 | $230 |
| 100 | 1 | $3,243 | $2,627 | $2,568 | $2,563 | $2,568 |
| 1,000 | 10 | $32,938 | $26,775 | $26,159 | $26,104 | $26,220 |
| 10,000 | 100 | $330k | $268k | $262k | $262k | $263k |
| 100,000 | 1,000 | $3.30M | $2.68M | $2.62M | $2.62M | $2.63M |
| 1,000,000 | 10,000 | $33.0M | $26.8M | $26.2M | $26.2M | $26.3M |

With 100/s, a one-second publication interval instead of ten increases batch-100 cost to about $2,614 and raises Class A writes from 777,600 to 7,776,000. One second reaches the [R2 same-key write limit](https://developers.cloudflare.com/r2/platform/limits/). Allow headroom for retries. At 100/s spread over 100 evenly loaded owners feeding one writer, ten seconds fills only ten changes per owner. The conservative all-active model then gives $3,040/month, including $425 of DO duration.

## Moving reverse edges out of SQLite

The **global** scenario stores outgoing edges in the source projection. A separate [Worker pass](reverse.mjs) builds incoming Parquet from published files. **Packed** uses that same pass and stores each source batch as a single inbox row. All three use batches of up to 100, the same cadence and the same retention period. Both global and packed totals include the incoming pass. The last column isolates that pass's incremental R2 charges for the global layout after shared allowances. One dollar per million is one microdollar per update.

| Updates/s | Local monthly | Global monthly | Packed monthly | USD per million, local / global / packed | Global reverse R2 monthly |
|---:|---:|---:|---:|---:|---:|
| 1 | $17.65 | $22.15 | $22.15 | $6.81 / $8.55 / $8.55 | $4.50 |
| 10 | $230 | $182 | $22.15 | $8.86 / $7.03 / $0.855 | $4.50 |
| 100 | $2,568 | $2,055 | $26.77 | $9.91 / $7.93 / $0.103 | $4.52 |
| 1,000 | $26,159 | $20,996 | $350 | $10.09 / $8.10 / $0.135 | $44 |
| 10,000 | $262k | $211k | $3,949 | $10.12 / $8.13 / $0.152 | $458 |
| 100,000 | $2.62M | $2.11M | $40,268 | $10.12 / $8.13 / $0.155 | $4,572 |
| 1,000,000 | $26.2M | $21.1M | $403,338 | $10.12 / $8.13 / $0.156 | $45,712 |

**Observed locally.** In [the calibration](results/cost-sample.json), updating 100 docs and refreshing one existing edge each wrote 904 SQLite rows locally and 704 globally, plus two dirty-row deletes in each publish. A single update wrote 13 or 11 before the deletes. This gives 9 or 7 intake writes per update plus 6 per publication. With 500 seeded docs, the incoming pass for 100 updates used two head GETs, two range GETs and three PUTs. Replacing the base after 201 distinct changes needed two heads, 13 ranges and three PUTs. Changing a target by deleting one edge and adding another is a different workload.

**Estimated at 100/s.** Each month the reverse pass adds 777,600 PUTs, 8,208,000 GETs and 13.6 GB of published Parquet alongside 286.5 GB of outgoing and document files. Including Worker compute, the pass adds about $4.56 to outgoing-only costs. The SQLite write charge falls by $518. At 1/s, both layouts fit the SQLite allowance while global crosses the first R2 write boundary. Shared account usage can change this crossover.

**Scaling assumptions.** Budget one index invocation at 100 CPU ms per flush per independent root. Pair up namespaces, with two evenly loaded target buckets per root and all scopes publishing together. The POC has a single root. Additional roots would need routing, publication coordination and cross-root queries. The model estimates source files at 96% of local bytes and reverse rows at 15 bytes plus 1,200 bytes per delta file, based on the small fixture. It retains an 8 KB head allowance per root. A regular append reads the source delta. A source fold or rebuild invalidates coverage, so the estimate rereads the current outgoing files, previous reverse bases and reverse deltas, then rewrites both buckets. Each scanned segment costs one footer GET and one range GET per 256-row group. Real targets, skew, range coalescing and lag can change both CPU and I/O. Check the 16,384-row and scan budgets in [the implementation](reverse.mjs) before sizing a root. The estimate excludes backlink queries, late tail merges at read time and alternate reducer paths.

## What packed batches require

The [packed projector](packed-projector.mjs) requires a fixed namespace and branch, stable owners and types, generation 1, contiguous sequence numbers per owner, and identical payloads and batch boundaries on retry. It checks duplicates against retained inbox payloads. It has no per-event receipts. A source delivering arbitrary reordered files or rebatching retries needs a different path.

* **Measured locally.** [5,000 events at batch 100](results/packed.json) required 102 projector SQLite writes. Fifty indexed inserts cost two writes each, plus initial checkpoint creation and one publication update. A later 100-event batch cost two writes plus one checkpoint update.
* **Steady-state estimate.** Allow two source writes for append and retirement, two inbox writes for insertion, and conservatively two more for indexed retirement per batch, plus one checkpoint per publication. That gives **6 × B + F** writes, or 15.81M/month at 100/s, within the shared 50M allowance if unused. Estimate one source ID read per event, seven log, inbox and index reads per batch and three checkpoint or pending reads per publication. The all-active model at 100/s rises to $558/month with 100 owners as batches fall to 10 and 101 DOs accrue duration.
* **Compaction.** The packed path fully rebuilds each table at 25% accumulated physical changes or the fifth append, whichever comes first. It reads the prior base and every prior delta in both tables. These thresholds are fixed in the prototype. At 100/s a rebuild every third publication uses 86 range GETs across both tables, or 7.43M/month. Including source heads and the same global reverse pass gives 15.90M total GETs. The reverse pass also sees each replacement base and rebuilds its buckets. At 1/s the fifth append triggers first, raising source output to 139 GB/month despite low traffic.
* **Retention remains unimplemented.** At 800 bytes per event in each log, one day at 100/s occupies 6.91 GB in the source DO and 6.91 GB in the separate projector DO, before page and index overhead. Each has its own [10 GB limit](https://developers.cloudflare.com/durable-objects/platform/limits/). Two days exceeds both. Before retirement, preserve per-owner cursors, monotonic inbox positions, and verifiable old batch receipts through a durable archive. Test conflicts and restarts across the retirement boundary. The packed price excludes archive delivery and recovery work. The global routing, target balance and query exclusions above still apply.

For sources needing arbitrary replay, each SQLite row write removed per update saves about $259/month at 100/s beyond allowances. Test updating stream watermarks and accepted counts once per committed batch while preserving per-event conflict and gap checks.

## What reads and a second copy add

Each optional column is the **increment over its matching local batch-100 scenario**, recomputed with that account's remaining allowances. The columns are independent. Avoid stacking the same free tier twice. The model outputs the [complete breakdown and usage quantities](results/cost.json).

| Mutations/s | Monthly Parquet GB, delta / full | Ten cold point reads per update, delta / full | Optional JSON archive |
|---:|---:|---:|---:|
| 1 | 27 / 718 | $78 / $32 | $4.50 |
| 10 | 60 / 718 | $821 / $377 | $4.67 |
| 100 | 298 / 718 | $5,697 / $3,830 | $16 |
| 1,000 | 2,984 / 7,181 | $57k / $38k | $155 |
| 10,000 | 29,838 / 71,806 | $570k / $384k | $1,543 |
| 100,000 | 298,376 / 718,058 | $5.70M / $3.84M† | $15,428 |
| 1,000,000 | 2,983,761 / 7,180,584 | $57.0M / $38.4M† | $154k |

† Arithmetic only. Even the [54,869-byte base hit](results/growth.json) at one million reads/s implies about 439 Gbps, above [R2's default 100 Gbps per direction per account](https://developers.cloudflare.com/r2/platform/limits/). Test caching, public releases and actual payload sizes before extrapolating. No row demonstrates sustained hosted capacity.

* **Cold private reads** cost one Worker invocation at an assumed 5 CPU ms, a head GET and two range GETs per file. The [demo](results/demo.json) measured three GETs on a point hit. The model allows two more per delta, including files which might in practice need only a footer. At 100/s the average is five GETs. At full marginal rates each million cold reads is about $2.20 with five GETs or $1.48 with three. A warm cache can change this materially. For an approved public release, [direct static asset requests are free](https://developers.cloudflare.com/workers/platform/pricing/#workers). Snippet eligibility, publication, auth, metering and fallback need their own measurements.
* **Optional archive** adds one [Basin Pipeline](https://developers.cloudflare.com/basin/platform/pricing/#basin-pipelines) with stateless SQL on 700 bytes per mutation, one 700-byte uncompressed JSON sink and 30 days retained on R2. Approximate file count uses the larger of a [10-second roll or 100 MB size trigger](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2/) by number of files. One R2 PUT per file. At 1/s the extra PUTs cross an account billing boundary even though the Pipeline itself fits the allowance. At 1M/s the stream would carry 0.7 GB/s against a [1 GB/s stream limit](https://developers.cloudflare.com/basin-pipelines/platform/limits/). No ingest from these archives, Queue, replay or ClickHouse cost is included.

## Reproduce or change the assumptions

From this folder, the model runs with Node alone. The last command uses the installed local Miniflare dependencies and needs loopback access.

```sh
node cost.mjs > results/cost.json
node cost.mjs '{"sourcesPerWriter":100,"activeFraction":0.1}'
node cost.mjs '{"flushSeconds":1,"pointsPerMutation":1,"r2Price":0.0185}'
node cost.mjs --sample > results/cost-sample.json
```

The [calculator](cost.mjs) accepts numeric overrides of the fields in `knobs`. Use rates and intervals that give integral changes per flush. Keep the keys and base bytes consistent. Change the SQL counters to price an alternative write path while keeping the other workload dimensions fixed. `proratedNoAllowances` is the marginal value after the account has consumed its allowance, excluding the subscription and billing-unit jumps.

### Where the numbers come from

* Let **M** be mutations in 2,592,000 seconds, **F** publications across all active namespaces and **B** batches. Fill batches per owner up to the selected limit, closing partial batches each publication. Each batch uses one inbound Worker and two DO calls. Each publication uses a pending check and a publish call via the [local harness](local.mjs), adding two of each. Budget 2 Worker CPU ms per inbound call. DO duration uses 0.128 GB × seconds × active fraction per object. Default 100% occupancy bounds this term for the assumed fleet. Concurrent calls on one object share duration.
* In [the projector](projector.mjs), a local cursor sample on 500 seeded docs counted **6,007 writes** for initial ingestion. Updating 100 documents without edge changes wrote **502** rows. Updating 100 with one existing edge each wrote **904**. Publication then deleted one or two dirty rows respectively. That gives **9 × M + 6 × F** projected writes with both directions. The model adds **2 × B** for appending and retiring [source log batches](bulk.mjs) and **M** for retiring receipts. At 100/s, lowering the per-update assumption from nine to five saves about $1,037/month before any change to file sizes or reads. [SQLite index updates count](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) and cursor counters are local evidence. Confirm them on the actual plan.
* Reads use eight intake rows per mutation including the source ID lookup, two extra per batch and a publication allowance for stream and dirty metadata. A delta counts changed keys and scans the emitted rows with an allowance of two reads per row for index and data. This approximates query plans and omits cleanup scans. [Source and projector SQLite storage](https://developers.cloudflare.com/durable-objects/platform/limits/) assumes 800 bytes of log and 180 bytes of receipts per update, 24 hot hours and 10 MB of working state per namespace. At 100/s this gives approximately 6.91 GB in the source and 1.57 GB in the projector. With no expiry the log alone would reach 10 GB in about 35 hours.
* **Compaction** follows the [policy](policy.mjs) over a cycle of distinct round-robin updates. Each mutation refreshes an existing doc and one stable edge. The segment writer folds all keys changed since the base on a fifth pending overlay, or rebuilds when changed keys reach 25%. At 100/s, each cycle emits 1,000, 1,000 and 8,192 document rows plus both edge directions. At 1/s, the cycle lasts 205 publications with 50 intermediate folds. Model the [2,770,287-byte full pair](results/growth.json) proportionally for delta rows, plus 3,400 bytes per delta pair. Actual compression depends on key locality and shape.
* **R2** uses one head GET, two segment PUTs and one head PUT per publication. Keep a current base plus up to 25% overlays and 4 KB of head space per namespace, and budget a day of published bytes for older pins. The current and retiring sets can overlap in this conservative storage estimate. A new namespace's initial seeding, cold starts and repeated failed writes are excluded.

**The experiment retains logs, receipts and files indefinitely.** The steady-state estimate requires safe archival, audited watermarks, rejection of stale replays and garbage collection that respects pinned readers. These are additional engineering work. Expiring hot rows alone would not preserve history. Source business operations, audit scans, branch copies, mapping and reduction, observability, cache fills, retries, traffic skew, bandwidth upgrades, tax and enterprise terms are outside this model. Very high rates need a capacity and commercial review.

## Public prices checked December 17, 2026

* [Workers Standard](https://developers.cloudflare.com/workers/platform/pricing/#workers) costs $5/month, with 10M requests and 30M CPU ms included. Additional millions cost $0.30 and $0.02 respectively. The calculator prorates Worker overages.
* [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) includes 1M requests and 400k GB-s, then $0.15 and $12.50 per million respectively. SQLite includes 25B reads, 50M writes and 5 GB-month, then $0.001/M reads, $1/M writes and $0.20/GB-month. The model rounds excess DO units up, including million GB-s blocks.
* [R2 Standard](https://developers.cloudflare.com/r2/pricing/#r2-pricing) includes 1M Class A operations, 10M Class B and 10 GB-month. Excess costs $4.50/M, $0.36/M and $0.015/GB-month, rounding up. Storage averages daily peaks. The announced $0.0185 rate starts January 1, 2027 for new subscriptions and March 15, 2027 for existing pay-as-you-go subscriptions.
* [Basin Pipelines](https://developers.cloudflare.com/basin/platform/pricing/) has free ingress and includes 50 GB each for SQL and combined sink delivery. Excess costs $0.04/GB SQL and $0.03/GB JSON or $0.06/GB Parquet, before R2 charges.

## Bounded hosted smoke test

The [hosted run](hosted/README.md) used local reverse edges, six 5,000-row loads plus six edits, 50-row batches, 222 source DOs and 15 writers, plus a preflight pair. The [receipt](hosted/results-1797511945668.json) records a separate burst test. The following ceilings cover one successful run on an existing paid account in a single billing cycle. They exclude earlier setup attempts. The model does not enforce a spending limit.

* Budget at most 10k Worker requests with up to 10 seconds of CPU each, 100k DO calls, 239 objects active for 15 minutes, 3M SQLite writes, 100M reads, 1 GB-month each SQLite and R2, and 10k R2 operations of each class. This includes generous room over the intended calls.
* With all included usage available, reaching **every** ceiling adds $1.40 in Worker CPU. Below 30M Worker CPU ms the same scenario has zero overage. With a busy account already at every meter boundary, conservatively rounding every additional unit up gives **$23.13** for these meters, including one $12.50 duration block and one $4.50 R2 write block. The model's prorated value at the ceilings is $5.73. Actual charges depend on existing usage and successful cleanup. No logs, Pipelines or recurring service are priced for this run.
