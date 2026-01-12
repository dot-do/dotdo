/**
 * @dotdo/stripe - Stripe API Type Definitions
 *
 * Type definitions for Stripe API compatibility layer.
 * Based on Stripe API v2024-12-18.acacia
 *
 * @module @dotdo/stripe/types
 */

// =============================================================================
// Core Types
// =============================================================================

/**
 * Metadata can contain up to 50 keys with string values
 */
export type Metadata = Record<string, string>

/**
 * Address object used across Stripe APIs
 */
export interface Address {
  city?: string | null
  country?: string | null
  line1?: string | null
  line2?: string | null
  postal_code?: string | null
  state?: string | null
}

/**
 * Shipping details
 */
export interface Shipping {
  address?: Address
  carrier?: string | null
  name?: string | null
  phone?: string | null
  tracking_number?: string | null
}

/**
 * List response wrapper for paginated resources
 */
export interface ListResponse<T> {
  object: 'list'
  data: T[]
  has_more: boolean
  url: string
}

/**
 * Common list parameters for paginated endpoints
 */
export interface ListParams {
  /** A cursor for pagination */
  starting_after?: string
  /** A cursor for pagination (going backwards) */
  ending_before?: string
  /** Maximum number of items to return (1-100) */
  limit?: number
}

/**
 * Deleted object response
 */
export interface DeletedObject {
  id: string
  object: string
  deleted: true
}

// =============================================================================
// Customer Types
// =============================================================================

/**
 * Stripe Customer object
 */
export interface Customer {
  id: string
  object: 'customer'
  address?: Address | null
  balance: number
  created: number
  currency?: string | null
  default_source?: string | null
  delinquent?: boolean | null
  description?: string | null
  discount?: Discount | null
  email?: string | null
  invoice_prefix?: string | null
  invoice_settings?: CustomerInvoiceSettings
  livemode: boolean
  metadata: Metadata
  name?: string | null
  phone?: string | null
  preferred_locales?: string[]
  shipping?: Shipping | null
  tax_exempt?: 'none' | 'exempt' | 'reverse' | null
  test_clock?: string | null
}

/**
 * Customer invoice settings
 */
export interface CustomerInvoiceSettings {
  custom_fields?: Array<{ name: string; value: string }> | null
  default_payment_method?: string | null
  footer?: string | null
  rendering_options?: {
    amount_tax_display?: 'exclude_tax' | 'include_inclusive_tax' | null
  } | null
}

/**
 * Parameters for creating a customer
 */
export interface CustomerCreateParams {
  address?: Address
  balance?: number
  description?: string
  email?: string
  metadata?: Metadata
  name?: string
  payment_method?: string
  phone?: string
  preferred_locales?: string[]
  shipping?: Shipping
  source?: string
  tax_exempt?: 'none' | 'exempt' | 'reverse'
}

/**
 * Parameters for updating a customer
 */
export interface CustomerUpdateParams {
  address?: Address | ''
  balance?: number
  description?: string | ''
  email?: string | ''
  metadata?: Metadata | ''
  name?: string | ''
  phone?: string | ''
  preferred_locales?: string[]
  shipping?: Shipping | ''
  source?: string
  tax_exempt?: 'none' | 'exempt' | 'reverse' | ''
  default_source?: string
  invoice_settings?: CustomerInvoiceSettings
}

/**
 * Parameters for listing customers
 */
export interface CustomerListParams extends ListParams {
  email?: string
  created?: RangeQueryParam
}

/**
 * Deleted customer response
 */
export interface DeletedCustomer extends DeletedObject {
  object: 'customer'
}

// =============================================================================
// Subscription Types
// =============================================================================

/**
 * Stripe Subscription object
 */
export interface Subscription {
  id: string
  object: 'subscription'
  application?: string | null
  application_fee_percent?: number | null
  automatic_tax?: {
    enabled: boolean
    liability?: { type: string; account?: string } | null
  }
  billing_cycle_anchor: number
  billing_thresholds?: {
    amount_gte?: number | null
    reset_billing_cycle_anchor?: boolean | null
  } | null
  cancel_at?: number | null
  cancel_at_period_end: boolean
  canceled_at?: number | null
  cancellation_details?: {
    comment?: string | null
    feedback?: string | null
    reason?: string | null
  } | null
  collection_method: 'charge_automatically' | 'send_invoice'
  created: number
  currency: string
  current_period_end: number
  current_period_start: number
  customer: string
  days_until_due?: number | null
  default_payment_method?: string | null
  default_source?: string | null
  description?: string | null
  discount?: Discount | null
  ended_at?: number | null
  items: ListResponse<SubscriptionItem>
  latest_invoice?: string | null
  livemode: boolean
  metadata: Metadata
  next_pending_invoice_item_invoice?: number | null
  on_behalf_of?: string | null
  pause_collection?: {
    behavior: 'keep_as_draft' | 'mark_uncollectible' | 'void'
    resumes_at?: number | null
  } | null
  payment_settings?: SubscriptionPaymentSettings | null
  pending_invoice_item_interval?: {
    interval: 'day' | 'week' | 'month' | 'year'
    interval_count: number
  } | null
  pending_setup_intent?: string | null
  pending_update?: {
    billing_cycle_anchor?: number | null
    expires_at: number
    subscription_items?: SubscriptionItem[]
    trial_end?: number | null
    trial_from_plan?: boolean | null
  } | null
  schedule?: string | null
  start_date: number
  status: SubscriptionStatus
  test_clock?: string | null
  transfer_data?: {
    amount_percent?: number | null
    destination: string
  } | null
  trial_end?: number | null
  trial_settings?: {
    end_behavior: { missing_payment_method: 'cancel' | 'create_invoice' | 'pause' }
  } | null
  trial_start?: number | null
}

export type SubscriptionStatus =
  | 'active'
  | 'canceled'
  | 'incomplete'
  | 'incomplete_expired'
  | 'past_due'
  | 'paused'
  | 'trialing'
  | 'unpaid'

/**
 * Subscription item
 */
export interface SubscriptionItem {
  id: string
  object: 'subscription_item'
  billing_thresholds?: { usage_gte: number } | null
  created: number
  metadata: Metadata
  price: Price
  quantity?: number
  subscription: string
  tax_rates?: TaxRate[] | null
}

/**
 * Subscription payment settings
 */
export interface SubscriptionPaymentSettings {
  payment_method_options?: {
    acss_debit?: object
    bancontact?: object
    card?: object
    customer_balance?: object
    konbini?: object
    us_bank_account?: object
  } | null
  payment_method_types?: string[] | null
  save_default_payment_method?: 'off' | 'on_subscription' | null
}

/**
 * Parameters for creating a subscription
 */
