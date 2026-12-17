// Same 700-byte ASCII payloads for K2 and Pipelines. 100 records per owner.
// Encode nested fields as strings so the transport schema stays flat.
export function event(n, sentMs) {
  const owner = Math.floor(n / 100)
  const obj = 's' + owner
  const row = {
    ns: 'bench.invalid/' + (owner % 4), branch: 'main', obj, gen: 1, seq: n % 100 + 1,
    id: obj + ':' + n, type: 'Place', h: String(1009 + n), deleted: 0, sentMs,
    data: JSON.stringify({ name: 'Place ' + n, status: 'open', count: n }),
    rels: JSON.stringify([{ verb: 'near', ref: 'https://schema.org.ai/Dataset', deleted: 0 }]),
    content: '',
  }
  const length = 700 - JSON.stringify(row).length
  let x = n + 1009
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    row.content += 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[x >>> 26]
  }
  return row
}
