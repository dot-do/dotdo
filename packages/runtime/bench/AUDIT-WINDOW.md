# Auditing a completed local window

From `packages/runtime` on Node 22.23.3 with the runtime's dependencies installed, run

```sh
node bench/audit-window.ts /path/to/window-directory
node --test bench/audit-window.test.ts
```

Each argument must be a completed `window.ts` directory containing only settled evidence. The command opens `evidence.sqlite` with SQLite immutable read-only mode, uses in-memory temporary storage, and never queries a live service. A missing `result.json` or a journal sidecar means `unfinished`. Leave the active session alone and try again after the writer closes. Keep the two original files private. The SQLite file contains full synthetic owner and archive records.

Output is one JSON summary per argument. A nonzero exit indicates that at least one window did not pass. `verified` requires a passing admission and successful revalidation. `rejected` preserves the driver's recorded failures. When `partial` is true, only configuration, file integrity and the recorded counts have been checked. No mutation earns verified credit. `invalid` identifies a failed evidence check. No result from this tool is a capacity bracket or a comparative score. Short windows are useful for instrumentation checks.

## Independent checks

- Compare the original result event with the report, the frozen workload with the run configuration and the file hash and length with the recorded evidence. Hash the settled files again after inspection.
- Derive every scheduled command from its index, regenerate hashed routing, match actor, action, idempotency key, receipt input hash, result, position, per-owner previous digest and exact canonical body. Check retries and same-key ordering. Recover each local NDJSON object from contiguous source intervals of up to 100 rows. Match the length, SHA-256 and first observation, including overlapping retries.
- Recompute six answer hashes at every historical vector using a separate document and edge model. Include removals, full source positions, the hot target, typed equality and a point lookup. Require the first covering cut for each visibility timestamp. Validate polling, claimed compactions, interruption before publication, the preceding visible pin, recovery with further writes, terminal reverse debt, and recorded authorization denials.
- Derive all six timing distributions, early and late backlog windows, admission flags and end-to-end verified throughput. Rebuild another projection from the retained rows using a fresh memory bucket and the installed projector. Require the same replay head hash, vector and six answers. This step checks reproducibility with the installed reader and writer. A format change may require checking out the recorded build.

## Interpretation

These are consistency checks on saved evidence. Preserve an independent copy of the reported hashes. The files have no external signature. They do not include raw HTTP traces, deployment artifacts, an external clock or independent proof of machine identity. Retried receipt equality, authorization responses, observer drift, individual fault acknowledgments, compression behavior and terminal rereads were checked by the original harness. The offline verifier can cross-check counters and committed outcomes, but cannot reobserve those events. The owner timestamp is sampled inside the transaction. Compare it with the dispatch and response distributions before estimating clock uncertainty.

The summary omits run names, resource IDs, private paths, raw payloads and free-form error text. Its source, workload and evidence hashes allow matching to a private run log. Check implementation and topology separately from the workload hash. Controller placement, sink and retention costs, and hosted behavior require separate evidence. For admission and comparison criteria see [PROTOCOL.md](PROTOCOL.md).
