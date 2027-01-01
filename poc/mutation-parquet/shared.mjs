const encoder = new TextEncoder()

// A published partition must fit the same row limit as a single read.
export const MAX_ROWS = 16_384
export const MAX_RANGES = 256
export const DEFAULT_READ_BYTES = 8 << 20

export const utf8Size = text => encoder.encode(text).byteLength
export const outgoingKey = ({ id, verb, ref }) => JSON.stringify([id, verb, ref])

// Let all in-flight writes finish before unlocking a writer or cleaning up a trial.
export async function finishAll(tasks) {
  const outcomes = await Promise.allSettled(tasks)
  return outcomes.map(outcome => {
    if (outcome.status === 'rejected') throw outcome.reason
    return outcome.value
  })
}

export async function digest(value) {
  const bytes = typeof value === 'string' ? encoder.encode(value) : value
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
}

export const headKey = async (ns, branch) => 'heads/' + await digest(JSON.stringify([ns, branch])) + '.json'

// A mutable pointer may only replace the version the publisher read.
export async function publishHead(files, key, previous, value, conflict) {
  const onlyIf = previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: '*' }
  const stored = await files.put(key, JSON.stringify(value), { onlyIf })
  check(stored, conflict)
  return stored
}

// Hash routing only. Namespace identity is always checked separately.
export function bucket(key, count) {
  let hash = 2166136261
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
  return (hash >>> 0) % count
}

export function check(condition, message) {
  if (!condition) throw new Error(message)
}
