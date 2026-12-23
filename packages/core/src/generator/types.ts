import type { PropertyType } from '../manifest/index.js'

/**
 * Map of primitive type names to their TypeScript representations.
 */
const PRIMITIVE_TYPE_MAP: Record<string, string> = {
  string: 'string',
  number: 'number',
  integer: 'number',
  boolean: 'boolean',
  date: 'Date',
  data: 'ArrayBuffer',
  file: 'string', // Path
  any: 'unknown',
  point: '{ x: number; y: number }',
  rect: '{ x: number; y: number; width: number; height: number }',
  rgb: '{ r: number; g: number; b: number }',
}

/**
 * Convert manifest property type to TypeScript type string.
 *
 * Handles three categories of types:
 * - Primitive types (string, number, boolean, date, etc.)
 * - Complex types (arrays, resource references, enum references)
 * - Custom type references (arbitrary strings referencing resources/enums)
 *
 * @param type - The property type from the manifest, or undefined
 * @returns TypeScript type string representation
 *
 * @example
 * ```typescript
 * propertyTypeToTs('string')           // => 'string'
 * propertyTypeToTs({ array: 'number' }) // => 'number[]'
 * propertyTypeToTs({ resource: 'Event' }) // => 'Event'
 * propertyTypeToTs('Calendar')         // => 'Calendar' (custom reference)
 * ```
 */
export function propertyTypeToTs(type: PropertyType | undefined): string {
  if (!type) return 'unknown'

  if (typeof type === 'string') {
    // Check if it's a known primitive type
    const mapped = PRIMITIVE_TYPE_MAP[type]
    if (mapped) return mapped
    // Multi-word type names (e.g., "Rich text", "Icon view options") from SDEF
    // are not valid TypeScript identifiers and have no defined interface
    if (type.includes(' ')) return 'unknown'
    // Otherwise treat as custom type reference (resource or enum name)
    return type
  }

  if ('array' in type) {
    const elementType = propertyTypeToTs(type.array)
    return `${elementType}[]`
  }

  if ('enum' in type) {
    if (type.enum.includes(' ')) return 'unknown'
    return type.enum.charAt(0).toUpperCase() + type.enum.slice(1)
  }

  if ('resource' in type) {
    if (type.resource.includes(' ')) return 'unknown'
    return type.resource.charAt(0).toUpperCase() + type.resource.slice(1)
  }

  return 'unknown'
}
