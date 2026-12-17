# GitX in a SQLite Durable Object

**Use GitX for the local snapshot mirror.** The [Worker](edge-worker.mjs) imports the pinned [GitX codecs](../../../vm/gitx/packages/core/objects/) directly and handles the small ref transaction itself. The [local adapter](edge-gitx.mjs) runs it in Miniflare. Neither needs a native Git executable. The [earlier adapter](gitx.md) remains a separate local reference implementation.

```js
import { openEdgeMirror } from './edge-gitx.mjs'

const git = await openEdgeMirror({ persist: './.local/mirror' })
try {
  const history = app.history('tenant.example')
  const first = await history.record('main') // already captured in R2
  await git.sync(first, null)                 // create-only
  const edited = await history.edit('main', first.commit, changes)
  await git.sync(await history.record('main'), first.commit)
  const record = await git.read(first.ns, 'main')
  console.log(record.commit === edited)
} finally {
  await git.close()
}
```

The example assumes one publisher and no competing edit between writing and reading the ref. Omit `persist` for a disposable mirror. Run from this directory with the POC's dependencies, initialized `vm/gitx` submodule at `dff8223`, Node 22.19+ and Miniflare loopback access.

| Command | Verified locally |
| --- | --- |
| `node --test edge-gitx.test.mjs` | Six identical requests changed one head once. One of two divergent writers won. A forced throw after updating the ref rolled back every new row. Aliases, ordered merge parents and both branches survived restart. |
| `node edge-fsck.mjs` (optional, requires Git) | A 16-document [History](history.mjs) capture, variant fork, two edits and promotion produced 12 Git objects totaling 2,607 uncompressed bytes, four commits and two refs. After closing both emulators, [the validator](edge-fsck.mjs) compressed the exact SQLite blobs as loose Git files. Git 2.54.0 passed `fsck --strict --full`, read the expected pointer, and resolved both parent chains in order. |

## Storage and visibility

1. Route each namespace to one SQLite DO. GitX serializes and hashes a pointer blob, single-entry tree and commit using Web Crypto. Parents must already be indexed in that namespace. Only a small pointer is encoded. Parquet remains in R2.
2. Within [`storage.transactionSync`](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#sql-transactions), read the head again after all asynchronous work. Require the expected source digest and the current head as first parent for advances. Atomically insert the three immutable objects, source SHA-256 to Git SHA-1 mapping and branch head. Existing object IDs must match the exact serialized bytes. A fork of a known source writes one head and shares its objects.
3. A replay of an already installed pointer returns `changed: false`. Reusing a source digest with a different tree or ordered parents fails. A fork can share the original commit under a new label. Its blob retains the first import label and the read API supplies the requested label. Compare source digests between mirrors. Git IDs can differ with first-import order.
4. Read back by traversing the stored commit, tree and blob with GitX parsers. Verify namespace, source index and ordered parent mappings. The fixed Git author and timestamp support reproducibility. The source system owns event time.

## What transfers from gitty-js

[Cloudflare's account of Artifacts](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/) describes a TypeScript engine in a per-repo DO that streams packs into hidden rows and validates before exposing them. This proof applies the same separation of object preparation and visibility to a bounded three-object update. One synchronous transaction suffices. For larger imports, stream into a private staging generation, verify every object and parent, then publish a generation pointer and refs together. Avoid buffering whole packs.

The full GitX DO server remains untested. This narrow adapter bypasses the [unchecked expected ref](../../../../gitx/src/do/rpc.ts#L1253) and [raw SQL transaction](../../../../gitx/src/do/git-backend-adapter.ts#L180) in the sibling checkout. It implements no Git wire protocol, pack transport, signed commits, remote authorization, garbage collection or distributed transaction with R2. Test-only fault injection and a bounded dump (256 rows per table) stay behind the local DO binding. The Worker exposes no public routes.

Accept trusted History records only. Keep variant promotion, authorization, digest verification, source retention and conflict resolution in History or its caller. Sync missing parents in order after a missed notification. A durable outbox and reconciliation remain necessary for production. Any [Artifacts remote](https://developers.cloudflare.com/artifacts/api/git-protocol/) is a separate optional sync target. No remote calls, hosted latency measurements or cloud changes were made.
