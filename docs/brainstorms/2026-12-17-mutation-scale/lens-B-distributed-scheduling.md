# B · Schedule the whole publication epoch

**Reserve the capacity to verify a publication before admitting its first batch.** That is the highest-leverage move. Every accepted range then has a place to run, a deadline for its evidence and a share of the capacity that makes it visible. The scheduler can keep many small writers busy and publish their collective result in one conditional operation.

My design target is **80,000 verified mutations/s in one logical namespace**, with p99 commit-to-publication lag under nine seconds and at most two sealed epochs outstanding. The strongest [repeated hosted burst](../../../poc/mutation-parquet/OPTIMIZATION.md) published 15,000 rows through the reverse root at a median 6,393/s. Readback ran outside its timer. This proposal puts verification inside the publication boundary. It targets 12.5 times that observed rate and a tenfold improvement against a matched sustained control.

The working unit is a three-second epoch of 240,000 mutations. Sixteen groups each receive 15,000 mutations from 100 owners. Four writers per group take 3,750 each. Every group contributes to the same target and namespace. The following mechanisms are proposed designs. Numbers describe capacity budgets except where linked to measurements.

## 1. Sell the last stage first

Each group advertises its available upload slots, verifier slots and measured bytes per second. The catalog reserves a verification deadline for each group, then assigns upload windows backwards from that deadline. The source gates release only the bytes those windows cover. A signed reservation carries epoch, source interval, estimated bytes, verifier identity and expiry. Complete, verified publication replenishes the budget.

**Lever.** The slowest stage sets the admission rate. In the [Semantics ramp](../../../../sb-pocs/poc/results/pipelines-rate-ramp.md), a stream accepted around 58–62 MB/s while one pipeline drained 28–34 MB/s. Crediting acceptance alone would have financed a growing queue.

**Unlock.** An admission decision buys a bounded amount of work through visibility. Every subsequent scheduling improvement immediately creates more usable capacity.

## 2. Rendezvous on a sealed interval

Each owner commits its writes and a contiguous outbox range together. A directory publishes a versioned eligible writer set for each jurisdiction. Weighted rendezvous hashing ranks two executors for each tuple of namespace, branch, owner, generation and epoch. An assignment stays fixed through publication. Adjacent owners that already share a writer travel together. Owners retain authority over sequence and type.

**Lever.** All participants derive placement from one small roster. Traffic that moves at a roster change carries its previous acknowledged position.

**Unlock.** The fleet gains writers in the next epoch while the current one finishes on its original roster. Placement changes and source identity evolve independently.

## 3. Steal the unfinished suffix

The group's scheduling DO records jobs in SQLite as sealed source ranges with a lease generation, attempt number, last verified page and deadline. Executors return immutable page receipts as they progress. An available neighbor claims a suffix in one transaction and raises its fence. A receipt qualifies for the final manifest only under the winning fence. Completed pages remain reusable by the new executor.

**Lever.** The transferable unit is work over an immutable range. The owner and its live database stay put.

**Unlock.** A group with spare capacity takes the last 10% of another group's assignment. The cut and expected membership remain identical across the transfer.

## 4. Keep two epochs in flight

At a boundary the writer seals its current inbox prefix and immediately accepts the next prefix. Independent executors generate documents and outgoing files, upload them concurrently, and dispatch receipts to the assigned reverse and verification tasks as each upload completes. The reverse jobs run per source group, including when every owner names the same destination. Each group contributes one signed completion record covering both directions.

**Lever.** The [inline hosted run](../../../poc/mutation-parquet/OPTIMIZATION.md) spent median stage times of 306 ms in intake, 952 ms in publication and 1,032 ms in reverse work. Overlap lets the longest busy stage determine the next start time.

**Unlock.** One epoch can finish verification while the next builds. Three seconds of collection plus six seconds for two sealed epochs defines the nine-second freshness budget.

## 5. Price a late group in seconds of slack

Every executor reports remaining bytes and its recent service rate on its normal page receipts. The scheduler subtracts projected service time and verification time from time left. It spends recovery credits on the group with the least slack. A second executor can produce the final page concurrently. A single conditional claim selects its verified receipt.

**Lever.** Speculation is confined to work that can advance the shared root. Reserve one recovery slot per eight ordinary slots and lend it to interruptible maintenance between deadlines.

**Unlock.** A nearly complete namespace receives help exactly where one more executor changes the publication time. Unused capacity pays down compaction work.

## 6. Give each producer a measured credit window

