import { test } from 'node:test'
import assert from 'node:assert/strict'
import { auditHistory } from './history.ts'
import { advance, fixture, start } from './fixture.ts'

test('independent owner fold preserves raw text, old links, tombstones and distinct scopes', () => {
  const { heads, history } = fixture()
  const model = auditHistory(heads, history)
  assert.equal(model.heads.length, 6)
  assert.equal(model.documents.length, 6)
  assert.equal(model.edges.length, 8)
  assert.equal(model.documents.filter(d => d.deleted).length, 1)
  assert.equal(model.edges.filter(d => d.deleted).length, 3)
  const book = model.documents.find(d => d.digest === history[6].digest)!
  assert.equal(book.data, '{ "inStock": true, "count": 1, "note": null }')
  assert.equal(model.edges.find(e => e.digest === history[0].digest)?.verb, 'cites')
  assert.equal(model.edges.find(e => e.digest === history[6].digest)?.deleted, 1)
})

test('accepts identical retries in arbitrary order, detects gap, missing tail and missing entire owner', () => {
  const { heads, history } = fixture()
  const sink = auditHistory(heads, history).openSinkAudit()
  for (const i of [7, 2, 0, 1, 6, 1, 2, 4]) sink.accept(history[i])
  const { unique, duplicates, missing, complete } = sink.finish()
  assert.deepEqual({ unique, duplicates, complete }, { unique: 6, duplicates: 2, complete: false })
  assert.deepEqual(missing, [
    { head: heads[0], from: '2', to: '2' },
    { head: heads[0], from: '4', to: '4' },
    { head: heads[3], from: '1', to: '1' }
  ])
  for (const i of [8, 3, 5]) sink.accept(history[i])
  assert.deepEqual(sink.finish(), { unique: 9, duplicates: 2, missing: [], complete: true })
})

test('unexpected sources, positions, altered bytes, valid conflicting versions and unknown schema are fatal', () => {
  const { heads, history } = fixture()
  const model = auditHistory(heads, history)
  const forged = [
    advance(start('unknown')),
    advance(start('author'), { seq: '18446744073709551615' }),
    advance(start('author'), { seq: '18446744073709551616' }),
    advance(start('author'), { seq: '01' }),
    advance(start('author'), { data: '{"count":999}' }),
    { ...history[0], gen: 2 },
    { ...history[0], seq: 1 },
    { ...history[0], data: JSON.stringify(JSON.parse(history[0].data)) },
    { ...history[0], rels: [] },
    { ...history[0], audit: 'unknown' },
    { ...history[0], schema: 2 },
  ]
  for (const item of forged) {
    const sink = model.openSinkAudit()
    sink.accept(history[0])
    assert.throws(() => sink.accept(item as typeof history[number]))
    assert.throws(() => sink.finish(), /rejected/)
  }
})

test('owner proof fails closed on dropped history, reordering, broken links and ambiguous ownership', () => {
  const { heads, history } = fixture()
  assert.throws(() => auditHistory(heads, history.slice(0, -1)), /missing tail/)
  assert.throws(() => auditHistory(heads, [...history].reverse()), /gap/)
  assert.throws(() => auditHistory(heads, [...history, history[0]]), /duplicate/)
  assert.throws(() => auditHistory(heads.slice(1), history), /unexpected history/)
  assert.throws(() => auditHistory([...heads,heads[0]], history), /duplicate owner/)
  const head = start('writer')
  const first = advance(head, { rels: [{ verb: 'owns', ref: 'customer:1', deleted: 0 }] })
  const bad = advance({ ...head }, { prev: 'a'.repeat(64) })
  assert.throws(() => auditHistory([head], [first,bad]), /broken history chain/)
  const deleted = advance(head, { deleted: 1 })
  assert.throws(() => auditHistory([head], [first,deleted]), /delete left live links/)
  const other = start('second')
  const duplicate = advance(other, { id: first.id })
  assert.throws(() => auditHistory([head,other], [first,duplicate]), /multiple writers/)
})

test('physical changes require a fenced epoch and preserve logical history', () => {
  const head = start('writer')
  const first = advance(head)
  head.obj = 'replacement'
  const stale = advance({ ...head })
  assert.throws(() => auditHistory([head], [first,stale]), /unfenced owner/)
  head.epoch++
  const moved = advance(head)
  const model = auditHistory([head], [first,moved])
  assert.equal(model.documents[0].epoch, 2)
  assert.throws(() => auditHistory([{ ...head, digest: first.digest }], [first,moved]), /head mismatch/)
})
