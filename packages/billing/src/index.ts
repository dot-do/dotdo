/**
 * @dotdo/billing v4 - Events → Invoices pipeline
 * Consumes events, applies business models, produces invoices
 */

import type {
  OrgId,
  SubscriptionId,
  InvoiceId,
  Subscription,
  Invoice,
  LineItem,
  Period,
  Entitlement,
  EntitlementCheck,
  EventId,
} from '@dotdo/types'
import { SQLiteUsage, type UsageInput, type UsageStorage } from '@dotdo/analytics'
import type { BusinessModel, PlanTier } from '@dotdo/models'

// ============================================================================
// Billing Service
// ============================================================================

export interface BillingServiceOptions {
  /** Unsupported by the local service. */
  stripeApiKey?: string
  orgId: OrgId
  meterService?: InvoiceGeneratorOptions['meterService']
}

/** Keeps a single monthly subscription for the lifetime of this instance. Drafts only, no payments. */
export class BillingService {
  private readonly orgId: OrgId
  private readonly invoices?: InvoiceGenerator
  private subscription: Subscription | null = null
  private billingDay = 1

  constructor({ orgId, stripeApiKey, meterService }: BillingServiceOptions) {
    if (stripeApiKey !== undefined) throw new Error('Local billing does not support Stripe')
    this.orgId = orgId
    if (meterService) this.invoices = new InvoiceGenerator({ orgId, meterService })
  }

  async createSubscription(input: {
    /** Must match the invoice model's ID. Defaults to 'default'. */
    modelId?: string
    planId: string
    paymentMethodId?: string
    trialDays?: number
  }): Promise<Subscription> {
    if (input.paymentMethodId !== undefined) throw new Error('Local billing does not support payment methods')
    const existing = this.current
    if (existing && existing.status !== 'canceled') throw new Error('Already has a subscription')
    const trialDays = input.trialDays ?? 0
    if (!Number.isInteger(trialDays) || trialDays < 0) throw new Error('Invalid trial length')

    const now = new Date()
    this.billingDay = now.getUTCDate()
    this.subscription = {
      id: crypto.randomUUID() as SubscriptionId,
      orgId: this.orgId,
      modelId: input.modelId ?? 'default',
      planId: input.planId,
      status: trialDays ? 'trialing' : 'active',
      currentPeriodStart: now,
      currentPeriodEnd: this.nextPeriodEnd(now),
      trialEnd: trialDays ? new Date(now.getTime() + trialDays * 86400000) : undefined,
    }
    return structuredClone(this.subscription)
  }

  private nextPeriodEnd(start: Date): Date {
    // Clamp to the last available day without losing the original anniversary.
    const end = new Date(start)
    end.setUTCMonth(start.getUTCMonth() + 2, 0)
    end.setUTCDate(Math.min(this.billingDay, end.getUTCDate()))
    return end
  }

  private get current(): Subscription | null {
    const sub = this.subscription
    if (!sub) return null
    const now = Date.now()
    if (sub.canceledAt && sub.canceledAt.getTime() <= now) {
      sub.status = 'canceled'
      return sub
    }
    if (sub.trialEnd && sub.trialEnd.getTime() <= now) sub.status = 'active'
    while (sub.currentPeriodEnd.getTime() <= now) {
      sub.currentPeriodStart = sub.currentPeriodEnd
      sub.currentPeriodEnd = this.nextPeriodEnd(sub.currentPeriodStart)
    }
    return sub
  }

  async getSubscription(): Promise<Subscription | null> {
    return structuredClone(this.current)
  }

  /** canceledAt is the effective time, including a scheduled end-of-period cancellation. */
  async cancelSubscription(subscriptionId: SubscriptionId, atPeriodEnd = true): Promise<Subscription> {
    const sub = this.current
    if (!sub || sub.id !== subscriptionId) throw new Error('Unknown subscription')
    if (sub.status !== 'canceled') sub.canceledAt = atPeriodEnd ? sub.currentPeriodEnd : new Date()
    return structuredClone(this.current!)
  }

  async generateInvoice(period: Period, model: BusinessModel): Promise<Invoice> {
    if (!this.invoices) throw new Error('A meter service is required to generate invoices')
    const sub = this.current
    if (!sub || sub.status !== 'active') throw new Error('No active subscription')
    if (period.start.getTime() !== sub.currentPeriodStart.getTime() || period.end.getTime() !== sub.currentPeriodEnd.getTime()) {
      throw new Error('Invoice must cover the current subscription period')
    }
    const tier = model.pricing.tiers?.find(tier => tier.id === sub.planId)
    if (tier && tier.interval !== 'month') throw new Error('Local billing supports only monthly plans')
    return this.invoices.generate(period, model, sub)
  }
}

