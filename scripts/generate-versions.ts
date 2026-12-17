#!/usr/bin/env node
/** Write the package inventory with Node 22.13+ via node scripts/generate-versions.ts. */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
// Let pnpm interpret workspace patterns, exclusions and quoted YAML.
const projects: { path: string }[] = JSON.parse(execFileSync(
  'pnpm', ['--recursive', 'list', '--depth', '-1', '--json'], { cwd: root, encoding: 'utf8' }
))

const packages = projects.filter(project => project.path !== root).map(({ path }) => {
  const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
  if (!pkg.name) throw new Error('Missing package name in ' + path)
  return {
    name: String(pkg.name),
    version: pkg.version,
    description: pkg.description,
    private: pkg.private === true,
    main: pkg.main,
    types: pkg.types,
    repository: typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url,
    homepage: pkg.homepage,
    license: pkg.license,
    dependencies: Object.keys(pkg.dependencies ?? {}).length,
    devDependencies: Object.keys(pkg.devDependencies ?? {}).length,
  }
}).sort((a, b) => a.name.localeCompare(b.name))

if (!packages.length) throw new Error('No workspace packages found')

function row(fields: unknown[]) {
  return fields.map(field => String(field ?? '').replace(/[\t\r\n]/g, ' ')).join('\t')
}

const lines = [row(Object.keys(packages[0])), ...packages.map(pkg => row(Object.values(pkg)))]
writeFileSync(join(root, 'versions.tsv'), lines.join('\n') + '\n')
const privateCount = packages.filter(pkg => pkg.private).length
console.log(`Wrote ${packages.length} packages to versions.tsv (${packages.length - privateCount} public, ${privateCount} private)`)
console.table(packages, ['name', 'version', 'dependencies', 'devDependencies', 'private'])
