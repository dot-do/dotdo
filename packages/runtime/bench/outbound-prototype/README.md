# When should links move into pages?

This throwaway experiment asks whether a source can own its links, with only backlinks indexed separately. Open [the offline demo](explore.html) and change the inline limit or URL length. [Raw results](results.json) come from the [local benchmark](run.mjs). No production paths change.

## Candidate rule for G3

Keep an ordinary source-owned list inline until it exceeds **1,000 links or 64 KiB of serialized JSON**, whichever comes first. Apply the rule per publishing scope, subject and field. Also respect the remaining document budget. These are starting values for testing. Keep the same public field before and after the move.

Move the list into ordered document pages, with a count and a revision-specific pointer in the source representation. Keep a separate inbound index for authorized reverse lookups. Materialize outbound rows only for a demonstrated access pattern such as filtering across many sources by relationship metadata. Count alone does not establish the need for a second index.

| Example | Where the link belongs |
| --- | --- |
| A vendor with millions of products | Each product can carry its vendor. Read the vendor’s catalog through the inbound index. |
| A page revision citing arbitrarily many URLs, or an expanding curated list | The source controls order and revision. Page its own list. |
| A user joining a group or an independent publisher making a claim about someone else | Give the membership or assertion its own identity when its grant, evidence or lifetime can differ. Index authorized endpoints. One link can justify this. |

## What changed at the threshold?

The benchmark appends one URL past each limit. Each row compares the same resulting list under three layouts. All numbers are bytes. The first read returns 25 links. The two paged layouts use 256 slots per page for short URLs. They replace the inline array with a descriptor and pin the parts in a manifest.

| Short URLs after append | Inline read | Document pages read | Outbound rows read | Write to move to document pages | Next edit to link 4 in pages |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 101 | 4,429 | 6,954 | 7,239 | 6,954 | 6,964 |
| 501 | 11,490 | 9,922 | 10,219 | 16,579 | 9,931 |
| 1,001 | 20,255 | 10,339 | 10,643 | 30,511 | 10,348 |

At 501 the byte saving for a first read was modest and the paged layouts took three reads versus two inline. At 1,001 the initial move to document pages wrote 10,256 extra bytes compared with the inline append. Subsequent reads of the first 25 and edits of link four used about half the inline bytes. Request time and the mix of reads and writes could change the best threshold.

Long URLs filled the byte budget sooner. At 115 links the array occupied 65,436 raw bytes. At 116 it occupied 66,005. One 256-slot document page made the first read worse at 64,983 bytes versus 62,455 inline. Choosing 56 slots for these fixed-length URLs kept each array under 32 KiB and reduced that read to 34,779 bytes. Test byte-bounded pages for variable-length data. The benchmark uses fixed widths.

The crossover trials keep a paged field external if it shrinks. Only explicit compaction below or at half of both limits moves it back inline. Checks cover both sides of the threshold, another append, a withdrawal, compaction, old snapshots, reads across pages, a missing page and a later edit. A missing required page fails the read. Treating it as an empty list would silently lose links.

## Beyond a single field

A separate scaling trial stores the source in one document or in document pages under a two-level directory with up to 128 part references per leaf. It skips the parent document read used in the crossover trial. Compare values within each trial. The scaling trial also builds backlinks from the saved 256-slot pages, without writing outbound relationship rows.

* In the current v4 control, 1,000 explicit links stored alongside the field used 19,905 document bytes plus 27,368 bytes in each direction, excluding manifests. A single partition of 32,769 explicit rows exceeded the [writer budget](../../src/projection/files.ts).
* At 100,000 links, editing link four wrote 34,081 bytes with 256-slot pages versus 1,749,555 inline. Initial source storage rose from 1,749,548 to 2,771,637 bytes. The benchmark also checks 64 and 1,024 slots.
* One million links exceeded the 16 MiB partition limit in a single document. The paged run used 3,907 pages. It read 35,886 bytes for the first 25 links. Hashing whole target URLs put the backlinks in 128 buckets with at most 8,079 rows each. A change to the final URL produced one removal and one addition. Their deltas used 4,252 bytes. Compacting the two affected buckets wrote 454,223 bytes. The previous snapshot still resolved the original URL.

## Reproduce

Run from `dotdo/packages/runtime` with the checkout’s dependencies and primitives present.

```sh
node bench/outbound-prototype/run.mjs
node bench/outbound-prototype/run.mjs --cutoff
node bench/outbound-prototype/run.mjs --quick
```

The first command prints all JSON to stdout and individual results to stderr. The second runs only the crossover trials. The third skips the million-link trial. The HTML embeds the recorded numbers and can be opened without a server.

Owner is dotdo runtime at `6acc37baf5e1c133eaf6b6db8f1c57b0833ed63f` with primitives `bedde68571fb4aa73903ba512a3b931f74dc4b9a`. Inputs are synthetic `urls-v1` references to one host, 51 or 566 ASCII bytes per URL. Node v22.23.3, hyparquet 1.35.1 and hyparquet-writer 0.18.9 were used.

The control exercises the current publisher. Candidate layouts use the actual Parquet reader, writer and merge code with in-memory object storage and experimental revision manifests. Source costs include manifest bytes and exclude the journal, reverse index and compaction. No hosted latency, billing or CPU conclusions follow. The driver uses an in-memory reference list to check page reuse. The reverse build batches all references in memory. The two-level directory and fixed-width slots only cover the tested range and edits. Visibility in the demo is illustrative.

**Next check for the runtime integrator.** Publish the source revision and derived backlinks together under concurrent writes. Test duplicate targets on different pages, private claims, withdrawals and a heavily shared target across tenants. A stale or missing index must not imply zero results. Compare authorized results and hosted costs with ClickHouse before choosing a platform default.
