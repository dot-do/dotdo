# Pinned query sessions

A single authenticated request can serve several queries at the same explicit cut. On the [100-owner read fixture](READS.md), sharing verified bucket reads reduced GETs from 499 to 278 with 16 source shards. With a single shard, sharing reduced GETs from 94 to 38. **The combined configuration used 13.13× fewer bucket GETs than the original 499-GET control.** The session alone accounted for 1.79× and 2.47× on the two respective layouts. These observations measure query I/O. Throughput, cost and p99 still require matched end-to-end trials.

## Client contract

```ts
const cut = {asOf: pins.map(pin => pin.commit)}
const {answers, stats} = await client.querySession(scopes, [
  {kind:'where', where:{}, includeDeleted:true},
  {kind:'outgoing', includeDeleted:true},
  {kind:'incoming', includeDeleted:true},
  {kind:'incoming', target:'https://schema.org.ai/Dataset'},
  {kind:'where', where:{tier:1}},
  {kind:'point', id:'post-000000'},
], cut)
```

Supply one commit per requested scope in scope order. Optional `atLeast` positions must be covered by that cut. Use individual `query` calls when different query kinds should follow different default rollback pins.

The Worker checks every grant before opening a session and rechecks recovery and grant expiry before returning any results. The session checks the configured roster for every answer. A missing fragment, mismatched ETag, invalid probe, unknown commit or unserved generation rejects the batch. An earlier explicit cut remains available during restore. The caller receives answers in input order.

Each query runs the ordinary projection reader. A private request-local bucket adapter retains verified metadata and Parquet bytes for compatible later reads. A cached range must match the object name, ETag and complete requested byte span. A broad scan ahead of a point probe can serve both its footer and filtered chunks. Each probe still performs its own selection, decoding and freshness checks. A new request starts empty.

The request permits one through eight probes. The session limits physical GETs to 900, physical bytes to 32 MiB or a smaller caller-specified `maxBytes`, total output rows to 32,768 and the sum of encoded answers to 8 MiB. The existing per-query read limits still apply. File parallelism stays inside each probe. The shared read limiter uses the configured read width or defaults to four for sessions.

## Evidence

From `packages/runtime` on Node 22.19+ with local loopback enabled, run `node --test test/projection/session.test.ts test/package.test.ts` and `npm run typecheck`. The public-client test sends six probes in one workerd request, compares all results with single reads, tests a hidden tenant and foreign historical commit, and checks the fence during a staged restore. The package test checks the Node and Worker type boundaries.

The meter fixture runs the same five deterministic cuts, six probes, 100 owner histories, 200 records, third-cut reverse lag and fourth-cut compaction as [the independent read experiment](READS.md). It invokes the projection directly against Miniflare R2. It checks every answer hash against the independent history model, verifies full pins and counts actual bucket calls outside the adapter. Each cut starts a fresh session. The comparison uses width eight on both source layouts.

| Source shards | Independent GETs | Session GETs by cut | Session total | Independent bytes | Session bytes | Encoded answers | Peak GETs |
|---:|---:|---|---:|---:|---:|---:|---:|
| 16 | 499 | 36, 52, 84, 36, 70 | 278 | 3,369,259 | 1,519,163 | 3,224,616 | 8 |
| 1 | 94 | 6, 7, 9, 6, 10 | 38 | 2,271,765 | 849,410 | 3,224,541 | 4 |

The independent byte counts match the width-eight controls. The original width-one control transferred 3,301,831 bytes. Changing topology requires a fresh source head, and a single shard retains the partition and job limits described in [READS.md](READS.md).

Session `stats` report actual bucket reads, bytes, metadata bytes, data ranges and footer bytes. Each physical charge belongs to the first answer that fetched it. Sum those per-answer counters or use the session total once. The separate `logicalReads` and `logicalBytes` counters include cached accesses. Per-answer file and group counts describe decoding work. `answerBytes` counts serialized answers, excluding the outer envelope and HTTP overhead. Include client transport, serialization, CPU, memory, publication and retained data when comparing cost. A combined response waits for its last probe. Measure that endpoint explicitly before enabling this route in a latency-sensitive workload.
