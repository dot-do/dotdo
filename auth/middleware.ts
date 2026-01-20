// Auth middleware for Hono
import type { MiddlewareHandler, Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { jwtVerify } from 'jose'
import { validateSecretPresent } from './validation'
import { ApiKeyManager, ApiKeyAuth, type ApiKey } from './apikey'

export interface AuthOptions {
  issuer?: string
  audience?: string
  secret?: string | Uint8Array
  skipPaths?: string[]
}

export interface AuthUser {
  id: string
  email?: string
  roles?: string[]
  scopes?: string[]
}

declare module 'hono' {
  interface ContextVariableMap {
    user: AuthUser
    token: string
    apiKey?: ApiKey
  }
}

export function authMiddleware(options: AuthOptions = {}): MiddlewareHandler {
  const { skipPaths = [], secret, issuer, audience } = options

  // Require secret for JWT validation
  validateSecretPresent(secret, 'secret', 'JWT validation in authMiddleware')

  // Convert string secret to Uint8Array if needed
  const secretKey = typeof secret === 'string' ? new TextEncoder().encode(secret) : secret

  return async (c, next) => {
    // Skip auth for specified paths
    if (skipPaths.some(path => c.req.path.startsWith(path))) {
      return next()
    }

    // Get token from header
    const authHeader = c.req.header('Authorization')
    if (!authHeader) {
      throw new HTTPException(401, { message: 'Authorization header required' })
    }

    const [scheme, token] = authHeader.split(' ')
    if (scheme !== 'Bearer' || !token) {
      throw new HTTPException(401, { message: 'Bearer token required' })
    }

    try {
      // Build verify options, only including defined values
      const verifyOptions: { issuer?: string; audience?: string } = {}
      if (issuer) verifyOptions.issuer = issuer
      if (audience) verifyOptions.audience = audience

      // Verify JWT signature and claims - FAIL CLOSED
      const { payload } = await jwtVerify(token, secretKey, verifyOptions)

      // Strict claim validation - subject is required
      if (!payload.sub) {
        throw new HTTPException(401, { message: 'Token missing subject claim' })
      }

      // Extract claims safely using index signature access
      const email = payload['email'] as string | undefined
      const roles = payload['roles']
      const scopes = payload['scopes']

      const user: AuthUser = {
        id: payload.sub,
        email,
        roles: Array.isArray(roles) ? roles : [],
        scopes: Array.isArray(scopes) ? scopes : []
      }

      c.set('user', user)
      c.set('token', token)

      return next()
    } catch (error) {
      // FAIL CLOSED - never allow invalid tokens through
      if (error instanceof HTTPException) {
        throw error
      }
      // All other errors (invalid signature, expired, malformed) reject the request
      throw new HTTPException(401, { message: 'Invalid token' })
    }
  }
}

export interface ApiKeyMiddlewareOptions {
  /** Custom header name for API key (default: X-API-Key) */
  header?: string
  /** ApiKeyManager instance for validation (required unless skipValidation is true) */
  manager?: ApiKeyManager
  /** Required scopes for access */
  requireScopes?: string[]
  /** Skip validation for backward compatibility (default: false) */
  skipValidation?: boolean
}

export function apiKeyMiddleware(options: ApiKeyMiddlewareOptions = {}): MiddlewareHandler {
  const { header = 'X-API-Key', manager, requireScopes = [], skipValidation = false } = options

  // Require manager unless skipValidation is explicitly set
  if (!skipValidation && !manager) {
    throw new Error('ApiKeyManager is required for API key validation')
  }

  return async (c, next) => {
    const key = c.req.header(header)
    if (!key) {
      throw new HTTPException(401, { message: `${header} header required` })
    }

    // Skip validation mode - backward compatibility (NOT RECOMMENDED for production)
    if (skipValidation) {
      c.set('token', key)
      c.set('user', {
        id: `apikey:${key.slice(0, 8)}`,
        roles: ['api'],
        scopes: ['api:*']
      })
      return next()
    }

    // Proper validation with ApiKeyManager
    const result = await manager!.validate(key)

    if (!result.valid || !result.apiKey) {
      throw new HTTPException(401, { message: result.error || 'Invalid API key' })
    }

    // Check required scopes
    if (requireScopes.length > 0) {
      const hasRequiredScope = requireScopes.some(scope =>
        ApiKeyAuth.hasScope(result.apiKey!, scope)
      )

      if (!hasRequiredScope) {
        throw new HTTPException(403, {
          message: `Required scope: ${requireScopes.join(' or ')}`
        })
      }
    }

    // Check rate limit
    const rateLimitOk = await manager!.checkRateLimit(result.apiKey.id)
    if (!rateLimitOk) {
      throw new HTTPException(429, { message: 'Rate limit exceeded' })
    }

    // Set context
    c.set('token', key)
    c.set('apiKey', result.apiKey)
    c.set('user', {
      id: `apikey:${result.apiKey.id}`,
      roles: ['api'],
      scopes: result.apiKey.scopes,
      metadata: result.apiKey.metadata
    } as AuthUser)

    return next()
  }
}

