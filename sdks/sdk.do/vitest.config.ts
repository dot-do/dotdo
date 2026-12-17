import { defineConfig } from 'vitest/config'
import { workspaceAliases } from '../../vitest.aliases'

export default defineConfig({
  resolve: { alias: workspaceAliases },
  test: {
    globals: true,
    include: ['tests/**/*.test.ts'],
    testTimeout: 10_000,
  },
})
