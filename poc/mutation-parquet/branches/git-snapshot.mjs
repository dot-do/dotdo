import { GitBlob } from '../../../vm/gitx/packages/core/objects/blob.ts'
import { GitTree } from '../../../vm/gitx/packages/core/objects/tree.ts'
import { GitCommit } from '../../../vm/gitx/packages/core/objects/commit.ts'

const identity = { name: 'Snapshot mirror', email: 'mirror@invalid.example', timestamp: 1700000000, timezone: '+0000' }

// Source parents stay in the snapshot. Only the Git commit uses their Git IDs.
export async function encodeSnapshot(snapshot, parents) {
  const objects = []
  async function add(object) {
    const oid = await object.hash()
    objects.push({ oid, type: object.type, bytes: object.serialize() })
    return oid
  }
  const blob = await add(GitBlob.fromString(JSON.stringify(snapshot) + '\n'))
  const tree = await add(new GitTree([{ name: 'snapshot.json', mode: '100644', sha: blob }]))
  const oid = await add(new GitCommit({ tree, parents, author: identity, committer: identity,
    message: 'Snapshot ' + snapshot.commit + '\n' }))
  return { objects, oid }
}
