import { check } from './shared.mjs'

export const defaultCompaction = Object.freeze({ maxDeltas: 4, compactRatio: 0.25 })
const defaults = { ...defaultCompaction, reverseEdges: 'local', reverseMinRows: 1 }
const reverse = { buckets: 4, ...defaultCompaction }

function record(value, label, shape) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'invalid ' + label)
  if (shape) for (const key of Object.keys(value)) check(Object.hasOwn(shape, key), 'unknown ' + label + ' option ' + key)
}

function compaction(options) {
  const { maxDeltas, compactRatio } = options
  check(Number.isInteger(maxDeltas) && maxDeltas >= 0 && maxDeltas <= 32, 'invalid maxDeltas')
  check(compactRatio > 0 && compactRatio <= 1 && Number.isFinite(compactRatio), 'invalid compactRatio')
  return options
}

function sourcePolicy(parent, override) {
  record(override, 'source', defaults)
  const merged = compaction({ ...parent, ...override })
  if (merged.reverseEdges === true) merged.reverseEdges = 'local'
  check(['local', 'global', false].includes(merged.reverseEdges), 'invalid reverseEdges')
  check(Number.isSafeInteger(merged.reverseMinRows) && merged.reverseMinRows >= 1, 'invalid reverseMinRows')
  return merged
}

export function normalizePolicy(config = {}) {
  record(config, 'policy', { defaults, namespaces: {}, reverse })
  const base = sourcePolicy(defaults, config.defaults ?? {})
  const ns = config.namespaces ?? {}
  record(ns, 'namespaces')
  const namespaces = Object.fromEntries(Object.entries(ns).map(([key, value]) => {
    check(key.length && !key.includes('\0'), 'invalid namespace')
    return [key, sourcePolicy(base, value)]
  }))
  record(config.reverse ?? {}, 'reverse', reverse)
  const index = compaction({ ...reverse, ...config.reverse })
  check(Number.isInteger(index.buckets) && index.buckets >= 1 && index.buckets <= 64, 'invalid reverse buckets')
  return { defaults: base, namespaces, reverse: index }
}

export function policyFor(policy, ns) {
  return Object.hasOwn(policy.namespaces, ns) ? policy.namespaces[ns] : policy.defaults
}
