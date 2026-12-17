import { expect, it } from 'vitest'
import { load } from 'js-yaml'
import { Hono } from 'hono'
import { generateOpenAPI, specToYAML } from '../openapi'

// Round-trip both keys and values. YAML permits more than one valid quoting style.
it.each([
  '@dotdo/api',
  'Use `await ai` and "quotes" with \\backslashes',
  'Multiple paragraphs.\n\n  With indentation.\n  And a trailing newline.\n',
  'Special chars: * & ! | > { } [ ] % @ ` # : -',
  'yes', 'no', 'true', 'false', 'on', 'off', 'null', '2026-10-31',
  '123', '1.0', '1e10', '0x1F', '',
  '- List of users', '? Question', ': Mapping', '& Anchor', '* Alias', '! Tag'
])('preserves %j in YAML', value => {
  const spec = generateOpenAPI({
    app: new Hono(),
    info: { title: '@dotdo/api', version: '1.0', description: value },
    tags: [{ name: value, description: value }],
    operations: { 'GET /users/:id': { responses: { '200': { schema: 'User' } } } }
  })
  spec.components.schemas = {
    User: { type: 'object', properties: { [value]: { type: 'string', default: value } } }
  }
  expect(load(specToYAML(spec))).toStrictEqual(spec)
})
