/**
 * @module rpc.do/auth/refresh
 *
 * OAuth 2.0 refresh token grant — an adapter over id.org.ai's refresh.
 *
 * {@link refreshToken} and {@link createRefreshFn} keep their rpc.do shapes
 * but call `refreshAccessToken` from `id.org.ai/cli/auth`, always under the
 * client id that issued the refresh token (id.org.ai binds refresh tokens to
 * their issuing client and rotates them on use).
 *
 * @example Direct usage
 * ```typescript
 * import { refreshToken } from 'rpc.do'
 *
 * const newTokens = await refreshToken({
 *   refreshToken: 'old-refresh-token',
 *   clientId: 'id_org_ai_cli',
 * })
 * console.log(`New access token: ${newTokens.access_token}`)
 * ```
 *
 * @example With createRefreshFn for AuthTransport
 * ```typescript
 * import { AuthTransport, TokenStore, createRefreshFn } from 'rpc.do'
 *
 * const tokenStore = new TokenStore()
 * const transport = new AuthTransport({
 *   url: 'https://api.example.com',
 *   tokenStore,
 *   onRefreshToken: createRefreshFn({ tokenStore }),
 * })
 * ```
 */

import { refreshAccessToken } from 'id.org.ai/cli/auth'
import { DEFAULT_CLIENT_ID, DEFAULT_TOKEN_TTL_SECONDS, resolveOAuthBaseUrl } from './config'
import { savedBy, saveRotation } from './rotation'
import type { ITokenStore } from './token-store'

/**
 * Options for refreshing a token
 */
export interface RefreshTokenOptions {
  /** The refresh token to exchange */
  refreshToken: string
  /** OAuth client ID the refresh token was issued to (default: {@link DEFAULT_CLIENT_ID}) */
  clientId?: string
  /**
   * OAuth origin. Only `https://id.org.ai` (default) and the legacy alias
   * `https://oauth.do` are accepted — see `resolveOAuthBaseUrl`.
   */
  oauthBaseUrl?: string
  /**
   * @deprecated Ignored. id.org.ai uses the global `fetch`; in tests mock
   * `id.org.ai/cli/auth` instead.
   */
  fetch?: typeof globalThis.fetch
}

/**
 * Token response from refresh
 */
export interface RefreshTokenResponse {
  /** New access token */
  access_token: string
  /** Token type (typically 'Bearer') */
  token_type: string
  /** Access token lifetime in seconds */
  expires_in: number
  /** New refresh token (rotated by id.org.ai; the previous one is revoked) */
  refresh_token?: string
  /** Granted scopes */
  scope?: string
  /** Client id the refresh was accepted under — persist it with the tokens */
  client_id?: string
}

/**
 * Error thrown when token refresh fails
 */
export class RefreshError extends Error {
  constructor(
    public readonly code: string,
    public readonly description?: string
  ) {
    super(description || code)
    this.name = 'RefreshError'
  }
}

/**
 * Refresh an OAuth access token via id.org.ai
 *
 * Exchanges a refresh token for a new access token (and rotated refresh
 * token) using the OAuth 2.0 refresh token grant at id.org.ai.
 *
 * @example
 * ```typescript
 * const newTokens = await refreshToken({
 *   refreshToken: 'old-refresh-token',
 *   clientId: 'id_org_ai_cli',
 * })
 * console.log(`New access token: ${newTokens.access_token}`)
 * ```
 *
 * @param options - Refresh token options
 * @returns New token response
 * @throws RefreshError if id.org.ai rejects the refresh
 */
export async function refreshToken(options: RefreshTokenOptions): Promise<RefreshTokenResponse> {
  resolveOAuthBaseUrl(options.oauthBaseUrl)
  const clientId = options.clientId ?? DEFAULT_CLIENT_ID

  const data = await refreshAccessToken(options.refreshToken, { clientId })
  if (!data) {
    throw new RefreshError('invalid_grant', `id.org.ai rejected the refresh token for client_id ${clientId}`)
  }

  const response: RefreshTokenResponse = {
    access_token: data.accessToken,
    token_type: 'Bearer',
    expires_in:
      typeof data.expiresAt === 'number'
        ? Math.max(0, Math.round((data.expiresAt - Date.now()) / 1000))
        : DEFAULT_TOKEN_TTL_SECONDS,
    client_id: clientId,
  }
  if (data.refreshToken !== undefined) response.refresh_token = data.refreshToken
  return response
}

/**
 * Configuration for {@link createRefreshFn}
 */
export interface CreateRefreshFnConfig {
  /** OAuth client ID the refresh token was issued to (default: {@link DEFAULT_CLIENT_ID}) */
  clientId?: string
  /** OAuth origin — `https://id.org.ai` or the legacy alias `https://oauth.do` */
  oauthBaseUrl?: string
  /** @deprecated Ignored; mock `id.org.ai/cli/auth` in tests instead */
  fetch?: typeof globalThis.fetch
  /**
   * When given, the rotated token pair is saved here before the function
   * returns, so a rotation can never be lost between refresh and save.
   */
  tokenStore?: ITokenStore
}

/**
 * Create a refresh token function bound to a client id
 *
 * The returned function refreshes under the client id recorded with the
 * stored tokens when a `tokenStore` is given (falling back to `clientId`),
 * and persists the rotated pair before returning.
 *
 * @example
 * ```typescript
 * const refreshFn = createRefreshFn({ tokenStore: new TokenStore() })
 *
 * // Later, when you need to refresh:
 * const newTokens = await refreshFn('current-refresh-token')
 * ```
 */
export function createRefreshFn(
  config: CreateRefreshFnConfig = {}
): (refreshToken: string) => Promise<RefreshTokenResponse> {
  resolveOAuthBaseUrl(config.oauthBaseUrl)

  return async (token: string) => {
    const stored = config.tokenStore ? await config.tokenStore.getTokens() : null
    const clientId = stored?.client_id ?? config.clientId ?? DEFAULT_CLIENT_ID

    const response = await refreshToken({ refreshToken: token, clientId })

    if (config.tokenStore) {
      await saveRotation(config.tokenStore, { refresh_token: token, client_id: clientId }, response)
      // Keep persistence metadata out of the public response and JSON output.
      Object.defineProperty(response, savedBy, { value: config.tokenStore })
    }

    return response
  }
}
