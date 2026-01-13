import { describe, it, expect, beforeEach, vi, afterAll } from 'vitest'
import { SignJWT, generateKeyPair, exportJWK } from 'jose'

/**
 * JWT Storage Claims Extraction Tests
 *
 * These tests verify the extraction of storage-related claims from oauth.do JWTs.
 * They are expected to FAIL until lib/auth/jwt-storage-claims.ts is implemented.
 *
 * Implementation requirements:
 * - Create lib/auth/jwt-storage-claims.ts with extractStorageClaims()
 * - Extract org_id, tenant_id from JWT claims
 * - Extract storage.bucket and storage.path_prefix from nested claims
 * - Validate required claims (org_id)
 * - Handle JWT expiration and invalid signature errors
 *
 * JWT structure from oauth.do:
 * {
 *   sub: string,
 *   org_id: string,        // Required - organization identifier
 *   tenant_id?: string,    // Optional - tenant identifier
 *   storage?: {
 *     bucket?: string,     // R2 bucket name
 *     path_prefix?: string // Storage path prefix
 *   },
 *   iat: number,
 *   exp: number
 * }
 */

// Import the module under test
import {
  extractStorageClaims,
  extractStorageClaimsWithJWKS,
  JwtStorageError,
  JwtErrorCode,
  StorageClaimsSchema,
  clearClaimsCache,
  pruneClaimsCache,
  clearJWKSCache,
} from '../jwt-storage-claims'

// ============================================================================
// Test Helpers
// ============================================================================

// Test secret for signing JWTs
const TEST_SECRET = new TextEncoder().encode('test-secret-key-for-jwt-signing-32bytes!')

/**
 * Create a test JWT with the given payload claims
 */
