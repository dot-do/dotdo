# Rebuilding a private projection from a frozen local archive

[Tool](paged-recovery.ts) · [Tests](paged-recovery.test.ts) · [Live recovery procedure](../RUNBOOK.md#storage-loss-and-retention)

**Status at 883b77c3**  Six short offline tests and a focused strict TypeScript check passed on Node 22.23.3. These cover a persisted Miniflare R2 restart, an idle owner, cross-file retries, tombstones, changed input, a missing tail, conflicting rows, interruption after the first of two pages and a small reconstructed window. Subsequent runs passed the opt-in test above 16 MiB and both retained window replays. See [local verification](#local-verification-on-17-december-2026) for scope and measurements.

This operator rebuilds one exact terminal projection in a fresh, private local directory. It has no path to the serving registry, customer traffic or an existing bucket. Runtime intake still has its original 16 MiB budget. Paging trades a bounded working set for SQLite staging, two input scans, additional Parquet commits and a complete readback. Intermediate commits use a synthetic publication schedule. Keep them offline.

## Trusted inputs

1. Stop delivery at the selected cut. Use an immutable snapshot containing only the local content-addressed NDJSON files for one scope. Protect the snapshot, checkpoint and output parent from concurrent writers. Use a separate filesystem snapshot if writes must continue.
2. Obtain the full trusted head vector independently of the files being repaired. Use the authenticated owner roster at a drained cut. Include every owner, including idle owners with sequence `"0"` and the zero digest. Require one exact route per owner. Mixed scopes, previous incarnations and later positions fail closed.
3. Use a separately retained inventory from that cut. The checkpoint JSON contains exactly `heads` and `inventorySHA256`. Compute the latter over every sorted lowercase file name, each followed by one LF, including the last. Each name is the SHA-256 of the actual file followed by `.ndjson`. An empty inventory hashes the empty string. The inventory commitment detects loss of an object containing only duplicates.
4. Obtain the SHA-256 of the exact checkpoint file bytes from an independent authenticated source. Computing a new seal from suspect data defeats this check. Keep the checkpoint outside the archive and protect all raw files and logs as sensitive.

Run from `packages/runtime` with the sibling digital-objects package built. Supply an existing private parent and an unused output name outside the source. The operator creates that directory with mode 0700.

```sh
node bench/paged-recovery.ts --local "$SNAPSHOT" "$CHECKPOINT" "$CHECKPOINT_SHA256" "$FRESH_DEST"
```

### Retained synthetic windows

The [window runner](window.ts) removes its original state directory. For an independently checked, settled, single-owner local trial, supply the separately recorded `independent.evidenceSha256` from the sanitized window report. Review the independent report first. The SQLite file supplies the final cut and the original object manifest under that trusted hash. The operator opens it immutable and query-only, refuses active sidecars and checks its digest before and after reconstruction.

```sh
node bench/paged-recovery.ts --window "$WINDOW_DIR/evidence.sqlite" "$EVIDENCE_SHA256" "$FRESH_DEST"
```

Reconstruction walks the retained journal in sequence order and matches contiguous batches of up to 100 rows and 2 MiB against each recorded name, SHA and length. Every object must match. This exercises reconstructed bytes with original boundaries and duplicates. It cannot establish physical survival of the original files. An incomplete trial is unsuitable as an authority. The reader limits the evidence file and cumulative candidate matching bytes to 1 GiB each.

## Checks and limits

| Stage | Enforced boundary |
|---|---|
| Input | 1–100 owners, checkpoint up to 1 MiB, 65,536 files, 256 MiB total, 16 MiB per member. Read in chunks up to 64 KiB. Every canonical UTF-8 version ends with LF. |
| Ordering | Up to 400,000 deliveries and 100,000 unique positions across the roster. SQLite stores one canonical row per owner and sequence. Only identical retries coalesce. Each chain starts at zero and must end at the trusted digest. |
| Staging | 1 GiB SQLite main database limit, 4 MiB target cache. The independent current-state comparison includes tombstones and admits up to 32,768 combined document and edge rows and 8 MiB of canonical values at every step. |
| Projection | At most 1,024 pages, each up to 512 versions, 2 MiB serialized array and 4,096 link deltas. Compact every fourth page and at the final cut. Check cumulative attempted writes against 512 MiB after each publication. |
| Verification | Reopen Miniflare and validate each page of historical positions against the terminal proof tree. Check documents, outgoing and incoming links including tombstones against SQLite, with no reverse tail. Rehash every input file and check the complete inventory again. |

The input and working-state caps are separate. This design targets long histories over a bounded current state. Existing projection limits apply. Leave disk headroom for temporary journals, R2 persistence, reconstructed files and write overhead. The short JSON report includes elapsed time, sampled Node RSS, Node CPU in microseconds, page limits and selected logical I/O. It excludes child process CPU and RSS and cannot establish billed usage.

## Interruption, verification and rollback

Require exit success, a complete `verified.json` and the returned SHA-256 of those bytes. Retain that digest separately. The marker binds the input seal, inventory digest and reopened projection pin. The marker alone gives no protection against later disk damage. On failure or interruption preserve the original snapshot and the incomplete directory, resolve the cause, and restart with a new destination. The tool never resumes a partial directory. A failed run leaves the existing serving path unchanged.

Do not attach the private index to the live runtime. The rebuild does not restore the original commit IDs, historical branch pins, SQLite owners, receipts, registry, generation fences or administrative flags. A serving migration still requires independent authorization, a final freshness check, shadow comparison and a separate verified cutover and rollback procedure.

```sh
node --test --test-concurrency=1 bench/paged-recovery.test.ts
PAGED_RECOVERY_LARGE=1 node --test --test-name-pattern='over 16 MiB' bench/paged-recovery.test.ts
```

The second command opts into 288 unique synthetic versions with 64 KiB payloads on one repeatedly updated record.

## Local verification on 17 December 2026

The runs were sequential on Node 22.23.3 with the tool from `883b77c3`, checkout `6892230a` and sibling `809f8c0`. The synthetic test used `nice -n 15`. Each standalone `--window` invocation used `nice -n 12` and a new private destination. The source trials used the same frozen Worker bundle and workload digest, as recorded in [W4](../../../poc/mutation-parquet/handoff/evidence/window-w4.json) and [W5](../../../poc/mutation-parquet/handoff/evidence/window-w5.json). Both independent reports have `exact: true`. W4 passed the timed workload. W5 failed generator, freshness and audit-age checks. Rebuilding its terminal state does not change that rejection.

| Measured | Synthetic | W4 reconstructed | W5 reconstructed |
|---|---:|---:|---:|
| Files | 9 | 5,082 | 3,745 |
| Input bytes including duplicates | 19,047,257 | 10,036,132 | 7,634,141 |
| Unique positions | 288 | 7,200 | 7,200 |
| Duplicate deliveries | 0 | 2,562 | 214 |
| Unique bytes including LF | 19,047,257 | 7,416,356 | 7,416,356 |
| Projection pages | 10 | 15 | 15 |
| Maximum rows in a page | 31 | 512 | 512 |
| Maximum serialized page bytes | 2,050,265 | 528,356 | 528,356 |
| Terminal documents / links, including tombstones | 1 / 0 | 4 / 8 | 4 / 8 |
| Peak encoded current state, bytes | 65,931 | 6,408 | 6,408 |
| Projection PUT attempts / bytes | 40 / 98,559 | 77 / 635,062 | 77 / 635,045 |
| Historical proof GETs / bytes | 29 / 60,482 | 49 / 1,225,327 | 49 / 1,225,327 |
| Terminal query GETs / bytes | 5 / 8,277 | 8 / 15,297 | 8 / 15,298 |
| Staging SQLite file bytes | unmeasured | 28,655,616 | 28,622,848 |
| Internal wall time, seconds | 3.747 | 5.300 | 4.265 |
| Node CPU, seconds | 1.424 | 3.353 | 2.655 |
| Highest sampled Node RSS, bytes | 282,525,696 | 266,846,208 | 285,605,888 |

The timer starts inside `recover` and ends before writing the completion marker. It includes reconstruction when requested, the cold projection build, the second Miniflare instance and the terminal input recheck. The synthetic fixture is generated before timing and held by the test. Sampled process memory includes the TypeScript loader and any fixture allocations. A 2 MiB page limit does not bound process RSS to 2 MiB. Only the synthetic case exceeded 16 MiB. These are individual functional observations with a small current state. They establish neither an hour at a higher rate nor a hosted recovery budget.

### Evidence checks

For each window, hash the original SQLite file and compare its length and digest with the linked independent report. Check the completion marker against the SHA returned by the CLI. In the original database opened immutable and query-only, compare the sorted `objects.key` values with the reconstructed file names and the inventory digest above. Sum `length(CAST(raw AS BLOB)) + 1` over `journal` to check unique bytes. Compare the reopened marker's full pin with `replay.pin` in the original `events` row whose kind is `result`. Check the PUT attempts and bytes against the independent report's replay totals.

All of those checks passed for both windows. Their reconstructed commits match the earlier **offline replay** commits using the same page schedule. This establishes no equivalence between the recovered intermediate pins and the thousands of original serving cuts.

| SHA-256 | W4 | W5 |
|---|---|---|
| Original evidence SQLite | `664df21b1b35b06e683a34828b4bbc4985ad549c08a0244377f0c20d40203303` | `341c42afa0171953dcbfd16df842c156c31ac6809aee84ddf1eb65590f3d7b2c` |
| Reconstructed inventory | `d2ea21f8e906ff229f86db2b6e3fbeb946832231a6aba32e4e2b3b8cdd5667ad` | `125a195565a07bd329727dfa1017d1040dff82ca16f69075ba6ebc6c3c2686d9` |
| Completion marker for this run | `c77cdccc036a2a66bb075465fc782c5588c8c93094727b3c1095a38927f9ffd0` | `4c7c11bc02c04083cd8e10bb8483577318fd995ab2e3e3e7b83bc9c55697a7bb` |

Marker hashes include timings and vary across repetitions. Keep them with the corresponding private artifacts. A separate initial W4 attempt using a TypeScript wrapper passed through standard input stalled after staging, with both Node and the local workerd process idle. The cause is undetermined. The processes were stopped after normal termination did not complete. The partial destination had no completion marker and was preserved. Its time is excluded from the successful standalone run above. Use the documented CLI and supervise stalled attempts externally.
