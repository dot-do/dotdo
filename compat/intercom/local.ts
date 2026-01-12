/**
 * @dotdo/intercom - Local/Edge Implementation
 *
 * Durable Object-backed implementation of Intercom API using dotdo primitives.
 * Provides local storage for contacts, conversations, and articles without
 * requiring a connection to Intercom's servers.
 *
 * Features:
 * - TemporalStore for conversation history with time-travel queries
 * - InvertedIndex for article full-text search
 * - ExactlyOnceContext for reliable message delivery
 *
 * @example
 * ```typescript
 * import { IntercomLocal } from '@dotdo/intercom'
 *
 * const client = new IntercomLocal({
 *   workspaceId: 'workspace_abc',
 * })
 *
 * // Create a contact (stored locally)
 * const contact = await client.contacts.create({
 *   role: 'user',
 *   email: 'user@example.com',
 *   name: 'John Doe',
 * })
 *
 * // Search articles with full-text search
 * const results = await client.articles.search({
 *   phrase: 'getting started',
 * })
 * ```
 *
 * @module @dotdo/intercom/local
 */

import {
  createTemporalStore,
  type TemporalStore,
  type TemporalStoreOptions,
} from '../../db/primitives/temporal-store'

import { createExactlyOnceContext, type ExactlyOnceContext } from '../../db/primitives/exactly-once-context'

import {
  InvertedIndexWriter,
  InvertedIndexReader,
  simpleTokenize,
} from '../../db/iceberg/inverted-index'

import type {
  Contact,
  ContactCreateParams,
  ContactUpdateParams,
  ContactListParams,
  ContactSearchParams,
  ContactMergeParams,
  DeletedContact,
  Conversation,
  ConversationCreateParams,
  ConversationListParams,
  ConversationListResponse,
  ConversationReplyParams,
  ConversationAssignParams,
  ConversationCloseParams,
  ConversationOpenParams,
  ConversationSnoozeParams,
  ConversationSearchParams,
  ConversationPart,
  ConversationContext,
  Message,
  MessageCreateParams,
  EventCreateParams,
  EventListParams,
  EventListResponse,
  EventSummaryParams,
  EventSummaryResponse,
  Event,
  EventSummaryItem,
  Article,
  ArticleCreateParams,
  ArticleUpdateParams,
  ArticleListParams,
  ArticleSearchParams,
  ArticleSearchResponse,
  DeletedArticle,
  ListResponse,
  SearchResponse,
  Pages,
  CustomAttributes,
} from './types'

import { MessengerLocal } from './messenger'

import {
  InboxRouter,
  type Inbox,
  type CreateInboxInput,
  type UpdateInboxInput,
  type TeamMember,
  type AssignmentRule,
  type CreateAssignmentRuleInput,
  type UpdateAssignmentRuleInput,
  type RoundRobinConfig,
  type EnableRoundRobinInput,
  type RoundRobinLimitsInput,
  type RoundRobinStatus,
  type PriorityRulesConfig,
  type ConversationPriority,
  type PriorityLevel,
  type Escalation,
  type VIPCondition,
  type AdminWorkload,
  type TeamWorkload,
  type WorkloadBalanceResult,
  type WorkloadLimitsInput,
  type SLAPolicy,
  type CreateSLAPolicyInput,
  type SLAStatus,
  type SLABreach,
  type SLABreachesOptions,
  type TeamInboxStats,
} from './inbox'

// =============================================================================
// Types
// =============================================================================

/**
 * Configuration for IntercomLocal
 */
export interface IntercomLocalConfig {
  /** Workspace ID for this instance */
  workspaceId: string
  /** Optional temporal store options */
  temporalStoreOptions?: TemporalStoreOptions
  /** Callback for message delivery (webhooks, etc.) */
  onMessageDelivery?: (messages: Message[]) => Promise<void>
}

/**
 * Internal contact storage
 */
interface StoredContact extends Omit<Contact, 'tags' | 'notes' | 'companies' | 'social_profiles'> {
  tags: string[]
  notes: string[]
  companies: string[]
}

/**
 * Internal conversation storage
 */
interface StoredConversation {
  id: string
  contactId: string
  state: 'open' | 'closed' | 'snoozed'
  adminAssigneeId: string | null
  teamAssigneeId: string | null
  inboxId: string | null
  tags: string[]
  snoozedUntil: number | null
  priority: 'priority' | 'not_priority'
  customAttributes: CustomAttributes
  createdAt: number
  updatedAt: number
  firstResponseAt: number | null
  subject: string | null
  body: string | null
}

/**
 * Internal article storage
 */
interface StoredArticle extends Article {}

// =============================================================================
// Helper Functions
// =============================================================================

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function createPages(page: number, perPage: number, total: number): Pages {
  const totalPages = Math.ceil(total / perPage)
  return {
    type: 'pages',
    page,
    per_page: perPage,
    total_pages: totalPages,
    ...(page < totalPages ? { next: { page: page + 1 } } : {}),
  }
}

function storedToContact(stored: StoredContact, workspaceId: string): Contact {
  return {
    ...stored,
    workspace_id: workspaceId,
    tags: { type: 'list', data: stored.tags.map((id) => ({ type: 'tag', id })) },
    notes: { type: 'list', data: stored.notes.map((id) => ({ type: 'note', id })) },
    companies: { type: 'list', data: stored.companies.map((id) => ({ type: 'company', id })) },
    social_profiles: { type: 'list', data: [] },
  }
}

// =============================================================================
// Local Contacts Resource
// =============================================================================

class LocalContactsResource {
  private contacts: Map<string, StoredContact> = new Map()
  private emailIndex: Map<string, string> = new Map() // email -> id
  private externalIdIndex: Map<string, string> = new Map() // external_id -> id
  private workspaceId: string

  constructor(workspaceId: string) {
    this.workspaceId = workspaceId
  }

  async create(params: ContactCreateParams): Promise<Contact> {
    const id = generateId('contact')
    const now = Math.floor(Date.now() / 1000)

    const contact: StoredContact = {
      type: 'contact',
      id,
      workspace_id: this.workspaceId,
      external_id: params.external_id ?? null,
      role: params.role,
      email: params.email ?? null,
      name: params.name ?? null,
      phone: params.phone ?? null,
      avatar: params.avatar ?? null,
      signed_up_at: params.signed_up_at ?? null,
      last_seen_at: params.last_seen_at ?? null,
      created_at: now,
      updated_at: now,
      custom_attributes: params.custom_attributes ?? {},
      tags: [],
      notes: [],
      companies: [],
      location: {},
      unsubscribed_from_emails: params.unsubscribed_from_emails ?? false,
      owner_id: params.owner_id ?? null,
    }

    this.contacts.set(id, contact)

    if (contact.email) {
      this.emailIndex.set(contact.email, id)
    }
    if (contact.external_id) {
      this.externalIdIndex.set(contact.external_id, id)
    }

    return storedToContact(contact, this.workspaceId)
  }

  async find(id: string): Promise<Contact> {
    const contact = this.contacts.get(id)
    if (!contact) {
      throw new Error(`Contact not found: ${id}`)
    }
    return storedToContact(contact, this.workspaceId)
  }

  async findByEmail(email: string): Promise<Contact | null> {
    const id = this.emailIndex.get(email)
    if (!id) return null
    return this.find(id)
  }

  async update(id: string, params: ContactUpdateParams): Promise<Contact> {
    const contact = this.contacts.get(id)
    if (!contact) {
      throw new Error(`Contact not found: ${id}`)
    }

    // Update email index
    if (params.email !== undefined && params.email !== contact.email) {
      if (contact.email) {
        this.emailIndex.delete(contact.email)
      }
      if (params.email) {
        this.emailIndex.set(params.email, id)
      }
    }

    // Update external_id index
    if (params.external_id !== undefined && params.external_id !== contact.external_id) {
      if (contact.external_id) {
        this.externalIdIndex.delete(contact.external_id)
      }
      if (params.external_id) {
        this.externalIdIndex.set(params.external_id, id)
      }
    }

    const updated: StoredContact = {
      ...contact,
      ...params,
      updated_at: Math.floor(Date.now() / 1000),
      custom_attributes: {
        ...contact.custom_attributes,
        ...(params.custom_attributes ?? {}),
      },
    }

    this.contacts.set(id, updated)
    return storedToContact(updated, this.workspaceId)
  }

  async delete(id: string): Promise<DeletedContact> {
    const contact = this.contacts.get(id)
    if (!contact) {
      throw new Error(`Contact not found: ${id}`)
    }

    if (contact.email) {
      this.emailIndex.delete(contact.email)
    }
    if (contact.external_id) {
      this.externalIdIndex.delete(contact.external_id)
    }
    this.contacts.delete(id)

    return { type: 'contact', id, deleted: true }
  }

  async list(params?: ContactListParams): Promise<ListResponse<Contact>> {
    const perPage = params?.per_page ?? 50
    const contacts = Array.from(this.contacts.values())

    // Find starting index
    let startIndex = 0
    if (params?.starting_after) {
      const idx = contacts.findIndex((c) => c.id === params.starting_after)
      if (idx !== -1) {
        startIndex = idx + 1
      }
    }

    const page = contacts.slice(startIndex, startIndex + perPage)

    return {
      type: 'list',
      data: page.map((c) => storedToContact(c, this.workspaceId)),
      total_count: contacts.length,
      pages: createPages(1, perPage, contacts.length),
    }
  }