async function createTestJwt(claims: Record<string, unknown>): Promise<string> {
  return new SignJWT({
    sub: 'user_123',
    ...claims,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(TEST_SECRET)
}

/**
 * Create an expired test JWT
 */
async function createExpiredJwt(): Promise<string> {
  return new SignJWT({
    sub: 'user_123',
    org_id: 'org_expired',
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(Math.floor(Date.now() / 1000) - 7200) // 2 hours ago
    .setExpirationTime(Math.floor(Date.now() / 1000) - 3600) // 1 hour ago (expired)
    .sign(TEST_SECRET)
}

// ============================================================================
// extractStorageClaims() Tests
// ============================================================================

describe('JwtStorageClaims', () => {
  describe('org_id extraction', () => {
    it('should extract org_id from JWT', async () => {
      const jwt = await createTestJwt({ org_id: 'org_123' })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.orgId).toBe('org_123')
    })

    it('should extract org_id with prefix variations', async () => {
      const jwt = await createTestJwt({ org_id: 'organization_acme_corp' })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.orgId).toBe('organization_acme_corp')
    })
  })

  describe('tenant_id extraction', () => {
    it('should extract tenant_id from JWT', async () => {
      const jwt = await createTestJwt({ org_id: 'org_123', tenant_id: 'tenant_456' })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.tenantId).toBe('tenant_456')
    })

    it('should return undefined for missing tenant_id', async () => {
      const jwt = await createTestJwt({ org_id: 'org_123' })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.tenantId).toBeUndefined()
    })
  })

  describe('storage.bucket extraction', () => {
    it('should extract storage bucket from JWT', async () => {
      const jwt = await createTestJwt({
        org_id: 'org_123',
        storage: { bucket: 'dotdo-prod' },
      })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.bucket).toBe('dotdo-prod')
    })

    it('should return undefined for missing storage bucket', async () => {
      const jwt = await createTestJwt({ org_id: 'org_123' })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.bucket).toBeUndefined()
    })

    it('should handle storage object without bucket', async () => {
      const jwt = await createTestJwt({
        org_id: 'org_123',
        storage: { path_prefix: '/v1' },
      })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.bucket).toBeUndefined()
    })
  })

  describe('storage.path_prefix extraction', () => {
    it('should extract storage path_prefix from JWT', async () => {
      const jwt = await createTestJwt({
        org_id: 'org_123',
        storage: { path_prefix: '/v1' },
      })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.pathPrefix).toBe('/v1')
    })

    it('should extract path_prefix with nested paths', async () => {
      const jwt = await createTestJwt({
        org_id: 'org_123',
        storage: { path_prefix: '/api/v2/data' },
      })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.pathPrefix).toBe('/api/v2/data')
    })

    it('should return undefined for missing path_prefix', async () => {
      const jwt = await createTestJwt({
        org_id: 'org_123',
        storage: { bucket: 'dotdo-prod' },
      })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.pathPrefix).toBeUndefined()
    })
  })

  describe('full storage claims extraction', () => {
    it('should extract all storage claims together', async () => {
      const jwt = await createTestJwt({
        org_id: 'org_123',
        tenant_id: 'tenant_456',
        storage: {
          bucket: 'dotdo-prod',
          path_prefix: '/v1',
        },
      })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)

      expect(claims.orgId).toBe('org_123')
      expect(claims.tenantId).toBe('tenant_456')
      expect(claims.bucket).toBe('dotdo-prod')
      expect(claims.pathPrefix).toBe('/v1')
    })
  })

  describe('error handling - missing required claims', () => {
    it('should throw on missing org_id', async () => {
      const jwt = await createTestJwt({})
      await expect(extractStorageClaims(jwt, TEST_SECRET)).rejects.toThrow('Missing org_id')
    })

    it('should throw on empty org_id', async () => {
      const jwt = await createTestJwt({ org_id: '' })
      await expect(extractStorageClaims(jwt, TEST_SECRET)).rejects.toThrow('Missing org_id')
    })

    it('should throw on null org_id', async () => {
      const jwt = await createTestJwt({ org_id: null })
      await expect(extractStorageClaims(jwt, TEST_SECRET)).rejects.toThrow('Missing org_id')
    })
  })

  describe('error handling - JWT validation', () => {
    it('should throw on expired JWT', async () => {
      const jwt = await createExpiredJwt()
      await expect(extractStorageClaims(jwt, TEST_SECRET)).rejects.toThrow('JWT expired')
    })

    it('should throw on invalid JWT signature', async () => {
      const jwt = 'invalid.jwt.token'
      await expect(extractStorageClaims(jwt, TEST_SECRET)).rejects.toThrow('Invalid JWT')
    })

    it('should throw on malformed JWT', async () => {
      const jwt = 'not-a-jwt-at-all'
      await expect(extractStorageClaims(jwt, TEST_SECRET)).rejects.toThrow('Invalid JWT')
    })

    it('should throw on JWT with wrong signature', async () => {
      // Create JWT with a different secret
      const wrongSecret = new TextEncoder().encode('wrong-secret-key-for-testing-32bytes!!')
      const jwt = await new SignJWT({ sub: 'user_123', org_id: 'org_123' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(wrongSecret)

      await expect(extractStorageClaims(jwt, TEST_SECRET)).rejects.toThrow('Invalid JWT')
    })

    it('should throw on empty JWT string', async () => {
      await expect(extractStorageClaims('', TEST_SECRET)).rejects.toThrow('Invalid JWT')
    })
  })

  describe('subject (sub) claim extraction', () => {
    it('should extract subject from JWT', async () => {
      const jwt = await createTestJwt({ org_id: 'org_123' })
      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.subject).toBe('user_123')
    })

    it('should extract custom subject', async () => {
      const jwt = await new SignJWT({ org_id: 'org_123' })
        .setSubject('custom_user_456')
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(TEST_SECRET)

      const claims = await extractStorageClaims(jwt, TEST_SECRET)
      expect(claims.subject).toBe('custom_user_456')
    })
  })
})

// ============================================================================
// StorageClaims Interface Tests
// ============================================================================

describe('StorageClaims interface', () => {
  it('should return StorageClaims type with correct shape', async () => {
    const jwt = await createTestJwt({
      org_id: 'org_123',
      tenant_id: 'tenant_456',
      storage: {
        bucket: 'dotdo-prod',
        path_prefix: '/v1',
      },
    })
    const claims = await extractStorageClaims(jwt, TEST_SECRET)

    // Type assertions - verifying the shape of the returned object
    expect(claims).toHaveProperty('orgId')
    expect(claims).toHaveProperty('subject')
    expect(typeof claims.orgId).toBe('string')
    expect(typeof claims.subject).toBe('string')

    // Optional properties should be string or undefined
    if (claims.tenantId !== undefined) {
      expect(typeof claims.tenantId).toBe('string')
    }
    if (claims.bucket !== undefined) {
      expect(typeof claims.bucket).toBe('string')
    }
    if (claims.pathPrefix !== undefined) {
      expect(typeof claims.pathPrefix).toBe('string')
    }
  })
})

// ============================================================================
// JwtStorageError and Error Codes Tests
// ============================================================================