export interface SubscriptionCreateParams {
  customer: string
  items: Array<{
    price?: string
    price_data?: PriceData
    quantity?: number
    metadata?: Metadata
    tax_rates?: string[]
  }>
  cancel_at_period_end?: boolean
  collection_method?: 'charge_automatically' | 'send_invoice'
  currency?: string
  default_payment_method?: string
  default_source?: string
  description?: string
  metadata?: Metadata
  off_session?: boolean
  payment_behavior?: 'allow_incomplete' | 'default_incomplete' | 'error_if_incomplete' | 'pending_if_incomplete'
  payment_settings?: SubscriptionPaymentSettings
  proration_behavior?: 'always_invoice' | 'create_prorations' | 'none'
  trial_end?: number | 'now'
  trial_period_days?: number
  trial_settings?: {
    end_behavior: { missing_payment_method: 'cancel' | 'create_invoice' | 'pause' }
  }
}

/**
 * Parameters for updating a subscription
 */
export interface SubscriptionUpdateParams {
  cancel_at_period_end?: boolean
  collection_method?: 'charge_automatically' | 'send_invoice'
  default_payment_method?: string
  default_source?: string
  description?: string | ''
  items?: Array<{
    id?: string
    price?: string
    price_data?: PriceData
    quantity?: number
    clear_usage?: boolean
    deleted?: boolean
    metadata?: Metadata
    tax_rates?: string[]
  }>
  metadata?: Metadata | ''
  off_session?: boolean
  pause_collection?: { behavior: 'keep_as_draft' | 'mark_uncollectible' | 'void'; resumes_at?: number } | ''
  payment_behavior?: 'allow_incomplete' | 'default_incomplete' | 'error_if_incomplete' | 'pending_if_incomplete'
  payment_settings?: SubscriptionPaymentSettings
  proration_behavior?: 'always_invoice' | 'create_prorations' | 'none'
  proration_date?: number
  trial_end?: number | 'now'
  trial_settings?: {
    end_behavior: { missing_payment_method: 'cancel' | 'create_invoice' | 'pause' }
  }
}

/**
 * Parameters for listing subscriptions
 */
export interface SubscriptionListParams extends ListParams {
  customer?: string
  price?: string
  status?: SubscriptionStatus | 'all' | 'ended'
  created?: RangeQueryParam
  current_period_end?: RangeQueryParam
  current_period_start?: RangeQueryParam
}

/**
 * Parameters for canceling a subscription
 */
export interface SubscriptionCancelParams {
  cancellation_details?: {
    comment?: string
    feedback?: 'customer_service' | 'low_quality' | 'missing_features' | 'other' | 'switched_service' | 'too_complex' | 'too_expensive' | 'unused'
  }
  invoice_now?: boolean
  prorate?: boolean
}

// =============================================================================
// Payment Intent Types
// =============================================================================

/**
 * Stripe PaymentIntent object
 */
export interface PaymentIntent {
  id: string
  object: 'payment_intent'
  amount: number
  amount_capturable: number
  amount_details?: {
    tip?: { amount: number }
  }
  amount_received: number
  application?: string | null
  application_fee_amount?: number | null
  automatic_payment_methods?: {
    allow_redirects?: 'always' | 'never'
    enabled: boolean
  } | null
  canceled_at?: number | null
  cancellation_reason?: PaymentIntentCancellationReason | null
  capture_method: 'automatic' | 'automatic_async' | 'manual'
  client_secret?: string | null
  confirmation_method: 'automatic' | 'manual'
  created: number
  currency: string
  customer?: string | null
  description?: string | null
  invoice?: string | null
  last_payment_error?: PaymentError | null
  latest_charge?: string | null
  livemode: boolean
  metadata: Metadata
  next_action?: PaymentIntentNextAction | null
  on_behalf_of?: string | null
  payment_method?: string | null
  payment_method_configuration_details?: {
    id: string
    parent?: string | null
  } | null
  payment_method_options?: Record<string, unknown> | null
  payment_method_types: string[]
  processing?: {
    card?: {
      customer_notification?: {
        approval_requested?: boolean | null
        completes_at?: number | null
      }
    }
  } | null
  receipt_email?: string | null
  review?: string | null
  setup_future_usage?: 'off_session' | 'on_session' | null
  shipping?: Shipping | null
  statement_descriptor?: string | null
  statement_descriptor_suffix?: string | null
  status: PaymentIntentStatus
  transfer_data?: {
    amount?: number
    destination: string
  } | null
  transfer_group?: string | null
}

export type PaymentIntentStatus =
  | 'canceled'
  | 'processing'
  | 'requires_action'
  | 'requires_capture'
  | 'requires_confirmation'
  | 'requires_payment_method'
  | 'succeeded'

export type PaymentIntentCancellationReason =
  | 'abandoned'
  | 'automatic'
  | 'duplicate'
  | 'failed_invoice'
  | 'fraudulent'
  | 'requested_by_customer'
  | 'void_invoice'

/**
 * Payment intent next action
 */
export interface PaymentIntentNextAction {
  redirect_to_url?: {
    return_url?: string | null
    url?: string | null
  }
  type: string
  use_stripe_sdk?: Record<string, unknown>
}

/**
 * Payment error
 */
export interface PaymentError {
  charge?: string
  code?: string
  decline_code?: string
  doc_url?: string
  message?: string
  param?: string
  payment_intent?: PaymentIntent
  payment_method?: PaymentMethod
  payment_method_type?: string
  request_log_url?: string
  setup_intent?: SetupIntent
  source?: object
  type: 'api_error' | 'card_error' | 'idempotency_error' | 'invalid_request_error'
}

/**
 * Parameters for creating a payment intent
 */
export interface PaymentIntentCreateParams {
  amount: number
  currency: string
  automatic_payment_methods?: {
    allow_redirects?: 'always' | 'never'
    enabled: boolean
  }
  capture_method?: 'automatic' | 'automatic_async' | 'manual'
  confirm?: boolean
  confirmation_method?: 'automatic' | 'manual'
  customer?: string
  description?: string
  metadata?: Metadata
  off_session?: boolean | 'one_off' | 'recurring'
  payment_method?: string
  payment_method_options?: Record<string, unknown>
  payment_method_types?: string[]
  receipt_email?: string
  return_url?: string
  setup_future_usage?: 'off_session' | 'on_session'
  shipping?: Shipping
  statement_descriptor?: string
  statement_descriptor_suffix?: string
  transfer_data?: { amount?: number; destination: string }
  transfer_group?: string
}

/**
 * Parameters for updating a payment intent
 */
export interface PaymentIntentUpdateParams {
  amount?: number
  currency?: string
  customer?: string
  description?: string | ''
  metadata?: Metadata | ''
  payment_method?: string
  payment_method_options?: Record<string, unknown>
  payment_method_types?: string[]
  receipt_email?: string | ''
  setup_future_usage?: 'off_session' | 'on_session' | ''
  shipping?: Shipping | ''
  statement_descriptor?: string
  statement_descriptor_suffix?: string
  transfer_data?: { amount?: number }
  transfer_group?: string
}

/**
 * Parameters for confirming a payment intent
 */
