import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import type { Version } from 'digital-objects/durable-contract'
import { wireText, type Model } from './history.ts'

// Consume bytes fetched by the verifier, never a producer's successful-send
// count. The file hash covers the exact object, before decompression.
export function openFileAudit(model: Model, format: 'local' | 'pipeline', maxBytes = 64 << 20) {
  assert(format === 'local' || format === 'pipeline')
  assert(Number.isSafeInteger(maxBytes) && maxBytes > 0)
  const audit = model.openSinkAudit()
  const files: { key: string, sha256: string, bytes: number, decodedBytes: number, rows: number }[] = []
  let rejected = false
  return {
    accept(key: string, object: Uint8Array) {
      assert(!rejected, 'previously rejected file')
      rejected = true
      assert(key && object.byteLength && object.byteLength <= maxBytes, 'invalid sink object size')
      const sha256 = createHash('sha256').update(object).digest('hex')
      const gzip = object[0] === 31 && object[1] === 139
      if (format === 'local') {
        assert(!gzip && key.split('/').at(-1) === sha256 + '.ndjson', 'local archive digest mismatch')
      }
      const bytes = gzip ? gunzipSync(object, { maxOutputLength: maxBytes }) : object
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      if (format === 'local') assert(text.endsWith('\n'), 'incomplete local batch')
      let rows = 0
      const consume = (payload: string) => {
        assert.equal(typeof payload, 'string', 'expected a version payload')
        const row: Version = JSON.parse(payload)
        assert(payload === wireText(row), 'noncanonical version bytes')
        audit.accept(row)
        rows++
      }
      // Pipelines may write one row or a JSON array per line.
      for (const line of text.replace(/\n$/, '').split('\n')) {
        if (format === 'local') consume(line)
        else {
          const envelope = JSON.parse(line)
          for (const item of Array.isArray(envelope) ? envelope : [envelope]) {
            assert.deepEqual(Object.keys(item), ['payload'], 'unexpected stream schema')
            consume(item.payload)
          }
        }
      }
      assert(rows > 0, 'empty batch')
      const proof = { key, sha256, bytes: object.byteLength, decodedBytes: bytes.byteLength, rows }
      files.push(proof)
      rejected = false
      return { ...proof }
    },
    finish() {
      assert(!rejected, 'previously rejected file')
      return { ...audit.finish(), files: files.map(proof => ({ ...proof })) }
    },
  }
}
