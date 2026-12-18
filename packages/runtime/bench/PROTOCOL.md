# Measuring the verified mutation path

Run from `packages/runtime` with the linked workspace packages built and Node 22.19 or newer. Node 22 may print its experimental SQLite warning. These commands use only local synthetic fixtures.

```sh
npm run typecheck
node --test test/bench/driver.test.ts bench/driver.test.ts
node bench/local.ts --variant control --owners 1 --projectors 1 --rate 10 --seconds 4 --interval 250
node bench/local.ts --variant checkpoint --owners 1 --projectors 1 --rate 10 --seconds 4 --interval 250
```

The CLI runs a short screen. Its `driver.ts` output records every sample and cut with the first and repeated point-read stats. Cache state is unknown. The separate `sustained.ts` runner records streaming evidence to SQLite. Both return `scored: false`. Only independently metered, bracketed campaigns can be submitted to [the paired scorer](../../../poc/mutation-parquet/handoff/SCORE.md).

## Multi-owner screening

Use `node bench/matrix.ts --local --complete` for 1,000 positions at 50/s in **each** cell of the one, ten and 100 owner matrix with one, four and sixteen projectors. Each topology alternates the order of full archive and checkpoint trials. Both arms receive the same compiled Worker and require the same workload hash. Record all trials, including rejected ones. The six-second `--local` smoke test delivers only 300 positions. In its 100-owner cell this covers create and one update per owner. It leaves unlink, relink and delete unexercised.

The longer profile takes twenty seconds of offers per trial. At 100 owners, every owner has two keys and must have both keys in each of five phases. At ten and one owner it repeats complete cycles. Accept phase coverage only for exact trials with a matched command receipt, verified query and sink observation for every position. The driver validates payloads and edge changes against actual journal rows. The summary recounts owner and slot coverage from these samples, separately reports all five rates, footer traffic, request counts, peak client RSS and first and repeated point reads. A fresh process does not certify a cold provider cache. This is a topology and operation screen. Use the sustained procedure below for capacity evidence.

## Running a sustained trial

Use `runTrial(config)` from `sustained.ts` with a fresh synthetic namespace, a dedicated archive and a single consumer. Keep the authorization valid for the entire run. Fault injection has to be enabled in that isolated endpoint. Use `local(dir,definition,0,true)` for local trials. A preview must be a disposable test deployment. Never enable these faults on a shared or production route.

The following TypeScript adapter accepts an existing client, roster and dedicated local archive. Supply recorded revision IDs, including both worktrees. Use a unique ID and a fresh, private SQLite path per invocation.

```ts
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runTrial, type Sustained } from './sustained.ts'

async function localPoint(directory:string, point:Omit<Sustained,'archive'|'format'>) {
  return runTrial({
    ...point,
    format:'local',
    archive:{
      list:async()=>(await readdir(directory)).filter(key=>key.endsWith('.ndjson')),
      read:key=>readFile(join(directory,key)),
    },
  })
}
```

| Parameter | Contract |
| --- | --- |
| `id`, `campaignId`, `variant`, `revision` | Independent run ID, shared campaign ID, implementation label, precise build revision string or map. |
| `space`, `client`, `projectors` | A fresh 1, 10 or 100-owner space with one writer per ID. Use the actual connected client, authorization and configured 1, 4 or 16 projectors. Select topology before running either arm. |
| `rate`, `ramp`, `seconds` | Offered changes per second, increasing array of trial rates including this rate and integer offer duration. The runner never raises load automatically. |
| `recoveryHours`, `intervalMs` | Retention horizon for costing and fixed poll cadence. Retention is an operator commitment that needs independent evidence. Default cadence is 1 s locally and 5 s on a pipeline. |
| `format`, `archive` | `local` content-addressed NDJSON or `pipeline` JSON envelopes, optionally gzip. List all immutable keys and return raw bytes by key. Never pass the projector’s accepted row count. |
| `readSegment` | Optional with `format: 'pipeline'` only. This turns on sealed notices. Read the private segment selected by the validated SHA-256 argument, using a fixed private bucket and prefix. |
| `sync` | Optional publication adapter. Forward the compact, reverse, repair and injected-failure options unchanged and retain the returned meters separately. The phase argument distinguishes `warmup`, `poll` and `drain`. Pipeline polls use `client.advance` to request an authenticated complete prefix. Other phases and local runs use `client.measureSync`. The defaults log successful projection meters to SQLite. |
| `guard` | Mandatory for `pipeline`. Called before each external client or archive operation with offered count, call count and bytes read to date. Throw when the independent resource or spend limit would be exceeded. Account for service fanout, asynchronous delivery, retries and cleanup outside these counters. |
| `evidencePath` | A new file in a private directory. The runner creates it exclusively with mode 0600. Preserve the evidence before removing disposable resources. |

