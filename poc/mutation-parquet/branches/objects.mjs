// Single-writer, disposable projection. History owns every branch and commit.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

const id = (noun, ...parts) => noun + '/' + createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export const snapshotId = (ns, commit) => id('Snapshot', ns, commit)
export const branchId = (ns, kind, branch) => id('Branch', ns, kind, branch)

export async function openObjects(source = process.env.DIGITAL_OBJECTS_SOURCE) {
  assert(source, 'Pass the path to digital-objects/src/memory-provider.ts')
  const bundle = await build({ entryPoints: [resolve(source)], bundle: true, platform: 'node', format: 'esm', write: false })
  const { createMemoryProvider } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
  const db = createMemoryProvider()
  await db.defineNoun({ name: 'Snapshot' })
  await db.defineNoun({ name: 'Branch' })
  await db.defineVerb({ name: 'parent' })

  async function project(history, pin) {
    const { ns, branch, commit } = pin
    assert.equal(ns, history.ns, 'scope mismatch')
    const ref = await history.ref(branch, commit)
    assert(['branch', 'variant'].includes(ref.kind))
    const seen = new Set()
    let snapshots = 0, actions = 0
    async function visit(key) {
      const subject = snapshotId(ns, key)
      if (seen.has(key)) return subject
      assert(seen.size < 256, 'history budget')
      seen.add(key)
      const { tree, parents, variant = false } = await history.load('commits', key)
      assert(parents.length <= 2 && new Set(parents).size === parents.length)
      if (key === commit) assert.deepEqual(pin, { version: 1, ns, branch, commit, tree, parents }, 'pin mismatch')
      const data = { ns, commit: key, tree, parents, variant }
      const old = await db.get(subject)
      if (old) {
        assert.equal(old.noun, 'Snapshot')
        assert.deepEqual(old.data, data, 'snapshot conflict')
      } else {
        await db.create('Snapshot', data, subject)
        snapshots++
      }
      const installed = new Set()
      for (const edge of await db.edges(subject, 'parent', 'out')) {
        const i = edge.data.ordinal
        assert(Number.isInteger(i) && i >= 0 && i < parents.length && !installed.has(i) &&
          edge.object === snapshotId(ns, parents[i]), 'parent conflict')
        installed.add(i)
      }
      for (const [ordinal, parent] of parents.entries()) {
        const object = await visit(parent)
        if (!installed.has(ordinal)) {
          await db.perform('parent', subject, object, { ordinal })
          actions++
        }
      }
      return subject
    }
    const target = await visit(commit)
    const key = branchId(ns, ref.kind, branch)
    const current = await history.ref(branch, commit)
    assert.equal(current.etag, ref.etag, 'branch changed')
    const data = { ns, kind: ref.kind, branch, target }
    const old = await db.get(key)
    if (!old) await db.create('Branch', data, key)
    else {
      assert(old.noun === 'Branch' && old.data.ns === ns && old.data.kind === ref.kind && old.data.branch === branch, 'branch conflict')
      if (old.data.target !== target) await db.update(key, { target })
    }
    return { key, target, snapshots, actions }
  }

  async function lineage(key) {
    const ref = await db.get(key)
    assert.equal(ref?.noun, 'Branch')
    const graph = new Map()
    async function walk(subject) {
      const snapshot = await db.get(subject)
      assert(snapshot?.noun === 'Snapshot' && snapshot.data.ns === ref.data.ns)
      const { commit, parents } = snapshot.data
      if (graph.has(commit)) return
      graph.set(commit, [])
      const edges = await db.edges(subject, 'parent', 'out')
      for (const edge of edges.sort((a,b) => a.data.ordinal - b.data.ordinal)) {
        assert.equal(edge.data.ordinal, graph.get(commit).length)
        const parent = await db.get(edge.object)
        graph.get(commit).push(parent.data.commit)
        await walk(edge.object)
      }
      assert.deepEqual(graph.get(commit), parents)
    }
    await walk(ref.data.target)
    return graph
  }
  // Serialize replays through this adapter. The provider has no unique action key.
  let tail = Promise.resolve()
  return { db, lineage, sync(history, pin) {
    const job = tail.then(() => project(history, pin))
    tail = job.catch(() => {})
    return job
  } }
}
