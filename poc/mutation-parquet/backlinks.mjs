import assert from 'node:assert/strict'
import { start } from './local.mjs'
import { fixture, idOf } from './fixture.mjs'

const schema = 'schema.org.ai/Dataset'
const repo = 'github.com/vercel/next.js'
const type = { verb: 'type', ref: schema, deleted: 0 }
const edge = ref => ({ verb: 'mentions', ref, deleted: 0 })
const config = { shards: 4, policy: { defaults: { reverseEdges: 'global' }, reverse: { buckets: 8 } } }

async function trial(count) {
  const app = await start(config)
  const sources = Array.from({ length: count }, (_, i) => 'team' + i + '.example')
  const docs = sources.flatMap(ns => Array.from({ length: 8 }, (_, i) => ({
    ...fixture(ns, i + 1), rels: [type, edge(repo), edge(repo + '/issues/' + i), edge(repo + '-old')],
  })))
  const queries = {
    datasets: { target: schema, verb: 'type' },
    repo: { target: repo },
    subtree: { target: repo, match: 'base' },
    domain: { target: 'github.com', match: 'domain' },
  }
  const reads = {}
  async function verify(name, lookup, query, expected) {
    const { rows, stats } = await lookup(query)
    assert.equal(rows.length, expected)
    if (query.verb === 'type') {
      const all = docs.map(r => r.ns + ':' + r.id)
      if (expected < all.length) all.shift()
      assert.deepEqual(rows.map(r => r.ns + ':' + r.ref).sort(), all.sort())
    }
    reads[name] = { rows: rows.length, gets: stats.sourceHeads + Number(stats.reverseHeadBytes > 0) + stats.ranges,
      bytes: stats.sourceHeadBytes + stats.reverseHeadBytes + stats.bytes, stats }
  }
  try {
    for (let i = 0; i < docs.length; i += 100) await app.ingest(docs.slice(i, i + 100))
    const reports = await app.flush()
    assert.equal(reports.length, count)
    const initial = reports[0].reverse
    assert.equal(initial.scopes, count)
    const fresh = q => app.backlinks({ sources, ...q })
    await verify('fresh', fresh, queries.datasets, docs.length)
    const pin = await app.pinBacklinks(sources)
    for (const [name, factor] of [['datasets', 1], ['repo', 1], ['subtree', 2], ['domain', 3]]) {
      await verify(name, pin.lookup, queries[name], docs.length * factor)
    }
    const first = docs[0]
    await app.ingest([{ ...fixture(first.ns, 9, { index: 0 }), rels: [{ ...type, deleted: 1 }] }])
    const [edit] = await app.flush({ deferReverse: true })
    assert.equal(edit.reverse, undefined)
    await verify('lagging', fresh, queries.datasets, docs.length - 1)
    assert.equal(reads.lagging.stats.pendingFiles, 1)
    const caughtUp = await app.flushReverse()
    await verify('caughtUp', fresh, queries.datasets, docs.length - 1)
    assert.equal(reads.caughtUp.stats.pendingFiles, 0)
    const compacted = await app.compactReverse()
    await verify('compacted', fresh, queries.datasets, docs.length - 1)
    await verify('oldPin', pin.lookup, queries.datasets, docs.length)
    const restricted = await app.backlinks({ ...queries.datasets, sources: [first.ns] })
    assert.equal(restricted.rows.length, 7)
    assert.ok(restricted.rows.every(r => r.ns === first.ns && r.ref !== idOf(0)))
    return { scopes: count, docs: docs.length, outgoing: docs.length * 4, initial, edit, caughtUp,
      compacted, pin: pin.stats, reads }
  } finally { await app.close() }
}

console.log(JSON.stringify({ node: process.version, config, queries: 'Counts include R2 heads and Parquet ranges. Pin cost is reported separately.',
  trials: [await trial(10), await trial(100)] }, null, 2))