// ============================================================================
// Meter Service (Usage Aggregation)
// ============================================================================

export interface MeterServiceOptions {
  orgId: OrgId
  sql: UsageStorage
}

export class MeterService {
  readonly orgId: OrgId
  private readonly usage: SQLiteUsage

  constructor(options: MeterServiceOptions) {
    if (!options.orgId) throw new Error('Organization required for billing')
    this.orgId = options.orgId
    this.usage = new SQLiteUsage(options)
  }

  async init(): Promise<void> {
    this.usage.init()
  }

  async record(event: UsageInput): Promise<void> {
    this.usage.record(event)
  }

  async getUsage(metric: string, period: Period): Promise<number> {
    const data = this.usage.getAllUsage(period, [metric])
    return Object.hasOwn(data, metric) ? data[metric] : 0
  }

  async getAllUsage(period: Period): Promise<Record<string, number>> {
    return this.usage.getAllUsage(period)
  }
}

// ============================================================================
// Entitlement Service
// ============================================================================

export interface EntitlementServiceOptions {
  orgId: OrgId
  /** @deprecated The meter owns its database. */
  sql?: UsageStorage
  meterService: MeterService
}

export class EntitlementService {
  readonly meterService: MeterService
  private plan?: PlanTier

  constructor(options: EntitlementServiceOptions) {
    if (options.orgId !== options.meterService.orgId) throw new Error('Conflicting meter organization')
    this.meterService = options.meterService
  }

  /**
   * Set the current plan
   */
  setPlan(plan: PlanTier): void {
    this.plan = plan
  }

  /**
   * Check if feature is enabled
   */
  checkFeature(feature: string): boolean {
    if (!this.plan) return false
    return this.plan.features.includes(feature)
  }

  /**
   * Check usage limit
   */
  async checkLimit(metric: string): Promise<EntitlementCheck> {
    if (!this.plan) {
      return { allowed: false, reason: 'No plan configured' }
    }

    const limit = Object.hasOwn(this.plan.limits, metric) ? this.plan.limits[metric] : undefined
    if (limit === undefined || limit === -1) {
      // No limit or unlimited
      return { allowed: true }
    }

    const period = this.getCurrentBillingPeriod()
    const usage = await this.meterService.getUsage(metric, period)

    if (usage >= limit) {
      // Check for overage pricing
      const rates = this.plan.overageRates
      if (rates && Object.hasOwn(rates, metric) && rates[metric]) {
        return {
          allowed: true,
          reason: 'Over limit, overage rates apply',
          usage,
          limit,
        }
      }
      return {
        allowed: false,
        reason: `Limit exceeded: ${usage}/${limit} ${metric}`,
        usage,
        limit,
      }
    }

    return { allowed: true, usage, limit }
  }

  /**
   * Enforce limit (throws if not allowed)
   */
  async enforceLimit(metric: string): Promise<void> {
    const check = await this.checkLimit(metric)
    if (!check.allowed) {
      throw new EntitlementError(check.reason ?? 'Limit exceeded', { metric, ...check })
    }
  }

  /**
   * Get all entitlements for current plan
   */
  getEntitlements(): Entitlement[] {
    if (!this.plan) return []

    const entitlements: Entitlement[] = this.plan.features.map((f) => ({
      feature: f,
      enabled: true,
    }))

    for (const [metric, limit] of Object.entries(this.plan.limits)) {
      entitlements.push({
        feature: metric,
        enabled: true,
        limit: limit === -1 ? undefined : limit,
      })
    }

    return entitlements
  }

  private getCurrentBillingPeriod(): Period {
    const now = new Date()
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    return { start, end }
  }
}

export class EntitlementError extends Error {
  readonly details: Record<string, unknown>

  constructor(message: string, details: Record<string, unknown>) {
    super(message)
    this.details = details
    this.name = 'EntitlementError'
  }
}

// ============================================================================
// Invoice Generator
// ============================================================================

export interface InvoiceGeneratorOptions {
  orgId: OrgId
  meterService: Pick<MeterService, 'orgId' | 'getAllUsage'>
}

