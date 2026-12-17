/** Read Durable Object bindings from a local Wrangler configuration. */
import { parse as parseToml } from 'smol-toml'
import { parse as parseJson, type ParseError } from 'jsonc-parser'
import { existsSync, readFileSync } from 'node:fs'

export const name = 'do-list'
export const description = 'List Durable Objects'

export interface DoListOptions {
  /** Filter by namespace */
  namespace?: string
  /** Output as JSON for scripting */
  json?: boolean
  /** Path to wrangler config */
  config?: string
  /** Enable verbose output */
  verbose?: boolean
}

export interface DurableObjectNamespace {
  id: string
  name: string
  className: string
  scriptName?: string | undefined
}

export interface DurableObjectInfo {
  id: string
  name?: string
  namespace: string
  hasStorage: boolean
}

export function readBindings({ config, namespace }: DoListOptions): DurableObjectNamespace[] {
  const path = config ?? ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'].find(file => existsSync(file))
  if (!path) return []
  const source = readFileSync(path, 'utf8')
  const errors: ParseError[] = []
  const parsed = path.endsWith('.toml') ? parseToml(source) : parseJson(source, errors, { allowTrailingComma: true })
  if (errors.length) throw new Error('Invalid Wrangler configuration in ' + path)
  const bindings: { name: string; class_name: string; script_name?: string }[] = parsed?.durable_objects?.bindings ?? []
  return bindings.filter(b => !namespace || b.name === namespace || b.class_name === namespace)
    .map(b => ({ id: 'binding:' + b.name, name: b.name, className: b.class_name, scriptName: b.script_name }))
}

/**
 * Format namespaces as a table
 */
function formatTable(namespaces: DurableObjectNamespace[]): string {
  if (namespaces.length === 0) {
    return 'No Durable Object bindings found in configuration.'
  }

  // Calculate column widths
  const nameWidth = Math.max(
    'BINDING'.length,
    ...namespaces.map((n) => n.name.length)
  )
  const classWidth = Math.max(
    'CLASS'.length,
    ...namespaces.map((n) => n.className.length)
  )
  const scriptWidth = Math.max(
    'SCRIPT'.length,
    ...namespaces.map((n) => (n.scriptName || 'local').length)
  )

  // Build table
  const lines: string[] = []

  // Header
  lines.push(
    `  ${'BINDING'.padEnd(nameWidth)}  ${'CLASS'.padEnd(classWidth)}  ${'SCRIPT'.padEnd(scriptWidth)}`
  )
  lines.push(`  ${'-'.repeat(nameWidth)}  ${'-'.repeat(classWidth)}  ${'-'.repeat(scriptWidth)}`)

  // Rows
  for (const ns of namespaces) {
    lines.push(
      `  ${ns.name.padEnd(nameWidth)}  ${ns.className.padEnd(classWidth)}  ${(ns.scriptName || 'local').padEnd(scriptWidth)}`
    )
  }

  return lines.join('\n')
}

/**
 * Main do list command function
 */
export async function doList(options: DoListOptions = {}): Promise<DurableObjectNamespace[]> {
  const { json } = options
  const filtered = readBindings(options)

  // Output
  if (json) {
    console.log(JSON.stringify(filtered))
  } else {
    console.log('')
    console.log('  \x1b[36mDurable Object Bindings\x1b[0m')
    console.log('')
    console.log(formatTable(filtered))
    console.log('')
  }

  return filtered
}

/**
 * CLI command handler
 */
export function doListCommand(options: DoListOptions = {}): Promise<DurableObjectNamespace[]> {
  return doList(options)
}
