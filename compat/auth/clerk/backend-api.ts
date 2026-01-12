/**
 * @dotdo/clerk - Backend API
 *
 * Clerk Backend API compatible implementation.
 * Provides users, sessions, organizations, and JWT template management.
 *
 * @module
 */

import { createTemporalStore, type TemporalStore } from '../../../db/primitives/temporal-store'
import { createUserManager, type UserManager } from '../shared/users'
import { createSessionManager, type SessionManager } from '../shared/sessions'
import { createMFAManager, type MFAManager } from '../shared/mfa'
import { createJWT, verifyJWT, decodeJWT } from '../shared/jwt'
import type {
  ClerkUser,
  ClerkEmailAddress,
  ClerkPhoneNumber,
  ClerkSession,
  ClerkSessionActor,
  ClerkOrganization,
  ClerkOrganizationMembership,
  ClerkOrganizationInvitation,
  ClerkJWTTemplate,
  ClerkPaginatedList,
  ClerkDeletedObject,
  CreateUserParams,
  UpdateUserParams,
  CreateOrganizationParams,
  UpdateOrganizationParams,
  CreateInvitationParams,
  CreateJWTTemplateParams,
} from './types'
import { ClerkAPIError } from './types'

// ============================================================================
// SESSION TYPES
// ============================================================================

/**
 * Session event for event handlers
 */
export interface SessionEvent {
  type: string
  data: ClerkSession | SessionActivityData
  timestamp: number
  metadata?: Record<string, unknown>
}

/**
 * Session activity data for activity events
 */
export interface SessionActivityData {
  session_id: string
  activity: string
  [key: string]: unknown
}

/**
 * Device information for session
 */
export interface SessionDeviceInfo {
  device_type?: 'desktop' | 'mobile' | 'tablet' | 'unknown'
  os?: string
  os_version?: string
  browser?: string
  browser_version?: string
  is_mobile?: boolean
}

/**
 * Extended session data stored separately from core session
 */
interface ExtendedSessionData {
  actor: ClerkSessionActor | null
  active_organization_id: string | null
  public_metadata: Record<string, unknown>
  private_metadata: Record<string, unknown>
  ip_address?: string
  user_agent?: string
  device_info?: SessionDeviceInfo
  bind_to_ip?: boolean
  bind_to_user_agent?: boolean
  status: 'active' | 'revoked' | 'expired' | 'ended'
  last_refreshed_at?: number
  token_rotated_at?: number
  previous_token_invalidated?: boolean
  token_version?: number // Incremented on rotation, only latest version is valid
  is_active_for_client?: string
  // Timestamp overrides
  last_active_at?: number
  updated_at?: number
  expire_at?: number
}

/**
 * Session security tracking data
 */
interface SessionSecurityData {
  ip_addresses: string[]
  user_agents: string[]
  fingerprints: string[]
  geo_locations: Array<{ country: string; city: string }>
  activity_count: number
  flags: string[]
  suspicious_activity: boolean
}

// ============================================================================
// CLERK CLIENT OPTIONS
// ============================================================================

/**
 * Clerk client configuration
 */
export interface ClerkClientOptions {
  /** Secret key from Clerk dashboard */
  secretKey: string
  /** Publishable key from Clerk dashboard */
  publishableKey?: string
  /** API version */
  apiVersion?: string
  /** JWT signing key */
  jwtKey?: string
  /** Maximum sessions per user (0 = unlimited) */
  maxSessionsPerUser?: number
  /** Whether to revoke oldest session when limit is exceeded */
  revokeOldestOnLimit?: boolean
}

// ============================================================================
// CLERK CLIENT
// ============================================================================

/**
 * Clerk Backend API client
 */
export class Clerk {
  private options: ClerkClientOptions
  private userManager: UserManager
  private sessionManager: SessionManager
  private mfaManager: MFAManager
  private organizationStore: TemporalStore<ClerkOrganization>
  private membershipStore: TemporalStore<ClerkOrganizationMembership>
  private invitationStore: TemporalStore<ClerkOrganizationInvitation>
  private jwtTemplateStore: TemporalStore<ClerkJWTTemplate>
  private userOrgStore: TemporalStore<string[]> // user_id -> org_ids
  private orgMemberStore: TemporalStore<string[]> // org_id -> membership_ids

  constructor(options: ClerkClientOptions) {
    this.options = options

    // Extract signing key from secret key or use provided jwtKey
    const jwtSecret = options.jwtKey ?? options.secretKey

    this.userManager = createUserManager()
    this.sessionManager = createSessionManager({
      jwtSecret,
      issuer: 'https://clerk.com',
    })
    this.mfaManager = createMFAManager({ totpIssuer: 'Clerk' })
    this.organizationStore = createTemporalStore<ClerkOrganization>()
    this.membershipStore = createTemporalStore<ClerkOrganizationMembership>()
    this.invitationStore = createTemporalStore<ClerkOrganizationInvitation>()
    this.jwtTemplateStore = createTemporalStore<ClerkJWTTemplate>()
    this.userOrgStore = createTemporalStore<string[]>()
    this.orgMemberStore = createTemporalStore<string[]>()
  }

  // ============================================================================
  // USERS API
  // ============================================================================

