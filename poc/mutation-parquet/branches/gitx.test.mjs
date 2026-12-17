import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { openGitMirror } from './gitx.mjs'

const ns = 'tenant.example', branch = 'feature/a'
const snapshot = (hex, parents = [], name = 'main') => ({
  version: 1, ns, branch: name, commit: hex.repeat(64), parents, tree: 'f'.repeat(64)
})
const base = snapshot('a'), left = snapshot('b', [base.commit])
const right = snapshot('c', [base.commit], branch)

test('GitX encodes a fork and ordered two-parent merge that native Git can read', async t => {
  const git = await openGitMirror()
  t.after(git.close)
  const inspect = (...args) => execFileSync('git', args, {
    cwd: git.dir, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' }
  }).trim()
  const a = await git.sync(base, null)
  assert.equal((await git.sync({ ...base, branch }, null)).oid, a.oid)
  assert.deepEqual(git.read(ns, branch), { ...base, branch })
  const b = await git.sync(left, base.commit), c = await git.sync(right, base.commit)
  const merge = snapshot('d', [left.commit, right.commit])
  const d = await git.sync(merge, left.commit)
  assert.deepEqual(await git.sync(merge, left.commit), { ...d, changed: false })
  assert.deepEqual(git.read(ns, 'main'), merge)
  assert.deepEqual(git.read(ns, branch), right)
  assert.deepEqual(JSON.parse(inspect('show', d.ref + ':snapshot.json')), merge)
  assert.equal(inspect('rev-parse', d.ref + '^1', d.ref + '^2', d.ref + '^2^'), [b.oid,c.oid,a.oid].join('\n'))
  inspect('symbolic-ref', 'HEAD', d.ref)
  assert.equal(inspect('fsck', '--strict'), '')
})

test('competing writers advance one ref once and the losing index rolls back', async t => {
  const git = await openGitMirror()
  t.after(git.close)
  await git.sync(base, null)
  const candidates = [left, { ...right, branch: 'main' }]
  const results = await Promise.allSettled(candidates.map(p => git.sync(p, base.commit)))
  const loser = results.findIndex(x => x.status === 'rejected')
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1)
  assert.match(results[loser].reason.message, /Divergent/)
  assert.deepEqual(git.read(ns, 'main'), candidates[1 - loser])
  await assert.rejects(git.sync(snapshot('d', [candidates[loser].commit], branch), null), /Missing parent/)
  assert.equal(git.read(ns, branch), null)
})

test('scope, source immutability and first-parent checks fail closed', async t => {
  const git = await openGitMirror()
  t.after(git.close)
  await git.sync(base, null)
  await assert.rejects(git.sync({ ...base, tree: left.commit }, base.commit), /Conflicting/)
  await assert.rejects(git.sync({ ...left, ns: 'other' }, null), /Missing parent/)
  await assert.rejects(git.sync(left, null), /Divergent/)
  await assert.rejects(git.sync(snapshot('d', [right.commit,base.commit]), base.commit), /First parent/)
  assert.deepEqual(git.read(ns, 'main'), base)
})
