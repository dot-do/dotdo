/**
 * useSyncForm Hook
 *
 * Integrates TanStack Form with a collection from useDotdoCollection for
 * type-safe forms with real-time sync and optimistic updates.
 *
 * Features:
 * - Create mode: form starts empty, calls collection.insert on submit
 * - Edit mode: loads data from collection.findById(initialId), calls collection.update on submit
 * - Validates using Zod schema via @tanstack/zod-form-adapter
 *
 * @see app/tests/hooks/use-sync-form.test.ts for test coverage
 */

import { useCallback, useMemo, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import { zodValidator } from '@tanstack/zod-form-adapter'
import type { z, ZodObject, ZodRawShape } from 'zod'

// =============================================================================
// Types
// =============================================================================

/**
 * Collection interface matching useDotdoCollection return value
 */
interface Collection<T extends { $id: string }> {
  findById: (id: string) => T | null
  findAll: () => T[]
  insert: (data: Omit<T, '$id'>) => Promise<T>
  update: (id: string, data: Partial<Omit<T, '$id'>>) => Promise<T>
  delete: (id: string) => Promise<{ deleted: boolean }>
  isLoading: boolean
  error: Error | null
}

/**
 * Options for the useSyncForm hook
 */
interface UseSyncFormOptions<TSchema extends ZodObject<ZodRawShape>> {
  /** The collection to sync with */
  collection: Collection<z.infer<TSchema> & { $id: string }>
  /** Zod schema for validation */
  schema: TSchema
  /** Optional ID for edit mode - if provided, loads existing item */
  initialId?: string
  /** Callback on successful submit */
  onSuccess?: () => void
  /** Callback on submit error */
  onError?: (error: Error) => void
}

/**
 * Return value from the useSyncForm hook
 */
interface UseSyncFormReturn<TSchema extends ZodObject<ZodRawShape>> {
  /** TanStack Form instance */
  form: ReturnType<typeof useForm<z.infer<TSchema>>>
  /** Whether we're in edit mode (vs create mode) */
  isEditing: boolean
  /** Whether the form is currently submitting */
  isSubmitting: boolean
  /** Submit the form (insert or update based on mode) */
  submit: () => Promise<void>
  /** Reset the form to initial values */
  reset: () => void
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Gets the type name from a Zod field, handling both Zod v3 and v4
 */
function getZodTypeName(def: Record<string, unknown>): string | undefined {
  // Zod v4 uses 'type' directly
  if (typeof def.type === 'string') {
    return def.type
  }
  // Zod v3 uses 'typeName'
  if (typeof def.typeName === 'string') {
    return def.typeName
  }
  return undefined
}

/**
 * Extracts default values from a Zod schema
 * Supports both Zod v3 and v4 structures
 */
function getDefaultsFromSchema<TSchema extends ZodObject<ZodRawShape>>(
  schema: TSchema
): z.infer<TSchema> {
  const shape = schema.shape
  const defaults: Record<string, unknown> = {}

  for (const [key, fieldSchema] of Object.entries(shape)) {
    const zodField = fieldSchema as z.ZodTypeAny

    if ('_def' in zodField) {
      const def = zodField._def as Record<string, unknown>
      const typeName = getZodTypeName(def)

      // Handle ZodDefault wrapper (both v3 and v4)
      if (typeName === 'default' || typeName === 'ZodDefault') {
        // Zod v4: defaultValue is a direct value
        // Zod v3: defaultValue might be a function
        const defaultVal = def.defaultValue
        defaults[key] = typeof defaultVal === 'function' ? defaultVal() : defaultVal
        continue
      }

      // Handle inner types for optional/nullable that might have defaults
      if ((typeName === 'optional' || typeName === 'ZodOptional') && def.innerType) {
        const innerDef = (def.innerType as z.ZodTypeAny)?._def as Record<string, unknown> | undefined
        if (innerDef) {
          const innerTypeName = getZodTypeName(innerDef)
          if (innerTypeName === 'default' || innerTypeName === 'ZodDefault') {
            const defaultVal = innerDef.defaultValue
            defaults[key] = typeof defaultVal === 'function' ? defaultVal() : defaultVal
            continue
          }
        }
        // Optional fields without defaults are undefined
        defaults[key] = undefined
        continue
      }

      // Fallback defaults based on type
      switch (typeName) {
        case 'string':
        case 'ZodString':
          defaults[key] = ''
          break
        case 'number':
        case 'ZodNumber':
          defaults[key] = 0
          break
        case 'boolean':
        case 'ZodBoolean':
          defaults[key] = false
          break
        case 'array':
        case 'ZodArray':
          defaults[key] = []
          break
        case 'object':
        case 'ZodObject':
          defaults[key] = {}
          break
        default:
          defaults[key] = undefined
      }
    }
  }

  return defaults as z.infer<TSchema>
}

/**
 * Strips the $id field from an object for insert/update operations
 */
function stripId<T extends Record<string, unknown>>(data: T): Omit<T, '$id'> {
  const { $id, ...rest } = data
  return rest as Omit<T, '$id'>
}

// =============================================================================
// Hook Implementation
// =============================================================================

/**
 * A hook that integrates TanStack Form with a collection for synchronized
 * form state management with Zod validation.
 *
 * @example
 * ```tsx
 * const { form, isEditing, isSubmitting, submit } = useSyncForm({
 *   collection: tasksCollection,
 *   schema: TaskSchema,
 *   initialId: editingTaskId, // optional - enables edit mode
 *   onSuccess: () => navigate('/tasks'),
 *   onError: (err) => toast.error(err.message),
 * })
 * ```
 */
export function useSyncForm<TSchema extends ZodObject<ZodRawShape>>(
  options: UseSyncFormOptions<TSchema>
): UseSyncFormReturn<TSchema> {
  const { collection, schema, initialId, onSuccess, onError } = options

  const [isSubmitting, setIsSubmitting] = useState(false)

  // Determine if we're in edit mode
  const isEditing = !!initialId

  // Get initial values - either from collection (edit) or schema defaults (create)
  const initialValues = useMemo(() => {
    if (initialId) {
      const existing = collection.findById(initialId)
      if (existing) {
        // Strip $id from the values for the form
        const { $id, ...values } = existing
        return values as z.infer<TSchema>
      }
    }
    return getDefaultsFromSchema(schema)
  }, [initialId, collection, schema])

  // Create the TanStack Form instance
  // Configure zodValidator to return errors as an array for compatibility
  const form = useForm<z.infer<TSchema>>({
    defaultValues: initialValues,
    validatorAdapter: zodValidator({
      transformErrors: (issues) => issues.map((issue) => issue.message),
    }),
    validators: {
      onChange: schema,
    },
  })

  // Submit handler
  const submit = useCallback(async () => {
    // Validate the form first
    await form.validate('change')

    // Check if form has errors
    const hasErrors = Object.values(form.state.fieldMeta).some(
      (meta) => meta && Array.isArray(meta.errors) && meta.errors.length > 0
    )

    if (hasErrors || !form.state.isValid) {
      return
    }

    setIsSubmitting(true)

    try {
      const values = form.state.values

      if (isEditing && initialId) {
        // Update existing item
        await collection.update(initialId, stripId(values as Record<string, unknown>))
      } else {
        // Insert new item
        await collection.insert(stripId(values as Record<string, unknown>))
      }

      onSuccess?.()
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      onError?.(err)
      throw err
    } finally {
      setIsSubmitting(false)
    }
  }, [form, isEditing, initialId, collection, onSuccess, onError])

  // Reset handler
  const reset = useCallback(() => {
    form.reset()
  }, [form])

  return {
    form,
    isEditing,
    isSubmitting,
    submit,
    reset,
  }
}