export class InvoiceGenerator {
  private readonly meterService: InvoiceGeneratorOptions['meterService']

  constructor({ orgId, meterService }: InvoiceGeneratorOptions) {
    if (meterService.orgId !== orgId) throw new Error('Meter belongs to another organization')
    this.meterService = meterService
  }

  /**
   * Generate invoice for a period using a business model
   */
  async generate(period: Period, model: BusinessModel, subscription: Subscription): Promise<Invoice> {
    const { orgId, id: subscriptionId, modelId, planId } = subscription
    if (orgId !== this.meterService.orgId) throw new Error('Subscription belongs to another organization')
    if (modelId !== model.id) throw new Error('Subscription model mismatch')
    const tier = structuredClone(model.pricing.tiers?.find(tier => tier.id === planId))
    if (!tier) throw new Error(`Unknown plan ${planId} for model ${modelId}`)

    period = structuredClone(period)
    // Usage before the paid interval cannot accrue overage charges.
    const start = subscription.trialEnd && subscription.trialEnd > period.start
      ? new Date(subscription.trialEnd) : period.start
    if (!(start < period.end)) throw new Error('No billable interval in invoice period')
    const usage = await this.meterService.getAllUsage({ start, end: period.end })
    const lineItems: LineItem[] = [
      { description: `${tier.name} Plan`, quantity: 1, unitPrice: tier.price, amount: tier.price },
    ]
    for (const [metric, rate] of Object.entries(tier.overageRates ?? {})) {
      if (!rate || !Object.hasOwn(usage, metric)) continue
      const limit = Object.hasOwn(tier.limits, metric) ? tier.limits[metric] : 0
      const quantity = usage[metric] - limit
      if (limit === -1 || quantity <= 0) continue
      const unitPrice = rate * 100 // Rates are dollars per unit, invoice amounts are cents.
      lineItems.push({
        description: `${metric} overage (${quantity} units)`,
        metric,
        quantity,
        unitPrice,
        amount: Math.round(quantity * unitPrice),
      })
    }

    const subtotal = lineItems.reduce((sum, item) => sum + item.amount, 0)
    return {
      id: crypto.randomUUID() as InvoiceId,
      orgId,
      subscriptionId,
      period,
      lineItems,
      subtotal,
      tax: 0,
      total: subtotal,
      status: 'draft',
    }
  }
}

// ============================================================================
// Billing Middleware (for .do services)
// ============================================================================

import type { MiddlewareHandler } from 'hono'

export interface BillingMiddlewareOptions {
  entitlementService: EntitlementService
  /** @deprecated The entitlement service supplies the meter. */
  meterService?: MeterService
}

export function createBillingMiddleware({ entitlementService, meterService }: BillingMiddlewareOptions) {
  if (meterService && meterService !== entitlementService.meterService) {
    throw new Error('Entitlements and billing must use the same meter')
  }
  return {
    /**
     * Meter usage for a request
     */
    meter(metric: string): MiddlewareHandler {
      return async (c, next) => {
        await next()

        // Record usage after successful response
        if (c.res.status < 400) {
          await entitlementService.meterService.record({
            id: crypto.randomUUID() as EventId,
            type: 'usage.recorded',
            timestamp: new Date(),
            data: { metric, value: 1 },
          })
        }
      }
    },

    /**
     * Check limit before processing
     */
    checkLimit(metric: string): MiddlewareHandler {
      return async (c, next) => {
        const check = await entitlementService.checkLimit(metric)

        if (!check.allowed) {
          return c.json(
            {
              error: 'Limit exceeded',
              message: check.reason,
              usage: check.usage,
              limit: check.limit,
            },
            429
          )
        }

        await next()
      }
    },

    /**
     * Check feature access
     */
    checkFeature(feature: string): MiddlewareHandler {
      return async (c, next) => {
        const allowed = entitlementService.checkFeature(feature)

        if (!allowed) {
          return c.json(
            {
              error: 'Feature not available',
              message: `Upgrade your plan to access ${feature}`,
            },
            403
          )
        }

        await next()
      }
    },
  }
}

// ============================================================================
// Re-exports
// ============================================================================

export type {
  OrgId,
  SubscriptionId,
  InvoiceId,
  Subscription,
  Invoice,
  LineItem,
  Period,
  Entitlement,
  EntitlementCheck,
  SubscriptionStatus,
  InvoiceStatus,
} from '@dotdo/types'
