import { createHash } from 'node:crypto'

export const idOf = index => 'p' + String(index).padStart(6, '0')

// Synthetic input for both the write and read experiments. Reusing an index updates that document.
export function fixture(ns, seq, { index = seq - 1, width = 256, withEdge = true, branch = 'main' } = {}) {
  const id = idOf(index)
  const status = Math.floor(index / 256) % 4 === 0 ? 'open' : 'closed'
  const data = JSON.stringify({ name: 'Place ' + index, status, count: index % 97, revision: seq })
  const content = width ? createHash('shake256', { outputLength: width }).update(ns + ':' + seq)
    .digest('base64url').slice(0, width) : ''
  const h = createHash('sha256').update(data + content).digest().readBigUInt64BE().toString()
  return {
    ns, branch, obj: ns + '#' + branch, gen: 1, seq, id, type: 'Place', event: 'updated',
    ts: 1797500000 + seq / 1000, actor: 'synthetic', session: 'poc', act: '', step: 0, source: 'test',
    deleted: 0, data, content, h,
    rels: withEdge ? [{ verb: 'near', ref: idOf(Math.floor(index / 16)), deleted: 0 }] : [],
  }
}
