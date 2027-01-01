import test from 'node:test'
import assert from 'node:assert/strict'
import { start } from '../local.mjs'
import { fixture } from '../fixture.mjs'
import { History } from './history.mjs'
import { openObjects, snapshotId, branchId } from './objects.mjs'

test('R2 branch history projects into digital-objects with ordered merge parents',
  { skip: !process.env.DIGITAL_OBJECTS_SOURCE && 'optional sibling provider' }, async t => {
  const { db, sync, lineage } = await openObjects()
  t.after(() => db.close())
  const app = await start({ policy: { defaults: { reverseEdges: 'global' } } })
  t.after(() => app.close())
  const ns = 'team.test'
  const h = new History(app, ns)
  await app.ingest([fixture(ns, 1)])
  await app.flush()
  const root = await h.capture()
  const original = await h.record('main')
  const initial = await sync(h, original)
  await h.fork('side/a', root)
  await h.fork('experiment', root, { variant: true })
  const variant = await sync(h, await h.record('experiment'))
  assert.equal(variant.target, initial.target)
  assert.equal((await db.get(variant.key)).data.kind, 'variant')
  assert.equal(await db.get(branchId(ns, 'branch', 'experiment')), null)
  assert.equal(await db.get(snapshotId('other.test', root)), null)
  const change = id => [{ id, value: { type: 'Place', data: { id } } }]
  const left = await h.edit('main', root, change('left'))
  const right = await h.edit('side/a', root, change('right'))
  const side = await sync(h, await h.record('side/a'))
  const { commit } = await h.merge('main', left, { branch: 'side/a', commit: right })
  const pin = await h.record('main')
  const [main, replay] = await Promise.all([sync(h, pin), sync(h, pin)])
  assert.equal(main.key, initial.key)
  assert.equal(main.target, snapshotId(ns, commit))
  assert.deepEqual([replay.snapshots, replay.actions], [0,0])
  assert.equal((await db.list('Snapshot')).length, 4)
  assert.equal((await db.listActions({ verb: 'parent' })).length, 4)
  assert.deepEqual(await lineage(main.key), await h.history(commit))
  assert.deepEqual((await lineage(main.key)).get(commit), [left, right])
  assert.deepEqual(await lineage(side.key), await h.history(right))
  assert.deepEqual(await lineage(variant.key), await h.history(root))
  await assert.rejects(sync(h, original), /stale/)
  await assert.rejects(sync(h, { ...pin, parents: [right,left] }), /pin mismatch/)
  await db.update(main.target, { tree: 'corrupt' })
  await assert.rejects(sync(h, pin), /snapshot conflict/)
  await db.update(main.target, { commit: left })
  await assert.rejects(lineage(main.key), /snapshot identity mismatch/)
})