export interface PaymentIntentConfirmParams {
  capture_method?: 'automatic' | 'automatic_async' | 'manual'
  error_on_requires_action?: boolean
  mandate?: string
  mandate_data?: {
    customer_acceptance: {
      accepted_at?: number
      offline?: object
      online?: { ip_address: string; user_agent: string }
      type: 'offline' | 'online'
    }
  }
  off_session?: boolean | 'one_off' | 'recurring'
  payment_method?: string
  payment_method_data?: PaymentMethodData
  payment_method_options?: Record<string, unknown>
  receipt_email?: string
  return_url?: string
  setup_future_usage?: 'off_session' | 'on_session' | ''
  shipping?: Shipping
}

/**
 * Parameters for capturing a payment intent
 */
export interface PaymentIntentCaptureParams {
  amount_to_capture?: number
  application_fee_amount?: number
  final_capture?: boolean
  metadata?: Metadata
  statement_descriptor?: string
  statement_descriptor_suffix?: string
  transfer_data?: { amount?: number }
}

/**
 * Parameters for canceling a payment intent
 */
export interface PaymentIntentCancelParams {
  cancellation_reason?: 'abandoned' | 'duplicate' | 'fraudulent' | 'requested_by_customer'
}

/**
 * Parameters for listing payment intents
 */
export interface PaymentIntentListParams extends ListParams {
  customer?: string
  created?: RangeQueryParam
}

// =============================================================================
// Charge Types
// =============================================================================

/**
 * Stripe Charge object
 */
export interface Charge {
  id: string
  object: 'charge'
  amount: number
  amount_captured: number
  amount_refunded: number
  application?: string | null
  application_fee?: string | null
  application_fee_amount?: number | null
  balance_transaction?: string | null
  billing_details: BillingDetails
  calculated_statement_descriptor?: string | null
  captured: boolean
  created: number
  currency: string
  customer?: string | null
  description?: string | null
  disputed: boolean
  failure_balance_transaction?: string | null
  failure_code?: string | null
  failure_message?: string | null
  fraud_details?: {
    stripe_report?: string
    user_report?: string
  } | null
  invoice?: string | null
  livemode: boolean
  metadata: Metadata
  on_behalf_of?: string | null
  outcome?: ChargeOutcome | null
  paid: boolean
  payment_intent?: string | null
  payment_method?: string | null
  payment_method_details?: PaymentMethodDetails | null
  receipt_email?: string | null
  receipt_number?: string | null
  receipt_url?: string | null
  refunded: boolean
  refunds?: ListResponse<Refund>
  review?: string | null
  shipping?: Shipping | null
  source?: object | null
  source_transfer?: string | null
  statement_descriptor?: string | null
  statement_descriptor_suffix?: string | null
  status: 'failed' | 'pending' | 'succeeded'
  transfer?: string | null
  transfer_data?: {
    amount?: number | null
    destination: string
  } | null
  transfer_group?: string | null
}

/**
 * Charge outcome details
 */
export interface ChargeOutcome {
  network_status?: string | null
  reason?: string | null
  risk_level?: string
  risk_score?: number
  rule?: string | { action: string; id: string; predicate: string }
  seller_message?: string | null
  type: string
}

/**
 * Billing details for a charge
 */
export interface BillingDetails {
  address?: Address | null
  email?: string | null
  name?: string | null
  phone?: string | null
}

/**
 * Payment method details on a charge
 */
export interface PaymentMethodDetails {
  card?: {
    brand?: string | null
    checks?: {
      address_line1_check?: string | null
      address_postal_code_check?: string | null
      cvc_check?: string | null
    } | null
    country?: string | null
    exp_month?: number
    exp_year?: number
    fingerprint?: string | null
    funding?: string | null
    installments?: object | null
    last4?: string | null
    network?: string | null
    three_d_secure?: object | null
    wallet?: object | null
  }
  type: string
  [key: string]: unknown
}

/**
 * Parameters for creating a charge (legacy - use PaymentIntents)
 */
export interface ChargeCreateParams {
  amount: number
  currency: string
  customer?: string
  description?: string
  metadata?: Metadata
  receipt_email?: string
  shipping?: Shipping
  source?: string
  statement_descriptor?: string
  statement_descriptor_suffix?: string
  capture?: boolean
  on_behalf_of?: string
  transfer_data?: { amount?: number; destination: string }
  transfer_group?: string
}

/**
 * Parameters for updating a charge
 */
export interface ChargeUpdateParams {
  customer?: string
  description?: string
  metadata?: Metadata | ''
  receipt_email?: string
  shipping?: Shipping
  fraud_details?: { user_report: 'fraudulent' | 'safe' }
  transfer_group?: string
}

/**
 * Parameters for capturing a charge
 */
export interface ChargeCaptureParams {
  amount?: number
  application_fee_amount?: number
  receipt_email?: string
  statement_descriptor?: string
  statement_descriptor_suffix?: string
  transfer_data?: { amount?: number }
  transfer_group?: string
}

/**
 * Parameters for listing charges
 */
export interface ChargeListParams extends ListParams {
  customer?: string
  created?: RangeQueryParam
  payment_intent?: string
  transfer_group?: string
}

// =============================================================================
// Refund Types
// =============================================================================

/**
 * Stripe Refund object
 */
export interface Refund {
  id: string
  object: 'refund'
  amount: number
  balance_transaction?: string | null
  charge?: string | null
  created: number
  currency: string
  description?: string | null
  failure_balance_transaction?: string | null
  failure_reason?: string | null
  instructions_email?: string | null
  metadata: Metadata
  next_action?: {
    display_details?: {
      email_sent: { email_sent_at: number; email_sent_to: string }
      expires_at: number
    }
    type: string
  } | null
  payment_intent?: string | null
  reason?: RefundReason | null
  receipt_number?: string | null
  source_transfer_reversal?: string | null
  status?: 'canceled' | 'failed' | 'pending' | 'requires_action' | 'succeeded' | null
  transfer_reversal?: string | null
}

export type RefundReason = 'duplicate' | 'fraudulent' | 'requested_by_customer'

/**
 * Parameters for creating a refund
 */
export interface RefundCreateParams {
  charge?: string
  payment_intent?: string
  amount?: number
  currency?: string
  instructions_email?: string
  metadata?: Metadata
  origin?: 'customer_balance'
  reason?: RefundReason
  refund_application_fee?: boolean
  reverse_transfer?: boolean
}

/**
 * Parameters for updating a refund
 */
export interface RefundUpdateParams {
  metadata?: Metadata | ''
}

/**
 * Parameters for listing refunds
 */
export interface RefundListParams extends ListParams {
  charge?: string
  payment_intent?: string
  created?: RangeQueryParam
}

// =============================================================================
// Payment Method Types
// =============================================================================

/**
 * Stripe PaymentMethod object
 */
export interface PaymentMethod {
  id: string
  object: 'payment_method'
  billing_details: BillingDetails
  card?: {
    brand: string
    checks?: {
      address_line1_check?: string | null
      address_postal_code_check?: string | null
      cvc_check?: string | null
    } | null
    country?: string | null
    exp_month: number
    exp_year: number
    fingerprint?: string | null
    funding: string
    generated_from?: object | null
    last4: string
    networks?: {
      available: string[]
      preferred?: string | null
    } | null
    three_d_secure_usage?: { supported: boolean } | null
    wallet?: object | null
  }
  created: number
  customer?: string | null
  livemode: boolean
  metadata: Metadata
  type: string
  [key: string]: unknown
}

