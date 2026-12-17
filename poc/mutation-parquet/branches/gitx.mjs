// Offline projection only. GitX encodes objects. Native Git enforces the ref transaction.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const valid = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
const label = x => typeof x === 'string' && x.length > 0 && x.isWellFormed() && !x.includes('\0')
const key = x => createHash('sha256').update(x).digest('hex')
const identity = { name: 'Snapshot mirror', email: 'mirror@invalid.example', timestamp: 1700000000, timezone: '+0000' }
const absent = '0'.repeat(40)

function pointer({ version, ns, branch, commit, parents, tree }) {
  assert(version === 1 && label(ns) && label(branch) && valid(commit) && valid(tree), 'Invalid pointer')
  assert(Array.isArray(parents) && parents.length <= 2 && parents.every(valid) &&
    new Set(parents).size === parents.length && !parents.includes(commit), 'Invalid parents')
  return { version, ns, branch, commit, parents: [...parents], tree }
}

// The pinned submodule uses extensionless TS imports. Bundle only its three pure object classes.
async function codecs() {
  const resolveDir = fileURLToPath(new URL('../../../vm/gitx/packages/core/', import.meta.url))
  const contents = ['Blob','Tree','Commit'].map(t =>
    "export { Git" + t + " } from './objects/" + t.toLowerCase() + ".ts'").join('\n')
  const bundle = await build({ stdin: { contents, resolveDir }, bundle: true, format: 'esm', write: false })
  const source = bundle.outputFiles[0].text + '\n//# sourceURL=gitx-codecs.js'
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
}

export async function openGitMirror() {
  const { GitBlob, GitTree, GitCommit } = await codecs()
  const dir = await mkdtemp(join(tmpdir(), 'gitx-pointer-'))
  const close = () => rm(dir, { recursive: true, force: true })
  function git(args, input, allowMissing = false) {
    const result = spawnSync('git', args, { cwd: dir, input, encoding: 'utf8',
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } })
    if (allowMissing && result.status === 1) return null
    if (result.status !== 0) throw Error('Git ' + args[0] + ' failed: ' + result.stderr)
    return result.stdout.trim()
  }
  try { git(['init','--bare','--template=','--object-format=sha1']) }
  catch (err) { await close(); throw err }
  const head = (ns, branch) => 'refs/heads/snapshots/' + key(ns) + '/' + key(branch)
  const index = (ns, commit) => 'refs/snapshots/' + key(ns) + '/' + commit
  const lookup = ref => git(['rev-parse','--verify','--quiet',ref], undefined, true)
  const record = oid => pointer(JSON.parse(git(['cat-file','blob',oid + ':snapshot.json'])))

  async function put(object) {
    const bytes = object.serialize()
    const oid = git(['hash-object','-w','-t',object.type,'--stdin'], bytes.subarray(bytes.indexOf(0) + 1))
    assert.equal(oid, await object.hash(), 'GitX and native Git disagree on object ID')
    return oid
  }
  function read(ns, branch) {
    assert(label(ns) && label(branch), 'Invalid scope')
    const oid = lookup(head(ns, branch))
    if (!oid) return null
    const p = record(oid)
    assert(p.ns === ns && lookup(index(ns, p.commit)) === oid, 'Pointer index mismatch')
    return { ...p, branch } // Two branches can point at the same commit.
  }
  async function sync(input, expectedCommit) {
    const p = pointer(input)
    assert(expectedCommit === null || valid(expectedCommit), 'Expected prior digest or null')
    const ref = head(p.ns,p.branch), address = index(p.ns,p.commit)
    const before = lookup(ref), known = lookup(address)
    if (known) {
      assert.deepEqual({ ...record(known), branch: p.branch }, p, 'Conflicting source commit')
      if (known === before) return { oid: known, ref, changed: false }
    }
    if ((before ? record(before).commit : null) !== expectedCommit) throw Error('Divergent branch head')
    if (before && p.parents[0] !== expectedCommit) throw Error('First parent must be current head')
    const parents = p.parents.map(parent => {
      const oid = lookup(index(p.ns,parent))
      assert(oid, 'Missing parent in namespace')
      return oid
    })
    let oid = known
    if (!oid) {
      const blob = await put(GitBlob.fromString(JSON.stringify(p) + '\n'))
      const tree = await put(new GitTree([{ name: 'snapshot.json', mode: '100644', sha: blob }]))
      oid = await put(new GitCommit({ tree, parents, author: identity, committer: identity,
        message: 'Snapshot ' + p.commit + '\n' }))
    }
    const updates = [known ? 'verify ' + address + ' ' + known : 'create ' + address + ' ' + oid,
      'update ' + ref + ' ' + oid + ' ' + (before ?? absent)]
    try { git(['update-ref','--stdin'], updates.join('\n') + '\n') }
    catch (err) {
      if (lookup(ref) === oid && lookup(address) === oid) return { oid, ref, changed: false }
      if (lookup(ref) !== before || lookup(address) !== known) throw Error('Divergent branch head')
      throw err
    }
    return { oid, ref, changed: true }
  }
  return { sync, read, close, dir }
}
