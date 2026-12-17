import { digest, headKey, check } from '../shared.mjs'

// A new reverse root may be built from trusted commit replies instead of
// re-opening each just-written source. Never accept these from public inputs.
export async function withReceipts(files, commits) {
  const heads = new Map(), data = new Map()
  let fresh = false
  let bytes = 0
  for (const { ns, branch, receipt, inline } of commits) {
    if (!inline || !receipt) continue
    check(receipt.ns === ns && receipt.branch === branch && receipt.reverseEdges === 'global' &&
      receipt.buckets === 1 && !receipt.rels[0].deltas?.length, 'wrong receipt')
    const part = receipt.rels[0]
    check(part.size <= 65536 && inline.length <= 87384, 'oversized receipt')
    const buf = Uint8Array.from(atob(inline), c => c.charCodeAt(0))
    check(buf.byteLength === part.size && await digest(buf) + '.parquet' === part.name, 'corrupt receipt')
    data.set(part.name, { part, buf })
    const serialized = JSON.stringify(receipt)
    const size = new TextEncoder().encode(serialized).length
    heads.set(await headKey(ns, branch), { json: async () => receipt, size })
    bytes += size + inline.length
  }
  return {
    bytes,
    put: files.put.bind(files),
    async get(key, opts) {
      if (key === 'reverse/current.json') {
        const root = await files.get(key, opts)
        fresh = !root
        return root
      }
      if (fresh && !opts && heads.has(key)) return heads.get(key)
      if (fresh && data.has(key)) {
        const { part, buf } = data.get(key)
        const { offset, length } = opts.range
        check(part.etag === opts.onlyIf.etagMatches && offset >= 0 && offset + length <= part.size, 'invalid cached read')
        return { size: part.size, etag: part.etag, range: opts.range,
          arrayBuffer: async () => buf.buffer.slice(offset, offset + length) }
      }
      return files.get(key, opts)
    },
  }
}
