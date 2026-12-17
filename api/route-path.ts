import { getPattern, splitRoutingPath } from 'hono/utils/url'

// Use Hono's own segment boundaries, including constraints with slashes or braces.
export function parseRoutePath(route: string) {
  const names = new Set<string>()
  const segments = splitRoutingPath(route).map(segment => {
    const pattern = getPattern(segment)
    if (!pattern || pattern === '*') return segment
    const name = pattern[1].replace(/\?$/, '')
    names.add(name)
    return '{' + name + '}'
  })
  const path = (route.startsWith('/') ? '/' : '') + segments.join('/')
  return { path, names }
}
