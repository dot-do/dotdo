# Can workerd open a hosted Durable Object SQLite export?

**Yes for the tested table on standalone workerd.** The same synthetic hosted archive passed on workerd 2026-12-11 (V8 16.0.141.12) and 2026-07-14 on macOS ARM64. Both opened the original database and its matching write-ahead log on a fresh local disk, accepted a new write and recovered it on restart. The physical swap uses an internal filename layout. It establishes a narrow compatibility result for these builds, with no supported migration contract.

[Receipts and SHA-256 values](restore-results.json) · [Local harness](restore.ts) · [DO worker](restore.mjs) · [Hosted fixture](worker.mjs)

| Check on December 17, 2026 | Rows | Verification |
|---|---:|---|
| SQLite opening the base alone, without WAL | 400 | Negative control, missing 1,600 rows |
| SQLite with 1,367,872-byte WAL | 2,000 | Quick check, contiguous positions and original digest |
| Standalone DO with exported files installed while stopped | 2,000 | Original digest |
| DO after appending one local marker and restarting | 2,001 | Digest recomputed independently including marker |
| Different DO after replaying SQL rows and restarting | 2,000 | Original digest |

The [Cloudflare export API](https://developers.cloudflare.com/api/durable-objects/namespaces/methods/export/) returns a ZIP containing SQLite and its WAL. A complete export carries a bookmark. [The audit](check.ts) requires exactly those three members, rejects incomplete exports and bounds expanded size. Here the expected count and digest come from a separate local sidecar recording the original seed response. The smoke checks for a nonempty bookmark. It does not attempt to install that bookmark or use it for recovery.

## Method

The [TypeScript launcher](../workerd.ts) starts [a standalone worker](restore.capnp) on an ephemeral loopback port with a new disposable state directory. It creates a named object and commits a placeholder. After stopping the process it identifies the only local object database, excludes auxiliary storage, clears old sidecars and installs unmodified copies of the two exported byte streams under the local object's filename. It leaves the original ZIP untouched. A second copy is used for ordinary SQLite reads.

The audit checks that each decoded string reproduces the stored SQLite bytes. It rejects embedded line feeds in the single-line payloads so that the newline separator unambiguously marks each row boundary.

The restarted DO selects `pos,payload` from `changes` ordered by position, verifies zero-based contiguity and hashes the newline-joined UTF-8 payloads. The harness compares both count and hash, then appends one marker at the next position and waits for storage sync. The separate logical test replays the exported rows through application requests in 200-row groups into a second object. A third process checks both objects. No object ID, alarm, KV state, PITR history, class migration or cross-object consistency guarantee was transferred or tested.

## Cluster boundary

[workerd distinguishes standalone disk from experimental clustered bucket storage](https://workerd.dev/docs/). Its [documented limitations](https://workerd.dev/docs/limitations/) explicitly exclude automatic import of objects from a standalone run when joining a cluster. The [earlier workerd investigation](../../../../data/docs/research/2026-12-15-scrape-recon/results/workerd-everywhere.md) describes the separate bucket log, snapshots and leader metadata. I found no documented hosted ZIP importer for that format. This experiment never writes into a cluster bucket and establishes no cluster restore result.

For portability, import application rows into a new object through its normal API, check a source high-water mark and digest, replay subsequent changes, then publish a new logical identity mapping. The local replay verifies only the row-copy step. Keep the WAL alongside the base until a verified reader has incorporated it.

## Reproduce locally

From `poc/mutation-parquet` on a Unix host, use Node 22.19+ with `node:sqlite`, system `zip` and `unzip`, and a trusted workerd executable. Only the second command needs the original synthetic ZIP and adjacent `hosted.json` containing `count` and `hash`. The synthetic test constructs its own SQLite fixture with both rows in the WAL. Supply the December executable through `WORKERD` to repeat against that version. The TypeScript harness reproduced the saved receipts with both workerd builds.

```sh
node --test export/restore.test.ts
node export/restore.ts .local/hosted.zip
```

The runner deletes only its private temporary directory. The archive, bookmark and row payloads stay out of the receipt. Every check uses local loopback. No Cloudflare credentials are needed.
