/**
 * @module rpc.do/auth/device-flow
 *
 * OAuth 2.0 Device Authorization Grant (RFC 8628) — an adapter over
 * id.org.ai's device flow.
 *
 * {@link DeviceFlow} keeps rpc.do's two-step `requestDeviceCode()` /
 * `pollForToken()` shape but delegates to `authorizeDevice` and
 * `pollForTokens` from `id.org.ai/cli/device`, so the browser step happens at
 * id.org.ai and the resulting tokens are refreshable by every id.org.ai
 * consumer.
 *
 * @see {@link https://datatracker.ietf.org/doc/html/rfc8628 | RFC 8628}
 *
 * @example
 * ```typescript
 * import { DeviceFlow } from 'rpc.do'
 *
 * const flow = new DeviceFlow() // client id_org_ai_cli against https://id.org.ai
 *
 * // Step 1: Get device code
 * const deviceCode = await flow.requestDeviceCode()
 * console.log(`Go to ${deviceCode.verification_uri}`)
 * console.log(`Enter code: ${deviceCode.user_code}`)
 *
 * // Step 2: Poll for token (blocks until user completes auth)
 * const tokens = await flow.pollForToken(deviceCode.device_code)
 * console.log(`Access token: ${tokens.access_token}`)
 * ```
 */

import { authorizeDevice, pollForTokens } from 'id.org.ai/cli/device'
import { DEFAULT_CLIENT_ID, DEFAULT_TOKEN_TTL_SECONDS, resolveOAuthBaseUrl } from './config'

/**
 * Device code response from the authorization server
 */
export interface DeviceCodeResponse {
  /** The device verification code */
  device_code: string
  /** The end-user verification code (displayed to user) */
  user_code: string
  /** The verification URI for the user to visit */
  verification_uri: string
  /** Optional verification URI with user code pre-filled */
  verification_uri_complete?: string
  /** Lifetime of device_code and user_code in seconds */
  expires_in: number
  /** Minimum polling interval in seconds */
  interval?: number
}

/**
 * Token response from a successful device flow
 */
export interface DeviceTokenResponse {
  /** OAuth access token */
  access_token: string
  /** Token type (typically 'Bearer') */
  token_type: string
  /** Access token lifetime in seconds */
  expires_in: number
  /** OAuth refresh token (optional) */
  refresh_token?: string
  /** Granted scopes (space-separated) */
  scope?: string
}

/**
 * Device flow error codes per RFC 8628
 */
export type DeviceFlowErrorCode =
  | 'authorization_pending'
  | 'slow_down'
  | 'access_denied'
  | 'expired_token'
  | 'invalid_grant'

const DEVICE_FLOW_ERROR_CODES: ReadonlySet<string> = new Set<DeviceFlowErrorCode>([
  'authorization_pending',
  'slow_down',
  'access_denied',
  'expired_token',
  'invalid_grant',
])

/**
 * Error thrown during device flow
 */
export class DeviceFlowError extends Error {
  constructor(
    public readonly code: DeviceFlowErrorCode,
    public readonly description?: string
  ) {
    super(description || code)
    this.name = 'DeviceFlowError'
  }
}

/**
 * Options for the DeviceFlow client
 */
export interface DeviceFlowOptions {
  /** OAuth client ID registered with id.org.ai (default: {@link DEFAULT_CLIENT_ID}) */
  clientId?: string
  /**
   * OAuth origin. Only `https://id.org.ai` (default) and the legacy alias
   * `https://oauth.do` are accepted — see `resolveOAuthBaseUrl`.
   */
  oauthBaseUrl?: string
  /**
   * @deprecated Ignored. id.org.ai's device flow always requests
   * `openid profile email`; scopes are decided by the registered client.
   */
  scope?: string
  /**
   * @deprecated Ignored. id.org.ai uses the global `fetch`; in tests mock
   * `id.org.ai/cli/device` instead.
   */
  fetch?: typeof globalThis.fetch
  /** Polling interval in milliseconds (default: the server's `interval`, else 5000) */
  pollIntervalMs?: number
}

/**
 * Translate an error thrown by `id.org.ai/cli/device` into a {@link DeviceFlowError}.
 *
 * id.org.ai reports outcomes as plain `Error`s with stable message prefixes
 * ("Access denied by user", "Device code expired", "Device authorization
 * expired", "Token polling failed: <code>", "Device authorization failed:
 * <status> - <body>"); this keeps rpc.do callers on the RFC 8628 codes.
 *
 * @param error - Anything thrown by `authorizeDevice` / `pollForTokens`
 * @returns The equivalent {@link DeviceFlowError} (passed through if already one)
 */
