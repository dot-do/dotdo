import { check } from '../shared.mjs'

export const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const isLabel = value => typeof value === 'string' && value.length > 0 &&
  value.length <= 2048 && value.isWellFormed() && !value.includes('\0')

export function checkExpected(expected) {
  check(expected === null || isDigest(expected), 'Expected prior digest or null')
}

// The order of these six fields determines the snapshot blob's Git ID.
export function pointer({ version, ns, branch, commit, parents, tree }) {
  check(version === 1 && isLabel(ns) && isLabel(branch) && isDigest(commit) && isDigest(tree), 'Invalid pointer')
  check(Array.isArray(parents) && parents.length <= 2, 'Invalid parents')
  const ordered = [...parents]
  check(ordered.every(isDigest) && new Set(ordered).size === ordered.length && !ordered.includes(commit), 'Invalid parents')
  return { version, ns, branch, commit, parents: ordered, tree }
}
