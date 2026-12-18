# Private Parquet projection

Use the [authenticated client](../../README.md) and [operations runbook](../../RUNBOOK.md) for normal reads and publication. `Projection` takes a trusted R2 binding and server-authorized scopes. It has no credential or owner discovery layer. Never accept an arbitrary manifest path or infer permission from a target URL.

## Publication and replay

1. [Intake](../intake.ts) obtains a head from **every** configured owner including empty logs. Strict sync requires that whole vector. Progressive advance can choose shorter contiguous prefixes after checking their terminal versions against SQLite.
2. [Audit](audit.ts) verifies route, generation, position, row hash, digest chain and the authoritative endpoint. Identical duplicates are allowed. Each contiguous replay run must match the pinned proof at its last position. `GapError.missing` includes absent owners' intervals and missing tails. Repair from history and retry. A replacement generation starts at sequence one, or zero for an empty log.
3. [Projectors](parts.ts) hash source IDs to shards, check record ownership, retain tombstones and require explicit removals of live edges on delete. Immutable SHA-256 addressed runs go to `docs/` and `rels/`. A changed run folds when the existing run has more than four fragments. `compact:true` forces a fold. A generation change rebuilds affected state and excludes that owner's old rows.
4. A pool of 1, 4 or 16 [private projector objects](distributed.ts) defaults to 16 source shards. Each lane receives at most 8 MiB of serialized job input. The coordinator validates assignments, descriptors and uploaded checksums before switching the head. Without a pool the coordinator processes shards itself and defaults to one shard. `Definition.shards` can select 16 or, with `projectors:1`, a single shard. The first manifest fixes the count for that scope. Changing the setting requires a fresh scope to take effect. The internal constructor accepts 1–128 shards, divisible by the lane count for a pool.
5. `commits/` archives the prior visible root. `audit/` holds digest proofs and optional intake checkpoints. Proofs use a skew binary tree to skip unrelated history, with a linear fallback for older pages. One conditional write to `heads/<scope-hash>.json` exposes docs, edges and source heads together. An abandoned upload cannot be selected as a commit. There is no automatic deletion.
6. Reverse indexing runs after the head switch. Intake records the published vector in the registry, then acknowledges owners. An interruption here can leave a valid root ahead of the registry or acknowledgements. Retry sync, check the returned vector and verify owner progress. The Worker checks current default reads against the registry's published positions unless a rollback flag selects an explicit cut.

The opt-in [overlapping publication path](OVERLAP.md) parallelizes independent immutable work and keeps both head switches ordered. See its separate Worker measurements and failure cases.

## Read semantics

The reader pins each unique scope before selecting rows. A vector records independent per-owner positions. For multiple scopes supply `asOf` commits in exactly the same order as the request. `atLeast` checks that the selected cuts cover the supplied receipts, including their hashes and physical routes. An unknown commit, unavailable proof or unserved generation fails the request. Use fresh owner reads and guarded commands for transactional decisions.

| Selector | Exact behavior |
|---|---|
| `point`, `outgoing` | An ID selects its source shard. Include `type` to disambiguate IDs across record types. Outgoing edges keep their original source, verb and target ref. |
| `where` | Fold latest versions first. Test top-level JSON members with strict scalar equality. Missing differs from null. Empty predicates match all winning rows. |
| `incoming` | The same edges as outgoing, selected by optional target and verb. Exact target compares canonical HTTP(S) URLs or opaque IDs. Bare DNS names imply HTTPS. Base compares whole path segments, domain compares exact hosts including non-default ports. No network lookup occurs. |

Deleted rows are hidden unless `includeDeleted:true`. The central reverse builder defaults to four buckets by target host or opaque ref. Each `reverse/heads/` entry records ordered outgoing fragment coverage. A compatible prefix per shard permits a reverse scan plus every uncovered outgoing change, including removals. If coverage no longer fits an older pin, compacted manifest or new generation, the reader folds the whole pinned outgoing set. Missing or corrupt required bytes fail the read. `reverse:false` skips eager updates. A subsequent normal sync catches up. The internal `compactReverse(scope)` rebuilds the reverse root. Changing reverse bucket count triggers a rebuild.

## Read budgets and options

- Allow 900 bucket reads and 32 MiB per public query including metadata and footers. `maxBytes` can lower the byte limit. A fold holds at most 32,768 distinct rows and a query returns at most 32,768 rows across scopes. A written fragment admits 32,768 rows and 16 MiB of Parquet bytes. These limits do not bound decompressed process memory.
- `Definition.parallelReads` accepts 1, 4 or 8. The default single-query reader handles one file at a time. Fragments up to 64 KiB use one range. Larger files normally start with the pinned footer. Widths 4 and 8 combine adjacent filtered ranges and read unfiltered large files in one range after the header. File groups admit up to 4 MiB and 32,768 rows, allowing one larger file alone. Folding stays in manifest order.
- Widths 4 and 8 also enable optional 128-bit summaries for eligible shards with up to 32 changes. A mutable equality predicate can only prune an initial run before the first possible match. Later updates and removals must remain visible. Old manifests without summaries still work. See [read measurements](../../bench/READS.md).
- [Query sessions](../../bench/SESSION.md) require one explicit cut for 1–8 ordered probes. The session defaults to width four unless configured. It reuses metadata and contained ranges with matching keys and ETags within one request. The whole session gets 900 physical reads, 32 MiB, 32,768 output rows and 8 MiB of encoded answers before the outer envelope. Charge physical reads to their first consumer or use the session total once.
- `measureSync` and `advance` report source, coordinator and partition meters. Source audit reads are a subset of coordinator reads. Include sink scans, retries, owner work, storage and independent verification separately.

Run `npm run typecheck` and `node --test --test-concurrency=2 test/projection/*.test.ts` from `packages/runtime`. The [Worker bundler](../local.ts) uses the browser export condition for Parquet dependencies and `nodejs_compat` for the shared crypto contract.
