// Node-side referee. Only type imports cross the implementation boundary.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { Head, Scope, Version } from 'digital-objects/durable-contract'
import type { Doc, Edge } from '../../src/projection/model.ts'

const genesis = '0'.repeat(64)
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const scopeFields = ['tenant', 'env', 'ns', 'branch', 'variant'] as const
const fields = [...scopeFields, 'owner', 'gen', 'epoch', 'obj', 'seq', 'digest', 'schema', 'prev',
  'ts', 'actor', 'session', 'act', 'step', 'source', 'type', 'id', 'event', 'deleted', 'rels',
  'data', 'content', 'h'].sort()
const uint = (value: number, max: number) => Number.isSafeInteger(value) && value >= 0 && value <= max

export function scopeKey(scope: Scope) {
  return JSON.stringify(scopeFields.map(key => scope[key]))
}

function sourceKey(row: Head) {
  return JSON.stringify([scopeKey(row), row.owner])
}

function position({ tenant, env, ns, branch, variant, owner, gen, obj, epoch, seq, digest }: Head): Head {
  return { tenant, env, ns, branch, variant, owner, gen, obj, epoch, seq, digest }
}

// All nested wire keys are known. A JSON replacer sorts them without
// reimplementing the runtime canonicalizer or normalizing raw data.
const wireKeys = fields.filter(name => name !== 'digest').concat('verb','ref').sort()

function label(s: unknown) {
  return typeof s === 'string' && s.length > 0 && s.length <= 4096 && !/\p{Surrogate}/u.test(s)
    && !/[\u0000-\u001f\u007f]/u.test(s)
}

