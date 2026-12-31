/**
 * @module rpc.do/auth/config
 *
 * Identity-stack configuration shared by the rpc.do auth adapters.
 *
 * rpc.do does not run its own OAuth server, device flow, or token store.
 * Every adapter in `rpc.do/auth` is a thin layer over the `id.org.ai` SDK
 * (`id.org.ai/cli/device`, `id.org.ai/cli/auth`, `id.org.ai/cli/storage`),
 * so a login made with `npx id.org.ai login` is visible to rpc.do and a
 * login made through rpc.do is visible to every other id.org.ai consumer.
 * This module holds the client id and the origin rules that keep the two
 * in agreement.
 */

import { CANONICAL_AUTH_ORIGIN, LEGACY_AUTH_ORIGIN, ID_ORG_AI_CLI_CLIENT_ID } from 'id.org.ai/auth'

/**
 * OAuth client id rpc.do authenticates as.
 *
 * id.org.ai binds refresh tokens to the client that issued them, so this must
 * be a client registered with id.org.ai (see `DEFAULT_OAUTH_CLIENTS` there).
 * No dedicated `rpc_do_cli` client is registered yet; until one is, rpc.do
 * shares `id_org_ai_cli`, which is also what keeps tokens written by
 * `npx id.org.ai login` refreshable from rpc.do.
 */
export const DEFAULT_CLIENT_ID: string = ID_ORG_AI_CLI_CLIENT_ID

/**
 * The OAuth origin every rpc.do auth call goes to: `https://id.org.ai`.
 */
export const DEFAULT_OAUTH_BASE_URL: string = CANONICAL_AUTH_ORIGIN

/**
 * Legacy alias for {@link DEFAULT_OAUTH_BASE_URL}. `https://oauth.do` is
 * served by id.org.ai, so older configs that name it keep working.
 */
export const LEGACY_OAUTH_BASE_URL: string = LEGACY_AUTH_ORIGIN

/**
 * Access-token lifetime (seconds) assumed when the server omits `expires_in`.
 */
export const DEFAULT_TOKEN_TTL_SECONDS = 3600

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/**
 * Resolve an `oauthBaseUrl` option to the origin the id.org.ai SDK will call.
 *
 * The id.org.ai SDK talks to exactly one origin — `ID_ORG_AI_URL` when set,
 * otherwise `https://id.org.ai` — so this only validates the option:
 * `undefined`, `https://id.org.ai`, the legacy alias `https://oauth.do`, and
 * the current `ID_ORG_AI_URL` value are accepted; anything else throws, since
 * the SDK could not honour it.
 *
 * @param oauthBaseUrl - The option as passed by the caller
 * @returns The origin id.org.ai will actually use
 * @throws Error when the URL is not one id.org.ai serves
 */
export function resolveOAuthBaseUrl(oauthBaseUrl?: string): string {
  const override = process.env['ID_ORG_AI_URL']
  const effective = override ? stripTrailingSlash(override) : DEFAULT_OAUTH_BASE_URL
  if (oauthBaseUrl === undefined) return effective

  const requested = stripTrailingSlash(oauthBaseUrl)
  if (requested === DEFAULT_OAUTH_BASE_URL || requested === LEGACY_OAUTH_BASE_URL || requested === effective) {
    return effective
  }

  throw new Error(
    `rpc.do auth is built on id.org.ai: oauthBaseUrl must be ${DEFAULT_OAUTH_BASE_URL} ` +
      `(or the legacy alias ${LEGACY_OAUTH_BASE_URL}), got ${oauthBaseUrl}. ` +
      'To point the whole stack at another id.org.ai deployment, set ID_ORG_AI_URL before importing.'
  )
}
