// Optional independent validator. All mirror calls finish before the first native Git process.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { deflateSync } from 'node:zlib'
import { start } from '../local.mjs'
import { fixture, idOf } from '../fixture.mjs'
import { openEdgeMirror } from './edge-gitx.mjs'

async function example() {
  const ns = 'example.test', side = 'trial/blå', mirror = await openEdgeMirror()
  let app
  try {
    app = await start()
    await app.ingest(Array.from({ length: 16 }, (_,i) => fixture(ns,i+1)))
    await app.flush()
    const h = app.history(ns)
    const sync = async (name, prior) => mirror.sync(await h.record(name), prior)
    const first = await h.capture()
    const a = await sync('main', null)
    await h.fork(side, first, { variant: true })
    assert.equal((await sync(side, null)).oid, a.oid)
    const right = await h.edit(side, first, [{ id:idOf(1), value:null }])
    const c = await sync(side, first)
    const left = await h.edit('main', first, [{ id:idOf(2), value:null }])
    const b = await sync('main', first)
    const result = await h.merge('main', left, { branch:side, commit:right }, { promote:true })
    assert.deepEqual(result.conflicts, [])
    const d = await sync('main', left)
    const record = await h.record('main')
    assert.deepEqual(await mirror.read(ns,'main'), record)
    return { ...await mirror.dump(ns), record, a, b, c, d }
  } finally {
    await mirror.close()
    await app?.close()
  }
}

const { objects, sources, refs, record, a, b, c, d } = await example()
const cwd = await mkdtemp(join(tmpdir(), 'edge-fsck-'))
const git = (...args) => execFileSync('git', args, {
  cwd, encoding:'utf8', stdio:'pipe', env: { PATH:process.env.PATH, GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_CONFIG_NOSYSTEM:'1', GIT_ALLOW_PROTOCOL:'', GIT_TERMINAL_PROMPT:'0' }
}).trim()
try {
  git('init','--bare','--template=','--object-format=sha1')
  for (const { oid, raw } of objects) {
    assert.match(oid, /^[a-f0-9]{40}$/)
    const dir = join(cwd, 'objects', oid.slice(0,2))
    await mkdir(dir, { recursive:true })
    // Git reads the original SQLite BLOB, including the GitX header. No Git re-encoding.
    await writeFile(join(dir, oid.slice(2)), deflateSync(Buffer.from(raw, 'hex')))
  }
  for (const { ref, oid } of refs) git('update-ref', ref, oid)
  git('symbolic-ref', 'HEAD', d.ref)
  assert.equal(git('fsck','--strict','--full'), '')
  assert.deepEqual(JSON.parse(git('show','HEAD:snapshot.json')), record)
  assert.equal(git('rev-parse','HEAD^1','HEAD^2','HEAD^1^','HEAD^2^'), [b.oid,c.oid,a.oid,a.oid].join('\n'))
  console.log(JSON.stringify({ objects:objects.length, rawBytes:objects.reduce((n,o)=>n+o.raw.length/2,0),
    commits:sources.length, refs:refs.length, git:git('--version'), strictFsck:true, orderedParents:true }))
} finally {
  await rm(cwd, { recursive:true, force:true })
}