/**
 * Payment method data for creating inline
 */
export interface PaymentMethodData {
  type: string
  billing_details?: BillingDetails
  metadata?: Metadata
  card?: {
    cvc?: string
    exp_month?: number
    exp_year?: number
    number?: string
    token?: string
  }
  [key: string]: unknown
}

// =============================================================================
// Setup Intent Types
// =============================================================================

/**
 * Stripe SetupIntent object (for saving payment methods)
 */
export interface SetupIntent {
  id: string
  object: 'setup_intent'
  application?: string | null
  automatic_payment_methods?: { allow_redirects?: 'always' | 'never'; enabled: boolean } | null
  cancellation_reason?: 'abandoned' | 'duplicate' | 'requested_by_customer' | null
  client_secret?: string | null
  created: number
  customer?: string | null
  description?: string | null
  flow_directions?: Array<'inbound' | 'outbound'> | null
  last_setup_error?: PaymentError | null
  latest_attempt?: string | null
  livemode: boolean
  mandate?: string | null
  metadata: Metadata
  next_action?: object | null
  on_behalf_of?: string | null
  payment_method?: string | null
  payment_method_configuration_details?: { id: string; parent?: string | null } | null
  payment_method_options?: Record<string, unknown> | null
  payment_method_types: string[]
  single_use_mandate?: string | null
  status: 'canceled' | 'processing' | 'requires_action' | 'requires_confirmation' | 'requires_payment_method' | 'succeeded'
  usage: string
}

// =============================================================================
// Price Types
// =============================================================================

/**
 * Stripe Price object
 */
export interface Price {
  id: string
  object: 'price'
  active: boolean
  billing_scheme: 'per_unit' | 'tiered'
  created: number
  currency: string
  currency_options?: Record<string, object> | null
  custom_unit_amount?: { maximum?: number | null; minimum?: number | null; preset?: number | null } | null
  livemode: boolean
  lookup_key?: string | null
  metadata: Metadata
  nickname?: string | null
  product: string
  recurring?: {
    aggregate_usage?: 'last_during_period' | 'last_ever' | 'max' | 'sum' | null
    interval: 'day' | 'week' | 'month' | 'year'
    interval_count: number
    usage_type: 'licensed' | 'metered'
  } | null
  tax_behavior?: 'exclusive' | 'inclusive' | 'unspecified' | null
  tiers?: Array<{
    flat_amount?: number | null
    flat_amount_decimal?: string | null
    unit_amount?: number | null
    unit_amount_decimal?: string | null
    up_to?: number | null
  }> | null
  tiers_mode?: 'graduated' | 'volume' | null
  transform_quantity?: { divide_by: number; round: 'down' | 'up' } | null
  type: 'one_time' | 'recurring'
  unit_amount?: number | null
  unit_amount_decimal?: string | null
}

/**
 * Price data for inline creation
 */
export interface PriceData {
  currency: string
  product?: string
  product_data?: {
    name: string
    active?: boolean
    metadata?: Metadata
    statement_descriptor?: string
    tax_code?: string
    unit_label?: string
  }
  recurring?: {
    interval: 'day' | 'week' | 'month' | 'year'
    interval_count?: number
  }
  tax_behavior?: 'exclusive' | 'inclusive' | 'unspecified'
  unit_amount?: number
  unit_amount_decimal?: string
}

// =============================================================================
// Tax Rate Types
// =============================================================================

/**
 * Stripe TaxRate object
 */
export interface TaxRate {
  id: string
  object: 'tax_rate'
  active: boolean
  country?: string | null
  created: number
  description?: string | null
  display_name: string
  effective_percentage?: number | null
  inclusive: boolean
  jurisdiction?: string | null
  jurisdiction_level?: 'city' | 'country' | 'county' | 'district' | 'multiple' | 'state' | null
  livemode: boolean
  metadata: Metadata
  percentage: number
  state?: string | null
  tax_type?: 'amusement_tax' | 'communications_tax' | 'gst' | 'hst' | 'igst' | 'jct' | 'lease_tax' | 'pst' | 'qst' | 'rst' | 'sales_tax' | 'vat' | null
}

// =============================================================================
// Discount Types
// =============================================================================

/**
 * Stripe Discount object
 */
export interface Discount {
  id: string
  object: 'discount'
  checkout_session?: string | null
  coupon: Coupon
  customer?: string | null
  end?: number | null
  invoice?: string | null
  invoice_item?: string | null
  promotion_code?: string | null
  start: number
  subscription?: string | null
  subscription_item?: string | null
}

/**
 * Stripe Coupon object
 */
export interface Coupon {
  id: string
  object: 'coupon'
  amount_off?: number | null
  applies_to?: { products: string[] } | null
  created: number
  currency?: string | null
  currency_options?: Record<string, { amount_off: number }> | null
  duration: 'forever' | 'once' | 'repeating'
  duration_in_months?: number | null
  livemode: boolean
  max_redemptions?: number | null
  metadata: Metadata
  name?: string | null
  percent_off?: number | null
  redeem_by?: number | null
  times_redeemed: number
  valid: boolean
}

// =============================================================================
// Webhook Types
// =============================================================================

/**
 * Stripe webhook event
 */
export interface WebhookEvent {
  id: string
  object: 'event'
  account?: string
  api_version?: string | null
  created: number
  data: {
    object: unknown
    previous_attributes?: Record<string, unknown>
  }
  livemode: boolean
  pending_webhooks: number
  request?: {
    id?: string | null
    idempotency_key?: string | null
  } | null
  type: WebhookEventType
}

/**
 * Common webhook event types
 */
export type WebhookEventType =
  // Customer events
  | 'customer.created'
  | 'customer.updated'
  | 'customer.deleted'
  // Subscription events
  | 'customer.subscription.created'
  | 'customer.subscription.updated'
  | 'customer.subscription.deleted'
  | 'customer.subscription.paused'
  | 'customer.subscription.resumed'
  | 'customer.subscription.pending_update_applied'
  | 'customer.subscription.pending_update_expired'
  | 'customer.subscription.trial_will_end'
  // Payment Intent events
  | 'payment_intent.created'
  | 'payment_intent.succeeded'
  | 'payment_intent.canceled'
  | 'payment_intent.payment_failed'
  | 'payment_intent.processing'
  | 'payment_intent.requires_action'
  | 'payment_intent.amount_capturable_updated'
  // Charge events
  | 'charge.captured'
  | 'charge.expired'
  | 'charge.failed'
  | 'charge.pending'
  | 'charge.refunded'
  | 'charge.succeeded'
  | 'charge.updated'
  | 'charge.dispute.created'
  | 'charge.dispute.closed'
  | 'charge.dispute.funds_reinstated'
  | 'charge.dispute.funds_withdrawn'
  | 'charge.dispute.updated'
  | 'charge.refund.updated'
  // Invoice events
  | 'invoice.created'
  | 'invoice.finalized'
  | 'invoice.finalization_failed'
  | 'invoice.paid'
  | 'invoice.payment_action_required'
  | 'invoice.payment_failed'
  | 'invoice.payment_succeeded'
  | 'invoice.sent'
  | 'invoice.upcoming'
  | 'invoice.updated'
  | 'invoice.voided'
  | 'invoice.marked_uncollectible'
  // Checkout events
  | 'checkout.session.async_payment_failed'
  | 'checkout.session.async_payment_succeeded'
  | 'checkout.session.completed'
  | 'checkout.session.expired'
  // Generic string for other event types
  | string

