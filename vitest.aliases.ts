import { resolve } from 'node:path'
import { compilerOptions } from './tsconfig.base.json'

// Vite matches the first prefix, so subpaths must precede their parent package.
// TypeScript wildcards and the optional ClickHouse submodule are not test aliases.
export const workspaceAliases = Object.fromEntries(
  Object.entries(compilerOptions.paths)
    .filter(([name]) => !name.includes('*') && name !== '@dotdo/clickhouse')
    .sort(([a], [b]) => b.length - a.length)
    .map(([name, [source]]) => [name, resolve(__dirname, source)])
)
