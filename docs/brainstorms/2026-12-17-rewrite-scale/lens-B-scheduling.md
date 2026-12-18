# B · Schedule the first exact read independently of archive batching

17 December 2026 · Generative transport proposals for the [rewrite campaign](SEED.md)

**Dispatch a committed interval twice on different clocks.** A short, bounded direct transfer can make that interval available to the private projector while a larger transfer reaches the audited stream. Both transfers draw from the same durable history. The owner retains the interval until its independent sink audit and required publication both succeed. This is the strongest transport lever because it can remove a full managed file-roll delay from the read path even when every payload is incompressible.

These are proposals. The [current intake](../../../packages/runtime/src/intake.ts) sweeps before it reads the archive, revisits prior files and waits for the full expected history. In the [prior reference comparison](../../../poc/mutation-parquet/transport/notice.md), both arms landed together in one compressed file. The 540 ms median private PUT time ended at the object store. The 24.88 s and 26.37 s median batch-to-file observations share that single endpoint. None measures commit-to-query p99.

## Keep three clocks for every source position

Join trace records by authenticated scope, logical owner, generation, sequence and version digest. Record the physical route and epoch at each hop. Use owner commit evidence, actual sink bytes and the first fully correct authorized answer covering that position. Preserve client request boundaries and clock uncertainty. A poll only brackets visibility between the last failed probe and first success. Keep the same probe schedule in each arm.

Let C denote commit, Q first correct read and A independent sink audit. Record Q − C, A − C and max(Q,A) − C separately. The [scorer](../../../poc/mutation-parquet/handoff/SCORE.md) uses the same query endpoint in both arms. Verified throughput and cost credit require both Q and A, complete retained history, exact replay and bounded maintenance debt. If the frozen freshness contract requires sink audit before answering, hold the answer until A in both arms. A direct path then overlaps work and preserves that floor.

## Ten transport mechanisms

### 1. Send one interval on two clocks

After durable commit, a trusted Worker forwards the committed bytes to the projector. The ordinary owner alarm still sends full rows through Pipelines. The direct receiver verifies the source chain and a fresh authenticated head. Tag both attempts with the same interval identity. Track direct publication, stream acceptance and downstream audit separately. Repeat a lost direct send from the immutable journal.

The earliest direct answer still pays transfer, publication and exact verification. For tenfold p99 the entire residual path must fit inside one tenth of control p99. Disprove cheaply by replaying control traces with all archive waiting removed per observation, then measuring a small direct pilot with the consumer paused. Charge both transfers, validation, duplicate suppression and eventual drain. Preserve failed pilots when archive debt grows.

### 2. Spend a freshness allowance on batch fill

For an owner with measured arrival rate λ, count limit N and age limit T, release at the first of age T, N rows or the byte ceiling. Start age at the oldest committed row. Carry that original age through retries. Reserve downstream time from the measured joint distribution of transfer and read completion. Sparse owners release partial batches automatically.

At evenly spaced arrivals the first row waits at most min(T, (N−1)/λ) before dispatch, plus scheduler error. A 100-row batch at 100/s costs the first row 990 ms. Test 25, 100 and 500 ms deadlines under burst and silence. Meter batch occupancy, timer slip, requests, oldest pending age, duration and bytes. Stop shortening T once added sends increase total p99.

### 3. Increase outstanding bytes only against returned credit

Assign a bounded byte window to each transport connection. Release credit on durable receiver acceptance of a specific interval. Preserve a separate contiguous audited position. Out-of-order completions can free buffer space while missing earlier positions retain their original retry deadline. Reduce the window on rising queue age or throttles.

A path with W bytes in flight and mean receipt round trip R seconds can sustain at most W/R bytes per second at that acknowledgement boundary. Try one, two and four outstanding batches with fixed size and offered load. Disprove the network bottleneck if increasing W raises residence time without raising verified drain rate. Charge receiver buffers, receipt traffic, retransmissions and late gap repair.

### 4. Stream verified records into bounded staging

Replace whole-file string concatenation with an incremental UTF-8 decoder over the decompressed body. Carry incomplete lines across chunks. Validate canonical payloads and source positions as each line arrives. Stage bounded chunks behind a file identifier. Verify the final checksum, compression trailer and row count before authorizing the file. Discard incomplete staging on restart.

Overlapping download and parsing changes a sequential service time D + P toward max(D,P). This provides at most 2× for those two stages, with additional benefit if it prevents memory saturation. Split multibyte characters, truncate gzip trailers and inject a malformed last row. Meter peak decoded bytes, spill I/O, CPU, read time and rejected staging. A clean recovery must publish zero speculative data.

### 5. Prioritize the oldest uncovered interval