// =============================================================================
// Error Types
// =============================================================================

/**
 * Stripe API error response
 */
export interface StripeError {
  type: 'api_error' | 'card_error' | 'idempotency_error' | 'invalid_request_error' | 'authentication_error' | 'rate_limit_error'
  message: string
  code?: string
  decline_code?: string
  doc_url?: string
  param?: string
  payment_intent?: PaymentIntent
  payment_method?: PaymentMethod
  charge?: string
  request_log_url?: string
}

/**
 * Stripe error response wrapper
 */
export interface StripeErrorResponse {
  error: StripeError
}

// =============================================================================
// Utility Types
// =============================================================================

/**
 * Range query parameters for filtering by date/number
 */
export interface RangeQueryParam {
  gt?: number
  gte?: number
  lt?: number
  lte?: number
}

/**
 * Expand parameter for including related objects
 */
export type Expand = string[]

/**
 * Request options that can be passed to any API call
 */
export interface RequestOptions {
  /** API key to use for this request */
  apiKey?: string
  /** Idempotency key for safely retrying requests */
  idempotencyKey?: string
  /** Stripe account ID for Connect requests */
  stripeAccount?: string
  /** API version override */
  apiVersion?: string
  /** Maximum network retries */
  maxNetworkRetries?: number
  /** Request timeout in ms */
  timeout?: number
}

// =============================================================================
// Invoice Types
// =============================================================================

/**
 * Stripe Invoice object
 */
export interface Invoice {
  id: string
  object: 'invoice'
  account_country?: string | null
  account_name?: string | null
  account_tax_ids?: string[] | null
  amount_due: number
  amount_paid: number
  amount_remaining: number
  amount_shipping: number
  application?: string | null
  application_fee_amount?: number | null
  attempt_count: number
  attempted: boolean
  auto_advance?: boolean
  automatic_tax?: {
    enabled: boolean
    liability?: { type: string; account?: string } | null
    status?: 'complete' | 'failed' | 'requires_location_inputs' | null
  }
  billing_reason?: InvoiceBillingReason | null
  charge?: string | null
  collection_method: 'charge_automatically' | 'send_invoice'
  created: number
  currency: string
  custom_fields?: Array<{ name: string; value: string }> | null
  customer?: string | null
  customer_address?: Address | null
  customer_email?: string | null
  customer_name?: string | null
  customer_phone?: string | null
  customer_shipping?: Shipping | null
  customer_tax_exempt?: 'none' | 'exempt' | 'reverse' | null
  default_payment_method?: string | null
  default_source?: string | null
  default_tax_rates?: TaxRate[]
  description?: string | null
  discount?: Discount | null
  discounts?: string[] | null
  due_date?: number | null
  effective_at?: number | null
  ending_balance?: number | null
  footer?: string | null
  from_invoice?: { action: string; invoice: string } | null
  hosted_invoice_url?: string | null
  invoice_pdf?: string | null
  last_finalization_error?: {
    code?: string
    message: string
    param?: string
    type: string
  } | null
  latest_revision?: string | null
  lines: ListResponse<InvoiceLineItem>
  livemode: boolean
  metadata: Metadata
  next_payment_attempt?: number | null
  number?: string | null
  on_behalf_of?: string | null
  paid: boolean
  paid_out_of_band: boolean
  payment_intent?: string | null
  payment_settings?: {
    default_mandate?: string | null
    payment_method_options?: Record<string, unknown> | null
    payment_method_types?: string[] | null
  }
  period_end: number
  period_start: number
  post_payment_credit_notes_amount: number
  pre_payment_credit_notes_amount: number
  quote?: string | null
  receipt_number?: string | null
  rendering?: {
    amount_tax_display?: string | null
    pdf?: { page_size?: 'a4' | 'auto' | 'letter' } | null
  } | null
  shipping_cost?: {
    amount_subtotal: number
    amount_tax: number
    amount_total: number
    shipping_rate?: string | null
  } | null
  shipping_details?: Shipping | null
  starting_balance: number
  statement_descriptor?: string | null
  status: InvoiceStatus | null
  status_transitions?: {
    finalized_at?: number | null
    marked_uncollectible_at?: number | null
    paid_at?: number | null
    voided_at?: number | null
  }
  subscription?: string | null
  subscription_details?: {
    metadata?: Metadata | null
  } | null
  subtotal: number
  subtotal_excluding_tax?: number | null
  tax?: number | null
  test_clock?: string | null
  total: number
  total_discount_amounts?: Array<{ amount: number; discount: string }> | null
  total_excluding_tax?: number | null
  total_tax_amounts?: Array<{
    amount: number
    inclusive: boolean
    tax_rate: string
  }> | null
  transfer_data?: { amount?: number | null; destination: string } | null
  webhooks_delivered_at?: number | null
}

export type InvoiceStatus = 'draft' | 'open' | 'paid' | 'uncollectible' | 'void'

export type InvoiceBillingReason =
  | 'automatic_pending_invoice_item_invoice'
  | 'manual'
  | 'quote_accept'
  | 'subscription'
  | 'subscription_create'
  | 'subscription_cycle'
  | 'subscription_threshold'
  | 'subscription_update'
  | 'upcoming'

/**
 * Invoice line item
 */
export interface InvoiceLineItem {
  id: string
  object: 'line_item'
  amount: number
  amount_excluding_tax?: number | null
  currency: string
  description?: string | null
  discount_amounts?: Array<{ amount: number; discount: string }> | null
  discountable: boolean
  discounts?: string[] | null
  invoice?: string | null
  livemode: boolean
  metadata: Metadata
  period: { end: number; start: number }
  plan?: object | null
  price?: Price | null
  proration: boolean
  proration_details?: {
    credited_items?: { invoice: string; invoice_line_items: string[] } | null
  } | null
  quantity?: number | null
  subscription?: string | null
  subscription_item?: string | null
  tax_amounts?: Array<{
    amount: number
    inclusive: boolean
    tax_rate: string
    taxability_reason?: string | null
    taxable_amount?: number | null
  }> | null
  tax_rates?: TaxRate[] | null
  type: 'invoiceitem' | 'subscription'
  unit_amount_excluding_tax?: string | null
}

/**
 * Parameters for creating an invoice
 */