function checkPosition(row: Head) {
  for (const key of [...scopeFields, 'owner', 'obj'] as const) assert(label(row[key]), 'invalid source identity')
  assert(!/[\s\\?#@]/u.test(row.ns), 'invalid namespace')
  assert(uint(row.gen, 0xffffffff) && uint(row.epoch, Number.MAX_SAFE_INTEGER), 'invalid route')
  assert(typeof row.seq === 'string' && /^(0|[1-9]\d{0,19})$/.test(row.seq) && BigInt(row.seq) < 1n << 64n,
    'invalid UInt64 position')
  assert(typeof row.digest === 'string' && /^[a-f0-9]{64}$/.test(row.digest), 'invalid digest')
  assert.equal(row.seq === '0', row.digest === genesis, 'invalid genesis')
}

export function wireText(row: Version) {
  return JSON.stringify(row, [...wireKeys, 'digest'].sort())
}

function checkVersion(row: Version) {
  checkPosition(row)
  assert.deepEqual(Object.keys(row).sort(), fields, 'unexpected version fields')
  assert.equal(row.schema, 1, 'unknown schema')
  for (const field of ['actor', 'act', 'source', 'type', 'id', 'event'] as const) assert(label(row[field]))
  for (const value of [row.data, row.content, row.session]) assert(typeof value === 'string' && !/\p{Surrogate}/u.test(value))
  assert(row.seq !== '0' && uint(row.ts, Number.MAX_SAFE_INTEGER) && uint(row.step, 65535),
    'invalid document or action')
  assert(row.deleted === 0 || row.deleted === 1)
  const document = row.deleted && row.data === '' ? {} : JSON.parse(row.data)
  assert(document && typeof document === 'object' && !Array.isArray(document), 'invalid document')
  assert(Array.isArray(row.rels))
  for (const delta of row.rels) {
    assert.deepEqual(Object.keys(delta).sort(), ['deleted', 'ref', 'verb'])
    assert(label(delta.verb) && label(delta.ref))
    assert(delta.deleted === 0 || delta.deleted === 1)
  }
  const bytes = JSON.stringify([row.data, row.content])
  assert.equal(row.h, BigInt('0x' + hash(bytes).slice(0, 16)).toString(), 'content hash mismatch')
  assert.equal(row.digest, hash(JSON.stringify(row, wireKeys)), 'version digest mismatch')
}

type Source = { head: Head, digests: string[], last?: Head }
export type Missing = { head: Head, from: string, to: string }

// The bitmaps are independent for each replay. Even a never-delivered owner
// appears, because the roster comes from the authority before reading the sink.
function openSinkAudit(sources: Map<string, Source>) {
  const seen = new Map([...sources].map(([key, s]) => [key, new Uint8Array(s.digests.length)]))
  let unique = 0, duplicates = 0, rejected = false
  return {
    accept(row: Version) {
      assert(!rejected, 'previously rejected sink')
      rejected = true
      checkVersion(row)
      const key = sourceKey(row)
      const source = sources.get(key)
      assert(source && row.gen === source.head.gen, 'unexpected sink source')
      const index = BigInt(row.seq) - 1n
      assert(index >= 0n && index < BigInt(source.digests.length), 'unexpected sink position')
      assert.equal(row.digest, source.digests[Number(index)], 'conflicting sink version')
      const delivered = seen.get(key)!
      if (delivered[Number(index)]) duplicates++
      else {
        delivered[Number(index)] = 1
        unique++
      }
      rejected = false
    },
    finish() {
      assert(!rejected, 'previously rejected sink')
      const missing: Missing[] = []
      for (const [key, delivered] of seen) {
        const head = sources.get(key)!.head
        for (let i = 0; i < delivered.length;) {
          if (delivered[i]) { i++; continue }
          const from = i + 1
          while (i < delivered.length && !delivered[i]) i++
          missing.push({ head: { ...head }, from: String(from), to: String(i) })
        }
      }
      return { unique, duplicates, missing, complete: missing.length === 0 }
    }
  }
}

// Supply independently obtained owner heads and complete immutable logs in
// per-owner commit order. No projector state, order, or helper is trusted.
export function auditHistory(heads: readonly Head[], history: Iterable<Version>) {
  assert(heads.length, 'empty authority roster')
  const sources = new Map<string, Source>()
  for (const head of heads) {
    checkPosition(head)
    const key = sourceKey(head)
    assert(!sources.has(key), 'duplicate owner')
    sources.set(key, { head: position(head), digests: [] })
  }
  const docs = new Map<string, Doc>()
  const graph = new Map<string, Map<string, Edge>>()
  for (const row of history) {
    checkVersion(row)
    const source = sources.get(sourceKey(row))
    assert(source && row.gen === source.head.gen, 'unexpected history source')
    assert.equal(row.seq, String(source.digests.length + 1), 'owner history gap or duplicate')
    assert.equal(row.prev, source.last?.digest ?? genesis, 'broken history chain')
    for (const [earlier, later] of [[source.last, row], [row, source.head]] as const) {
      if (earlier) assert(earlier.epoch < later.epoch ||
        (earlier.epoch === later.epoch && earlier.obj === later.obj), 'unfenced owner change')
    }
    const p = position(row)
    source.last = p
    source.digests.push(row.digest)
    const { type, id, data, content, deleted, h } = row
    const document = JSON.stringify([scopeKey(row), type, id])
    const old = docs.get(document)
    assert(!old || old.owner === row.owner, 'multiple writers for one record')
    docs.set(document, { ...p, type, id, data, content, deleted, h })
    const links = graph.get(document) ?? new Map<string, Edge>()
    graph.set(document, links)
    const changed = new Set<string>()
    for (const delta of row.rels) {
      const key = JSON.stringify([delta.verb, delta.ref])
      assert(!changed.has(key), 'repeated link delta')
      changed.add(key)
      links.set(key, { ...p, type, id, ...delta })
    }
    if (deleted) {
      for (const link of links.values()) assert(link.deleted, 'delete left live links')
    }
  }
  for (const { head, digests, last } of sources.values()) {
    assert.equal(head.seq, String(digests.length), 'owner history missing tail')
    assert.equal(head.digest, last?.digest ?? genesis, 'owner head mismatch')
  }
  return {
    heads: [...sources.values()].map(s => ({ ...s.head })),
    documents: [...docs.values()],
    edges: [...graph.values()].flatMap(links => [...links.values()]),
    openSinkAudit: () => openSinkAudit(sources)
  }
}

export type Model = ReturnType<typeof auditHistory>
