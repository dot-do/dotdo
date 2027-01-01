# Rewrite ledger

17 December 2026 · Start with [the execution guide](EXECUTION.md). Update this file after each verified checkpoint. Pin results to both code revisions. Keep large or sensitive artifacts out of Git.

**Next action** — Run `node poc/mutation-parquet/handoff/check.ts` in the dotdo worktree. While it runs, start the public last-print acceptance test in TypeScript. Record the first failure, implement the smallest real owner transaction, then reproduce the result after a process restart. Use the ledger below as the handoff between agents.

| Gate | Owner | Depends on | State | Evidence required to close |
|---|---|---|---|---|
| 0 · Research checkpoint | Orchestrator | — | Verified locally | dotdo `3eb5d156` plus the handoff runner and native launcher fix, primitives `ff3be3b`. Node 22.23.3 and bundled workerd 2026-07-14. All 95 POC tests, five analytics tests, three scorer tests, 5,000-change parity, replay repair, Git fsck and offline Basin comparison passed. These cover the prototypes. |
| 1 · Contracts and failing consumer | Integration | 0 | Ready | Executable receipt/retry test with a recorded initial failure. Shared wire, query, authority and ordering contracts, lossless fixtures and compatibility matrix. |
| 2 · SQLite owner | Primitives | 1 | Waiting | Restart and concurrent retry, forced rollback, link removal, immutable history, backlog cap, alarm recovery, external generation and owner fencing. |
| 3 · Global index and local intake | Projection | 1 | Waiting | One complete scoped cut from multiple owners, exact incoming reads under lag, gap and suffix repair, empty-bucket rebuild and compaction. |
| 4 · Public runtime | Integration | 2, 3 | Waiting | Clean `dotdo dev`, `DB(schema, {provider})` and CLI in the same test, fresh and pinned reads, process restart, two tenants, no local ClickHouse dependency. |
| 5 · Cloud path | Transport | 2, 3 | Waiting | Public command through managed DO, private stream, actual R2 sink, automatic replay and published read. Independent sink audit, fault injection, optional Basin parity and cleanup receipt. |
| 6 · Branches and experiments | History | 2, 3 | Waiting | Fork, variant, conflict, explicit promotion through authoritative writes, resume interrupted merge, isolated reverse reads, old pin and undo. |
| 7 · Release rehearsal | Independent verifier | 4, 5, 6 | Waiting | Shadow preview and rollback with no unauthorized answers or lost mutations. Installation, build, typecheck, tests, recovery instructions and release evidence. |
| Optimization | Performance | 4, 5 for matched control | Unmeasured | Control, experiment log, raw meter evidence, sustained verification, independent comparison and residual bottlenecks. |

## Resume record

- Active change and latest green commits in both repos
- Reproduction command, failed assertion or bottleneck, exact next experiment
- Assigned files, open dependencies, integration and review status
- Cloud resources created, retained or removed, measured usage, estimated outstanding spend and remaining approved scope
- Evidence location, correctness audit, freshness, latency, throughput, cost, confidence and rollback point

## Campaign log

Add one row per trial, including rejections. Link the exact input, output and meter evidence.

| ID and code | Hypothesis and single intended change | Matched control | Correctness, lag and resource gates | Verified/s · USD/M · p99 ms | Decision and next test |
|---|---|---|---|---|---|
| Pending | First measured single-namespace sustained control | No prior comparable campaign | Await integrated preview | — | Freeze workload before timing |
