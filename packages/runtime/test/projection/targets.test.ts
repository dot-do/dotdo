import assert from 'node:assert/strict'
import test from 'node:test'
import { matchTarget, urlTarget } from '../../src/projection/targets.ts'

test('the three URL match modes keep DNS, segments and escapes distinct', () => {
  const exact = matchTarget('schema.org.ai/Dataset?q=v#item')
  assert(exact.test('https://SCHEMA.ORG.AI:443/Dataset?q=v#item'))
  assert(!exact.test('http://schema.org.ai/Dataset?q=v#item'))
  assert(!exact.test('schema.org.ai/Dataset?q=v'))
  assert(!exact.test('schema.org.ai/Dataset/?q=v#item'))
  const base = matchTarget('github.com/vercel/next.js/?v=2#readme', 'base')
  assert(base.test('github.com/vercel/next.js'))
  assert(base.test('http://github.com/vercel/next.js/issues/1#x'))
  for (const value of ['next.js-old', 'Next.js', 'next.js%2Fissues', 'next.js/../other'])
    assert(!base.test('github.com/vercel/' + value))
  const domain = matchTarget('github.com', 'domain')
  assert(domain.test('http://github.com:80/other?q=1'))
  for (const value of ['github.com.evil.test', 'fakegithub.com', 'api.github.com', 'github.com:8443',
    'https://github.com@evil.test', 'evil.test/?next=github.com', '//github.com'])
    assert(!domain.test(value))
  assert(matchTarget('note:42').test('note:42'))
  assert.throws(() => matchTarget('note:42', 'domain'), /target/)
})

test('reject URL authority repair and ambiguous host aliases', () => {
  assert.deepEqual(urlTarget('HTTP://Bücher.example:8080/A//b%2Fc?q=1#frag'), {
    host: 'xn--bcher-kva.example:8080', path: '/A//b%2Fc',
    href: 'http://xn--bcher-kva.example:8080/A//b%2Fc?q=1#frag',
  })
  for (const value of [null, 1, {}, '', 'p001', '/a/b.c', 'schema:Dataset', '127.0.0.1',
    'ftp://github.com', 'data:text/plain,github.com', 'https:github.com', 'javascript://github.com',
    'https:///github.com', '//github.com/path', 'https://user:pass@github.com', 'https://@github.com',
    'mail@example.org', 'a..example', 'bad-.example', 'a.example:99999', 'github.com:owner/repo',
    'github.com\\evil', 'a.exa\nmple', ' https://example.org', 'https://%67ithub.com']) {
    assert.equal(urlTarget(value), null, String(value))
  }
})
