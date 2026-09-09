/**
 * @module rpc.do/auth
 *
 * OAuth authentication module for rpc.do — built on id.org.ai.
 *
 * rpc.do does not carry its own identity stack. Every export here is a thin
 * adapter over the `id.org.ai` SDK so that all consumers share one device
 * flow, one token store (`~/.id.org.ai/token`, the same file
 * `npx id.org.ai login` writes) and one refresh path (under the client id that
 * issued the token). `https://oauth.do` remains accepted as a legacy alias of
 * `https://id.org.ai`.
 *
 * - {@link DeviceFlow} - OAuth 2.0 Device Authorization Grant (RFC 8628) via `id.org.ai/cli/device`
 * - {@link TokenStore} - the shared id.org.ai token store via `id.org.ai/cli/storage`
 * - {@link AuthTransport} - Transport wrapper that adds authentication headers
 * - {@link refreshToken} / {@link createRefreshFn} - Token refresh via `id.org.ai/cli/auth`
 * - {@link ensureLoggedIn} - High-level refresh-or-device-login helper
 *
 * @example CLI authentication flow
 * ```typescript
 * import { TokenStore, ensureLoggedIn } from 'rpc.do'
 *
 * const loggedIn = await ensureLoggedIn({
 *   tokenStore: new TokenStore(),
 *   interactive: true,
 *   onDisplayCode: ({ userCode, verificationUri }) => {
 *     console.log(`Visit ${verificationUri} and enter: ${userCode}`)
 *   },
 * })
 * ```
 *
 * @example Authenticated RPC client (decorator pattern - recommended)
 * ```typescript
 * import { createClient, AuthTransport, FetchTransport, TokenStore, createRefreshFn } from 'rpc.do'
 *
 * const tokenStore = new TokenStore()
 * const transport = new AuthTransport({
 *   transport: new FetchTransport({ url: 'https://api.example.com' }),
 *   tokenStore,
 *   onRefreshToken: createRefreshFn({ tokenStore }),
 * })
 *
 * const client = createClient<MyAPI>('https://api.example.com', { transport })
 * ```
 */

// Re-export all auth components
export * from './config'
export * from './token-store'
export * from './device-flow'
export * from './auth-transport'
export * from './refresh'

import { DEFAULT_CLIENT_ID } from './config'
import { DeviceFlow } from './device-flow'
import { createRefreshFn } from './refresh'
import type { ITokenStore, StoredTokens } from './token-store'

/**
 * Device flow interface for dependency injection
 */
export interface IDeviceFlow {
  /** Client id the flow authenticates as; recorded with the tokens when present */
  readonly clientId?: string
  requestDeviceCode(): Promise<{
    device_code: string
    user_code: string
    verification_uri: string
    verification_uri_complete?: string
    expires_in: number
    interval?: number
  }>
  pollForToken(deviceCode: string): Promise<{
    access_token: string
    refresh_token?: string
    expires_in: number
  }>
}

/**
 * Display callback for showing device code to user
 */
export interface DisplayCodeParams {
  userCode: string
  verificationUri: string
  /** Verification URI with the user code pre-filled, when the server provides one */
  verificationUriComplete?: string
}

/**
 * Options for ensureLoggedIn
 */
export interface EnsureLoggedInOptions {
  /** Token store for reading/writing tokens */
  tokenStore: ITokenStore
  /**
   * Device flow client. Defaults to a {@link DeviceFlow} against id.org.ai
   * using `clientId`.
   */
  deviceFlow?: IDeviceFlow
  /**
   * Token refresh function. Defaults to id.org.ai's refresh under the client
   * id persisted with the tokens (see {@link createRefreshFn}).
   */
  onRefreshToken?: (refreshToken: string) => Promise<{
    access_token: string
    refresh_token?: string
    expires_in: number
    client_id?: string
  }>
  /** Whether to prompt for interactive login if needed (default: true) */
  interactive?: boolean
  /** Callback to display device code to user */
  onDisplayCode?: (params: DisplayCodeParams) => void
  /**
   * OAuth client id for the default device flow and refresh
   * (default: {@link DEFAULT_CLIENT_ID}). A client id already recorded with
   * the stored tokens takes precedence for refreshes.
   */
  clientId?: string
}