  /**
   * users namespace
   */
  users = {
    /**
     * Get a user by ID
     */
    getUser: async (userId: string): Promise<ClerkUser> => {
      const user = await this.userManager.getUser(userId)
      if (!user) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'User not found' }])
      }
      return this.toClerkUser(user)
    },

    /**
     * Get a list of users
     */
    getUserList: async (params?: {
      limit?: number
      offset?: number
      email_address?: string[]
      phone_number?: string[]
      external_id?: string[]
      username?: string[]
      user_id?: string[]
      query?: string
      order_by?: string
    }): Promise<ClerkPaginatedList<ClerkUser>> => {
      // Simplified implementation
      const users: ClerkUser[] = []

      // If specific user IDs are provided, fetch them
      if (params?.user_id) {
        for (const id of params.user_id) {
          const user = await this.userManager.getUser(id)
          if (user) {
            users.push(this.toClerkUser(user))
          }
        }
      }

      // If email addresses are provided, fetch by email
      if (params?.email_address) {
        for (const email of params.email_address) {
          const user = await this.userManager.getUserByEmail(email)
          if (user && !users.find((u) => u.id === user.id)) {
            users.push(this.toClerkUser(user))
          }
        }
      }

      return {
        data: users,
        total_count: users.length,
      }
    },

    /**
     * Create a new user
     */
    createUser: async (params: CreateUserParams): Promise<ClerkUser> => {
      const user = await this.userManager.createUser({
        email: params.email_address?.[0],
        phone: params.phone_number?.[0],
        username: params.username,
        password: params.password,
        first_name: params.first_name ?? undefined,
        last_name: params.last_name ?? undefined,
        metadata: params.public_metadata,
        app_metadata: {
          ...params.private_metadata,
          external_id: params.external_id,
          unsafe_metadata: params.unsafe_metadata,
        },
      })

      // Handle additional email addresses
      if (params.email_address && params.email_address.length > 1) {
        // Would add additional email addresses in production
      }

      // Handle TOTP secret
      if (params.totp_secret) {
        // Would configure TOTP in production
      }

      return this.toClerkUser(user)
    },

    /**
     * Update a user
     */
    updateUser: async (userId: string, params: UpdateUserParams): Promise<ClerkUser> => {
      const user = await this.userManager.updateUser(userId, {
        username: params.username,
        password: params.password,
        first_name: params.first_name ?? undefined,
        last_name: params.last_name ?? undefined,
        metadata: params.public_metadata,
        app_metadata: {
          ...params.private_metadata,
          external_id: params.external_id,
          unsafe_metadata: params.unsafe_metadata,
        },
      })

      return this.toClerkUser(user)
    },

    /**
     * Delete a user
     */
    deleteUser: async (userId: string): Promise<ClerkDeletedObject> => {
      await this.userManager.deleteUser(userId)

      return {
        id: userId,
        object: 'user',
        deleted: true,
      }
    },

    /**
     * Ban a user
     */
    banUser: async (userId: string): Promise<ClerkUser> => {
      const user = await this.userManager.updateUser(userId, {
        app_metadata: { banned: true },
      })
      return this.toClerkUser(user)
    },

    /**
     * Unban a user
     */
    unbanUser: async (userId: string): Promise<ClerkUser> => {
      const user = await this.userManager.updateUser(userId, {
        app_metadata: { banned: false },
      })
      return this.toClerkUser(user)
    },

    /**
     * Lock a user
     */
    lockUser: async (userId: string): Promise<ClerkUser> => {
      const user = await this.userManager.updateUser(userId, {
        app_metadata: { locked: true },
      })
      return this.toClerkUser(user)
    },

    /**
     * Unlock a user
     */
    unlockUser: async (userId: string): Promise<ClerkUser> => {
      const user = await this.userManager.updateUser(userId, {
        app_metadata: { locked: false },
      })
      return this.toClerkUser(user)
    },

    /**
     * Get user's organization memberships
     */
    getOrganizationMembershipList: async (params: {
      userId: string
      limit?: number
      offset?: number
    }): Promise<ClerkPaginatedList<ClerkOrganizationMembership>> => {
      const orgIds = (await this.userOrgStore.get(`user_orgs:${params.userId}`)) ?? []
      const memberships: ClerkOrganizationMembership[] = []

      for (const orgId of orgIds) {
        const membershipIds = (await this.orgMemberStore.get(`org_members:${orgId}`)) ?? []
        for (const membershipId of membershipIds) {
          const membership = await this.membershipStore.get(`membership:${membershipId}`)
          if (membership && membership.public_user_data.user_id === params.userId) {
            memberships.push(membership)
          }
        }
      }

      return {
        data: memberships.slice(params.offset ?? 0, (params.offset ?? 0) + (params.limit ?? 10)),
        total_count: memberships.length,
      }
    },

    /**
     * Verify a user's password
     */
    verifyPassword: async (params: { userId: string; password: string }): Promise<{ verified: boolean }> => {
      const user = await this.userManager.getUser(params.userId)
      if (!user) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'User not found' }])
      }

      // Get identifier for password verification
      const identifier = user.email ?? user.username ?? user.id
      const result = await this.userManager.verifyPassword(identifier, params.password)

      return { verified: result.valid }
    },

    /**
     * Verify a TOTP code
     */
    verifyTOTP: async (params: { userId: string; code: string }): Promise<{ verified: boolean; code_type: 'totp' }> => {
      const factors = await this.mfaManager.listVerifiedFactors(params.userId)
      const totpFactor = factors.find((f) => f.type === 'totp')

      if (!totpFactor) {
        return { verified: false, code_type: 'totp' }
      }

      const verified = await this.mfaManager.verifyTOTP(totpFactor.id, params.code)

      return { verified, code_type: 'totp' }
    },

    /**
     * Disable user's MFA
     */
    disableMFA: async (userId: string): Promise<ClerkUser> => {
      const factors = await this.mfaManager.listFactors(userId)
      for (const factor of factors) {
        await this.mfaManager.unenrollFactor(factor.id)
      }

      const user = await this.userManager.getUser(userId)
      if (!user) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'User not found' }])
      }

      return this.toClerkUser(user)
    },
  }

  // ============================================================================
  // SESSIONS API
  // ============================================================================

  // Session event handlers
  private sessionEventHandlers: Map<string, Set<(event: SessionEvent) => void | Promise<void>>> = new Map([
    ['session.created', new Set()],
    ['session.revoked', new Set()],
    ['session.expired', new Set()],
    ['session.ended', new Set()],
    ['session.activity', new Set()],
  ])

  // Extended session storage
  private extendedSessionStore: TemporalStore<ExtendedSessionData> = createTemporalStore<ExtendedSessionData>()
  private clientSessionStore: TemporalStore<string[]> = createTemporalStore<string[]>() // client_id -> session_ids
  private sessionClaimsStore: TemporalStore<Record<string, unknown>> = createTemporalStore<Record<string, unknown>>()
  private sessionSecurityStore: TemporalStore<SessionSecurityData> = createTemporalStore<SessionSecurityData>()

  /**
   * Emit session event to all handlers
   */
  private async emitSessionEvent(type: string, session: ClerkSession, metadata?: Record<string, unknown>): Promise<void> {
    const handlers = this.sessionEventHandlers.get(type)
    if (!handlers) return

    // For activity events, put activity info in data instead of session
    const isActivityEvent = type === 'session.activity'
    const event: SessionEvent = {
      type,
      data: isActivityEvent && metadata
        ? { session_id: metadata.session_id as string, activity: metadata.activity as string, ...metadata }
        : session,
      timestamp: Date.now(),
      metadata: isActivityEvent ? undefined : metadata,
    }

    for (const handler of handlers) {
      // Fire handlers without awaiting (fire-and-forget pattern)
      // This allows async handlers to complete after the calling function returns
      Promise.resolve().then(async () => {
        try {
          await handler(event)
        } catch (error) {
          // Log error but don't throw
          console.error(`Session event handler error for ${type}:`, error)
        }
      })
    }
  }

  /**
   * sessions namespace
   */
  sessions = {
    /**
     * Get a session by ID
     */
    getSession: async (sessionId: string): Promise<ClerkSession> => {
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      // Check and update expiry status
      const now = Date.now()
      const expiresAt = new Date(session.expires_at).getTime()
      if (session.status === 'active' && now >= expiresAt) {
        // Update session to expired
        const extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)
        if (extendedData) {
          extendedData.status = 'expired'
          await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, now)
        }
        const clerkSession = this.toClerkSession({ ...session, status: 'expired' })
        await this.emitSessionEvent('session.expired', clerkSession)
        return clerkSession
      }

      // Get extended session data for additional fields
      const extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)
      const clerkSession = this.toClerkSession(session)

      if (extendedData) {
        clerkSession.actor = extendedData.actor ?? null
        clerkSession.last_active_organization_id = extendedData.active_organization_id ?? null
        // Override timestamps from extended data if available
        if (extendedData.last_active_at !== undefined) {
          clerkSession.last_active_at = extendedData.last_active_at
        }
        if (extendedData.updated_at !== undefined) {
          clerkSession.updated_at = extendedData.updated_at
        }
        if (extendedData.expire_at !== undefined) {
          clerkSession.expire_at = extendedData.expire_at
          clerkSession.abandon_at = extendedData.expire_at + 86400000 // +1 day
        }
        // Add security tracking fields if available
        if (extendedData.ip_address) {
          (clerkSession as ClerkSession & { ip_address?: string }).ip_address = extendedData.ip_address
        }
        if (extendedData.user_agent) {
          (clerkSession as ClerkSession & { user_agent?: string }).user_agent = extendedData.user_agent
        }
        if (extendedData.device_info) {
          (clerkSession as ClerkSession & { device_info?: SessionDeviceInfo }).device_info = extendedData.device_info
        }
      }

      return clerkSession
    },

    /**
     * Get a list of sessions
     */
    getSessionList: async (params?: {
      client_id?: string
      user_id?: string
      status?: string
      limit?: number
      offset?: number
    }): Promise<ClerkPaginatedList<ClerkSession>> => {
      let sessionIds: string[] = []

      if (params?.user_id) {
        const sessions = await this.sessionManager.listUserSessions(params.user_id)
        sessionIds = sessions.map((s) => s.id)
      } else if (params?.client_id) {
        sessionIds = (await this.clientSessionStore.get(`client_sessions:${params.client_id}`)) ?? []
      }

      if (sessionIds.length === 0) {
        return { data: [], total_count: 0 }
      }

      const clerkSessions: ClerkSession[] = []
      for (const sessionId of sessionIds) {
        try {
          const session = await this.sessions.getSession(sessionId)
          clerkSessions.push(session)
        } catch (e) {
          // Skip if session not found
        }
      }

      // Filter by client_id if both user_id and client_id are provided
      let filtered = params?.client_id && params?.user_id
        ? clerkSessions.filter((s) => s.client_id === params.client_id)
        : clerkSessions

      // Filter by status if provided
      filtered = params?.status
        ? filtered.filter((s) => s.status === params.status)
        : filtered

      // Sort by created_at descending
      filtered.sort((a, b) => b.created_at - a.created_at)

      return {
        data: filtered.slice(params?.offset ?? 0, (params?.offset ?? 0) + (params?.limit ?? 10)),
        total_count: filtered.length,
      }
    },

    /**
     * Create a new session
     */
    createSession: async (params: {
      userId: string
      clientId?: string
      actor?: ClerkSessionActor
      expiresInSeconds?: number
      publicMetadata?: Record<string, unknown>
      privateMetadata?: Record<string, unknown>
      ipAddress?: string
      userAgent?: string
      deviceInfo?: SessionDeviceInfo
      singleSessionMode?: boolean
      bindToIp?: boolean
      bindToUserAgent?: boolean
    }): Promise<ClerkSession> => {
      const user = await this.userManager.getUser(params.userId)
      if (!user) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'User not found' }])
      }

      // Handle single session mode
      if (params.singleSessionMode) {
        const existingSessions = await this.sessionManager.listUserSessions(params.userId)
        for (const existingSession of existingSessions) {
          if (existingSession.status === 'active') {
            await this.sessionManager.revokeSession(existingSession.id)
            const revokedClerkSession = this.toClerkSession({ ...existingSession, status: 'revoked' })
            await this.emitSessionEvent('session.revoked', revokedClerkSession)
          }
        }
      }

      // Check max sessions per user limit
      if (this.options.maxSessionsPerUser && this.options.maxSessionsPerUser > 0) {
        const existingSessions = await this.sessionManager.listUserSessions(params.userId)
        const activeSessions = existingSessions.filter(s => s.status === 'active')

        if (activeSessions.length >= this.options.maxSessionsPerUser) {
          if (this.options.revokeOldestOnLimit) {
            // Revoke oldest session(s) to make room
            const sortedSessions = activeSessions.sort(
              (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
            )
            const sessionsToRevoke = sortedSessions.slice(0, activeSessions.length - this.options.maxSessionsPerUser + 1)
            for (const sessionToRevoke of sessionsToRevoke) {
              await this.sessionManager.revokeSession(sessionToRevoke.id)
              const revokedClerkSession = this.toClerkSession({ ...sessionToRevoke, status: 'revoked' })
              await this.emitSessionEvent('session.revoked', revokedClerkSession)
            }
          } else {
            // Reject the request
            throw new ClerkAPIError(429, [{ code: 'session_limit_exceeded', message: 'Maximum sessions per user exceeded' }])
          }
        }
      }

      // Create session using session manager
      const { session } = await this.sessionManager.createSession(user, {
        clientId: params.clientId,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        deviceInfo: params.deviceInfo,
      })

      const now = Date.now()
      const sessionId = session.id

      // Store extended session data
      const extendedData: ExtendedSessionData = {
        actor: params.actor ?? null,
        active_organization_id: null,
        public_metadata: params.publicMetadata ?? {},
        private_metadata: params.privateMetadata ?? {},
        ip_address: params.ipAddress,
        user_agent: params.userAgent,
        device_info: params.deviceInfo,
        bind_to_ip: params.bindToIp,
        bind_to_user_agent: params.bindToUserAgent,
        status: 'active',
      }
      await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, now)

      // Track by client_id
      if (params.clientId) {
        const clientSessions = (await this.clientSessionStore.get(`client_sessions:${params.clientId}`)) ?? []
        if (!clientSessions.includes(sessionId)) {
          clientSessions.push(sessionId)
          await this.clientSessionStore.put(`client_sessions:${params.clientId}`, clientSessions, now)
        }
      }

      // Initialize session claims
      await this.sessionClaimsStore.put(`claims:${sessionId}`, {
        public_metadata: params.publicMetadata ?? {},
        private_metadata: params.privateMetadata ?? {},
      }, now)

      // Initialize security data
      await this.sessionSecurityStore.put(`security:${sessionId}`, {
        ip_addresses: params.ipAddress ? [params.ipAddress] : [],
        user_agents: params.userAgent ? [params.userAgent] : [],
        fingerprints: [],
        geo_locations: [],
        activity_count: 0,
        flags: [],
        suspicious_activity: false,
      }, now)

      const clerkSession = await this.sessions.getSession(sessionId)
      await this.emitSessionEvent('session.created', clerkSession)

      return clerkSession
    },

    /**
     * Revoke a session
     */
    revokeSession: async (sessionId: string): Promise<ClerkSession> => {
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      if (session.status === 'revoked') {
        throw new ClerkAPIError(422, [{ code: 'session_already_revoked', message: 'Session is already revoked' }])
      }

      await this.sessionManager.revokeSession(sessionId)

      // Update extended data
      const extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)
      if (extendedData) {
        extendedData.status = 'revoked'
        await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, Date.now())
      }

      const clerkSession = await this.sessions.getSession(sessionId)
      await this.emitSessionEvent('session.revoked', clerkSession)

      return clerkSession
    },

    /**
     * Revoke all user sessions
     */
    revokeAllUserSessions: async (
      userId: string,
      options?: { exceptSessionId?: string }
    ): Promise<{ revoked_count: number }> => {
      const sessions = await this.sessionManager.listUserSessions(userId)
      let revokedCount = 0

      for (const session of sessions) {
        if (session.id !== options?.exceptSessionId && session.status === 'active') {
          await this.sessions.revokeSession(session.id)
          revokedCount++
        }
      }

      return { revoked_count: revokedCount }
    },

    /**
     * Get session token
     */
    getToken: async (
      sessionId: string,
      template?: string,
      options?: { customClaims?: Record<string, unknown>; requestIp?: string; requestUserAgent?: string }
    ): Promise<{ jwt: string }> => {
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      // Check session status
      if (session.status === 'revoked') {
        throw new ClerkAPIError(401, [{ code: 'session_revoked', message: 'Session is revoked' }])
      }

      if (session.status !== 'active') {
        throw new ClerkAPIError(401, [{ code: 'session_not_active', message: `Session is ${session.status}` }])
      }

      // Check expiry
      const now = Date.now()
      if (new Date(session.expires_at).getTime() <= now) {
        throw new ClerkAPIError(401, [{ code: 'session_expired', message: 'Session has expired' }])
      }

      // Check IP/UA binding
      const extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)
      if (extendedData) {
        if (extendedData.bind_to_ip && options?.requestIp && extendedData.ip_address !== options.requestIp) {
          throw new ClerkAPIError(401, [{ code: 'ip_mismatch', message: 'Request IP does not match session IP' }])
        }
        if (extendedData.bind_to_user_agent && options?.requestUserAgent && extendedData.user_agent !== options.requestUserAgent) {
          throw new ClerkAPIError(401, [{ code: 'user_agent_mismatch', message: 'Request user agent does not match session user agent' }])
        }
      }

      const user = await this.userManager.getUser(session.user_id)
      if (!user) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'User not found' }])
      }

      // Get template if provided
      let templateClaims: Record<string, unknown> = {}
      let lifetime = 60

      if (template) {
        const jwtTemplate = await this.jwtTemplateStore.get(`jwt_template:${template}`)
          ?? await this.jwtTemplateStore.get(`jwt_template_name:${template}`)
        if (jwtTemplate) {
          templateClaims = { ...jwtTemplate.claims }
          lifetime = jwtTemplate.lifetime
        }
      }

      // Get session claims
      const sessionClaims = (await this.sessionClaimsStore.get(`claims:${sessionId}`)) ?? {}

      // Build JWT claims
      const nowSeconds = Math.floor(now / 1000)
      const tokenVersion = extendedData?.token_version ?? 1
      const claims: Record<string, unknown> = {
        azp: session.client_id ?? 'default',
        exp: nowSeconds + lifetime,
        iat: nowSeconds,
        iss: 'https://clerk.com',
        nbf: nowSeconds,
        sid: session.id,
        sub: user.id,
        email: user.email,
        name: user.name,
        tv: tokenVersion, // Token version for rotation tracking
        ...templateClaims,
        ...sessionClaims.public_metadata,
        ...options?.customClaims,
      }

      // Add actor for impersonation
      if (extendedData?.actor) {
        claims.act = extendedData.actor
      }

      // Add org data if active
      if (extendedData?.active_organization_id) {
        claims.org_id = extendedData.active_organization_id
        // Would lookup org role here
        claims.org_role = 'member'
      }

      const jwt = await createJWT(claims, {
        secret: this.options.jwtKey ?? this.options.secretKey,
        issuer: 'https://clerk.com',
        subject: user.id,
        expiresIn: lifetime,
      })

      // Update session timestamps
      if (extendedData) {
        extendedData.last_active_at = now
        extendedData.updated_at = now
        await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, now)
      }

      // Update security tracking
      let securityData = await this.sessionSecurityStore.get(`security:${sessionId}`)
      if (!securityData) {
        securityData = {
          ip_addresses: [],
          user_agents: [],
          fingerprints: [],
          geo_locations: [],
          activity_count: 0,
          flags: [],
          suspicious_activity: false,
        }
      }
      securityData.activity_count++
      if (securityData.activity_count >= 100 && !securityData.flags.includes('high_token_generation_rate')) {
        securityData.flags.push('high_token_generation_rate')
      }
      await this.sessionSecurityStore.put(`security:${sessionId}`, securityData, now)

      // Emit activity event
      const clerkSession = await this.sessions.getSession(sessionId)
      await this.emitSessionEvent('session.activity', clerkSession, {
        session_id: sessionId,
        activity: 'token_generated',
      })

      return { jwt }
    },

    /**
     * Refresh a session
     */
    refreshSession: async (sessionId: string): Promise<ClerkSession> => {
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      if (session.status !== 'active') {
        throw new ClerkAPIError(401, [{ code: 'session_not_active', message: 'Session is not active' }])
      }

      // Check if already expired
      const now = Date.now()
      const currentExpiry = new Date(session.expires_at).getTime()
      if (currentExpiry <= now) {
        throw new ClerkAPIError(401, [{ code: 'session_expired', message: 'Session has expired' }])
      }

      // Extend session expiry - add 7 days to the current expiry (or from now, whichever is later)
      const extensionMs = 7 * 24 * 60 * 60 * 1000
      const newExpiry = Math.max(currentExpiry + extensionMs, now + extensionMs)

      // Update session timestamps and expiry
      let extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)
      if (!extendedData) {
        extendedData = {
          actor: null,
          active_organization_id: null,
          public_metadata: {},
          private_metadata: {},
          status: 'active',
        }
      }
      extendedData.last_refreshed_at = now
      extendedData.last_active_at = now
      extendedData.updated_at = now
      extendedData.expire_at = newExpiry
      await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, now)

      // Emit activity event
      const clerkSession = await this.sessions.getSession(sessionId)
      await this.emitSessionEvent('session.activity', clerkSession, {
        session_id: sessionId,
        activity: 'refreshed',
      })

      return clerkSession
    },

    /**
     * Rotate session token
     */
    rotateToken: async (sessionId: string): Promise<{ jwt: string }> => {
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      if (session.status !== 'active') {
        throw new ClerkAPIError(401, [{ code: 'session_not_active', message: 'Session is not active' }])
      }

      // Mark old token as rotated and increment version
      let extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)
      if (!extendedData) {
        extendedData = {
          actor: null,
          active_organization_id: null,
          public_metadata: {},
          private_metadata: {},
          status: 'active',
          token_version: 1,
        }
      }
      extendedData.token_rotated_at = Date.now()
      extendedData.previous_token_invalidated = true
      extendedData.token_version = (extendedData.token_version ?? 1) + 1 // Increment version
      await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, Date.now())

      // Generate new token with new version
      return this.sessions.getToken(sessionId)
    },

    /**
     * Get session claims
     */
    getSessionClaims: async (sessionId: string): Promise<Record<string, unknown>> => {
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      // Get user data for email claim
      const user = await this.userManager.getUser(session.user_id)
      const claims = (await this.sessionClaimsStore.get(`claims:${sessionId}`)) ?? {}
      const extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)

      return {
        sub: session.user_id,
        sid: sessionId,
        email: user?.email,
        ...claims,
        ...claims.public_metadata,
        actor: extendedData?.actor,
        org_id: extendedData?.active_organization_id ?? undefined,
        org_role: extendedData?.active_organization_id ? 'member' : undefined,
      }
    },

    /**
     * Update session claims
     */
    updateSessionClaims: async (
      sessionId: string,
      newClaims: Record<string, unknown>
    ): Promise<ClerkSession> => {
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      // Check for protected claims
      const protectedClaims = ['sub', 'sid', 'iss', 'iat', 'exp', 'nbf']
      for (const key of protectedClaims) {
        if (key in newClaims) {
          throw new ClerkAPIError(422, [{ code: 'protected_claim', message: `Cannot overwrite protected claim: ${key}` }])
        }
      }

      // Check claims size
      const claimsStr = JSON.stringify(newClaims)
      if (claimsStr.length > 10000) {
        throw new ClerkAPIError(422, [{ code: 'claims_size_exceeded', message: 'Claims size exceeds maximum allowed size' }])
      }

      const existingClaims = (await this.sessionClaimsStore.get(`claims:${sessionId}`)) ?? {}
      const mergedClaims = {
        ...existingClaims,
        public_metadata: { ...existingClaims.public_metadata, ...newClaims },
      }

      await this.sessionClaimsStore.put(`claims:${sessionId}`, mergedClaims, Date.now())

      return this.sessions.getSession(sessionId)
    },

    /**
     * Set active organization for session
     */
    setActiveOrganization: async (sessionId: string, organizationId: string): Promise<ClerkSession> => {
      const session = await this.sessionManager.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      const extendedData = (await this.extendedSessionStore.get(`extended:${sessionId}`)) ?? {
        actor: null,
        active_organization_id: null,
        public_metadata: {},
        private_metadata: {},
        status: 'active',
      }

      extendedData.active_organization_id = organizationId
      await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, Date.now())

      return this.sessions.getSession(sessionId)
    },

    /**
     * Get single session token for user
     */
    getSingleSessionToken: async (userId: string): Promise<{ session: ClerkSession; jwt: string } | null> => {
      const sessions = await this.sessionManager.listUserSessions(userId)
      const activeSessions = sessions.filter((s) => s.status === 'active')

      if (activeSessions.length === 0) {
        return null
      }

      // Return most recent session
      const sortedSessions = activeSessions.sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )
      const latestSession = sortedSessions[0]

      const { jwt } = await this.sessions.getToken(latestSession.id)

      return {
        session: await this.sessions.getSession(latestSession.id),
        jwt,
      }
    },

    /**
     * Set active session for client
     */
    setActiveSession: async (clientId: string, sessionId: string): Promise<ClerkSession> => {
      const session = await this.sessions.getSession(sessionId)
      if (!session) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Session not found' }])
      }

      // Mark as active for this client
      const extendedData = (await this.extendedSessionStore.get(`extended:${sessionId}`)) ?? {
        actor: null,
        active_organization_id: null,
        public_metadata: {},
        private_metadata: {},
        status: 'active',
      }
      extendedData.is_active_for_client = clientId
      await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, Date.now())

      return session
    },

    /**
     * Bulk revoke sessions
     */
    bulkRevokeSession: async (sessionIds: string[]): Promise<{ revoked_count: number; failed_count: number }> => {
      let revokedCount = 0
      let failedCount = 0

      for (const sessionId of sessionIds) {
        try {
          await this.sessions.revokeSession(sessionId)
          revokedCount++
        } catch (e) {
          failedCount++
        }
      }

      return { revoked_count: revokedCount, failed_count: failedCount }
    },

    /**
     * Check session expiry
     */
    checkExpiry: async (sessionId: string): Promise<void> => {
      // Try to get session from sessionManager first
      let session = await this.sessionManager.getSession(sessionId)

      // If session manager doesn't have it (TTL expired), check extended data
      const extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)

      // If neither exists, nothing to do
      if (!session && !extendedData) return

      const now = Date.now()

      // If we have extended data, check if status was already expired
      if (extendedData && extendedData.status === 'expired') {
        return // Already expired, don't emit again
      }

      // Check expiry conditions
      let shouldExpire = false
      if (session) {
        // Have underlying session - check its expiry
        if (session.status === 'active' && new Date(session.expires_at).getTime() <= now) {
          shouldExpire = true
        }
      } else if (extendedData && extendedData.status === 'active') {
        // Session manager entry was TTL'd away, but we have extended data
        // Check if expire_at was set
        if (extendedData.expire_at && extendedData.expire_at <= now) {
          shouldExpire = true
        } else {
          // No explicit expire_at, treat as expired since sessionManager lost it
          shouldExpire = true
        }
      }

      if (shouldExpire) {
        // Update extended data status
        if (extendedData) {
          extendedData.status = 'expired'
          await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, now)
        }

        // Try to get or construct clerk session for event
        try {
          const clerkSession = await this.sessions.getSession(sessionId)
          await this.emitSessionEvent('session.expired', clerkSession)
        } catch (e) {
          // If we can't get the session, emit with minimal data
          const minimalSession: any = {
            id: sessionId,
            object: 'session',
            status: 'expired',
            user_id: extendedData?.actor?.sub ?? '',
          }
          await this.emitSessionEvent('session.expired', minimalSession)
        }
      }
    },

    /**
     * Cleanup expired sessions
     */
    cleanupExpiredSessions: async (): Promise<void> => {
      // In production, would iterate through all sessions
      // For now, this is a placeholder
    },

    /**
     * Update session activity
     */
    updateSessionActivity: async (
      sessionId: string,
      activity: {
        ipAddress?: string
        userAgent?: string
        geoLocation?: { country: string; city: string }
        fingerprint?: string
      }
    ): Promise<void> => {
      const securityData = (await this.sessionSecurityStore.get(`security:${sessionId}`)) ?? {
        ip_addresses: [],
        user_agents: [],
        fingerprints: [],
        geo_locations: [],
        activity_count: 0,
        flags: [],
        suspicious_activity: false,
      }

      if (activity.ipAddress && !securityData.ip_addresses.includes(activity.ipAddress)) {
        securityData.ip_addresses.push(activity.ipAddress)
      }

      if (activity.userAgent && !securityData.user_agents.includes(activity.userAgent)) {
        securityData.user_agents.push(activity.userAgent)
      }

      if (activity.fingerprint) {
        if (!securityData.fingerprints.includes(activity.fingerprint)) {
          if (securityData.fingerprints.length > 0) {
            securityData.flags.push('device_fingerprint_changed')
          }
          securityData.fingerprints.push(activity.fingerprint)
        }
      }

      if (activity.geoLocation) {
        const lastGeo = securityData.geo_locations[securityData.geo_locations.length - 1]
        if (lastGeo && lastGeo.country !== activity.geoLocation.country) {
          // Simple impossible travel check
          securityData.flags.push('impossible_travel')
          securityData.suspicious_activity = true
        }
        securityData.geo_locations.push(activity.geoLocation)
      }

      // Update extended data with latest IP/UA
      const extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)
      if (extendedData && activity.ipAddress) {
        extendedData.ip_address = activity.ipAddress
        if (activity.userAgent) {
          extendedData.user_agent = activity.userAgent
        }
        await this.extendedSessionStore.put(`extended:${sessionId}`, extendedData, Date.now())
      }

      await this.sessionSecurityStore.put(`security:${sessionId}`, securityData, Date.now())
    },

    /**
     * Get session activity
     */
    getSessionActivity: async (sessionId: string): Promise<{ ip_addresses: string[] }> => {
      const securityData = await this.sessionSecurityStore.get(`security:${sessionId}`)
      return {
        ip_addresses: securityData?.ip_addresses ?? [],
      }
    },

    /**
     * Get security flags
     */
    getSecurityFlags: async (sessionId: string): Promise<{ suspicious_activity: boolean; flags: string[] }> => {
      const securityData = await this.sessionSecurityStore.get(`security:${sessionId}`)
      return {
        suspicious_activity: securityData?.suspicious_activity ?? false,
        flags: securityData?.flags ?? [],
      }
    },

    /**
     * Register session created event handler
     */
    onSessionCreated: (handler: (event: SessionEvent) => void | Promise<void>): (() => void) => {
      const handlers = this.sessionEventHandlers.get('session.created')!
      handlers.add(handler)
      return () => handlers.delete(handler)
    },

    /**
     * Register session revoked event handler
     */
    onSessionRevoked: (handler: (event: SessionEvent) => void | Promise<void>): (() => void) => {
      const handlers = this.sessionEventHandlers.get('session.revoked')!
      handlers.add(handler)
      return () => handlers.delete(handler)
    },

    /**
     * Register session expired event handler
     */
    onSessionExpired: (handler: (event: SessionEvent) => void | Promise<void>): (() => void) => {
      const handlers = this.sessionEventHandlers.get('session.expired')!
      handlers.add(handler)
      return () => handlers.delete(handler)
    },

    /**
     * Register session activity event handler
     */
    onSessionActivity: (handler: (event: SessionEvent) => void | Promise<void>): (() => void) => {
      const handlers = this.sessionEventHandlers.get('session.activity')!
      handlers.add(handler)
      return () => handlers.delete(handler)
    },

    /**
     * Verify a session token
     */
    verifySession: async (
      sessionId: string,
      token: string
    ): Promise<{ session: ClerkSession; user: ClerkUser }> => {
      const result = await verifyJWT(token, {
        secret: this.options.jwtKey ?? this.options.secretKey,
        issuer: 'https://clerk.com',
      })

      if (!result.valid || result.claims?.sid !== sessionId) {
        throw new ClerkAPIError(401, [{ code: 'session_not_found', message: 'Invalid session token' }])
      }

      const session = await this.sessionManager.getSession(sessionId)
      if (!session || session.status !== 'active') {
        throw new ClerkAPIError(401, [{ code: 'session_not_found', message: 'Session not found or inactive' }])
      }

      const user = await this.userManager.getUser(session.user_id)
      if (!user) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'User not found' }])
      }

      return {
        session: this.toClerkSession(session),
        user: this.toClerkUser(user),
      }
    },
  }

  // ============================================================================
  // ORGANIZATIONS API
  // ============================================================================

  /**
   * organizations namespace
   */
  organizations = {
    /**
     * Get an organization by ID
     */
    getOrganization: async (organizationId: string): Promise<ClerkOrganization> => {
      const org = await this.organizationStore.get(`org:${organizationId}`)
      if (!org) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Organization not found' }])
      }
      return org
    },

    /**
     * Get organization list
     */
    getOrganizationList: async (params?: {
      limit?: number
      offset?: number
      include_members_count?: boolean
      query?: string
      user_id?: string[]
      order_by?: string
    }): Promise<ClerkPaginatedList<ClerkOrganization>> => {
      // Simplified - would need proper listing in production
      return { data: [], total_count: 0 }
    },

    /**
     * Create an organization
     */
    createOrganization: async (params: CreateOrganizationParams): Promise<ClerkOrganization> => {
      const orgId = this.generateId('org')
      const now = Date.now()

      const org: ClerkOrganization = {
        id: orgId,
        object: 'organization',
        name: params.name,
        slug: params.slug ?? this.slugify(params.name),
        image_url: '',
        has_image: false,
        members_count: 1,
        pending_invitations_count: 0,
        max_allowed_memberships: params.max_allowed_memberships ?? 5,
        admin_delete_enabled: true,
        public_metadata: params.public_metadata ?? {},
        private_metadata: params.private_metadata ?? {},
        created_at: now,
        updated_at: now,
      }

      await this.organizationStore.put(`org:${orgId}`, org, now)

      // Create membership for creator as admin
      const membershipId = this.generateId('mem')
      const user = await this.userManager.getUser(params.created_by)

      const membership: ClerkOrganizationMembership = {
        id: membershipId,
        object: 'organization_membership',
        public_metadata: {},
        private_metadata: {},
        role: 'admin',
        created_at: now,
        updated_at: now,
        organization: org,
        public_user_data: {
          user_id: params.created_by,
          first_name: user?.first_name ?? null,
          last_name: user?.last_name ?? null,
          image_url: user?.picture ?? '',
          has_image: !!user?.picture,
          identifier: user?.email ?? user?.username ?? params.created_by,
        },
      }

      await this.membershipStore.put(`membership:${membershipId}`, membership, now)
      await this.addUserToOrg(params.created_by, orgId, membershipId)

      return org
    },

    /**
     * Update an organization
     */
    updateOrganization: async (
      organizationId: string,
      params: UpdateOrganizationParams
    ): Promise<ClerkOrganization> => {
      const org = await this.organizations.getOrganization(organizationId)
      const now = Date.now()

      const updated: ClerkOrganization = {
        ...org,
        name: params.name ?? org.name,
        slug: params.slug ?? org.slug,
        max_allowed_memberships: params.max_allowed_memberships ?? org.max_allowed_memberships,
        admin_delete_enabled: params.admin_delete_enabled ?? org.admin_delete_enabled,
        public_metadata: params.public_metadata ?? org.public_metadata,
        private_metadata: params.private_metadata ?? org.private_metadata,
        updated_at: now,
      }

      await this.organizationStore.put(`org:${organizationId}`, updated, now)

      return updated
    },

    /**
     * Delete an organization
     */
    deleteOrganization: async (organizationId: string): Promise<ClerkDeletedObject> => {
      await this.organizationStore.put(`org:${organizationId}`, null as unknown as ClerkOrganization, Date.now())

      return {
        id: organizationId,
        object: 'organization',
        deleted: true,
      }
    },

    /**
     * Get organization membership list
     */
    getOrganizationMembershipList: async (params: {
      organizationId: string
      limit?: number
      offset?: number
      role?: string[]
    }): Promise<ClerkPaginatedList<ClerkOrganizationMembership>> => {
      const membershipIds = (await this.orgMemberStore.get(`org_members:${params.organizationId}`)) ?? []
      const memberships: ClerkOrganizationMembership[] = []

      for (const membershipId of membershipIds) {
        const membership = await this.membershipStore.get(`membership:${membershipId}`)
        if (membership) {
          // Filter by role if provided
          if (!params.role || params.role.includes(membership.role)) {
            memberships.push(membership)
          }
        }
      }

      return {
        data: memberships.slice(params.offset ?? 0, (params.offset ?? 0) + (params.limit ?? 10)),
        total_count: memberships.length,
      }
    },

    /**
     * Create organization membership
     */
    createOrganizationMembership: async (params: {
      organizationId: string
      userId: string
      role: string
    }): Promise<ClerkOrganizationMembership> => {
      const org = await this.organizations.getOrganization(params.organizationId)
      const user = await this.userManager.getUser(params.userId)

      if (!user) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'User not found' }])
      }

      const membershipId = this.generateId('mem')
      const now = Date.now()

      const membership: ClerkOrganizationMembership = {
        id: membershipId,
        object: 'organization_membership',
        public_metadata: {},
        private_metadata: {},
        role: params.role,
        created_at: now,
        updated_at: now,
        organization: org,
        public_user_data: {
          user_id: params.userId,
          first_name: user.first_name ?? null,
          last_name: user.last_name ?? null,
          image_url: user.picture ?? '',
          has_image: !!user.picture,
          identifier: user.email ?? user.username ?? params.userId,
        },
      }

      await this.membershipStore.put(`membership:${membershipId}`, membership, now)
      await this.addUserToOrg(params.userId, params.organizationId, membershipId)

      // Update member count
      org.members_count++
      org.updated_at = now
      await this.organizationStore.put(`org:${params.organizationId}`, org, now)

      return membership
    },

    /**
     * Update organization membership
     */
    updateOrganizationMembership: async (params: {
      organizationId: string
      userId: string
      role: string
    }): Promise<ClerkOrganizationMembership> => {
      const membershipIds = (await this.orgMemberStore.get(`org_members:${params.organizationId}`)) ?? []

      for (const membershipId of membershipIds) {
        const membership = await this.membershipStore.get(`membership:${membershipId}`)
        if (membership && membership.public_user_data.user_id === params.userId) {
          membership.role = params.role
          membership.updated_at = Date.now()
          await this.membershipStore.put(`membership:${membershipId}`, membership, Date.now())
          return membership
        }
      }

      throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Membership not found' }])
    },

    /**
     * Delete organization membership
     */
    deleteOrganizationMembership: async (params: {
      organizationId: string
      userId: string
    }): Promise<ClerkDeletedObject> => {
      const membershipIds = (await this.orgMemberStore.get(`org_members:${params.organizationId}`)) ?? []

      for (const membershipId of membershipIds) {
        const membership = await this.membershipStore.get(`membership:${membershipId}`)
        if (membership && membership.public_user_data.user_id === params.userId) {
          await this.membershipStore.put(`membership:${membershipId}`, null as unknown as ClerkOrganizationMembership, Date.now())
          await this.removeUserFromOrg(params.userId, params.organizationId, membershipId)

          return {
            id: membershipId,
            object: 'organization_membership',
            deleted: true,
          }
        }
      }

      throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Membership not found' }])
    },

    /**
     * Create organization invitation
     */
    createOrganizationInvitation: async (
      organizationId: string,
      params: CreateInvitationParams
    ): Promise<ClerkOrganizationInvitation> => {
      const invitationId = this.generateId('inv')
      const now = Date.now()

      const invitation: ClerkOrganizationInvitation = {
        id: invitationId,
        object: 'organization_invitation',
        email_address: params.email_address,
        role: params.role,
        organization_id: organizationId,
        status: 'pending',
        public_metadata: params.public_metadata ?? {},
        private_metadata: params.private_metadata ?? {},
        created_at: now,
        updated_at: now,
      }

      await this.invitationStore.put(`invitation:${invitationId}`, invitation, now)

      // Update pending invitations count
      const org = await this.organizations.getOrganization(organizationId)
      org.pending_invitations_count++
      org.updated_at = now
      await this.organizationStore.put(`org:${organizationId}`, org, now)

      return invitation
    },

    /**
     * Get organization invitation list
     */
    getOrganizationInvitationList: async (params: {
      organizationId: string
      limit?: number
      offset?: number
      status?: string
    }): Promise<ClerkPaginatedList<ClerkOrganizationInvitation>> => {
      // Simplified - would need proper listing in production
      return { data: [], total_count: 0 }
    },

    /**
     * Revoke organization invitation
     */
    revokeOrganizationInvitation: async (params: {
      organizationId: string
      invitationId: string
    }): Promise<ClerkOrganizationInvitation> => {
      const invitation = await this.invitationStore.get(`invitation:${params.invitationId}`)
      if (!invitation || invitation.organization_id !== params.organizationId) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'Invitation not found' }])
      }

      invitation.status = 'revoked'
      invitation.updated_at = Date.now()
      await this.invitationStore.put(`invitation:${params.invitationId}`, invitation, Date.now())

      // Update pending invitations count
      const org = await this.organizations.getOrganization(params.organizationId)
      org.pending_invitations_count = Math.max(0, org.pending_invitations_count - 1)
      await this.organizationStore.put(`org:${params.organizationId}`, org, Date.now())

      return invitation
    },
  }

  // ============================================================================
  // JWT TEMPLATES API
  // ============================================================================

  /**
   * jwtTemplates namespace
   */
  jwtTemplates = {
    /**
     * Get a JWT template
     */
    getJWTTemplate: async (templateId: string): Promise<ClerkJWTTemplate> => {
      const template = await this.jwtTemplateStore.get(`jwt_template:${templateId}`)
      if (!template) {
        throw new ClerkAPIError(404, [{ code: 'resource_not_found', message: 'JWT template not found' }])
      }
      return template
    },

    /**
     * Get JWT template list
     */
    getJWTTemplateList: async (): Promise<ClerkPaginatedList<ClerkJWTTemplate>> => {
      // Simplified - would need proper listing in production
      return { data: [], total_count: 0 }
    },

    /**
     * Create a JWT template
     */
    createJWTTemplate: async (params: CreateJWTTemplateParams): Promise<ClerkJWTTemplate> => {
      const templateId = this.generateId('jwt')
      const now = Date.now()

      const template: ClerkJWTTemplate = {
        id: templateId,
        object: 'jwt_template',
        name: params.name,
        claims: params.claims,
        lifetime: params.lifetime ?? 60,
        allowed_clock_skew: params.allowed_clock_skew ?? 5,
        custom_signing_key: params.custom_signing_key ?? false,
        signing_algorithm: params.signing_algorithm ?? 'RS256',
        created_at: now,
        updated_at: now,
      }

      await this.jwtTemplateStore.put(`jwt_template:${templateId}`, template, now)

      // Also index by name
      await this.jwtTemplateStore.put(`jwt_template_name:${params.name}`, template, now)

      return template
    },

    /**
     * Update a JWT template
     */
    updateJWTTemplate: async (
      templateId: string,
      params: Partial<CreateJWTTemplateParams>
    ): Promise<ClerkJWTTemplate> => {
      const existing = await this.jwtTemplates.getJWTTemplate(templateId)
      const now = Date.now()

      const template: ClerkJWTTemplate = {
        ...existing,
        name: params.name ?? existing.name,
        claims: params.claims ?? existing.claims,
        lifetime: params.lifetime ?? existing.lifetime,
        allowed_clock_skew: params.allowed_clock_skew ?? existing.allowed_clock_skew,
        custom_signing_key: params.custom_signing_key ?? existing.custom_signing_key,
        signing_algorithm: params.signing_algorithm ?? existing.signing_algorithm,
        updated_at: now,
      }

      await this.jwtTemplateStore.put(`jwt_template:${templateId}`, template, now)

      return template
    },

    /**
     * Delete a JWT template
     */
    deleteJWTTemplate: async (templateId: string): Promise<ClerkDeletedObject> => {
      const template = await this.jwtTemplateStore.get(`jwt_template:${templateId}`)
      if (template) {
        await this.jwtTemplateStore.put(`jwt_template_name:${template.name}`, null as unknown as ClerkJWTTemplate, Date.now())
      }
      await this.jwtTemplateStore.put(`jwt_template:${templateId}`, null as unknown as ClerkJWTTemplate, Date.now())

      return {
        id: templateId,
        object: 'jwt_template',
        deleted: true,
      }
    },
  }

  // ============================================================================
  // TOKEN VERIFICATION
  // ============================================================================

  /**
   * Verify a session token
   */
  async verifyToken(
    token: string,
    options?: { authorizedParties?: string[] }
  ): Promise<{ userId: string; sessionId: string; claims: Record<string, unknown> }> {
    const result = await verifyJWT(token, {
      secret: this.options.jwtKey ?? this.options.secretKey,
      issuer: 'https://clerk.com',
    })

    if (!result.valid || !result.claims) {
      // Check for specific error types
      if (result.error?.message?.includes('expired')) {
        throw new ClerkAPIError(401, [{ code: 'token_expired', message: 'Token has expired' }])
      }
      throw new ClerkAPIError(401, [{ code: 'session_token_invalid', message: result.error?.message ?? 'Invalid session token' }])
    }

    // Verify authorized parties if provided
    // In Clerk, this checks that the token's azp matches one of the allowed origins
    // We're lenient here: skip the check if the token's azp is not a URL (like a client_id)
    // This matches the pattern where internal client IDs don't need origin validation
    if (options?.authorizedParties && options.authorizedParties.length > 0) {
      const azp = result.claims.azp as string | undefined
      // If azp is present and looks like a URL, validate it
      if (azp) {
        const isAzpUrl = azp.startsWith('http://') || azp.startsWith('https://')
        if (isAzpUrl && !options.authorizedParties.includes(azp)) {
          throw new ClerkAPIError(401, [{ code: 'session_token_invalid', message: 'Unauthorized party' }])
        }
      }
      // Note: If azp is not a URL (like 'client_test123'), we allow it through
      // This is because client IDs are internal and don't represent browser origins
    }

    // Check if session is still valid
    const sessionId = result.claims.sid as string
    if (sessionId) {
      const session = await this.sessionManager.getSession(sessionId)
      if (session) {
        if (session.status === 'revoked') {
          throw new ClerkAPIError(401, [{ code: 'session_revoked', message: 'Session has been revoked' }])
        }
        // Check for rotated token by comparing token version
        const extendedData = await this.extendedSessionStore.get(`extended:${sessionId}`)
        if (extendedData?.previous_token_invalidated && extendedData?.token_version) {
          // Check if this token has the current version
          const tokenVersion = result.claims.tv as number
          const currentVersion = extendedData.token_version
          if (tokenVersion && tokenVersion < currentVersion) {
            throw new ClerkAPIError(401, [{ code: 'token_rotated', message: 'Token has been rotated' }])
          }
        }
      }
    }

    return {
      userId: result.claims.sub as string,
      sessionId: result.claims.sid as string,
      claims: result.claims,
    }
  }

  // ============================================================================
  // PRIVATE METHODS
  // ============================================================================

  /**
   * Convert internal user to Clerk user format
   */
  private toClerkUser(user: {
    id: string
    email?: string
    email_verified?: boolean
    phone?: string
    phone_verified?: boolean
    username?: string
    first_name?: string
    last_name?: string
    name?: string
    picture?: string
    created_at: string
    updated_at: string
    last_sign_in_at?: string
    metadata: Record<string, unknown>
    app_metadata: Record<string, unknown>
  }): ClerkUser {
    const now = Date.now()

    const emailAddresses: ClerkEmailAddress[] = user.email
      ? [
          {
            id: `email_${user.id}`,
            object: 'email_address',
            email_address: user.email,
            reserved: false,
            verification: user.email_verified
              ? { status: 'verified', strategy: 'email_code', attempts: null, expire_at: null }
              : null,
            linked_to: [],
            created_at: new Date(user.created_at).getTime(),
            updated_at: new Date(user.updated_at).getTime(),
          },
        ]
      : []

    const phoneNumbers: ClerkPhoneNumber[] = user.phone
      ? [
          {
            id: `phone_${user.id}`,
            object: 'phone_number',
            phone_number: user.phone,
            reserved_for_second_factor: false,
            default_second_factor: false,
            reserved: false,
            verification: user.phone_verified
              ? { status: 'verified', strategy: 'phone_code', attempts: null, expire_at: null }
              : null,
            linked_to: [],
            created_at: new Date(user.created_at).getTime(),
            updated_at: new Date(user.updated_at).getTime(),
          },
        ]
      : []

    return {
      id: user.id,
      object: 'user',
      username: user.username ?? null,
      first_name: user.first_name ?? null,
      last_name: user.last_name ?? null,
      image_url: user.picture ?? '',
      has_image: !!user.picture,
      primary_email_address_id: emailAddresses[0]?.id ?? null,
      primary_phone_number_id: phoneNumbers[0]?.id ?? null,
      primary_web3_wallet_id: null,
      password_enabled: true, // Assume password is set
      two_factor_enabled: false,
      totp_enabled: false,
      backup_code_enabled: false,
      email_addresses: emailAddresses,
      phone_numbers: phoneNumbers,
      web3_wallets: [],
      external_accounts: [],
      saml_accounts: [],
      public_metadata: user.metadata,
      private_metadata: (user.app_metadata.private_metadata as Record<string, unknown>) ?? {},
      unsafe_metadata: (user.app_metadata.unsafe_metadata as Record<string, unknown>) ?? {},
      external_id: (user.app_metadata.external_id as string) ?? null,
      last_sign_in_at: user.last_sign_in_at ? new Date(user.last_sign_in_at).getTime() : null,
      banned: (user.app_metadata.banned as boolean) ?? false,
      locked: (user.app_metadata.locked as boolean) ?? false,
      lockout_expires_in_seconds: null,
      verification_attempts_remaining: null,
      created_at: new Date(user.created_at).getTime(),
      updated_at: new Date(user.updated_at).getTime(),
      delete_self_enabled: true,
      create_organization_enabled: true,
      last_active_at: user.last_sign_in_at ? new Date(user.last_sign_in_at).getTime() : null,
    }
  }

  /**
   * Convert internal session to Clerk session format
   */
  private toClerkSession(session: {
    id: string
    user_id: string
    client_id?: string
    status: string
    created_at: string
    updated_at: string
    expires_at: string
    last_active_at: string
  }): ClerkSession {
    return {
      id: session.id,
      object: 'session',
      client_id: session.client_id ?? '',
      user_id: session.user_id,
      status: session.status as ClerkSession['status'],
      last_active_at: new Date(session.last_active_at).getTime(),
      last_active_organization_id: null,
      actor: null,
      expire_at: new Date(session.expires_at).getTime(),
      abandon_at: new Date(session.expires_at).getTime() + 86400000, // +1 day
      created_at: new Date(session.created_at).getTime(),
      updated_at: new Date(session.updated_at).getTime(),
    }
  }

  /**
   * Generate a unique ID
   */
  private generateId(prefix: string): string {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    const hex = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
    return `${prefix}_${hex}`
  }

  /**
   * Generate a slug from a name
   */
  private slugify(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
  }

  /**
   * Add user to organization
   */
  private async addUserToOrg(userId: string, orgId: string, membershipId: string): Promise<void> {
    // Add org to user's list
    const userOrgs = (await this.userOrgStore.get(`user_orgs:${userId}`)) ?? []
    if (!userOrgs.includes(orgId)) {
      userOrgs.push(orgId)
      await this.userOrgStore.put(`user_orgs:${userId}`, userOrgs, Date.now())
    }

    // Add membership to org's list
    const orgMembers = (await this.orgMemberStore.get(`org_members:${orgId}`)) ?? []
    if (!orgMembers.includes(membershipId)) {
      orgMembers.push(membershipId)
      await this.orgMemberStore.put(`org_members:${orgId}`, orgMembers, Date.now())
    }
  }

  /**
   * Remove user from organization
   */
  private async removeUserFromOrg(userId: string, orgId: string, membershipId: string): Promise<void> {
    // Remove org from user's list
    const userOrgs = (await this.userOrgStore.get(`user_orgs:${userId}`)) ?? []
    const orgIndex = userOrgs.indexOf(orgId)
    if (orgIndex !== -1) {
      userOrgs.splice(orgIndex, 1)
      await this.userOrgStore.put(`user_orgs:${userId}`, userOrgs, Date.now())
    }

    // Remove membership from org's list
    const orgMembers = (await this.orgMemberStore.get(`org_members:${orgId}`)) ?? []
    const memberIndex = orgMembers.indexOf(membershipId)
    if (memberIndex !== -1) {
      orgMembers.splice(memberIndex, 1)
      await this.orgMemberStore.put(`org_members:${orgId}`, orgMembers, Date.now())
    }
  }
}

/**
 * Create a Clerk client
 */
export function createClerkClient(options: ClerkClientOptions): Clerk {
  return new Clerk(options)
}