A notification identifies the new private object by key and version. Fetch it conditionally and persist its digest, source intervals and validated coverage. Schedule missing prefixes and absent tails from independent owner heads before re-reading already covered files. Keep a bounded periodic reconciliation pass over the full inventory to discover missing notifications and changed objects.

For F equally sized files and one new file, eliminating repeat downloads can save up to F−1 data GETs per pass before reconciliation costs. Run 1, 16 and 256 retained files, suppress the final notification and replace a previously audited object. Charge listing, metadata, retained proofs, rechecks and replay. Reject an apparent speedup if a missing tail waits beyond budget or the repair queue grows.

### 6. Choose compression by measured envelope

Build a versioned codec that preserves every canonical row, including raw text, UInt64 strings, link removals and both digest fields. Fold repeated routing fields within one contiguous owner interval. Probe compressibility on a small sample. Select plain tuples, compressed columns with raw high-entropy text, or full compression before sending. Bound expanded bytes independently of compressed size.

The [earlier envelope experiment](../../../poc/mutation-parquet/envelope/README.md) reduced 700 bytes to 403.16 on its high-entropy fixture and 29.54 on repeated text. Recompute with actual version rows and framing. The network-only gain is bounded by input bytes divided by output bytes. Reject a codec when encode plus decode exceeds saved transfer time. Meter both CPUs, base64 expansion, schema transformation, delivery bytes and reconstruction.

### 7. Seal long intervals and announce their digests

For dense sources, conditionally upload the complete ordered journal interval to a private digest-keyed object. Publish a notice containing its authenticated scope, route epoch, first and last positions, predecessor, final digest, codec, byte count and object hash. The verifier retrieves actual notice and object bytes and expands all records. Retry abandoned announcements from durable state. Keep short intervals inline.

The [reference run](../../../poc/mutation-parquet/transport/notice.md) reduced tagged Pipeline bytes by 9,120× while adding private log traffic. The earlier partial model lost to raw rows at 100 changes per reference. Screen 100, 500 and 4,000 at the same maximum age. At 100/s the largest batch takes about 40 seconds to fill. Charge object writes, downloads, retention, checksums, notices, orphan recovery and any required full-row analytics expansion.

### 8. Suppress duplicate repair while a roll is in flight

Attach a durable next-audit deadline to each offered interval. Distinguish delivery unconfirmed, delivery acknowledged, bytes observed and proof complete. Recheck discovery before retransmission. Give a newly acknowledged tail one measured roll allowance within its original freshness budget. Coalesce duplicate repair demands for the exact interval. Keep the sweep active when no later mutation arrives.

With K polls before a normal roll, the removable waste approaches K redundant sends per interval. Delay sink visibility in the local harness, then drop one acknowledged tail entirely. Measure duplicates, discovery requests, time to first repair, alarms and downstream bytes. Reject any policy extending recovery beyond the agreed deadline.

### 9. Reuse a connection only through a measured burst

Compare a direct RPC call per frame with a short authenticated stream carrying the same sequence of independently verifiable frames. Close on idle, exhausted credit or expiring authorization. Resume from durable receipts after reconnect. A hibernating receiver can reconstruct state from its cursor. Include sender connection lifetime in the trial.

The [earlier socket test](../../../poc/mutation-parquet/socket/README.md) measured 84.28 ms versus 43.36 ms locally for fifty 100-row batches. Its model consumed all request savings at roughly 83–87 ms of extra billed duration per batch. Alternate short bursts and long gaps. Meter upgrades, inbound messages, return acknowledgements, idle duration, reconnects and replay before retaining this arm.

### 10. Reserve an export channel for accumulated recovery

When a consumer interruption creates a large historical deficit, compare replaying individual intervals with downloading an authorized bookmark-pinned owner export. Apply the WAL, confirm the exact bookmark and extract every missing journal row through the same validator. Continue normal delivery for newer positions. Keep all export data private and account for duplicate overlap.

The [prior export probe](../../../poc/mutation-parquet/export/plan.md) observed ten starts per minute. A two-start shared experiment budget implies at least fifty minutes for one hundred owners before retries. First compare local verified ZIP bytes and recovery time against replay for a single dense interrupted source. Meter failed starts, download bytes, verification, residual tails and retained recovery copies. Keep any unpriced export charge explicit.

## First paired screen

Freeze the control with a source-backed gap check and matched exact reverse reads. Add only the direct copy first. Replay through one stopped consumer, one omitted suffix, a lost acknowledgement, compaction and a fresh empty index. Then test batching deadlines on the stronger arm and independently screen incremental intake against growing history. Record maximum queue age and both clock distributions through drain. Only sustained, bracketed capacity trials and matched-load cost and latency pairs can establish the three ratios.
