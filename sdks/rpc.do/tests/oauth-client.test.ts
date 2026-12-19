// OAuth Client Integration Tests for rpc.do
//
// rpc.do's auth module is a thin adapter over the id.org.ai SDK, so these
// tests mock `id.org.ai/cli/device` and `id.org.ai/cli/auth` and exercise the
// real `id.org.ai/cli/storage` against temp files. Nothing here touches the
// real ~/.id.org.ai/token or ~/.do/tokens.json.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

vi.mock('id.org.ai/cli/device', () => ({
  authorizeDevice: vi.fn(),
  pollForTokens: vi.fn(),
}))

vi.mock('id.org.ai/cli/auth', () => ({
  refreshAccessToken: vi.fn(),
  ensureValidToken: vi.fn(),
  getUser: vi.fn(),
  logout: vi.fn(),
}))

import { authorizeDevice, pollForTokens } from 'id.org.ai/cli/device'
import { refreshAccessToken } from 'id.org.ai/cli/auth'

const mockAuthorizeDevice = vi.mocked(authorizeDevice)
const mockPollForTokens = vi.mocked(pollForTokens)
const mockRefreshAccessToken = vi.mocked(refreshAccessToken)

const deviceCodeResponse = {
  device_code: 'device-123',
  user_code: 'ABCD-1234',
  verification_uri: 'https://id.org.ai/device',
  verification_uri_complete: 'https://id.org.ai/device?user_code=ABCD-1234',
  expires_in: 600,
  interval: 5,
}

beforeEach(() => {
  mockAuthorizeDevice.mockReset()
  mockPollForTokens.mockReset()
  mockRefreshAccessToken.mockReset()
})

// ============================================================================
// Token Store Tests
// ============================================================================

