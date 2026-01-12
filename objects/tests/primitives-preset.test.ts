/**
 * DOWithPrimitives Preset Tests
 *
 * Tests for the pre-composed DO class that includes all extended primitives:
 * - $.fs: Filesystem operations
 * - $.git: Git version control
 * - $.bash: Shell execution
 * - $.npm: Package management
 *
 * TDD Phase: RED
 * These tests verify the DOWithPrimitives preset implementation.
 * Some tests are expected to fail until the full implementation is complete.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DO } from '../DO'
import { DOWithPrimitives, DOWithAllPrimitives } from '../presets/primitives'
import type { BashResult } from '../../lib/mixins/bash'

// Mock DurableObjectState with functional storage
const createMockState = () => {
  // In-memory storage map that persists data within a test
  const storageMap = new Map<string, unknown>()

  return {
    id: { toString: () => 'test-id-123' } as DurableObjectId,
    storage: {
      get: vi.fn((key: string) => Promise.resolve(storageMap.get(key))),
      put: vi.fn((key: string, value: unknown) => {
        storageMap.set(key, value)
        return Promise.resolve()
      }),
      delete: vi.fn((key: string) => {
        storageMap.delete(key)
        return Promise.resolve(true)
      }),
      list: vi.fn(({ prefix }: { prefix?: string } = {}) => {
        const result = new Map<string, unknown>()
        for (const [key, value] of storageMap) {
          if (!prefix || key.startsWith(prefix)) {
            result.set(key, value)
          }
        }
        return Promise.resolve(result)
      }),
      sql: {
        exec: vi.fn().mockReturnValue({ results: [] }),
        raw: vi.fn().mockReturnValue([]),
      },
    },
    blockConcurrencyWhile: vi.fn(async (fn: () => unknown) => fn()),
    waitUntil: vi.fn(),
    // Expose storage map for direct manipulation if needed in tests
    _storageMap: storageMap,
  }
}

// Mock environment
const createMockEnv = () => ({
  R2_BUCKET: {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    list: vi.fn().mockResolvedValue({ objects: [] }),
  },
})

describe('DOWithPrimitives Preset', () => {
  let mockState: ReturnType<typeof createMockState>
  let mockEnv: ReturnType<typeof createMockEnv>

  beforeEach(() => {
    mockState = createMockState()
    mockEnv = createMockEnv()
  })

  describe('Import Path (dotdo/primitives)', () => {
    it('package.json should export dotdo/primitives path', async () => {
      // Test the package.json exports configuration directly
      // This verifies the export path exists without dynamic import
      // NOTE: Dynamic import test (import('dotdo/primitives')) cannot be used
      // because Vite analyzes imports at build time even when skipped
      const fs = await import('node:fs/promises')
      const path = await import('node:path')
      const pkgPath = path.resolve(__dirname, '../../package.json')
      const pkgContent = await fs.readFile(pkgPath, 'utf-8')
      const pkg = JSON.parse(pkgContent)

      // RED: This should fail until package.json is updated
      expect(pkg.exports).toBeDefined()
      expect(pkg.exports['./primitives']).toBeDefined()
      expect(pkg.exports['./primitives'].default).toContain('primitives')
    })

    it('primitives export should point to correct file', async () => {
      // Verify the export path points to a valid file
      const fs = await import('node:fs/promises')
      const path = await import('node:path')

      const pkgPath = path.resolve(__dirname, '../../package.json')
      const pkgContent = await fs.readFile(pkgPath, 'utf-8')
      const pkg = JSON.parse(pkgContent)

      // RED: This test verifies the export target file exists
      const primitivesExport = pkg.exports?.['./primitives']
      expect(primitivesExport).toBeDefined()

      // Check if the file exists (accounting for dist or source)
      const exportPath = primitivesExport?.default || primitivesExport
      expect(exportPath).toBeDefined()
    })
  })

  describe('Class Structure', () => {
    it('should export DOWithPrimitives class', () => {
      expect(DOWithPrimitives).toBeDefined()
      expect(typeof DOWithPrimitives).toBe('function')
    })

    it('should export DOWithAllPrimitives alias', () => {
      expect(DOWithAllPrimitives).toBeDefined()
      expect(DOWithAllPrimitives).toBe(DOWithPrimitives)
    })

    it('should extend DO base class', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(instance).toBeInstanceOf(DO)
    })

    it('should have static $type', () => {
      expect(DOWithPrimitives.$type).toBe('DOWithPrimitives')
    })

    it('should have static capabilities array', () => {
      expect(DOWithPrimitives.capabilities).toContain('fs')
      expect(DOWithPrimitives.capabilities).toContain('git')
      expect(DOWithPrimitives.capabilities).toContain('bash')
      expect(DOWithPrimitives.capabilities).toContain('npm')
    })

    it('has all four capabilities via hasCapability()', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(instance.hasCapability('fs')).toBe(true)
      expect(instance.hasCapability('git')).toBe(true)
      expect(instance.hasCapability('bash')).toBe(true)
      expect(instance.hasCapability('npm')).toBe(true)
    })

    it('returns false for unknown capabilities', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(instance.hasCapability('unknown')).toBe(false)
      expect(instance.hasCapability('browser')).toBe(false)
    })
  })

  describe('Workflow Context ($)', () => {
    it('should have $.fs capability', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(instance.$.fs).toBeDefined()
    })

    it('should have $.git capability', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(instance.$.git).toBeDefined()
    })

    it('should have $.bash capability', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(instance.$.bash).toBeDefined()
    })

    it('should have $.npm capability', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(instance.$.npm).toBeDefined()
    })

    it('should have all base $ properties', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      // Base $ properties from DO - check they're accessible via proxy
      expect(instance.$.send).toBeDefined()
      expect(instance.$.try).toBeDefined()
      expect(instance.$.do).toBeDefined()
      expect(instance.$.on).toBeDefined()
      expect(instance.$.every).toBeDefined()
    })
  })

  describe('Filesystem Operations', () => {
    it('should provide $.fs.read()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.fs.read).toBe('function')
    })

    it('should provide $.fs.write()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.fs.write).toBe('function')
    })

    it('should provide $.fs.exists()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.fs.exists).toBe('function')
    })

    it('should provide $.fs.list()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.fs.list).toBe('function')
    })

    it('should provide $.fs.delete()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.fs.delete).toBe('function')
    })

    it('should provide $.fs.mkdir()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.fs.mkdir).toBe('function')
    })
  })

  describe('Git Operations', () => {
    it('should provide $.git.status()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.git.status).toBe('function')
    })

    it('should provide $.git.add()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.git.add).toBe('function')
    })

    it('should provide $.git.commit()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.git.commit).toBe('function')
    })

    it('should provide $.git.configure()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.git.configure).toBe('function')
    })

    it('should provide $.git.sync()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.git.sync).toBe('function')
    })
  })

  describe('Bash Operations', () => {
    it('should provide $.bash.exec()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.bash.exec).toBe('function')
    })

    it('should provide $.bash template literal', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      // $.bash should be callable as a template literal
      expect(typeof instance.$.bash).toBe('function')
    })

    it('should provide $.bash.analyze()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.bash.analyze).toBe('function')
    })

    it('should provide $.bash.isDangerous()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.bash.isDangerous).toBe('function')
    })
  })

  describe('NPM Operations', () => {
    it('should provide $.npm.resolve()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.npm.resolve).toBe('function')
    })

    it('should provide $.npm.install()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.npm.install).toBe('function')
    })

    it('should provide $.npm.list()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.npm.list).toBe('function')
    })

    it('should provide $.npm.lockfile()', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      expect(typeof instance.$.npm.lockfile).toBe('function')
    })
  })

  describe('Extensibility', () => {
    it('should be extendable for custom DOs', () => {
      class MyBusinessDO extends DOWithPrimitives {
        static readonly $type = 'MyBusinessDO'

        async processFiles(): Promise<string[]> {
          const files = await this.$.fs.list('/')
          return files.map((f) => f.name)
        }
      }

      const instance = new MyBusinessDO(mockState as any, mockEnv)
      expect(instance).toBeInstanceOf(DOWithPrimitives)
      expect(instance).toBeInstanceOf(DO)
      expect(typeof instance.processFiles).toBe('function')
    })

    it('should preserve capabilities when extended', () => {
      class MyBusinessDO extends DOWithPrimitives {
        static readonly $type = 'MyBusinessDO'
      }

      const instance = new MyBusinessDO(mockState as any, mockEnv)
      // Check capabilities are accessible (proxy properties don't enumerate)
      expect(instance.$.fs).toBeDefined()
      expect(instance.$.git).toBeDefined()
      expect(instance.$.bash).toBeDefined()
      expect(instance.$.npm).toBeDefined()
    })

    it('should allow method overrides', () => {
      class MyBusinessDO extends DOWithPrimitives {
        static readonly $type = 'MyBusinessDO'
        customProperty = 'custom'

        async fetch(request: Request): Promise<Response> {
          if (request.url.endsWith('/custom')) {
            return new Response(this.customProperty)
          }
          return super.fetch(request)
        }
      }

      const instance = new MyBusinessDO(mockState as any, mockEnv)
      expect(instance.customProperty).toBe('custom')
    })
  })

  describe('Integration', () => {
    it('should allow git operations on fs-written files', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)

      // Configure git
      instance.$.git.configure({
        repo: 'test/repo',
        branch: 'main',
      })

      // Verify both capabilities are accessible
      expect(typeof instance.$.fs.write).toBe('function')
      expect(typeof instance.$.git.add).toBe('function')
    })

    it('should allow bash to interact with fs', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)

      // Both capabilities should be available
      expect(typeof instance.$.fs.read).toBe('function')
      expect(typeof instance.$.bash.exec).toBe('function')
    })

    it('should allow npm to use bash for scripts', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)

      // Both capabilities should be available
      expect(typeof instance.$.npm.run).toBe('function')
      expect(typeof instance.$.bash.exec).toBe('function')
    })
  })

  describe('Type Safety', () => {
    it('should have proper TypeScript types for $', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)

      // These should compile without errors
      const fs = instance.$.fs
      const git = instance.$.git
      const bash = instance.$.bash
      const npm = instance.$.npm

      expect(fs).toBeDefined()
      expect(git).toBeDefined()
      expect(bash).toBeDefined()
      expect(npm).toBeDefined()
    })

    it('TypeScript types are correct for return values', () => {
      // This test ensures type inference works correctly
      // The class should compile without TypeScript errors
      class MySite extends DOWithPrimitives {
        static readonly $type = 'MySite'

        async test() {
          // These should all type-check without errors
          const content: string = await this.$.fs.read('/file.txt')
          const sha: string = await this.$.git.commit('msg')
          const result: BashResult = await this.$.bash`echo hi`
          const version: string = await this.$.npm.resolve('lodash', '^4')

          return { content, sha, result, version }
        }
      }

      // Verify the class can be instantiated
      const instance = new MySite(mockState as any, mockEnv)
      expect(instance).toBeInstanceOf(DOWithPrimitives)
      expect(typeof instance.test).toBe('function')
    })
  })

  describe('DOFull Lifecycle Methods', () => {
    it('extends DOFull with fork method', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      // From DOFull - fork creates a new DO with copied state
      expect(instance.fork).toBeDefined()
      expect(typeof instance.fork).toBe('function')
    })

    it('extends DOFull with clone method', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      // From DOFull - clone copies to another namespace
      expect(instance.clone).toBeDefined()
      expect(typeof instance.clone).toBe('function')
    })

    it('extends DOFull with compact method', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      // From DOFull - compact compresses version history
      expect(instance.compact).toBeDefined()
      expect(typeof instance.compact).toBe('function')
    })

    it('extends DOFull with branch method', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      // From DOFull - branch creates feature branches
      expect(instance.branch).toBeDefined()
      expect(typeof instance.branch).toBe('function')
    })

    it('has all lifecycle methods from DOFull', () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)
      // Verify all DOFull lifecycle methods are present
      expect(typeof instance.fork).toBe('function')
      expect(typeof instance.clone).toBe('function')
      expect(typeof instance.compact).toBe('function')
      expect(typeof instance.branch).toBe('function')
    })
  })

  describe('Full Workflow End-to-End', () => {
    it('full workflow works end-to-end', async () => {
      // RED: This test verifies all primitives work together in a realistic scenario
      // It should fail until all integrations are properly wired
      class MySite extends DOWithPrimitives {
        static readonly $type = 'MySite'

        async build() {
          // Write package.json
          await this.$.fs.write(
            '/package.json',
            JSON.stringify({
              name: 'my-site',
              scripts: { build: 'echo built' },
            })
          )

          // Install dependencies
          await this.$.npm.install('is-odd', '3.0.1')

          // Run build
          const result = await this.$.bash`echo "Building..."`

          // Commit
          await this.$.git.init()
          await this.$.git.add('.')
          const commitResult = await this.$.git.commit('feat: initial')

          return { sha: commitResult.hash, stdout: result.stdout }
        }
      }

      const site = new MySite(mockState as any, mockEnv)
      const { sha, stdout } = await site.build()

      // Verify git commit produces valid SHA
      expect(sha).toMatch(/^[a-f0-9]{40}$/)
      // Verify bash output contains our message
      expect(stdout).toContain('Building')
    })

    it('can chain fs -> git operations', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)

      // Write a file
      await instance.$.fs.write('/README.md', '# My Project')

      // Initialize git and stage
      await instance.$.git.init()
      await instance.$.git.add('.')
      const result = await instance.$.git.commit('docs: add readme')

      // Verify commit was created - result is GitCommitResult { hash: string }
      expect(result).toBeDefined()
      expect(result.hash).toBeDefined()
      expect(typeof result.hash).toBe('string')
    })

    it('can chain fs -> npm operations', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)

      // Write package.json
      await instance.$.fs.write(
        '/package.json',
        JSON.stringify({
          name: 'test-pkg',
          dependencies: {},
        })
      )

      // Install a package
      await instance.$.npm.install('is-odd', '3.0.1')

      // Verify lockfile is created
      const lockfile = await instance.$.npm.lockfile()
      expect(lockfile).toBeDefined()
    })

    it('can chain bash -> fs operations', async () => {
      const instance = new DOWithPrimitives(mockState as any, mockEnv)

      // Run bash command that creates output
      const result = await instance.$.bash`echo "test content"`

      // Write the output to fs
      await instance.$.fs.write('/output.txt', result.stdout)

      // Read it back
      const content = await instance.$.fs.read('/output.txt')
      expect(content).toContain('test content')
    })
  })
})
