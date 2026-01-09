import type { RpcPromise } from 'capnweb'

// ============================================================================
// VISIBILITY - Access control for Things
// ============================================================================

export type Visibility = 'public' | 'unlisted' | 'org' | 'user'

export interface Actor {
  userId?: string
  orgId?: string
}

// ============================================================================
// THING - Base entity type (fully qualified URL identity)
// ============================================================================

export interface ThingData {
  // Fully qualified URLs for unambiguous identity
  $id: string // URL: 'https://startups.studio/headless.ly'
  $type: string // URL: 'https://startups.studio/Startup' (Noun URL)

  // Core fields
  name?: string
  data?: Record<string, unknown>
  meta?: Record<string, unknown>
  visibility?: Visibility

  // Version for append-only/CRDTs
  $version?: number

  // Git provenance (when synced from git)
  $source?: {
    repo: string // 'https://github.com/drivly/startups.studio'
    path: string // 'content/blog/hello-world.mdx' (relative to binding path)
    branch: string // 'main', 'feature/dark-mode'
    commit: string // SHA of the commit this version is from
  }

  // Timestamps
  createdAt: Date
  updatedAt: Date
  deletedAt?: Date
}

// Parsed from $id for convenience (computed, not stored)
export interface ThingIdentity {
  url: URL // Parsed URL object
  ns: string // Namespace/DO: 'https://startups.studio'
  path: string // Path after ns: 'headless.ly'
}

export interface Thing extends ThingData {
  // ═══════════════════════════════════════════════════════════════════════════
  // IDENTITY (computed from $id)
  // ═══════════════════════════════════════════════════════════════════════════

  readonly identity: ThingIdentity

  // A Thing that IS a DO has $id matching its namespace
  readonly isDO: boolean

  // ═══════════════════════════════════════════════════════════════════════════
  // RELATIONSHIPS (merged from relationships table)
  // ═══════════════════════════════════════════════════════════════════════════

  // Outbound edges by verb (camelCase)
  // e.g., { manages: { $type: 'https://schema.org/Person', $id: '...', name: 'John' } }
  relationships: Record<string, Thing | Thing[]>

  // Inbound edges by reverse verb
  // e.g., { managedBy: { $type: 'https://startups.studio/Business', $id: '...', name: 'Acme' } }
  references: Record<string, Thing | Thing[]>

  // ═══════════════════════════════════════════════════════════════════════════
  // OPERATIONS
  // ═══════════════════════════════════════════════════════════════════════════

  // Update this Thing
  update(data: Partial<ThingData>): RpcPromise<Thing>

  // Delete this Thing
  delete(): RpcPromise<void>

  // Promote this Thing to its own DO (becomes a namespace)
  promote(): RpcPromise<ThingDO>

  // Create a relationship to another Thing/URL
  relate(verb: string, to: string | Thing): RpcPromise<void>

  // Remove a relationship
  unrelate(verb: string, to: string | Thing): RpcPromise<void>
}

// ============================================================================
// THING COLLECTION - Generic interface for Things collections
//
// This interface is defined here to break circular dependencies.
// The full Things<T> type in Things.ts extends this interface.
// ============================================================================

/**
 * ThingCollection - Generic collection interface for Things
 *
 * This is a minimal interface for type-safe collection access from ThingDO.
 * The full Things<T> implementation provides additional functionality.
 */
export interface ThingCollection<T extends Thing = Thing> {
  // Basic CRUD operations
  get(id: string): Promise<T | null>
  list(): Promise<T[]>
  create(id: string, data?: Partial<ThingData>): Promise<T>
  update(id: string, data: Partial<ThingData>): Promise<T | null>
  delete(id: string): Promise<void>

  // Query capabilities (optional - may not be available in all implementations)
  find?(query: Record<string, unknown>): Promise<T[]>
  count?(): Promise<number>
}

// ============================================================================
// THING DO - A Thing that has been promoted to its own Durable Object
// ============================================================================

export interface ThingDO extends Thing {
  // This Thing IS a DO (namespace)
  readonly isDO: true

  // Can contain its own Things collections (generic type, concrete impl in Things.ts)
  collection<T extends Thing = Thing>(noun: string): ThingCollection<T>

  // Git binding (when linked to a repository)
  $git?: {
    repo: string // 'https://github.com/drivly/startups.studio'
    path: string // '' for root, 'packages/core' for monorepo
    branch: string // Current branch context
    commit: string // Current synced commit
    syncMode: 'pull' | 'push' | 'mirror'
    lastSyncAt: Date
  }

  // Parent DO relationship (for hierarchical DOs)
  $parent?: ThingDO

  // Child DOs (branches, shards, etc.)
  $children?: ThingDO[]
}

// ═══════════════════════════════════════════════════════════════════════════
// URL PARSING UTILITIES
// ═══════════════════════════════════════════════════════════════════════════

export function parseThingId($id: string): ThingIdentity {
  // $id is a fully qualified URL
  // Examples:
  //   'https://startups.studio/headless.ly'
  //   'https://headless.ly/App/main'
  //   'https://startups.studio/Startup' (a Noun/type itself)

  const url = new URL($id)
  const ns = `${url.protocol}//${url.host}`
  const path = url.pathname.slice(1) // Remove leading /

  return { url, ns, path }
}

export function buildThingId(ns: string, path: string): string {
  // ns: 'https://startups.studio'
  // path: 'headless.ly'
  // → 'https://startups.studio/headless.ly'
  return `${ns}/${path}`
}

export function isThingADO(thing: Thing): boolean {
  // A Thing is a DO when its $id IS the namespace (no path)
  const { path } = parseThingId(thing.$id)
  return path === '' || thing.$id === thing.identity.ns
}

// ═══════════════════════════════════════════════════════════════════════════
// VISIBILITY HELPERS
// ═══════════════════════════════════════════════════════════════════════════

export function isPublic(thing: ThingData): boolean {
  return thing.visibility === 'public'
}

export function isUnlisted(thing: ThingData): boolean {
  return thing.visibility === 'unlisted'
}

export function isOrgVisible(thing: ThingData): boolean {
  return thing.visibility === 'org'
}

export function isUserOnly(thing: ThingData): boolean {
  return thing.visibility === 'user' || thing.visibility === undefined
}

export function canView(thing: ThingData, actor: Actor): boolean {
  // Public and unlisted things are viewable by anyone
  if (thing.visibility === 'public' || thing.visibility === 'unlisted') {
    return true
  }

  // Org visibility requires matching orgId
  if (thing.visibility === 'org') {
    const thingOrgId = thing.meta?.orgId as string | undefined
    return !!actor.orgId && actor.orgId === thingOrgId
  }

  // User visibility (or undefined = default private) requires matching ownerId
  const thingOwnerId = thing.meta?.ownerId as string | undefined
  return !!actor.userId && actor.userId === thingOwnerId
}
