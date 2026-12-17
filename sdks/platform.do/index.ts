/**
 * platform.do - Platform SDK with typed $ context
 *
 * This package provides a typed $ proxy for accessing platform services:
 * - $.Functions - Serverless function management
 * - $.Workflows - Durable workflow execution
 * - $.Agents - AI agent invocation
 * - $.Database - SQL database operations
 *
 * It also re-exports all functionality from sdk.do for convenience.
 *
 * @module platform.do
 *
 * @example
 * ```typescript
 * import { $, createClient } from 'platform.do'
 *
 * // Access platform services via typed $
 * const fn = await $.Functions.create({ name: 'hello' })
 * const result = await $.Functions.invoke('hello', { name: 'World' })
 *
 * // Or create your own client
 * const client = createClient({ url: 'https://custom.api.do' })
 * ```
 */

// Re-export everything from sdk.do
export * from 'sdk.do'

// Export platform-specific types
export type {
  PlatformContext,
  FunctionsService,
  WorkflowsService,
  AgentsService,
  DatabaseService,
  FunctionDef,
  Function,
  WorkflowDef,
  WorkflowStep,
  Workflow,
  WorkflowRun,
  AgentDef,
  Agent,
  QueryResult,
  ExecuteResult,
} from './types'

import { createClient } from 'sdk.do'
import type { PlatformContext } from './types'

const client = createClient<PlatformContext>({ url: 'https://apis.do' })
const { Functions, Workflows, Agents, Database } = client

/**
 * The typed $ platform context for accessing platform services.
 *
 * @example
 * ```typescript
 * import { $ } from 'platform.do'
 *
 * // Functions
 * const fn = await $.Functions.create({ name: 'hello', code: '...' })
 * const result = await $.Functions.invoke('hello', { name: 'World' })
 *
 * // Workflows
 * const wf = await $.Workflows.create({ name: 'onboarding' })
 * const run = await $.Workflows.run('onboarding', { userId: '123' })
 *
 * // Agents
 * const agent = await $.Agents.create({ name: 'assistant' })
 * const response = await $.Agents.invoke('assistant', 'Hello!')
 *
 * // Database
 * const { rows } = await $.Database.query('SELECT * FROM users')
 * ```
 */
// Own properties enumerate the four public services. Forward dynamic paths to RPC.
export const $: PlatformContext = new Proxy({ Functions, Workflows, Agents, Database }, {
  get: (services, key) => Reflect.get(key in services ? services : client, key),
})
