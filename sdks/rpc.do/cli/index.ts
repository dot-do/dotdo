#!/usr/bin/env node
// rpc.do CLI - Command line interface for RPC operations
// Main entry point using commander

import { Command } from 'commander'
import { pull } from './pull'
import { init, TEMPLATES } from './init'
import { evalCommand, runCommand } from './eval'
import { startRepl, ReplService, type ReplServiceOptions, type ReplCommand, type ProcessLineResult } from './repl'
import { loginCommand, logoutCommand, whoamiCommand, createDefaultLoginOptions } from './login'
import { DEFAULT_CLIENT_ID, DEFAULT_OAUTH_BASE_URL, LEGACY_OAUTH_BASE_URL } from '../auth/config'
import { LogLevel, setLogLevel, initLogLevelFromEnv, createLogger } from './logger'

// Export REPL functionality for use by other packages (e.g., dotdo CLI)
export { startRepl, ReplService }
export type { ReplServiceOptions, ReplCommand, ProcessLineResult }

// Initialize log level from environment variables
initLogLevelFromEnv()

const program = new Command()

program
  .name('rpc.do')
  .description('CLI for rpc.do - Cap\'n Web RPC for Durable Objects')
  .version('0.0.1')
  .option('-v, --verbose', 'Show detailed output (request/response info)')
  .option('-q, --quiet', 'Only show errors and warnings')
  .option('--debug', 'Show debug-level output (includes all internal details)')
  .hook('preAction', (thisCommand) => {
    const opts = thisCommand.opts()
    if (opts['debug']) {
      setLogLevel(LogLevel.DEBUG)
    } else if (opts['verbose']) {
      setLogLevel(LogLevel.VERBOSE)
    } else if (opts['quiet']) {
      setLogLevel(LogLevel.WARN)
    }
  })

program
  .command('init')
  .description('Initialize a new rpc.do project')
  .argument('<endpoint>', 'RPC endpoint URL')
  .option('-t, --template <name>', `Project template (${TEMPLATES.join(', ')})`, 'basic')
  .option('--skip-pull', 'Skip pulling types from endpoint')
  .option('-f, --force', 'Force overwrite existing configuration')
  .action(async (endpoint: string, options: {
    template: string
    skipPull?: boolean
    force?: boolean
  }) => {
    const result = await init({
      endpoint,
      template: options.template as typeof TEMPLATES[number],
      skipPull: options.skipPull,
      force: options.force,
      onProgress: (message) => console.log(message),
    })

    if (!result.success) {
      console.error(`Error: ${result.error}`)
      process.exit(1)
    }

    // Show pull error if any (non-fatal warning)
    if (result.pullError) {
      console.warn(`Warning: Could not pull types: ${result.pullError}`)
    }

    // Show created config path
    if (result.configPath) {
      console.log(`Configuration created at: ${result.configPath}`)
    }

    // Show types path if pulled
    if (result.typesPath) {
      console.log(`Types written to: ${result.typesPath}`)
    }
  })

program
  .command('pull')
  .description('Pull TypeScript types from an RPC endpoint')
  .argument('[endpoint]', 'RPC endpoint URL')
  .option('-f, --from <url>', 'RPC endpoint URL (alternative to positional arg)')
  .option('-o, --out <path>', 'Output path (default: .do/$.d.ts)')
  .option('-t, --timeout <ms>', 'Request timeout in milliseconds', '30000')
  .action(async (endpointArg: string | undefined, options: { from?: string; out?: string; timeout: string }, command) => {
    const endpoint = endpointArg ?? options.from

    if (endpoint === undefined) {
      console.error('Error: endpoint is required. Provide as argument or use --from <url>')
      process.exit(1)
      return // TypeScript needs this for narrowing after process.exit
    }

    // Get global verbose/debug flags from parent command
    const globalOpts = command.parent?.opts() ?? {}

    const result = await pull({
      endpoint,
      outPath: options.out,
      timeout: parseInt(options.timeout, 10),
      onProgress: (message) => console.log(message),
      verbose: globalOpts.verbose,
      debug: globalOpts.debug,
    })

    if (!result.success) {
      console.error(`Error: ${result.error}`)
      process.exit(1)
    }
  })

program
  .command('eval')
  .description('Evaluate code against an RPC endpoint')
  .argument('<endpoint>', 'RPC endpoint URL')
  .argument('<code>', 'Code to evaluate')
  .option('-t, --timeout <ms>', 'Execution timeout in milliseconds', '5000')
  .option('-p, --pretty', 'Pretty print JSON output')
  .option('-a, --auth <token>', 'OAuth token for authentication')
  .action(async (endpoint: string, code: string, options: { timeout: string; pretty?: boolean; auth?: string }, command) => {
    // Get global verbose/debug flags from parent command
    const globalOpts = command.parent?.opts() ?? {}

    const result = await evalCommand(endpoint, code, {
      timeout: parseInt(options.timeout, 10),
      pretty: options.pretty,
      authToken: options.auth,
      onOutput: (message) => console.log(message),
      verbose: globalOpts.verbose,
      debug: globalOpts.debug,
    })

    if (!result.success) {
      process.exit(1)
    }
  })

