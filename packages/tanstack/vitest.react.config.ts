import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/react/**/*.test.tsx'],
    exclude: ['node_modules', 'dist'],
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/react/setup.ts'],
    // Use real timers for testing-library's waitFor
    fakeTimers: {
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      // Needed for testing-library/react to work with fake timers
      advanceTimers: true,
    },
  },
  resolve: {
    alias: {
      '@dotdo/tanstack': './src/index.ts',
    },
  },
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'react',
  },
})
