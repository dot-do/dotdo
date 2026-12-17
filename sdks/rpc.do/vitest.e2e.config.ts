// The test creates its own Miniflare instance from Node.
import { defineConfig } from 'vitest/config'
import config from './vitest.config'

export default defineConfig({
  ...config,
  test: { ...config.test, include: ['tests/e2e.test.ts'], testTimeout: 30000, hookTimeout: 30000 },
})
