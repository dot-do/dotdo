# C · Information retrieval at a complete authorized cut

**Start with a private directory of changed keys embedded in the existing projection manifest.** It helps point reads, equality probes, outgoing links and incoming lookups during the exact interval when a reverse index falls behind. It can eliminate both data reads and footer reads. The index can prove a candidate irrelevant while the source vector still accounts for every owner. This is the strongest first experiment because we can insert it into the [current reader](../../../packages/runtime/src/projection/index.ts), replay real mutations and measure it without changing publication guarantees.

The [prior sparse experiment](../../../poc/mutation-parquet/indexing/results.json) illustrates the limit. On 96 namespaces, known pins reduced GETs from 98 to 4. Acquiring the heads reduced the gain to 194 versus 100. A dense target needed all 97 data ranges in both cases. The new reader keeps its reverse roots separate by scope. We need a fresh denominator for that layout. If retrieval takes fraction `f` of total cost and retrieval alone improves by factor `r`, total improvement is at most `1 / (1 - f + f/r)`. A 20× local gain needs retrieval to represent at least 94.74% of all-in cost to deliver 10× overall. Measure end-to-end p99 directly because phase quantiles do not add.

The following are proposed experiments. Every private path starts with the complete authorized namespace, branch and variant set. Bind each auxiliary structure to the exact fragment digests, schema, source coverage and comparison rules. A missing or inconsistent hint takes the complete pinned path. An unreadable required source returns unavailable. Keep every original spelling, removal and provenance field through the final comparison.

## 1. Encode changes once for four readers

The Parquet encoder emits short sorted sets of fingerprints for document keys, source keys, canonical target plus verb, and host. Both additions and removals participate. A 32-bit collision admits an extra candidate for full comparison. A saturated set carries an explicit unknown flag. A reader skips an uncovered outgoing file only when a complete set excludes the requested key. This extends the [earlier exact lookup](../../../poc/mutation-parquet/indexing/README.md) to the new scope and URL contracts.

With `P` pending fragments, `C` candidates and `H` fixed metadata plus covered reads, the GET ceiling is `(H+P)/(H+C)`. Charge manifest growth on every pin and CPU for each insertion. Replay one relevant deletion among 96 irrelevant deltas, then all 96 relevant. Force a collision and swap hints between files. Keep the scheme only when the matched mixed workload improves after metadata charges.

## 2. Give each hot URL its own posting list

A compacted reverse fragment stores a sorted target dictionary and offset pairs for each target and verb. Repeated source identities become deltas between sorted integer ordinals. A separate immutable table maps ordinals back to full source keys, generation, revision, digest and raw reference. A popular target can stream one contiguous range instead of decoding unrelated host neighbors. Small lists use direct tuples to avoid a second lookup.

A list of `k` results needs at least the encoded payload for those `k` results. Compare bytes for host scan versus directory, postings, dictionary pages and full answer. Use a single enormous GitHub repository beside many tiny ones. Rotate the hot repository on each compaction. Stop if ordinal hydration adds more round trips than the avoided host scan.

## 3. Make path lookup a lexicographic interval

Encode the normalized host and each path component with an unambiguous terminator and escape rule. A base URL maps to its own complete path and a half-open interval of descendants. The exact URL key separately preserves scheme, query and fragment. A short directory stores first and last encoded keys per row group. A domain can enumerate one contiguous span across many repositories.

For `G` groups and a contiguous match occupying `g`, the optimistic decode reduction is `G/g`, with directory and boundary groups charged separately. Use raw case differences, duplicate slashes, encoded slashes, sibling prefixes and non-default ports. Compare every result against the [independent matcher](../../../packages/runtime/test/oracle/shadow.ts). A single missed descendant rejects the encoding.

## 4. Put a ceiling on footer amplification

The encoder exports a private, content-addressed page directory beside large fragments. A page supplies the relevant Parquet column offsets, codec and group boundaries for a narrow range. The head binds the directory hash. The reader checks each selected range against the immutable object identity and charges the directory lookup. The [earlier cold URL measurement](../../../poc/mutation-parquet/REWRITE.md) needed 209,612 footer bytes for 1,516 data bytes.

An optimistic 4 KiB directory page plus those data bytes would reduce 211,128 bytes to 5,612, about 37.6× before head acquisition. Compare standard footers, coalescing and directory pages on 4,096 URLs. Include both cold and warm metadata and count extra GETs, directory storage and rebuild bytes. Reject a bytes-only victory that worsens latency or all-in cost.

