# Rewrite ledger

17 December 2026 · Start with [the execution guide](EXECUTION.md). Update this file after each verified checkpoint. Pin results to both code revisions. Keep large or sensitive artifacts out of Git.

**Next action** — Run the bounded preview with propagation handling, verify shadow reads, restore and teardown, then audit optional analytics and screen matched controls. Use Node 22.23.3 and allow loopback for workerd.

| Gate | Owner | Depends on | State | Evidence required to close |
|---|---|---|---|---|
| 0 · Research checkpoint | Orchestrator | — | Verified locally | dotdo `3eb5d156` plus the handoff runner and native launcher fix, primitives `ff3be3b`. Node 22.23.3 and bundled workerd 2026-07-14. All 95 POC tests, five analytics tests, three scorer tests, 5,000-change parity, replay repair, Git fsck and offline Basin comparison passed. These cover the prototypes. |
| 1 · Contracts and failing consumer | Integration | 0 | Local verified | Executable receipt/retry test with a recorded initial failure. Shared wire, query, authority and ordering contracts, lossless fixtures and compatibility matrix. |
| 2 · SQLite owner | Primitives | 1 | SQLite + public restart green, restore integration pending | Restart and concurrent retry, forced rollback, link removal, immutable history, backlog cap, alarm recovery, external generation and owner fencing. |
| 3 · Global index and local intake | Projection | 1 | Local verified | One complete scoped cut from multiple owners, exact incoming reads under lag, gap and suffix repair, empty-bucket rebuild and compaction. |
| 4 · Public runtime | Integration | 2, 3 | Local verified with packed consumers | Clean `dotdo dev`, `DB(schema, {provider})` and CLI in the same test, fresh and pinned reads, process restart, two tenants, no local ClickHouse dependency. |
| 5 · Cloud path | Transport | 2, 3 | Inventory verified, preview in development | Public command through managed DO, private stream, actual R2 sink, automatic replay and published read. Independent sink audit, fault injection, optional Basin parity and cleanup receipt. |
| 6 · Branches and experiments | History | 2, 3 | Local verified | Fork, variant, conflict, explicit promotion through authoritative writes, resume interrupted merge, isolated reverse reads, old pin and undo. |
| 7 · Release rehearsal | Independent verifier | 4, 5, 6 | Local rollback verified, hosted pending | Shadow preview and rollback with no unauthorized answers or lost mutations. Installation, build, typecheck, tests, recovery instructions and release evidence. |
| Optimization | Performance | 4, 5 for matched control | Unmeasured | Control, experiment log, raw meter evidence, sustained verification, independent comparison and residual bottlenecks. |

## Resume record

