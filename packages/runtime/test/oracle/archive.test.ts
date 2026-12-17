import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { test } from 'node:test'
import { canonical, verifyVersion } from 'digital-objects/durable-contract'
import { auditHistory } from './history.ts'
import { fixture } from './fixture.ts'
import { openFileAudit } from './archive.ts'

const { heads, history } = fixture()
const model = auditHistory(heads, history)
const raw = Buffer.from(history.map(canonical).join('\n') + '\n')
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const hosted = history.map(row => ({ payload: canonical(row) }))

test('immutable local file, duplicate delivery and synthetic stream agree with the portable contract', () => {
  for (const row of history) verifyVersion(row)
  const local = openFileAudit(model, 'local')
  const key = 'incoming/' + hash(raw) + '.ndjson'
  for (let i = 0; i < 2; i++) local.accept(key, raw)
  assert.equal(local.finish().complete, true)
  assert.equal(local.finish().unique, history.length)
  assert.equal(local.finish().duplicates, history.length)
  const pipeline = openFileAudit(model, 'pipeline')
  const payload = Buffer.from(JSON.stringify(hosted.slice(1)) + '\n')
  const zipped = gzipSync(payload)
  const proof = pipeline.accept('inbox/1.gz', zipped)
  assert.deepEqual(proof, {
    rows: history.length - 1, key: 'inbox/1.gz', sha256: hash(zipped),
    bytes: zipped.length, decodedBytes: payload.length
  })
  assert.equal(pipeline.finish().complete, false)
  const lines = hosted.slice(0, 2).map(row => JSON.stringify(row)).join('\n')
  pipeline.accept('inbox/2', Buffer.from(lines))
  assert.equal(pipeline.finish().complete, true)
  assert.equal(pipeline.finish().unique, history.length)
  assert.equal(pipeline.finish().duplicates, 1)
})

test('file proof rejects altered file hashes, invalid framing, corrupt UTF-8 and decompression over budget', () => {
  const local = openFileAudit(model, 'local')
  assert.throws(() => local.accept('invalid.ndjson', raw), /digest mismatch/)
  const incomplete = raw.subarray(0,-1)
  assert.throws(() => openFileAudit(model, 'local').accept(hash(incomplete) + '.ndjson', incomplete), /incomplete/)
  const invalid = [Buffer.from([0xff]), Buffer.from('[]'), Buffer.from('{"bad":1}'),
    Buffer.from(JSON.stringify({payload: JSON.stringify(history[0])})),
    Buffer.from(JSON.stringify({payload:canonical({ ...history[0], content: 'changed' })})),
    gzipSync(' '.repeat(32768))]
  for (const data of invalid) {
    const sink = openFileAudit(model, 'pipeline', 4096)
    assert.throws(() => sink.accept('inbox/file', data))
    assert.throws(() => sink.finish(), /rejected/)
  }
})
