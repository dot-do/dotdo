# Temporary Semantics.dev load test

The [subsequent optimization campaign](../OPTIMIZATION.md) uses the same deployment controller with `--tune` and `--inline`. Its client clock includes reverse publication. The original cases below record that stage separately.

## December 17, 2026 results

The [run receipt](results-1797511945668.json) records six bursts entering through ORD. The projector used the indexed `createdRev` implementation. The fastest single writer verified 5,000 documents and 10,000 directed rows after publishing in 4.289 seconds. Four writers improved elapsed time at 100 sources. They did little at one serial source and took longer at ten. Each pair has just one observation.

| Sources | Writers | Intake ms | Publish ms | Total ms | Mutations/s through publication |
|---:|---:|---:|---:|---:|---:|
| 1 | 1 | 8,787 | 2,706 | 11,493 | 435 |
| 1 | 4 | 9,224 | 2,243 | 11,467 | 436 |
| 10 | 1 | 2,263 | 2,026 | 4,289 | 1,166 |
| 10 | 4 | 2,054 | 2,758 | 4,812 | 1,039 |
| 100 | 1 | 3,359 | 2,663 | 6,022 | 830 |
| 100 | 4 | 2,995 | 1,960 | 4,955 | 1,009 |

One 524-byte edit wrote three Parquet deltas totaling 4,247–4,265 bytes plus a 2,315–6,874 byte head. Publication including intake took 839–1,034 ms. The sampled initial point queries needed two ranges plus the head. Reads of the edited point needed four ranges plus the head. The samples used different keys. Batching edits amortizes the cost of the head.

All six scenarios passed without data retries. The controller made 19 HTTP requests, including readiness and cleanup. Verified totals were 138 Parquet PUTs and 21 head PUTs. Cleanup removed 153 distinct objects and verified the Worker, both DO classes and private bucket were gone. Two earlier setup attempts stopped before R2 publication due to a double-encoded binding and a DO availability error. Both were cleaned up and excluded. The final preflight calls a separate source and writer pair before measurement.

## Running it

