// ============================================================================
// NOUN - Type registry entry
// ============================================================================

export interface NounData {
  noun: string // 'Startup'
  plural?: string // 'Startups'
  description?: string // 'A company in the portfolio'
  schema?: NounSchema // Field definitions
  doClass?: string // CF binding if this noun is a DO subclass
}

export interface NounSchema {
  // Field definitions using db/proxy syntax
  // e.g., { name: 'string', stage: 'string', icp: '->ICP' }
  [field: string]: string | FieldDefinition
}

export interface FieldDefinition {
  type: string // 'string', 'number', 'boolean', 'date', etc.
  description?: string
  required?: boolean
  default?: unknown

  // Relationship operators (db/proxy)
  operator?: '->' | '~>' | '<-' | '<~'
  targetType?: string // For relationships
  prompt?: string // AI generation prompt
  threshold?: number // Fuzzy match threshold (0-1)
}

// ============================================================================
// NOUN INSTANCE (from registry)
// ============================================================================

export interface Noun extends NounData {
  // Things of this type (backref)
  things: () => import('./Things').Things

  // Get schema as parsed fields
  fields: () => ParsedField[]
}

export interface ParsedField {
  name: string
  type: string
  isArray: boolean
  isOptional: boolean
  isRelation: boolean
  relatedType?: string
  operator?: '->' | '~>' | '<-' | '<~'
  direction?: 'forward' | 'backward'
  matchMode?: 'exact' | 'fuzzy'
  prompt?: string
  threshold?: number
  unionTypes?: string[]
  backrefField?: string
}

// ============================================================================
// HELPER: Parse field definition
// ============================================================================

/**
 * Parse a threshold value from a type string like "Category(0.9)"
 * Returns the type name and threshold, or undefined if no threshold
 */
function parseThreshold(typeStr: string): { type: string; threshold?: number } {
  const thresholdMatch = typeStr.match(/^([A-Za-z_][A-Za-z0-9_]*)\(([0-9.]+)\)$/)
  if (thresholdMatch) {
    const threshold = parseFloat(thresholdMatch[2])
    return {
      type: thresholdMatch[1],
      threshold: isNaN(threshold) ? undefined : threshold,
    }
  }
  return { type: typeStr }
}

/**
 * Parse union types from a string like "Person|Company" or "Tag(0.8)|Category"
 * Returns array of types and the first threshold found (if any)
 */
function parseUnionTypes(typeStr: string): { types: string[]; threshold?: number; firstType: string } {
  const parts = typeStr.split('|').filter(Boolean)
  if (parts.length <= 1) {
    // Not a union type
    const parsed = parseThreshold(typeStr)
    return { types: [], threshold: parsed.threshold, firstType: parsed.type }
  }

  // Parse each part for its type (and potentially threshold)
  const types: string[] = []
  let threshold: number | undefined

  for (const part of parts) {
    const parsed = parseThreshold(part)
    types.push(parsed.type)
    // Use the first threshold found
    if (parsed.threshold !== undefined && threshold === undefined) {
      threshold = parsed.threshold
    }
  }

  return { types, threshold, firstType: types[0] }
}

/**
 * Parse backref field from a type string like "Order.customer"
 * Returns the type name and backref field
 */
function parseBackref(typeStr: string): { type: string; backrefField?: string } {
  const dotIndex = typeStr.indexOf('.')
  if (dotIndex !== -1) {
    const type = typeStr.slice(0, dotIndex)
    const backrefField = typeStr.slice(dotIndex + 1) || undefined
    return { type, backrefField }
  }
  return { type: typeStr }
}

export function parseField(name: string, definition: string | FieldDefinition): ParsedField {
  if (typeof definition === 'object') {
    return {
      name,
      type: definition.type,
      isArray: definition.type.endsWith('[]'),
      isOptional: !definition.required,
      isRelation: !!definition.operator,
      relatedType: definition.targetType,
      operator: definition.operator,
      direction: definition.operator?.startsWith('<') ? 'backward' : 'forward',
      matchMode: definition.operator?.includes('~') ? 'fuzzy' : 'exact',
      prompt: definition.prompt,
      threshold: definition.threshold,
    }
  }

  // Parse string definition: 'What is the idea? ->Idea'
  const operators = ['~>', '<~', '->', '<-'] as const

  for (const op of operators) {
    const opIndex = definition.indexOf(op)
    if (opIndex !== -1) {
      const prompt = definition.slice(0, opIndex).trim() || undefined
      let targetPart = definition.slice(opIndex + op.length).trim()

      // Handle array syntax: [->Tag] or [~>Tag(0.8)]
      let isArray = false
      if (targetPart.startsWith('[') && targetPart.endsWith(']')) {
        isArray = true
        targetPart = targetPart.slice(1, -1)
      }

      // Handle optional: '->Category?' or '~>Type(0.8)|Other?'
      let isOptional = false
      if (targetPart.endsWith('?')) {
        isOptional = true
        targetPart = targetPart.slice(0, -1)
      }

      // Parse union types and threshold: "Person|Company" or "Tag(0.8)|Category"
      const unionResult = parseUnionTypes(targetPart)
      const unionTypes = unionResult.types.length > 1 ? unionResult.types : undefined
      let threshold = unionResult.threshold
      let targetType = unionResult.firstType

      // If no union, parse single type for threshold and backref
      if (!unionTypes) {
        // Parse backref: "Order.customer"
        const backrefResult = parseBackref(targetPart)
        let backrefField = backrefResult.backrefField

        // Parse threshold from type
        const thresholdResult = parseThreshold(backrefResult.type)
        targetType = thresholdResult.type
        threshold = thresholdResult.threshold

        return {
          name,
          type: targetType,
          isArray,
          isOptional,
          isRelation: true,
          relatedType: targetType,
          operator: op,
          direction: op.startsWith('<') ? 'backward' : 'forward',
          matchMode: op.includes('~') ? 'fuzzy' : 'exact',
          prompt,
          threshold,
          backrefField,
        }
      }

      // Union type case
      return {
        name,
        type: targetType,
        isArray,
        isOptional,
        isRelation: true,
        relatedType: targetType,
        operator: op,
        direction: op.startsWith('<') ? 'backward' : 'forward',
        matchMode: op.includes('~') ? 'fuzzy' : 'exact',
        prompt,
        threshold,
        unionTypes,
      }
    }
  }

  // Simple field type
  const isArray = definition.endsWith('[]')
  const isOptional = definition.endsWith('?')
  const type = definition.replace(/[\[\]?]/g, '')

  return {
    name,
    type,
    isArray,
    isOptional,
    isRelation: false,
  }
}
