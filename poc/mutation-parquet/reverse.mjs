import { bucket, check, headKey, publishHead } from './shared.mjs'
import { policyFor } from './policy.mjs'
import { encode, putSegment } from './projector.mjs'
import { project, ranges, readSegment, readStats, segments, select } from './reader.mjs'
import { matchTarget, urlTarget } from './targets.mjs'
import { fingerprint, mayContain } from './indexing/prune.mjs'

const rootKey = 'reverse/current.json'
const scope = p => JSON.stringify([p.ns, p.branch])
const key = r => JSON.stringify([r.ns, r.branch, r.id, r.verb, r.ref])
const limit = 16384
const address = ref => urlTarget(ref)?.host ?? ref
const invert = row => ({ ...row, id: row.ref, ref: row.id, dir: 'in', host: address(row.ref) })

// File identities are a proof of coverage. If a pin is older, or the source
// folded/replaced a covered file, ignore the shared rows for that entire scope.
function uncovered(pin, root) {
  const parts = Object.entries(pin.rels)
  const covered = pin.reverseEdges === 'global' && root?.coverage[scope(pin)]
  const names = {}, missing = [], all = []
  let compatible = Boolean(covered) && Object.keys(covered).every(i => Object.hasOwn(pin.rels, i))
  for (const [i, part] of parts) {
    const files = segments(part)
    all.push(...files)
    names[i] = files.map(file => file.name)
    const prior = covered?.[i] ?? []
    if (!prior.every((name, j) => name === names[i][j])) compatible = false
    missing.push(...files.slice(prior.length))
  }
  return { names, compatible, pending: compatible ? missing : all }
}

export async function openHead(files, { ns, branch = 'main' }, stats) {
  const file = await files.get(await headKey(ns, branch))
  check(file, 'no published namespace')
  const pin = await file.json()
  check(pin.ns === ns && pin.branch === branch, 'wrong source head')
  if (stats) {
    stats.sourceHeads++
    stats.sourceHeadBytes += file.size
  }
  return pin
}

function keep(map, row) {
  map.set(key(row), row)
  check(map.size <= limit, 'reverse row budget exceeded')
}

async function writeRun(files, prev, updates, policy) {
  const { maxDeltas, compactRatio } = policy
  let deltas = prev?.deltas ?? []
  const read = ranges(files)
  const stats = readStats()
  const fold = async parts => {
    const merged = new Map()
    for (const file of parts) {
      for (const row of await readSegment(file, read, stats, 8 << 20, {})) keep(merged, row)
    }
    for (const row of updates.values()) keep(merged, row)
    updates = merged
  }
  const threshold = (prev?.rows ?? 0) * compactRatio
  const possibleNew = deltas.reduce((n, p) => n + p.rows, updates.size)
  const checkSize = prev && prev.rows + possibleNew > limit
  if (deltas.length && (checkSize || deltas.length >= maxDeltas || possibleNew >= threshold)) {
    await fold(deltas)
    deltas = []
  }
  const append = prev && !checkSize && maxDeltas && updates.size < threshold
  if (prev && !append) await fold([prev])
  const rows = [...updates.values()].sort((a, b) => {
    for (const field of ['host', 'id', 'verb', 'ns', 'branch', 'ref']) {
      if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1
    }
    return 0
  })
  const file = await putSegment(files, encode(rows), rows.length)
  return { descriptor: append ? { ...prev, deltas: [...deltas, file] } : file, bytes: file.size }
}