/**
 * Ensure the user is logged in with valid tokens
 *
 * This function checks for valid tokens and handles:
 * 1. Valid token exists - returns true
 * 2. Token expired with refresh token - refreshes via id.org.ai under the
 *    issuing client id, saves the rotated pair, returns true
 * 3. No token and interactive=true - runs id.org.ai's device flow and saves
 *    the tokens (with the client id) to the store
 * 4. No token and interactive=false - returns false
 *
 * @example
 * ```typescript
 * // In CLI before REPL
 * const loggedIn = await ensureLoggedIn({
 *   tokenStore: new TokenStore(),
 *   interactive: true,
 *   onDisplayCode: ({ userCode, verificationUri }) => {
 *     console.log(`Go to ${verificationUri} and enter: ${userCode}`)
 *   },
 * })
 *
 * if (!loggedIn) {
 *   console.error('Authentication required')
 *   process.exit(1)
 * }
 * ```
 *
 * @param options - Configuration options
 * @returns true if authenticated, false otherwise
 */
export async function ensureLoggedIn(options: EnsureLoggedInOptions): Promise<boolean> {
  const { tokenStore, interactive = true, onDisplayCode } = options

  // Check for existing valid token
  const tokens = await tokenStore.getTokens()
  const isExpired = await tokenStore.isTokenExpired()

  if (tokens && !isExpired) {
    // Valid token exists
    return true
  }

  // Token expired but we have refresh token
  if (tokens?.refresh_token) {
    const refreshClientId = tokens.client_id ?? options.clientId ?? DEFAULT_CLIENT_ID
    const refresh = options.onRefreshToken ?? createRefreshFn({ clientId: refreshClientId })
    try {
      const newTokens = await refresh(tokens.refresh_token)
      // Always persist the rotation: id.org.ai revokes the old refresh token on use
      await tokenStore.saveTokens({
        access_token: newTokens.access_token,
        refresh_token: newTokens.refresh_token ?? tokens.refresh_token,
        expires_at: Date.now() + newTokens.expires_in * 1000,
        client_id: newTokens.client_id ?? refreshClientId,
      })
      return true
    } catch {
      // Refresh failed, fall through to device flow
    }
  }

  // No valid token, check if we can do interactive login
  if (!interactive) {
    return false
  }

  // Start device flow (id.org.ai's by default)
  try {
    const deviceFlow =
      options.deviceFlow ??
      new DeviceFlow(options.clientId !== undefined ? { clientId: options.clientId } : {})
    const codeResponse = await deviceFlow.requestDeviceCode()

    // Display code to user
    if (onDisplayCode) {
      const params: DisplayCodeParams = {
        userCode: codeResponse.user_code,
        verificationUri: codeResponse.verification_uri,
      }
      if (codeResponse.verification_uri_complete !== undefined) {
        params.verificationUriComplete = codeResponse.verification_uri_complete
      }
      onDisplayCode(params)
    }

    // Poll for token
    const tokenResponse = await deviceFlow.pollForToken(codeResponse.device_code)

    // Save tokens with the client id that issued them
    const saved: StoredTokens = {
      access_token: tokenResponse.access_token,
      refresh_token: tokenResponse.refresh_token ?? '',
      expires_at: Date.now() + tokenResponse.expires_in * 1000,
      client_id: deviceFlow.clientId ?? options.clientId ?? DEFAULT_CLIENT_ID,
    }
    await tokenStore.saveTokens(saved)

    return true
  } catch {
    return false
  }
}

/**
 * Options for the full CLI auth stack
 *
 * @example
 * ```typescript
 * const options: CreateAuthenticatedClientOptions = {
 *   url: 'https://api.do',
 *   clientId: 'id_org_ai_cli',
 * }
 * ```
 */
export interface CreateAuthenticatedClientOptions {
  /** RPC endpoint URL */
  url: string
  /** OAuth client ID (default: {@link DEFAULT_CLIENT_ID}) */
  clientId?: string
  /** OAuth origin — `https://id.org.ai` or the legacy alias `https://oauth.do` */
  oauthBaseUrl?: string
  /** Custom token file (default: the shared `~/.id.org.ai/token`) */
  tokensPath?: string
}
