# Streaming disjoint owner ranges

**Sort within each owner and concatenate in prefix order when ownership makes that order exact.** On 20,000 mutations, one writer sorting a page at a time completed in 244 ms with 2,234 tracked row slots and zero scratch writes. The [earlier whole-input run](README.md) took 249 ms with 22,034 slots. The earlier external merge took 504 ms and 1,252 scratch SQL row writes. These are separate local runs with different inbox layouts.

Run `node sort/owners.mjs > sort/owners.json` from `poc/mutation-parquet`. The [harness](owners.mjs) stages the same shuffled mutations into 100 unordered owner pages and verifies that every page requires sorting. It also stages the original mixed-owner input for parity checks. Each lane runs a separate Miniflare workerd process with its own emulated R2 partition. [Raw results](owners.json) record three samples per mode after one warm-up.

| Mutations | Writers | Writer sorts each page, ms | Source DOs sort and send, ms | Peak writer input rows | Peak writer row slots |
|---:|---:|---:|---:|---:|---:|
| 5,000 | 1 | 73.62 | 88.14 | 50 | 1,983 |
| 5,000 | 4 | 18.77 | 24.84 | 50 | 1,983 |
| 20,000 | 1 | 243.79 | 271.58 | 200 | 2,234 |
| 20,000 | 4 | 73.71 | 94.85 | 200 | 2,128 |

Both timers include sorting by ID then descending generation and sequence, winner selection, Snappy compression and final Parquet PUTs. Both exclude setup, intake and verification. The [writer-local path](owner-worker.mjs) reads one unordered SQLite batch per owner in prefix order. This assumes the inbox was grouped by source on arrival. Regrouping a previously mixed log would cost extra. The RPC path reads and sorts inside each source DO on every run, then transfers the sorted page to the writer. It made 100 source calls per job, one at a time per writer, moving 3,241,082 or 13,012,164 response bytes. Local calls omit regional network latency. Staging both copies is a harness convenience.

Every writer keeps one input page, at most 1,024 rows per output table and bounded edge winners. The same writer code emits 256-row groups and at most 1,024 rows per file. The counters exclude source-side buffers, serialized bodies, encoder allocations and metadata. The RPC variant also holds a page at each active source. Both variants read 100 SQLite payloads per job and perform zero scratch SQL writes.

The harness rejects a missing owner, an incomplete cut, a duplicate source position and an incorrect ID prefix. It checks all ordered file hashes against both original algorithms and decodes final output against the independent document and edge oracle, including tombstones. The experiment requires a trusted fixed inventory, two known generation watermarks per source, and one immutable page per owner of at most 512 mutations and 1 MiB for these ASCII fixtures.

For larger owners, page an index ordered by the full sort key at a pinned cut, or merge that owner's overlapping runs. Concatenating independently sorted chronological batches can resurrect deleted rows. Owner migration, overlapping key ranges and an inverse index keyed by destination require a separate merge or repartition. Production publication still needs a cross-lane catalog commit.