describe('JwtStorageError', () => {
  beforeEach(() => {
    clearClaimsCache()
    clearJWKSCache()
  })

  describe('error codes', () => {
    it('should have INVALID_FORMAT code for malformed JWT', async () => {
      try {
        await extractStorageClaims('not-a-jwt', TEST_SECRET)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.INVALID_FORMAT)
      }
    })

    it('should have EXPIRED code for expired JWT', async () => {
      const jwt = await createExpiredJwt()
      try {
        await extractStorageClaims(jwt, TEST_SECRET)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.EXPIRED)
      }
    })

    it('should have INVALID_SIGNATURE code for wrong secret', async () => {
      const wrongSecret = new TextEncoder().encode('wrong-secret-key-for-testing-32bytes!!')
      const jwt = await new SignJWT({ sub: 'user_123', org_id: 'org_123' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(wrongSecret)

      try {
        await extractStorageClaims(jwt, TEST_SECRET)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.INVALID_SIGNATURE)
      }
    })

    it('should have MISSING_ORG_ID code for missing org_id', async () => {
      const jwt = await createTestJwt({})
      try {
        await extractStorageClaims(jwt, TEST_SECRET)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.MISSING_ORG_ID)
      }
    })
  })

  describe('error message and name', () => {
    it('should have correct name property', async () => {
      try {
        await extractStorageClaims('invalid', TEST_SECRET)
        expect.fail('Should have thrown')
      } catch (e) {
        expect((e as JwtStorageError).name).toBe('JwtStorageError')
      }
    })

    it('should preserve message', async () => {
      try {
        await extractStorageClaims('invalid', TEST_SECRET)
        expect.fail('Should have thrown')
      } catch (e) {
        expect((e as JwtStorageError).message).toBe('Invalid JWT')
      }
    })
  })
})

// ============================================================================
// Zod Schema Validation Tests
// ============================================================================

describe('StorageClaimsSchema', () => {
  it('should validate correct claims', () => {
    const claims = {
      orgId: 'org_123',
      subject: 'user_456',
      tenantId: 'tenant_789',
      bucket: 'my-bucket',
      pathPrefix: '/v1',
      region: 'us-east-1',
    }

    const result = StorageClaimsSchema.safeParse(claims)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.orgId).toBe('org_123')
      expect(result.data.region).toBe('us-east-1')
    }
  })

  it('should fail for empty orgId', () => {
    const claims = {
      orgId: '',
      subject: 'user_456',
    }

    const result = StorageClaimsSchema.safeParse(claims)
    expect(result.success).toBe(false)
  })

  it('should allow optional fields to be undefined', () => {
    const claims = {
      orgId: 'org_123',
      subject: 'user_456',
    }

    const result = StorageClaimsSchema.safeParse(claims)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.tenantId).toBeUndefined()
      expect(result.data.bucket).toBeUndefined()
      expect(result.data.pathPrefix).toBeUndefined()
      expect(result.data.region).toBeUndefined()
    }
  })

  it('should extract region from storage claims', async () => {
    const jwt = await createTestJwt({
      org_id: 'org_123',
      storage: {
        bucket: 'my-bucket',
        region: 'eu-west-1',
      },
    })
    const claims = await extractStorageClaims(jwt, TEST_SECRET)
    expect(claims.region).toBe('eu-west-1')
  })
})

// ============================================================================
// Caching Tests
// ============================================================================

describe('Claims caching', () => {
  beforeEach(() => {
    clearClaimsCache()
    clearJWKSCache()
  })

  it('should cache claims for repeated calls', async () => {
    const jwt = await createTestJwt({ org_id: 'org_cached' })

    // First call - should verify and cache
    const claims1 = await extractStorageClaims(jwt, TEST_SECRET)
    expect(claims1.orgId).toBe('org_cached')

    // Second call - should return cached result
    const claims2 = await extractStorageClaims(jwt, TEST_SECRET)
    expect(claims2.orgId).toBe('org_cached')

    // They should be the same object from cache
    expect(claims1).toEqual(claims2)
  })

  it('should not use cache when disabled', async () => {
    const jwt = await createTestJwt({ org_id: 'org_nocache' })

    // First call with cache enabled (default)
    const claims1 = await extractStorageClaims(jwt, TEST_SECRET)
    expect(claims1.orgId).toBe('org_nocache')

    // Second call with cache disabled
    const claims2 = await extractStorageClaims(jwt, TEST_SECRET, { cache: false })
    expect(claims2.orgId).toBe('org_nocache')
  })

  it('should clear cache when clearClaimsCache is called', async () => {
    const jwt = await createTestJwt({ org_id: 'org_clearable' })

    // First call - should cache
    await extractStorageClaims(jwt, TEST_SECRET)

    // Clear the cache
    clearClaimsCache()

    // Second call - should verify again (not from cache)
    const claims = await extractStorageClaims(jwt, TEST_SECRET)
    expect(claims.orgId).toBe('org_clearable')
  })

  it('should prune expired entries', async () => {
    const jwt = await createTestJwt({ org_id: 'org_prune' })

    // Populate cache
    await extractStorageClaims(jwt, TEST_SECRET)

    // Pruning shouldn't remove anything yet (not expired)
    const removed = pruneClaimsCache()
    expect(removed).toBe(0)
  })
})

