/**
 * @module rpc.do/auth/token-store
 *
 * Persistent OAuth token storage — an adapter over id.org.ai's shared store.
 *
 * {@link TokenStore} keeps the rpc.do `ITokenStore` contract
 * (`getTokens` / `saveTokens` / `deleteTokens` / `isTokenExpired`, snake_case
 * `StoredTokens`) but reads and writes through `id.org.ai/cli/storage`, so by
 * default tokens live in `~/.id.org.ai/token` next to every other id.org.ai
 * consumer (`npx id.org.ai login`, oauth.do, auto.dev, ...). A token file left
 * behind by older rpc.do releases at `~/.do/tokens.json` is migrated into the
 * shared store the first time the store is touched.
 *
 * @example
 * ```typescript
 * import { TokenStore } from 'rpc.do'
 *
 * const store = new TokenStore()
 *
 * // Save tokens after login
 * await store.saveTokens({
 *   access_token: 'eyJ...',
 *   refresh_token: 'dGhp...',
 *   expires_at: Date.now() + 3600000,
 *   client_id: 'id_org_ai_cli',
 * })
 *
 * // Check if logged in
 * const tokens = await store.getTokens()
 * if (tokens && !await store.isTokenExpired()) {
 *   console.log('Logged in!')
 * }
 *
 * // Logout
 * await store.deleteTokens()
 * ```
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { createStorage, type StoredTokenData, type TokenStorage } from 'id.org.ai/cli/storage'
import { CANONICAL_TOKEN_DIRNAME, COMPATIBLE_TOKEN_DIRNAMES, TOKEN_FILE_NAME } from 'id.org.ai/auth'

/**
 * Stored token data format
 */
export interface StoredTokens {
  /** OAuth access token */
  access_token: string
  /** OAuth refresh token (empty string when the server issued none) */
  refresh_token: string
  /** Token expiration timestamp (Unix milliseconds); {@link TOKEN_NEVER_EXPIRES} when unknown */
  expires_at: number
  /**
   * OAuth client id the tokens were issued to. id.org.ai binds refresh tokens
   * to their issuing client, so refreshes are sent under this id when present.
   */
  client_id?: string
}

/**
 * Token store interface for dependency injection
 */
export interface ITokenStore {
  getTokens(): Promise<StoredTokens | null>
  saveTokens(tokens: StoredTokens): Promise<void>
  deleteTokens(): Promise<void>
  isTokenExpired(): Promise<boolean>
}

/**
 * Options for {@link TokenStore}
 */
export interface TokenStoreOptions {
  /**
   * Legacy rpc.do token file to migrate into the store once.
   *
   * Defaults to `~/.do/tokens.json` when the store uses the shared default
   * path. A custom `tokensPath` is upgraded in place without importing the
   * default login. Pass `null` to disable migration explicitly.
   */
  legacyTokensPath?: string | null
}

/**
 * `expires_at` value used for tokens with no recorded expiry (for example an
 * API key stored with `npx id.org.ai login --api-key`). Such tokens are never
 * reported as expired.
 */
export const TOKEN_NEVER_EXPIRES = Number.MAX_SAFE_INTEGER

/**
 * Get the default path for token storage.
 *
 * Returns id.org.ai's shared token file, `~/.id.org.ai/token`. id.org.ai also
 * mirrors writes to `~/.oauth.do/token` for older consumers.
 *
 * @returns The default token file path
 *
 * @example
 * ```typescript
 * import { getDefaultTokensPath } from 'rpc.do'
 *
 * console.log(getDefaultTokensPath())
 * // => "/home/user/.id.org.ai/token" (Linux)
 * // => "/Users/user/.id.org.ai/token" (macOS)
 * ```
 */
export function getDefaultTokensPath(): string {
  return path.join(os.homedir(), CANONICAL_TOKEN_DIRNAME, TOKEN_FILE_NAME)
}