describe('TokenStore', () => {
  let testDir: string
  let testTokensPath: string

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-do-token-store-'))
    testTokensPath = path.join(testDir, 'token')
  })

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true })
  })

  it('defaults to the shared id.org.ai token file, not ~/.do/tokens.json', async () => {
    const { getDefaultTokensPath, getLegacyTokensPath } = await import('../auth/token-store')

    expect(getDefaultTokensPath()).toBe(path.join(os.homedir(), '.id.org.ai', 'token'))
    expect(getLegacyTokensPath()).toBe(path.join(os.homedir(), '.do', 'tokens.json'))
  })

  it("reads id.org.ai's on-disk format (camelCase) into rpc.do's StoredTokens", async () => {
    const { TokenStore } = await import('../auth/token-store')

    const expiresAt = Date.now() + 3600000
    fs.writeFileSync(
      testTokensPath,
      JSON.stringify({
        accessToken: 'test-access-token',
        refreshToken: 'test-refresh-token',
        expiresAt,
        clientId: 'oauth_do_cli',
      })
    )

    const store = new TokenStore(testTokensPath)
    const result = await store.getTokens()

    expect(result).toEqual({
      access_token: 'test-access-token',
      refresh_token: 'test-refresh-token',
      expires_at: expiresAt,
      client_id: 'oauth_do_cli',
    })
  })

  it('should return null when no tokens exist', async () => {
    const { TokenStore } = await import('../auth/token-store')

    const store = new TokenStore(testTokensPath)
    const result = await store.getTokens()

    expect(result).toBeNull()
  })

  it("writes id.org.ai's on-disk format so `npx id.org.ai` sees the same login", async () => {
    const { TokenStore } = await import('../auth/token-store')

    const expiresAt = Date.now() + 3600000
    const store = new TokenStore(testTokensPath)
    await store.saveTokens({
      access_token: 'new-access-token',
      refresh_token: 'new-refresh-token',
      expires_at: expiresAt,
      client_id: 'id_org_ai_cli',
    })

    expect(fs.existsSync(testTokensPath)).toBe(true)
    const content = JSON.parse(fs.readFileSync(testTokensPath, 'utf-8'))
    expect(content).toEqual({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      expiresAt,
      clientId: 'id_org_ai_cli',
    })
  })

  it('should create directory if it does not exist', async () => {
    const { TokenStore } = await import('../auth/token-store')

    const nestedPath = path.join(testDir, 'nested', '.id.org.ai', 'token')
    const store = new TokenStore(nestedPath)
    await store.saveTokens({
      access_token: 'test-token',
      refresh_token: 'test-refresh',
      expires_at: Date.now() + 3600000,
    })

    expect(fs.existsSync(nestedPath)).toBe(true)
  })

  it('should delete tokens', async () => {
    const { TokenStore } = await import('../auth/token-store')

    fs.writeFileSync(testTokensPath, JSON.stringify({ accessToken: 'test' }))

    const store = new TokenStore(testTokensPath)
    await store.deleteTokens()

    expect(fs.existsSync(testTokensPath)).toBe(false)
  })

  it('should check if token is expired', async () => {
    const { TokenStore } = await import('../auth/token-store')

    fs.writeFileSync(
      testTokensPath,
      JSON.stringify({ accessToken: 'expired-token', refreshToken: 'test-refresh', expiresAt: Date.now() - 1000 })
    )

    const store = new TokenStore(testTokensPath)
    expect(await store.isTokenExpired()).toBe(true)
  })

  it('should return false for non-expired token', async () => {
    const { TokenStore } = await import('../auth/token-store')

    fs.writeFileSync(
      testTokensPath,
      JSON.stringify({ accessToken: 'valid-token', refreshToken: 'test-refresh', expiresAt: Date.now() + 3600000 })
    )

    const store = new TokenStore(testTokensPath)
    expect(await store.isTokenExpired()).toBe(false)
  })

  it('treats a token with no recorded expiry (e.g. an API key) as never expired', async () => {
    const { TokenStore, TOKEN_NEVER_EXPIRES } = await import('../auth/token-store')

    fs.writeFileSync(testTokensPath, JSON.stringify({ accessToken: 'api-key' }))

    const store = new TokenStore(testTokensPath)
    const tokens = await store.getTokens()

    expect(tokens).toEqual({ access_token: 'api-key', refresh_token: '', expires_at: TOKEN_NEVER_EXPIRES })
    expect(await store.isTokenExpired()).toBe(false)

    // A never-expires token round-trips without inventing an expiresAt
    await store.saveTokens(tokens!)
    expect(JSON.parse(fs.readFileSync(testTokensPath, 'utf-8'))).toEqual({ accessToken: 'api-key' })
  })

  describe('legacy ~/.do/tokens.json migration', () => {
    let legacyPath: string

    beforeEach(() => {
      legacyPath = path.join(testDir, '.do', 'tokens.json')
      fs.mkdirSync(path.dirname(legacyPath), { recursive: true })
    })

    it.each(['implicit', 'explicit', 'symlink'])('converts a custom file in place (%s path)', async (kind) => {
      const { TokenStore } = await import('../auth/token-store')
      const tokens = { access_token: 'old', refresh_token: 'previous', expires_at: 12345, client_id: 'auto_dev_cli' }
      fs.writeFileSync(testTokensPath, JSON.stringify(tokens))
      if (kind === 'symlink') fs.symlinkSync(testTokensPath, legacyPath)
      const options = kind === 'implicit' ? {} : { legacyTokensPath: kind === 'symlink' ? legacyPath : testTokensPath }
      const store = new TokenStore(testTokensPath, options)

      expect(await store.getTokens()).toEqual(tokens)
      expect(await new TokenStore(testTokensPath, options).getTokens()).toEqual(tokens)
      expect(JSON.parse(fs.readFileSync(testTokensPath, 'utf8'))).toEqual({
        accessToken: 'old', refreshToken: 'previous', expiresAt: 12345, clientId: 'auto_dev_cli',
      })
      expect(fs.existsSync(testTokensPath + '.migrated')).toBe(false)
      if (kind === 'symlink') expect(fs.lstatSync(legacyPath).isSymbolicLink()).toBe(true)
    })

    it('copies a legacy rpc.do token file into the shared store once, then retires it', async () => {
      const { TokenStore } = await import('../auth/token-store')

      const expiresAt = Date.now() + 3600000
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({ access_token: 'legacy-access', refresh_token: 'legacy-refresh', expires_at: expiresAt })
      )

      const store = new TokenStore(testTokensPath, { legacyTokensPath: legacyPath })
      const tokens = await store.getTokens()

      // Migrated into the shared store, in id.org.ai's format
      expect(tokens).toEqual({ access_token: 'legacy-access', refresh_token: 'legacy-refresh', expires_at: expiresAt })
      expect(JSON.parse(fs.readFileSync(testTokensPath, 'utf-8'))).toEqual({
        accessToken: 'legacy-access',
        refreshToken: 'legacy-refresh',
        expiresAt,
      })

      // Legacy file is gone; a note explains where the tokens went
      expect(fs.existsSync(legacyPath)).toBe(false)
      const note = fs.readFileSync(`${legacyPath}.migrated`, 'utf-8')
      expect(note).toContain('.id.org.ai/token')
      expect(note).toContain('npx id.org.ai login')
    })

    it('does not overwrite an existing shared login with stale legacy tokens', async () => {
      const { TokenStore } = await import('../auth/token-store')

      fs.writeFileSync(testTokensPath, JSON.stringify({ accessToken: 'shared', refreshToken: 'shared-r' }))
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({ access_token: 'legacy', refresh_token: 'legacy-r', expires_at: Date.now() + 1000 })
      )

      const store = new TokenStore(testTokensPath, { legacyTokensPath: legacyPath })
      const tokens = await store.getTokens()

      expect(tokens?.access_token).toBe('shared')
      expect(fs.existsSync(legacyPath)).toBe(false)
      expect(fs.existsSync(`${legacyPath}.migrated`)).toBe(true)
    })

    it('leaves a legacy file it cannot parse untouched', async () => {
      const { TokenStore } = await import('../auth/token-store')

      fs.writeFileSync(legacyPath, 'not json')

      const store = new TokenStore(testTokensPath, { legacyTokensPath: legacyPath })
      expect(await store.getTokens()).toBeNull()
      expect(fs.readFileSync(legacyPath, 'utf-8')).toBe('not json')
      expect(fs.existsSync(`${legacyPath}.migrated`)).toBe(false)
    })

    it('does not import unrelated legacy files when a custom token path is used', async () => {
      const { TokenStore } = await import('../auth/token-store')

      fs.writeFileSync(
        legacyPath,
        JSON.stringify({ access_token: 'legacy', refresh_token: 'legacy-r', expires_at: Date.now() + 1000 })
      )

      const store = new TokenStore(testTokensPath)
      expect(await store.getTokens()).toBeNull()
      expect(fs.existsSync(legacyPath)).toBe(true)
    })

    it('can be disabled explicitly', async () => {
      const { TokenStore } = await import('../auth/token-store')

      fs.writeFileSync(
        legacyPath,
        JSON.stringify({ access_token: 'legacy', refresh_token: 'legacy-r', expires_at: Date.now() + 1000 })
      )

      const store = new TokenStore(testTokensPath, { legacyTokensPath: null })
      expect(await store.getTokens()).toBeNull()
      expect(fs.existsSync(legacyPath)).toBe(true)
    })
  })
})

