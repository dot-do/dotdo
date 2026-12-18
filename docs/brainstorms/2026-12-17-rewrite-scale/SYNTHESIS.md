# Move audit work off the repeated full scan

17 December 2026 · [Experiment rules](../../../poc/mutation-parquet/handoff/SCORE.md) · [Ledger](../../../poc/mutation-parquet/handoff/STATE.md)

| Analysis | Most promising change | First disproof |
|---|---|---|
| [Owner economics](lens-A-economics.md) | Amortize journal uniqueness and receipt indexing across packed immutable pages | Count SQL writes including auxiliary indexes, splits, conflicts and retry lookup. Even a 32× owner saving needs 92.9% of initial spend in the owner for 10× overall. |
| [Transit scheduling](lens-B-scheduling.md) | Send the same committed interval directly while Pipelines archives it | Track first exact authorized answer and sink verification separately. A serial audit-before-read requirement leaves the managed file roll on the critical path. |
| [Retrieval](lens-C-retrieval.md) | Place complete changed-key summaries in immutable manifests | Include head acquisition and hot dense targets. Reject any bypass of deletes or false negative on an older cut. |
| [Distributed publication](lens-D-coordination.md) | Partition sorting and reverse work on separate DOs, publish one conditional root | At 16 partitions, 4% serial work alone consumes the theoretical allowance for a 10× speedup. Measure skew and coordinator work. |

The retrieval and coordination analyses share an author. Their overlap is one recommendation. Across tracks, preserve the immutable interval, bind every derived result to the same scope and source vector, and meter the work required to prove the result. Build an incremental consumer first. A full rescan grows with retained history, so it fails a long window even when the writer remains cheap.

## Decisions for the next trials

1. Freeze the workload against the authenticated SQLite owner, receipts, scoped file scan and exact queries. Start local admission screens with one producer. Keep all failed points.
2. Replace repeated full scans with verified interval checkpoints. Periodically re-audit retained bytes, including an absent final file. Report the measured work of that sweep and owner-history repair. Keep the raw inputs immutable and restart after a failed publication.
3. Measure direct delivery in parallel with the unmodified audited archive. Never release owner credit on the direct path alone. Treat the two timing endpoints separately and retain a slower, cheaper option if it wins on cost.
4. Use 1, 4 and 16 real publication workers with the same hash layout. Separate source skew from hot-target reverse work. Instrument maximum partition work, coordinated metadata, warm and cold query bytes, maintenance, queued age and physical writes.
5. Test packed transactions only behind identical durable acknowledgements. Require independent parity, swapped-key retries, restoration and compaction. Keep Snippets and Static Assets confined to separately authorized public fixtures. An unmeasured cache or external export does not pay for private reads.

Automatic placement and new public routes stay outside this campaign. Any design that changes user-visible freshness, narrows a grant or postpones uncharged maintenance is ineligible.
