# D · Index the changes that can affect a private query

**Make each source tell the reader which questions its unpublished reverse changes can affect.** One source can change a thousand edges while leaving almost every queried target untouched. For a target reached by many sources, the most useful quantity is the number of those sources that changed *that target* since reverse compaction. A deletion-aware directory makes the read proportional to that number. It also lets a writer select a longer compaction interval without making each traversal open every intervening file.

I would build the first design immediately. Its [local test](../../../poc/mutation-parquet/indexing/results.json) took an exact query from 97 Parquet ranges to three. The measurement uses real Parquet and a simulated object store. The other nine designs are proposals, described in terms of what each would build.

The unit is a query against a private, authorized vector of published versions. The result includes namespace, branch, original reference, verb, source ID and all winning row fields. The [existing reader](../../../poc/mutation-parquet/reverse.mjs) already has the right rule for partial coverage. Apply the shared index for the files it covers, then apply outgoing changes in their original order. Keep this rule throughout.

## 1. Give each pending file a compact answer to “could you matter?”

The writer takes every outgoing pair of canonical target and verb at the instant it encodes a Parquet delta. It includes removals. For sparse files it adds a sorted list of short fingerprints and an integrity check to the existing descriptor. The reader computes the requested pair once. A missing fingerprint eliminates the whole file, and a present fingerprint schedules the ordinary exact read. A collision takes one extra read. When the list crosses its cap, the writer omits the entire hint.

This puts the proof where the reader already looks to establish coverage. Zero extra objects are needed. The [prototype](../../../poc/mutation-parquet/indexing/prune.mjs) preserves the original raw spelling for identity even when equivalent HTTPS spellings share a fingerprint. A removal for an uppercase host can hide the old edge in a lowercase search.

In the 96-source test, every source already linked to Dataset. One pending file removed an edge and another added a new one. Every pending file also contained a Dataset edge with a different verb. Even a target-only index would have opened all 96 files. Adding the verb to the key made the difference.

## 2. Transpose the directory for a cold traversal

A private catalog builder reads signed source descriptors and assigns each authorized source a stable ordinal within the catalog version. It groups pending fingerprints across the whole vector. For each fingerprint it writes a bitmap of sources with a possible change, plus a separate bitmap of sources with no descriptor. The reader takes the union, intersects it with its allowlist and obtains the complete list of pending candidates.

This changes the layout from a hundred independent questions to one bitwise selection. The same answer can travel with a newly opened traversal. In the local test, acquiring every source head individually brought the total from 194 GETs to 100. A catalog representing the exact same source positions targets that remaining fixed cost. Its cut explicitly defines the freshness offered to the caller.

## 3. Give high-degree targets ordered source ranges

For a popular target and verb, the reverse writer sorts by source namespace, branch and source ID and cuts independently addressable blocks at measured byte boundaries. A directory stores the first and last full source key, compressed size, version and content identity of every block. A second level divides a particularly large source by ID.

The reader intersects authorized source intervals with these fences before opening any blocks. An organization that owns one range can retrieve its own backlinks directly. A subscriber requesting twenty results from a million backlinks begins at the first eligible interval. This complements source hashing for write distribution by giving the read side a predictable order.

## 4. Reduce edits to ordinal masks

The base projection assigns an ordinal to every edge within an immutable block. A new delta names the block digest and records which base ordinals have replacements or removals. It also stores a sorted list of winning inserted and updated rows. A reader masks the affected base ordinals, then merges the replacement rows with the surviving base rows.

A deletion of fifty popular edges can fit into a small bitmap. For a count, the reader can use population counts and insertion cardinality directly. For graph traversal it can skip entire Parquet row groups whose relevant ordinals are masked. A new base digest starts a new ordinal space. Historic readers retain the prior map.

## 5. Store interval witnesses for prefixes

The URL matcher compiles each path into a sequence of path components. A sparse delta records hashes for the host and the first few ancestor paths of each changed reference. Each depth has a complete-or-unknown flag. The reader chooses the deepest available complete ancestor for a base query and checks candidates using the [full URL semantics](../../../poc/mutation-parquet/targets.mjs).

A change to `github.com/vercel/next.js/issues/42` becomes visible under the repository and the organization. Component boundaries separate similarly named repositories. Private source ownership stays independent of the target. Exact references, descendants and whole-domain traversals each gain a suitable pruning key.

## 6. Carry a lower bound for every unopened run

Every run exports its lowest possible unseen source key. During a sorted merge, the reader opens only runs that could contribute before the proposed page boundary. It reconciles all equal identities across relevant versions, including removals, then emits the first complete page. The cursor binds the final full key, target, verb, authorization context and immutable cut.

The proof of completeness is operational. Every unopened run begins strictly after the page boundary. The next request seeks directly past the last emitted identity. Large traversals pay for the requested page and a small amount of lookahead. A permission check on each request keeps the old cursor subordinate to current access.

## 7. Index the intersection of two relationship predicates

A branch maintains one versioned source-ID dictionary shared by several predicates. Postings for `type Dataset` and `uses github.com/vercel/next.js` map into its ordinal space. The reader first resolves pending changes for each posting at the same cut and then intersects their bitmaps. It fetches full rows only for surviving ordinals.

This moves selectivity ahead of document hydration. A broad category can act as one cheap bitwise condition in a narrow search. Exact counts, membership tests and small result pages become different projections of the same intersection. A version identifier on each dictionary makes compatible postings easy to recognize.

## 8. Share reads across a graph frontier

A traversal collects its next distinct targets and creates a union of matching file ranges per content digest. It reads each range once, runs the exact predicates for all interested paths, then sends a separate result to each path. The lookup table includes scope and branch so a repeated identifier in another tenant remains independent.

Repeated dependencies often converge on one package or schema. The query can share a physical scan while preserving every path, edge label and multiplicity. With one pin, many related questions turn into a short list of unique byte ranges.

## 9. Transfer coverage across equivalent rewrites

When compaction replaces outgoing files, the compactor computes a canonical digest over the winners for each sorted target interval. It stores a correspondence from old covered interval to new interval when the identities, values and removal frontier agree. A private reader that verifies this correspondence carries the coverage forward and consults only genuine changes.

A purely physical rewrite can therefore retain the value of a prior reverse build. An edited interval still uses normal replay. A migration can move blocks one at a time while leaving stable intervals immediately searchable.

## 10. Choose the cheapest complete plan for each target

The directory records file sizes, candidate cardinalities and row-group boundaries. For the same cut the planner can price whole-file reads, a sequence of sparse ranges and a bitmap-only count. Its score includes head acquisition, descriptor bytes and whether the next graph step will reuse the pin. A dense target gets one coalesced pass per necessary file. A thin target follows its candidate list.

This turns the benchmark’s dense control into a design choice. The dense case still took 98 pinned GETs with or without the hints, and the hints added 20,088 bytes to the 96 serialized source heads. The first release should therefore target sparse deltas, exact verb lookups and repeated reads at one version. Next, combine the source directory with a versioned catalog and measure cold traversal cost, then add ordered pagination for targets whose changes genuinely touch every source.