// ============================================================================
// Device Flow Tests
// ============================================================================

describe('DeviceFlow', () => {
  it('defaults to the id_org_ai_cli client against https://id.org.ai', async () => {
    const { DeviceFlow } = await import('../auth/device-flow')
    const { DEFAULT_CLIENT_ID } = await import('../auth/config')

    const flow = new DeviceFlow()

    expect(DEFAULT_CLIENT_ID).toBe('id_org_ai_cli')
    expect(flow.clientId).toBe('id_org_ai_cli')
    expect(flow.oauthBaseUrl).toBe('https://id.org.ai')
  })

  it('accepts https://oauth.do as a legacy alias of id.org.ai', async () => {
    const { DeviceFlow } = await import('../auth/device-flow')

    const flow = new DeviceFlow({ clientId: 'test-client', oauthBaseUrl: 'https://oauth.do/' })

    expect(flow.oauthBaseUrl).toBe('https://id.org.ai')
  })

  it('rejects origins id.org.ai cannot serve', async () => {
    const { DeviceFlow } = await import('../auth/device-flow')

    expect(() => new DeviceFlow({ oauthBaseUrl: 'https://github.com/login/oauth' })).toThrow(/id\.org\.ai/)
  })

  it("requests the device code from id.org.ai's authorizeDevice", async () => {
    const { DeviceFlow } = await import('../auth/device-flow')

    mockAuthorizeDevice.mockResolvedValueOnce(deviceCodeResponse)

    const flow = new DeviceFlow({ clientId: 'test-client' })
    const result = await flow.requestDeviceCode()

    expect(mockAuthorizeDevice).toHaveBeenCalledWith('test-client')
    expect(result.device_code).toBe('device-123')
    expect(result.user_code).toBe('ABCD-1234')
    expect(result.verification_uri).toBe('https://id.org.ai/device')
    expect(result.verification_uri_complete).toBe('https://id.org.ai/device?user_code=ABCD-1234')
  })

  it("polls id.org.ai with the server's interval and expiry from the device code", async () => {
    const { DeviceFlow } = await import('../auth/device-flow')

    mockAuthorizeDevice.mockResolvedValueOnce({ ...deviceCodeResponse, interval: 7, expires_in: 300 })
    mockPollForTokens.mockResolvedValueOnce({
      access_token: 'access-123',
      refresh_token: 'refresh-456',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'openid profile email',
    })

    const flow = new DeviceFlow({ clientId: 'test-client' })
    const code = await flow.requestDeviceCode()
    const result = await flow.pollForToken(code.device_code)

    expect(mockPollForTokens).toHaveBeenCalledWith('test-client', 'device-123', 7, 300)
    expect(result).toEqual({
      access_token: 'access-123',
      refresh_token: 'refresh-456',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'openid profile email',
    })
  })

  it('honours pollIntervalMs and fills in defaults for a sparse token response', async () => {
    const { DeviceFlow } = await import('../auth/device-flow')

    mockPollForTokens.mockResolvedValueOnce({ access_token: 'access-123', token_type: 'Bearer' })

    const flow = new DeviceFlow({ clientId: 'test-client', pollIntervalMs: 2000 })
    const result = await flow.pollForToken('device-123')

    expect(mockPollForTokens).toHaveBeenCalledWith('test-client', 'device-123', 2, 600)
    expect(result.expires_in).toBe(3600)
    expect(result.refresh_token).toBeUndefined()
  })

  it('maps "Access denied by user" to DeviceFlowError access_denied', async () => {
    const { DeviceFlow, DeviceFlowError } = await import('../auth/device-flow')

    mockPollForTokens.mockRejectedValueOnce(new Error('Access denied by user'))

    const flow = new DeviceFlow({ clientId: 'test-client' })
    const error = await flow.pollForToken('device-123').catch((e: unknown) => e)

    expect(error).toBeInstanceOf(DeviceFlowError)
    expect((error as InstanceType<typeof DeviceFlowError>).code).toBe('access_denied')
  })

  it('maps expired device codes to DeviceFlowError expired_token', async () => {
    const { DeviceFlow, DeviceFlowError } = await import('../auth/device-flow')

    mockPollForTokens
      .mockRejectedValueOnce(new Error('Device code expired'))
      .mockRejectedValueOnce(new Error('Device authorization expired. Please try again.'))

    const flow = new DeviceFlow({ clientId: 'test-client' })

    for (let i = 0; i < 2; i++) {
      const error = await flow.pollForToken('device-123').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(DeviceFlowError)
      expect((error as InstanceType<typeof DeviceFlowError>).code).toBe('expired_token')
    }
  })

  it('maps other id.org.ai errors to RFC 8628 codes when it can', async () => {
    const { DeviceFlow, DeviceFlowError, toDeviceFlowError } = await import('../auth/device-flow')

    mockAuthorizeDevice.mockRejectedValueOnce(
      new Error('Device authorization failed: 400 - {"error":"invalid_grant","error_description":"unknown client"}')
    )

    const flow = new DeviceFlow({ clientId: 'test-client' })
    const error = await flow.requestDeviceCode().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(DeviceFlowError)
    expect((error as InstanceType<typeof DeviceFlowError>).code).toBe('invalid_grant')
    expect((error as InstanceType<typeof DeviceFlowError>).description).toBe('unknown client')

    expect(toDeviceFlowError(new Error('Token polling failed: slow_down')).code).toBe('slow_down')
    expect(toDeviceFlowError(new Error('something else')).code).toBe('invalid_grant')
    const passthrough = new DeviceFlowError('access_denied', 'nope')
    expect(toDeviceFlowError(passthrough)).toBe(passthrough)
  })
})

