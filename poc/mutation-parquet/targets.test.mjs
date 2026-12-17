import assert from 'node:assert/strict'
import test from 'node:test'
import { matchTarget, urlTarget } from './targets.mjs'

test('canonical URLs keep path case, escapes and nondefault ports', () => {
  assert.deepEqual(urlTarget('GitHub.COM:443/vercel/next.js'), {
    host: 'github.com', path: '/vercel/next.js', href: 'https://github.com/vercel/next.js',
  })
  assert.deepEqual(urlTarget('HTTP://Bücher.example:8080/A//b%2Fc?q=1#frag'), {
    host: 'xn--bcher-kva.example:8080', path: '/A//b%2Fc',
    href: 'http://xn--bcher-kva.example:8080/A//b%2Fc?q=1#frag',
  })
  assert.equal(urlTarget('https://[::1]:8080').host, '[::1]:8080')
  assert.equal(urlTarget('http://localhost').path, '/')
})

test('reject opaque IDs, malformed hosts, other schemes and ambiguous authorities', () => {
  for (const value of [null, 1, {}, '', 'p001', '/a/b.c', 'schema:Dataset', '127.0.0.1',
    'ftp://github.com', 'data:text/plain,github.com', 'https:github.com', 'javascript://github.com',
    'https:///github.com', '//github.com/path', 'https://user:pass@github.com', 'https://@github.com',
    'mail@example.org', 'a..example', 'bad-.example', 'a.example:99999', 'github.com:owner/repo',
    'github.com\\evil', 'a.exa\nmple', ' https://example.org', 'https://%67ithub.com']) {
    assert.equal(urlTarget(value), null, String(value))
  }
  assert.throws(() => matchTarget('bad'), /target/)
  assert.throws(() => matchTarget('example.org', 'prefix'), /mode/)
})

test('exact includes query, fragment and scheme', () => {
  const { host, test: matches } = matchTarget('schema.org.ai/Dataset?q=v#item')
  assert.equal(host, 'schema.org.ai')
  assert(matches('https://SCHEMA.ORG.AI:443/Dataset?q=v#item'))
  assert(!matches('http://schema.org.ai/Dataset?q=v#item'))
  assert(!matches('schema.org.ai/Dataset?q=v'))
  assert(!matches('schema.org.ai/Dataset/?q=v#item'))
})

test('base compares whole segments and ignores query and fragment', () => {
  const { test: matches } = matchTarget('github.com/vercel/next.js/?v=2#readme', 'base')
  assert(matches('github.com/vercel/next.js'))
  assert(matches('http://github.com/vercel/next.js/issues/1#x'))
  for (const value of ['next.js-old', 'Next.js', 'next.js%2Fissues', 'next.js/../other'])
    assert(!matches('github.com/vercel/' + value))
  assert(matchTarget('github.com', 'base').test('github.com/vercel/next.js'))
})

test('domain compares exactly the host, including the port', () => {
  const { test: matches } = matchTarget('github.com/vercel/next.js', 'domain')
  assert(matches('http://github.com:80/other?q=1'))
  for (const value of ['github.com.evil.test', 'fakegithub.com', 'api.github.com', 'github.com:8443',
    'https://github.com@evil.test', 'evil.test/?next=github.com', '//github.com', null])
    assert(!matches(value))
})