  async search(params: ContactSearchParams): Promise<SearchResponse<Contact>> {
    const contacts = Array.from(this.contacts.values())
    const filtered = contacts.filter((contact) => this.matchesQuery(contact, params.query))
    const perPage = params.pagination?.per_page ?? 50

    return {
      type: 'list',
      data: filtered.slice(0, perPage).map((c) => storedToContact(c, this.workspaceId)),
      total_count: filtered.length,
      pages: createPages(1, perPage, filtered.length),
    }
  }

  private matchesQuery(contact: StoredContact, query: any): boolean {
    if ('operator' in query && (query.operator === 'AND' || query.operator === 'OR')) {
      const results = query.value.map((q: any) => this.matchesQuery(contact, q))
      return query.operator === 'AND' ? results.every(Boolean) : results.some(Boolean)
    }

    const { field, operator, value } = query
    const fieldValue = this.getFieldValue(contact, field)

    switch (operator) {
      case '=':
        return fieldValue === value
      case '!=':
        return fieldValue !== value
      case '>':
        return typeof fieldValue === 'number' && fieldValue > value
      case '<':
        return typeof fieldValue === 'number' && fieldValue < value
      case '~':
        return typeof fieldValue === 'string' && fieldValue.includes(String(value))
      case 'contains':
        return typeof fieldValue === 'string' && fieldValue.includes(String(value))
      case 'starts_with':
        return typeof fieldValue === 'string' && fieldValue.startsWith(String(value))
      case 'IN':
        return Array.isArray(value) && value.includes(fieldValue)
      default:
        return false
    }
  }

  private getFieldValue(contact: StoredContact, field: string): unknown {
    if (field.startsWith('custom_attributes.')) {
      const key = field.slice('custom_attributes.'.length)
      return contact.custom_attributes[key]
    }
    return (contact as any)[field]
  }

  async merge(params: ContactMergeParams): Promise<Contact> {
    const fromContact = this.contacts.get(params.from)
    const intoContact = this.contacts.get(params.into)

    if (!fromContact) throw new Error(`Contact not found: ${params.from}`)
    if (!intoContact) throw new Error(`Contact not found: ${params.into}`)

    // Merge data
    const merged: StoredContact = {
      ...intoContact,
      custom_attributes: {
        ...fromContact.custom_attributes,
        ...intoContact.custom_attributes,
      },
      tags: [...new Set([...intoContact.tags, ...fromContact.tags])],
      notes: [...intoContact.notes, ...fromContact.notes],
      companies: [...new Set([...intoContact.companies, ...fromContact.companies])],
      updated_at: Math.floor(Date.now() / 1000),
    }

    this.contacts.set(params.into, merged)
    await this.delete(params.from)

    return storedToContact(merged, this.workspaceId)
  }
}

// =============================================================================
// Local Conversations Resource (with TemporalStore)
// =============================================================================

class LocalConversationsResource {
  private conversations: Map<string, StoredConversation> = new Map()
  private conversationStore: TemporalStore<ConversationPart>
  private workspaceId: string
  private contacts: LocalContactsResource

  constructor(
    workspaceId: string,
    contacts: LocalContactsResource,
    storeOptions?: TemporalStoreOptions
  ) {
    this.workspaceId = workspaceId
    this.contacts = contacts
    this.conversationStore = createTemporalStore<ConversationPart>(storeOptions)
  }

  async create(params: ConversationCreateParams): Promise<Conversation> {
    const id = generateId('conv')
    const now = Math.floor(Date.now() / 1000)

    // Resolve contact ID
    let contactId = params.from.id
    if (!contactId && params.from.email) {
      const contact = await this.contacts.findByEmail(params.from.email)
      if (contact) {
        contactId = contact.id
      }
    }
    if (!contactId) {
      throw new Error('Contact not found')
    }

    const stored: StoredConversation = {
      id,
      contactId,
      state: 'open',
      adminAssigneeId: null,
      teamAssigneeId: null,
      inboxId: null,
      tags: [],
      snoozedUntil: null,
      priority: 'not_priority',
      customAttributes: {},
      createdAt: now,
      updatedAt: now,
      firstResponseAt: null,
      subject: null,
      body: params.body ?? null,
    }

    this.conversations.set(id, stored)

    // Store the initial message in TemporalStore
    const part: ConversationPart = {
      type: 'conversation_part',
      id: generateId('part'),
      part_type: 'comment',
      body: params.body,
      created_at: now,
      updated_at: now,
      notified_at: now,
      author: {
        type: params.from.type as 'user' | 'lead',
        id: contactId,
      },
    }

    await this.conversationStore.put(`${id}:${part.id}`, part, now)

    return this.buildConversation(stored, [part])
  }

  async find(id: string): Promise<Conversation> {
    const stored = this.conversations.get(id)
    if (!stored) {
      throw new Error(`Conversation not found: ${id}`)
    }

    const parts = await this.getConversationParts(id)
    return this.buildConversation(stored, parts)
  }

  async list(params?: ConversationListParams): Promise<ConversationListResponse> {
    const perPage = params?.per_page ?? 20
    const conversations = Array.from(this.conversations.values())

    const result: Conversation[] = []
    for (const stored of conversations.slice(0, perPage)) {
      const parts = await this.getConversationParts(stored.id)
      result.push(this.buildConversation(stored, parts))
    }

    return {
      type: 'conversation.list',
      conversations: result,
      total_count: conversations.length,
      pages: createPages(1, perPage, conversations.length),
    }
  }

  async reply(params: ConversationReplyParams): Promise<Conversation> {
    const stored = this.conversations.get(params.id)
    if (!stored) {
      throw new Error(`Conversation not found: ${params.id}`)
    }

    const now = Math.floor(Date.now() / 1000)
    const part: ConversationPart = {
      type: 'conversation_part',
      id: generateId('part'),
      part_type: params.message_type ?? 'comment',
      body: params.body,
      created_at: now,
      updated_at: now,
      notified_at: now,
      author: {
        type: params.type,
        id: params.admin_id ?? params.intercom_user_id ?? stored.contactId,
      },
    }

    // Store in TemporalStore
    await this.conversationStore.put(`${params.id}:${part.id}`, part, now)

    // Update conversation
    stored.updatedAt = now
    this.conversations.set(params.id, stored)

    const parts = await this.getConversationParts(params.id)
    return this.buildConversation(stored, parts)
  }

  async assign(params: ConversationAssignParams): Promise<Conversation> {
    const stored = this.conversations.get(params.id)
    if (!stored) {
      throw new Error(`Conversation not found: ${params.id}`)
    }

    const now = Math.floor(Date.now() / 1000)

    if (params.type === 'admin') {
      stored.adminAssigneeId = params.assignee_id
    } else {
      stored.teamAssigneeId = params.assignee_id
    }
    stored.updatedAt = now

    // Record assignment part
    const part: ConversationPart = {
      type: 'conversation_part',
      id: generateId('part'),
      part_type: 'assignment',
      body: params.body ?? null,
      created_at: now,
      updated_at: now,
      notified_at: now,
      author: { type: 'admin', id: params.admin_id },
      assigned_to: { type: params.type as 'admin' | 'team', id: params.assignee_id },
    }

    await this.conversationStore.put(`${params.id}:${part.id}`, part, now)
    this.conversations.set(params.id, stored)

    const parts = await this.getConversationParts(params.id)
    return this.buildConversation(stored, parts)
  }

  async close(params: ConversationCloseParams): Promise<Conversation> {
    const stored = this.conversations.get(params.id)
    if (!stored) {
      throw new Error(`Conversation not found: ${params.id}`)
    }

    const now = Math.floor(Date.now() / 1000)
    stored.state = 'closed'
    stored.updatedAt = now

    const part: ConversationPart = {
      type: 'conversation_part',
      id: generateId('part'),
      part_type: 'close',
      body: params.body ?? null,
      created_at: now,
      updated_at: now,
      notified_at: now,
      author: { type: 'admin', id: params.admin_id },
    }

    await this.conversationStore.put(`${params.id}:${part.id}`, part, now)
    this.conversations.set(params.id, stored)

    const parts = await this.getConversationParts(params.id)
    return this.buildConversation(stored, parts)
  }

  async open(params: ConversationOpenParams): Promise<Conversation> {
    const stored = this.conversations.get(params.id)
    if (!stored) {
      throw new Error(`Conversation not found: ${params.id}`)
    }

    const now = Math.floor(Date.now() / 1000)
    stored.state = 'open'
    stored.snoozedUntil = null
    stored.updatedAt = now

    const part: ConversationPart = {
      type: 'conversation_part',
      id: generateId('part'),
      part_type: 'open',
      body: null,
      created_at: now,
      updated_at: now,
      notified_at: now,
      author: { type: 'admin', id: params.admin_id },
    }

    await this.conversationStore.put(`${params.id}:${part.id}`, part, now)
    this.conversations.set(params.id, stored)

    const parts = await this.getConversationParts(params.id)
    return this.buildConversation(stored, parts)
  }

