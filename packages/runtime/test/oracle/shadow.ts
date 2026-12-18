import assert from 'node:assert/strict'
import type { Scope } from 'digital-objects/durable-contract'
import type { Doc, Edge, Pin, Query } from '../../src/projection/model.ts'
import { scopeKey, type Model } from './history.ts'

type Read = (query: Query) => Promise<{ pins: Pin[], rows: (Doc | Edge)[] }>

function sameRows<T>(actual: T[], expected: T[], key: (value: T) => string) {
  const pending = new Map(expected.map(value => [key(value), value]))
  assert.equal(pending.size, expected.length, 'ambiguous authority rows')
  for (const result of actual) {
    const id = key(result)
    assert(pending.has(id), 'unexpected or duplicate row')
    assert.deepEqual(result, pending.get(id), 'row differs from owner history')
    pending.delete(id)
  }
  assert.equal(pending.size, 0, 'missing authorized row')
}

// Parse references without consulting the private index or any external host.
function address(text: string) {
  const [scheme, authority] = /^(?:(https?:\/\/))?([^/?#]+)/i.exec(text)?.slice(1) ?? []
  if (!authority || /[%@]|:$/.test(authority) || /[\s\\\p{Control}]/u.test(text)) return
  if (!scheme && (!authority.includes('.') || /^[0-9.]+$/.test(authority))) return
  try {
    const url = new URL(scheme ? text : 'https://' + text)
    const dns = url.hostname.replace(/\.$/, '')
    if (!dns.startsWith('[') && (dns.length > 253 ||
      dns.split('.').some(s => !s || s.length > 63 || /[^a-z0-9-]|^-|-$/.test(s)))) return
    return url
  } catch { return }
}

function matches(ref: string, target: string, mode = 'exact') {
  const wanted = address(target)
  const candidate = address(ref)
  if (!wanted || !candidate) return mode === 'exact' && ref === target
  if (mode === 'exact') return wanted.href === candidate.href
  if (wanted.host !== candidate.host) return false
  if (mode === 'domain') return true
  assert.equal(mode, 'base')
  const segments = wanted.pathname.split('/')
  if (segments.at(-1) === '') segments.pop()
  const path = candidate.pathname.split('/')
  return segments.every((segment,i) => path[i] === segment)
}

function rowKey(row: Doc | Edge) {
  const id = [scopeKey(row), row.type, row.id]
  if ('ref' in row) id.push(row.verb, row.ref)
  return JSON.stringify(id)
}

// Each scan independently checks every result and the full source vector.
// Probes also exercise optimized lookups that may not use the full scan path.
// The caller binds read() to one authorized cut and specifies the allowed
// scopes out of band. Deriving the roster from the answer could hide omissions.
export async function verifyShadow(model: Model, allowed: readonly Scope[], read: Read, probes: Query[] = []) {
  const visible = new Map(allowed.map(s => [scopeKey(s), s]))
  assert(visible.size && allowed.length === visible.size, 'empty or repeated grant')
  const commits = new Map<string,string>()
  const docs = model.documents.filter(d => visible.has(scopeKey(d)))
  const edges = model.edges.filter(e => visible.has(scopeKey(e)))
  const heads = new Map([...visible.keys()].map(k => [k, model.heads.filter(h => scopeKey(h) === k)]))
  for (const vector of heads.values()) assert(vector.length, 'authorized scope missing from owner roster')
  const queries: Query[] = []
  for (const includeDeleted of [true, false]) {
    queries.push({ kind: 'where', where: {}, includeDeleted },
      { kind: 'outgoing', includeDeleted }, { kind: 'incoming', includeDeleted })
  }
  for (const query of [...queries, ...probes]) {
    let expected: (Doc | Edge)[]
    switch (query.kind) {
      case 'point':
        expected = docs.filter(d => d.id === query.id)
        break
      case 'where': {
        const conditions = Object.entries(query.where)
        expected = conditions.length ? docs.filter(d => {
          const data = JSON.parse(d.data || '{}')
          return conditions.every(([key,value]) => Object.hasOwn(data,key) && data[key] === value)
        }) : docs
        break
      }
      case 'outgoing':
        expected = edges.filter(e => (query.id === undefined || query.id === e.id) &&
          (query.verb === undefined || query.verb === e.verb))
        break
      case 'incoming':
        expected = edges.filter(e => (query.target === undefined || matches(e.ref, query.target, query.match)) &&
          (query.verb === undefined || query.verb === e.verb))
        break
    }
    expected = expected.filter(row => (query.type === undefined || query.type === row.type) &&
      (query.includeDeleted || !row.deleted))
    const { pins, rows } = await read(query)
    const pending = new Map(visible)
    for (const pin of pins) {
      const k = scopeKey(pin.scope)
      assert(pending.has(k), 'unexpected or duplicate scope')
      assert.deepEqual(pin.scope, pending.get(k))
      pending.delete(k)
      assert.match(pin.commit, /^[a-f0-9]{64}$/)
      if (commits.has(k)) assert.equal(pin.commit, commits.get(k), 'cut changed during shadow comparison')
      commits.set(k, pin.commit)
      sameRows(pin.heads, heads.get(k)!, h => h.owner)
    }
    assert.equal(pending.size, 0, 'missing authorized scope')
    sameRows(rows, expected, rowKey)
  }
  return {
    commits: allowed.map(s => commits.get(scopeKey(s))!),
    owners: [...heads.values()].reduce((total,v) => total + v.length, 0),
    documents: docs.length, edges: edges.length,
    deletedDocuments: docs.filter(d => d.deleted).length, deletedEdges: edges.filter(e => e.deleted).length,
    queries: queries.length + probes.length,
  }
}
