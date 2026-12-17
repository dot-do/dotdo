import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { auditFork, verify } from './check.ts'
import { smoke } from './restore.ts'

const meta = { count: 2, hash: createHash('sha256').update('A\nB').digest('hex') }

// Archive while the writer is open. Closing it first would checkpoint the WAL.
function fixture({ incomplete = false, wal = true, bookmark = 'synthetic', gap = false,
                   first = 'A', second = 'B', forkValue = 'WAL' } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'do-fixture-'))
  try {
    const db = new DatabaseSync(join(cwd, 'main.sqlite'))
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE history (id INTEGER PRIMARY KEY,value TEXT);
        INSERT INTO history VALUES (1,'A'),(2,'B');
        CREATE TABLE changes (pos INTEGER PRIMARY KEY,payload TEXT NOT NULL);
        PRAGMA wal_checkpoint(TRUNCATE);
        BEGIN;
        DELETE FROM history WHERE id=2;
        INSERT INTO history VALUES (3,'inserted');`)
      db.prepare('UPDATE history SET value=? WHERE id=1').run(forkValue)
      db.prepare('INSERT INTO changes VALUES (0,?),(1,?)').run(first,second)
      db.exec('COMMIT')
      if (gap) db.exec('UPDATE changes SET pos=2 WHERE pos=1')
      const files = ['main.sqlite', 'BOOKMARK.txt']
      if (wal) files.push('main.sqlite-wal')
      writeFileSync(join(cwd, 'BOOKMARK.txt'), bookmark)
      if (incomplete) {
        files.push('INCOMPLETE.txt')
        writeFileSync(join(cwd, 'INCOMPLETE.txt'), 'truncated')
      }
      execFileSync('zip', ['-Xq', 'export.zip', ...files], { cwd, env: { PATH: '/usr/bin:/bin' } })
      return readFileSync(join(cwd, 'export.zip'))
    } finally { db.close() }
  } finally { rmSync(cwd, { recursive: true, force: true }) }
}

test('fork sees updates, deletes and inserts present only in the WAL', () => {
  const result = auditFork(fixture())
  assert(result.walBytes > 0)
  assert.deepEqual(result.rows, [[1, 'WAL'], [3, 'inserted']])
  assert.equal(result.bookmark, 'synthetic')
})

test('incomplete snapshots, missing WAL and missing bookmark are rejected', () => {
  assert.throws(() => auditFork(fixture({ incomplete: true })), /incomplete/)
  assert.throws(() => auditFork(fixture({ wal: false })), /incomplete/)
  assert.throws(() => auditFork(fixture({ bookmark: '' })), /Bookmark mismatch/)
})

test('export rejects incorrect bookmark, digest, row count and gaps', () => {
  const image = fixture()
  assert.throws(() => verify(image, meta, 'wrong'), /Bookmark mismatch/)
  assert.throws(() => verify(image, { ...meta, hash: 'bad' }), /Incorrect snapshot/)
  assert.throws(() => verify(image, { ...meta, count: 1 }), /Incorrect snapshot/)
  assert.throws(() => verify(fixture({ gap: true }), meta), /Gap/)
})

test('the audit rejects truncated SQLite text and ambiguous newline-delimited rows', () => {
  assert.throws(() => verify(fixture({ first: 'A\0different' }), meta), /Invalid SQLite text/)
  assert.throws(() => auditFork(fixture({ forkValue: 'WAL\0different' })), /Invalid SQLite text/)
  const expected = { count: 2, hash: createHash('sha256').update('A\nB\nC').digest('hex') }
  for (const rows of [{ first: 'A\nB', second: 'C' }, { first: 'A', second: 'B\nC' }]) {
    assert.throws(() => verify(fixture(rows), expected), /newline/)
  }
})

test('parallel probe CLI verifies only the pinned snapshot and outputs an audit', () => {
  const image = fixture()
  const result = execFileSync(process.execPath, [join(import.meta.dirname, 'check.ts'),
    String(meta.count), meta.hash, 'synthetic'], { input: image, encoding: 'utf8', stdio: ['pipe','pipe','pipe'] })
  assert.deepEqual(JSON.parse(result), verify(image, meta, 'synthetic').audit)
})

test('cold workerd restore and logical replay survive restart', async () => {
  const result = await smoke(fixture(), meta)
  assert.equal(result.withoutWal, 0)
  assert.equal(result.physical.count, 2)
  assert.equal(result.afterRestart.count, 3)
  assert.equal(result.logicalAfterRestart.count, 2)
})
