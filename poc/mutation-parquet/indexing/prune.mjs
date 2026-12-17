// Private trusted pins only. This optional hint is never an authorization decision.
import { digest } from '../shared.mjs'
import { urlTarget } from '../targets.mjs'

const pair = (href, verb) => JSON.stringify([href, verb])
const prefix = async key => (await digest(key)).slice(0, 8)
export const fingerprint = (href, verb) => prefix(pair(href, verb))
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
    keys.add(pair(key.href, row.verb))
    if (keys.size > 64) return file
  }
  const list = (await Promise.all([...keys].map(prefix))).sort().join('')
  return { ...file, hint: [1, list, await seal(file, list)] }
}

export async function mayContain(file, desired) {
  if (!Array.isArray(file.hint)) return true
  const [version, list, tag] = file.hint
  if (version !== 1 || typeof list !== 'string' || !/^(?:[a-f0-9]{8}){0,64}$/.test(list) ||
    await seal(file, list) !== tag) return true
  for (let i = 0; i < list.length; i += 8) if (list.slice(i, i + 8) === desired) return true
  return false
}