- 2026-12-17 15:22 UTC. Research baseline at 992e56ba / ff3be3b passed via `/opt/homebrew/opt/node@22/bin/node poc/mutation-parquet/handoff/check.ts` outside the loopback-restricted sandbox. The restricted Node 26 attempt timed out. No project reset.
- Red control at 6b87bac2 / ff3be3b. From packages/runtime, run `npm ci && node --test test/reserve.test.ts`. After a successful write and discarded response, workerd restart returned "missing edition and receipt after restart" on the 1.x worker service. Keep this commit for reproduction.
- Wire format at primitives 264d0cf. Contract tests cover raw data, UInt64, chain, link deltas, unknown schema, invalid text, isolation and packed legacy overflow. Independent review flagged unpaired surrogates and cross-type legacy rel collisions. Reject invalid text and restrict legacy rels to scopes with disjoint IDs across types.
- Inventory `node poc/mutation-parquet/handoff/inventory.ts --semantics` at 15:22:14Z, 9 GETs, 263 scripts / 108 DO namespaces / 43 buckets / 8 streams / 8 sinks / 10 pipelines / 24 queues. No resources created, no SQL or R2 key pair in shell. Existing Iceberg fixture untouched.
- Owner agent owns durable-worker, projection owns runtime/src/projection and tests, verification owns independent oracle. Integration owns gateway, local sink, deployment, routing and evidence.
- 387b5e42 / 5d68000: `cd packages/runtime && node --test test/reserve.test.ts` now passes on workerd and real SQLite, plus eight owner recovery and 57 legacy tests in primitives. d368b71 adds the expectedHead field for conditional promotion. Scope order is strict only with one owner, otherwise an explicit source vector. Owner get reads current, atLeast requires proof and asOf pins one commit per granted scope. Re-run the contract and lost response tests with projection enabled next.
- 535ba027 / b1becd0: `cd packages/runtime && node --test test/{contract,reserve,replay}.test.ts test/{projection,oracle}/*.test.ts`, with loopback enabled. Worker/Miniflare R2 plus disk. Two writers, separate grant, pinned reads, missing middle + final file, restart with index moved aside, repair, independent per-edge/position comparisons passed. Archive scan currently limited to 512 files / 16 MiB per cut.
- `node --test test/cli.test.ts` passed on the in-progress ai-database provider and compiled runtime, including projection stopped and process restart. The documented benchmark helper accepted read-only EXPLAIN on the isolated Iceberg table, HTTP 200. No hosted deployments yet.
- 14fe5621 / f0ed1ec passed four branch workflows including resumption, old cuts, forged undo, late edits and foreground conflicts. Cross-owner promotions are resumable. No distributed transaction is claimed. 5dfadea7 pins reads by kind using expected flags while commands and publication continue. Test via `node --test test/replay.test.ts test/branches/*.test.ts`.
- 2d676269 / 1600598 passed `node --test test/package.test.ts` with locally packed tarballs of all three packages and links to pinned external dependencies. Strict declaration checks on Node and Workers. [Compatibility](../../../packages/runtime/README.md). 11 SQLite owner and 363 targeted database checks passed. Legacy R2 tests passed after declaration repair.
- [Four tracks](../../../docs/brainstorms/2026-12-17-rewrite-scale/SYNTHESIS.md) explored packing, direct delivery, private lookups, public-only assets and partitioned publication. Three agents wrote the four analyses. No timing from prior prototypes qualifies as a matched result.
- Three rejected, torn-down Semantics.dev trials are recorded below. No outstanding retention in created resources. The raw inventory is private in the OS temporary directory. `node poc/mutation-parquet/handoff/capture.ts <pilot timestamp> <seed>` stores synthetic evidence and hashed resource IDs after teardown. Use `node preview/cloud.ts --cleanup --semantics <receipt>` from packages/runtime for interrupted cleanup. Run IDs and bundle hashes in the receipts take precedence over worktree HEAD for in-flight edits.
- The pilot estimates $0.38873 marginal per fully utilized trial at the selected envelope, not an invoice. At most 15 min, 300 client calls, 50 attempted writes, 10 MiB client bodies, 500 controller calls before teardown, 1,400 including teardown. Stop on any failed assertion. Reconfirm inventory before scaling.
- Evidence location, correctness audit, freshness, latency, throughput, cost, confidence and rollback point

## Campaign log

Add one row per trial, including rejections. Link the exact input, output and meter evidence.

| ID and code | Hypothesis and single intended change | Matched control | Correctness, lag and resource gates | Verified/s · USD/M · p99 ms | Decision and next test |
|---|---|---|---|---|---|
| [P1, 0bc72473](evidence/pilot-1797521637566.json) | Provision isolated sink and filtered notification | Setup | R2 showed hyphenated UUID. Notification, queue and bucket cleanup resumed after verifying normalized ID and name. 82 control calls, zero app calls, verified absent | — | Reject. Normalize UUID and require matching name |
| [P2, c4e604e6](evidence/pilot-1797521798094.json) | Normalize notification identity | P1 | Anonymous 403, first create failed, 57 control calls, one app attempt, verified absent | — | Reject. Probe owner readiness before writing |
| [P3, 2d676269](evidence/pilot-1797521933187.json) | Verify owner first | P2 | Reservation retry and rollback passed. Later concurrent status hit workers.dev HTML 404. 57 control calls, 19 client requests. Verified absent. Registry edits in progress, identified by bundle hash | — | Reject. Bounded retry of identical request on transient HTML errors |
| Pending | First measured single-namespace sustained control | No prior comparable campaign | Await integrated preview | — | Freeze workload before timing |