// ============================================================================
// Auth Transport Tests
// ============================================================================

describe('AuthTransport', () => {
  let mockFetch: ReturnType<typeof vi.fn>

  beforeEach(() => {
    mockFetch = vi.fn()
  })

  it('should attach Authorization header when token is available', async () => {
    const { AuthTransport } = await import('../auth/auth-transport')

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ result: 'test' }),
      headers: new Headers(),
    })

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue({
        access_token: 'test-token',
        refresh_token: 'refresh-token',
        expires_at: Date.now() + 3600000,
      }),
      isTokenExpired: vi.fn().mockResolvedValue(false),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const transport = new AuthTransport({
      url: 'https://api.example.com',
      tokenStore: mockTokenStore,
      fetch: mockFetch,
    })

    await transport.send({ method: 'test', args: [] })

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
        }),
      })
    )
  })

  it('should not attach Authorization header when no token is available', async () => {
    const { AuthTransport } = await import('../auth/auth-transport')

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ result: 'test' }),
      headers: new Headers(),
    })

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue(null),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const transport = new AuthTransport({
      url: 'https://api.example.com',
      tokenStore: mockTokenStore,
      fetch: mockFetch,
    })

    await transport.send({ method: 'test', args: [] })

    const calls = mockFetch.mock.calls
    const [[, options]] = calls as [[string, { headers: Record<string, string> }]]
    expect(options.headers['Authorization']).toBeUndefined()
  })

  it('should trigger token refresh on 401 response', async () => {
    const { AuthTransport } = await import('../auth/auth-transport')

    // First call: 401 Unauthorized
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'unauthorized' }),
      headers: new Headers(),
    })

    // Second call: success after refresh
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ result: 'success' }),
      headers: new Headers(),
    })

    const mockTokenStore = {
      getTokens: vi
        .fn()
        .mockResolvedValueOnce({
          access_token: 'old-token',
          refresh_token: 'refresh-token',
          expires_at: Date.now() + 3600000,
        })
        .mockResolvedValueOnce({
          access_token: 'new-token',
          refresh_token: 'new-refresh-token',
          expires_at: Date.now() + 3600000,
        }),
      isTokenExpired: vi.fn().mockResolvedValue(false),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const mockRefresh = vi.fn().mockResolvedValue({
      access_token: 'new-token',
      refresh_token: 'new-refresh-token',
      expires_in: 3600,
    })

    const transport = new AuthTransport({
      url: 'https://api.example.com',
      tokenStore: mockTokenStore,
      onRefreshToken: mockRefresh,
      fetch: mockFetch,
    })

    const result = await transport.send({ method: 'test', args: [] })

    expect(mockRefresh).toHaveBeenCalledWith('refresh-token')
    expect(mockTokenStore.saveTokens).toHaveBeenCalled()
    expect(result.result).toEqual({ result: 'success' })
  })

  it('should proactively refresh token when expired', async () => {
    const { AuthTransport } = await import('../auth/auth-transport')

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ result: 'success' }),
      headers: new Headers(),
    })

    const mockTokenStore = {
      getTokens: vi
        .fn()
        .mockResolvedValueOnce({
          access_token: 'expired-token',
          refresh_token: 'refresh-token',
          expires_at: Date.now() - 1000, // Expired
        })
        .mockResolvedValueOnce({
          access_token: 'new-token',
          refresh_token: 'new-refresh-token',
          expires_at: Date.now() + 3600000,
        }),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const mockRefresh = vi.fn().mockResolvedValue({
      access_token: 'new-token',
      refresh_token: 'new-refresh-token',
      expires_in: 3600,
    })

    const transport = new AuthTransport({
      url: 'https://api.example.com',
      tokenStore: mockTokenStore,
      onRefreshToken: mockRefresh,
      fetch: mockFetch,
    })

    await transport.send({ method: 'test', args: [] })

    expect(mockRefresh).toHaveBeenCalledWith('refresh-token')
    expect(mockTokenStore.saveTokens).toHaveBeenCalled()
  })

  it('should use new token after refresh for retry', async () => {
    const { AuthTransport } = await import('../auth/auth-transport')

    // First call: 401
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: () => Promise.resolve({ error: 'unauthorized' }),
      headers: new Headers(),
    })

    // Second call: success
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ result: 'success' }),
      headers: new Headers(),
    })

    const mockTokenStore = {
      getTokens: vi
        .fn()
        .mockResolvedValueOnce({
          access_token: 'old-token',
          refresh_token: 'refresh-token',
          expires_at: Date.now() + 3600000,
        })
        .mockResolvedValueOnce({
          access_token: 'new-token',
          refresh_token: 'new-refresh-token',
          expires_at: Date.now() + 3600000,
        }),
      isTokenExpired: vi.fn().mockResolvedValue(false),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const mockRefresh = vi.fn().mockResolvedValue({
      access_token: 'new-token',
      refresh_token: 'new-refresh-token',
      expires_in: 3600,
    })

    const transport = new AuthTransport({
      url: 'https://api.example.com',
      tokenStore: mockTokenStore,
      onRefreshToken: mockRefresh,
      fetch: mockFetch,
    })

    await transport.send({ method: 'test', args: [] })

    // Second call should use the new token
    const calls = mockFetch.mock.calls
    const [, [, secondOptions]] = calls as [[string, { headers: Record<string, string> }], [string, { headers: Record<string, string> }]]
    expect(secondOptions.headers['Authorization']).toBe('Bearer new-token')
  })

  it('keeps the issuing client_id on the rotated tokens', async () => {
    const { AuthTransport } = await import('../auth/auth-transport')

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ result: 'success' }),
      headers: new Headers(),
    })

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue({
        access_token: 'expired-token',
        refresh_token: 'refresh-token',
        expires_at: Date.now() - 1000,
        client_id: 'oauth_do_cli',
      }),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const transport = new AuthTransport({
      url: 'https://api.example.com',
      tokenStore: mockTokenStore,
      onRefreshToken: vi.fn().mockResolvedValue({ access_token: 'new-token', expires_in: 3600 }),
      fetch: mockFetch,
    })

    await transport.send({ method: 'test', args: [] })

    expect(mockTokenStore.saveTokens).toHaveBeenCalledWith(
      expect.objectContaining({ access_token: 'new-token', refresh_token: 'refresh-token', client_id: 'oauth_do_cli' })
    )
  })
})