export interface InvoiceCreateParams {
  customer?: string
  auto_advance?: boolean
  collection_method?: 'charge_automatically' | 'send_invoice'
  currency?: string
  description?: string
  due_date?: number
  footer?: string
  metadata?: Metadata
  on_behalf_of?: string
  payment_settings?: {
    default_mandate?: string
    payment_method_options?: Record<string, unknown>
    payment_method_types?: string[]
  }
  pending_invoice_items_behavior?: 'exclude' | 'include' | 'include_and_require'
  rendering?: {
    amount_tax_display?: 'exclude_tax' | 'include_inclusive_tax'
  }
  shipping_cost?: { shipping_rate?: string }
  shipping_details?: Shipping
  statement_descriptor?: string
  subscription?: string
}

/**
 * Parameters for updating an invoice
 */
export interface InvoiceUpdateParams {
  auto_advance?: boolean
  collection_method?: 'charge_automatically' | 'send_invoice'
  description?: string | ''
  due_date?: number
  footer?: string | ''
  metadata?: Metadata | ''
  on_behalf_of?: string | ''
  payment_settings?: {
    default_mandate?: string
    payment_method_options?: Record<string, unknown>
    payment_method_types?: string[]
  }
  rendering?: {
    amount_tax_display?: 'exclude_tax' | 'include_inclusive_tax'
  }
  shipping_cost?: { shipping_rate?: string } | ''
  shipping_details?: Shipping | ''
  statement_descriptor?: string | ''
}

/**
 * Parameters for listing invoices
 */
export interface InvoiceListParams extends ListParams {
  customer?: string
  subscription?: string
  status?: InvoiceStatus
  collection_method?: 'charge_automatically' | 'send_invoice'
  created?: RangeQueryParam
  due_date?: RangeQueryParam
}

/**
 * Parameters for paying an invoice
 */
export interface InvoicePayParams {
  forgive?: boolean
  mandate?: string
  off_session?: boolean
  paid_out_of_band?: boolean
  payment_method?: string
  source?: string
}

/**
 * Parameters for finalizing an invoice
 */
export interface InvoiceFinalizeParams {
  auto_advance?: boolean
}

// =============================================================================
// Checkout Session Types
// =============================================================================

/**
 * Stripe Checkout Session object
 */
export interface CheckoutSession {
  id: string
  object: 'checkout.session'
  after_expiration?: {
    recovery?: {
      allow_promotion_codes: boolean
      enabled: boolean
      expires_at?: number | null
      url?: string | null
    } | null
  } | null
  allow_promotion_codes?: boolean | null
  amount_subtotal?: number | null
  amount_total?: number | null
  automatic_tax?: {
    enabled: boolean
    liability?: { type: string; account?: string } | null
    status?: 'complete' | 'failed' | 'requires_location_inputs' | null
  }
  billing_address_collection?: 'auto' | 'required' | null
  cancel_url?: string | null
  client_reference_id?: string | null
  client_secret?: string | null
  consent?: {
    promotions?: 'opt_in' | 'opt_out' | null
    terms_of_service?: 'accepted' | null
  } | null
  consent_collection?: {
    payment_method_reuse_agreement?: { position: 'auto' | 'hidden' } | null
    promotions?: 'auto' | 'none' | null
    terms_of_service?: 'none' | 'required' | null
  } | null
  created: number
  currency?: string | null
  custom_fields?: Array<{
    key: string
    label: { custom?: string | null; type: 'custom' }
    numeric?: { maximum_length?: number | null; minimum_length?: number | null } | null
    optional: boolean
    text?: { maximum_length?: number | null; minimum_length?: number | null } | null
    type: 'dropdown' | 'numeric' | 'text'
  }>
  custom_text?: {
    after_submit?: { message: string } | null
    shipping_address?: { message: string } | null
    submit?: { message: string } | null
    terms_of_service_acceptance?: { message: string } | null
  } | null
  customer?: string | null
  customer_creation?: 'always' | 'if_required' | null
  customer_details?: {
    address?: Address | null
    email?: string | null
    name?: string | null
    phone?: string | null
    tax_exempt?: 'none' | 'exempt' | 'reverse' | null
    tax_ids?: Array<{ type: string; value: string }> | null
  } | null
  customer_email?: string | null
  expires_at: number
  invoice?: string | null
  invoice_creation?: {
    enabled: boolean
    invoice_data?: {
      account_tax_ids?: string[] | null
      custom_fields?: Array<{ name: string; value: string }> | null
      description?: string | null
      footer?: string | null
      metadata?: Metadata | null
      rendering_options?: { amount_tax_display?: string | null } | null
    } | null
  } | null
  line_items?: ListResponse<CheckoutSessionLineItem>
  livemode: boolean
  locale?: string | null
  metadata: Metadata
  mode: 'payment' | 'setup' | 'subscription'
  payment_intent?: string | null
  payment_link?: string | null
  payment_method_collection?: 'always' | 'if_required' | null
  payment_method_configuration_details?: { id: string; parent?: string | null } | null
  payment_method_options?: Record<string, unknown> | null
  payment_method_types?: string[]
  payment_status: 'no_payment_required' | 'paid' | 'unpaid'
  phone_number_collection?: { enabled: boolean } | null
  recovered_from?: string | null
  redirect_on_completion?: 'always' | 'if_required' | 'never' | null
  return_url?: string | null
  setup_intent?: string | null
  shipping_address_collection?: { allowed_countries: string[] } | null
  shipping_cost?: {
    amount_subtotal: number
    amount_tax: number
    amount_total: number
    shipping_rate?: string | null
  } | null
  shipping_details?: Shipping | null
  shipping_options?: Array<{
    shipping_amount: number
    shipping_rate: string
  }>
  status: 'complete' | 'expired' | 'open' | null
  submit_type?: 'auto' | 'book' | 'donate' | 'pay' | null
  subscription?: string | null
  success_url?: string | null
  total_details?: {
    amount_discount: number
    amount_shipping: number
    amount_tax: number
  } | null
  ui_mode?: 'embedded' | 'hosted' | null
  url?: string | null
}

/**
 * Checkout session line item
 */
export interface CheckoutSessionLineItem {
  id: string
  object: 'item'
  amount_discount: number
  amount_subtotal: number
  amount_tax: number
  amount_total: number
  currency: string
  description: string
  price?: Price | null
  quantity?: number | null
}

/**
 * Parameters for creating a checkout session
 */
