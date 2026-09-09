/**
 * Token Store Security Tests
 *
 * TokenStore delegates to id.org.ai's SecureFileTokenStorage. These tests pin
 * the guarantees rpc.do relies on from it:
 * - File permissions (0600 for the token file, 0700 for the directory)
 * - Complete, valid JSON on disk with no temp files left behind
 * - Failures surface as errors (no silent success) and a missing file is null
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

describe('TokenStore Security', () => {
  let tempDir: string
  let tokensPath: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-security-test-'))
    tokensPath = path.join(tempDir, 'token')
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  describe('file permissions', () => {
    it('should create tokens file with 0600 permissions (owner read/write only)', async () => {
      const { TokenStore } = await import('../auth/token-store')

      const tokenStore = new TokenStore(tokensPath)
      await tokenStore.saveTokens({
        access_token: 'test-token',
        refresh_token: 'test-refresh',
        expires_at: Date.now() + 3600000,
      })

      const stats = fs.statSync(tokensPath)
      const mode = stats.mode & 0o777
      expect(mode).toBe(0o600) // Owner read/write only
    })

    it('should create directory with 0700 permissions (owner rwx only)', async () => {
      const { TokenStore } = await import('../auth/token-store')

      // Create a nested path to test directory creation
      const nestedDir = path.join(tempDir, 'nested', '.id.org.ai')
      const nestedTokensPath = path.join(nestedDir, 'token')

      const tokenStore = new TokenStore(nestedTokensPath)
      await tokenStore.saveTokens({
        access_token: 'test-token',
        refresh_token: 'test-refresh',
        expires_at: Date.now() + 3600000,
      })

      const stats = fs.statSync(nestedDir)
      const mode = stats.mode & 0o777
      expect(mode).toBe(0o700) // Owner rwx only
    })

    it('should maintain 0600 permissions when updating existing tokens', async () => {
      const { TokenStore } = await import('../auth/token-store')

      const tokenStore = new TokenStore(tokensPath)

      // First save
      await tokenStore.saveTokens({
        access_token: 'first-token',
        refresh_token: 'first-refresh',
        expires_at: Date.now() + 3600000,
      })

      // Second save (update)
      await tokenStore.saveTokens({
        access_token: 'second-token',
        refresh_token: 'second-refresh',
        expires_at: Date.now() + 7200000,
      })

      const stats = fs.statSync(tokensPath)
      const mode = stats.mode & 0o777
      expect(mode).toBe(0o600)
    })

    it('should write the migration note without secrets and with owner-only permissions', async () => {
      const { TokenStore } = await import('../auth/token-store')

      const legacyPath = path.join(tempDir, '.do', 'tokens.json')
      fs.mkdirSync(path.dirname(legacyPath), { recursive: true, mode: 0o700 })
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({ access_token: 'secret-access', refresh_token: 'secret-refresh', expires_at: Date.now() + 1000 }),
        { mode: 0o600 }
      )

      const tokenStore = new TokenStore(tokensPath, { legacyTokensPath: legacyPath })
      await tokenStore.getTokens()

      const notePath = `${legacyPath}.migrated`
      expect(fs.existsSync(legacyPath)).toBe(false)
      expect(fs.statSync(notePath).mode & 0o777).toBe(0o600)
      const note = fs.readFileSync(notePath, 'utf-8')
      expect(note).not.toContain('secret-access')
      expect(note).not.toContain('secret-refresh')
      expect(fs.statSync(tokensPath).mode & 0o777).toBe(0o600)
    })
  })

  describe('complete writes', () => {
    it('should leave complete, valid JSON on disk', async () => {
      const { TokenStore } = await import('../auth/token-store')

      const tokenStore = new TokenStore(tokensPath)
      await tokenStore.saveTokens({
        access_token: 'atomic-test-token',
        refresh_token: 'atomic-test-refresh',
        expires_at: Date.now() + 3600000,
      })

      // File should be complete and valid JSON
      const content = fs.readFileSync(tokensPath, 'utf-8')
      expect(() => JSON.parse(content)).not.toThrow()

      const parsed = JSON.parse(content)
      expect(parsed.accessToken).toBe('atomic-test-token')
    })

    it('should not leave temp files after successful write', async () => {
      const { TokenStore } = await import('../auth/token-store')

      const tokenStore = new TokenStore(tokensPath)
      await tokenStore.saveTokens({
        access_token: 'test-token',
        refresh_token: 'test-refresh',
        expires_at: Date.now() + 3600000,
      })

      // Only the token file should exist in the directory
      const files = fs.readdirSync(tempDir)
      expect(files).toEqual(['token'])
    })
  })

  describe('error handling', () => {
    it('should throw descriptive error when save fails due to permissions', async () => {
      const { TokenStore } = await import('../auth/token-store')

      // Skip on Windows where permission model is different
      if (process.platform === 'win32') {
        return
      }

      // Create a read-only directory
      const readOnlyDir = path.join(tempDir, 'readonly')
      fs.mkdirSync(readOnlyDir, { mode: 0o500 })
      const readOnlyPath = path.join(readOnlyDir, 'token')

      const tokenStore = new TokenStore(readOnlyPath)

      try {
        await tokenStore.saveTokens({
          access_token: 'test',
          refresh_token: 'test',
          expires_at: Date.now() + 3600000,
        })
        expect.fail('Should have thrown an error')
      } catch (error) {
        expect(error instanceof Error).toBe(true)
        expect((error as Error).message).toMatch(/save|write|permission|EACCES/i)
      } finally {
        // Restore permissions for cleanup
        fs.chmodSync(readOnlyDir, 0o700)
      }
    })

    it('should return null for non-existent file (not throw)', async () => {
      const { TokenStore } = await import('../auth/token-store')

      const tokenStore = new TokenStore(path.join(tempDir, 'nonexistent'))
      const result = await tokenStore.getTokens()

      expect(result).toBeNull()
    })

    it('should treat a corrupt JSON file as no login rather than throwing', async () => {
      const { TokenStore } = await import('../auth/token-store')

      fs.writeFileSync(tokensPath, '{ not valid json {{{')

      const tokenStore = new TokenStore(tokensPath)
      expect(await tokenStore.getTokens()).toBeNull()
      expect(await tokenStore.isTokenExpired()).toBe(true)
    })
  })

  describe('shared-format compatibility', () => {
    it("reads a bare token written by `npx id.org.ai login --api-key`", async () => {
      const { TokenStore, TOKEN_NEVER_EXPIRES } = await import('../auth/token-store')

      fs.writeFileSync(tokensPath, 'sk_live_bare_token\n')

      const tokenStore = new TokenStore(tokensPath)
      const tokens = await tokenStore.getTokens()

      expect(tokens).toEqual({ access_token: 'sk_live_bare_token', refresh_token: '', expires_at: TOKEN_NEVER_EXPIRES })
      expect(await tokenStore.isTokenExpired()).toBe(false)
    })

    it('tolerates a token record with no refresh token', async () => {
      const { TokenStore } = await import('../auth/token-store')

      fs.writeFileSync(tokensPath, JSON.stringify({ accessToken: 'access', expiresAt: Date.now() + 3600000 }))

      const tokenStore = new TokenStore(tokensPath)
      const tokens = await tokenStore.getTokens()

      expect(tokens?.access_token).toBe('access')
      expect(tokens?.refresh_token).toBe('')
    })

    it('ignores a record without an access token', async () => {
      const { TokenStore } = await import('../auth/token-store')

      fs.writeFileSync(tokensPath, JSON.stringify({ refreshToken: 'refresh', expiresAt: Date.now() + 3600000 }))

      const tokenStore = new TokenStore(tokensPath)
      expect(await tokenStore.getTokens()).toBeNull()
    })
  })
})
