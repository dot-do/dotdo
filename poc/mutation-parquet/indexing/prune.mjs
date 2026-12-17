// Private trusted pins only. This optional hint is never an authorization decision.
import { backlinks } from '../reverse.mjs'
import { digest } from '../shared.mjs'
import { urlTarget } from '../targets.mjs'

const rootKey = 'reverse/current.json'
const hash = async (href, verb) => (await digest(JSON.stringify([href, verb]))).slice(0, 8)
const seal = (file, fingerprints) => digest(JSON.stringify([1, file.name, file.rows, fingerprints]))

// Called by the trusted writer on exactly the rows sent to encode(), including removals.
// Sparse files alone get hints. Emit no hint rather than truncating a list.
export async function annotate(file, rows) {
  if (rows.length !== file.rows) throw Error('wrong batch')
  const keys = new Set()
  for (const row of rows) {
    if (row.dir !== 'out') continue
    const key = urlTarget(row.ref)
    if (!key) continue
    keys.add(await hash(key.href, row.verb))
    if (keys.size > 64) return file
  }
  const list = [...keys].sort().join('')
  return { ...file, hint: [1, list, await seal(file, list)] }
}

async function maybe(file, desired) {
  if (!Array.isArray(file.hint)) return true
  const [version, list, tag] = file.hint
  if (version !== 1 || typeof list !== 'string' || !/^(?:[a-f0-9]{8}){0,64}$/.test(list) ||
    await seal(file, list) !== tag) return true
  for (let i = 0; i < list.length; i += 8) if (list.slice(i, i + 8) === desired) return true
  return false
}

// Keep coverage checks and row reconciliation in the existing reader. Pin the same root
// across planning and execution. Never modify a published pin or use this plan for sync.
export async function filteredBacklinks(files, query, pins) {
  const target = urlTarget(query.target)
  if (!target || (query.match ?? 'exact') !== 'exact' || typeof query.verb !== 'string' ||
      !pins.some(p => p.reverseEdges === 'global')) return backlinks(files, query, pins)
  const root = await files.get(rootKey)
  const index = root ? await root.json() : null
  const sameRoot = { get: (name, options) => name === rootKey
    ? root && { size: root.size, json: async () => index }
    : files.get(name, options) }
  const desired = await hash(target.href, query.verb)
  const planned = await Promise.all(pins.map(async p => {
    const scope = JSON.stringify([p.ns, p.branch])
    const covered = p.reverseEdges === 'global' && index?.coverage[scope]
    if (!covered || !Object.keys(covered).every(i => Object.hasOwn(p.rels, i))) return p
    const rels = {}
    for (const [i, part] of Object.entries(p.rels)) {
      const runs = [part, ...(part.deltas ?? [])]
      const names = covered[i] ?? []
      if (!names.every((name, j) => runs[j]?.name === name)) return p
      const deltas = []
      for (let j = 1; j < runs.length; j++) {
        if (j < names.length || await maybe(runs[j], desired)) deltas.push(runs[j])
      }
      rels[i] = { ...part, deltas }
    }
    return { ...p, rels }
  }))
  return backlinks(sameRoot, query, planned)
}