/**
 * Get the path older rpc.do releases stored tokens at: `~/.do/tokens.json`.
 *
 * {@link TokenStore} migrates this file into the shared id.org.ai store once
 * and then replaces it with a `tokens.json.migrated` note.
 *
 * @returns The legacy tokens file path
 */
export function getLegacyTokensPath(): string {
  return path.join(os.homedir(), '.do', 'tokens.json')
}

/**
 * Data shape written to the shared store. `clientId` is recorded by newer
 * id.org.ai releases; older ones ignore the extra field but preserve it on
 * disk because the whole file is round-tripped as JSON.
 */
type SharedTokenData = StoredTokenData & { clientId?: string }

function toSharedTokenData(tokens: StoredTokens): SharedTokenData {
  const data: SharedTokenData = { accessToken: tokens.access_token }
  if (tokens.refresh_token) data.refreshToken = tokens.refresh_token
  if (Number.isFinite(tokens.expires_at) && tokens.expires_at !== TOKEN_NEVER_EXPIRES) {
    data.expiresAt = tokens.expires_at
  }
  if (tokens.client_id) data.clientId = tokens.client_id
  return data
}

function fromSharedTokenData(data: SharedTokenData): StoredTokens {
  const tokens: StoredTokens = {
    access_token: data.accessToken,
    refresh_token: data.refreshToken ?? '',
    expires_at: typeof data.expiresAt === 'number' ? data.expiresAt : TOKEN_NEVER_EXPIRES,
  }
  if (typeof data.clientId === 'string' && data.clientId) tokens.client_id = data.clientId
  return tokens
}

/**
 * Parse a legacy `~/.do/tokens.json` file. Returns null when the file is
 * missing or not in the rpc.do format (those files are left untouched).
 */
function readLegacyTokens(legacyPath: string): StoredTokens | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(legacyPath, 'utf-8'))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  if (typeof record['access_token'] !== 'string' || !record['access_token']) return null

  const tokens: StoredTokens = {
    access_token: record['access_token'],
    refresh_token: typeof record['refresh_token'] === 'string' ? record['refresh_token'] : '',
    expires_at: typeof record['expires_at'] === 'number' ? record['expires_at'] : TOKEN_NEVER_EXPIRES,
  }
  if (typeof record['client_id'] === 'string' && record['client_id']) tokens.client_id = record['client_id']
  return tokens
}