  async snooze(params: ConversationSnoozeParams): Promise<Conversation> {
    const stored = this.conversations.get(params.id)
    if (!stored) {
      throw new Error(`Conversation not found: ${params.id}`)
    }

    const now = Math.floor(Date.now() / 1000)
    stored.state = 'snoozed'
    stored.snoozedUntil = params.snoozed_until
    stored.updatedAt = now

    const part: ConversationPart = {
      type: 'conversation_part',
      id: generateId('part'),
      part_type: 'snoozed',
      body: null,
      created_at: now,
      updated_at: now,
      notified_at: now,
      author: { type: 'admin', id: params.admin_id },
    }

    await this.conversationStore.put(`${params.id}:${part.id}`, part, now)
    this.conversations.set(params.id, stored)

    const parts = await this.getConversationParts(params.id)
    return this.buildConversation(stored, parts)
  }

  async search(params: ConversationSearchParams): Promise<ConversationListResponse> {
    // Simple search implementation
    const conversations = Array.from(this.conversations.values())
    const perPage = params.pagination?.per_page ?? 20

    const result: Conversation[] = []
    for (const stored of conversations.slice(0, perPage)) {
      const parts = await this.getConversationParts(stored.id)
      result.push(this.buildConversation(stored, parts))
    }

    return {
      type: 'conversation.list',
      conversations: result,
      total_count: conversations.length,
      pages: createPages(1, perPage, conversations.length),
    }
  }

  /**
   * Get conversation state as of a specific timestamp (time-travel query)
   */
  async getAsOf(conversationId: string, timestamp: number): Promise<Conversation | null> {
    const stored = this.conversations.get(conversationId)
    if (!stored) return null

    const parts: ConversationPart[] = []
    const iterator = this.conversationStore.range(`${conversationId}:`, { end: timestamp })

    let result = await iterator.next()
    while (!result.done) {
      parts.push(result.value)
      result = await iterator.next()
    }

    return this.buildConversation(stored, parts)
  }

  private async getConversationParts(conversationId: string): Promise<ConversationPart[]> {
    const parts: ConversationPart[] = []
    const iterator = this.conversationStore.range(`${conversationId}:`, {})

    let result = await iterator.next()
    while (!result.done) {
      parts.push(result.value)
      result = await iterator.next()
    }

    return parts.sort((a, b) => a.created_at - b.created_at)
  }

  private buildConversation(stored: StoredConversation, parts: ConversationPart[]): Conversation {
    const firstPart = parts[0]
    return {
      type: 'conversation',
      id: stored.id,
      created_at: stored.createdAt,
      updated_at: stored.updatedAt,
      title: null,
      admin_assignee_id: stored.adminAssigneeId,
      team_assignee_id: stored.teamAssigneeId,
      open: stored.state === 'open',
      state: stored.state,
      read: true,
      waiting_since: null,
      snoozed_until: stored.snoozedUntil,
      source: {
        type: 'conversation',
        id: firstPart?.id ?? stored.id,
        delivered_as: 'customer_initiated',
        body: firstPart?.body ?? '',
        author: firstPart?.author ?? { type: 'user', id: stored.contactId },
      },
      contacts: {
        type: 'contact.list',
        contacts: [{ type: 'contact', id: stored.contactId }],
      },
      teammates: {
        type: 'admin.list',
        admins: stored.adminAssigneeId ? [{ type: 'admin', id: stored.adminAssigneeId }] : [],
      },
      conversation_parts: {
        type: 'conversation_part.list',
        conversation_parts: parts,
        total_count: parts.length,
      },
      tags: { type: 'tag.list', tags: stored.tags.map((t) => ({ type: 'tag', id: t, name: t })) },
      first_contact_reply: null,
      priority: stored.priority,
      sla_applied: null,
      statistics: null,
      conversation_rating: null,
      custom_attributes: stored.customAttributes,
    }
  }

  // =========================================================================
  // Extended Methods for Inbox Routing Integration
  // =========================================================================

  /**
   * Add a tag to a conversation
   */
  async addTag(params: { id: string; tag: string }): Promise<Conversation> {
    const stored = this.conversations.get(params.id)
    if (!stored) {
      throw new Error(`Conversation not found: ${params.id}`)
    }

    if (!stored.tags.includes(params.tag)) {
      stored.tags.push(params.tag)
      stored.updatedAt = Math.floor(Date.now() / 1000)
    }

    const parts = await this.getConversationParts(params.id)
    return this.buildConversation(stored, parts)
  }

  /**
   * Remove a tag from a conversation
   */
  async removeTag(params: { id: string; tag: string }): Promise<Conversation> {
    const stored = this.conversations.get(params.id)
    if (!stored) {
      throw new Error(`Conversation not found: ${params.id}`)
    }

    stored.tags = stored.tags.filter((t) => t !== params.tag)
    stored.updatedAt = Math.floor(Date.now() / 1000)

    const parts = await this.getConversationParts(params.id)
    return this.buildConversation(stored, parts)
  }

  /**
   * Get the stored conversation data for routing
   */
  getStored(id: string): StoredConversation | undefined {
    return this.conversations.get(id)
  }

  /**
   * Update conversation inbox assignment
   */
  setInbox(id: string, inboxId: string): void {
    const stored = this.conversations.get(id)
    if (stored) {
      stored.inboxId = inboxId
      stored.updatedAt = Math.floor(Date.now() / 1000)
    }
  }

  /**
   * Get all conversations assigned to an admin
   */
  getByAdmin(adminId: string): StoredConversation[] {
    return Array.from(this.conversations.values()).filter(
      (c) => c.adminAssigneeId === adminId && c.state === 'open'
    )
  }

  /**
   * Get all open conversations in an inbox
   */
  getByInbox(inboxId: string): StoredConversation[] {
    return Array.from(this.conversations.values()).filter(
      (c) => c.inboxId === inboxId && c.state === 'open'
    )
  }
}

// =============================================================================
// Local Messages Resource (with ExactlyOnceContext)
// =============================================================================

class LocalMessagesResource {
  private exactlyOnce: ExactlyOnceContext
  private onDelivery?: (messages: Message[]) => Promise<void>

  constructor(onDelivery?: (messages: Message[]) => Promise<void>) {
    this.onDelivery = onDelivery
    this.exactlyOnce = createExactlyOnceContext({
      onDeliver: async (events) => {
        if (this.onDelivery) {
          await this.onDelivery(events as Message[])
        }
      },
    })
  }

  async create(params: MessageCreateParams): Promise<Message> {
    const messageId = generateId('msg')
    const now = Math.floor(Date.now() / 1000)

    // Use ExactlyOnceContext to ensure exactly-once delivery
    return this.exactlyOnce.processOnce(messageId, async () => {
      const message: Message = {
        type: params.from.type === 'admin' ? 'admin_message' : 'user_message',
        id: messageId,
        created_at: now,
        body: params.body,
        message_type: params.message_type,
        subject: params.subject ?? null,
      }

      // Emit for delivery
      this.exactlyOnce.emit(message)

      return message
    })
  }

  async flush(): Promise<void> {
    await this.exactlyOnce.flush()
  }
}

// =============================================================================
// Local Events Resource
// =============================================================================

class LocalEventsResource {
  private events: Map<string, Event[]> = new Map() // userId -> events

  async create(params: EventCreateParams): Promise<void> {
    const event: Event = {
      type: 'event',
      id: generateId('event'),
      event_name: params.event_name,
      created_at: params.created_at ?? Math.floor(Date.now() / 1000),
      user_id: params.user_id,
      email: params.email,
      metadata: params.metadata,
    }

    const userId = params.user_id ?? params.email ?? 'anonymous'
    const userEvents = this.events.get(userId) ?? []
    userEvents.push(event)
    this.events.set(userId, userEvents)
  }

  async list(params: EventListParams): Promise<EventListResponse> {
    const userId = params.user_id ?? params.intercom_user_id ?? params.email ?? 'anonymous'
    const userEvents = this.events.get(userId) ?? []

    return {
      type: 'event.list',
      events: userEvents.slice(0, params.per_page ?? 50),
      pages: { next: null },
    }
  }

  async summaries(params: EventSummaryParams): Promise<EventSummaryResponse> {
    const userId = params.user_id ?? params.intercom_user_id ?? params.email ?? 'anonymous'
    const userEvents = this.events.get(userId) ?? []

    // Aggregate by event name
    const counts = new Map<string, EventSummaryItem>()
    for (const event of userEvents) {
      const existing = counts.get(event.event_name)
      if (existing) {
        existing.count++
        if (!existing.first || event.created_at < existing.first) {
          existing.first = event.created_at
        }
        if (!existing.last || event.created_at > existing.last) {
          existing.last = event.created_at
        }
      } else {
        counts.set(event.event_name, {
          event_name: event.event_name,
          count: 1,
          first: event.created_at,
          last: event.created_at,
        })
      }
    }

    return {
      type: 'event.summary',
      events: Array.from(counts.values()),
    }
  }
}

// =============================================================================
// Local Articles Resource (with InvertedIndex)
// =============================================================================

class LocalArticlesResource {
  private articles: Map<string, StoredArticle> = new Map()
  private articleDocIds: Map<string, number> = new Map() // article.id -> doc ID for index
  private invertedIndex: InvertedIndexReader | null = null
  private indexWriter: InvertedIndexWriter = new InvertedIndexWriter()
  private nextDocId = 1
  private workspaceId: string

  constructor(workspaceId: string) {
    this.workspaceId = workspaceId
  }