export function toDeviceFlowError(error: unknown): DeviceFlowError {
  if (error instanceof DeviceFlowError) return error
  const message = error instanceof Error ? error.message : String(error)

  if (/access denied/i.test(message)) return new DeviceFlowError('access_denied', message)
  if (/expired/i.test(message)) return new DeviceFlowError('expired_token', message)

  const polling = /^Token polling failed: ([a-z_]+)/i.exec(message)
  if (polling?.[1] && DEVICE_FLOW_ERROR_CODES.has(polling[1])) {
    return new DeviceFlowError(polling[1] as DeviceFlowErrorCode, message)
  }

  const authorization = /^Device authorization failed: \d+ - (.*)$/s.exec(message)
  if (authorization?.[1]) {
    try {
      const body = JSON.parse(authorization[1]) as { error?: string; error_description?: string }
      if (body.error && DEVICE_FLOW_ERROR_CODES.has(body.error)) {
        return new DeviceFlowError(body.error as DeviceFlowErrorCode, body.error_description ?? message)
      }
    } catch {
      // Not a JSON body — fall through
    }
  }

  return new DeviceFlowError('invalid_grant', message || 'Unknown error during device flow')
}

/**
 * Device Flow - OAuth 2.0 Device Authorization Grant against id.org.ai
 *
 * Used for CLI authentication where the user completes auth in a browser.
 *
 * @example
 * ```typescript
 * const flow = new DeviceFlow({ clientId: 'id_org_ai_cli' })
 *
 * // Step 1: Get device code
 * const deviceCode = await flow.requestDeviceCode()
 * console.log(`Go to ${deviceCode.verification_uri} and enter: ${deviceCode.user_code}`)
 *
 * // Step 2: Poll for token
 * const tokens = await flow.pollForToken(deviceCode.device_code)
 * console.log(`Logged in! Token: ${tokens.access_token}`)
 * ```
 */
export class DeviceFlow {
  /** The OAuth client id this flow authenticates as */
  public readonly clientId: string
  /** The origin id.org.ai will call for this flow */
  public readonly oauthBaseUrl: string
  private readonly pollIntervalMs: number | undefined
  private lastInterval: number | undefined
  private lastExpiresIn: number | undefined

  constructor(options: DeviceFlowOptions = {}) {
    this.clientId = options.clientId ?? DEFAULT_CLIENT_ID
    this.oauthBaseUrl = resolveOAuthBaseUrl(options.oauthBaseUrl)
    this.pollIntervalMs = options.pollIntervalMs
  }

  /**
   * Request a device code from id.org.ai
   * @returns DeviceCodeResponse containing user_code and verification_uri
   * @throws DeviceFlowError when id.org.ai rejects the request
   */
  async requestDeviceCode(): Promise<DeviceCodeResponse> {
    try {
      const response = await authorizeDevice(this.clientId)
      this.lastInterval = response.interval
      this.lastExpiresIn = response.expires_in
      return response
    } catch (error) {
      throw toDeviceFlowError(error)
    }
  }

  /**
   * Poll id.org.ai for a token until authorization is complete
   *
   * `authorization_pending` and `slow_down` are handled inside id.org.ai's
   * poller (it honours the server's interval and RFC 8628 back-off).
   *
   * @param deviceCode - The device_code from requestDeviceCode()
   * @returns DeviceTokenResponse on successful authorization
   * @throws DeviceFlowError on access_denied, expired_token, or other errors
   */
  async pollForToken(deviceCode: string): Promise<DeviceTokenResponse> {
    const intervalSeconds =
      this.pollIntervalMs !== undefined ? Math.max(1, this.pollIntervalMs / 1000) : (this.lastInterval ?? 5)
    const expiresIn = this.lastExpiresIn ?? 600

    try {
      const response = await pollForTokens(this.clientId, deviceCode, intervalSeconds, expiresIn)
      const result: DeviceTokenResponse = {
        access_token: response.access_token,
        token_type: response.token_type ?? 'Bearer',
        expires_in: response.expires_in ?? DEFAULT_TOKEN_TTL_SECONDS,
      }
      if (response.refresh_token !== undefined) result.refresh_token = response.refresh_token
      if (response.scope !== undefined) result.scope = response.scope
      return result
    } catch (error) {
      throw toDeviceFlowError(error)
    }
  }
}
