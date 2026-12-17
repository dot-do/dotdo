/**
 * Database Context for @dotdo/db CLI
 *
 * Manages database instance lifecycle and configuration.
 */

import ts from 'typescript'
import { resolve, join } from 'path'
import { existsSync, readFileSync } from 'fs'

// =============================================================================
// Types
// =============================================================================

/**
 * Database configuration
 */
export interface DBConfig {
  /** Path to .db directory */
  dbPath: string
  /** Path to schema file */
  schemaPath: string
}

/**
 * Loaded schema information
 */
export interface SchemaInfo {
  /** Entity type names */
  types: string[]
  /** Full schema definition */
  schema: Record<string, Record<string, string>>
  /** Schema source file path */
  sourcePath: string
}

// =============================================================================
// Context
// =============================================================================

/**
 * Database context for CLI operations
 *
 * Handles:
 * - Finding and loading .db directory
 * - Loading schema from index.ts
 */
export class DBContext {
  private config: DBConfig

  constructor(config: Partial<DBConfig> = {}) {
    // Find .db directory
    const dbPath = config.dbPath ?? this.findDbDirectory()

    this.config = {
      dbPath,
      schemaPath: config.schemaPath ?? join(dbPath, 'index.ts'),
    }
  }

  /**
   * Find .db directory starting from current directory
   */
  private findDbDirectory(startPath?: string): string {
    let current = startPath ?? process.cwd()

    while (current !== '/') {
      const dbPath = join(current, '.db')
      if (existsSync(dbPath)) {
        return dbPath
      }

      const parent = resolve(current, '..')
      if (parent === current) break
      current = parent
    }

    // Default to .db in current directory (will be created on init)
    return join(process.cwd(), '.db')
  }

  /**
   * Check if database is initialized
   */
  isInitialized(): boolean {
    return existsSync(this.config.dbPath) && existsSync(this.config.schemaPath)
  }

  /**
   * Get configuration
   */
  getConfig(): DBConfig {
    return { ...this.config }
  }

  /**
   * Get database path
   */
  getDbPath(): string {
    return this.config.dbPath
  }

  /**
   * Get schema path
   */
  getSchemaPath(): string {
    return this.config.schemaPath
  }

  /** Inspect schema literals without running any code from the project. */
  async loadSchema(): Promise<SchemaInfo> {
    const types: string[] = []
    const schema: SchemaInfo['schema'] = Object.create(null)
    const collect = (expr: ts.Expression) => {
      if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'DB') {
        expr = expr.arguments[0] ?? expr
      }
      if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) expr = expr.expression
      if (!ts.isObjectLiteralExpression(expr)) return
      for (const field of expr.properties) {
        if (!ts.isPropertyAssignment(field) || !ts.isObjectLiteralExpression(field.initializer)) continue
        if (!ts.isIdentifier(field.name) && !ts.isStringLiteral(field.name)) continue
        const type = field.name.text
        if (!/^[a-zA-Z_$][\w$]*$/.test(type)) throw new Error('Invalid type name ' + type)
        types.push(type)
        schema[type] = Object.fromEntries(field.initializer.properties.flatMap(prop =>
          ts.isPropertyAssignment(prop) && ts.isStringLiteralLike(prop.initializer)
          && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
            ? [[prop.name.text, prop.initializer.text]] : []))
      }
    }
    const inspect = (path: string) => {
      const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest)
      for (const node of file.statements) {
        if (ts.isExportAssignment(node)) collect(node.expression)
        if (ts.isVariableStatement(node)) {
          for (const decl of node.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && /schema$/i.test(decl.name.text) && decl.initializer) collect(decl.initializer)
          }
        }
        if (path === this.config.schemaPath && ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const match = /^\.\/schema\/([\w-]+)(?:\.ts)?$/.exec(node.moduleSpecifier.text)
          if (match) inspect(join(this.config.dbPath, 'schema', match[1] + '.ts'))
        }
      }
    }
    inspect(this.config.schemaPath)
    return { types: types.sort(), schema, sourcePath: this.config.schemaPath }
  }

  /**
   * Get list of entity types
   */
  async getTypes(): Promise<string[]> {
    const info = await this.loadSchema()
    return info.types
  }

  /**
   * Check if a type exists in the schema
   */
  async hasType(typeName: string): Promise<boolean> {
    const info = await this.loadSchema()
    return info.types.includes(typeName)
  }

  /**
   * Get parquet file path for a type
   */
  getTypeDataPath(typeName: string): string {
    const normalizedName = typeName.toLowerCase()
    return join(this.config.dbPath, `${normalizedName}.parquet`)
  }
}

// =============================================================================
// Global Context
// =============================================================================

let globalContext: DBContext | null = null

/**
 * Get or create the global database context
 */
export function getContext(options?: Partial<DBConfig>): DBContext {
  if (!globalContext || options) {
    globalContext = new DBContext(options)
  }
  return globalContext
}

/**
 * Reset the global context (for testing)
 */
export function resetContext(): void {
  globalContext = null
}