  async create(params: ArticleCreateParams): Promise<Article> {
    const id = generateId('article')
    const now = Math.floor(Date.now() / 1000)

    const article: StoredArticle = {
      type: 'article',
      id,
      workspace_id: this.workspaceId,
      title: params.title,
      description: params.description ?? null,
      body: params.body ?? '',
      author_id: params.author_id,
      state: params.state ?? 'draft',
      created_at: now,
      updated_at: now,
      url: null,
      parent_id: params.parent_id ?? null,
      parent_type: params.parent_type ?? null,
      default_locale: 'en',
      statistics: {
        type: 'article_statistics',
        views: 0,
        conversations: 0,
        reactions: 0,
        happy_reaction_percentage: 0,
        neutral_reaction_percentage: 0,
        sad_reaction_percentage: 0,
      },
    }

    this.articles.set(id, article)

    // Index for search
    const docId = this.nextDocId++
    this.articleDocIds.set(id, docId)
    this.indexArticle(article, docId)

    return article
  }

  async find(id: string): Promise<Article> {
    const article = this.articles.get(id)
    if (!article) {
      throw new Error(`Article not found: ${id}`)
    }
    return article
  }

  async update(id: string, params: ArticleUpdateParams): Promise<Article> {
    const article = this.articles.get(id)
    if (!article) {
      throw new Error(`Article not found: ${id}`)
    }

    const updated: StoredArticle = {
      ...article,
      ...params,
      updated_at: Math.floor(Date.now() / 1000),
    }

    this.articles.set(id, updated)

    // Re-index
    const docId = this.articleDocIds.get(id) ?? this.nextDocId++
    this.articleDocIds.set(id, docId)
    this.indexArticle(updated, docId)

    return updated
  }

  async delete(id: string): Promise<DeletedArticle> {
    const article = this.articles.get(id)
    if (!article) {
      throw new Error(`Article not found: ${id}`)
    }

    this.articles.delete(id)
    this.articleDocIds.delete(id)

    // Rebuild index without this article
    this.rebuildIndex()

    return { type: 'article', id, deleted: true }
  }

  async list(params?: ArticleListParams): Promise<ListResponse<Article>> {
    const perPage = params?.per_page ?? 50
    const articles = Array.from(this.articles.values())

    return {
      type: 'list',
      data: articles.slice(0, perPage),
      total_count: articles.length,
      pages: createPages(1, perPage, articles.length),
    }
  }

  async search(params: ArticleSearchParams): Promise<ArticleSearchResponse> {
    // Ensure index is built
    if (!this.invertedIndex) {
      this.rebuildIndex()
    }

    if (!this.invertedIndex || this.articles.size === 0) {
      return {
        type: 'article.list',
        articles: {
          type: 'list',
          data: [],
          total_count: 0,
        },
        pages: createPages(1, 20, 0),
      }
    }

    // Tokenize search phrase
    const tokens = simpleTokenize(params.phrase)
    if (tokens.length === 0) {
      return {
        type: 'article.list',
        articles: {
          type: 'list',
          data: Array.from(this.articles.values()),
          total_count: this.articles.size,
        },
        pages: createPages(1, 20, this.articles.size),
      }
    }

    // Find documents containing all tokens (AND query)
    const docIds = this.invertedIndex.intersect(tokens)

    // Map doc IDs back to articles
    const docIdToArticleId = new Map<number, string>()
    for (const [articleId, docId] of this.articleDocIds) {
      docIdToArticleId.set(docId, articleId)
    }

    const matchingArticles: Article[] = []
    for (const docId of docIds) {
      const articleId = docIdToArticleId.get(docId)
      if (articleId) {
        const article = this.articles.get(articleId)
        if (article) {
          // Filter by state if specified
          if (!params.state || article.state === params.state) {
            matchingArticles.push(article)
          }
        }
      }
    }

    return {
      type: 'article.list',
      articles: {
        type: 'list',
        data: matchingArticles,
        total_count: matchingArticles.length,
      },
      pages: createPages(1, 20, matchingArticles.length),
    }
  }

  private indexArticle(article: StoredArticle, docId: number): void {
    // Tokenize title and body
    const text = `${article.title} ${article.description ?? ''} ${this.stripHtml(article.body)}`
    const tokens = simpleTokenize(text)

    for (const token of tokens) {
      this.indexWriter.addPosting(token, docId)
    }

    // Rebuild the reader
    this.rebuildIndex()
  }

  private rebuildIndex(): void {
    this.indexWriter = new InvertedIndexWriter()

    for (const [articleId, article] of this.articles) {
      const docId = this.articleDocIds.get(articleId)
      if (docId !== undefined) {
        const text = `${article.title} ${article.description ?? ''} ${this.stripHtml(article.body)}`
        const tokens = simpleTokenize(text)
        for (const token of tokens) {
          this.indexWriter.addPosting(token, docId)
        }
      }
    }

    if (this.indexWriter.termCount > 0) {
      const bytes = this.indexWriter.serialize()
      this.invertedIndex = InvertedIndexReader.deserialize(bytes)
    } else {
      this.invertedIndex = null
    }
  }

  private stripHtml(html: string): string {
    return html.replace(/<[^>]*>/g, ' ')
  }
}

// =============================================================================
// Inbox Resources (wrapping InboxRouter for Intercom test API compatibility)
// =============================================================================

/**
 * Test-compatible inbox representation
 */
interface TestInbox {
  type: 'inbox'
  id: string
  name: string
  team_id: string | null
  is_default: boolean
  conversation_counts: {
    open: number
    pending: number
    closed: number
  }
  created_at: number
  updated_at: number
}

/**
 * Test-compatible team inbox with members
 */
interface TestTeamInbox extends TestInbox {
  members: TestTeamMember[]
  settings: TestTeamInboxSettings
}

/**
 * Test-compatible team member
 */
interface TestTeamMember {
  admin_id: string
  name: string
  email: string
  availability: 'available' | 'away' | 'busy'
  max_open_conversations: number
  current_open_conversations: number
  paused_from_rotation: boolean
  joined_at: number
}

/**
 * Test-compatible team inbox settings
 */
interface TestTeamInboxSettings {
  round_robin_enabled: boolean
  max_open_per_member: number
  auto_assignment_enabled: boolean
  assignment_rules: AssignmentRule[]
}

/**
 * Test-compatible assignment rule
 */
interface TestAssignmentRule {
  id: string
  name: string
  priority: number
  enabled: boolean
  conditions: TestAssignmentCondition[]
  condition_operator: 'AND' | 'OR'
  assignee_type: 'admin' | 'team' | 'round_robin'
  assignee_id: string | null
  created_at: number
  updated_at: number
}

/**
 * Test-compatible assignment condition
 */
interface TestAssignmentCondition {
  field: 'subject' | 'body' | 'email_domain' | 'tag' | 'company_size' | 'custom_attribute'
  operator: 'contains' | 'equals' | 'regex' | 'greater_than' | 'less_than' | 'starts_with'
  value: string | number
  custom_attribute_key?: string
}

/**
 * Test-compatible VIP condition
 */
interface TestVIPCondition {
  id: string
  type: 'email_domain' | 'company_size' | 'tag' | 'custom_attribute'
  value: string | number
  priority: 'low' | 'normal' | 'high' | 'urgent'
}

/**
 * Test-compatible escalation rule
 */
interface TestEscalationRule {
  id: string
  trigger: 'time_waiting' | 'sla_breach' | 'manual'
  threshold_minutes?: number
  escalate_to: 'team' | 'admin'
  escalate_to_id: string
  enabled: boolean
}

/**
 * Test-compatible priority routing config
 */
interface TestPriorityRouting {
  vip_conditions: TestVIPCondition[]
  urgent_keywords: string[]
  escalation_rules: TestEscalationRule[]
  sla_based_priority: boolean
}

/**
 * Test-compatible admin workload
 */
interface TestAdminWorkload {
  admin_id: string
  name: string
  open_conversations: number
  pending_conversations: number
  closed_today: number
  average_response_time: number
  capacity_percentage: number
}

/**
 * Test-compatible team workload
 */
interface TestTeamWorkload {
  team_id: string
  name: string
  total_open: number
  total_pending: number
  members: TestAdminWorkload[]
  bottleneck_admin_id: string | null
}

function generateTestId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Inboxes resource wrapper for test compatibility
 */
class LocalInboxesResource {
  private router: InboxRouter
  private conversationCounts: Map<string, { open: number; pending: number; closed: number }> = new Map()

  constructor(router: InboxRouter) {
    this.router = router
  }

  async create(params: { name: string; team_id?: string; is_default?: boolean }): Promise<TestInbox> {
    const inbox = await this.router.createInbox({
      name: params.name,
      teamId: params.team_id,
      isDefault: params.is_default,
    })

    this.conversationCounts.set(inbox.id, { open: 0, pending: 0, closed: 0 })

    return this.toTestInbox(inbox)
  }

  async find(id: string): Promise<TestInbox> {
    const inbox = await this.router.getInbox(id)
    return this.toTestInbox(inbox)
  }

  async update(id: string, params: { name?: string }): Promise<TestInbox> {
    const inbox = await this.router.updateInbox(id, { name: params.name })
    return this.toTestInbox(inbox)
  }

  async delete(id: string): Promise<{ id: string; deleted: true }> {
    const inbox = await this.router.getInbox(id)

    // Check for open conversations
    const counts = this.conversationCounts.get(id)
    if (counts && counts.open > 0) {
      throw new Error('Cannot delete inbox with open conversations')
    }

    // Check if default
    if (inbox.is_default) {
      throw new Error('Cannot delete default inbox')
    }

    await this.router.deleteInbox(id)
    this.conversationCounts.delete(id)

    return { id, deleted: true }
  }

