// lib/auth/jwt-storage-claims.ts

import { jwtVerify, createRemoteJWKSet, type JWTVerifyGetKey } from 'jose'
import { z } from 'zod'

// ============================================================================
// Error Codes
// ============================================================================

export const JwtErrorCode = {
  INVALID_FORMAT: 'JWT_INVALID_FORMAT',
  EXPIRED: 'JWT_EXPIRED',
  INVALID_SIGNATURE: 'JWT_INVALID_SIGNATURE',
  MISSING_ORG_ID: 'JWT_MISSING_ORG_ID',
  INVALID_CLAIMS: 'JWT_INVALID_CLAIMS',
  JWKS_FETCH_ERROR: 'JWT_JWKS_FETCH_ERROR',
} as const

export type JwtErrorCode = (typeof JwtErrorCode)[keyof typeof JwtErrorCode]

export class JwtStorageError extends Error {
  constructor(
    message: string,
    public readonly code: JwtErrorCode,
    public readonly details?: unknown
  ) {
    super(message)
    this.name = 'JwtStorageError'
  }
}

// ============================================================================
// Zod Schema for Claims Validation
// ============================================================================

export const StorageClaimsSchema = z.object({
  orgId: z.string().min(1),
  subject: z.string(),
  tenantId: z.string().optional(),
  bucket: z.string().optional(),
  pathPrefix: z.string().optional(),
  region: z.string().optional(),
})

export type StorageClaims = z.infer<typeof StorageClaimsSchema>

// Legacy interface export for backward compatibility
export interface StorageClaimsInterface {
  orgId: string
  subject: string
  tenantId?: string
  bucket?: string
  pathPrefix?: string
  region?: string
}

// ============================================================================
// JWKS Cache
// ============================================================================

const jwksCache = new Map<string, JWTVerifyGetKey>()

/**
 * Get or create a cached JWKS for the given domain.
 */
function getJWKS(domain: string): JWTVerifyGetKey {
  let jwks = jwksCache.get(domain)
  if (!jwks) {
    const jwksUrl = new URL('/.well-known/jwks.json', domain)
    jwks = createRemoteJWKSet(jwksUrl)
    jwksCache.set(domain, jwks)
  }
  return jwks
}

/**
 * Clear the JWKS cache. Useful for testing.
 */
export function clearJWKSCache(): void {
  jwksCache.clear()
}

// ============================================================================
// Claims Cache
// ============================================================================

interface CachedClaims {
  claims: StorageClaims
  expiresAt: number
}

const claimsCache = new Map<string, CachedClaims>()
const CLAIMS_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

/**
 * Simple hash function for JWT caching.
 * Uses the first 32 chars of the JWT signature for quick lookup.
 */
function hashJwt(jwt: string): string {
  const parts = jwt.split('.')
  if (parts.length !== 3) return jwt
  // Use signature portion for hash (unique per token)
  return parts[2]!.substring(0, 32)
}

/**
 * Clear the claims cache. Useful for testing.
 */
export function clearClaimsCache(): void {
  claimsCache.clear()
}

/**
 * Prune expired entries from the claims cache.
 */
export function pruneClaimsCache(): number {
  const now = Date.now()
  let removed = 0
  for (const [key, cached] of claimsCache) {
    if (now > cached.expiresAt) {
      claimsCache.delete(key)
      removed++
    }
  }
  return removed
}

// ============================================================================
// Verification Options
// ============================================================================

export interface ExtractOptions {
  /**
   * WorkOS AuthKit domain for JWKS verification.
   * e.g., 'https://auth.myapp.do'
   * When provided, JWT is verified against the domain's JWKS endpoint.
   */
  workosAuthDomain?: string

  /**
   * Expected issuer claim. Defaults to workosAuthDomain if provided.
   */
  issuer?: string

  /**
   * Whether to use caching. Defaults to true.
   */
  cache?: boolean
}

// ============================================================================
// Main Function - Secret-based verification (backward compatible)
// ============================================================================

export async function extractStorageClaims(
  jwt: string,
  secret: Uint8Array
): Promise<StorageClaims>

export async function extractStorageClaims(
  jwt: string,
  secret: Uint8Array,
  options: ExtractOptions
): Promise<StorageClaims>

