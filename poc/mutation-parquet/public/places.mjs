import assert from 'node:assert/strict'
import { parquetReadObjects } from 'hyparquet'

export const scope = 'example.test/public'
const columns = ['ns', 'branch', 'id', 'type', 'deleted', 'data']

// Each partition is a base followed by its ordered deltas. Resolve replacements
// before filtering type or deletion so a withdrawal cannot expose an older row.
export async function publicPlaces(partitions, { pinned = false } = {}) {
  const seen = new Set()
  const places = []
  for (const runs of partitions) {
    const latest = new Map()
    for await (const file of runs) {
      const ids = new Set()
      for (const row of await parquetReadObjects({ file, columns })) {
        if (row.ns !== scope || row.branch !== 'main') {
          assert(!pinned, 'Wrong scope in public docs segment')
          continue
        }
        assert(!ids.has(row.id), 'Duplicate ID in docs segment')
        ids.add(row.id)
        latest.set(row.id, row)
      }
    }
    for (const { id, type, deleted, data } of latest.values()) {
      assert(!seen.has(id), 'Overlapping inputs. Supply only the compacted docs snapshot.')
      seen.add(id)
      if (type !== 'Place' || deleted !== 0) continue
      const { name } = JSON.parse(data)
      assert(typeof name === 'string', 'Expected a public Place name')
      places.push({ id, name })
    }
  }
  return places
}