Use identical limits and polling across paired arms. Defaults allow at most 100,000 offered changes, 500,000 external calls, 512 MiB of archive reads including the terminal reread, and a 1 GiB primary SQLite file. Explicit admission caps allow up to 4 million changes, 20 million calls and 32 GiB per byte budget. Allow space for SQLite temporary files, replay storage and the write-ahead log. Each object including decompression is limited to 16 MiB. At most 65,536 keys can be listed. The runner admits up to 1,000 changes/s and 8 hours, with 256 outstanding writes including same-key queues. These are safety limits. An admission cap cannot establish a capacity bracket.

Before committing time or money, check the current intake, listing, replay and owner limits in the selected runtime build. A service that has to catch a moving source head faster than a pipeline flushes may never publish a nonempty cut. Failure to catch up is retained. A short run cannot establish an hour of capacity. A guard callback cannot cap a remote service’s independent activity. Use a separately bounded deployment with expiry, billing observation and owned cleanup.

## Evidence and verification

1. Warm an empty cut, verify that every owner is empty and reject a mixed authorized and unauthorized read. Start monotonic fixed-rate arrivals. Balance stable IDs across the roster, with two slots per owner and at least four overall. Cycle through create, update, unlink, relink and delete. Live records carry 384 bytes of repeating digest text and alternate string and numeric equality values. Repeating text is deliberately compressible and limits generalization. Every tenth command is repeated with the same key, including the first command.
2. Each successful cut makes six parallel authorized reads pinned to the exact manifest. They include documents, outgoing and incoming edges with tombstones, a shared hot target, typed equality and a point. The endpoint is the last reply across those six probes. A mutation first counts as queryable at the earliest independently verified cut covering its owner position. Superseded changes still require full receipt and journal proofs.
3. Fetch only the new per-owner history, at most 100 rows per call. Check the complete vector, route, generation, sequence, digest chain, raw content hash, receipt input hash, result, fields, relationship deltas and unlink-on-delete semantics. Independently fold bounded live state to calculate six expected hashes. Shape, values, multiplicity and source positions all contribute.
4. Read each newly discovered object. Validate its encoding, envelope, content digest and exact version bytes against the source. Identical duplicates add spend only. At the end, reread every object and check its original SHA-256. A missing or changed object, unexpected action, duplicate journal position or incomplete source tail fails verification. Use a dedicated archive with a single scope. Extra keys from other experiments are rejected.
   For sealed transport, list only pipeline notice files. The verifier accepts one envelope or an array per line, rejects duplicate wrapper fields, checks the exact canonical notice schema and verifies every private segment independently. No path from the payload reaches the reader. Size, SHA-256, schema, owner route, sequence interval, row count, chain and endpoints must match. A segment without a sink notice cannot earn credit. The first sink timestamp includes the private read. Every referenced object is read again at the final check. The short driver records notice metadata in `noticeProof` and segment metadata in `finalProof`. The sustained runner stores receipt and segment events in SQLite. Both count segment reads and bytes. The sustained archive byte limit includes these bytes. The short screen has a separate 1,024-read and 64 MiB total segment limit.

5. Around the midpoint, request a forced failure before the publication switch. Read the unpinned public head and require the preceding cut. Continue offers, then repair and compact. Require a verified advancing cut and additional accepted writes before offers end. Local polls request repair throughout. Hosted ordinary polls publish only authenticated complete prefixes, with explicit repair on recovery and a strict final drain. Missing sink intervals count against elapsed time. This verifies a consumer interruption. Owner eviction, full restore and deployment rollback are separate release tests.
6. Drain to equal committed, delivered, audited and published positions for every owner, zero pending writes and no outstanding reverse files. Recheck authorization. Rebuild a fresh Miniflare R2 projection from exact retained sink rows in source order, compacting in batches, and compare the complete final vector and all six answers. This replay uses the real projector and the independent expected results. Record its work separately from hosted recovery charges.

