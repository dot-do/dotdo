/**
 * Type declarations for optional dependencies and internal packages
 *
 * These packages are either:
 * - Optional - dynamically imported at runtime for AI providers
 * - Internal - workspace packages not yet published
 *
 * These declarations prevent TypeScript errors while allowing the
 * dynamic imports to work at runtime.
 */

declare module '@dotdo/path-utils' {
  export function resolvePath(base: string, ...paths: string[]): string
  export function normalizePath(path: string): string
  export function normalize(path: string): string
  export function isAbsolutePath(path: string): boolean
  export function dirname(path: string): string
  export function basename(path: string, ext?: string): string
  export function extname(path: string): string
  export function join(...paths: string[]): string
  export function relative(from: string, to: string): string
}

declare module '@anthropic-ai/sdk' {
  interface TextBlock {
    type: 'text'
    text: string
  }

  interface MessageResponse {
    content: TextBlock[]
  }

  interface MessageCreateParams {
    model: string
    max_tokens: number
    system: string
    messages: Array<{ role: string; content: string }>
    temperature?: number
  }

  interface Messages {
    create(params: MessageCreateParams): Promise<MessageResponse>
  }

  export interface AnthropicOptions {
    apiKey: string
  }

  export default class Anthropic {
    messages: Messages
    constructor(options: AnthropicOptions)
  }
}

declare module 'ai' {
  interface LanguageModelTextPart {
    type: 'text'
    text: string
  }

  interface LanguageModelToolCallPart {
    type: 'tool-call'
    toolCallId: string
    toolName: string
    args: Record<string, unknown>
  }

  type LanguageModelResponsePart = LanguageModelTextPart | LanguageModelToolCallPart

  export interface GenerateTextResult {
    text: string
    toolCalls?: Array<{
      toolCallId: string
      toolName: string
      args: Record<string, unknown>
    }>
    usage?: {
      promptTokens: number
      completionTokens: number
    }
  }

  export interface StreamTextResult {
    textStream: AsyncIterable<string>
  }

  export interface CoreMessage {
    role: 'user' | 'assistant' | 'system' | 'tool'
    content: string | LanguageModelResponsePart[]
  }

  export interface LanguageModel {
    doGenerate: (options: unknown) => Promise<GenerateTextResult>
    doStream: (options: unknown) => AsyncIterable<unknown>
  }

  export function generateText(options: {
    model: LanguageModel
    prompt?: string
    messages?: CoreMessage[]
    system?: string
    maxTokens?: number
    temperature?: number
    tools?: Record<string, unknown>
  }): Promise<GenerateTextResult>

  export function streamText(options: {
    model: LanguageModel
    prompt?: string
    messages?: CoreMessage[]
    system?: string
    maxTokens?: number
    temperature?: number
    tools?: Record<string, unknown>
  }): StreamTextResult

  interface ToolDefinition {
    description: string
    parameters: Record<string, unknown>
    execute?: (args: unknown) => Promise<unknown>
  }

  export function tool(definition: ToolDefinition): ToolDefinition
}

declare module 'openai' {
  interface ChatCompletionMessage {
    content: string | null
  }

  interface ChatCompletionChoice {
    message?: ChatCompletionMessage
  }

  interface ChatCompletion {
    choices: ChatCompletionChoice[]
  }

  interface ChatCompletionCreateParams {
    model: string
    max_tokens: number
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
    temperature?: number
  }

  interface Completions {
    create(params: ChatCompletionCreateParams): Promise<ChatCompletion>
  }

  interface Chat {
    completions: Completions
  }

  export interface OpenAIOptions {
    apiKey: string
  }

  export default class OpenAI {
    chat: Chat
    constructor(options: OpenAIOptions)
  }
}
