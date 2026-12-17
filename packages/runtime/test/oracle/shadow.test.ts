import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Miniflare } from 'miniflare'
import { Projection, type Query } from '../../src/projection/index.ts'
import { fixture, scope } from './fixture.ts'
import { auditHistory, scopeKey } from './history.ts'
import { verifyShadow } from './shadow.ts'

test('independent full shadow comparison on real Parquet through lag, replay, compaction and old pins', async t => {
  const mf = new Miniflare({
    host:'127.0.0.1', port:0, cf:false, modules:true, compatibilityDate:'2026-07-01',
    script:'export default {fetch(){return new Response(null)}}', r2Buckets:['ONE','TWO'],
  })
  t.after(() => mf.dispose())
  const { heads, history } = fixture()
  const model = auditHistory(heads, history)
  const allowed = [scope, { ...scope, ns: 'example.test/articles' }]
  const all = [...allowed, { ...scope, tenant: 'hidden' }, { ...scope, branch: 'trial', variant: 'A' }]
  const bucket = await mf.getR2Bucket('ONE')
  const app = new Projection(bucket, { buckets: 3 })
  const recreated = new Projection(await mf.getR2Bucket('TWO'))
  const early = history.filter((_, i) => i < 2)
  const initial = await app.publish(scope, early, early)
  const checkpoint = auditHistory(early, early)
  const target = 'https://github.com/vercel/next.js'
  const probes: Query[] = [
    { kind: 'point', id: 'author-1', type: 'Book' },
    { kind: 'point', id: 'editor-1' },
    { kind: 'point', id: 'author-1' },
    { kind: 'where', where: { count: 1, inStock: true, note: null } },
    { kind: 'where', where: { count: '1' } },
    { kind: 'where', where: { missing: null } },
    { kind: 'outgoing', id: 'author-1', type: 'Draft' },
    { kind: 'incoming', target },
    { kind: 'incoming', target: target + '/', match:'base', verb:'cites' },
    { kind: 'incoming', target: 'GitHub.com', match:'domain' },
    { kind: 'incoming', target:'schema.org.ai/Dataset' },
  ]
  for (const s of all) {
    const belongs = (row: typeof scope) => scopeKey(s) === scopeKey(row)
    const source = history.filter(belongs)
    await app.publish(s, heads.filter(belongs), source, { reverse:false })
    const replay = [...source, ...source].reverse()
    await recreated.publish(s, heads.filter(belongs), replay)
  }
  const read = (q: Query) => app.query(allowed, q)
  const proof = await verifyShadow(model, allowed, read, probes)
  assert.equal(proof.owners, 4)
  assert.equal(proof.documents, 4)
  assert.equal(proof.deletedDocuments, 1)
  assert.equal(proof.edges, 6)
  assert.equal(proof.deletedEdges, 3)
  await verifyShadow(model, allowed, q => recreated.query(allowed,q), probes)
  await app.compactReverse(scope)
  await verifyShadow(model, allowed, q => app.query(allowed, q, { asOf:proof.commits }), probes)
  await verifyShadow(checkpoint, [scope], q => app.query([scope],q,{asOf:[initial.commit]}), probes)

  // Corrupt the response delivered to the verifier, never the real store.
  await assert.rejects(verifyShadow(model,allowed,async q => {
    const result = await read(q)
    result.rows.push(model.documents.find(d => d.tenant === 'hidden')!)
    return result
  }), /unexpected/)
  await assert.rejects(verifyShadow(model,allowed,async q => {
    const result = await read(q)
    result.pins[0].heads = result.pins[0].heads.filter(h => h.owner !== 'unused')
    return result
  }), /missing authorized row/)
  await assert.rejects(verifyShadow(model,allowed,async q => {
    const result = await read(q)
    if (q.kind === 'incoming') result.rows = result.rows.filter(row => !row.deleted)
    return result
  }), /missing authorized row/)
  await assert.rejects(verifyShadow(model,allowed,async q => {
    const result = await read(q)
    if (q.kind === 'outgoing') result.pins[0].commit = 'a'.repeat(64)
    return result
  }), /cut changed/)
})