// ============================================================================
// Token Refresh Tests
// ============================================================================

describe('refreshToken', () => {
  it("exchanges the refresh token through id.org.ai's refreshAccessToken", async () => {
    const { refreshToken } = await import('../auth/refresh')

    mockRefreshAccessToken.mockResolvedValueOnce({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
      expiresAt: Date.now() + 3600 * 1000,
    })

    const result = await refreshToken({
      refreshToken: 'old-refresh-token',
      clientId: 'test-client',
      oauthBaseUrl: 'https://oauth.do',
    })

    expect(mockRefreshAccessToken).toHaveBeenCalledWith('old-refresh-token', { clientId: 'test-client' })
    expect(result.access_token).toBe('new-access-token')
    expect(result.refresh_token).toBe('new-refresh-token')
    expect(result.token_type).toBe('Bearer')
    expect(result.client_id).toBe('test-client')
    expect(result.expires_in).toBeGreaterThan(3590)
    expect(result.expires_in).toBeLessThanOrEqual(3600)
  })

  it('defaults to the id_org_ai_cli client id', async () => {
    const { refreshToken } = await import('../auth/refresh')

    mockRefreshAccessToken.mockResolvedValueOnce({ accessToken: 'a', refreshToken: 'r' })

    const result = await refreshToken({ refreshToken: 'old' })

    expect(mockRefreshAccessToken).toHaveBeenCalledWith('old', { clientId: 'id_org_ai_cli' })
    expect(result.expires_in).toBe(3600)
  })

  it('should throw on invalid refresh token', async () => {
    const { refreshToken, RefreshError } = await import('../auth/refresh')

    mockRefreshAccessToken.mockResolvedValueOnce(null)

    await expect(
      refreshToken({ refreshToken: 'invalid-token', clientId: 'test-client' })
    ).rejects.toThrow(RefreshError)
  })

  it('rejects origins id.org.ai cannot serve', async () => {
    const { refreshToken } = await import('../auth/refresh')

    await expect(
      refreshToken({ refreshToken: 'x', oauthBaseUrl: 'https://accounts.google.com/o/oauth2' })
    ).rejects.toThrow(/id\.org\.ai/)
    expect(mockRefreshAccessToken).not.toHaveBeenCalled()
  })

  it('createRefreshFn refreshes under the persisted client id and saves the rotation', async () => {
    const { createRefreshFn } = await import('../auth/refresh')

    mockRefreshAccessToken.mockResolvedValueOnce({
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
      expiresAt: Date.now() + 3600 * 1000,
    })

    const tokenStore = {
      getTokens: vi.fn().mockResolvedValue({
        access_token: 'old',
        refresh_token: 'old-refresh',
        expires_at: 0,
        client_id: 'auto_dev_cli',
      }),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const refresh = createRefreshFn({ clientId: 'ignored-when-tokens-record-one', tokenStore })
    const result = await refresh('old-refresh')

    expect(mockRefreshAccessToken).toHaveBeenCalledWith('old-refresh', { clientId: 'auto_dev_cli' })
    expect(result.access_token).toBe('rotated-access')
    expect(tokenStore.saveTokens).toHaveBeenCalledTimes(1)
    expect(tokenStore.saveTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        client_id: 'auto_dev_cli',
      })
    )
  })

  it.each(['ensureLoggedIn', 'AuthTransport'])('saves a rotation once when composed with %s', async (caller) => {
    const { createRefreshFn, ensureLoggedIn, AuthTransport } = await import('../auth/index')
    let tokens = { access_token: 'old', refresh_token: 'previous', expires_at: 0, client_id: 'auto_dev_cli' }
    const tokenStore = {
      getTokens: async () => tokens,
      isTokenExpired: async () => tokens.expires_at <= Date.now(),
      saveTokens: vi.fn(async (next) => { tokens = next }),
      deleteTokens: vi.fn(),
    }
    const onRefreshToken = createRefreshFn({ tokenStore })
    mockRefreshAccessToken.mockResolvedValueOnce({ accessToken: 'new', refreshToken: 'rotated' })
    if (caller === 'ensureLoggedIn') {
      expect(await ensureLoggedIn({ tokenStore, onRefreshToken, interactive: false })).toBe(true)
    } else {
      const send = vi.fn().mockResolvedValue({ result: 'ok' })
      const transport = new AuthTransport({ tokenStore, onRefreshToken, transport: { send } })
      await transport.send({ method: 'test', args: [] })
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ headers: { Authorization: 'Bearer new' } }))
    }
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1)
    expect(tokenStore.saveTokens).toHaveBeenCalledTimes(1)
    expect(tokens).toMatchObject({ access_token: 'new', refresh_token: 'rotated', client_id: 'auto_dev_cli' })
  })
})