program
  .command('run')
  .description('Execute a script file against an RPC endpoint')
  .argument('<endpoint>', 'RPC endpoint URL')
  .argument('<file>', 'Script file to execute (.ts or .js)')
  .option('-t, --timeout <ms>', 'Execution timeout in milliseconds', '5000')
  .option('-p, --pretty', 'Pretty print JSON output')
  .option('-a, --auth <token>', 'OAuth token for authentication')
  .option('-w, --watch', 'Watch for file changes and re-run')
  .action(async (endpoint: string, file: string, options: { timeout: string; pretty?: boolean; auth?: string; watch?: boolean }, command) => {
    // Get global verbose/debug flags from parent command
    const globalOpts = command.parent?.opts() ?? {}

    const result = await runCommand(endpoint, file, {
      timeout: parseInt(options.timeout, 10),
      pretty: options.pretty,
      authToken: options.auth,
      watch: options.watch,
      onOutput: (message) => console.log(message),
      verbose: globalOpts.verbose,
      debug: globalOpts.debug,
    })

    if (!result.success) {
      process.exit(1)
    }
  })

program
  .command('repl')
  .description('Start interactive REPL connected to endpoint')
  .argument('<endpoint>', 'RPC endpoint URL')
  .option('-t, --types <path>', 'Path to TypeScript types file (default: fetch from endpoint)')
  .option('-H, --history <path>', 'Path to history file (default: ~/.do/repl_history)')
  .action(async (endpoint: string, options: { types?: string; history?: string }) => {
    // Read types from file if provided
    let types: string | undefined
    if (options.types) {
      const fs = await import('node:fs')
      try {
        types = fs.readFileSync(options.types, 'utf-8')
      } catch (error) {
        console.error(`Error reading types file: ${error instanceof Error ? error.message : error}`)
        process.exit(1)
      }
    }

    await startRepl(endpoint, {
      types,
      historyPath: options.history,
    })
  })

// Default OAuth configuration: the id.org.ai identity stack (shared token store
// with `npx id.org.ai login`). GitHub/Google sign-in happens inside id.org.ai's
// hosted flow, so there are no separate provider endpoints to target.
const DEFAULT_OAUTH_URL = DEFAULT_OAUTH_BASE_URL

// OAuth provider presets — `oauth.do` is a legacy alias served by id.org.ai
const OAUTH_PROVIDERS: Record<string, { clientId: string; oauthUrl: string }> = {
  'id.org.ai': { clientId: DEFAULT_CLIENT_ID, oauthUrl: DEFAULT_OAUTH_BASE_URL },
  'oauth.do': { clientId: DEFAULT_CLIENT_ID, oauthUrl: LEGACY_OAUTH_BASE_URL },
}

program
  .command('login')
  .description('Authenticate with the id.org.ai OAuth device flow')
  .option('--force', 'Force re-authentication even if already logged in')
  .option('--provider <name>', 'OAuth provider preset (id.org.ai, oauth.do)', 'id.org.ai')
  .option('--client-id <id>', 'OAuth client ID registered with id.org.ai (overrides provider preset)')
  .option('--oauth-url <url>', 'OAuth origin: https://id.org.ai or legacy alias https://oauth.do')
  .action(async (options: { force?: boolean; provider: string; clientId?: string; oauthUrl?: string }) => {
    // Get provider preset or use defaults
    const preset = OAUTH_PROVIDERS[options.provider] ?? { clientId: DEFAULT_CLIENT_ID, oauthUrl: DEFAULT_OAUTH_URL }

    // Allow explicit overrides
    const clientId = options.clientId ?? preset.clientId
    const oauthUrl = options.oauthUrl ?? preset.oauthUrl

    const { deviceFlow, tokenStore } = createDefaultLoginOptions({
      clientId,
      oauthBaseUrl: oauthUrl,
    })

    // Handle Ctrl+C gracefully during login
    const abortController = new AbortController()
    const onSignal = () => {
      console.log('\nLogin cancelled.')
      abortController.abort()
      process.exit(130) // Standard exit code for Ctrl+C
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)

    try {
      const result = await loginCommand({
        deviceFlow,
        tokenStore,
        force: options.force ?? false,
        onOutput: (message) => console.log(message),
      })

      if (!result.success) {
        process.exit(1)
      }
    } finally {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
  })

program
  .command('logout')
  .description('Clear stored authentication tokens')
  .action(async () => {
    const { tokenStore } = createDefaultLoginOptions({
      clientId: DEFAULT_CLIENT_ID,
      oauthBaseUrl: DEFAULT_OAUTH_URL,
    })

    const result = await logoutCommand({
      tokenStore,
      onOutput: (message) => console.log(message),
    })

    if (!result.success) {
      process.exit(1)
    }
  })

program
  .command('whoami')
  .description('Show current authentication status')
  .action(async () => {
    const { tokenStore } = createDefaultLoginOptions({
      clientId: DEFAULT_CLIENT_ID,
      oauthBaseUrl: DEFAULT_OAUTH_URL,
    })

    const result = await whoamiCommand({
      tokenStore,
      onOutput: (message) => console.log(message),
    })

    if (!result.success) {
      process.exit(1)
    }
  })

program.parse()