## 5. Make typed equality selective after updates

For frequently queried fields, encode distinct postings for absent, null, boolean, number and string values. For each replacement retain an invalidation mask over previous document ordinals. The reader suppresses superseded matches before combining live pages. This lets a price predicate eliminate most document bodies while the returned documents retain their exact raw JSON.

A 1% match rate offers up to 100× less hydration before posting, mask and fragment overhead. Test the sequence `1`, `"1"`, null, absent and deleted on the same ID. Price a second run where every document changes its predicate value. Charge invalidations at creation and compaction and discard the layout if amortized reads cannot repay them.

## 6. Share work within one authorized traversal

Collect the distinct target, source and document probes for a single query at one pin. Translate them to intervals keyed by immutable digest and compute a union. Decode each physical interval once, then reproduce each logical path with its own edge label, multiplicity and final full-key check. Repeated references to the same package can share one lookup while preserving graph structure.

For `N` logical probes touching `U` unique intervals, shared data read savings top out at `N/U`. Count retained memory, CPU, path output and source-head acquisition. Compare a diamond-shaped dependency graph against a tree with no repeated targets. Keep full response verification and the same client-visible completion boundary.

## 7. Reuse only proven unchanged results across cuts

A private result cache stores sorted exact answers with the immutable input digests and a complete record of predicates. A newer authorized cut validates each newly added interval against the changed-key directory. A disjoint interval advances evidence for that predicate. Any possible overlap or incompatible compaction invokes a full pinned lookup. A removal therefore invalidates the same answer as an insertion.

A hit can eliminate all data reads while retaining current policy and head reads. Its ceiling is total GETs divided by mandatory checks. Measure cache-key size, evictions, memory and all fallback probes. Alternate highly repeated targets with an edit to the last matching edge, then revoke a source grant without writing data. No cached answer survives an incompatible grant.

## 8. Compile a private export for repeated old cuts

For a requested historical cut, export the already authorized subset as small immutable Parquet blocks with a signed manifest containing exact scope, expiration, hashes and ordering. An authenticated reader checks current grants before accessing each private block. A pinned old analysis can reuse its block map many times, including after source compaction. Fresh operational queries continue through the normal current-cut path.

The break-even count is export cost divided by per-query savings including retained storage and reauthorization. Measure two exports with only one changed source and compare actual reusable block bytes. Expire the authorization and remove one required block. Any disclosed stale grant or incomplete result rejects the arm.

## 9. Test Static Assets as a public release format

Use only explicitly approved synthetic public fields. Compile popular complete keys into single documents and colder keys into digest-addressed pages. The public manifest names a generation and every relevant page. An absent asset, invalid page or unproved key miss asks the public source for the exact generation. Keep historical assets only for data approved for permanent disclosure. [Cloudflare's asset router](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/) supports falling through to the Worker. [Static Assets serve whole files](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/), so page size matters.

The [local trace](../../../poc/mutation-parquet/public/results.json) reduced warm requests from 910 to 311 while increasing body bytes from 27,161 to 180,607. Repeat with dynamic miss verification and charge manifest distribution, uploads, fallback Workers and publication lag. Dynamic invocation savings are bounded by the verified public hit fraction. Report public freshness separately.

## 10. Let a Snippet route only known public paths

A small public routing table recognizes a frozen set of exact immutable paths and routes directly to the approved full asset. Everything else visits the public authority. The Snippet contains zero private identifiers or grants. Keep the path versioned so a stale route selects an explicit generation. [Cloudflare documents](https://developers.cloudflare.com/rules/snippets/) 5 ms execution, 2 MB memory, 32 KB package size and plan-specific subrequest limits.

The upper bound is the fraction of requests represented by keys that fit after code bytes. Replay the public Zipf trace offline with one changed hot path, one unknown generation and a deliberately missing asset. Compare routing bytes, miss cost, redirects and first correct response against ordinary asset routing. Adopt only where the routing table adds measurable value.

## First experiment

Add the first directory to the same verified control and leave every other mechanism disabled. Freeze the mix of authorized point, typed equality, exact URL, base, domain and full reverse scans. Separate metadata, range, decode, answer and fallback meters. Run the [paired scoring rules](../../../poc/mutation-parquet/handoff/SCORE.md) only after the independent owner model agrees across lag, compaction, interruption and rebuild. Keep public experiments offline and outside private scorecards.
