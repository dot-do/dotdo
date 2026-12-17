# Rebuilding a private projection from a frozen local archive

[Tool](paged-recovery.ts) · [Tests](paged-recovery.test.ts) · [Live recovery procedure](../RUNBOOK.md#storage-loss-and-retention)

**Status at 883b77c3**  Six short offline tests and a focused strict TypeScript check passed on Node 22.23.3. These cover a persisted Miniflare R2 restart, an idle owner, cross-file retries, tombstones, changed input, a missing tail, conflicting rows, interruption after the first of two pages and a small reconstructed window. The opt-in test above 16 MiB and replays of retained W4/W5 evidence are **unrun** pending settlement of W5. No scale, performance or release credit.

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

The second command opts into 288 unique synthetic versions with 64 KiB payloads on one repeatedly updated record. Report the measured input size and maximum page size alongside verification results.
