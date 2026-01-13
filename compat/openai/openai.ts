/**
 * @dotdo/openai - OpenAI API Compatibility Layer
 *
 * Drop-in replacement for the official OpenAI SDK with edge compatibility.
 *
 * @example
 * ```typescript
 * import OpenAI from '@dotdo/openai'
 *
 * const client = new OpenAI({ apiKey: 'sk-xxx' })
 *
 * // Chat completions
 * const completion = await client.chat.completions.create({
 *   model: 'gpt-4',
 *   messages: [{ role: 'user', content: 'Hello' }],
 * })
 *
 * // Embeddings
 * const embedding = await client.embeddings.create({
 *   model: 'text-embedding-ada-002',
 *   input: 'Hello world',
 * })
 *
 * // Streaming
 * const stream = await client.chat.completions.create({
 *   model: 'gpt-4',
 *   messages: [{ role: 'user', content: 'Hello' }],
 *   stream: true,
 * })
 * for await (const chunk of stream) {
 *   console.log(chunk.choices[0]?.delta?.content)
 * }
 * ```
 *
 * @module @dotdo/openai
 */

import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateParams,
  CreateEmbeddingResponse,
  EmbeddingCreateParams,
  ImageCreateParams,
  ImageEditParams,
  ImageVariationParams,
  ImagesResponse,
  Model,
  ModelListResponse,
  ModelDeleteResponse,
  OpenAIAPIError,
  OpenAIErrorResponse,
  RequestOptions,
} from './types'
import {
  createRetryHandler,
  parseRetryAfter,
  type RetryHandler,
  type RetryConfig,
  type CircuitBreakerConfig,
} from '../core/retry'
import { fromOpenAIError, type CompatError } from '../core/errors'

// =============================================================================
// Configuration
// =============================================================================

const DEFAULT_BASE_URL = 'https://api.openai.com'
const DEFAULT_TIMEOUT = 600000 // 10 minutes (OpenAI's default for completions)
const MAX_RETRIES = 2

/**
 * OpenAI-specific retry configuration
 */
export interface OpenAIRetryConfig {
  /** Maximum number of retry attempts (default: 2) */
  maxRetries?: number
  /** Initial delay in milliseconds (default: 1000) */
  initialDelay?: number
  /** Maximum delay cap in milliseconds (default: 32000) */
  maxDelay?: number
  /** Backoff multiplier (default: 2) */
  multiplier?: number
  /** Jitter factor 0-1 (default: 0.25) */
  jitter?: number
  /** Circuit breaker configuration */
  circuitBreaker?: CircuitBreakerConfig
}

/**
 * OpenAI client configuration
 */
export interface OpenAIConfig {
  /** OpenAI API key (required) */
  apiKey: string
  /** Organization ID for API requests */
  organization?: string
  /** Base URL for API requests (default: https://api.openai.com) */
  baseURL?: string
  /** Request timeout in milliseconds (default: 600000) */
  timeout?: number
  /** Maximum number of retries (default: 2) */
  maxRetries?: number
  /** Custom fetch implementation */
  fetch?: typeof fetch
  /** Default headers to include in all requests */
  defaultHeaders?: Record<string, string>
  /** Retry configuration using centralized retry handler */
  retry?: OpenAIRetryConfig
}

// =============================================================================
// OpenAI Error
// =============================================================================

/**
 * OpenAI API Error
 *
 * Enhanced with unified CompatError properties for cross-SDK consistency.
 * Preserves all original OpenAI error properties for backward compatibility.
 *
 * @example Unified error handling
 * ```typescript
 * import { isCompatError } from '@dotdo/compat/core'
 *
 * try {
 *   await openai.chat.completions.create({ model: 'gpt-4', messages: [] })
 * } catch (error) {
 *   if (isCompatError(error)) {
 *     console.log(error.sdk)        // 'openai'
 *     console.log(error.retryable)  // true for rate limits
 *   }
 *   // Original OpenAI properties still available
 *   if (error instanceof OpenAIError) {
 *     console.log(error.type)       // 'rate_limit_error'
 *     console.log(error.code)       // 'rate_limit_exceeded'
 *   }
 * }
 * ```
 */
