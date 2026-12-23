import { describe, expect, it } from 'vitest'
import type { PropertyType } from '../manifest/index.js'
import { propertyTypeToTs } from './types.js'

describe('propertyTypeToTs', () => {
  it('should convert primitive types', () => {
    expect(propertyTypeToTs('string')).toBe('string')
    expect(propertyTypeToTs('number')).toBe('number')
    expect(propertyTypeToTs('integer')).toBe('number')
    expect(propertyTypeToTs('boolean')).toBe('boolean')
    expect(propertyTypeToTs('date')).toBe('Date')
    expect(propertyTypeToTs('data')).toBe('ArrayBuffer')
    expect(propertyTypeToTs('file')).toBe('string')
    expect(propertyTypeToTs('any')).toBe('unknown')
  })

  it('should convert structured types', () => {
    expect(propertyTypeToTs('point')).toBe('{ x: number; y: number }')
    expect(propertyTypeToTs('rect')).toBe('{ x: number; y: number; width: number; height: number }')
    expect(propertyTypeToTs('rgb')).toBe('{ r: number; g: number; b: number }')
  })

  it('should convert array types', () => {
    expect(propertyTypeToTs({ array: 'string' })).toBe('string[]')
    expect(propertyTypeToTs({ array: 'number' })).toBe('number[]')
    expect(propertyTypeToTs({ array: { array: 'string' } })).toBe('string[][]')
  })

  it('should convert enum references', () => {
    expect(propertyTypeToTs({ enum: 'Status' })).toBe('Status')
  })

  it('should convert resource references', () => {
    expect(propertyTypeToTs({ resource: 'Calendar' })).toBe('Calendar')
  })

  it('should handle undefined', () => {
    expect(propertyTypeToTs(undefined)).toBe('unknown')
  })

  it('should handle custom type names', () => {
    expect(propertyTypeToTs('CustomType' as PropertyType)).toBe('CustomType')
  })

  // Negative tests - edge cases and unusual inputs
  it('should return unknown for empty object', () => {
    // An object that doesn't match any known pattern
    expect(propertyTypeToTs({} as never)).toBe('unknown')
  })

  it('should handle deeply nested arrays', () => {
    expect(propertyTypeToTs({ array: { array: { array: 'string' } } })).toBe('string[][][]')
  })

  it('should handle array of resource references', () => {
    expect(propertyTypeToTs({ array: { resource: 'Event' } })).toBe('Event[]')
  })

  it('should handle array of enum references', () => {
    expect(propertyTypeToTs({ array: { enum: 'Status' } })).toBe('Status[]')
  })
})
