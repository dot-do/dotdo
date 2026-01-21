/**
 * @dotdo/auth - Hono Auth Middleware
 *
 * Provides JWT and API key authentication middleware for Hono applications.
 * Designed to work with oauth.do for CLI authentication and org.ai for identity management.
 *
 * ## Key Features
 *
 * - **JWT Middleware**: Validate JWT tokens with signature verification and claim checking
 * - **API Key Middleware**: Simple API key authentication for programmatic access
 * - **Token Validation**: Extract tokens from headers/cookies, verify signatures, check expiration
 * - **JWKS Support**: Remote JWKS endpoint for key rotation
 * - **Token Revocation**: Support for token blacklisting
 * - **Session Management**: Session token creation and validation
 * - **Guards**: Role and scope-based authorization helpers
 *
 * @example
 * ```typescript
 * import { authMiddleware, requireRole, validateToken } from '@dotdo/auth'
 *
 * const app = new Hono()
 *
 * // Protect routes with JWT
 * app.use('/api/*', authMiddleware({
 *   secret: env.JWT_SECRET,
 *   issuer: 'https://auth.example.com',
 *   audience: 'my-api',
 *   skipPaths: ['/api/health']
 * }))
 *
 * // Role-based access
 * app.get('/admin/*', requireRole('admin'))
 *
 * // Access authenticated user
 * app.get('/api/me', (c) => {
 *   const user = c.get('user')
 *   return c.json({ userId: user.id, email: user.email })
 * })
 * ```
 *
 * @module @dotdo/auth
 */

export * from './middleware'
export * from './guards'
export * from './token'
export * from './jwks'
export * from './apikey'
export * from './session'
export * from './org-ai'
export * from './revocation'
export * from './validation'
