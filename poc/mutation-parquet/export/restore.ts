// Trusted synthetic exports only. All writes take place on a disposable local disk.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { startWorkerd, workerdVersion } from '../workerd.ts'
import { verify, type Digest } from './check.ts'

export const binary = process.env.WORKERD ?? join(import.meta.dirname, '../node_modules/.bin/workerd')
const extra = '{"kind":"post-restore"}'
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

// Negative control. Without the WAL the table itself can be missing.
function baseCount(path: string, main: Buffer) {
  writeFileSync(path, main)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    return db.prepare('SELECT count(*) AS n FROM changes').get()?.n ?? null
  } catch { return null } finally { db.close() }
}

export async function smoke(executable: string, archive: Buffer, expected: Digest) {
  const runtime = workerdVersion(executable)
  const { rows, files, audit } = verify(archive, expected)
  const root = mkdtempSync(join(tmpdir(), 'do-restore-'))
  try {
    const state = join(root, 'state')
    mkdirSync(state)
    for (const name of ['restore.capnp', 'restore.mjs']) copyFileSync(join(import.meta.dirname, name), join(root, name))
    const bootstrap = await startWorkerd(executable, root)
    try { await bootstrap.post('/bootstrap', [[0, 'bootstrap']]) } finally { await bootstrap.close() }
    const names = readdirSync(state, { recursive: true, encoding: 'utf8' })
      .filter(name => /^[a-f0-9]{64}\.sqlite$/.test(basename(name)))
    assert.equal(names.length, 1, 'Expected a single object file')
    const target = join(state, names[0])
    assert(lstatSync(target).isFile() && realpathSync(target).startsWith(realpathSync(state) + sep))
    const layout = relative(root, target).replace(basename(target), '<local-name>.sqlite')

    // No open workerd handles. Never mix the exported database with local sidecars.
    for (const suffix of ['-shm', '-wal', '-journal']) rmSync(target + suffix, { force: true })
    writeFileSync(target, files.main)
    writeFileSync(target + '-wal', files.wal, { flag: 'wx' })
    const withoutWal = baseCount(join(root, 'main.sqlite'), files.main)
    const updated = { count: rows.length + 1, hash: sha256([...rows.map(([, value]) => value), extra].join('\n')) }
    const restored = await startWorkerd(executable, root)
    let physical, append
    try {
      physical = await restored.post<Digest>('/read')
      assert.deepEqual(physical, expected)
      append = await restored.post<Digest>('/append', { pos: rows.length, payload: extra })
      assert.deepEqual(append, updated)
      for (let i = 0; i < rows.length; i += 200) await restored.post('/replay', rows.slice(i, i + 200))
    } finally { await restored.close() }
    const restarted = await startWorkerd(executable, root)
    try {
      const afterRestart = await restarted.post<Digest>('/read')
      const logicalAfterRestart = await restarted.post<Digest>('/replay-read')
      assert.deepEqual(afterRestart, updated)
      assert.deepEqual(logicalAfterRestart, expected)
      return { runtime, zipSha256: sha256(archive), audit, layout, withoutWal,
        physical, append, afterRestart, logicalAfterRestart }
    } finally { await restarted.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

if (import.meta.main) {
  const path = process.argv[2] ?? join(import.meta.dirname, '../.local/hosted.zip')
  assert.equal(extname(path), '.zip')
  const expected = JSON.parse(readFileSync(path.slice(0, -4) + '.json', 'utf8')) as Digest
  console.log(JSON.stringify(await smoke(binary, readFileSync(path), expected), null, 2))
}
