import { createHash } from 'node:crypto'
import type { Scope, Head, Version } from 'digital-objects/durable-contract'

export const scope: Scope = {
  tenant: 'alpha', env: 'fixture', ns: 'example.test/books', branch: 'main', variant: 'control'
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

export function start(owner: string, overrides: Partial<Scope> = {}): Head {
  return { ...scope, ...overrides, owner, gen: 1, epoch: 1, obj: owner + '-physical',
    seq: '0', digest: '0'.repeat(64) }
}

export function advance(head: Head, change: Partial<Version> = {}) {
  const seq = String(BigInt(head.seq) + 1n)
  const row: Version = {
    ...head, seq, schema: 1, prev: head.digest, ts: 1797522189000, actor: 'buyer',
    session: 'trial', act: 'write-' + seq, step: 0, source: 'shop', type: 'Book',
    id: head.owner + '-1', event: 'update', deleted: 0, rels: [],
    data: '{ "inStock": true, "count": 1, "note": null }', content: 'first ☃', h: '0',
    ...change
  }
  row.h = BigInt('0x' + sha(JSON.stringify([row.data, row.content])).substring(0,16)).toString()
  // Version keys and nested link fields are known, so a sorted replacer
  // array is sufficient for these test fixtures.
  const keys = [...Object.keys(row).filter(k => k !== 'digest'), 'ref', 'verb'].sort()
  row.digest = sha(JSON.stringify(row,keys))
  head.seq = row.seq
  head.digest = row.digest
  return row
}

export function fixture() {
  const a = start('author')
  const b = start('editor')
  const c = start('author', { tenant: 'hidden' })
  const d = start('author', { ns: 'example.test/articles' })
  const e = start('author', { branch: 'trial', variant: 'A' })
  const f = start('unused')
  const link = { verb: 'type', ref: 'https://schema.org.ai/Dataset', deleted: 0 } as const
  const repo = { verb: 'cites', ref: 'https://github.com/vercel/next.js', deleted: 0 } as const
  const history = [
    advance(a, { rels: [link, repo] }),
    advance(b, { rels: [link, repo] }),
    advance(c, { rels: [link] }),
    advance(d, { rels: [repo] }),
    advance(e, { rels: [repo] }),
    advance(a, { data: '{"inStock":false}' }),
    advance(a, { rels: [{ ...link, deleted: 1 }] }),
    advance(b, { deleted: 1, data: '{}', content: '', event: 'delete',
      rels: [{ ...link, deleted: 1 }, { ...repo, deleted: 1 }] }),
    advance(a, { type: 'Draft', rels: [{ ...repo, ref: repo.ref + '-old' }] })
  ]
  return { heads: [a, b, c, d, e, f], history }
}
