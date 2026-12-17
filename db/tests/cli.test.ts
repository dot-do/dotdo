import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { getContext, main, parseArgs, registry, resetContext } from '../cli/index'

it('advertises only implemented commands and never reports simulated persistence', async () => {
  for (const command of ['create', 'update', 'delete', 'get', 'query', 'export', 'push', 'pull', 'sync']) {
    expect(registry.has(command)).toBe(false)
    expect(await main([command])).toBe(1)
  }
  expect(await main(['import', 'Contact', 'contacts.json'])).toBe(1)
})

it('initializes a local schema, generates deterministic types and previews imports', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'db-cli-'))
  const dbPath = join(directory, '.db')
  try {
    expect(await main(['init', directory])).toBe(0)
    writeFileSync(join(dbPath, 'index.ts'), "export const Schema = { Contact: { name: 'string',\n  nested: {} } } as const")
    const context = getContext({ dbPath })
    expect(await context.getTypes()).toEqual(['Contact'])
    expect((await context.loadSchema()).schema.Contact).toEqual({ name: 'string' })
    expect(await main(['schema', 'show'])).toBe(0)
    expect(await main(['schema', 'validate'])).toBe(0)
    expect(await main(['schema', 'diff'])).toBe(1)
    expect(await main(['generate'])).toBe(0)
    const types = () => readFileSync(join(dbPath, 'types.ts'), 'utf8')
    const first = types()
    expect(first).toContain('interface Contact extends BaseEntity')
    expect(await main(['gen'])).toBe(0)
    expect(types()).toEqual(first)
    const contacts = join(directory, 'contacts.json')
    writeFileSync(contacts, '[{"name":"Ada"}]')
    expect(await main(['import', 'Contact', contacts, '--dry-run'])).toBe(0)
  } finally {
    resetContext()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps boolean flags separate from positional arguments and rejects ambiguous force options', () => {
  expect(parseArgs(['init', '--force', 'fixtures']).args).toEqual(['fixtures'])
  expect(parseArgs(['import', '--dry-run', 'Contact', 'contacts.json']).args).toEqual(['Contact', 'contacts.json'])
  expect(() => parseArgs(['init', '--force=false'])).toThrow()
})
