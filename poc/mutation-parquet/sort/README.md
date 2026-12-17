# Sorting CDC before Parquet publication

**Partition by owner first. Use in-memory sorting for bounded partitions and spill when a partition outgrows its memory budget.** At 20,000 mutations on one local writer, spilling reduced the peak number of tracked row slots from 22,034 to 2,354. It doubled elapsed time and brought logical I/O to 3.95× baseline. Four balanced writers each sorting 5,000 rows finished faster than either single-writer path.

The [owner-prefix follow-up](OWNERS.md) reduces peak input to one owner's page with zero scratch writes. It requires bounded source cuts and disjoint, ordered owner ranges.

Run from `poc/mutation-parquet` after installing the parent package's dependencies.

```sh
node sort/run.mjs > sort/results.json
node sort/probe.mjs > sort/keys.json
```

## Measured locally

Each lane was one SQLite Durable Object in a separate Miniflare workerd process with its own emulated R2 partition. Timers ran from a staged inbox through the final Snappy Parquet PUT response. They exclude startup, routing, intake and verification. Medians use three timed runs after one warm-up per mode, alternating which mode ran first. [Raw results](results.json) include all samples and the job totals across lanes.

| Mutations | Lanes | Whole / merge ms | Peak slots per lane, whole / merge | Merge I/O ratio | Parquet PUTs in either mode |
|---:|---:|---:|---:|---:|---:|
| 5,000 | 1 | 66.56 / 124.10 | 6,933 / 2,061 | 3.98× | 9 |
| 5,000 | 4 | 22.54 / 40.42 | 3,183 / 2,125 | 2.49× | 12 |
| 20,000 | 1 | 249.37 / 503.77 | 22,034 / 2,354 | 3.95× | 34 |
| 20,000 | 4 | 73.65 / 134.85 | 6,928 / 2,056 | 3.95× | 36 |

The [sorter](worker.mjs) either retains the whole input per lane or sorts 512-mutation runs into 64-row SQLite scratch pages. Each merge holds up to eight input pages. An additional pass collapses excess runs before final merge. Both modes flush documents and outgoing relationships independently in files of at most 1,024 rows. Input buffers peaked at 576 slots in every merge trial. The table adds pending output and edge winners. These counters track logical buffers only. They exclude transient copies, JSON strings, compression buffers, metadata, SQLite, the test controller and garbage collection. They cannot establish a heap or RSS bound for variable-width production data.

Logical I/O sums inbox payload reads, scratch payload writes and reads, and final Parquet bytes. The 20,000-row single-lane merge wrote and reread 26,024,754 scratch bytes each, with 1,252 scratch SQL row writes including cleanup. Both modes wrote 4,625,747 Parquet bytes. This accounting excludes SQLite pages, indexes, journaling and provider billing.

## Correctness and limits

The [harness](run.mjs) shuffled 615–690 byte mutations from 100 owners in one namespace and branch. Fixed, disjoint owner prefixes determine lane and document identity. Wrong owners and lanes were rejected. Sorting by ID and descending generation and sequence chooses each document and each explicit edge independently, including tombstones. A later document that omits an edge leaves its last operation intact. At 20,000 mutations the independent oracle matched all 16,000 documents and 18,000 outgoing edges, including 700 and 2,100 tombstones respectively. Every layout produced identical ordered file hashes in both modes. The final samples were fully decoded and checked for fields, order, lane, digest and Snappy codec.

The experiment assumes a complete immutable source cut, stable types, at most 64 distinct outgoing edges per ID and balanced owners. The number of run and file descriptors grows with the cut. A real publisher also needs byte caps, a policy for a single hot owner, replay and gap checks, and one atomic catalog commit after all lanes succeed. This isolates sort and compression. It omits reverse indexing and measures neither sustained ingestion nor hosted capacity.

## Where a Snippet could help

The [standalone candidate](keys.mjs) accepts at most 128 ID, generation and sequence triples within 16 KiB and returns only a permutation. In a [local Worker simulation](keys.json) the minified module was 748 bytes. All 40 pages for 5,000 keys sorted correctly, moving 108,640 request bytes and 15,734 response bytes before HTTP overhead. The caller still owns the values and must merge the pages. The projector encoder alone bundled to 64,603 raw bytes. Keep compression and durable merges in Workers or DOs. A small result page already passing through a Snippet is a more practical place to reorder keys.

[Cloudflare documents](https://developers.cloudflare.com/rules/snippets/#limits) 5 ms execution, 2 MB memory, a 32 KB package and five Enterprise subrequests. Its [product comparison](https://developers.cloudflare.com/rules/snippets/when-to-use/) puts state, bindings and compute-intensive work in Workers. The [September Enterprise lab](https://github.com/StartupsStudio/sb-pocs/blob/f1db78300834c282db1d4785291091d9f4be220c/poc/results/snippet-enterprise.md) observed a much looser CPU cutoff near 30 seconds by Worker calibration, 21 fetch or cache calls, and a strict raw upload boundary of 32,767 bytes accepted and 32,768 rejected. Its sidecar reader returned 600 correct direct lookups and 400 correct primed-cache lookups. Treat those as observations from one zone. The local permutation test establishes neither deployed Snippet acceptance nor CPU and memory compliance.
