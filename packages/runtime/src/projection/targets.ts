// Parsing only. A target never grants permission to read a source.
export function urlTarget(value: unknown) {
  if (typeof value !== 'string' || /[\s\\\x00-\x1f\x7f]/u.test(value)) return null
  const rest = value.replace(/^https?:\/\//i, '')
  const bare = rest === value
  const authority = rest.split(/[/?#]/, 1)[0]
  // Reject userinfo, escaped hosts and empty authorities before URL repairs them.
  if (!authority || /[@%]|:$/.test(authority)) return null
  let url: URL
  try {
    url = new URL(bare ? 'https://' + value : value)
  } catch {
    return null
  }
  const name = url.hostname.replace(/\.$/, '')
  if (bare && (!name.includes('.') || /^[\d.]+$/.test(name))) return null
  if (!name.startsWith('[')) {
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
    if (name.length > 253 || !name.split('.').every(part => label.test(part))) return null
  }
  return { host: url.host, path: url.pathname, href: url.href }
}

export type Match = 'exact' | 'base' | 'domain'

// Exact also supports opaque IDs. Base and domain require an HTTP(S) URL or
// bare DNS name and compare the exact host, including any non-default port.
export function matchTarget(target: string, match: Match = 'exact') {
  if (!['exact', 'base', 'domain'].includes(match)) throw Error('invalid target match mode')
  if (typeof target !== 'string' || !target) throw Error('invalid target')
  const key = urlTarget(target)
  if (!key) {
    if (match !== 'exact') throw Error('invalid URL target')
    return { host: target, test: (value: string) => value === target }
  }
  const base = key.path.replace(/\/$/, '')
  return {
    host: key.host,
    test(value: string) {
      const candidate = urlTarget(value)
      if (!candidate || candidate.host !== key.host) return false
      if (match === 'domain') return true
      if (match === 'exact') return candidate.href === key.href
      return candidate.path === base || candidate.path.startsWith(base + '/')
    },
  }
}