The sender starts with four outstanding calls, then probes six. After each window it records acknowledged bytes, newly verified bytes, oldest pending age and batch p95. It adds one credit when verified rate increases and lag stays inside budget. Two windows of rising lag halve the next grant. One outstanding call remains available to measure recovery. Age or size closes a batch, whichever comes first.

**Lever.** In the [fresh one-stream sweep](../../../poc/mutation-parquet/transport/climb.md), 1,500 rows × six calls pooled 6,581 acknowledgements/s with a 989 ms median wait. At 4,000 × six it reached 6,699/s with 2,630 ms median wait. Both rate and latency inform the choice.

**Unlock.** Sparse owners dispatch by age. Busy owners fill the same byte budget in fewer calls. Each traffic class receives its own feedback loop.

## 7. Stripe archive work by measured drain

At the proposed 80,000/s and 700 bytes each, archive input is 56 MB/s. Three independent mutation stream and sink pairs each receive about 18.7 MB/s. Five producer tasks per stream each handle approximately 3.73 MB/s. The scheduler places whole owner ranges on one stripe, records their archive destinations in the epoch inventory and rotates future assignments at verified boundaries. Requests and telemetry use separate budgets.

**Lever.** The earlier ramp measured 79.6 MB/s accepted across two streams. The [documented 1 GB/s per stream and 5 MB per call](https://developers.cloudflare.com/basin-pipelines/platform/limits/) set outer bounds. The live controller sizes each stripe from its own downstream watermark.

**Unlock.** Every byte traverses one transform and one sink. At [published marginal rates](https://developers.cloudflare.com/basin/platform/pricing/), 56 MB/s with equal SQL input and uncompressed Parquet output models about $14,515 per 30 days before allowances and R2. Adding stripes preserves that byte budget. Direct publication and archive audit advance on separate clocks.

## 8. Hold an RPC session for one burst

A Worker opens one `beginEpoch()` call per active source DO. The returned `RpcTarget` supplies page pulls, progress updates and a final receipt. The caller disposes it after the burst. Uploads and longer network waits run in independent Worker invocations. First placement uses [best-effort location hints](https://developers.cloudflare.com/durable-objects/reference/data-location/) informed by measured source traffic. A short probe selects the lower-latency eligible neighbor.

**Lever.** [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) counts calls on that returned target within the same billed session. Four calls replacing four independent stub requests save three requests, or $0.45 per million such bursts beyond allowances. At 0.128 GB and $12.50 per million GB-seconds, 281 ms of extra active time spends that saving.

**Unlock.** Nearby sources finish several page exchanges within one short session. The caller releases idle sessions and resumes from receipts. Work scales with active owners and pages.

## 9. Publish sixteen proofs in one operation

Each group verifier reopens its immutable output and compares complete rows, tombstones, owner sequences and edge membership with its sealed inputs. Its proof binds the source vector, predecessor, assignment fence and file digests. The root coordinator checks every expected group, then conditionally advances the namespace head. Readers pin that one version. Historical receipts stay addressable through the recovery window.

**Lever.** The root receives sixteen small proofs per three seconds. One pointer update every three seconds leaves room under the [R2 one-write-per-second limit for a single key](https://developers.cloudflare.com/r2/platform/limits/).

**Unlock.** A common target can involve all 1,600 owners while publication still advances in a single operation. A complete independent audit can reconstruct precisely which cuts became visible.

## 10. Give maintenance a deadline too

Each group budgets bytes for compaction, expired lease recovery and retention audits alongside new work. A maintenance task borrows spare slots and yields between pages. Every owner retains 24 hours of recoverable log. At 50 updates/s and 800 bytes per logged event, that is 3.46 GB per owner before overhead against a [10 GB paid SQLite DO limit](https://developers.cloudflare.com/durable-objects/platform/limits/). Writers release staging space after verified publication and durable recovery coverage.

**Lever.** Maintenance earns its own measured service rate and maximum age. A faster flush earns credit only as that debt stays bounded.

**Unlock.** The decisive benchmark runs the same owner mix, privacy boundary, hot target, replay window and verification for one group and sixteen. Drive updates independently of completions. Count only unique mutations in verified roots. At each offered rate, record p99 age from source commit, oldest unadmitted range, sealed backlog, compaction debt and marginal dollars per million verified changes. Hold 80,000/s through repeated compactions and a lease handoff. A stable queue, a nine-second lag bound and a tenfold matched rate establish the win.