  async list(params?: { team_id?: string }): Promise<{ inboxes: TestInbox[]; total_count: number }> {
    const inboxes = await this.router.listInboxes({ teamId: params?.team_id })
    return {
      inboxes: inboxes.map((i) => this.toTestInbox(i)),
      total_count: inboxes.length,
    }
  }

  async getConversationCounts(id: string): Promise<{ open: number; pending: number; closed: number }> {
    await this.router.getInbox(id) // Validate exists
    return this.conversationCounts.get(id) ?? { open: 0, pending: 0, closed: 0 }
  }

  updateCounts(inboxId: string, delta: { open?: number; pending?: number; closed?: number }): void {
    const counts = this.conversationCounts.get(inboxId) ?? { open: 0, pending: 0, closed: 0 }
    if (delta.open !== undefined) counts.open += delta.open
    if (delta.pending !== undefined) counts.pending += delta.pending
    if (delta.closed !== undefined) counts.closed += delta.closed
    this.conversationCounts.set(inboxId, counts)
  }

  private toTestInbox(inbox: Inbox): TestInbox {
    const counts = this.conversationCounts.get(inbox.id) ?? { open: 0, pending: 0, closed: 0 }
    return {
      type: 'inbox',
      id: inbox.id,
      name: inbox.name,
      team_id: inbox.team_id ?? null,
      is_default: inbox.is_default,
      conversation_counts: counts,
      created_at: Math.floor(inbox.created_at.getTime() / 1000),
      updated_at: Math.floor(inbox.updated_at.getTime() / 1000),
    }
  }
}

/**
 * Team inboxes resource wrapper for test compatibility
 */
class LocalTeamInboxesResource {
  private router: InboxRouter
  private inboxesResource: LocalInboxesResource
  private teamInboxSettings: Map<string, TestTeamInboxSettings> = new Map()
  private memberNames: Map<string, { name: string; email: string }> = new Map()

  constructor(router: InboxRouter, inboxesResource: LocalInboxesResource) {
    this.router = router
    this.inboxesResource = inboxesResource
  }

  async create(params: { name: string; members?: string[] }): Promise<TestTeamInbox> {
    const teamId = generateTestId('team')
    const inbox = await this.router.createTeamInbox(teamId, {
      name: params.name,
      members: params.members ?? [],
    })

    // Initialize settings
    this.teamInboxSettings.set(inbox.id, {
      round_robin_enabled: false,
      max_open_per_member: 50,
      auto_assignment_enabled: true,
      assignment_rules: [],
    })

    return this.toTestTeamInbox(inbox)
  }

  async find(id: string): Promise<TestTeamInbox> {
    const inbox = await this.router.getInbox(id)
    return this.toTestTeamInbox(inbox)
  }

  async addMember(inboxId: string, adminId: string): Promise<TestTeamMember> {
    const member = await this.router.addTeamMember(inboxId, adminId)
    return this.toTestTeamMember(member)
  }

  async removeMember(inboxId: string, adminId: string): Promise<{ removed: true }> {
    const members = await this.router.listTeamMembers(inboxId)
    if (members.length === 1) {
      throw new Error('Cannot remove last member from team inbox')
    }

    await this.router.removeTeamMember(inboxId, adminId)
    return { removed: true }
  }

  async listMembers(inboxId: string): Promise<{ members: TestTeamMember[] }> {
    const members = await this.router.listTeamMembers(inboxId)
    return { members: members.map((m) => this.toTestTeamMember(m)) }
  }

  async getStats(inboxId: string): Promise<{ open: number; pending: number; closed: number }> {
    const stats = await this.router.getTeamInboxStats(inboxId)
    return {
      open: stats.total_open,
      pending: stats.total_pending,
      closed: stats.total_closed_today,
    }
  }

  async getMemberWorkload(inboxId: string, adminId: string): Promise<TestAdminWorkload> {
    await this.router.getInbox(inboxId) // Validate inbox exists
    const workload = await this.router.getAdminWorkload(adminId)
    const info = this.memberNames.get(adminId) ?? { name: adminId, email: `${adminId}@example.com` }

    return {
      admin_id: workload.admin_id,
      name: info.name,
      open_conversations: workload.total_open,
      pending_conversations: workload.total_pending,
      closed_today: 0,
      average_response_time: workload.average_response_time,
      capacity_percentage: workload.max_open ? Math.round((workload.total_open / workload.max_open) * 100) : 0,
    }
  }

  async setMemberAvailability(
    inboxId: string,
    adminId: string,
    availability: 'available' | 'away' | 'busy'
  ): Promise<TestTeamMember> {
    const members = await this.router.listTeamMembers(inboxId)
    const member = members.find((m) => m.admin_id === adminId)
    if (!member) {
      throw new Error(`Member not found: ${adminId}`)
    }

    // Store availability in local state (InboxRouter doesn't track this directly)
    // For now we track via pause/resume for 'away'
    if (availability === 'away') {
      try {
        await this.router.pauseRoundRobinMember(inboxId, adminId)
      } catch {
        // Round-robin might not be enabled
      }
    } else if (availability === 'available') {
      try {
        await this.router.resumeRoundRobinMember(inboxId, adminId)
      } catch {
        // Round-robin might not be enabled
      }
    }

    // Return updated member
    const updatedMembers = await this.router.listTeamMembers(inboxId)
    const updatedMember = updatedMembers.find((m) => m.admin_id === adminId)!

    return {
      ...this.toTestTeamMember(updatedMember),
      availability,
    }
  }

  async transferConversation(conversationId: string, fromTeamId: string, toTeamId: string): Promise<void> {
    // This would need conversation storage integration
    // For now, just validate teams exist
    const fromInboxes = await this.router.listInboxes({ teamId: fromTeamId })
    const toInboxes = await this.router.listInboxes({ teamId: toTeamId })

    if (fromInboxes.length === 0) {
      throw new Error(`Team not found: ${fromTeamId}`)
    }
    if (toInboxes.length === 0) {
      throw new Error(`Team not found: ${toTeamId}`)
    }

    // Transfer would be handled at conversation level
  }

  async setCapacityLimit(inboxId: string, limit: number): Promise<TestTeamInboxSettings> {
    await this.router.setRoundRobinLimits(inboxId, { perMember: limit }).catch(() => {
      // Enable round-robin first if not enabled
    })

    const settings = this.teamInboxSettings.get(inboxId) ?? {
      round_robin_enabled: false,
      max_open_per_member: 50,
      auto_assignment_enabled: true,
      assignment_rules: [],
    }

    settings.max_open_per_member = limit
    this.teamInboxSettings.set(inboxId, settings)

    return settings
  }

  private toTestTeamMember(member: TeamMember): TestTeamMember {
    const info = this.memberNames.get(member.admin_id) ?? {
      name: member.admin_id,
      email: `${member.admin_id}@example.com`,
    }

    return {
      admin_id: member.admin_id,
      name: info.name,
      email: info.email,
      availability: member.is_paused ? 'away' : 'available',
      max_open_conversations: member.max_open_conversations ?? 50,
      current_open_conversations: member.current_open_conversations,
      paused_from_rotation: member.is_paused,
      joined_at: Math.floor(member.joined_at.getTime() / 1000),
    }
  }

  private async toTestTeamInbox(inbox: Inbox): Promise<TestTeamInbox> {
    const members = await this.router.listTeamMembers(inbox.id)
    const settings = this.teamInboxSettings.get(inbox.id) ?? {
      round_robin_enabled: inbox.round_robin_enabled,
      max_open_per_member: 50,
      auto_assignment_enabled: true,
      assignment_rules: [],
    }

    return {
      type: 'inbox',
      id: inbox.id,
      name: inbox.name,
      team_id: inbox.team_id ?? null,
      is_default: inbox.is_default,
      conversation_counts: { open: 0, pending: 0, closed: 0 },
      created_at: Math.floor(inbox.created_at.getTime() / 1000),
      updated_at: Math.floor(inbox.updated_at.getTime() / 1000),
      members: members.map((m) => this.toTestTeamMember(m)),
      settings,
    }
  }
}

/**
 * Assignment rules resource wrapper for test compatibility
 */
class LocalAssignmentRulesResource {
  private router: InboxRouter
  private defaultAssignments: Map<string, { type: 'admin' | 'team'; id: string }> = new Map()

  constructor(router: InboxRouter) {
    this.router = router
  }

  async create(
    inboxId: string,
    params: Omit<TestAssignmentRule, 'id' | 'created_at' | 'updated_at'>
  ): Promise<TestAssignmentRule> {
    const rule = await this.router.createAssignmentRule(inboxId, {
      name: params.name,
      priority: params.priority,
      conditions: this.convertConditions(params.conditions),
      conditionLogic: params.condition_operator.toLowerCase() as 'and' | 'or',
      assignTo: this.convertAssignee(params),
    })

    return this.toTestRule(rule, params.enabled)
  }

  async update(ruleId: string, params: Partial<TestAssignmentRule>): Promise<TestAssignmentRule> {
    const rule = await this.router.updateAssignmentRule(ruleId, {
      name: params.name,
      priority: params.priority,
      isActive: params.enabled,
      conditions: params.conditions ? this.convertConditions(params.conditions) : undefined,
      conditionLogic: params.condition_operator?.toLowerCase() as 'and' | 'or' | undefined,
    })

    return this.toTestRule(rule, params.enabled ?? rule.is_active)
  }