export interface CheckoutSessionCreateParams {
  mode: 'payment' | 'setup' | 'subscription'
  cancel_url?: string
  success_url?: string
  return_url?: string
  client_reference_id?: string
  customer?: string
  customer_creation?: 'always' | 'if_required'
  customer_email?: string
  line_items?: Array<{
    price?: string
    price_data?: PriceData
    quantity?: number
    adjustable_quantity?: {
      enabled: boolean
      maximum?: number
      minimum?: number
    }
  }>
  metadata?: Metadata
  payment_method_types?: string[]
  payment_intent_data?: {
    application_fee_amount?: number
    capture_method?: 'automatic' | 'automatic_async' | 'manual'
    description?: string
    metadata?: Metadata
    on_behalf_of?: string
    receipt_email?: string
    setup_future_usage?: 'off_session' | 'on_session'
    shipping?: Shipping
    statement_descriptor?: string
    statement_descriptor_suffix?: string
    transfer_data?: { amount?: number; destination: string }
    transfer_group?: string
  }
  subscription_data?: {
    application_fee_percent?: number
    default_tax_rates?: string[]
    description?: string
    metadata?: Metadata
    on_behalf_of?: string
    transfer_data?: { amount_percent?: number; destination: string }
    trial_end?: number
    trial_period_days?: number
  }
  billing_address_collection?: 'auto' | 'required'
  shipping_address_collection?: { allowed_countries: string[] }
  shipping_options?: Array<{
    shipping_rate?: string
    shipping_rate_data?: {
      display_name: string
      type: 'fixed_amount'
      fixed_amount: { amount: number; currency: string }
      delivery_estimate?: {
        maximum?: { unit: 'business_day' | 'day' | 'hour' | 'month' | 'week'; value: number }
        minimum?: { unit: 'business_day' | 'day' | 'hour' | 'month' | 'week'; value: number }
      }
    }
  }>
  allow_promotion_codes?: boolean
  consent_collection?: {
    promotions?: 'auto' | 'none'
    terms_of_service?: 'none' | 'required'
  }
  custom_text?: {
    shipping_address?: { message: string }
    submit?: { message: string }
  }
  expires_at?: number
  locale?: string
  phone_number_collection?: { enabled: boolean }
  submit_type?: 'auto' | 'book' | 'donate' | 'pay'
  ui_mode?: 'embedded' | 'hosted'
}

/**
 * Parameters for listing checkout sessions
 */
export interface CheckoutSessionListParams extends ListParams {
  customer?: string
  customer_details?: { email: string }
  payment_intent?: string
  payment_link?: string
  subscription?: string
  status?: 'complete' | 'expired' | 'open'
  created?: RangeQueryParam
}

// =============================================================================
// Connect Types - Accounts
// =============================================================================

/**
 * Stripe Connect Account object
 */
export interface Account {
  id: string
  object: 'account'
  business_profile?: {
    annual_revenue?: { amount?: number | null; currency?: string | null; fiscal_year_end?: string | null } | null
    estimated_worker_count?: number | null
    mcc?: string | null
    monthly_estimated_revenue?: { amount: number; currency: string } | null
    name?: string | null
    product_description?: string | null
    support_address?: Address | null
    support_email?: string | null
    support_phone?: string | null
    support_url?: string | null
    url?: string | null
  } | null
  business_type?: 'company' | 'government_entity' | 'individual' | 'non_profit' | null
  capabilities?: {
    card_payments?: 'active' | 'inactive' | 'pending'
    transfers?: 'active' | 'inactive' | 'pending'
    [key: string]: 'active' | 'inactive' | 'pending' | undefined
  }
  charges_enabled: boolean
  company?: AccountCompany | null
  controller?: {
    fees?: { payer: 'account' | 'application' }
    losses?: { payments: 'application' | 'stripe' }
    requirement_collection?: 'application' | 'stripe'
    stripe_dashboard?: { type: 'express' | 'full' | 'none' }
    type?: 'account' | 'application'
  } | null
  country?: string
  created?: number
  default_currency?: string
  details_submitted: boolean
  email?: string | null
  external_accounts?: ListResponse<BankAccount | Card>
  future_requirements?: AccountRequirements | null
  individual?: AccountIndividual | null
  metadata: Metadata
  payouts_enabled: boolean
  requirements?: AccountRequirements | null
  settings?: {
    bacs_debit_payments?: { display_name?: string | null; service_user_number?: string | null }
    branding?: {
      icon?: string | null
      logo?: string | null
      primary_color?: string | null
      secondary_color?: string | null
    }
    card_issuing?: { tos_acceptance?: { date?: number | null; ip?: string | null } }
    card_payments?: {
      decline_on?: { avs_failure?: boolean; cvc_failure?: boolean }
      statement_descriptor_prefix?: string | null
      statement_descriptor_prefix_kana?: string | null
      statement_descriptor_prefix_kanji?: string | null
    }
    dashboard?: { display_name?: string | null; timezone?: string | null }
    payments?: {
      statement_descriptor?: string | null
      statement_descriptor_kana?: string | null
      statement_descriptor_kanji?: string | null
    }
    payouts?: {
      debit_negative_balances?: boolean
      schedule?: { delay_days?: number | 'minimum'; interval?: 'daily' | 'manual' | 'monthly' | 'weekly'; monthly_anchor?: number; weekly_anchor?: string }
      statement_descriptor?: string | null
    }
    sepa_debit_payments?: { creditor_id?: string }
    treasury?: { tos_acceptance?: { date?: number | null; ip?: string | null } }
  } | null
  tos_acceptance?: {
    date?: number | null
    ip?: string | null
    service_agreement?: string | null
    user_agent?: string | null
  } | null
  type?: 'custom' | 'express' | 'standard'
}

export interface AccountCompany {
  address?: Address | null
  address_kana?: Address | null
  address_kanji?: Address | null
  directors_provided?: boolean
  executives_provided?: boolean
  export_license_id?: string
  export_purpose_code?: string
  name?: string | null
  name_kana?: string | null
  name_kanji?: string | null
  owners_provided?: boolean
  ownership_declaration?: { date?: number | null; ip?: string | null; user_agent?: string | null } | null
  phone?: string | null
  structure?: string | null
  tax_id_provided?: boolean
  tax_id_registrar?: string
  vat_id_provided?: boolean
  verification?: {
    document?: { back?: string | null; details?: string | null; details_code?: string | null; front?: string | null }
  } | null
}

export interface AccountIndividual {
  address?: Address | null
  dob?: { day?: number | null; month?: number | null; year?: number | null } | null
  email?: string | null
  first_name?: string | null
  first_name_kana?: string | null
  first_name_kanji?: string | null
  full_name_aliases?: string[]
  gender?: string | null
  id_number_provided?: boolean
  id_number_secondary_provided?: boolean
  last_name?: string | null
  last_name_kana?: string | null
  last_name_kanji?: string | null
  maiden_name?: string | null
  metadata?: Metadata
  nationality?: string | null
  phone?: string | null
  political_exposure?: 'existing' | 'none' | null
  registered_address?: Address | null
  relationship?: {
    director?: boolean | null
    executive?: boolean | null
    owner?: boolean | null
    percent_ownership?: number | null
    representative?: boolean | null
    title?: string | null
  } | null
  ssn_last_4_provided?: boolean
  verification?: {
    additional_document?: { back?: string | null; details?: string | null; details_code?: string | null; front?: string | null }
    details?: string | null
    details_code?: string | null
    document?: { back?: string | null; details?: string | null; details_code?: string | null; front?: string | null }
    status?: string | null
  } | null
}

export interface AccountRequirements {
  alternatives?: Array<{ alternative_fields_due: string[]; original_fields_due: string[] }> | null
  current_deadline?: number | null
  currently_due?: string[] | null
  disabled_reason?: string | null
  errors?: Array<{ code: string; reason: string; requirement: string }> | null
  eventually_due?: string[] | null
  past_due?: string[] | null
  pending_verification?: string[] | null
}

