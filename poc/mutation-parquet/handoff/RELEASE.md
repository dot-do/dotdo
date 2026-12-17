# Preview release record

17 December 2026 · [Initial ledger](STATE.md) · [Procedure](EXECUTION.md) · [Operator runbook](../../../packages/runtime/RUNBOOK.md) · [Scoring criteria](SCORE.md)

The integrated deployment is a private, disposable Semantics.dev preview with synthetic data. No production traffic entered the experiment. Local Git only. The evidence below distinguishes the revision uploaded for each pilot from follow-up improvements. New gates require matching artifacts when their behavior changes.

## Release checks

| Gate | Evidence | Status |
|---|---|---|
| 1. Contract | [First failure and portable contract](STATE.md#resume-record), [reservation acceptance](../../../packages/runtime/test/reserve.test.ts) | Red at 6b87bac2 with the old owner. Retry after process restart, one sale, changed input rejection and rollback pass locally. |
| 2. Owner | [Recovery cases](../../../packages/runtime/test/review/fences.test.ts), [orders](../../../packages/runtime/test/review/reservations.test.ts), [owner package](../../../../primitives.org.ai/packages/digital-objects/README.md) | External incarnation and receipt floors, exact SQLite position, atomic links, orders and CDC. Preserve the registry and upgraded owner when reverting a reader. |
| 3. Index | [Replay and coverage](../../../packages/runtime/test/replay.test.ts), [reader rules](../../../packages/runtime/src/projection/README.md) | Missing tail and middle, duplicates, unknown schemas, compaction, stale index, cold rebuild and private history checked. |
| 4. Runtime | [Developer entry point](../../../packages/runtime/README.md), [offline consumer](../../../packages/runtime/test/package.test.ts) | CLI, persistent local development, DB adapter and tarballs. Strict non-hoisted provider and DB consumers passed at 91c342f7 / b2a2f49. Final cold build check outstanding. |
| 5. Hosted transport | [P8](evidence/pilot-1797524687681.json) and [A1](evidence/analytics-69b2b658b3b793842a63d81d.json) | Lost response, measured owner restart, receipt, missing final file, independent raw audit and shadow pass. Separate optional Iceberg SQL trial was run against P6. |
| 6. Branches | [P7](evidence/pilot-1797523030570.json) and [branches protocol](../../../packages/runtime/preview/BRANCHES.md) | P7 verified 82 comparisons over nine historical cuts. P9 was interrupted. Repeat on the latest candidate. |
| 7. Rehearsal | [Rollback runbook](../../../packages/runtime/RUNBOOK.md), [W1–W3](STATE.md#campaign-log) | P10 continued writes under a pinned reader and restored the live head. Sustained gate open. |

## Additional checks and experiments

- 43f473ed admits two independent restore candidates in the concurrency test. d1fd5996 / 369601e passed 105/106 runtime tests from clean archives. The audit child tried to open a Git repository inside a tarball. 71bec74e attaches the source revision when extracting the tarball. It does not fabricate a Git history.
- c13a0a54 and d88b90cd. A journal under 2 MiB could exceed the maximum page after replacing actor and action fields during restore. The new preflight rejects oversized replacements before fencing. A previously staged prefix can be resumed with bounded paging. Six targeted restore and promotion tests passed.
- [Sparse grants](../../../packages/runtime/bench/SPARSE.md). 84 writes across 18 configured scopes including idle and hidden namespaces and a hidden variant. 17 denials. Sessions cut R2 calls on eight local targeted read workloads from 2,304 to 492 and bytes from 3,863,179 to 913,003. These exclude the full shadow scans.
- [Publication overlap](../../../packages/runtime/src/projection/OVERLAP.md). 3e0ba6e6 plus 4082100b. Five synthetic cuts under 25 ms injected object-store waves took a median 2,119 ms serial and 858 ms concurrent. Independent GETs fell from 37 to 30. Mandatory source reads, uploads, checksum validation and head switches still impose a floor. This phase result cannot be used as an end-to-end latency ratio.
- [Archive descriptors](../../../packages/runtime/bench/ARCHIVE.md). c5c11dd4. With 4,096 local files the median inventory fell from 110 to 55 ms wall time and from 354 to 53 ms CPU. Every call still hashes every byte. Descriptor reuse is opt-in. W1–W3 used the earlier reader.
- 27bd7443. With the optional journal path, `advance(scope,{managed:true})` verifies the managed prefix. It leaves any higher, independently published head in place. Missing managed intervals still retain outbox debt. Explicit `sync` and independent raw replay remain mandatory.

## Hosted admissions

| Run | Control or change | Exact positions | p99 ms | Verified/s including fill and drain | Class A / B successes | Scope subtotal USD |
|---|---|---:|---:|---:|---:|---:|
| [S3](evidence/pilot-1797524081579.json) | Full managed rows | 20 | 46,052 | 0.364 | 42 / 142 | [0.00024076](evidence/usage-1797524081579-1797525145185.json) |
| [S4](evidence/pilot-1797524218660.json) | Additional private copy | 20 | 17,186 | 0.355 | 64 / 245 | [0.00037712](evidence/usage-1797524218660-1797525289047.json) |
| [S5](evidence/pilot-1797524363279.json) | Immutable segments and references | 20 | 39,318 | 0.331 | 48 / 136 | [0.00050230](evidence/usage-1797524363279-1797525432035.json) |

These subtotals have **different meter coverage**. They are unsuitable for comparison as total costs. For S3 and S4 the available groups covered R2 operations and uncompressed JSON volume. S5 returned additional DO and transfer groups, but no Worker CPU or requests, physical storage or complete queue counts. Even after 15 minutes an empty adaptive group is unknown. S3 breached its freshness bound. S4 reduced p99 on this short pair at the expense of R2 work. S5 retained a weaker but distinct delivery option. The last of all six correct replies to one pinned vector defines the endpoint. Time to a stream send acknowledgement is excluded as a substitute.

## Continuation

P9 at 566ad96f / 3f116ea reached promotion, undo and a restore request. The controller encountered HTTP 429 and 401 during cleanup. The teardown error masked the preceding run error, so no cause is assigned to the interruption. [P9](evidence/pilot-1797524797120.json) cleanup resumed from its private receipt and verified all resources absent at 16:44:33 UTC. A separate nine-request account census at 16:44:53 returned the original 263 Workers, 108 namespaces, 43 buckets, 8 streams, 8 sinks, 10 pipelines and 24 queues.

- 71bec74e / 369601e (cold archive trial dd-9dh1nk). Two test failures. Tampering with a single timing sample can violate first-visible equality without affecting any reported quantiles. Also, Miniflare can drain an earlier body before a later dispatch. Read the publication pin before the second request. be220322 passed nine projection and admission tests.
- 715aba5a / b2a2f49. Seven offline control-plane tests passed. Retry an unauthorized GET once with a newly verified account. Reconcile writes from inventory. Store the rate-limit deadline in the receipt and pause cleanup once for a bounded interval. Keep a separate failure record in case teardown also fails.
- P10 acceptance reserves $0.38873 and P11 branches $0.39017. Applying the same default envelope retroactively to P1 and including the three slightly higher branch estimates, the 17 serving pilots through P11 total $6.61273 before account rounding or allowances. This excludes A1, local costs and read-only account checks. The three follow-up 10-second screens reserve $1.16619 together. Two 120-second admissions at 1/s would add about $0.30, then two one-hour windows at 1/s would add about $1.47 if viable. Require verified teardown after each arm. Preview limits are operational stop conditions and planning estimates. No provider invoice total is available.

### Post-fix replay and publication

- [P10](evidence/pilot-1797525998647.json) at 715aba5a / b2a2f49 passed a real restart after losing a reply, retry and transactional rollback, two writers, an unauthorized tenant, an absent final mutation, replay and read rollback with writes continuing. The independent sink reader found eight unique mutations and one duplicate. Fifteen shadow probes matched four owners, four documents and seven edges, including tombstones. 126 client attempts, 170 controller requests, 107 query reads, 194,885 query bytes. Teardown verified 16:51:50 UTC.
- ca2a702c and 7c0e370e / b2a2f49. Run `node --test test/{advance,journal,replay,direct}.test.ts` from packages/runtime. Eight tests passed. A managed roll cannot starve journal publication. The new checkpoint stores a separate contiguous managed vector tied to the entire prior inventory. Replay checks see both copies of overlapping rows. They reject a conflicting substitute. In a second two-owner check, withholding A16 advanced published sequences from [30,31] to [40,41] and left managed coverage at [15,41]. Strict drain rejected the hole. Reinstating A16 cleared all debt and accepted zero new changes.
- f9475d62 and 665a6fe8. The offline window verifier now recomputes the hosted cut timeline from SQLite and the independent compressed inbox. Three offline audit tests and eleven cost and admission tests passed. Raw trial data remain private in the temporary trial directories. The summary command is `node poc/mutation-parquet/handoff/window.ts <directory> <label>`. It retains metering reported by the controller separately from observations independently checked against the raw trail.

- [Offline summary check](evidence/window-smoke.json). Retained 90/90 verified samples from the earlier 18-second one-partition session screen, p99 2050 ms. This exercises the independent reporter, not a capacity claim.
- [Hot edges](../../../packages/runtime/bench/hot.md), 68ad1715. Dividing a common host into four stripes raised the three-cut GET count from 20 to 29. Reusing outgoing fragments reduced it to 14 but transferred up to 22% more bytes for an isolated hot lookup. Two sets of 128 W3 cuts put an optimistic bound of 1.007× to 1.060× on p99 improvements from removing read and reverse phases at unchanged publication times. Next test receipt-triggered publication under the same watchdog and proof requirements.