  async delete(ruleId: string): Promise<{ id: string; deleted: true }> {
    await this.router.deleteAssignmentRule(ruleId)
    return { id: ruleId, deleted: true }
  }

  async list(inboxId: string): Promise<{ rules: TestAssignmentRule[] }> {
    const rules = await this.router.listAssignmentRules(inboxId)
    return { rules: rules.map((r) => this.toTestRule(r, r.is_active)) }
  }

  async test(ruleId: string, conversationId: string): Promise<{ matches: boolean; matched_conditions: string[] }> {
    // Would need conversation context from conversation storage
    // For now, return a basic result
    return { matches: false, matched_conditions: [] }
  }

  async updatePriority(ruleId: string, priority: number): Promise<TestAssignmentRule> {
    const rule = await this.router.updateAssignmentRule(ruleId, { priority })
    return this.toTestRule(rule, rule.is_active)
  }

  async setDefault(inboxId: string, assigneeType: 'admin' | 'team', assigneeId: string): Promise<void> {
    this.defaultAssignments.set(inboxId, { type: assigneeType, id: assigneeId })
  }

  private convertConditions(conditions: TestAssignmentCondition[]): Array<{
    field: string
    operator: string
    value: string | number | boolean | string[]
  }> {
    return conditions.map((c) => ({
      field: this.mapField(c.field, c.custom_attribute_key),
      operator: c.operator,
      value: c.value,
    })) as any
  }

  private mapField(field: TestAssignmentCondition['field'], customKey?: string): string {
    switch (field) {
      case 'subject':
        return 'message.subject'
      case 'body':
        return 'message.body'
      case 'email_domain':
        return 'contact.email'
      case 'tag':
        return 'conversation.tags'
      case 'company_size':
        return 'contact.custom_attributes'
      case 'custom_attribute':
        return 'contact.custom_attributes'
      default:
        return field
    }
  }

  private convertAssignee(params: { assignee_type: string; assignee_id: string | null }): {
    type: 'admin' | 'team' | 'inbox' | 'round_robin'
    admin_id?: string
    team_id?: string
    inbox_id?: string
  } {
    if (params.assignee_type === 'round_robin') {
      return { type: 'round_robin', inbox_id: params.assignee_id ?? undefined }
    }
    if (params.assignee_type === 'admin') {
      return { type: 'admin', admin_id: params.assignee_id ?? undefined }
    }
    return { type: 'team', team_id: params.assignee_id ?? undefined }
  }

  private toTestRule(rule: AssignmentRule, enabled: boolean): TestAssignmentRule {
    return {
      id: rule.id,
      name: rule.name,
      priority: rule.priority,
      enabled,
      conditions: rule.conditions.map((c) => ({
        field: this.reverseMapField(c.field as string),
        operator: c.operator as any,
        value: c.value as string | number,
      })),
      condition_operator: rule.condition_logic.toUpperCase() as 'AND' | 'OR',
      assignee_type: rule.assign_to.type === 'round_robin' ? 'round_robin' : rule.assign_to.type,
      assignee_id: 'admin_id' in rule.assign_to ? rule.assign_to.admin_id :
                   'team_id' in rule.assign_to ? rule.assign_to.team_id :
                   'inbox_id' in rule.assign_to ? rule.assign_to.inbox_id : null,
      created_at: Math.floor(rule.created_at.getTime() / 1000),
      updated_at: Math.floor(rule.updated_at.getTime() / 1000),
    }
  }

  private reverseMapField(field: string): TestAssignmentCondition['field'] {
    switch (field) {
      case 'message.subject':
        return 'subject'
      case 'message.body':
        return 'body'
      case 'contact.email':
        return 'email_domain'
      case 'conversation.tags':
        return 'tag'
      default:
        return 'custom_attribute'
    }
  }
}

/**
 * Round-robin resource wrapper for test compatibility
 */
class LocalRoundRobinResource {
  private router: InboxRouter

  constructor(router: InboxRouter) {
    this.router = router
  }

  async enable(inboxId: string): Promise<TestTeamInboxSettings> {
    const inbox = await this.router.getInbox(inboxId)
    const members = await this.router.listTeamMembers(inboxId)

    await this.router.enableRoundRobin(inboxId, {
      members: members.map((m) => m.admin_id),
    })

    return {
      round_robin_enabled: true,
      max_open_per_member: 50,
      auto_assignment_enabled: true,
      assignment_rules: [],
    }
  }

  async disable(inboxId: string): Promise<TestTeamInboxSettings> {
    await this.router.disableRoundRobin(inboxId)
    return {
      round_robin_enabled: false,
      max_open_per_member: 50,
      auto_assignment_enabled: true,
      assignment_rules: [],
    }
  }

  async setMaxOpenPerMember(inboxId: string, max: number): Promise<TestTeamInboxSettings> {
    await this.router.setRoundRobinLimits(inboxId, { perMember: max })
    return {
      round_robin_enabled: true,
      max_open_per_member: max,
      auto_assignment_enabled: true,
      assignment_rules: [],
    }
  }

  async getStatus(inboxId: string): Promise<{ enabled: boolean; current_member_index: number; members: string[] }> {
    const status = await this.router.getRoundRobinStatus(inboxId)
    return {
      enabled: status.enabled,
      current_member_index: status.current_index,
      members: status.members.map((m) => m.admin_id),
    }
  }

  async pauseMember(inboxId: string, adminId: string): Promise<TestTeamMember> {
    await this.router.pauseRoundRobinMember(inboxId, adminId)
    const members = await this.router.listTeamMembers(inboxId)
    const member = members.find((m) => m.admin_id === adminId)!

    return {
      admin_id: member.admin_id,
      name: adminId,
      email: `${adminId}@example.com`,
      availability: 'away',
      max_open_conversations: member.max_open_conversations ?? 50,
      current_open_conversations: member.current_open_conversations,
      paused_from_rotation: true,
      joined_at: Math.floor(member.joined_at.getTime() / 1000),
    }
  }

  async resumeMember(inboxId: string, adminId: string): Promise<TestTeamMember> {
    await this.router.resumeRoundRobinMember(inboxId, adminId)
    const members = await this.router.listTeamMembers(inboxId)
    const member = members.find((m) => m.admin_id === adminId)!

    return {
      admin_id: member.admin_id,
      name: adminId,
      email: `${adminId}@example.com`,
      availability: 'available',
      max_open_conversations: member.max_open_conversations ?? 50,
      current_open_conversations: member.current_open_conversations,
      paused_from_rotation: false,
      joined_at: Math.floor(member.joined_at.getTime() / 1000),
    }
  }

  async getNextAssignee(inboxId: string): Promise<{ admin_id: string; reason: string }> {
    const status = await this.router.getRoundRobinStatus(inboxId)

    if (!status.enabled) {
      throw new Error('Round-robin not enabled')
    }

    const availableMembers = status.members.filter((m) => !m.is_paused)
    if (availableMembers.length === 0) {
      throw new Error('No available members for round-robin assignment')
    }

    // Check if all at capacity
    const allAtCapacity = availableMembers.every((m) =>
      m.max_open_conversations !== undefined && m.current_open_conversations >= m.max_open_conversations
    )

    if (allAtCapacity) {
      throw new Error('All members at capacity')
    }

    const nextAdmin = await this.router.getNextRoundRobinAssignee(inboxId)
    if (!nextAdmin) {
      throw new Error('No available members for round-robin assignment')
    }

    return {
      admin_id: nextAdmin,
      reason: 'round_robin',
    }
  }

  async validateDistribution(inboxId: string): Promise<{
    even: boolean
    max_diff: number
    distribution: Record<string, number>
  }> {
    const status = await this.router.getRoundRobinStatus(inboxId)
    const distribution: Record<string, number> = {}

    let min = Infinity
    let max = -Infinity

    for (const member of status.members) {
      distribution[member.admin_id] = member.current_open_conversations
      min = Math.min(min, member.current_open_conversations)
      max = Math.max(max, member.current_open_conversations)
    }

    const maxDiff = status.members.length > 0 ? max - min : 0

    return {
      even: maxDiff <= 1,
      max_diff: maxDiff,
      distribution,
    }
  }

  async resetOnMemberChange(inboxId: string): Promise<void> {
    const inbox = await this.router.getInbox(inboxId)
    if (inbox.round_robin_config) {
      inbox.round_robin_config.current_index = 0
    }
  }
}

/**
 * Priority routing resource wrapper for test compatibility
 */
class LocalPriorityRoutingResource {
  private router: InboxRouter
  private vipConditions: Map<string, TestVIPCondition> = new Map()
  private urgentKeywords: string[] = []
  private escalationRules: Map<string, TestEscalationRule> = new Map()
  private slaBased: boolean = false
  private conversationPriorities: Map<string, { priority: 'low' | 'normal' | 'high' | 'urgent'; reasons: string[] }> = new Map()

  constructor(router: InboxRouter) {
    this.router = router
  }

  async setVIPCondition(condition: Omit<TestVIPCondition, 'id'>): Promise<TestVIPCondition> {
    const id = generateTestId('vip')
    const vipCondition: TestVIPCondition = { ...condition, id }
    this.vipConditions.set(id, vipCondition)

    // Update router's priority rules
    await this.syncPriorityRules()

    return vipCondition
  }

