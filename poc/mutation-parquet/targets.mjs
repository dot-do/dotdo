// Parse references only. No network, base URL resolution or public-suffix guessing.
// Bare dotted DNS names imply HTTPS. Explicit HTTP(S) may also use local hosts or IPs.
export function urlTarget(value) {
  if (typeof value !== 'string' || /[\s\\\x00-\x1f\x7f]/u.test(value)) return null
  const rest = value.replace(/^https?:\/\//i, '')
  const bare = rest === value
  const authority = rest.split(/[/?#]/, 1)[0]
  // Reject empty authorities (including //host), userinfo and escaped host aliases
  // before URL can repair slashes, discard empty credentials or decode host bytes.
  if (!authority || /[@%]|:$/.test(authority)) return null
  let url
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

// Exact includes scheme, query and fragment. Domain and base compare URL.host
// (including a nondefault port) across HTTP(S), without subdomain expansion.
// Only base treats one trailing slash as optional. Preserve case and encoded slashes.
export function matchTarget(target, match = 'exact') {
  const key = urlTarget(target)
  if (!key) throw Error('invalid URL target')
  if (!['exact', 'base', 'domain'].includes(match)) throw Error('invalid URL match mode')
  const base = key.path.replace(/\/$/, '')
  return {
    host: key.host,
    exactHref: match === 'exact' ? key.href : undefined,
    test(value) {
      const candidate = urlTarget(value)
      if (!candidate || candidate.host !== key.host) return false
      if (match === 'domain') return true
      if (match === 'exact') return candidate.href === key.href
      return candidate.path === base || candidate.path.startsWith(base + '/')
    },
  }
}