export async function extractStorageClaims(
  jwt: string,
  secret: Uint8Array,
  options?: ExtractOptions
): Promise<StorageClaims> {
  // Validate JWT format
  if (!jwt || jwt.split('.').length !== 3) {
    throw new JwtStorageError('Invalid JWT', JwtErrorCode.INVALID_FORMAT)
  }

  const useCache = options?.cache !== false

  // Check cache
  if (useCache) {
    const cacheKey = hashJwt(jwt)
    const cached = claimsCache.get(cacheKey)
    if (cached && Date.now() < cached.expiresAt) {
      return cached.claims
    }
  }

  let payload: Record<string, unknown>
  try {
    const result = await jwtVerify(jwt, secret)
    payload = result.payload as Record<string, unknown>
  } catch (e: unknown) {
    const error = e as { code?: string }
    if (error?.code === 'ERR_JWT_EXPIRED') {
      throw new JwtStorageError('JWT expired', JwtErrorCode.EXPIRED)
    }
    throw new JwtStorageError('Invalid JWT', JwtErrorCode.INVALID_SIGNATURE)
  }

  const claims = extractClaimsFromPayload(payload)

  // Cache the result
  if (useCache) {
    const cacheKey = hashJwt(jwt)
    const exp = payload.exp as number | undefined
    const expiresAt = exp
      ? Math.min(exp * 1000, Date.now() + CLAIMS_CACHE_TTL_MS)
      : Date.now() + CLAIMS_CACHE_TTL_MS
    claimsCache.set(cacheKey, { claims, expiresAt })
  }

  return claims
}

// ============================================================================
// JWKS-based verification
// ============================================================================

/**
 * Extract storage claims from a JWT verified against WorkOS AuthKit JWKS.
 *
 * @param jwt - The JWT token string
 * @param workosAuthDomain - The WorkOS AuthKit custom domain (e.g., 'https://auth.myapp.do')
 * @param options - Additional options
 */
export async function extractStorageClaimsWithJWKS(
  jwt: string,
  workosAuthDomain: string,
  options?: Omit<ExtractOptions, 'workosAuthDomain'>
): Promise<StorageClaims> {
  // Validate JWT format
  if (!jwt || jwt.split('.').length !== 3) {
    throw new JwtStorageError('Invalid JWT', JwtErrorCode.INVALID_FORMAT)
  }

  const useCache = options?.cache !== false

  // Check cache
  if (useCache) {
    const cacheKey = hashJwt(jwt)
    const cached = claimsCache.get(cacheKey)
    if (cached && Date.now() < cached.expiresAt) {
      return cached.claims
    }
  }

  let payload: Record<string, unknown>
  try {
    const jwks = getJWKS(workosAuthDomain)
    const issuer = options?.issuer ?? workosAuthDomain
    const { payload: p } = await jwtVerify(jwt, jwks, {
      issuer,
    })
    payload = p as Record<string, unknown>
  } catch (e: unknown) {
    const error = e as { code?: string; message?: string }
    if (error?.code === 'ERR_JWT_EXPIRED') {
      throw new JwtStorageError('JWT expired', JwtErrorCode.EXPIRED)
    }
    if (error?.message?.includes('fetch')) {
      throw new JwtStorageError(
        'Failed to fetch JWKS',
        JwtErrorCode.JWKS_FETCH_ERROR,
        error
      )
    }
    throw new JwtStorageError('Invalid JWT', JwtErrorCode.INVALID_SIGNATURE)
  }

  const claims = extractClaimsFromPayload(payload)

  // Cache the result
  if (useCache) {
    const cacheKey = hashJwt(jwt)
    const exp = payload.exp as number | undefined
    const expiresAt = exp
      ? Math.min(exp * 1000, Date.now() + CLAIMS_CACHE_TTL_MS)
      : Date.now() + CLAIMS_CACHE_TTL_MS
    claimsCache.set(cacheKey, { claims, expiresAt })
  }

  return claims
}

// ============================================================================
// Helper: Extract and validate claims from payload
// ============================================================================

function extractClaimsFromPayload(payload: Record<string, unknown>): StorageClaims {
  // Extract and validate org_id (required)
  const orgId = payload.org_id as string
  if (!orgId) {
    throw new JwtStorageError('Missing org_id', JwtErrorCode.MISSING_ORG_ID)
  }

  // Extract subject (from sub claim)
  const subject = payload.sub as string

  // Extract optional tenant_id
  const tenantId = payload.tenant_id as string | undefined

  // Extract optional storage claims
  const storage = payload.storage as
    | { bucket?: string; path_prefix?: string; region?: string }
    | undefined

  const rawClaims = {
    orgId,
    subject,
    tenantId,
    bucket: storage?.bucket,
    pathPrefix: storage?.path_prefix,
    region: storage?.region,
  }

  // Validate with Zod schema
  const result = StorageClaimsSchema.safeParse(rawClaims)
  if (!result.success) {
    throw new JwtStorageError(
      'Invalid claims structure',
      JwtErrorCode.INVALID_CLAIMS,
      result.error.issues
    )
  }

  return result.data
}
