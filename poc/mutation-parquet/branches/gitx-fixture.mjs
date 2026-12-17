import assert from 'node:assert/strict'

export const ns = 'tenant.example', branch = 'feature/a'
export const snapshot = (hex, parents = [], name = 'main') => ({
  version: 1, ns, branch: name, commit: hex.repeat(64), parents, tree: 'f'.repeat(64)
})
export const base = snapshot('a'), left = snapshot('b', [base.commit])
export const right = snapshot('c', [base.commit], branch)
export const merge = snapshot('d', [left.commit, right.commit])
// Native Git's ID for this exact import order, including the original snapshot labels.
export const mergeOid = 'a22ce665736ef72f136e09a39544eb24bd4b9419'

export async function assertInvalidPointers(git) {
  for (const patch of [
    { version: 2 }, { branch: 'x'.repeat(2049) }, { ns: 'invalid\0name' }, { tree: 'bad' },
    { parents: [base.commit] }, { parents: [left.commit, left.commit] },
    { parents: [left.commit, right.commit, merge.commit] }, { parents: ['bad'] },
  ]) await assert.rejects(git.sync({ ...base, ...patch }, null), /Invalid/)
  await assert.rejects(git.sync(base, 'bad'), /Expected prior digest/)
  assert.equal(await git.read(ns, 'main'), null)
}