export class OpenAIError extends Error {
  /** HTTP status code */
  status: number
  /** OpenAI error code */
  code?: string
  /** OpenAI error type */
  type: string
  /** Parameter that caused the error */
  param?: string
  /** Request ID for debugging */
  requestId?: string

  // CompatError-compatible properties for unified error handling
  /** SDK identifier for cross-SDK error handling */
  readonly sdk: string = 'openai'
  /** Normalized error code (SCREAMING_SNAKE_CASE) */
  readonly compatCode: string
  /** HTTP status code (alias for consistency with CompatError) */
  readonly statusCode: number
  /** Whether this error is safe to retry */
  readonly retryable: boolean

  constructor(error: OpenAIAPIError, status: number, requestId?: string) {
    super(error.message)
    this.name = 'OpenAIError'
    this.status = status
    this.statusCode = status
    this.code = error.code ?? undefined
    this.type = error.type
    this.param = error.param ?? undefined
    this.requestId = requestId

    // Generate normalized CompatError properties
    const compatError = fromOpenAIError(error, status, requestId)
    this.compatCode = compatError.code
    this.retryable = compatError.retryable
  }

  /**
   * Convert to a normalized CompatError instance
   */
  toCompatError(): CompatError {
    return fromOpenAIError(
      { message: this.message, type: this.type, code: this.code ?? null, param: this.param ?? null },
      this.status,
      this.requestId
    )
  }

  /**
   * Serialize to JSON with both OpenAI and compat properties
   */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      status: this.status,
      code: this.code,
      type: this.type,
      param: this.param,
      requestId: this.requestId,
      // Compat properties
      sdk: this.sdk,
      compatCode: this.compatCode,
      retryable: this.retryable,
    }
  }
}

// =============================================================================
// Stream Wrapper
// =============================================================================

/**
 * Async iterable wrapper for SSE streams
 */
export class Stream<T> implements AsyncIterable<T> {
  private reader: ReadableStreamDefaultReader<Uint8Array>
  private decoder: TextDecoder
  private buffer: string = ''

  constructor(response: Response) {
    if (!response.body) {
      throw new Error('Response body is null')
    }
    this.reader = response.body.getReader()
    this.decoder = new TextDecoder()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    try {
      while (true) {
        const { done, value } = await this.reader.read()

        if (done) {
          // Process any remaining buffer
          if (this.buffer.trim()) {
            const parsed = this.parseSSELine(this.buffer)
            if (parsed !== null) {
              yield parsed
            }
          }
          break
        }

        this.buffer += this.decoder.decode(value, { stream: true })

        // Process complete lines
        const lines = this.buffer.split('\n')
        this.buffer = lines.pop() ?? ''

        for (const line of lines) {
          const parsed = this.parseSSELine(line)
          if (parsed !== null) {
            yield parsed
          }
        }
      }
    } finally {
      this.reader.releaseLock()
    }
  }

  private parseSSELine(line: string): T | null {
    const trimmed = line.trim()

    // Skip empty lines and comments
    if (!trimmed || trimmed.startsWith(':')) {
      return null
    }

    // Check for data prefix
    if (!trimmed.startsWith('data:')) {
      return null
    }

    const data = trimmed.slice(5).trim()

    // Check for stream end
    if (data === '[DONE]') {
      return null
    }

    try {
      return JSON.parse(data) as T
    } catch {
      return null
    }
  }
}

// =============================================================================
// Resources
// =============================================================================

/**
 * Base class for OpenAI API resources
 */
abstract class OpenAIResource {
  protected client: OpenAI

  constructor(client: OpenAI) {
    this.client = client
  }
}

/**
 * Chat completions resource
 */
