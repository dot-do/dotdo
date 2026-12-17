# When a full Durable Object export pays off

**Use exports for bootstrap, audits, periodic rebuilding and repair.** A single object with 2,000 pending 700-byte changes can justify a 1 MB snapshot for current state. The same snapshot for one changed row moves 1,429 times as many bytes. An ordered outbox carries individual changes, including intermediate values, until a durable consumer verifies them.

## Evidence and scope

Cloudflare [documents a download without waking the object](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). The [REST export](https://developers.cloudflare.com/api/durable-objects/namespaces/methods/export/) returns the database and WAL as a ZIP, optionally pinned by bookmark or time. Reject incomplete exports, require the expected bookmark, apply the WAL and verify application-level watermarks before publishing.

The [pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/) lists DO requests, duration, SQLite rows and storage. It gives no separate export price. [Earlier research](../../../../data/docs/research/2026-12-15-scrape-recon/results/do-prior-work.md#L559) explicitly left latency and pricing open. [Another note](../../../../data/docs/research/2026-12-15-scrape-recon/results/workerd-everywhere.md#L128) identified the download capability. A search of related project documentation and recent Git history found no independent billing receipt. **Zero export fee is a sensitivity case.** Keep any live meter results separate from this planning model.

## How often can we export?

**The tighter limit observed on Semantics.dev was 10 starts per minute per account.** The December 17 [probe](probe-1797515790129.json) recorded four HTTP 429 responses despite available general API capacity. The live diagnostic read “This account started 10 exports in the last minute.” The receipt preserves statuses and rate headers. Eight verified downloads and five HTTP 409 responses preceded the throttled requests. Which attempts consumed start slots remains unknown.

Budget **8 starts/minute** with exclusive use and 20% reserve or **2 starts/minute** at a 25% share. The separate [client API limit](https://developers.cloudflare.com/fundamentals/api/reference/limits/) of 1,200 calls per five minutes allows 48 general requests/minute at that share and reserve. Two slots at an assumed one second each and a 10 MB/s transfer budget also cap the rate.

One start per verified export is optimistic. Two starts per success halve completion throughput. Track starts over a rolling minute separately from verified downloads, back off on 429 and keep the last complete cut on 409. The table gives minimum average cycle times with evenly spaced starts, rounding dirty counts up. Add transfer, durability lag, verification and publication to individual latency estimates.

| Objects | All, exclusive | All, shared | 10% dirty, shared | 1% dirty, shared |
|---:|---:|---:|---:|---:|
| 10 | 75 s | 5 min | 30 s | 30 s |
| 100 | 12.5 min | 50 min | 5 min | 30 s |
| 1,000 | 2.08 h | 8.33 h | 50 min | 5 min |
| 10,000 | 20.8 h | 3.47 d | 8.33 h | 50 min |
| 100,000 | 8.68 d | 34.7 d | 3.47 d | 8.33 h |

### Popularity, change rate and amplification

Assume 10% of owners receive 80% of mutations. Each group has independent Poisson arrivals. At rate λ per owner per second, the expected fraction dirty in T seconds is `1 − exp(−λT)`. With fleet averages of 0.00001, 0.001 and 0.1 updates/s per object, expected dirty fractions in one minute are 0.060%, 5.00% and 76.28%. At 1,000 objects those workloads demand 0.6, 50 and 763 exports per minute respectively. Only the first fits the shared two-start budget.

The default uses the middle rate, a 1 MB compressed state image and 700-byte mutation events. Hot owners target 60 seconds and cold owners 900 seconds. Stretch both intervals by the smallest common factor meeting the expected request and byte budgets. Longer intervals allow additional objects to become dirty, so the [planner](plan.mjs) recalculates probabilities at every step. Dirty scheduling requires a reliable changed-owner signal that is priced separately. Without one, use the entire fleet column.

| Objects | Changes/s | Hot / cold cadence | State GB downloaded per 30 days | Bytes vs mutation feed | With 24h embedded history |
|---:|---:|---:|---:|---:|---:|
| 10 | 0.01 | 60 s / 15 min | 21.2 | 1,167× | 1,420× |
| 100 | 0.1 | 7.11 min / 1.78 h | 86.4 | 476× | 567× |
| 1,000 | 1 | 80 min / 20 h | 86.4 | 47.6× | 56.0× |
| 10,000 | 10 | 13.3 h / 8.33 d | 86.4 | 4.76× | 5.60× |
| 100,000 | 100 | 5.56 d / 83.3 d | 86.4 | 0.48× | 0.56× |

Amplification falls here because freshness deteriorates. The history column assumes an additional 400 compressed bytes per event in a rolling 24-hour source log, conditioned on a dirty interval. A cold owner at 100,000 objects goes 83 days between cuts. Ratios below 1× omit much of the history. Even at 10,000 objects cold owners outrun the recovery window. An unlimited source history grows each successive export and ultimately runs into [per-object storage limits](https://developers.cloudflare.com/durable-objects/platform/limits/).

## Which bytes must survive?

* **Current state.** Replace only the changed owners in a pinned catalog. With 1,000 objects this model downloads 86.4 GB/month for 1.81 GB of source changes. Keeping only the newest ZIP per owner takes roughly 1 GB. One PUT per success plus that storage costs about $0.40/month at marginal [R2 Standard rates](https://developers.cloudflare.com/r2/pricing/) of $4.50/M writes and $0.015/GB-month in December 2026. Streaming through a verifier can omit this ZIP copy.
* **Retain every snapshot.** The same workload keeps 86.4 GB in steady state at 30 days, about $1.68/month with PUTs. Snapshots can omit intervening changes, deleted values and repeated writes to the same key. A strict 30-day expiry can remove the latest snapshot for owners with a longer cadence.
* **Retain every mutation.** A single copy of the uncompressed input for 30 days costs about $0.027 in marginal R2 storage at 1 change/s, before delivery, batching and PUTs. Preserve sequence, generation, deletions and payloads. For export-based log extraction, cut and verify contiguous intervals before pruning. Persist only newly covered changes in the archive. Retire history after an independent audit.

Dollar figures exclude shared allowances and rounding, API charges unless explicitly modeled, verification compute, network, source operations, downstream materialization and cleanup. The model uses decimal bytes. A $1/M assumed fee per verified image adds $0.0864/month at two per minute. [Raw results](plan.json) separate that term. The second command uses the observed 2,000-row ZIP size and rounds its slowest successful verification up to 1.5 seconds.

```sh
node plan.mjs > plan.json
node plan.mjs '{"databaseZipBytes":1708518,"holdSec":1.5,"share":1}'
node plan.mjs '{"startsPerVerifiedExport":2}'
node plan.mjs '{"databaseZipBytes":10000000,"holdSec":3,"share":0.1,"exportUSDPerMillion":1}'
node --test plan.test.mjs
```
