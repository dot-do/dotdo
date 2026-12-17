import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openEdgeMirror } from './edge-gitx.mjs'

const ns = 'tenant.example', branch = 'feature/a'
const snapshot = (hex, parents = [], name = 'main') => ({
  version: 1, ns, branch: name, commit: hex.repeat(64), parents, tree: 'f'.repeat(64)
})
const base = snapshot('a'), left = snapshot('b', [base.commit])
const right = snapshot('c', [base.commit], branch)
const merge = snapshot('d', [left.commit, right.commit])

test('real GitX codecs in workerd preserve both parents and fork aliases across restart', async t => {
  const persist = await mkdtemp(join(tmpdir(), 'edge-mirror-'))
  let git = await openEdgeMirror({ persist })
  t.after(async () => {
    await git.close()
    await rm(persist, { recursive: true, force: true })
  })
  assert.equal(await git.read(ns, 'main'), null)
  const a = await git.sync(base, null)
  assert.equal((await git.sync({ ...base, branch }, null)).oid, a.oid)
  assert.deepEqual(await git.read(ns, branch), { ...base, branch })
  const b = await git.sync(left, base.commit), c = await git.sync(right, base.commit)
  const d = await git.sync(merge, left.commit)
  const before = await git.dump(ns)
  assert.equal(before.objects.length, 12)
  assert.equal(before.sources.length, 4)
  assert.equal(before.refs.length, 2)
  const raw = Buffer.from(before.objects.find(x => x.oid === d.oid).raw, 'hex').toString()
  assert(raw.includes('\nparent ' + b.oid + '\nparent ' + c.oid + '\n'))
  await git.close()
  git = await openEdgeMirror({ persist })
  assert.deepEqual(await git.read(ns, 'main'), merge)
  assert.deepEqual(await git.read(ns, branch), right)
  assert.deepEqual(await git.sync(merge, left.commit), { ...d, changed: false })
  assert.deepEqual(await git.dump(ns), before)
})

test('atomic writes, exact retries, competing writers and namespace isolation', async t => {
  const git = await openEdgeMirror()
  t.after(git.close)
  const retries = await Promise.all(Array.from({ length: 6 }, () => git.sync(base, null)))
  assert.equal(retries.filter(x => x.changed).length, 1)
  const initial = await git.dump(ns)
  await assert.rejects(git.sync(left, base.commit, { fail: true }), /Injected/)
  assert.deepEqual(await git.dump(ns), initial)
  await assert.rejects(git.sync({ ...base, tree: left.commit }, null), /Conflicting/)
  await assert.rejects(git.sync({ ...left, ns: 'other' }, null), /Missing parent/)
  assert.equal(await git.read('other', 'main'), null)
  await assert.rejects(git.sync(snapshot('d'), base.commit), /First parent/)
  const candidates = [left, { ...right, branch: 'main' }]
  const winners = await Promise.allSettled(candidates.map(p => git.sync(p, base.commit)))
  const loser = winners.findIndex(x => x.status === 'rejected')
  assert.equal(winners.filter(x => x.status === 'fulfilled').length, 1)
  assert.match(winners[loser].reason.message, /Divergent/)
  assert.deepEqual(await git.read(ns, 'main'), candidates[1-loser])
  await assert.rejects(git.sync(candidates[loser], base.commit), /Divergent/)
  await assert.rejects(git.sync(snapshot('e', [candidates[loser].commit], branch), null), /Missing parent/)
  const final = await git.dump(ns)
  assert.equal(final.objects.length, 6)
  assert.equal(final.sources.length, 2)
})