// Stage the new format beside the original so a failed conversion leaves it
// intact. Resolve symlinks first to preserve both the link and its target.
function upgradeInPlace(filename: string, tokens: StoredTokens): void {
  const target = fs.realpathSync(filename)
  const tempDir = fs.mkdtempSync(path.join(path.dirname(target), '.rpc-do-'))
  try {
    const temp = path.join(tempDir, TOKEN_FILE_NAME)
    fs.writeFileSync(temp, JSON.stringify(toSharedTokenData(tokens)), { mode: 0o600 })
    fs.renameSync(temp, target)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * Token Store - rpc.do's view of id.org.ai's shared token store
 *
 * Wraps `createStorage()` from `id.org.ai/cli/storage`. With no arguments it
 * uses the shared `~/.id.org.ai/token` file (0600, directory 0700); with a
 * path it uses that file instead, which is what tests and sandboxes want.
 *
 * @example
 * ```typescript
 * const store = new TokenStore()
 * const tokens = await store.getTokens()
 * if (tokens && !await store.isTokenExpired()) {
 *   // Use tokens.access_token
 * }
 * ```
 */
export class TokenStore implements ITokenStore {
  private readonly storage: TokenStorage
  private readonly storagePaths: string[]
  private readonly legacyTokensPath: string | null
  private migration: Promise<void> | null = null

  constructor(tokensPath?: string, options: TokenStoreOptions = {}) {
    this.storage = createStorage(tokensPath)
    const customPath = tokensPath?.startsWith('~/') ? path.join(os.homedir(), tokensPath.slice(2)) : tokensPath
    this.storagePaths = customPath
      ? [customPath]
      : COMPATIBLE_TOKEN_DIRNAMES.map((dir) => path.join(os.homedir(), dir, TOKEN_FILE_NAME))
    if (options.legacyTokensPath !== undefined) {
      this.legacyTokensPath = options.legacyTokensPath
    } else {
      this.legacyTokensPath = customPath || getLegacyTokensPath()
    }
  }

  /**
   * Get stored tokens from the shared store
   * @returns StoredTokens if they exist, null otherwise
   */
  async getTokens(): Promise<StoredTokens | null> {
    await this.migrateLegacyTokens()
    const data = await this.storage.getTokenData()
    return data?.accessToken ? fromSharedTokenData(data) : null
  }

  /**
   * Save tokens to the shared store
   *
   * id.org.ai creates the directory with mode 0700 and writes the file with
   * mode 0600 (owner read/write only).
   * @param tokens - The tokens to save
   * @throws Error if save fails
   */
  async saveTokens(tokens: StoredTokens): Promise<void> {
    await this.migrateLegacyTokens()
    await this.storage.setTokenData(toSharedTokenData(tokens))
  }

  /**
   * Delete stored tokens (and any not-yet-migrated legacy file)
   */
  async deleteTokens(): Promise<void> {
    await this.migrateLegacyTokens()
    try {
      await this.storage.removeToken()
    } catch {
      // Ignore errors when deleting
    }
  }

  /**
   * Check if the stored token is expired
   * Returns true if no token exists or if the token has expired
   * @param bufferMs - Buffer time in ms to consider token expired before actual expiry (default: 60000 = 1 minute)
   */
  async isTokenExpired(bufferMs: number = 60000): Promise<boolean> {
    const tokens = await this.getTokens()
    if (!tokens) {
      return true
    }
    if (tokens.expires_at === TOKEN_NEVER_EXPIRES) {
      return false
    }
    // Consider token expired if it will expire within the buffer time
    return Date.now() >= tokens.expires_at - bufferMs
  }

  /**
   * One-time migration of a legacy `~/.do/tokens.json` into the shared store.
   *
   * - If the legacy file is a storage destination, upgrade it in place.
   * - If the shared store is empty, the legacy tokens are copied into it.
   * - If the shared store already holds tokens, the legacy file is stale and
   *   is not copied.
   * - A separate legacy file is deleted and replaced by a
   *   `tokens.json.migrated` note so the migration never repeats and a user
   *   looking for the old file learns where the tokens went.
   *
   * Files that are not in the rpc.do format are left untouched. Failures are
   * swallowed: migration must never make the store unusable.
   */
  private migrateLegacyTokens(): Promise<void> {
    if (!this.migration) {
      this.migration = this.runLegacyMigration().catch(() => undefined)
    }
    return this.migration
  }

  private async runLegacyMigration(): Promise<void> {
    const legacyPath = this.legacyTokensPath
    if (!legacyPath || !fs.existsSync(legacyPath)) return

    const legacy = readLegacyTokens(legacyPath)
    if (!legacy) return

    const source = fs.realpathSync(legacyPath)
    if (this.storagePaths.some((file) => fs.existsSync(file) && fs.realpathSync(file) === source)) {
      upgradeInPlace(source, legacy)
      return
    }

    const existing = await this.storage.getTokenData()
    if (!existing?.accessToken) {
      await this.storage.setTokenData(toSharedTokenData(legacy))
    }

    fs.unlinkSync(legacyPath)
    fs.writeFileSync(
      `${legacyPath}.migrated`,
      [
        `rpc.do moved its OAuth tokens into the shared id.org.ai token store on ${new Date().toISOString()}.`,
        `The active file is ${this.storagePaths[0]} (default: ${getDefaultTokensPath()} for \`npx id.org.ai login\` / \`logout\`).`,
        'This note only records that the migration ran; it is safe to delete.',
        '',
      ].join('\n'),
      { mode: 0o600 }
    )
  }
}