// ============================================================================
// ensureLoggedIn Tests
// ============================================================================

describe('ensureLoggedIn', () => {
  it('should return true when valid token exists', async () => {
    const { ensureLoggedIn } = await import('../auth/index')

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue({
        access_token: 'valid-token',
        refresh_token: 'refresh-token',
        expires_at: Date.now() + 3600000,
      }),
      isTokenExpired: vi.fn().mockResolvedValue(false),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const result = await ensureLoggedIn({ tokenStore: mockTokenStore })

    expect(result).toBe(true)
    expect(mockAuthorizeDevice).not.toHaveBeenCalled()
    expect(mockRefreshAccessToken).not.toHaveBeenCalled()
  })

  it('should return false when no token exists and login is not interactive', async () => {
    const { ensureLoggedIn } = await import('../auth/index')

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue(null),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const result = await ensureLoggedIn({
      tokenStore: mockTokenStore,
      interactive: false,
    })

    expect(result).toBe(false)
    expect(mockAuthorizeDevice).not.toHaveBeenCalled()
  })

  it('should initiate the injected device flow when interactive and no token', async () => {
    const { ensureLoggedIn } = await import('../auth/index')

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue(null),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const mockDeviceFlow = {
      clientId: 'my-registered-client',
      requestDeviceCode: vi.fn().mockResolvedValue(deviceCodeResponse),
      pollForToken: vi.fn().mockResolvedValue({
        access_token: 'new-token',
        refresh_token: 'new-refresh',
        expires_in: 3600,
      }),
    }

    const mockDisplay = vi.fn()

    const result = await ensureLoggedIn({
      tokenStore: mockTokenStore,
      deviceFlow: mockDeviceFlow,
      interactive: true,
      onDisplayCode: mockDisplay,
    })

    expect(mockDeviceFlow.requestDeviceCode).toHaveBeenCalled()
    expect(mockDisplay).toHaveBeenCalledWith({
      userCode: 'ABCD-1234',
      verificationUri: 'https://id.org.ai/device',
      verificationUriComplete: 'https://id.org.ai/device?user_code=ABCD-1234',
    })
    expect(mockDeviceFlow.pollForToken).toHaveBeenCalledWith('device-123')
    expect(mockTokenStore.saveTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        access_token: 'new-token',
        refresh_token: 'new-refresh',
        client_id: 'my-registered-client',
      })
    )
    expect(result).toBe(true)
  })

  it('returns false without starting a device flow when there is no way to display the code', async () => {
    const { ensureLoggedIn } = await import('../auth/index')
    const tokenStore = {
      getTokens: vi.fn().mockResolvedValue(null),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    expect(await ensureLoggedIn({ tokenStore })).toBe(false)
    expect(mockRefreshAccessToken).not.toHaveBeenCalled()
    expect(mockAuthorizeDevice).not.toHaveBeenCalled()
    expect(mockPollForTokens).not.toHaveBeenCalled()
    expect(tokenStore.saveTokens).not.toHaveBeenCalled()
  })

  it("displays the code before polling in id.org.ai's default device flow", async () => {
    const { ensureLoggedIn } = await import('../auth/index')

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue(null),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    mockAuthorizeDevice.mockResolvedValueOnce(deviceCodeResponse)
    mockPollForTokens.mockResolvedValueOnce({
      access_token: 'device-token',
      refresh_token: 'device-refresh',
      expires_in: 3600,
      token_type: 'Bearer',
    })

    const onDisplayCode = vi.fn()
    const result = await ensureLoggedIn({ tokenStore: mockTokenStore, onDisplayCode })

    expect(mockAuthorizeDevice).toHaveBeenCalledWith('id_org_ai_cli')
    expect(onDisplayCode).toHaveBeenCalledWith({
      userCode: deviceCodeResponse.user_code,
      verificationUri: deviceCodeResponse.verification_uri,
      verificationUriComplete: deviceCodeResponse.verification_uri_complete,
    })
    expect(onDisplayCode).toHaveBeenCalledBefore(mockPollForTokens)
    expect(mockPollForTokens).toHaveBeenCalledWith('id_org_ai_cli', 'device-123', 5, 600)
    expect(mockTokenStore.saveTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        access_token: 'device-token',
        refresh_token: 'device-refresh',
        client_id: 'id_org_ai_cli',
      })
    )
    expect(result).toBe(true)
  })

  it('should refresh with the injected refresh function when expired', async () => {
    const { ensureLoggedIn } = await import('../auth/index')

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue({
        access_token: 'expired-token',
        refresh_token: 'refresh-token',
        expires_at: Date.now() - 1000, // Expired
      }),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    const mockRefresh = vi.fn().mockResolvedValue({
      access_token: 'new-token',
      refresh_token: 'new-refresh-token',
      expires_in: 3600,
    })

    const result = await ensureLoggedIn({
      tokenStore: mockTokenStore,
      onRefreshToken: mockRefresh,
    })

    expect(mockRefresh).toHaveBeenCalledWith('refresh-token')
    expect(mockTokenStore.saveTokens).toHaveBeenCalledWith(
      expect.objectContaining({ access_token: 'new-token', refresh_token: 'new-refresh-token', client_id: 'id_org_ai_cli' })
    )
    expect(result).toBe(true)
    expect(mockAuthorizeDevice).not.toHaveBeenCalled()
  })

  it('refreshes through id.org.ai under the persisted client id by default and saves the rotation', async () => {
    const { ensureLoggedIn } = await import('../auth/index')

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue({
        access_token: 'expired-token',
        refresh_token: 'refresh-token',
        expires_at: Date.now() - 1000,
        client_id: 'oauth_do_cli',
      }),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    mockRefreshAccessToken.mockResolvedValueOnce({
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
      expiresAt: Date.now() + 3600 * 1000,
    })

    const result = await ensureLoggedIn({ tokenStore: mockTokenStore, clientId: 'not-the-issuer' })

    expect(mockRefreshAccessToken).toHaveBeenCalledWith('refresh-token', { clientId: 'oauth_do_cli' })
    expect(mockTokenStore.saveTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        client_id: 'oauth_do_cli',
      })
    )
    expect(result).toBe(true)
    expect(mockAuthorizeDevice).not.toHaveBeenCalled()
  })

  it('falls back to the device flow after a rejected refresh only when a display is available', async () => {
    const { ensureLoggedIn } = await import('../auth/index')

    const mockTokenStore = {
      getTokens: vi.fn().mockResolvedValue({
        access_token: 'expired-token',
        refresh_token: 'revoked-refresh',
        expires_at: Date.now() - 1000,
      }),
      isTokenExpired: vi.fn().mockResolvedValue(true),
      saveTokens: vi.fn(),
      deleteTokens: vi.fn(),
    }

    mockRefreshAccessToken.mockResolvedValueOnce(null)
    expect(await ensureLoggedIn({ tokenStore: mockTokenStore })).toBe(false)
    expect(mockAuthorizeDevice).not.toHaveBeenCalled()
    expect(mockPollForTokens).not.toHaveBeenCalled()

    mockRefreshAccessToken.mockResolvedValueOnce(null)
    mockAuthorizeDevice.mockResolvedValueOnce(deviceCodeResponse)
    mockPollForTokens.mockResolvedValueOnce({ access_token: 'fresh', refresh_token: 'fresh-r', expires_in: 60, token_type: 'Bearer' })

    const onDisplayCode = vi.fn()
    const result = await ensureLoggedIn({ tokenStore: mockTokenStore, onDisplayCode })

    expect(result).toBe(true)
    expect(onDisplayCode).toHaveBeenCalledBefore(mockPollForTokens)
    expect(mockAuthorizeDevice).toHaveBeenCalledWith('id_org_ai_cli')
    expect(mockTokenStore.saveTokens).toHaveBeenLastCalledWith(
      expect.objectContaining({ access_token: 'fresh', client_id: 'id_org_ai_cli' })
    )
  })
})

