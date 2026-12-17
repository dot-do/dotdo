// Offline projection only. GitX encodes objects. Native Git enforces the ref transaction.
import { loadModule } from '../build.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkExpected, isLabel, pointer } from './snapshot.mjs'

const key = x => createHash('sha256').update(x).digest('hex')
const absent = '0'.repeat(40)

export async function openGitMirror() {
  const { module: { encodeSnapshot } } = await loadModule({
    absWorkingDir: import.meta.dirname, entryPoints: ['git-snapshot.mjs'],
  })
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

  function read(ns, branch) {
    assert(isLabel(ns) && isLabel(branch), 'Invalid scope')
    const oid = lookup(head(ns, branch))
    if (!oid) return null
    const p = record(oid)
    assert(p.ns === ns && lookup(index(ns, p.commit)) === oid, 'Pointer index mismatch')
    return { ...p, branch } // Two branches can point at the same commit.
  }
  async function sync(input, expectedCommit) {
    const p = pointer(input)
    checkExpected(expectedCommit)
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
      const staged = await encodeSnapshot(p, parents)
      for (const { oid: expected, type, bytes } of staged.objects) {
        const actual = git(['hash-object','-w','-t',type,'--stdin'], bytes.subarray(bytes.indexOf(0) + 1))
        assert.equal(actual, expected, 'GitX and native Git disagree on object ID')
      }
      oid = staged.oid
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