// A single batch spans many source DOs. Only the new outgoing files are read on
// the append path. Materialization may lag independently of source publication.
export async function syncReverse(files, policy, { scopes, force = false, failBeforeCommit = false,
  concurrency = 1, coalesce = false }) {
  check(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4, 'invalid index concurrency')
  const identities = scopes.map(({ ns, branch = 'main' }) => scope({ ns, branch }))
  check(new Set(identities).size === scopes.length, 'duplicate indexing scope')
  const old = await files.get(rootKey)
  const { buckets } = policy.reverse
  // A full rebuild takes the complete source inventory. Drop scopes whose
  // policies changed and keep the old objects available to pinned readers.
  const root = old && !force ? await old.json() : { buckets, parts: {}, coverage: {} }
  check(root.buckets === buckets, 'changed reverse partition count requires compactReverse()')
  const read = ranges(files)
  const stats = readStats()
  const groups = new Map()
  let changed = 0
  // Each scope is independent. Preserve base-before-delta order inside
  // a scope, including when another scope has already finished its upload.
  async function consume(source) {
    const pin = await openHead(files, source)
    if (pin.reverseEdges !== 'global') return
    const { pending, names, compatible } = uncovered(pin, root)
    const rows = pending.reduce((n, p) => n + p.rows, 0)
    if (!rows || (!force && rows < policyFor(policy, pin.ns).reverseMinRows)) return
    const id = scope(pin)
    const positions = Object.fromEntries((pin.streams ?? []).map(s => [JSON.stringify([s.obj, s.gen]), s.high]))
    // Replaced files may be a compaction or a rollback. Merging an older
    // snapshot into a newer index would retain edges absent from the snapshot.
    // Leave this scope on the exact scan path until it catches up or we rebuild.
    if (!compatible && root.coverage[id]) {
      const previous = root.positions?.[id]
      if (!previous || !Object.entries(previous).every(([source, high]) => positions[source] >= high)) return
    }
    for (const part of pending) {
      for (const row of await readSegment(part, read, stats, 32 << 20, { dir: { $eq: 'out' } }, undefined, coalesce)) {
        check(scope(row) === id, 'wrong indexed scope')
        const edge = invert(row)
        const i = bucket(edge.host, buckets)
        if (!groups.has(i)) groups.set(i, new Map())
        keep(groups.get(i), edge)
      }
    }
    root.coverage[id] = names
    if (pin.streams?.length) {
      root.positions ??= {}
      root.positions[id] = positions
    }
    changed++
  }
  for (let i = 0; i < scopes.length; i += concurrency) {
    const done = await Promise.allSettled(scopes.slice(i, i + concurrency).map(consume))
    for (const outcome of done) if (outcome.status === 'rejected') throw outcome.reason
  }
  const result = { written: 0, bytes: 0, headBytes: 0, scopes: changed }
  if (!changed && !(force && old)) return result
  for (const [i, updates] of groups) {
    const run = await writeRun(files, root.parts[i], updates, policy.reverse)
    root.parts[i] = run.descriptor
    result.written++
    result.bytes += run.bytes
  }
  check(!failBeforeCommit, 'injected reverse publication failure')
  const stored = await publishHead(files, rootKey, old, root, 'reverse index raced, retry')
  result.headBytes = stored.size
  return result
}

// A public target grants no access to its sources. The caller supplies the
// allowlist from its own authorization context, never from URL query parameters.
export async function pinSources(files, sources, snapshot) {
  check(Array.isArray(sources) && sources.length > 0, 'explicit source scopes required')
  const stats = { sourceHeads: 0, sourceHeadBytes: 0 }
  if (snapshot) check(snapshot.length === sources.length, 'wrong snapshot scope')
  const pins = []
  for (const [i, source] of sources.entries()) {
    const { ns, branch = 'main' } = typeof source === 'string' ? { ns: source } : source
    if (snapshot) check(snapshot[i]?.ns === ns && snapshot[i].branch === branch, 'wrong snapshot scope')
    pins.push(snapshot ? snapshot[i] : await openHead(files, { ns, branch }, stats))
  }
  check(new Set(pins.map(scope)).size === pins.length, 'duplicate source scope')
  return { pins, stats }
}

export async function backlinks(files, query, snapshot) {
  const { target, match = 'exact', sources, verb, maxBytes, coalesce, maxCoalescedBytes = 64 * 1024 } = query
  check(Number.isSafeInteger(maxCoalescedBytes) && maxCoalescedBytes > 0 && maxCoalescedBytes <= 256 * 1024, 'invalid coalescing limit')
  const { pins, stats } = await pinSources(files, sources, snapshot)
  const where = { dir: 'in' }
  if (verb !== undefined) where.verb = verb
  const result = await incoming(files, pins, ranges(files), { where, maxBytes, coalesce, maxCoalescedBytes }, matchTarget(target, match))
  Object.assign(result.stats, stats)
  return result
}

