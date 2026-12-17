import { defineConfig } from 'vitest/config'
import { workspaceAliases } from '../vitest.aliases'

// The app's .tsx component tests use its separate React and jsdom configuration.
export default defineConfig({
  resolve: { alias: workspaceAliases },
  test: { name: 'app-node', root: __dirname, include: ['tests/**/*.test.ts'] },
})