class Completions extends OpenAIResource {
  /**
   * Create a chat completion
   */
  async create(
    params: ChatCompletionCreateParams & { stream?: false },
    options?: RequestOptions
  ): Promise<ChatCompletion>
  async create(
    params: ChatCompletionCreateParams & { stream: true },
    options?: RequestOptions
  ): Promise<Stream<ChatCompletionChunk>>
  async create(
    params: ChatCompletionCreateParams,
    options?: RequestOptions
  ): Promise<ChatCompletion | Stream<ChatCompletionChunk>>
  async create(
    params: ChatCompletionCreateParams,
    options?: RequestOptions
  ): Promise<ChatCompletion | Stream<ChatCompletionChunk>> {
    if (params.stream) {
      return this.client._requestStream<ChatCompletionChunk>(
        '/v1/chat/completions',
        params,
        options
      )
    }
    return this.client._request<ChatCompletion>(
      '/v1/chat/completions',
      params,
      options
    )
  }
}

/**
 * Chat resource namespace
 */
class Chat extends OpenAIResource {
  readonly completions: Completions

  constructor(client: OpenAI) {
    super(client)
    this.completions = new Completions(client)
  }
}

/**
 * Embeddings resource
 */
class Embeddings extends OpenAIResource {
  /**
   * Create embeddings for text input
   */
  async create(
    params: EmbeddingCreateParams,
    options?: RequestOptions
  ): Promise<CreateEmbeddingResponse> {
    return this.client._request<CreateEmbeddingResponse>(
      '/v1/embeddings',
      params,
      options
    )
  }
}

/**
 * Images resource for DALL-E image generation
 */
class Images extends OpenAIResource {
  /**
   * Generate images from a text prompt
   */
  async generate(
    params: ImageCreateParams,
    options?: RequestOptions
  ): Promise<ImagesResponse> {
    return this.client._request<ImagesResponse>(
      '/v1/images/generations',
      params,
      options
    )
  }

  /**
   * Edit an existing image with a text prompt
   */
  async edit(
    params: ImageEditParams,
    options?: RequestOptions
  ): Promise<ImagesResponse> {
    return this.client._requestMultipart<ImagesResponse>(
      '/v1/images/edits',
      this.buildFormData(params),
      options
    )
  }

  /**
   * Create variations of an existing image
   */
  async createVariation(
    params: ImageVariationParams,
    options?: RequestOptions
  ): Promise<ImagesResponse> {
    return this.client._requestMultipart<ImagesResponse>(
      '/v1/images/variations',
      this.buildFormData(params),
      options
    )
  }

  /**
   * Build FormData for multipart requests
   */
  private buildFormData(params: ImageEditParams | ImageVariationParams): FormData {
    const formData = new FormData()

    // Add image file
    formData.append('image', params.image)

    // Add prompt if it's an edit request
    if ('prompt' in params && params.prompt) {
      formData.append('prompt', params.prompt)
    }

    // Add mask if present (edit only)
    if ('mask' in params && params.mask) {
      formData.append('mask', params.mask)
    }

    // Add optional parameters
    if (params.model) formData.append('model', params.model)
    if (params.n !== undefined) formData.append('n', String(params.n))
    if (params.size) formData.append('size', params.size)
    if (params.response_format) formData.append('response_format', params.response_format)
    if (params.user) formData.append('user', params.user)

    return formData
  }
}

/**
 * Models resource for listing and managing models
 */
class Models extends OpenAIResource {
  /**
   * List all available models
   */
  async list(options?: RequestOptions): Promise<ModelListResponse> {
    return this.client._requestGet<ModelListResponse>('/v1/models', options)
  }

  /**
   * Retrieve a specific model by ID
   */
  async retrieve(model: string, options?: RequestOptions): Promise<Model> {
    return this.client._requestGet<Model>(`/v1/models/${model}`, options)
  }

  /**
   * Delete a fine-tuned model
   */
  async del(model: string, options?: RequestOptions): Promise<ModelDeleteResponse> {
    return this.client._requestDelete<ModelDeleteResponse>(`/v1/models/${model}`, options)
  }
}

// =============================================================================
// OpenAI Client
// =============================================================================

/**
 * OpenAI API client
 */