async function incoming(files, pins, read, query, url) {
  const { where = {}, columns, includeDeleted, maxBytes = 8 << 20 } = query
  for (const [field, value] of Object.entries(where)) {
    check(['id', 'dir', 'verb', 'ref', 'type'].includes(field) && typeof value === 'string', 'unsupported filter')
  }
  const head = files && pins.some(p => p.reverseEdges === 'global') && await files.get(rootKey)
  const root = head ? await head.json() : null
  const stats = { ...readStats(), reverseHeadBytes: head?.size ?? 0, pendingFiles: 0, indexedScopes: 0 }
  const latest = new Map(), indexed = new Set(), tail = []
  let desired
  for (const pin of pins) {
    const { compatible, pending } = uncovered(pin, root)
    if (compatible) indexed.add(scope(pin))
    for (const part of pending) {
      // Coverage is checked on the original pin. Hints never affect index publication.
      if (compatible && part.hint && url?.exactHref && where.verb !== undefined) {
        desired ??= await fingerprint(url.exactHref, where.verb)
        if (!await mayContain(part, desired)) continue
      }
      tail.push({ pin, part })
    }
  }
  stats.indexedScopes = indexed.size
  const host = url?.host ?? (where.id !== undefined ? address(where.id) : undefined)
  const coalesce = Boolean(url) && query.coalesce === true
  const readEdges = (part, predicates) =>
    readSegment(part, read, stats, maxBytes, predicates, undefined, coalesce, query.maxCoalescedBytes)
  if (indexed.size) {
    const partitions = host === undefined ? Object.values(root.parts) : [root.parts[bucket(host, root.buckets)]].filter(Boolean)
    const predicates = Object.fromEntries(Object.entries(where).map(([k, v]) => [k, { $eq: v }]))
    if (host !== undefined) predicates.host = { $eq: host }
    for (const partition of partitions) for (const part of segments(partition)) {
      for (const row of await readEdges(part, predicates)) {
        if (indexed.has(scope(row)) && (!url || url.test(row.id))) keep(latest, row)
      }
    }
  }
  const outgoing = { dir: { $eq: 'out' } }
  for (const k of ['id', 'verb', 'ref', 'type']) if (where[k] !== undefined) {
    outgoing[k === 'id' ? 'ref' : k === 'ref' ? 'id' : k] = { $eq: where[k] }
  }
  for (const { pin, part } of tail) {
    stats.pendingFiles++
    for (const row of await readEdges(part, outgoing)) {
      check(scope(pin) === scope(row), 'wrong edge scope')
      if (!url || url.test(row.ref)) keep(latest, invert(row))
    }
  }
  const rows = []
  for (const { host: _, ...row } of latest.values()) {
    if (!includeDeleted && row.deleted) continue
    rows.push(project(row, columns))
  }
  return { rows, stats }
}

// Pinned queries never consult the moving head, including for local exports.
export async function querySnapshot(query, { files, getHead = key => files.get(key), read = ranges(files) }) {
  const { ns, branch = 'main', snapshot } = query
  const root = snapshot == null ? await getHead(await headKey(ns, branch)) : null
  check(snapshot != null || root, 'no published namespace')
  const result = await queryPin(files, snapshot ?? await root.json(), read, query)
  result.stats.headBytes = root?.size ?? 0
  return result
}

async function queryPin(files, pin, read, query) {
  const { table, where = {}, branch = 'main' } = query
  check(pin.ns === query.ns && pin.branch === branch, 'wrong namespace or branch')
  if (table !== 'rels' || (pin.reverseEdges ?? 'local') === 'local' || where.dir === 'out') {
    return select(pin, read, query)
  }
  const result = await incoming(files, [pin], read, query)
  if (where.dir !== undefined) {
    check(where.dir === 'in', 'unsupported direction')
    return result
  }
  const forward = await select(pin, read, { ...query, where: { ...where, dir: 'out' },
    maxBytes: (query.maxBytes ?? 8 << 20) - result.stats.bytes })
  for (const field of Object.keys(forward.stats)) result.stats[field] += forward.stats[field]
  check(result.stats.ranges <= 256 && forward.rows.length + result.rows.length <= limit, 'combined read budget exceeded')
  result.rows.push(...forward.rows)
  return result
}
