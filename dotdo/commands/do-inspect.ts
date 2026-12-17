/** A local binding identifies a class. It cannot establish whether an instance exists. */
import { readBindings } from './do-list.js'

export const name = 'do-inspect'
export const description = 'Inspect a Durable Object'

export interface DoInspectOptions {
  /** Durable Object ID to inspect */
  id: string
  /** Namespace/binding name */
  namespace?: string
  /** Path to wrangler config */
  config?: string
  /** Output as JSON for scripting */
  json?: boolean
  /** Show storage contents */
  storage?: boolean
  /** Enable verbose output */
  verbose?: boolean
}

export interface DoInspectResult {
  id: string
  namespace?: string | undefined
  exists: boolean | null
  storage?: {
    keys: string[]
    size: number
    entries?: Record<string, unknown>
  } | undefined
  alarm?: {
    scheduled: string | null
  } | undefined
  websockets?: {
    count: number
  } | undefined
  metadata?: Record<string, unknown> | undefined
}

export async function doInspect(options: DoInspectOptions): Promise<DoInspectResult> {
  const { id, namespace, json } = options
  const bindings = readBindings(options)
  const result: DoInspectResult = { id, namespace, exists: null, metadata: { bindings } }
  if (json) {
    console.log(JSON.stringify(result))
  } else {
    console.log('Durable Object', id)
    for (const binding of bindings) console.log(binding.name, binding.className)
    console.log('Instance existence and storage are unknown from local configuration.')
  }
  return result
}

/**
 * CLI command handler
 */
export function doInspectCommand(id: string, options: Omit<DoInspectOptions, 'id'> = {}): Promise<DoInspectResult> {
  return doInspect({ id, ...options })
}
