import { describe, it, expect, beforeEach } from 'vitest'
import { Hono } from 'hono'
import { SignJWT, generateKeyPair, exportSPKI, type KeyLike } from 'jose'
import { authMiddleware, apiKeyMiddleware } from '../middleware'
import { ApiKeyManager } from '../apikey'

describe('Auth Middleware', () => {
  let app: Hono
  const secret = new TextEncoder().encode('test-secret-key-minimum-256-bits-long-for-hs256')
  const issuer = 'id.org.ai'
  const audience = 'dotdo.api'

  // Helper to create valid JWT
  async function createJWT(
    payload: Record<string, unknown>,
    options?: { exp?: number; iss?: string; aud?: string }
  ): Promise<string> {
    const jwt = new SignJWT(payload)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setIssuer(options?.iss ?? issuer)
      .setAudience(options?.aud ?? audience)

    if (options?.exp !== undefined) {
      jwt.setExpirationTime(options.exp)
    } else {
      jwt.setExpirationTime('1h')
    }

    return jwt.sign(secret)
  }

  beforeEach(() => {
    app = new Hono()
  })

  describe('authMiddleware', () => {
    beforeEach(() => {
      app.use('/*', authMiddleware({ secret, issuer, audience }))
      app.get('/protected', (c) => c.json({ user: c.get('user') }))
    })

    it('should reject requests without Authorization header', async () => {
      const res = await app.request('/protected')
      expect(res.status).toBe(401)
    })

    it('should reject non-Bearer tokens', async () => {
      const res = await app.request('/protected', {
        headers: { Authorization: 'Basic abc123' }
      })
      expect(res.status).toBe(401)
    })

    it('should accept valid JWT Bearer token', async () => {
      const token = await createJWT({ sub: 'user-123', email: 'test@example.com', roles: ['admin'] })

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.user.id).toBe('user-123')
      expect(json.user.email).toBe('test@example.com')
      expect(json.user.roles).toContain('admin')
    })

    it('should reject base64-encoded JSON (not a valid JWT)', async () => {
      // This was previously allowed by the permissive fallback - now it should fail
      const payload = { sub: 'user-123', email: 'test@example.com', roles: ['admin'] }
      const fakeToken = btoa(JSON.stringify(payload))

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${fakeToken}` }
      })

      expect(res.status).toBe(401)
    })

    it('should reject arbitrary strings as tokens', async () => {
      // This was previously allowed by the permissive fallback - now it should fail
      const res = await app.request('/protected', {
        headers: { Authorization: 'Bearer some-random-string' }
      })

      expect(res.status).toBe(401)
    })

    it('should reject JWT with invalid signature', async () => {
      const token = await createJWT({ sub: 'user-123' })
      // Tamper with the signature
      const parts = token.split('.')
      parts[2] = 'invalid_signature_here'
      const tamperedToken = parts.join('.')

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${tamperedToken}` }
      })

      expect(res.status).toBe(401)
    })

    it('should reject JWT with wrong issuer', async () => {
      const token = await createJWT({ sub: 'user-123' }, { iss: 'evil.com' })

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(401)
    })

    it('should reject JWT with wrong audience', async () => {
      const token = await createJWT({ sub: 'user-123' }, { aud: 'wrong.api' })

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(401)
    })

    it('should reject expired JWT', async () => {
      const token = await createJWT(
        { sub: 'user-123' },
        { exp: Math.floor(Date.now() / 1000) - 60 } // Expired 1 minute ago
      )

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(401)
    })

    it('should reject JWT without subject claim', async () => {
      // Create JWT without sub claim
      const jwt = new SignJWT({ email: 'test@example.com' })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setIssuer(issuer)
        .setAudience(audience)
        .setExpirationTime('1h')

      const token = await jwt.sign(secret)

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(401)
      const body = await res.text()
      expect(body).toContain('subject')
    })

    it('should skip auth for specified paths', async () => {
      const skipApp = new Hono()
      skipApp.use('/*', authMiddleware({ secret, issuer, audience, skipPaths: ['/public', '/health'] }))
      skipApp.get('/public/data', (c) => c.json({ ok: true }))
      skipApp.get('/health', (c) => c.json({ status: 'ok' }))

      const res1 = await skipApp.request('/public/data')
      expect(res1.status).toBe(200)

      const res2 = await skipApp.request('/health')
      expect(res2.status).toBe(200)
    })

    it('should throw error if neither secret nor publicKey is provided', () => {
      expect(() => {
        authMiddleware({})
      }).toThrow('Either secret or publicKey is required for JWT validation in authMiddleware')
    })

    it('should accept string secret', async () => {
      const stringSecretApp = new Hono()
      stringSecretApp.use('/*', authMiddleware({
        secret: 'test-secret-key-minimum-256-bits-long-for-hs256',
        issuer,
        audience
      }))
      stringSecretApp.get('/test', (c) => c.json({ user: c.get('user') }))

      const token = await createJWT({ sub: 'user-123' })

      const res = await stringSecretApp.request('/test', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(200)
    })

    it('should handle non-array roles gracefully', async () => {
      const token = await createJWT({ sub: 'user-123', roles: 'admin' }) // string instead of array

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.user.roles).toEqual([]) // Should default to empty array for non-array
    })

    it('should handle non-array scopes gracefully', async () => {
      const token = await createJWT({ sub: 'user-123', scopes: 'read:all' }) // string instead of array

      const res = await app.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.user.scopes).toEqual([]) // Should default to empty array for non-array
    })
  })

  describe('authMiddleware with publicKey', () => {
    let rsaPrivateKey: KeyLike
    let rsaPublicKeyPem: string
    let ecPrivateKey: KeyLike
    let ecPublicKeyPem: string

    beforeEach(async () => {
      // Generate RSA key pair
      const rsaKeys = await generateKeyPair('RS256')
      rsaPrivateKey = rsaKeys.privateKey
      rsaPublicKeyPem = await exportSPKI(rsaKeys.publicKey)

      // Generate EC key pair
      const ecKeys = await generateKeyPair('ES256')
      ecPrivateKey = ecKeys.privateKey
      ecPublicKeyPem = await exportSPKI(ecKeys.publicKey)
    })

    // Helper to create RSA-signed JWT
    async function createRsaJWT(
      payload: Record<string, unknown>,
      options?: { exp?: number; iss?: string; aud?: string }
    ): Promise<string> {
      const jwt = new SignJWT(payload)
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuedAt()
        .setIssuer(options?.iss ?? issuer)
        .setAudience(options?.aud ?? audience)

      if (options?.exp !== undefined) {
        jwt.setExpirationTime(options.exp)
      } else {
        jwt.setExpirationTime('1h')
      }

      return jwt.sign(rsaPrivateKey)
    }

    // Helper to create EC-signed JWT
    async function createEcJWT(
      payload: Record<string, unknown>,
      options?: { exp?: number; iss?: string; aud?: string }
    ): Promise<string> {
      const jwt = new SignJWT(payload)
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuedAt()
        .setIssuer(options?.iss ?? issuer)
        .setAudience(options?.aud ?? audience)

      if (options?.exp !== undefined) {
        jwt.setExpirationTime(options.exp)
      } else {
        jwt.setExpirationTime('1h')
      }

      return jwt.sign(ecPrivateKey)
    }

    it('should accept valid RSA-signed JWT with publicKey', async () => {
      const publicKeyApp = new Hono()
      publicKeyApp.use('/*', authMiddleware({
        publicKey: rsaPublicKeyPem,
        issuer,
        audience
      }))
      publicKeyApp.get('/protected', (c) => c.json({ user: c.get('user') }))

      const token = await createRsaJWT({ sub: 'user-123', email: 'test@example.com', roles: ['admin'] })

      const res = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.user.id).toBe('user-123')
      expect(json.user.email).toBe('test@example.com')
      expect(json.user.roles).toContain('admin')
    })

    it('should accept valid EC-signed JWT with publicKey', async () => {
      const publicKeyApp = new Hono()
      publicKeyApp.use('/*', authMiddleware({
        publicKey: ecPublicKeyPem,
        issuer,
        audience
      }))
      publicKeyApp.get('/protected', (c) => c.json({ user: c.get('user') }))

      const token = await createEcJWT({ sub: 'user-456', email: 'ec@example.com', roles: ['user'] })

      const res = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.user.id).toBe('user-456')
      expect(json.user.email).toBe('ec@example.com')
      expect(json.user.roles).toContain('user')
    })

    it('should reject JWT signed with wrong private key', async () => {
      const publicKeyApp = new Hono()
      publicKeyApp.use('/*', authMiddleware({
        publicKey: rsaPublicKeyPem,  // RSA public key
        issuer,
        audience
      }))
      publicKeyApp.get('/protected', (c) => c.json({ user: c.get('user') }))

      // Generate a different RSA key pair and sign with it
      const differentKeys = await generateKeyPair('RS256')
      const wrongToken = await new SignJWT({ sub: 'attacker' })
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuedAt()
        .setIssuer(issuer)
        .setAudience(audience)
        .setExpirationTime('1h')
        .sign(differentKeys.privateKey)

      const res = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${wrongToken}` }
      })

      expect(res.status).toBe(401)
    })

    it('should reject HMAC-signed JWT when publicKey is configured', async () => {
      const publicKeyApp = new Hono()
      publicKeyApp.use('/*', authMiddleware({
        publicKey: rsaPublicKeyPem,
        issuer,
        audience
      }))
      publicKeyApp.get('/protected', (c) => c.json({ user: c.get('user') }))

      // Create HMAC-signed JWT (using the original createJWT helper)
      const hmacToken = await createJWT({ sub: 'user-123' })

      const res = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${hmacToken}` }
      })

      expect(res.status).toBe(401)
    })

    it('should reject expired RSA-signed JWT', async () => {
      const publicKeyApp = new Hono()
      publicKeyApp.use('/*', authMiddleware({
        publicKey: rsaPublicKeyPem,
        issuer,
        audience
      }))
      publicKeyApp.get('/protected', (c) => c.json({ user: c.get('user') }))

      const token = await createRsaJWT(
        { sub: 'user-123' },
        { exp: Math.floor(Date.now() / 1000) - 60 } // Expired 1 minute ago
      )

      const res = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res.status).toBe(401)
    })

    it('should cache the imported public key for subsequent requests', async () => {
      const publicKeyApp = new Hono()
      publicKeyApp.use('/*', authMiddleware({
        publicKey: rsaPublicKeyPem,
        issuer,
        audience
      }))
      publicKeyApp.get('/protected', (c) => c.json({ user: c.get('user') }))

      const token = await createRsaJWT({ sub: 'user-123' })

      // Make multiple requests to ensure caching works
      const res1 = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })
      const res2 = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })
      const res3 = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${token}` }
      })

      expect(res1.status).toBe(200)
      expect(res2.status).toBe(200)
      expect(res3.status).toBe(200)
    })

    it('should prefer publicKey over secret when both are provided', async () => {
      // When both are provided, publicKey should take precedence
      const publicKeyApp = new Hono()
      publicKeyApp.use('/*', authMiddleware({
        publicKey: rsaPublicKeyPem,
        secret: 'test-secret-key-minimum-256-bits-long-for-hs256',
        issuer,
        audience
      }))
      publicKeyApp.get('/protected', (c) => c.json({ user: c.get('user') }))

      // RSA-signed token should work
      const rsaToken = await createRsaJWT({ sub: 'user-123' })
      const res1 = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${rsaToken}` }
      })
      expect(res1.status).toBe(200)

      // HMAC-signed token should NOT work (because publicKey is used)
      const hmacToken = await createJWT({ sub: 'user-123' })
      const res2 = await publicKeyApp.request('/protected', {
        headers: { Authorization: `Bearer ${hmacToken}` }
      })
      expect(res2.status).toBe(401)
    })
  })

  describe('apiKeyMiddleware', () => {
    beforeEach(() => {
      app.use('/*', apiKeyMiddleware())
      app.get('/api', (c) => c.json({ user: c.get('user') }))
    })

    it('should reject requests without API key', async () => {
      const res = await app.request('/api')
      expect(res.status).toBe(401)
    })

    it('should accept valid API key', async () => {
      const res = await app.request('/api', {
        headers: { 'X-API-Key': 'my-secret-key-12345' }
      })

      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.user.id).toBe('apikey:my-secre')
      expect(json.user.roles).toContain('api')
    })

    it('should support custom header name', async () => {
      const customApp = new Hono()
      customApp.use('/*', apiKeyMiddleware({ header: 'X-Custom-Key' }))
      customApp.get('/api', (c) => c.json({ ok: true }))

      const res = await customApp.request('/api', {
        headers: { 'X-Custom-Key': 'custom-key' }
      })

      expect(res.status).toBe(200)
    })
  })
})
