# GitX as a mirror for snapshot history

**Keep the authoritative ref and merge policy in [History](history.mjs).** After a successful R2 conditional write, enqueue the tiny pointer for Git synchronization. A missed enqueue needs reconciliation against R2. Git can retain the ancestry and publish branches without copying the Parquet files. Pin the referenced files separately if a Git checkout must remain restorable.

## Offline proof

From this directory, run `node --test gitx.test.mjs` with the POC dependencies, Node 22.19+, native Git and the initialized [vm/gitx](../../../vm/gitx) submodule at `dff8223`. [gitx.mjs](gitx.mjs) bundles GitX's [blob](../../../vm/gitx/packages/core/objects/blob.ts), [tree](../../../vm/gitx/packages/core/objects/tree.ts) and [commit](../../../vm/gitx/packages/core/objects/commit.ts) codecs in memory. Native Git checks every object hash, stores the objects and updates refs in a disposable local bare repository. No remotes or cloud resources are involved.

```js
const git = await openGitMirror()
try {
  await git.sync(await history.record('main'), null)
  // After an edit, supply the source digest that main pointed at before the edit.
  await git.sync(await history.record('main'), priorDigest)
} finally {
  await git.close()
}
```

Each tree holds one `snapshot.json` containing `{version:1,ns,branch,commit,parents,tree}`. The source commit and tree are SHA-256 digests. GitX emits conventional SHA-1 Git IDs, using a fixed author and date for reproducibility. The date has no event-time meaning.

* The branch ref is `refs/heads/snapshots/<sha256(ns)>/<sha256(branch)>`. Hashing handles arbitrary labels including `feature/a`. Maintain an authorized label catalog for discovery. Hashes confer no access rights.
* The immutable index `refs/snapshots/<sha256(ns)>/<sourceCommit>` supplies the Git IDs for zero, one or two ordered parents. Sync parents first. A fork can alias an existing Git commit. The blob retains the first label used to import that commit. Reads return the requested branch label. Independent mirrors populated in different orders can produce different Git IDs. Compare source digests across mirrors.
* [Git update-ref](https://git-scm.com/docs/git-update-ref) checks the old Git ID and creates or verifies the index in one write transaction. A stale writer loses both updates. Unreferenced objects can remain for Git garbage collection. Replay of an already installed identical pointer is a no-op. Existing refs advance one first-parent step at a time. Reconcile missing ancestors in order and surface actual divergence for a domain-level merge.

[Tests](gitx.test.mjs) check strict Git integrity, ordered merge parents, isolated namespaces, immutable pointers, replay, and competing writers. [History integration](history.test.mjs) supplies actual local R2 records. The adapter consumes trusted pointers. Before accepting external changes, authenticate the tenant, check the branch and variant policy, verify every digest against R2 including object availability, and apply changes through the authoritative CAS.

## Moving to Workers

In the sibling GitX checkout `daad28e`, [RPC updateRef](../../../../gitx/src/do/rpc.ts#L1253) ignores the expected old SHA. [compareAndSwapRef](../../../../gitx/src/do/git-backend-adapter.ts#L168) checks it but calls `sql.exec('BEGIN TRANSACTION')`, which [Cloudflare disallows](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#sql-transactions). For a hosted adapter, stage immutable objects first. In a single repo DO, use `ctx.storage.transactionSync` for the expected-head check, source-index insertion or verification and head advance. Test races and crash recovery in workerd before relying on it.

For [Stack's digital-objects proposal](../../../../stack/docs/packages/proposals/digital-objects/README.md), expose an immutable Snapshot thing keyed by namespace and digest, a mutable Branch thing and a parent action per edge carrying its ordinal. Store the current target on Branch. Use `edges` for history and `related` for deduplicated neighbors. In the [memory provider](../../../../primitives.org.ai/packages/digital-objects/src/memory-provider.ts#L193) at `3fdd27b`, reusing a thing ID replaces its value and [perform](../../../../primitives.org.ai/packages/digital-objects/src/memory-provider.ts#L393) allocates a fresh action ID each time. Enforce immutability and unique edge keys transactionally in a durable provider, or rebuild these derived views from history.

## Optional Artifacts remote

[Cloudflare's announcement](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/) describes gitty-js as the TypeScript engine inside Artifacts. The documented integration is [smart Git over HTTPS](https://developers.cloudflare.com/artifacts/api/git-protocol/) with v1 receive-pack for pushes. Use a repository per security boundary, publish one branch head with an explicit expected-old lease after checking ancestry, and fetch again on rejection. Reconstruct the private index from validated history on import. This avoids depending on custom ref support or atomic multi-ref pushes. No hosted sync, token, Artifacts latency or independent gitty-js library was tested.