  async removeVIPCondition(conditionId: string): Promise<{ id: string; deleted: true }> {
    this.vipConditions.delete(conditionId)
    await this.syncPriorityRules()
    return { id: conditionId, deleted: true }
  }

  async setUrgentKeywords(keywords: string[]): Promise<{ keywords: string[] }> {
    this.urgentKeywords = keywords
    await this.syncPriorityRules()
    return { keywords }
  }

  async getPriorityForConversation(conversationId: string): Promise<{
    priority: 'low' | 'normal' | 'high' | 'urgent'
    reasons: string[]
  }> {
    const cached = this.conversationPriorities.get(conversationId)
    if (cached) {
      return cached
    }

    return { priority: 'normal', reasons: [] }
  }

  setPriorityForConversation(
    conversationId: string,
    context: { body?: string; emailDomain?: string; companySize?: number }
  ): void {
    const reasons: string[] = []
    let priority: 'low' | 'normal' | 'high' | 'urgent' = 'normal'

    // Check VIP conditions
    for (const condition of this.vipConditions.values()) {
      if (condition.type === 'email_domain' && context.emailDomain === condition.value) {
        priority = condition.priority
        reasons.push(`VIP: email_domain matches ${condition.value}`)
      }
      if (condition.type === 'company_size' && context.companySize && context.companySize >= (condition.value as number)) {
        priority = condition.priority
        reasons.push(`VIP: company_size >= ${condition.value}`)
      }
    }

    // Check urgent keywords
    if (context.body) {
      const bodyLower = context.body.toLowerCase()
      for (const keyword of this.urgentKeywords) {
        if (bodyLower.includes(keyword.toLowerCase())) {
          priority = 'urgent'
          reasons.push(`Contains urgent keyword: ${keyword}`)
        }
      }
    }

    this.conversationPriorities.set(conversationId, { priority, reasons })
  }

  async escalate(conversationId: string, reason: string): Promise<void> {
    this.conversationPriorities.set(conversationId, {
      priority: 'urgent',
      reasons: [`Manual escalation: ${reason}`],
    })
  }

  async setEscalationRule(rule: Omit<TestEscalationRule, 'id'>): Promise<TestEscalationRule> {
    const id = generateTestId('esc')
    const escalationRule: TestEscalationRule = { ...rule, id }
    this.escalationRules.set(id, escalationRule)
    return escalationRule
  }

  async removeEscalationRule(ruleId: string): Promise<{ id: string; deleted: true }> {
    this.escalationRules.delete(ruleId)
    return { id: ruleId, deleted: true }
  }

  async enableSLABasedPriority(enabled: boolean): Promise<TestPriorityRouting> {
    this.slaBased = enabled
    return {
      vip_conditions: Array.from(this.vipConditions.values()),
      urgent_keywords: this.urgentKeywords,
      escalation_rules: Array.from(this.escalationRules.values()),
      sla_based_priority: enabled,
    }
  }

  private async syncPriorityRules(): Promise<void> {
    const config: PriorityRulesConfig = {
      vip_conditions: Array.from(this.vipConditions.values()).map((c) => ({
        field: this.mapVIPField(c.type) as any,
        operator: 'equals' as const,
        value: c.value,
      })),
      urgent_keywords: this.urgentKeywords,
    }

    await this.router.setPriorityRules(config)
  }

  private mapVIPField(type: TestVIPCondition['type']): string {
    switch (type) {
      case 'email_domain':
        return 'contact.email'
      case 'company_size':
        return 'contact.custom_attributes'
      case 'tag':
        return 'conversation.tags'
      default:
        return 'contact.custom_attributes'
    }
  }
}

/**
 * Test-compatible SLA policy
 */
interface TestSLAPolicy {
  id: string
  name: string
  first_response_time: number
  resolution_time: number
  business_hours_only: boolean
  business_hours?: {
    start: string
    end: string
    days: ('monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday')[]
    timezone: string
  }
  priority_overrides?: {
    urgent?: { first_response_time: number; resolution_time: number }
    high?: { first_response_time: number; resolution_time: number }
    normal?: { first_response_time: number; resolution_time: number }
    low?: { first_response_time: number; resolution_time: number }
  }
  created_at: number
  updated_at: number
}

/**
 * Test-compatible SLA status
 */
interface TestSLAStatus {
  conversation_id: string
  policy_id: string
  first_response: {
    target: number
    elapsed: number
    remaining: number
    breached: boolean
    completed: boolean
  }
  resolution: {
    target: number
    elapsed: number
    remaining: number
    breached: boolean
    completed: boolean
  }
  paused: boolean
  paused_at?: number
}

/**
 * Test-compatible SLA breach
 */
interface TestSLABreach {
  id: string
  conversation_id: string
  policy_id: string
  breach_type: 'first_response' | 'resolution'
  breached_at: number
  target_time: number
  actual_time: number
}

/**
 * SLA resource wrapper for test compatibility
 */
class LocalSLAResource {
  private router: InboxRouter
  private policies: Map<string, TestSLAPolicy> = new Map()
  private inboxPolicies: Map<string, string> = new Map() // inboxId -> policyId
  private conversationStatus: Map<string, TestSLAStatus> = new Map()
  private breaches: TestSLABreach[] = []

  constructor(router: InboxRouter) {
    this.router = router
  }

  async createPolicy(params: Omit<TestSLAPolicy, 'id' | 'created_at' | 'updated_at'>): Promise<TestSLAPolicy> {
    const id = generateTestId('sla')
    const now = Math.floor(Date.now() / 1000)

    const policy: TestSLAPolicy = {
      ...params,
      id,
      created_at: now,
      updated_at: now,
    }

    this.policies.set(id, policy)
    return policy
  }

  async getPolicy(id: string): Promise<TestSLAPolicy> {
    const policy = this.policies.get(id)
    if (!policy) {
      throw new Error(`SLA policy not found: ${id}`)
    }
    return policy
  }

  async updatePolicy(id: string, params: Partial<Omit<TestSLAPolicy, 'id' | 'created_at'>>): Promise<TestSLAPolicy> {
    const policy = this.policies.get(id)
    if (!policy) {
      throw new Error(`SLA policy not found: ${id}`)
    }

    const updated: TestSLAPolicy = {
      ...policy,
      ...params,
      updated_at: Math.floor(Date.now() / 1000),
    }

    this.policies.set(id, updated)
    return updated
  }

  async deletePolicy(id: string): Promise<{ id: string; deleted: true }> {
    if (!this.policies.has(id)) {
      throw new Error(`SLA policy not found: ${id}`)
    }
    this.policies.delete(id)
    return { id, deleted: true }
  }

  async listPolicies(): Promise<{ policies: TestSLAPolicy[] }> {
    return { policies: Array.from(this.policies.values()) }
  }

  async assignToInbox(inboxId: string, policyId: string): Promise<void> {
    await this.router.getInbox(inboxId) // Validate inbox exists
    if (!this.policies.has(policyId)) {
      throw new Error(`SLA policy not found: ${policyId}`)
    }
    this.inboxPolicies.set(inboxId, policyId)
  }

  async removeFromInbox(inboxId: string): Promise<void> {
    this.inboxPolicies.delete(inboxId)
  }

  async getStatus(conversationId: string): Promise<TestSLAStatus | null> {
    return this.conversationStatus.get(conversationId) ?? null
  }

  async initializeStatus(conversationId: string, inboxId: string): Promise<TestSLAStatus | null> {
    const policyId = this.inboxPolicies.get(inboxId)
    if (!policyId) return null

    const policy = this.policies.get(policyId)
    if (!policy) return null

    const now = Math.floor(Date.now() / 1000)
    const status: TestSLAStatus = {
      conversation_id: conversationId,
      policy_id: policyId,
      first_response: {
        target: now + policy.first_response_time * 60,
        elapsed: 0,
        remaining: policy.first_response_time * 60,
        breached: false,
        completed: false,
      },
      resolution: {
        target: now + policy.resolution_time * 60,
        elapsed: 0,
        remaining: policy.resolution_time * 60,
        breached: false,
        completed: false,
      },
      paused: false,
    }

    this.conversationStatus.set(conversationId, status)
    return status
  }

  async markFirstResponse(conversationId: string): Promise<void> {
    const status = this.conversationStatus.get(conversationId)
    if (status) {
      status.first_response.completed = true
      status.first_response.elapsed = Math.floor(Date.now() / 1000) - (status.first_response.target - status.first_response.remaining)
    }
  }

  async markResolved(conversationId: string): Promise<void> {
    const status = this.conversationStatus.get(conversationId)
    if (status) {
      status.resolution.completed = true
      status.resolution.elapsed = Math.floor(Date.now() / 1000) - (status.resolution.target - status.resolution.remaining)
    }
  }

  async checkBreach(conversationId: string): Promise<void> {
    const status = this.conversationStatus.get(conversationId)
    if (!status) return

    const now = Math.floor(Date.now() / 1000)

    // Check first response breach
    if (!status.first_response.completed && now > status.first_response.target) {
      status.first_response.breached = true
      this.breaches.push({
        id: generateTestId('breach'),
        conversation_id: conversationId,
        policy_id: status.policy_id,
        breach_type: 'first_response',
        breached_at: now,
        target_time: status.first_response.target,
        actual_time: now,
      })
    }

    // Check resolution breach
    if (!status.resolution.completed && now > status.resolution.target) {
      status.resolution.breached = true
      this.breaches.push({
        id: generateTestId('breach'),
        conversation_id: conversationId,
        policy_id: status.policy_id,
        breach_type: 'resolution',
        breached_at: now,
        target_time: status.resolution.target,
        actual_time: now,
      })
    }
  }

