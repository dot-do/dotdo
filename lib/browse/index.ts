/**
 * Browse Library - Provider Abstraction for Browser Automation
 *
 * Abstracts Stagehand usage across Cloudflare Browser Rendering and Browserbase.
 * Provides a unified interface for AI-powered browser automation.
 *
 * @example
 * ```typescript
 * // Cloudflare Browser Rendering
 * const session = await Browse.init({
 *   provider: 'cloudflare',
 *   env: { BROWSER: env.BROWSER },
 * })
 *
 * // Browserbase with live view
 * const session = await Browse.init({
 *   provider: 'browserbase',
 *   env: {
 *     BROWSERBASE_API_KEY: env.BROWSERBASE_API_KEY,
 *     BROWSERBASE_PROJECT_ID: env.BROWSERBASE_PROJECT_ID,
 *   },
 *   liveView: true,
 * })
 *
 * await session.goto('https://example.com')
 * await session.act('Click the login button')
 * const data = await session.extract('Get the user profile')
 * await session.close()
 * ```
 */

// Re-export all types from the shared types module
export type {
  BrowseInitConfig,
  ActResult,
  ObserveAction,
  ObserveResult,
  ScreenshotOptions,
  BrowseSession,
  BrowseProvider,
} from './types'

import type { BrowseInitConfig, BrowseSession, BrowseProvider } from './types'

// ============================================================================
// Provider Implementations
// ============================================================================

import { CloudflareBrowseProvider } from './cloudflare'
import { BrowserbaseBrowseProvider } from './browserbase'

// ============================================================================
// Browse Factory
// ============================================================================

/**
 * Browse - Factory for creating browser automation sessions
 *
 * Abstracts browser automation across Cloudflare and Browserbase providers,
 * wrapping Stagehand for AI-powered interactions.
 */
export const Browse = {
  /**
   * Initialize a browser session with the specified provider
   */
  async init(config: BrowseInitConfig): Promise<BrowseSession> {
    const provider = config.provider ?? 'cloudflare'

    // Validate provider
    if (provider !== 'cloudflare' && provider !== 'browserbase') {
      throw new Error(`Invalid provider: ${provider}. Must be 'cloudflare' or 'browserbase'.`)
    }

    // Select and initialize provider
    const providerImpl: BrowseProvider =
      provider === 'cloudflare'
        ? new CloudflareBrowseProvider()
        : new BrowserbaseBrowseProvider()

    return providerImpl.init(config)
  },
}