Live trials use the shared [Wrangler launcher and Node helper](https://github.com/dot-do/platform/tree/772d208a6e59e6fb05778d487086101dec56d531/bin) in `~/.local/bin` for both account and token checks. Local tests need neither Wrangler nor a Cloudflare login.

Run `node hosted/run.mjs --semantics` from the POC directory only when authorized to create temporary resources and incur Cloudflare charges. The script requires exactly one Semantics.dev row in Wrangler OAuth's `whoami` output and verifies the SHA-256 of its account ID against a pin. It creates new random Worker and private R2 names and deploys two SQLite Durable Object classes. Only the temporary workers.dev endpoint is enabled. Authorization requires a random bearer from the controller. The Worker holds its hash and expires access after 15 minutes. The controller checks rejection without authorization and removes the resources in `finally`, then checks their absence. A forcibly terminated controller may require manual cleanup using the unique name printed at startup.

## Workload

Each of six fresh scenarios sends 5,000 synthetic Place mutations in 100 batches of 50, then edits one existing record and repeats its edge. A source DO generates each batch, appends it to a SQLite log and forwards it to the real Projector. Up to eight sources run concurrently, one outstanding batch per source. Batch number modulo source count chooses the source. Batch number modulo writer count chooses the namespace and its writer. One writer owns one namespace with four hash buckets per table and local reverse edges. The four-writer runs split the same volume across four disjoint namespace prefixes. The test covers 30,006 distinct mutations across 222 source and 15 writer DOs. The controller does not retry load requests. Each load allows at most three batch retries with increasing backoff.

Worker wall time starts before the first source call and ends after the last writer publishes its R2 head. It includes source generation, SQLite appends, forwarding, projection, Parquet encoding, uploads and head publication. Worker clocks advance around I/O. The separate client time includes HTTP and verification. Verification checks the complete source watermark vector, initial file digests, decoded document and directed edge counts, and a point and inverse lookup per writer. An edit rechecks the touched namespace and both lookup sequences. Point and inverse read counts exclude opening the shared head, which is reported separately. Sparse edit bytes include one document and its edge in both directions.

These are single bounded bursts through a direct source-to-projector path. They do not measure a sustained throughput limit, simultaneous ingest and flush, saturation, Pipelines latency, cold versus warm placement or a single hot namespace split among writers. R2 and DO resource usage is inferred from this workload. Billing was not measured.

## Shared reverse index

`node hosted/run.mjs --semantics --global` runs only 100 sources and four disjoint writer namespaces. It replaces the six local-reverse scenarios with a single 5,000-row burst plus one edit. The additional wait before this run lets new DO placements propagate. All sources point at the same `https://schema.org.ai/Dataset` target with verb `near`. This URL is data. No request goes to that host.

Source publication writes documents and outgoing edges. The controller times a separate reverse-index sync, checks all four authorized scopes and repeats with only the first scope. The edit updates the document and explicitly deletes its edge. Before the independent index catches up, the same checks read the published reverse file and the new outgoing delta together. After sync, they read the shared index and its delta. Each check compares the complete set of namespace and source-ID pairs and rejects missing, unexpected or duplicate rows. Results contain aggregate measurements only.

The [global run receipt](results-1797512189575.json) shows 3,078 ms for intake and 2,088 ms for source publication, totaling 5,166 ms or 968 mutations/s. The earlier local-reverse 100→4 run took 4,955 ms with different targets and payloads. These single observations cannot isolate the effect of the policy. The first independent sync took 3,960 ms, writing one 53,525-byte reverse file and a 1,666-byte head. The 546-byte edit and edge tombstone reached the source head in 655 ms. After checking the unindexed deletion, the next sync took 872 ms and wrote one 1,301-byte delta and a 1,912-byte head.

| Read stage | All scopes, rows / ms | First scope, rows / ms | Parquet ranges / bytes per query |
|---|---:|---:|---:|
| Initial indexed | 5,000 / 799 | 1,250 / 457 | 21 / 53,521 |
| Tombstone still in source delta | 4,999 / 770 | 1,249 / 522 | 23 / 54,693 |
| Tombstone indexed | 4,999 / 768 | 1,249 / 534 | 23 / 54,818 |

The timer includes the source heads and reverse head. The range column excludes them. For example the first unrestricted lookup used five additional GETs totaling 12,880 bytes. Restricting results to one namespace still read all twenty initial Parquet row groups because every row matched the same target and verb. This hot-target workload merits testing bounded pages and coalesced reads.

The global run passed with no data retries. A prior startup failed on a cold class placement before any R2 publication and was cleaned up. The successful deployment used a 45-second propagation wait outside the timed window. Cleanup removed 41 objects and verified the Worker, bucket and both DO classes were gone.

## Packed writer comparison

`node hosted/run.mjs --semantics --packed` repeats the shared-index workload with [Packed](../packed-projector.mjs). Each of the four writers owns one namespace on `main` with one source bucket per table. Source DOs send contiguous generation-one batches with fixed ownership, stable types and `owner:local-id` keys. Replays require identical payloads and boundaries. The harness verifies each writer ID against its namespace, the committed batch prefix and the owner, sequence and sort order of every initial document. The same deletion and restricted backlink checks run before and after reindexing.

| Global reverse policy | [Projector](results-1797512189575.json) | [Packed](results-1797512531137.json) |
|---|---:|---:|
| Ingress location / source buckets per table | ORD / 4 | CMH / 1 |
| Source intake + publication, ms | 3,078 + 2,088 | 3,275 + 916 |
| Total ms / mutations per second | 5,166 / 968 | 4,191 / 1,193 |
| Initial source Parquet PUTs / bytes | 32 / 1,599,729 | 8 / 1,537,820 |
| Initial point, bytes per two-range sample | 5,068–5,124 | 9,861–9,936 |
| Independent reverse sync, ms | 3,960 | 1,820 |
| Edit through publication / separate sync, ms | 655 / 872 | 841 / 680 |

Both ingested 2,763,634 bytes. Packed reported 204 SQLite rows written for intake across 100 batches and four initial checkpoint inserts, then four rows written for publication checkpoints. The edit used two intake writes and one checkpoint update. Counts exclude source DO writes. The packed inbox keeps its full payload history and the prototype caps each published partition at 16,384 rows. Retention and splitting need separate work.

The smaller file count came with larger point-read footers. Intake and the isolated edit took longer in the packed run. Bucket count and ingress location both changed, so the timings cannot isolate the writer implementation. Packed returned 5,000 backlinks across all scopes and 1,250 in the first scope, then 4,999 and 1,249 both before and after reindexing. No data retries occurred. The anonymous probe returned 403. Cleanup removed 17 objects and verified absence of the Worker, both DO classes and private bucket.
