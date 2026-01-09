import { describe, it, expect } from 'vitest'
import {
  dotdoPlugin,
  type DotdoPluginConfig,
} from '../../src/plugin'
import type { Config } from 'payload'

describe('Plugin Configuration', () => {
  describe('dotdoPlugin', () => {
    it('should be a valid Payload plugin function', () => {
      const plugin = dotdoPlugin({})
      expect(typeof plugin).toBe('function')
    })

    it('should accept configuration options', () => {
      const plugin = dotdoPlugin({
        namespace: 'https://example.do',
        syncEndpoint: true,
        workflowEndpoint: true,
      })
      expect(typeof plugin).toBe('function')
    })

    it('should merge with existing Payload config', () => {
      const plugin = dotdoPlugin({})
      const config = {
        collections: [{ slug: 'posts', fields: [] }],
      } as Config
      const result = plugin(config)
      expect(result.collections).toContainEqual(
        expect.objectContaining({ slug: 'posts' })
      )
    })

    it('should add dotdo endpoints when enabled', () => {
      const plugin = dotdoPlugin({ syncEndpoint: true })
      const config = { endpoints: [] } as Config
      const result = plugin(config)
      expect(result.endpoints).toContainEqual(
        expect.objectContaining({ path: '/dotdo/sync' })
      )
    })

    it('should add workflow endpoint when enabled', () => {
      const plugin = dotdoPlugin({ workflowEndpoint: true })
      const config = { endpoints: [] } as Config
      const result = plugin(config)
      expect(result.endpoints).toContainEqual(
        expect.objectContaining({ path: '/dotdo/workflow' })
      )
    })

    it('should not add endpoints when disabled', () => {
      const plugin = dotdoPlugin({
        syncEndpoint: false,
        workflowEndpoint: false,
      })
      const config = { endpoints: [] } as Config
      const result = plugin(config)
      expect(result.endpoints).toHaveLength(0)
    })
  })

  describe('DotdoPluginConfig', () => {
    it('should define namespace option', () => {
      // Type test for config shape
      const config: DotdoPluginConfig = {
        namespace: 'https://example.do',
      }
      expect(config.namespace).toBe('https://example.do')
    })

    it('should define endpoint toggle options', () => {
      // syncEndpoint, workflowEndpoint booleans
      const config: DotdoPluginConfig = {
        syncEndpoint: true,
        workflowEndpoint: false,
      }
      expect(config.syncEndpoint).toBe(true)
      expect(config.workflowEndpoint).toBe(false)
    })

    it('should define hook options', () => {
      // onSync, onWorkflow callbacks
      const onSyncMock = () => {}
      const onWorkflowMock = () => {}
      const config: DotdoPluginConfig = {
        onSync: onSyncMock,
        onWorkflow: onWorkflowMock,
      }
      expect(config.onSync).toBe(onSyncMock)
      expect(config.onWorkflow).toBe(onWorkflowMock)
    })
  })

  describe('config validation', () => {
    it('should throw on invalid namespace URL', () => {
      expect(() => dotdoPlugin({ namespace: 'not-a-url' })).toThrow()
    })

    it('should accept valid namespace URLs', () => {
      expect(() =>
        dotdoPlugin({ namespace: 'https://example.do' })
      ).not.toThrow()
      expect(() =>
        dotdoPlugin({ namespace: 'http://localhost:3000' })
      ).not.toThrow()
    })

    it('should use sensible defaults', () => {
      const plugin = dotdoPlugin({})
      const config = { collections: [], endpoints: [] } as Config
      const result = plugin(config)

      // Verify default: endpoints disabled by default
      expect(result.endpoints).toHaveLength(0)

      // Verify default: collections preserved (empty)
      expect(result.collections).toHaveLength(0)
    })
  })
})