SQLite tables retain each arrival and receipt, unique journal positions and sink bytes, immutable object checksums and events. Events include configuration, publication meters, cut proofs, timing, waits, faults and the final result. Keep original files and receipt logs private. A missing result event or modified evidence file disqualifies the run. The journal records the response timestamp for the first cut covering the position and the first independent observation of its sink bytes. Repeated reads count against metered work.

## Timing and interpretation

Version 2 anchored a monotonic clock to UTC once at startup. Its failed historical windows stay rejected. Version 3 uses monotonic time for scheduling, dispatch and response durations, and records raw UTC beside monotonic time at every dispatch, first mutation reply, query reply and sink observation. The UTC of the last monotonically arriving probe ends commit-to-query time. Raw owner milliseconds are subtracted from that UTC and from the sink observation UTC. No time offset is fitted or removed from measured delays.

The recorder and referee separately compare the two elapsed times between successive samples and over every complete dispatch-to-reply, dispatch-to-query and dispatch-to-sink interval. The greatest absolute difference is `maxClockDriftMs`. Report the maximum absolute offset since warm-up separately as `maxEpochDriftMs`. Accumulated differences between the clocks across an hour do not enter these per-mutation estimates. The verification reserve is outside endpoint sampling. A v3 window requires a new v3 control and the same workload hash.

The owner timestamps a version within its transaction. The resulting freshness measurement is a proxy for actual durable commit time. The response-to-query and dispatch-to-query distributions separately bound client observations. Crediting latency requires documented cross-clock uncertainty, including any transaction-timestamp bias. Clock drift over 10 ms or a source time outside the request interval by over 5 ms invalidates the run. Report these bounds alongside p50, p95 and p99. If the clock uncertainty could change the result, leave the comparison unresolved.

Track generator delay, same-key queue delay, event-loop p99, process CPU, RSS, missed polls, observer wall time, peak outstanding work, compaction and maintenance debt. A scheduling or dispatch slip over 250 ms disqualifies the run. Separate observer-caused misses from service delays. More than 1% of polls missed by verification, with a one-poll allowance, disqualifies capacity. The observer’s own work remains in the measured interval. The sustained gate also checks that mean outstanding work over 65–90% of the window stays within one poll batch of the 10–35% window. The reported oldest pending age spans the later of correct query and observed sink bytes. Incomplete runs have only partial age distributions. Use their error and authoritative pending counts, never a partial quantile as a passing result.

For each arm run the same increasing open-loop ramp and retain the next higher failed step. A rejected admission, bad receipt, missing sink, aborted guard or failed verifier cannot establish that step. Collect a separate matched-load run at or below both capacities. Each qualifying run offers writes for at least 3,600 seconds. A fixed 300-second reserve includes warm-up, final drain, evidence processing and replay. Finishing early leaves the rest of the fixed interval idle and billable. Overflow fails. The scorer uses the whole window for throughput. Run both arms within 24 hours and interleave fresh controls. Keep failed trials and repeat paired measurements to assess variability.

## Pricing and scoring

Supply a separate `Invoice` per matched run. Each line carries a unique meter, quantity, physical unit, marginal USD per unit, price reference, measurement reference and covered stages. Include SQL, requests, duration, CPU, physical storage, delivery, independent verification, reads, retries, compaction, retained history and recovery over the same horizon. A request meter covering retries is charged once. Record genuinely zero rates or quantities with supporting evidence. Never substitute client call counts, partial projection counters or free-tier credits for all-in marginal charges.

Call `arm(capacity,higher,matched,invoice,{source,errorBoundMs})` for each implementation. The helper validates retained summaries, fixed workload, clock bounds, pricing coverage and the next failed rate. It cannot authenticate tariff provenance or an operator’s cost or clock evidence. Keep those linked records with the campaign. Store the two returned arms as a JSON pair keyed by `control` and `candidate`. Run the paired scorer from `poc/mutation-parquet`.

```sh
node handoff/score.ts /path/to/measured-pair.json
```

Report candidate/control verified capacity, control/candidate matched cost per million and control/candidate matched p99 separately. A simultaneous 10× claim requires all three qualifying ratios on one design. Preserve alternatives with a tradeoff.
