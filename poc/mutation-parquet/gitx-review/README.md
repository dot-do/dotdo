# GitX pack reuse and publication checks

**Reuse verified compressed base objects on fetch. First repair publication and isolation.** [Cloudflare’s engineering report](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/) describes one SQLite DO per repo, hidden push batches, compressed base objects, structured commit/tree/history indexes and a SQLite queue for pull-driven clones. Its 40 million repositories had a median size near 120 KB. That is evidence for many independent repositories. A single hot branch still has a serialized publication step.

## Local evidence

[Results](results.json) from Node 22.23.3, Git 2.54.0. Times are median milliseconds across seven rotating warm runs, assembling a new pack from in-memory SQLite into a SHA-256 sink. The first payload measurement excludes the first 16 bytes.

| Generator | 4 blobs | 64 blobs | First payload, 64 blobs |
| --- | ---: | ---: | ---: |
| vm/gitx createPackfile | 9.443 | 135.643 | 134.124 |
| ../gitx generatePackfile | 9.730 | 135.592 | 134.067 |
| ../gitx streaming writer | 9.783 | 137.921 | 136.179 |
| Reuse with GitX JS SHA-1 | 3.301 | 47.976 | 0.785 |
| Native SHA-1 and pako recompression | 8.350 | 118.576 | 1.934 |
| Native SHA-1 and reuse | 0.292 | 4.005 | 0.100 |

The matched native-hash pair isolates a **29.6×** improvement on the 4,197,882-byte fixture. All 66 IDs survived. [run.mjs](run.mjs) asks Git for deterministic incompressible 64 KiB blobs, a tree and a commit without deltas. [reuse.mjs](reuse.mjs) consumes 8,191-byte chunks, preserves each zlib member, checks the trailer, then emits objects in reverse order with a new checksum following [Git’s pack format](https://git-scm.com/docs/gitformat-pack). Each path passed `git index-pack --strict` and exact object enumeration in a fresh bare repository before timing. Every repetition matched its own verified digest.

The harness holds the input pack and keeps raw and compressed columns for matched comparisons. It excludes negotiation, reachability, ingestion, persistence and network latency from timings. No claim about heap, deployed throughput or cost. Benchmark [Workers crypto](https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/) separately.

## What to fix, in order

1. **Make push and reads trustworthy.** [transaction.mjs](transaction.mjs) runs the sibling schema and PushTransaction in a local Miniflare SQLite DO with a stub that recognizes only the fixture object. The probe checks the transaction outcome before checking the control insert. [Observed](transaction.json) SQL `BEGIN TRANSACTION` failed, no ref appeared, and a control `storage.transactionSync()` insert succeeded. [Web reads](../../../../gitx/src/web/index.ts#L123) select `sha` where the schema has `target`, swallowing the SQL error. The web log walks a bounded parent graph then sorts by author time. The [wire path](../../../../gitx/src/do/wire-routes.ts#L133) omits the optional ref log. Use a final synchronous transaction for expected-ref checks, stage visibility, refs and durable log/outbox. Scope reads and delta bases to visible objects. Collect abandoned stages.
2. **Enforce one authorized repo per object.** [vm/gitx routes](../../../vm/gitx/src/do/routes.ts#L119) mount health/info/fork and a 404 fallback despite separate [HTTP](../../../vm/gitx/src/wire/smart-http.ts#L732) and [quarantine](../../../vm/gitx/src/wire/receive-pack.ts#L1390) helpers. The [sibling Worker](../../../../gitx/src/worker.ts#L66) keys on and strips the first segment. [Inner routes](../../../../gitx/src/do/wire-routes.ts#L435) expect another segment and use a cached provider whose permission method returns true. Test two repos under one owner, auth failures and competing pushes. [Existing client tests](../../../../gitx/test/e2e/git-client.test.ts#L419) can bypass failures. Require real push/clone exit success and exact heads.
3. **Stream end to end.** Sibling [POST handling](../../../../gitx/src/do/wire-routes.ts#L392) buffers the body, then uses the full checksum-aware unpacker. [PushTransaction](../../../../gitx/src/storage/push-transaction.ts#L229) buffers then flushes objects before updating refs. [Blob helpers](../../../../gitx/src/do/object-store.ts#L594), [upload-pack](../../../../gitx/src/wire/upload-pack.ts#L1426) and [writer](../../../../gitx/src/wire/streaming.ts#L654) still materialize data. Stage verified members incrementally, index trees and history, spill the reachability queue to SQL, and pull compressed rows on demand. Add bounded delta resolution for relative offsets, forward references and thin packs before rollout. Keep large Parquet payloads external and publish immutable manifest IDs.

## Reader regression

The separate [stream reader](../../../../gitx/src/wire/streaming.ts#L779) guesses compressed lengths and accepts incomplete close. The original emits 4/4 objects at width 1 and **0/4** at widths 17 and 380 on a Git-verified 380-byte pack. The full unpacker gets 4/4. [Existing streaming tests](../../../../gitx/test/wire/streaming.test.ts#L313) miss this case.

[reader.patch](reader.patch) uses pako 2.1.0’s internal single-member API, actual offsets, object count and checksum checks. [Nine tests](reuse.test.mjs) apply it to a temporary copy, verify all four IDs and offsets for every fixed width 1–380 and reject damaged, short and trailing input. Callbacks are provisional until close succeeds. This narrow repair caps inflated entries at 8 MiB, retries partial prefixes and caches earlier objects. The separate base-only staging prototype caps entries at 1 MiB and rejects deltas. Neither is a complete Git server.

## Reproduce

From `poc/mutation-parquet` with parent dependencies installed, `vm/gitx` at dff8223 and sibling `../gitx` relative to repo root at daad28e. The sibling had pre-existing edits including schema changes. Results record the bundled source hash. No sibling writes or cloud resources.

```sh
npm ci --prefix gitx-review --ignore-scripts --no-audit --no-fund
node --test gitx-review/*.test.mjs
node gitx-review/run.mjs
node gitx-review/transaction.mjs
```
