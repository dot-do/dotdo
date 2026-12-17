#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { registry } from './registry.ts'
import { parseArgs, print, printError } from './types.ts'
import { initCommand } from './commands/init.ts'
import { schemaCommand } from './commands/schema.ts'
import { typesCommand } from './commands/types.ts'
import { importCommand } from './commands/import.ts'
import { generateCommand } from './commands/generate.ts'
import { statsCommand } from './commands/stats.ts'
import { doctorCommand } from './commands/doctor.ts'

// =============================================================================
// Register Built-in Commands
// =============================================================================

registry.register({
  name: 'init',
  description: 'Initialize a .db directory',
  usage: 'db init [directory]',
  category: 'Database',
  execute: initCommand
})

registry.register({
  name: 'schema',
  description: 'Show/validate schema from .db/index.ts',
  usage: 'db schema [show|validate]',
  category: 'Database',
  execute: schemaCommand
})

registry.register({
  name: 'types',
  description: 'List all entity types in schema',
  usage: 'db types [--json]',
  category: 'Database',
  aliases: ['ls'],
  execute: typesCommand
})

registry.register({
  name: 'import',
  description: 'Preview JSON/NDJSON/CSV/TSV data',
  usage: 'db import <type> <file> --dry-run [--format json|ndjson|csv|tsv]',
  category: 'Data',
  execute: importCommand
})

registry.register({
  name: 'generate',
  description: 'Generate TypeScript types from schema',
  usage: 'db generate [--output path]',
  category: 'Development',
  aliases: ['gen'],
  execute: generateCommand
})

registry.register({
  name: 'stats',
  description: 'Show database statistics',
  usage: 'db stats [type]',
  category: 'Database',
  execute: statsCommand
})

registry.register({
  name: 'doctor',
  description: 'Validate schema and data integrity',
  usage: 'db doctor',
  category: 'Database',
  execute: doctorCommand
})

// =============================================================================
// Constants
// =============================================================================

const VERSION = '0.1.0'

function showHelp() {
  print(`@dotdo/db CLI v${VERSION}`)
  for (const [category, commands] of registry.byCategory()) {
    print(`\n${category}`)
    for (const command of commands) print(`  ${command.usage}  ${command.description}`)
  }
}

// =============================================================================
// Re-exports
// =============================================================================

export { parseArgs, print, printError, printSuccess } from './types.ts'
export type { ParsedArgs } from './types.ts'
export { registry } from './registry.ts'
export type { Command, CommandRegistry } from './registry.ts'
export { getContext, resetContext } from './db-context.ts'
export type { DBConfig, DBContext, SchemaInfo } from './db-context.ts'

// =============================================================================
// Main Entry Point
// =============================================================================

/**
 * Main CLI entry point
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  try {
    const parsed = parseArgs(argv)

    if (parsed.options.version) {
      print(`db v${VERSION}`)
      return 0
    }
    if (parsed.options.help || !parsed.command || parsed.command === 'help') {
      showHelp()
      return 0
    }

    // Look up command in registry
    const command = registry.get(parsed.command)
    if (!command) {
      printError(`Unknown command: ${parsed.command}`)
      print('\nRun "db --help" for usage.')
      return 1
    }

    // Execute the command
    return await command.execute(parsed)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    printError(message)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