  async getBreaches(options?: {
    since?: number
    until?: number
    type?: 'first_response' | 'resolution'
  }): Promise<{ breaches: TestSLABreach[] }> {
    let filtered = this.breaches

    if (options?.since !== undefined) {
      filtered = filtered.filter((b) => b.breached_at >= options.since!)
    }
    if (options?.until !== undefined) {
      filtered = filtered.filter((b) => b.breached_at <= options.until!)
    }
    if (options?.type) {
      filtered = filtered.filter((b) => b.breach_type === options.type)
    }

    return { breaches: filtered }
  }

  async pause(conversationId: string): Promise<void> {
    const status = this.conversationStatus.get(conversationId)
    if (status) {
      status.paused = true
      status.paused_at = Math.floor(Date.now() / 1000)
    }
  }

  async resume(conversationId: string): Promise<void> {
    const status = this.conversationStatus.get(conversationId)
    if (status && status.paused && status.paused_at) {
      const pausedDuration = Math.floor(Date.now() / 1000) - status.paused_at

      // Add paused time to targets
      if (!status.first_response.completed) {
        status.first_response.target += pausedDuration
      }
      if (!status.resolution.completed) {
        status.resolution.target += pausedDuration
      }

      status.paused = false
      delete status.paused_at
    }
  }

  async setBusinessHours(policyId: string, businessHours: {
    start: string
    end: string
    days: ('monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday')[]
    timezone: string
  }): Promise<TestSLAPolicy> {
    const policy = this.policies.get(policyId)
    if (!policy) {
      throw new Error(`SLA policy not found: ${policyId}`)
    }

    policy.business_hours = businessHours
    policy.updated_at = Math.floor(Date.now() / 1000)

    return policy
  }

  async setPriorityOverrides(policyId: string, overrides: {
    urgent?: { first_response_time: number; resolution_time: number }
    high?: { first_response_time: number; resolution_time: number }
    normal?: { first_response_time: number; resolution_time: number }
    low?: { first_response_time: number; resolution_time: number }
  }): Promise<TestSLAPolicy> {
    const policy = this.policies.get(policyId)
    if (!policy) {
      throw new Error(`SLA policy not found: ${policyId}`)
    }

    policy.priority_overrides = overrides
    policy.updated_at = Math.floor(Date.now() / 1000)

    return policy
  }
}

/**
 * Workload resource wrapper for test compatibility
 */
class LocalWorkloadResource {
  private router: InboxRouter
  private workloadLimits: Map<string, number> = new Map()
  private historicalData: Map<string, Array<{ timestamp: number; workload: TestTeamWorkload }>> = new Map()

  constructor(router: InboxRouter) {
    this.router = router
  }

  async getAdminWorkload(adminId: string): Promise<TestAdminWorkload> {
    const workload = await this.router.getAdminWorkload(adminId)
    const limit = this.workloadLimits.get(adminId) ?? 50

    return {
      admin_id: adminId,
      name: adminId,
      open_conversations: workload.total_open,
      pending_conversations: workload.total_pending,
      closed_today: 0,
      average_response_time: workload.average_response_time,
      capacity_percentage: Math.round((workload.total_open / limit) * 100),
    }
  }

  async getTeamWorkload(teamId: string): Promise<TestTeamWorkload> {
    const workload = await this.router.getTeamWorkload(teamId)

    // Find bottleneck (member with highest utilization)
    let bottleneckId: string | null = null
    let maxUtilization = 0

    for (const member of workload.member_workloads) {
      const limit = member.max_open ?? 50
      const utilization = member.total_open / limit
      if (utilization > maxUtilization) {
        maxUtilization = utilization
        bottleneckId = member.admin_id
      }
    }

    return {
      team_id: teamId,
      name: teamId,
      total_open: workload.total_open,
      total_pending: workload.total_pending,
      members: workload.member_workloads.map((m) => ({
        admin_id: m.admin_id,
        name: m.admin_id,
        open_conversations: m.total_open,
        pending_conversations: m.total_pending,
        closed_today: 0,
        average_response_time: m.average_response_time,
        capacity_percentage: Math.round((m.total_open / (m.max_open ?? 50)) * 100),
      })),
      bottleneck_admin_id: bottleneckId,
    }
  }

  async autoBalance(teamId: string): Promise<{
    rebalanced: number
    moves: Array<{ conversation_id: string; from: string; to: string }>
  }> {
    // Find inbox for team
    const inboxes = await this.router.listInboxes({ teamId })
    if (inboxes.length === 0) {
      return { rebalanced: 0, moves: [] }
    }

    const result = await this.router.autoBalanceWorkload(inboxes[0].id)

    return {
      rebalanced: result.moves.length,
      moves: result.moves.map((m) => ({
        conversation_id: m.conversation_id,
        from: m.from_admin_id,
        to: m.to_admin_id,
      })),
    }
  }

  async setWorkloadLimit(adminId: string, limit: number): Promise<{ admin_id: string; limit: number }> {
    this.workloadLimits.set(adminId, limit)
    await this.router.setWorkloadLimits(adminId, { maxOpen: limit })
    return { admin_id: adminId, limit }
  }

  async *getRealtimeUpdates(teamId: string): AsyncIterable<TestTeamWorkload> {
    // Yield current workload once
    const workload = await this.getTeamWorkload(teamId)
    yield workload
  }

  async getHistoricalData(
    teamId: string,
    startDate: number,
    endDate: number
  ): Promise<Array<{ timestamp: number; workload: TestTeamWorkload }>> {
    // Return stored historical data or empty array
    return this.historicalData.get(teamId) ?? []
  }
}

// =============================================================================
// IntercomLocal Client
// =============================================================================

/**
 * Local Intercom implementation backed by dotdo primitives
 *
 * This provides a fully functional Intercom-compatible API without requiring
 * a connection to Intercom's servers. Data is stored locally using:
 *
 * - TemporalStore for conversation history (supports time-travel queries)
 * - InvertedIndex for article full-text search
 * - ExactlyOnceContext for reliable message delivery
 * - InboxRouter for inbox routing, assignment rules, and workload balancing
 *
 * @example
 * ```typescript
 * import { IntercomLocal } from '@dotdo/intercom'
 *
 * const client = new IntercomLocal({
 *   workspaceId: 'my-workspace',
 *   onMessageDelivery: async (messages) => {
 *     // Handle message delivery (webhook, email, etc.)
 *   },
 * })
 *
 * // Use exactly like the regular client
 * const contact = await client.contacts.create({
 *   role: 'user',
 *   email: 'user@example.com',
 * })
 *
 * // Create an inbox and configure routing
 * const inbox = await client.inboxes.create({ name: 'Support' })
 * await client.roundRobin.enable(inbox.id)
 * ```
 */
export class IntercomLocal {
  /** Contacts resource for managing users and leads */
  readonly contacts: LocalContactsResource
  /** Conversations resource with TemporalStore for history */
  readonly conversations: LocalConversationsResource
  /** Messages resource with ExactlyOnceContext for delivery */
  readonly messages: LocalMessagesResource
  /** Events resource for tracking custom events */
  readonly events: LocalEventsResource
  /** Articles resource with InvertedIndex for search */
  readonly articles: LocalArticlesResource
  /** Messenger resource for widget customization */
  readonly messenger: MessengerLocal
  /** Inboxes resource for managing inboxes */
  readonly inboxes: LocalInboxesResource
  /** Team inboxes resource for team management */
  readonly teamInboxes: LocalTeamInboxesResource
  /** Assignment rules resource for routing configuration */
  readonly assignmentRules: LocalAssignmentRulesResource
  /** Round-robin resource for load distribution */
  readonly roundRobin: LocalRoundRobinResource
  /** Priority routing resource for VIP and urgent handling */
  readonly priorityRouting: LocalPriorityRoutingResource
  /** Workload resource for capacity management */
  readonly workload: LocalWorkloadResource
  /** SLA management resource */
  readonly sla: LocalSLAResource

  /** Internal inbox router */
  private readonly router: InboxRouter

  constructor(config: IntercomLocalConfig) {
    this.contacts = new LocalContactsResource(config.workspaceId)
    this.conversations = new LocalConversationsResource(
      config.workspaceId,
      this.contacts,
      config.temporalStoreOptions
    )
    this.messages = new LocalMessagesResource(config.onMessageDelivery)
    this.events = new LocalEventsResource()
    this.articles = new LocalArticlesResource(config.workspaceId)
    this.messenger = new MessengerLocal(config.workspaceId)

    // Initialize inbox routing
    this.router = new InboxRouter({ workspaceId: config.workspaceId })
    this.inboxes = new LocalInboxesResource(this.router)
    this.teamInboxes = new LocalTeamInboxesResource(this.router, this.inboxes)
    this.assignmentRules = new LocalAssignmentRulesResource(this.router)
    this.roundRobin = new LocalRoundRobinResource(this.router)
    this.priorityRouting = new LocalPriorityRoutingResource(this.router)
    this.workload = new LocalWorkloadResource(this.router)
    this.sla = new LocalSLAResource(this.router)
  }
}
