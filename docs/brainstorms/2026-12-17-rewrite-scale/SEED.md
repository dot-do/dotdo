# How can we cut all-in cost and p99 tenfold and raise verified throughput tenfold?

17 December 2026 · Generative exploration

The local path has real receipts and durable alarm recovery, two-owner verification and pinned, exact reverse reads. The first pilot rebuilds a bounded archive in memory at each sync. Sender acknowledgements prove delivery attempts. Source coverage needs the sink, including the very last row. Read [the scoring contract](../../../poc/mutation-parquet/handoff/SCORE.md) and [the implementation](../../../packages/runtime/src). Prior bursts and append tests cannot form a control.

| Track | Discipline and vocabulary | Unit | Desired improvement |
|---|---|---|---|
| A | Database economics, write amplification, B-trees, hibernation | transaction | fewer billed rows and resident byte-seconds per verified change |
| B | Network scheduling, streams, windows, backpressure | transit interval | less commit-to-exact-read delay at matched arrivals |
| C | Information retrieval, posting lists, dictionary, selectivity | authorized graph lookup | more exact lookups per byte fetched |
| D | Distributed systems, partitioning, coordination, recovery | complete vector cut | more sustainable verified publications per second |

Each track owns a distinct operation. For each proposal derive a ceiling, meter boundary and cheap disproof. Include exports, alternatives to centralized work and the operational consequences of changing the critical path. Stay within private, synthetic preview scopes. A public-only path must have independent visibility and a source-backed miss. One combined claim would require the same end-to-end design at all three qualifying endpoints.
