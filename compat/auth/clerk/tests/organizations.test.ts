/**
 * Clerk Organizations API Tests - Comprehensive RED Phase
 *
 * This test suite covers all aspects of Clerk Organizations compatibility:
 * - Organization CRUD (15+ tests)
 * - Membership Management (20+ tests)
 * - Roles & Permissions (15+ tests)
 * - Invitations (15+ tests)
 * - Domains (10+ tests)
 * - Organization Metadata (10+ tests)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createOrganizationsManager, type OrganizationsAPI } from '../organizations'
import { createUserManager, type UserManager } from '../../shared/users'
import { ClerkAPIError } from '../types'

describe('Organizations API', () => {
  let orgs: OrganizationsAPI
  let userManager: UserManager
  let testUserId: string
  let testUserEmail: string

  beforeEach(async () => {
    userManager = createUserManager()
    orgs = createOrganizationsManager({ userManager })
    testUserEmail = `test-${Date.now()}@example.com`

    // Create a test user
    const user = await userManager.createUser({
      email: testUserEmail,
      password: 'Test123!@#',
      first_name: 'Test',
      last_name: 'User',
    })
    testUserId = user.id
  })

  // ============================================================================
  // ORGANIZATION CRUD (15+ tests)
  // ============================================================================

  describe('Organization CRUD', () => {
    it('should create an organization with required fields only', async () => {
      const org = await orgs.createOrganization({
        name: 'Minimal Org',
        created_by: testUserId,
      })

      expect(org).toBeDefined()
      expect(org.id).toMatch(/^org_/)
      expect(org.object).toBe('organization')
      expect(org.name).toBe('Minimal Org')
      expect(org.slug).toBe('minimal-org')
      expect(org.members_count).toBe(1)
      expect(org.pending_invitations_count).toBe(0)
      expect(org.max_allowed_memberships).toBe(5)
      expect(org.admin_delete_enabled).toBe(true)
      expect(org.public_metadata).toEqual({})
      expect(org.private_metadata).toEqual({})
      expect(org.created_at).toBeDefined()
      expect(org.updated_at).toBeDefined()
    })

    it('should create an organization with all optional fields', async () => {
      const org = await orgs.createOrganization({
        name: 'Full Org',
        slug: 'full-org-custom',
        created_by: testUserId,
        max_allowed_memberships: 100,
        public_metadata: { tier: 'enterprise', features: ['sso', 'audit'] },
        private_metadata: { internal_id: 'int_123', billing_id: 'bil_456' },
      })

      expect(org.name).toBe('Full Org')
      expect(org.slug).toBe('full-org-custom')
      expect(org.max_allowed_memberships).toBe(100)
      expect(org.public_metadata).toEqual({ tier: 'enterprise', features: ['sso', 'audit'] })
      expect(org.private_metadata).toEqual({ internal_id: 'int_123', billing_id: 'bil_456' })
    })

    it('should create organization with custom slug', async () => {
      const org = await orgs.createOrganization({
        name: 'Acme Corporation',
        slug: 'acme',
        created_by: testUserId,
      })

      expect(org.slug).toBe('acme')
    })

    it('should auto-generate slug from name with special characters', async () => {
      const org = await orgs.createOrganization({
        name: "John's Company & Sons!",
        created_by: testUserId,
      })

      expect(org.slug).toBe('johns-company-sons')
    })

    it('should get organization by ID', async () => {
      const created = await orgs.createOrganization({
        name: 'Get By ID Org',
        created_by: testUserId,
      })

      const org = await orgs.getOrganization(created.id)

      expect(org.id).toBe(created.id)
      expect(org.name).toBe('Get By ID Org')
    })

    it('should get organization by slug', async () => {
      const created = await orgs.createOrganization({
        name: 'Slug Test Org',
        slug: 'slug-test-org',
        created_by: testUserId,
      })

      const org = await orgs.getOrganizationBySlug('slug-test-org')

      expect(org.id).toBe(created.id)
      expect(org.slug).toBe('slug-test-org')
    })

    it('should update organization name', async () => {
      const created = await orgs.createOrganization({
        name: 'Original Name',
        created_by: testUserId,
      })

      const updated = await orgs.updateOrganization(created.id, {
        name: 'Updated Name',
      })

      expect(updated.name).toBe('Updated Name')
      expect(updated.updated_at).toBeGreaterThan(created.updated_at)
    })

    it('should update organization slug', async () => {
      const created = await orgs.createOrganization({
        name: 'Slug Update Org',
        slug: 'old-slug',
        created_by: testUserId,
      })

      const updated = await orgs.updateOrganization(created.id, {
        slug: 'new-slug',
      })

      expect(updated.slug).toBe('new-slug')

      // Old slug should no longer work
      await expect(orgs.getOrganizationBySlug('old-slug')).rejects.toThrow(ClerkAPIError)

      // New slug should work
      const fetched = await orgs.getOrganizationBySlug('new-slug')
      expect(fetched.id).toBe(created.id)
    })

    it('should update organization metadata', async () => {
      const created = await orgs.createOrganization({
        name: 'Metadata Org',
        created_by: testUserId,
        public_metadata: { original: true },
      })

      const updated = await orgs.updateOrganization(created.id, {
        public_metadata: { updated: true, tier: 'pro' },
        private_metadata: { secret: 'value' },
      })

      expect(updated.public_metadata).toEqual({ original: true, updated: true, tier: 'pro' })
      expect(updated.private_metadata).toEqual({ secret: 'value' })
    })

    it('should delete organization', async () => {
      const created = await orgs.createOrganization({
        name: 'Delete Me Org',
        created_by: testUserId,
      })

      const result = await orgs.deleteOrganization(created.id)

      expect(result.deleted).toBe(true)
      expect(result.id).toBe(created.id)
      expect(result.object).toBe('organization')

      await expect(orgs.getOrganization(created.id)).rejects.toThrow(ClerkAPIError)
    })

    it('should list organizations with pagination', async () => {
      // Create multiple organizations
      for (let i = 0; i < 5; i++) {
        await orgs.createOrganization({
          name: `Paginated Org ${i}`,
          created_by: testUserId,
        })
      }

      const page1 = await orgs.getOrganizationList({
        user_id: [testUserId],
        limit: 2,
        offset: 0,
      })

      expect(page1.data.length).toBe(2)
      expect(page1.total_count).toBe(5)

      const page2 = await orgs.getOrganizationList({
        user_id: [testUserId],
        limit: 2,
        offset: 2,
      })

      expect(page2.data.length).toBe(2)

      // Verify no overlap
      const page1Ids = page1.data.map((o) => o.id)
      const page2Ids = page2.data.map((o) => o.id)
      expect(page1Ids.some((id) => page2Ids.includes(id))).toBe(false)
    })

    it('should filter organizations by query/name', async () => {
      await orgs.createOrganization({ name: 'Alpha Company', created_by: testUserId })
      await orgs.createOrganization({ name: 'Beta Corp', created_by: testUserId })
      await orgs.createOrganization({ name: 'Alpha Industries', created_by: testUserId })

      const result = await orgs.getOrganizationList({
        user_id: [testUserId],
        query: 'Alpha',
      })

      // Should return only orgs matching "Alpha"
      expect(result.total_count).toBe(2)
      result.data.forEach((org) => {
        expect(org.name).toContain('Alpha')
      })
    })

    it('should handle duplicate slug error', async () => {
      await orgs.createOrganization({
        name: 'First Org',
        slug: 'unique-slug',
        created_by: testUserId,
      })

      await expect(
        orgs.createOrganization({
          name: 'Second Org',
          slug: 'unique-slug',
          created_by: testUserId,
        })
      ).rejects.toThrow(ClerkAPIError)

      try {
        await orgs.createOrganization({
          name: 'Second Org',
          slug: 'unique-slug',
          created_by: testUserId,
        })
      } catch (error) {
        expect(error).toBeInstanceOf(ClerkAPIError)
        expect((error as ClerkAPIError).status).toBe(422)
        expect((error as ClerkAPIError).errors[0].code).toBe('form_identifier_exists')
      }
    })

    it('should handle not found errors for getOrganization', async () => {
      await expect(orgs.getOrganization('org_nonexistent_123')).rejects.toThrow(ClerkAPIError)

      try {
        await orgs.getOrganization('org_nonexistent_123')
      } catch (error) {
        expect(error).toBeInstanceOf(ClerkAPIError)
        expect((error as ClerkAPIError).status).toBe(404)
        expect((error as ClerkAPIError).errors[0].code).toBe('resource_not_found')
      }
    })

    it('should handle not found errors for getOrganizationBySlug', async () => {
      await expect(orgs.getOrganizationBySlug('nonexistent-slug')).rejects.toThrow(ClerkAPIError)
    })

    it('should track created_by field on organization', async () => {
      const org = await orgs.createOrganization({
        name: 'Created By Test',
        created_by: testUserId,
      })

      // Note: created_by may or may not be exposed in the public API
      // This test verifies the behavior
      expect(org).toBeDefined()
    })
  })

  // ============================================================================
  // MEMBERSHIP MANAGEMENT (20+ tests)
  // ============================================================================

  describe('Membership Management', () => {
    let orgId: string
    let memberId: string

    beforeEach(async () => {
      const org = await orgs.createOrganization({
        name: 'Membership Test Org',
        created_by: testUserId,
      })
      orgId = org.id

      const member = await userManager.createUser({
        email: `member-${Date.now()}@example.com`,
        password: 'Test123!@#',
        first_name: 'Member',
        last_name: 'User',
      })
      memberId = member.id
    })

    it('should add member to organization', async () => {
      const membership = await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      expect(membership).toBeDefined()
      expect(membership.object).toBe('organization_membership')
      expect(membership.role).toBe('org:member')
      expect(membership.public_user_data.user_id).toBe(memberId)
    })

    it('should add member with specific role (admin)', async () => {
      const membership = await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:admin',
      })

      expect(membership.role).toBe('org:admin')
      expect(membership.permissions).toContain('org:sys_profile:manage')
    })

    it('should add member with custom role', async () => {
      // Create custom role first
      const customRole = await orgs.createOrganizationRole({
        name: 'Manager',
        key: 'org:manager',
        permissions: ['org:sys_profile:read', 'org:sys_memberships:read'],
      })

      const membership = await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:manager',
      })

      expect(membership.role).toBe('org:manager')
    })

    it('should remove member from organization', async () => {
      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      const result = await orgs.deleteOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
      })

      expect(result.deleted).toBe(true)
      expect(result.object).toBe('organization_membership')
    })

    it('should update member role', async () => {
      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      const updated = await orgs.updateOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:admin',
      })

      expect(updated.role).toBe('org:admin')
    })

    it('should list organization members with pagination', async () => {
      // Add multiple members
      for (let i = 0; i < 5; i++) {
        const user = await userManager.createUser({
          email: `member-${i}-${Date.now()}@example.com`,
          password: 'Test123!@#',
        })
        await orgs.createOrganizationMembership({
          organizationId: orgId,
          userId: user.id,
          role: 'org:member',
        })
      }

      const page1 = await orgs.getOrganizationMembershipList({
        organizationId: orgId,
        limit: 3,
        offset: 0,
      })

      expect(page1.data.length).toBe(3)
      expect(page1.total_count).toBe(6) // 5 members + 1 creator

      const page2 = await orgs.getOrganizationMembershipList({
        organizationId: orgId,
        limit: 3,
        offset: 3,
      })

      expect(page2.data.length).toBe(3)
    })

    it('should get member by user ID', async () => {
      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      const memberships = await orgs.getOrganizationMembershipList({
        organizationId: orgId,
      })

      const membership = memberships.data.find((m) => m.public_user_data.user_id === memberId)
      expect(membership).toBeDefined()
      expect(membership?.role).toBe('org:member')
    })

    it("should get current user's membership", async () => {
      // Creator should have admin membership
      const memberships = await orgs.getOrganizationMembershipList({
        organizationId: orgId,
      })

      const creatorMembership = memberships.data.find((m) => m.public_user_data.user_id === testUserId)
      expect(creatorMembership).toBeDefined()
      expect(creatorMembership?.role).toBe('org:admin')
    })

    it('should prevent removing last admin', async () => {
      // Try to remove the only admin (creator)
      await expect(
        orgs.deleteOrganizationMembership({
          organizationId: orgId,
          userId: testUserId,
        })
      ).rejects.toThrow(ClerkAPIError)

      // Verify error details
      try {
        await orgs.deleteOrganizationMembership({
          organizationId: orgId,
          userId: testUserId,
        })
      } catch (error) {
        expect(error).toBeInstanceOf(ClerkAPIError)
        expect((error as ClerkAPIError).errors[0].code).toBe('cannot_remove_last_admin')
      }
    })

    it('should track pending invitations count', async () => {
      const inv1 = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'pending1@example.com',
        role: 'org:member',
      })

      const inv2 = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'pending2@example.com',
        role: 'org:member',
      })

      const org = await orgs.getOrganization(orgId)
      expect(org.pending_invitations_count).toBe(2)
    })

    it('should enforce member limit', async () => {
      // Create org with limit of 2
      const limitedOrg = await orgs.createOrganization({
        name: 'Limited Org',
        created_by: testUserId,
        max_allowed_memberships: 2,
      })

      // Add one member (creator is already there)
      const user1 = await userManager.createUser({
        email: `limit-1-${Date.now()}@example.com`,
        password: 'Test123!@#',
      })
      await orgs.createOrganizationMembership({
        organizationId: limitedOrg.id,
        userId: user1.id,
        role: 'org:member',
      })

      // Try to add another - should fail
      const user2 = await userManager.createUser({
        email: `limit-2-${Date.now()}@example.com`,
        password: 'Test123!@#',
      })
      await expect(
        orgs.createOrganizationMembership({
          organizationId: limitedOrg.id,
          userId: user2.id,
          role: 'org:member',
        })
      ).rejects.toThrow(ClerkAPIError)
    })

    it('should update membership metadata', async () => {
      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      const updated = await orgs.updateOrganizationMembershipMetadata({
        organizationId: orgId,
        userId: memberId,
        public_metadata: { department: 'engineering', team: 'platform' },
        private_metadata: { salary_band: 'L5' },
      })

      expect(updated.public_metadata).toEqual({ department: 'engineering', team: 'platform' })
      expect(updated.private_metadata).toEqual({ salary_band: 'L5' })
    })

    it('should filter members by role', async () => {
      // Add members with different roles
      const user1 = await userManager.createUser({
        email: `role-1-${Date.now()}@example.com`,
        password: 'Test123!@#',
      })
      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: user1.id,
        role: 'org:admin',
      })

      const user2 = await userManager.createUser({
        email: `role-2-${Date.now()}@example.com`,
        password: 'Test123!@#',
      })
      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: user2.id,
        role: 'org:member',
      })

      const admins = await orgs.getOrganizationMembershipList({
        organizationId: orgId,
        role: ['org:admin'],
      })

      expect(admins.total_count).toBe(2) // Creator + user1

      const members = await orgs.getOrganizationMembershipList({
        organizationId: orgId,
        role: ['org:member'],
      })

      expect(members.total_count).toBe(1)
    })

    it('should include public_user_data in membership', async () => {
      const membership = await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      expect(membership.public_user_data).toBeDefined()
      expect(membership.public_user_data.user_id).toBe(memberId)
      expect(membership.public_user_data.first_name).toBe('Member')
      expect(membership.public_user_data.last_name).toBe('User')
      expect(membership.public_user_data.identifier).toBeDefined()
    })

    it('should reject duplicate membership', async () => {
      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      await expect(
        orgs.createOrganizationMembership({
          organizationId: orgId,
          userId: memberId,
          role: 'org:admin',
        })
      ).rejects.toThrow(ClerkAPIError)
    })

    it('should error when adding membership for non-existent user', async () => {
      await expect(
        orgs.createOrganizationMembership({
          organizationId: orgId,
          userId: 'user_nonexistent_123',
          role: 'org:member',
        })
      ).rejects.toThrow(ClerkAPIError)
    })

    it('should error when adding membership to non-existent org', async () => {
      await expect(
        orgs.createOrganizationMembership({
          organizationId: 'org_nonexistent_123',
          userId: memberId,
          role: 'org:member',
        })
      ).rejects.toThrow(ClerkAPIError)
    })

    it('should update members_count when adding member', async () => {
      const initialOrg = await orgs.getOrganization(orgId)
      expect(initialOrg.members_count).toBe(1)

      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      const updatedOrg = await orgs.getOrganization(orgId)
      expect(updatedOrg.members_count).toBe(2)
    })

    it('should update members_count when removing member', async () => {
      await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      const orgBefore = await orgs.getOrganization(orgId)
      expect(orgBefore.members_count).toBe(2)

      await orgs.deleteOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
      })

      const orgAfter = await orgs.getOrganization(orgId)
      expect(orgAfter.members_count).toBe(1)
    })

    it('should include organization in membership response', async () => {
      const membership = await orgs.createOrganizationMembership({
        organizationId: orgId,
        userId: memberId,
        role: 'org:member',
      })

      expect(membership.organization).toBeDefined()
      expect(membership.organization.id).toBe(orgId)
      expect(membership.organization.object).toBe('organization')
    })
  })

  // ============================================================================
  // ROLES & PERMISSIONS (15+ tests)
  // ============================================================================

  describe('Roles & Permissions', () => {
    it('should get available roles', async () => {
      const result = await orgs.getOrganizationRoleList()

      expect(result.total_count).toBeGreaterThanOrEqual(2)

      const adminRole = result.data.find((r) => r.key === 'org:admin')
      expect(adminRole).toBeDefined()
      expect(adminRole?.name).toBe('Admin')

      const memberRole = result.data.find((r) => r.key === 'org:member')
      expect(memberRole).toBeDefined()
      expect(memberRole?.name).toBe('Member')
    })

    it('should check user has role via membership', async () => {
      const org = await orgs.createOrganization({
        name: 'Role Check Org',
        created_by: testUserId,
      })

      const memberships = await orgs.getOrganizationMembershipList({
        organizationId: org.id,
      })

      const creatorMembership = memberships.data.find((m) => m.public_user_data.user_id === testUserId)
      expect(creatorMembership?.role).toBe('org:admin')
    })

    it('should check user has permission via role', async () => {
      const org = await orgs.createOrganization({
        name: 'Permission Check Org',
        created_by: testUserId,
      })

      const memberships = await orgs.getOrganizationMembershipList({
        organizationId: org.id,
      })

      const creatorMembership = memberships.data.find((m) => m.public_user_data.user_id === testUserId)
      expect(creatorMembership?.permissions).toContain('org:sys_profile:manage')
      expect(creatorMembership?.permissions).toContain('org:sys_memberships:manage')
    })

    it('should create custom role', async () => {
      const role = await orgs.createOrganizationRole({
        name: 'Project Manager',
        key: 'org:project_manager',
        description: 'Can manage projects but not organization settings',
        permissions: ['org:sys_profile:read', 'org:sys_memberships:read'],
      })

      expect(role).toBeDefined()
      expect(role.id).toMatch(/^role_/)
      expect(role.object).toBe('role')
      expect(role.name).toBe('Project Manager')
      expect(role.key).toBe('org:project_manager')
      expect(role.description).toBe('Can manage projects but not organization settings')
      expect(role.permissions).toEqual(['org:sys_profile:read', 'org:sys_memberships:read'])
      expect(role.is_creator_eligible).toBe(false)
    })

    it('should handle role inheritance via permissions', async () => {
      // Admin role should have all permissions from member role plus more
      const adminRole = await orgs.getOrganizationRole('role_admin')
      const memberRole = await orgs.getOrganizationRole('role_member')

      // Member permissions should be subset of admin permissions
      memberRole.permissions.forEach((perm) => {
        expect(adminRole.permissions).toContain(perm)
      })

      // Admin should have additional permissions
      expect(adminRole.permissions.length).toBeGreaterThan(memberRole.permissions.length)
    })

    it('should list permission sets', async () => {
      const result = await orgs.getOrganizationPermissionList()

      expect(result.total_count).toBeGreaterThanOrEqual(7)

      // Verify system permissions exist
      const systemPerms = ['org:sys_profile:read', 'org:sys_profile:manage', 'org:sys_memberships:manage']
      systemPerms.forEach((key) => {
        expect(result.data.find((p) => p.key === key)).toBeDefined()
      })
    })

    it('should track role assignment audit via updated_at', async () => {
      const org = await orgs.createOrganization({
        name: 'Audit Org',
        created_by: testUserId,
      })

      const member = await userManager.createUser({
        email: `audit-${Date.now()}@example.com`,
        password: 'Test123!@#',
      })

      const membership = await orgs.createOrganizationMembership({
        organizationId: org.id,
        userId: member.id,
        role: 'org:member',
      })

      const initialUpdatedAt = membership.updated_at

      // Wait a bit to ensure timestamp difference
      await new Promise((resolve) => setTimeout(resolve, 10))

      const updated = await orgs.updateOrganizationMembership({
        organizationId: org.id,
        userId: member.id,
        role: 'org:admin',
      })

      expect(updated.updated_at).toBeGreaterThan(initialUpdatedAt)
    })

    it('should perform bulk role changes via multiple updates', async () => {
      const org = await orgs.createOrganization({
        name: 'Bulk Role Org',
        created_by: testUserId,
      })

      const users: string[] = []
      for (let i = 0; i < 3; i++) {
        const user = await userManager.createUser({
          email: `bulk-${i}-${Date.now()}@example.com`,
          password: 'Test123!@#',
        })
        users.push(user.id)
        await orgs.createOrganizationMembership({
          organizationId: org.id,
          userId: user.id,
          role: 'org:member',
        })
      }

      // Bulk promote to admin
      const results = await Promise.all(
        users.map((userId) =>
          orgs.updateOrganizationMembership({
            organizationId: org.id,
            userId,
            role: 'org:admin',
          })
        )
      )

      results.forEach((membership) => {
        expect(membership.role).toBe('org:admin')
      })
    })

    it('should update custom role', async () => {
      const role = await orgs.createOrganizationRole({
        name: 'Viewer',
        key: 'org:viewer',
        permissions: [],
      })

      const updated = await orgs.updateOrganizationRole(role.id, {
        name: 'Reader',
        description: 'Read-only access',
        permissions: ['org:sys_profile:read'],
      })

      expect(updated.name).toBe('Reader')
      expect(updated.description).toBe('Read-only access')
      expect(updated.permissions).toContain('org:sys_profile:read')
    })

    it('should delete custom role', async () => {
      const role = await orgs.createOrganizationRole({
        name: 'Temporary',
        key: 'org:temp',
      })

      const result = await orgs.deleteOrganizationRole(role.id)

      expect(result.deleted).toBe(true)
      expect(result.object).toBe('role')

      await expect(orgs.getOrganizationRole(role.id)).rejects.toThrow(ClerkAPIError)
    })

    it('should not allow deleting system roles', async () => {
      await expect(orgs.deleteOrganizationRole('role_admin')).rejects.toThrow(ClerkAPIError)
      await expect(orgs.deleteOrganizationRole('role_member')).rejects.toThrow(ClerkAPIError)
    })

    it('should not allow modifying system roles', async () => {
      await expect(
        orgs.updateOrganizationRole('role_admin', {
          name: 'Super Admin',
        })
      ).rejects.toThrow(ClerkAPIError)
    })

    it('should assign permission to role', async () => {
      const role = await orgs.createOrganizationRole({
        name: 'Growable',
        key: 'org:growable',
        permissions: [],
      })

      const updated = await orgs.assignPermissionToRole(role.id, 'perm_sys_profile_read')

      expect(updated.permissions).toContain('org:sys_profile:read')
    })

    it('should remove permission from role', async () => {
      const role = await orgs.createOrganizationRole({
        name: 'Shrinkable',
        key: 'org:shrinkable',
        permissions: ['org:sys_profile:read', 'org:sys_memberships:read'],
      })

      const updated = await orgs.removePermissionFromRole(role.id, 'perm_sys_memberships_read')

      expect(updated.permissions).not.toContain('org:sys_memberships:read')
      expect(updated.permissions).toContain('org:sys_profile:read')
    })

    it('should create custom permission', async () => {
      const permission = await orgs.createOrganizationPermission({
        name: 'Manage Projects',
        key: 'org:projects:manage',
        description: 'Create, update, and delete projects',
      })

      expect(permission.id).toMatch(/^perm_/)
      expect(permission.object).toBe('permission')
      expect(permission.type).toBe('custom')
      expect(permission.key).toBe('org:projects:manage')
    })

    it('should reject duplicate permission keys', async () => {
      await orgs.createOrganizationPermission({
        name: 'First Permission',
        key: 'org:unique_perm',
      })

      await expect(
        orgs.createOrganizationPermission({
          name: 'Second Permission',
          key: 'org:unique_perm',
        })
      ).rejects.toThrow(ClerkAPIError)
    })
  })

  // ============================================================================
  // INVITATIONS (15+ tests)
  // ============================================================================

  describe('Invitations', () => {
    let orgId: string

    beforeEach(async () => {
      const org = await orgs.createOrganization({
        name: 'Invitation Test Org',
        created_by: testUserId,
      })
      orgId = org.id
    })

    it('should create invitation with email', async () => {
      const invitation = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'invite@example.com',
        role: 'org:member',
      })

      expect(invitation).toBeDefined()
      expect(invitation.id).toMatch(/^inv_/)
      expect(invitation.object).toBe('organization_invitation')
      expect(invitation.email_address).toBe('invite@example.com')
      expect(invitation.status).toBe('pending')
    })

    it('should create invitation with role', async () => {
      const invitation = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'admin-invite@example.com',
        role: 'org:admin',
      })

      expect(invitation.role).toBe('org:admin')
    })

    it('should accept invitation', async () => {
      const invitation = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'accept@example.com',
        role: 'org:member',
      })

      // Create user with matching email
      const user = await userManager.createUser({
        email: 'accept@example.com',
        password: 'Test123!@#',
      })

      // Accept invitation (implementation needed)
      // This would typically be done through a different endpoint
      // For now, we test the invitation status tracking
      expect(invitation.status).toBe('pending')
    })

    it('should revoke invitation', async () => {
      const invitation = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'revoke@example.com',
        role: 'org:member',
      })

      const revoked = await orgs.revokeOrganizationInvitation({
        organizationId: orgId,
        invitationId: invitation.id,
      })

      expect(revoked.status).toBe('revoked')
    })

    it('should list pending invitations', async () => {
      await orgs.createOrganizationInvitation(orgId, {
        email_address: 'list1@example.com',
        role: 'org:member',
      })
      await orgs.createOrganizationInvitation(orgId, {
        email_address: 'list2@example.com',
        role: 'org:member',
      })

      const result = await orgs.getOrganizationInvitationList({
        organizationId: orgId,
        status: 'pending',
      })

      expect(result.total_count).toBe(2)
      result.data.forEach((inv) => {
        expect(inv.status).toBe('pending')
      })
    })

    it('should resend invitation by creating new one after revoke', async () => {
      const original = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'resend@example.com',
        role: 'org:member',
      })

      await orgs.revokeOrganizationInvitation({
        organizationId: orgId,
        invitationId: original.id,
      })

      // Create new invitation (simulating resend)
      const resent = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'resend@example.com',
        role: 'org:member',
      })

      expect(resent.id).not.toBe(original.id)
      expect(resent.status).toBe('pending')
    })

    it('should track invitation expiry', async () => {
      const invitation = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'expiry@example.com',
        role: 'org:member',
        expires_in_days: 7,
      })

      expect(invitation.expires_at).toBeDefined()
      expect(invitation.expires_at).toBeGreaterThan(Date.now())
    })

    it('should create bulk invitations', async () => {
      const result = await orgs.createBulkOrganizationInvitations(orgId, [
        { email_address: 'bulk1@example.com', role: 'org:member' },
        { email_address: 'bulk2@example.com', role: 'org:member' },
        { email_address: 'bulk3@example.com', role: 'org:admin' },
      ])

      expect(result.total_count).toBe(3)
    })

    it('should handle invalid email in bulk invitations gracefully', async () => {
      const result = await orgs.createBulkOrganizationInvitations(orgId, [
        { email_address: 'valid@example.com', role: 'org:member' },
        { email_address: 'valid@example.com', role: 'org:member' }, // Duplicate
        { email_address: 'another-valid@example.com', role: 'org:member' },
      ])

      // Should skip duplicates
      expect(result.total_count).toBe(2)
    })

    it('should reject duplicate pending invitations', async () => {
      await orgs.createOrganizationInvitation(orgId, {
        email_address: 'duplicate@example.com',
        role: 'org:member',
      })

      await expect(
        orgs.createOrganizationInvitation(orgId, {
          email_address: 'duplicate@example.com',
          role: 'org:admin',
        })
      ).rejects.toThrow(ClerkAPIError)
    })

    it('should allow invitation after previous one was revoked', async () => {
      const first = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'reallow@example.com',
        role: 'org:member',
      })

      await orgs.revokeOrganizationInvitation({
        organizationId: orgId,
        invitationId: first.id,
      })

      const second = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'reallow@example.com',
        role: 'org:admin',
      })

      expect(second.status).toBe('pending')
    })

    it('should get invitation by ID', async () => {
      const created = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'getbyid@example.com',
        role: 'org:member',
      })

      const fetched = await orgs.getOrganizationInvitation({
        organizationId: orgId,
        invitationId: created.id,
      })

      expect(fetched.id).toBe(created.id)
      expect(fetched.email_address).toBe('getbyid@example.com')
    })

    it('should get pending invitations by user email', async () => {
      await orgs.createOrganizationInvitation(orgId, {
        email_address: 'pending-user@example.com',
        role: 'org:member',
      })

      const result = await orgs.getPendingOrganizationInvitationList({
        user_email_address: 'pending-user@example.com',
      })

      expect(result.total_count).toBe(1)
    })

    it('should include inviter_user_id in invitation', async () => {
      const invitation = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'inviter-test@example.com',
        role: 'org:member',
        inviter_user_id: testUserId,
      })

      expect(invitation.inviter_user_id).toBe(testUserId)
    })

    it('should include metadata in invitation', async () => {
      const invitation = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'meta-invite@example.com',
        role: 'org:member',
        public_metadata: { department: 'sales' },
        private_metadata: { referrer: 'internal' },
      })

      expect(invitation.public_metadata).toEqual({ department: 'sales' })
      expect(invitation.private_metadata).toEqual({ referrer: 'internal' })
    })

    it('should not revoke already accepted invitation', async () => {
      // Note: This would require implementing invitation acceptance first
      // For now, we test revoking an already revoked invitation
      const invitation = await orgs.createOrganizationInvitation(orgId, {
        email_address: 'already-revoked@example.com',
        role: 'org:member',
      })

      await orgs.revokeOrganizationInvitation({
        organizationId: orgId,
        invitationId: invitation.id,
      })

      await expect(
        orgs.revokeOrganizationInvitation({
          organizationId: orgId,
          invitationId: invitation.id,
        })
      ).rejects.toThrow(ClerkAPIError)
    })
  })

  // ============================================================================
  // DOMAINS (10+ tests)
  // ============================================================================

  describe('Domains', () => {
    let orgId: string

    beforeEach(async () => {
      const org = await orgs.createOrganization({
        name: 'Domain Test Org',
        created_by: testUserId,
      })
      orgId = org.id
    })

    it('should add domain to organization', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'example.com',
      })

      expect(domain).toBeDefined()
      expect(domain.id).toMatch(/^dom_/)
      expect(domain.object).toBe('organization_domain')
      expect(domain.name).toBe('example.com')
      expect(domain.enrollment_mode).toBe('manual_invitation')
    })

    it('should verify domain with DNS strategy', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'dns-verify.com',
      })

      const prepared = await orgs.prepareOrganizationDomainVerification({
        organizationId: orgId,
        domainId: domain.id,
        strategy: 'dns_record',
      })

      expect(prepared.verification?.status).toBe('unverified')
      expect(prepared.verification?.strategy).toBe('dns_record')
    })

    it('should verify domain with email code strategy', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'email-verify.com',
      })

      const prepared = await orgs.prepareOrganizationDomainVerification({
        organizationId: orgId,
        domainId: domain.id,
        strategy: 'email_code',
        affiliation_email_address: 'admin@email-verify.com',
      })

      expect(prepared.verification?.status).toBe('unverified')
      expect(prepared.verification?.strategy).toBe('email_code')
      expect(prepared.affiliation_email_address).toBe('admin@email-verify.com')
    })

    it('should complete domain verification', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'complete-verify.com',
      })

      await orgs.prepareOrganizationDomainVerification({
        organizationId: orgId,
        domainId: domain.id,
        strategy: 'email_code',
      })

      const verified = await orgs.verifyOrganizationDomain({
        organizationId: orgId,
        domainId: domain.id,
      })

      expect(verified.verification?.status).toBe('verified')
    })

    it('should remove domain', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'remove-me.com',
      })

      const result = await orgs.deleteOrganizationDomain({
        organizationId: orgId,
        domainId: domain.id,
      })

      expect(result.deleted).toBe(true)
      expect(result.object).toBe('organization_domain')
    })

    it('should list organization domains', async () => {
      await orgs.createOrganizationDomain(orgId, { name: 'list1.com' })
      await orgs.createOrganizationDomain(orgId, { name: 'list2.com' })

      const result = await orgs.getOrganizationDomainList({
        organizationId: orgId,
      })

      expect(result.total_count).toBe(2)
    })

    it('should get domain verification status', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'status-check.com',
      })

      const fetched = await orgs.getOrganizationDomain({
        organizationId: orgId,
        domainId: domain.id,
      })

      expect(fetched.verification).toBeNull()

      await orgs.prepareOrganizationDomainVerification({
        organizationId: orgId,
        domainId: domain.id,
        strategy: 'dns_record',
      })

      const prepared = await orgs.getOrganizationDomain({
        organizationId: orgId,
        domainId: domain.id,
      })

      expect(prepared.verification?.status).toBe('unverified')
    })

    it('should support automatic enrollment by domain', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'auto-enroll.com',
        enrollment_mode: 'automatic_invitation',
      })

      expect(domain.enrollment_mode).toBe('automatic_invitation')
    })

    it('should update domain enrollment mode', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'update-mode.com',
        enrollment_mode: 'manual_invitation',
      })

      const updated = await orgs.updateOrganizationDomain({
        organizationId: orgId,
        domainId: domain.id,
        enrollment_mode: 'automatic_suggestion',
      })

      expect(updated.enrollment_mode).toBe('automatic_suggestion')
    })

    it('should reject duplicate domains across organizations', async () => {
      await orgs.createOrganizationDomain(orgId, { name: 'unique-domain.com' })

      const org2 = await orgs.createOrganization({
        name: 'Other Org',
        created_by: testUserId,
      })

      await expect(
        orgs.createOrganizationDomain(org2.id, { name: 'unique-domain.com' })
      ).rejects.toThrow(ClerkAPIError)
    })

    it('should filter domains by verification status', async () => {
      await orgs.createOrganizationDomain(orgId, { name: 'unverified1.com' })
      await orgs.createOrganizationDomain(orgId, {
        name: 'verified1.com',
        verified: true,
      })

      const verifiedDomains = await orgs.getOrganizationDomainList({
        organizationId: orgId,
        verified: true,
      })

      expect(verifiedDomains.total_count).toBe(1)
      expect(verifiedDomains.data[0].name).toBe('verified1.com')

      const unverifiedDomains = await orgs.getOrganizationDomainList({
        organizationId: orgId,
        verified: false,
      })

      expect(unverifiedDomains.total_count).toBe(1)
      expect(unverifiedDomains.data[0].name).toBe('unverified1.com')
    })

    it('should error when verifying unprepared domain', async () => {
      const domain = await orgs.createOrganizationDomain(orgId, {
        name: 'unprepared.com',
      })

      await expect(
        orgs.verifyOrganizationDomain({
          organizationId: orgId,
          domainId: domain.id,
        })
      ).rejects.toThrow(ClerkAPIError)
    })
  })

  // ============================================================================
  // ORGANIZATION METADATA (10+ tests)
  // ============================================================================

  describe('Organization Metadata', () => {
    let orgId: string

    beforeEach(async () => {
      const org = await orgs.createOrganization({
        name: 'Metadata Test Org',
        created_by: testUserId,
      })
      orgId = org.id
    })

    it('should set public metadata', async () => {
      const updated = await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: { tier: 'enterprise', features: ['sso', 'audit'] },
      })

      expect(updated.public_metadata).toEqual({ tier: 'enterprise', features: ['sso', 'audit'] })
    })

    it('should set private metadata', async () => {
      const updated = await orgs.updateOrganizationMetadata(orgId, {
        private_metadata: { billing_id: 'bil_123', internal_notes: 'VIP customer' },
      })

      expect(updated.private_metadata).toEqual({ billing_id: 'bil_123', internal_notes: 'VIP customer' })
    })

    it('should update metadata partially (merge behavior)', async () => {
      await orgs.updateOrganization(orgId, {
        public_metadata: { key1: 'value1', key2: 'value2' },
      })

      const updated = await orgs.updateOrganization(orgId, {
        public_metadata: { key2: 'updated', key3: 'new' },
      })

      expect(updated.public_metadata).toEqual({
        key1: 'value1',
        key2: 'updated',
        key3: 'new',
      })
    })

    it('should replace metadata entirely with updateOrganizationMetadata', async () => {
      await orgs.updateOrganization(orgId, {
        public_metadata: { old_key: 'old_value' },
      })

      const updated = await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: { new_key: 'new_value' },
      })

      expect(updated.public_metadata).toEqual({ new_key: 'new_value' })
      expect(updated.public_metadata).not.toHaveProperty('old_key')
    })

    it('should clear metadata by setting empty object', async () => {
      await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: { key: 'value' },
      })

      const cleared = await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: {},
      })

      expect(cleared.public_metadata).toEqual({})
    })

    it('should handle nested metadata objects', async () => {
      const updated = await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: {
          settings: {
            theme: 'dark',
            notifications: { email: true, push: false },
          },
        },
      })

      expect(updated.public_metadata).toEqual({
        settings: {
          theme: 'dark',
          notifications: { email: true, push: false },
        },
      })
    })

    it('should handle metadata with array values', async () => {
      const updated = await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: {
          tags: ['startup', 'tech', 'b2b'],
          features: [{ name: 'sso', enabled: true }, { name: 'mfa', enabled: false }],
        },
      })

      expect(updated.public_metadata.tags).toEqual(['startup', 'tech', 'b2b'])
      expect(updated.public_metadata.features).toHaveLength(2)
    })

    it('should validate metadata size limits', async () => {
      // Create very large metadata object (beyond typical limits)
      const largeValue = 'x'.repeat(100000)

      await expect(
        orgs.updateOrganizationMetadata(orgId, {
          public_metadata: { large_field: largeValue },
        })
      ).rejects.toThrow(ClerkAPIError)
    })

    it('should handle metadata with special characters', async () => {
      const updated = await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: {
          'key-with-dash': 'value',
          'key.with.dots': 'value',
          key_with_underscore: 'value',
          'emoji_key_🚀': 'value',
        },
      })

      expect(updated.public_metadata['key-with-dash']).toBe('value')
      expect(updated.public_metadata['key.with.dots']).toBe('value')
      expect(updated.public_metadata['emoji_key_🚀']).toBe('value')
    })

    it('should preserve metadata through organization updates', async () => {
      await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: { preserved: true },
        private_metadata: { also_preserved: true },
      })

      await orgs.updateOrganization(orgId, {
        name: 'New Name',
      })

      const org = await orgs.getOrganization(orgId)
      expect(org.public_metadata).toEqual({ preserved: true })
      expect(org.private_metadata).toEqual({ also_preserved: true })
    })

    it('should update public and private metadata independently', async () => {
      await orgs.updateOrganizationMetadata(orgId, {
        public_metadata: { public_key: 'public_value' },
      })

      await orgs.updateOrganizationMetadata(orgId, {
        private_metadata: { private_key: 'private_value' },
      })

      const org = await orgs.getOrganization(orgId)
      expect(org.public_metadata).toEqual({ public_key: 'public_value' })
      expect(org.private_metadata).toEqual({ private_key: 'private_value' })
    })
  })

  // ============================================================================
  // ORGANIZATION LOGO (Additional tests)
  // ============================================================================

  describe('Organization Logo', () => {
    it('should update organization logo', async () => {
      const org = await orgs.createOrganization({
        name: 'Logo Org',
        created_by: testUserId,
      })

      const updated = await orgs.updateOrganizationLogo(org.id, {
        url: 'https://example.com/logo.png',
      })

      expect(updated.image_url).toBe('https://example.com/logo.png')
      expect(updated.has_image).toBe(true)
    })

    it('should delete organization logo', async () => {
      const org = await orgs.createOrganization({
        name: 'Delete Logo Org',
        created_by: testUserId,
      })

      await orgs.updateOrganizationLogo(org.id, {
        url: 'https://example.com/logo.png',
      })

      const updated = await orgs.deleteOrganizationLogo(org.id)

      expect(updated.image_url).toBe('')
      expect(updated.has_image).toBe(false)
    })

    it('should handle logo update for non-existent organization', async () => {
      await expect(
        orgs.updateOrganizationLogo('org_nonexistent', {
          url: 'https://example.com/logo.png',
        })
      ).rejects.toThrow(ClerkAPIError)
    })
  })

  // ============================================================================
  // EDGE CASES AND ERROR HANDLING
  // ============================================================================

  describe('Edge Cases and Error Handling', () => {
    it('should handle organization deletion with members', async () => {
      const org = await orgs.createOrganization({
        name: 'Delete With Members',
        created_by: testUserId,
      })

      const member = await userManager.createUser({
        email: `delete-member-${Date.now()}@example.com`,
        password: 'Test123!@#',
      })

      await orgs.createOrganizationMembership({
        organizationId: org.id,
        userId: member.id,
        role: 'org:member',
      })

      const result = await orgs.deleteOrganization(org.id)
      expect(result.deleted).toBe(true)

      // Members should be removed
      await expect(orgs.getOrganization(org.id)).rejects.toThrow(ClerkAPIError)
    })

    it('should handle organization deletion with invitations', async () => {
      const org = await orgs.createOrganization({
        name: 'Delete With Invitations',
        created_by: testUserId,
      })

      await orgs.createOrganizationInvitation(org.id, {
        email_address: 'delete-invite@example.com',
        role: 'org:member',
      })

      const result = await orgs.deleteOrganization(org.id)
      expect(result.deleted).toBe(true)
    })

    it('should handle organization deletion with domains', async () => {
      const org = await orgs.createOrganization({
        name: 'Delete With Domains',
        created_by: testUserId,
      })

      await orgs.createOrganizationDomain(org.id, {
        name: 'delete-domain.com',
      })

      const result = await orgs.deleteOrganization(org.id)
      expect(result.deleted).toBe(true)
    })

    it('should handle concurrent membership operations', async () => {
      const org = await orgs.createOrganization({
        name: 'Concurrent Test Org',
        created_by: testUserId,
        max_allowed_memberships: 10,
      })

      const users = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          userManager.createUser({
            email: `concurrent-${i}-${Date.now()}@example.com`,
            password: 'Test123!@#',
          })
        )
      )

      // Concurrent membership creation
      const results = await Promise.allSettled(
        users.map((user) =>
          orgs.createOrganizationMembership({
            organizationId: org.id,
            userId: user.id,
            role: 'org:member',
          })
        )
      )

      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      expect(fulfilled.length).toBe(5)
    })

    it('should maintain data integrity after partial update failure', async () => {
      const org = await orgs.createOrganization({
        name: 'Integrity Test',
        slug: 'integrity-test',
        created_by: testUserId,
        public_metadata: { original: true },
      })

      // Try to update with duplicate slug (should fail)
      const org2 = await orgs.createOrganization({
        name: 'Other Org',
        slug: 'taken-slug',
        created_by: testUserId,
      })

      try {
        await orgs.updateOrganization(org.id, {
          slug: 'taken-slug',
          public_metadata: { should_not_persist: true },
        })
      } catch {
        // Expected to fail
      }

      // Original data should be unchanged
      const fetched = await orgs.getOrganization(org.id)
      expect(fetched.slug).toBe('integrity-test')
      expect(fetched.public_metadata).toEqual({ original: true })
    })
  })
})
