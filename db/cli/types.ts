import { parseArgs as parse } from 'node:util'

/**
 * Parsed command-line arguments
 */
export interface ParsedArgs {
  /** Primary command */
  command: string | undefined
  /** Positional arguments after the command */
  args: string[]
  /** Named options (--flag value or -f value) */
  options: Record<string, string | boolean>
  /** Raw argument string */
  raw: string[]
}

export function parseArgs(argv: string[]): ParsedArgs {
  const { positionals: [command, ...args], values } = parse({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      force: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      brief: { type: 'boolean' },
      json: { type: 'boolean' },
      table: { type: 'boolean' },
      format: { type: 'string', short: 'f' },
      output: { type: 'string', short: 'o' },
    },
  })
  return { command, args, options: values, raw: argv }
}

// =============================================================================
// Output Formatting
// =============================================================================

/** ANSI color codes for terminal output */
export const colors = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  bold: '\x1b[1m',
  dim: '\x1b[2m'
}

/**
 * Check if stdout supports colors
 */
export function supportsColor(): boolean {
  if (typeof process === 'undefined') return false
  if (process.env.NO_COLOR || process.env.TERM === 'dumb') return false
  if (process.env.FORCE_COLOR) return true
  return process.stdout?.isTTY ?? false
}

/**
 * Apply color if supported
 */
export function colorize(text: string, color: keyof typeof colors): string {
  if (!supportsColor()) return text
  return `${colors[color]}${text}${colors.reset}`
}

/**
 * Print to stdout
 */
export function print(message: string): void {
  console.log(message)
}

/**
 * Print error to stderr
 */
export function printError(message: string): void {
  console.error(colorize(`Error: ${message}`, 'red'))
}

/**
 * Print success message
 */
export function printSuccess(message: string): void {
  console.log(colorize(`✓ ${message}`, 'green'))
}

/**
 * Print warning message
 */
export function printWarning(message: string): void {
  console.log(colorize(`⚠ ${message}`, 'yellow'))
}

/**
 * Print JSON output
 */
export function printJson(data: unknown, pretty = true): void {
  if (pretty) {
    console.log(JSON.stringify(data, null, 2))
  } else {
    console.log(JSON.stringify(data))
  }
}

/**
 * Format a table for terminal output
 */
export function formatTable(
  rows: Record<string, unknown>[],
  columns?: string[]
): string {
  if (rows.length === 0) return 'No results'

  // Determine columns
  const cols = columns ?? Object.keys(rows[0])

  // Calculate column widths
  const widths = new Map<string, number>()
  for (const col of cols) {
    widths.set(col, col.length)
  }
  for (const row of rows) {
    for (const col of cols) {
      const value = String(row[col] ?? '')
      const current = widths.get(col) ?? 0
      widths.set(col, Math.max(current, value.length))
    }
  }

  // Build header
  const header = cols.map((col) => col.padEnd(widths.get(col)!)).join('  ')
  const separator = cols.map((col) => '-'.repeat(widths.get(col)!)).join('  ')

  // Build rows
  const lines = rows.map((row) =>
    cols.map((col) => String(row[col] ?? '').padEnd(widths.get(col)!)).join('  ')
  )

  return [header, separator, ...lines].join('\n')
}

/**
 * Print a table
 */
export function printTable(
  rows: Record<string, unknown>[],
  columns?: string[]
): void {
  print(formatTable(rows, columns))
}