// ============================================================================
// Complete Device Flow Integration Test
// ============================================================================

describe('Device Flow Integration', () => {
  it('completes the id.org.ai device flow and stores tokens in the shared format', async () => {
    const { DeviceFlow } = await import('../auth/device-flow')
    const { TokenStore } = await import('../auth/token-store')
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-do-integration-'))
    const testTokensPath = path.join(testDir, '.id.org.ai', 'token')

    mockAuthorizeDevice.mockResolvedValueOnce(deviceCodeResponse)
    mockPollForTokens.mockResolvedValueOnce({
      access_token: 'final-access-token',
      refresh_token: 'final-refresh-token',
      expires_in: 3600,
      token_type: 'Bearer',
    })

    try {
      const deviceFlow = new DeviceFlow({ clientId: 'test-client', oauthBaseUrl: 'https://oauth.do' })
      const tokenStore = new TokenStore(testTokensPath)

      // Request device code
      const codeResponse = await deviceFlow.requestDeviceCode()
      expect(codeResponse.user_code).toBe('ABCD-1234')

      // Poll for token
      const tokenResponse = await deviceFlow.pollForToken(codeResponse.device_code)
      expect(tokenResponse.access_token).toBe('final-access-token')

      // Save tokens
      await tokenStore.saveTokens({
        access_token: tokenResponse.access_token,
        refresh_token: tokenResponse.refresh_token!,
        expires_at: Date.now() + tokenResponse.expires_in * 1000,
        client_id: deviceFlow.clientId,
      })

      // Verify tokens were saved, in the format `npx id.org.ai` reads
      const savedTokens = await tokenStore.getTokens()
      expect(savedTokens?.access_token).toBe('final-access-token')
      expect(savedTokens?.refresh_token).toBe('final-refresh-token')
      expect(savedTokens?.client_id).toBe('test-client')

      const onDisk = JSON.parse(fs.readFileSync(testTokensPath, 'utf-8'))
      expect(onDisk.accessToken).toBe('final-access-token')
      expect(onDisk.clientId).toBe('test-client')
    } finally {
      fs.rmSync(testDir, { recursive: true, force: true })
    }
  })
})
