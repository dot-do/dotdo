const encoder = new TextEncoder()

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
