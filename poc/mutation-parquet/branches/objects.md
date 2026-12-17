# Project snapshot history into digital-objects

[The adapter](objects.mjs) derives a graph from the same [R2 History](history.mjs) pins used by the [GitX mirror](gitx.md). Publish through the authoritative conditional R2 write first. Pass a trusted pin to each mirror independently. Reconcile from R2 after a missed notification. Deleting and rebuilding the graph needs no Git checkout and changes no source data.

## Run locally

Run from this directory with the POC dependencies, the sibling [digital-objects package](../../../../primitives.org.ai/packages/digital-objects/) and its dependencies installed, and loopback access. The test bundles the actual TypeScript memory provider in RAM with esbuild. Without the environment variable the optional integration test skips.

```sh
DIGITAL_OBJECTS_SOURCE=../../../../primitives.org.ai/packages/digital-objects/src/memory-provider.ts node --test objects.test.mjs
```

The [test](objects.test.mjs) passed using the sibling checkout at `ff3be3b` and Miniflare. Two branches diverged from a shared snapshot and merged. A third, isolated variant retained the starting snapshot. The graph contained four snapshots and four parent actions after two concurrent submissions of the merge. Traversing each head matched the corresponding R2 ancestor map, including the merge's destination and incoming parents in order. Stale heads, swapped parents and conflicting snapshot contents were rejected.

## Query an authorized pin

```js
import { openObjects } from './objects.mjs'

const graph = await openObjects()
try {
  const pin = await history.record('main')
  const { key, target } = await graph.sync(history, pin)
  const commits = await graph.lineage(key)  // Map from source digest to ordered parents
  const parents = await graph.db.edges(target, 'parent', 'out')
  const neighbors = await graph.db.related(target, 'parent', 'out')
} finally {
  await graph.db.close()
}
```

* Snapshot IDs hash the namespace and source commit. A Snapshot stores the immutable commit, tree digest, ordered parent digests and source variant flag. Aliases share the same Snapshot.
* Branch IDs hash namespace, kind and exact label. A Branch stores its current target. A variant fork can share the root of an ordinary branch while keeping its own kind. The projection rechecks the source ref and ETag before changing the target.
* A parent action points from child to parent with a zero-based ordinal. Read actions to retain order. Use related things for distinct neighbors. History supplies at most 256 reachable commits per traversal.

The [memory provider](../../../../primitives.org.ai/packages/digital-objects/src/memory-provider.ts) replaces things by ID and allocates a fresh action ID on each perform. The adapter serializes its own writes, compares existing snapshot data and checks outgoing actions before adding missing ordinals. Other writers and readers can still race. A durable implementation needs transactional uniqueness per child and ordinal plus serialized branch publication. Scope IDs are identifiers. Authorize the namespace, branch and variant before exposing any head or ancestor. A projected head may lag the source, so compare the requested digest before serving a pinned query.