export class OpenAI {
  private apiKey: string
  private organization?: string
  private baseURL: string
  private timeout: number
  private maxRetries: number
  private _fetch: typeof fetch
  private defaultHeaders: Record<string, string>

  /** Retry handler for centralized retry logic */
  readonly _retryHandler: RetryHandler

  // Resources
  readonly chat: Chat
  readonly embeddings: Embeddings
  readonly images: Images
  readonly models: Models

  constructor(config: OpenAIConfig) {
    if (!config.apiKey) {
      throw new Error('OpenAI API key is required')
    }

    this.apiKey = config.apiKey
    this.organization = config.organization
    this.baseURL = (config.baseURL ?? DEFAULT_BASE_URL).replace(/\/$/, '')
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT
    this.maxRetries = config.retry?.maxRetries ?? config.maxRetries ?? MAX_RETRIES
    this._fetch = config.fetch ?? globalThis.fetch.bind(globalThis)
    this.defaultHeaders = config.defaultHeaders ?? {}

    // Initialize centralized retry handler
    this._retryHandler = createRetryHandler({
      maxRetries: this.maxRetries,
      initialDelay: config.retry?.initialDelay ?? 1000,
      maxDelay: config.retry?.maxDelay ?? 32000,
      multiplier: config.retry?.multiplier ?? 2,
      jitter: config.retry?.jitter ?? 0.25,
      timeoutBudget: this.timeout,
      circuitBreaker: config.retry?.circuitBreaker,
    })

    // Initialize resources
    this.chat = new Chat(this)
    this.embeddings = new Embeddings(this)
    this.images = new Images(this)
    this.models = new Models(this)
  }