export interface BankAccount {
  id: string
  object: 'bank_account'
  account?: string
  account_holder_name?: string | null
  account_holder_type?: 'company' | 'individual' | null
  account_type?: string | null
  available_payout_methods?: Array<'instant' | 'standard'> | null
  bank_name?: string | null
  country: string
  currency: string
  default_for_currency?: boolean
  fingerprint?: string | null
  future_requirements?: AccountRequirements | null
  last4: string
  metadata?: Metadata
  requirements?: AccountRequirements | null
  routing_number?: string | null
  status: string
}

export interface Card {
  id: string
  object: 'card'
  account?: string | null
  address_city?: string | null
  address_country?: string | null
  address_line1?: string | null
  address_line1_check?: string | null
  address_line2?: string | null
  address_state?: string | null
  address_zip?: string | null
  address_zip_check?: string | null
  available_payout_methods?: Array<'instant' | 'standard'> | null
  brand: string
  country?: string | null
  currency?: string | null
  customer?: string | null
  cvc_check?: string | null
  default_for_currency?: boolean | null
  dynamic_last4?: string | null
  exp_month: number
  exp_year: number
  fingerprint?: string | null
  funding: string
  last4: string
  metadata: Metadata
  name?: string | null
  status?: string | null
  tokenization_method?: string | null
}

/**
 * Parameters for creating a Connect account
 */
export interface AccountCreateParams {
  type?: 'custom' | 'express' | 'standard'
  country?: string
  email?: string
  capabilities?: {
    card_payments?: { requested?: boolean }
    transfers?: { requested?: boolean }
    [key: string]: { requested?: boolean } | undefined
  }
  business_type?: 'company' | 'government_entity' | 'individual' | 'non_profit'
  business_profile?: {
    mcc?: string
    name?: string
    product_description?: string
    support_email?: string
    support_phone?: string
    support_url?: string
    url?: string
  }
  company?: {
    address?: Address
    name?: string
    phone?: string
    tax_id?: string
    vat_id?: string
  }
  individual?: {
    address?: Address
    dob?: { day: number; month: number; year: number }
    email?: string
    first_name?: string
    last_name?: string
    phone?: string
    ssn_last_4?: string
  }
  metadata?: Metadata
  tos_acceptance?: {
    date?: number
    ip?: string
    service_agreement?: string
    user_agent?: string
  }
  default_currency?: string
  external_account?: string | {
    object: 'bank_account'
    country: string
    currency: string
    account_number: string
    routing_number?: string
    account_holder_name?: string
    account_holder_type?: 'company' | 'individual'
  }
  settings?: {
    branding?: { icon?: string; logo?: string; primary_color?: string; secondary_color?: string }
    card_payments?: { decline_on?: { avs_failure?: boolean; cvc_failure?: boolean }; statement_descriptor_prefix?: string }
    payments?: { statement_descriptor?: string }
    payouts?: { debit_negative_balances?: boolean; schedule?: { delay_days?: number | 'minimum'; interval?: 'daily' | 'manual' | 'monthly' | 'weekly' } }
  }
}

/**
 * Parameters for updating a Connect account
 */
export interface AccountUpdateParams {
  business_profile?: AccountCreateParams['business_profile']
  business_type?: AccountCreateParams['business_type']
  capabilities?: AccountCreateParams['capabilities']
  company?: AccountCreateParams['company']
  default_currency?: string
  email?: string
  external_account?: string | AccountCreateParams['external_account']
  individual?: AccountCreateParams['individual']
  metadata?: Metadata | ''
  settings?: AccountCreateParams['settings']
  tos_acceptance?: AccountCreateParams['tos_acceptance']
}

/**
 * Parameters for listing Connect accounts
 */
export interface AccountListParams extends ListParams {
  created?: RangeQueryParam
}

// =============================================================================
// Connect Types - Transfers
// =============================================================================

/**
 * Stripe Transfer object
 */
export interface Transfer {
  id: string
  object: 'transfer'
  amount: number
  amount_reversed: number
  balance_transaction?: string | null
  created: number
  currency: string
  description?: string | null
  destination?: string | null
  destination_payment?: string | null
  livemode: boolean
  metadata: Metadata
  reversals: ListResponse<TransferReversal>
  reversed: boolean
  source_transaction?: string | null
  source_type?: 'bank_account' | 'card' | 'fpx' | null
  transfer_group?: string | null
}

/**
 * Transfer reversal object
 */
export interface TransferReversal {
  id: string
  object: 'transfer_reversal'
  amount: number
  balance_transaction?: string | null
  created: number
  currency: string
  destination_payment_refund?: string | null
  metadata: Metadata
  source_refund?: string | null
  transfer: string
}

/**
 * Parameters for creating a transfer
 */
export interface TransferCreateParams {
  amount: number
  currency: string
  destination: string
  description?: string
  metadata?: Metadata
  source_transaction?: string
  source_type?: 'bank_account' | 'card' | 'fpx'
  transfer_group?: string
}

/**
 * Parameters for updating a transfer
 */
export interface TransferUpdateParams {
  description?: string | ''
  metadata?: Metadata | ''
}

/**
 * Parameters for listing transfers
 */
export interface TransferListParams extends ListParams {
  destination?: string
  transfer_group?: string
  created?: RangeQueryParam
}

/**
 * Parameters for creating a transfer reversal
 */
export interface TransferReversalCreateParams {
  amount?: number
  description?: string
  metadata?: Metadata
  refund_application_fee?: boolean
}

// =============================================================================
// Connect Types - Payouts
// =============================================================================

/**
 * Stripe Payout object
 */
export interface Payout {
  id: string
  object: 'payout'
  amount: number
  arrival_date: number
  automatic: boolean
  balance_transaction?: string | null
  created: number
  currency: string
  description?: string | null
  destination?: string | BankAccount | Card | null
  failure_balance_transaction?: string | null
  failure_code?: string | null
  failure_message?: string | null
  livemode: boolean
  metadata: Metadata
  method: 'instant' | 'standard'
  original_payout?: string | null
  reconciliation_status: 'completed' | 'in_progress' | 'not_applicable'
  reversed_by?: string | null
  source_type: 'bank_account' | 'card' | 'fpx'
  statement_descriptor?: string | null
  status: 'canceled' | 'failed' | 'in_transit' | 'paid' | 'pending'
  type: 'bank_account' | 'card'
}

/**
 * Parameters for creating a payout
 */
export interface PayoutCreateParams {
  amount: number
  currency: string
  description?: string
  destination?: string
  metadata?: Metadata
  method?: 'instant' | 'standard'
  source_type?: 'bank_account' | 'card' | 'fpx'
  statement_descriptor?: string
}

/**
 * Parameters for updating a payout
 */
export interface PayoutUpdateParams {
  metadata?: Metadata | ''
}

/**
 * Parameters for listing payouts
 */
export interface PayoutListParams extends ListParams {
  arrival_date?: RangeQueryParam
  created?: RangeQueryParam
  destination?: string
  status?: 'canceled' | 'failed' | 'in_transit' | 'paid' | 'pending'
}