// ============================================================================
// ExtractOptions Tests
// ============================================================================

describe('ExtractOptions', () => {
  beforeEach(() => {
    clearClaimsCache()
    clearJWKSCache()
  })

  it('should support cache: false option', async () => {
    const jwt = await createTestJwt({ org_id: 'org_option' })
    const claims = await extractStorageClaims(jwt, TEST_SECRET, { cache: false })
    expect(claims.orgId).toBe('org_option')
  })

  it('should default cache to true', async () => {
    const jwt = await createTestJwt({ org_id: 'org_default' })

    // First call
    await extractStorageClaims(jwt, TEST_SECRET)

    // Second call should hit cache
    const claims = await extractStorageClaims(jwt, TEST_SECRET)
    expect(claims.orgId).toBe('org_default')
  })
})

// ============================================================================
// extractStorageClaimsWithJWKS Tests
// ============================================================================

describe('extractStorageClaimsWithJWKS', () => {
  // Counter to ensure unique auth domains per test
  let testCounter = 0

  // Generate a test RSA key pair for JWKS testing
  let testKeyPair: Awaited<ReturnType<typeof generateKeyPair>>
  let testJwk: Awaited<ReturnType<typeof exportJWK>>
  let TEST_AUTH_DOMAIN: string

  beforeEach(async () => {
    // Each test gets a unique domain to avoid jose's internal caching
    testCounter++
    TEST_AUTH_DOMAIN = `https://auth-${testCounter}.test.dotdo.dev`

    clearClaimsCache()
    clearJWKSCache()
    vi.restoreAllMocks()

    // Generate new key pair for each test
    testKeyPair = await generateKeyPair('RS256')
    testJwk = await exportJWK(testKeyPair.publicKey)
    testJwk.kid = 'test-key-id'
    testJwk.alg = 'RS256'
    testJwk.use = 'sig'
  })

  afterAll(() => {
    vi.restoreAllMocks()
  })

  /**
   * Create a test JWT signed with RSA key for JWKS verification
   */
  async function createRsaSignedJwt(
    claims: Record<string, unknown>,
    options?: { issuer?: string }
  ): Promise<string> {
    return new SignJWT({
      sub: 'user_jwks_123',
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-id' })
      .setIssuedAt()
      .setIssuer(options?.issuer ?? TEST_AUTH_DOMAIN)
      .setExpirationTime('1h')
      .sign(testKeyPair.privateKey)
  }

  /**
   * Mock the global fetch to return our test JWKS
   */
  function mockJwksFetch() {
    const mockFetch = vi.fn(async (url: URL | string) => {
      const urlStr = url.toString()
      if (urlStr.includes('.well-known/jwks.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ keys: [testJwk] }),
        } as Response
      }
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: 'Not found' }),
      } as Response
    })
    vi.stubGlobal('fetch', mockFetch)
    return mockFetch
  }

  describe('JWKS verification', () => {
    it('should verify JWT against WorkOS JWKS endpoint', async () => {
      mockJwksFetch()
      const jwt = await createRsaSignedJwt({ org_id: 'org_jwks_test' })

      const claims = await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)

      expect(claims.orgId).toBe('org_jwks_test')
      expect(claims.subject).toBe('user_jwks_123')
    })

    it('should extract all claims from JWKS-verified JWT', async () => {
      mockJwksFetch()
      const jwt = await createRsaSignedJwt({
        org_id: 'org_full',
        tenant_id: 'tenant_full',
        storage: {
          bucket: 'jwks-bucket',
          path_prefix: '/jwks/v1',
          region: 'us-west-2',
        },
      })

      const claims = await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)

      expect(claims.orgId).toBe('org_full')
      expect(claims.tenantId).toBe('tenant_full')
      expect(claims.bucket).toBe('jwks-bucket')
      expect(claims.pathPrefix).toBe('/jwks/v1')
      expect(claims.region).toBe('us-west-2')
    })

    it('should use cached JWKS for subsequent verifications', async () => {
      const fetchMock = mockJwksFetch()

      const jwt1 = await createRsaSignedJwt({ org_id: 'org_cache1' })
      const jwt2 = await createRsaSignedJwt({ org_id: 'org_cache2' })

      await extractStorageClaimsWithJWKS(jwt1, TEST_AUTH_DOMAIN, { cache: false })
      await extractStorageClaimsWithJWKS(jwt2, TEST_AUTH_DOMAIN, { cache: false })

      // JWKS should only be fetched once (cached by jose library internally)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('JWKS error handling', () => {
    it('should throw INVALID_FORMAT for malformed JWT', async () => {
      try {
        await extractStorageClaimsWithJWKS('not-a-valid-jwt', TEST_AUTH_DOMAIN)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.INVALID_FORMAT)
      }
    })

    it('should throw INVALID_SIGNATURE for JWT signed with wrong key', async () => {
      mockJwksFetch()
      // Create JWT signed with a different key
      const wrongKeyPair = await generateKeyPair('RS256')
      const jwt = await new SignJWT({ sub: 'user', org_id: 'org_123' })
        .setProtectedHeader({ alg: 'RS256', kid: 'wrong-key' })
        .setIssuedAt()
        .setIssuer(TEST_AUTH_DOMAIN)
        .setExpirationTime('1h')
        .sign(wrongKeyPair.privateKey)

      try {
        await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.INVALID_SIGNATURE)
      }
    })

    it('should throw EXPIRED for expired JWT', async () => {
      mockJwksFetch()
      const jwt = await new SignJWT({ sub: 'user', org_id: 'org_expired' })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key-id' })
        .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
        .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
        .setIssuer(TEST_AUTH_DOMAIN)
        .sign(testKeyPair.privateKey)

      try {
        await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.EXPIRED)
      }
    })

    it('should throw JWKS_FETCH_ERROR when JWKS endpoint fails', async () => {
      // Mock fetch to simulate network failure
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')))

      const jwt = await createRsaSignedJwt({ org_id: 'org_fetch_error' })

      try {
        await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.JWKS_FETCH_ERROR)
      }
    })

    it('should throw MISSING_ORG_ID for JWT without org_id', async () => {
      mockJwksFetch()
      const jwt = await new SignJWT({ sub: 'user' })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key-id' })
        .setIssuedAt()
        .setIssuer(TEST_AUTH_DOMAIN)
        .setExpirationTime('1h')
        .sign(testKeyPair.privateKey)

      try {
        await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.MISSING_ORG_ID)
      }
    })
  })

  describe('JWKS issuer validation', () => {
    it('should verify issuer claim matches auth domain by default', async () => {
      mockJwksFetch()
      // Create JWT with wrong issuer
      const jwt = await new SignJWT({ sub: 'user', org_id: 'org_123' })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key-id' })
        .setIssuedAt()
        .setIssuer('https://wrong-issuer.com')
        .setExpirationTime('1h')
        .sign(testKeyPair.privateKey)

      try {
        await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)
        expect.fail('Should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(JwtStorageError)
        expect((e as JwtStorageError).code).toBe(JwtErrorCode.INVALID_SIGNATURE)
      }
    })

    it('should allow custom issuer via options', async () => {
      mockJwksFetch()
      const customIssuer = 'https://custom-issuer.example.com'
      const jwt = await new SignJWT({ sub: 'user', org_id: 'org_custom' })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key-id' })
        .setIssuedAt()
        .setIssuer(customIssuer)
        .setExpirationTime('1h')
        .sign(testKeyPair.privateKey)

      const claims = await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN, {
        issuer: customIssuer,
      })

      expect(claims.orgId).toBe('org_custom')
    })
  })

  describe('JWKS caching behavior', () => {
    it('should cache claims from JWKS-verified JWT', async () => {
      mockJwksFetch()
      const jwt = await createRsaSignedJwt({ org_id: 'org_jwks_cached' })

      // First call - verify and cache
      const claims1 = await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)

      // Second call - should return from cache
      const claims2 = await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)

      expect(claims1).toEqual(claims2)
    })

    it('should bypass cache when cache: false', async () => {
      mockJwksFetch()
      const jwt = await createRsaSignedJwt({ org_id: 'org_jwks_nocache' })

      // First call
      await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)

      // Second call with cache disabled
      const claims = await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN, { cache: false })
      expect(claims.orgId).toBe('org_jwks_nocache')
    })

    it('should clear JWKS cache with clearJWKSCache', async () => {
      mockJwksFetch()
      const jwt = await createRsaSignedJwt({ org_id: 'org_clear_jwks' })

      // First call - caches JWKS
      await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN)

      // Clear JWKS cache
      clearJWKSCache()

      // Subsequent call should refetch JWKS (we verify it works, not the fetch count)
      const claims = await extractStorageClaimsWithJWKS(jwt, TEST_AUTH_DOMAIN, { cache: false })
      expect(claims.orgId).toBe('org_clear_jwks')
    })
  })
})