  /**
   * Make a JSON API request
   * @internal
   */
  async _request<T>(
    path: string,
    body: object,
    options?: RequestOptions
  ): Promise<T> {
    const url = `${this.baseURL}${path}`
    const headers = this.buildHeaders(options?.headers)

    return this._retryHandler.execute(async () => {
      const controller = new AbortController()
      const timeoutId = setTimeout(
        () => controller.abort(),
        options?.timeout ?? this.timeout
      )

      try {
        const response = await this._fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: options?.signal ?? controller.signal,
        })

        const requestId = response.headers.get('x-request-id') ?? undefined

        if (!response.ok) {
          const errorData = (await response.json()) as OpenAIErrorResponse

          // Don't retry client errors (4xx except 429)
          if (response.status >= 400 && response.status < 500 && response.status !== 429) {
            throw new OpenAIError(errorData.error, response.status, requestId)
          }

          // For retryable errors, throw with status for retry handler
          const error = new OpenAIError(errorData.error, response.status, requestId)
          throw error
        }

        return (await response.json()) as T
      } catch (error) {
        // Don't retry abort errors
        if (error instanceof Error && error.name === 'AbortError') {
          throw new OpenAIError(
            { type: 'api_error', message: 'Request timed out' },
            408
          )
        }
        throw error
      } finally {
        clearTimeout(timeoutId)
      }
    })
  }

  /**
   * Make a streaming API request
   * @internal
   */
  async _requestStream<T>(
    path: string,
    body: object,
    options?: RequestOptions
  ): Promise<Stream<T>> {
    const url = `${this.baseURL}${path}`
    const headers = this.buildHeaders(options?.headers)

    const controller = new AbortController()
    const timeoutId = setTimeout(
      () => controller.abort(),
      options?.timeout ?? this.timeout
    )

    try {
      const response = await this._fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options?.signal ?? controller.signal,
      })

      const requestId = response.headers.get('x-request-id') ?? undefined

      if (!response.ok) {
        const errorData = (await response.json()) as OpenAIErrorResponse
        throw new OpenAIError(errorData.error, response.status, requestId)
      }

      return new Stream<T>(response)
    } finally {
      clearTimeout(timeoutId)
    }
  }

  /**
   * Make a GET API request
   * @internal
   */
  async _requestGet<T>(
    path: string,
    options?: RequestOptions
  ): Promise<T> {
    const url = `${this.baseURL}${path}`
    const headers = this.buildHeaders(options?.headers)

    return this._retryHandler.execute(async () => {
      const controller = new AbortController()
      const timeoutId = setTimeout(
        () => controller.abort(),
        options?.timeout ?? this.timeout
      )

      try {
        const response = await this._fetch(url, {
          method: 'GET',
          headers,
          signal: options?.signal ?? controller.signal,
        })

        const requestId = response.headers.get('x-request-id') ?? undefined

        if (!response.ok) {
          const errorData = (await response.json()) as OpenAIErrorResponse

          // Don't retry client errors (4xx except 429)
          if (response.status >= 400 && response.status < 500 && response.status !== 429) {
            throw new OpenAIError(errorData.error, response.status, requestId)
          }

          throw new OpenAIError(errorData.error, response.status, requestId)
        }

        return (await response.json()) as T
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new OpenAIError(
            { type: 'api_error', message: 'Request timed out' },
            408
          )
        }
        throw error
      } finally {
        clearTimeout(timeoutId)
      }
    })
  }

  /**
   * Make a DELETE API request
   * @internal
   */
  async _requestDelete<T>(
    path: string,
    options?: RequestOptions
  ): Promise<T> {
    const url = `${this.baseURL}${path}`
    const headers = this.buildHeaders(options?.headers)

    return this._retryHandler.execute(async () => {
      const controller = new AbortController()
      const timeoutId = setTimeout(
        () => controller.abort(),
        options?.timeout ?? this.timeout
      )

      try {
        const response = await this._fetch(url, {
          method: 'DELETE',
          headers,
          signal: options?.signal ?? controller.signal,
        })

        const requestId = response.headers.get('x-request-id') ?? undefined

        if (!response.ok) {
          const errorData = (await response.json()) as OpenAIErrorResponse

          // Don't retry client errors (4xx except 429)
          if (response.status >= 400 && response.status < 500 && response.status !== 429) {
            throw new OpenAIError(errorData.error, response.status, requestId)
          }

          throw new OpenAIError(errorData.error, response.status, requestId)
        }

        return (await response.json()) as T
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new OpenAIError(
            { type: 'api_error', message: 'Request timed out' },
            408
          )
        }
        throw error
      } finally {
        clearTimeout(timeoutId)
      }
    })
  }

  /**
   * Make a multipart form data API request
   * @internal
   */
  async _requestMultipart<T>(
    path: string,
    formData: FormData,
    options?: RequestOptions
  ): Promise<T> {
    const url = `${this.baseURL}${path}`
    // Don't set Content-Type for FormData - browser/runtime will set it with boundary
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      ...this.defaultHeaders,
      ...options?.headers,
    }

    if (this.organization) {
      headers['OpenAI-Organization'] = this.organization
    }

    return this._retryHandler.execute(async () => {
      const controller = new AbortController()
      const timeoutId = setTimeout(
        () => controller.abort(),
        options?.timeout ?? this.timeout
      )

      try {
        const response = await this._fetch(url, {
          method: 'POST',
          headers,
          body: formData,
          signal: options?.signal ?? controller.signal,
        })

        const requestId = response.headers.get('x-request-id') ?? undefined

        if (!response.ok) {
          const errorData = (await response.json()) as OpenAIErrorResponse

          // Don't retry client errors (4xx except 429)
          if (response.status >= 400 && response.status < 500 && response.status !== 429) {
            throw new OpenAIError(errorData.error, response.status, requestId)
          }

          throw new OpenAIError(errorData.error, response.status, requestId)
        }

        return (await response.json()) as T
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new OpenAIError(
            { type: 'api_error', message: 'Request timed out' },
            408
          )
        }
        throw error
      } finally {
        clearTimeout(timeoutId)
      }
    })
  }

  /**
   * Build request headers
   */
  private buildHeaders(customHeaders?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
      ...this.defaultHeaders,
      ...customHeaders,
    }

    if (this.organization) {
      headers['OpenAI-Organization'] = this.organization
    }

    return headers
  }
}

export default OpenAI
