import { describe, it, expect } from 'vitest'
import {
  CANONICAL_DEPARTMENTS,
  CANONICAL_CATEGORY_TO_DEPARTMENT,
  normalizeDepartmentName,
  resolveDepartmentForCategory,
  getDepartmentAliases,
  normalizeDepartmentId,
  normalizeDepartmentRecord,
  validateDepartmentRecord,
  validateDepartmentDirectory,
} from './departmentTaxonomy'

describe('departmentTaxonomy canonical mapping (#634)', () => {
  it('normalizes legacy aliases from wardRouting, workOrderClustering, and imageTriage', () => {
    expect(normalizeDepartmentName('Public Works Department')).toBe('Roads')
    expect(normalizeDepartmentName('Roads & Infrastructure')).toBe('Roads')
    expect(normalizeDepartmentName('Roads')).toBe('Roads')
    expect(normalizeDepartmentName('Waste Management & Sanitation')).toBe('Sanitation')
    expect(normalizeDepartmentName('Sanitation & Waste Management')).toBe('Sanitation')
    expect(normalizeDepartmentName('Water Works & Sewerage Board')).toBe('Water')
    expect(normalizeDepartmentName('Water Supply & Drainage')).toBe('Water')
    expect(normalizeDepartmentName('Electrical & Power Infrastructure')).toBe('Electricity')
    expect(normalizeDepartmentName('Street Lighting & Electrical')).toBe('Electricity')
    expect(normalizeDepartmentName('Central Municipal Administration')).toBe('General Municipal Operations')
  })

  it('resolves every known category to a member of CANONICAL_DEPARTMENTS', () => {
    for (const [category, dept] of Object.entries(CANONICAL_CATEGORY_TO_DEPARTMENT)) {
      expect(CANONICAL_DEPARTMENTS).toContain(dept)
      expect(resolveDepartmentForCategory(category)).toBe(dept)
    }
  })

  it('returns fallback for blank or non-string inputs and preserves unknown custom names', () => {
    expect(normalizeDepartmentName('')).toBe('General Municipal Operations')
    expect(normalizeDepartmentName(null)).toBe('General Municipal Operations')
    expect(normalizeDepartmentName('Heritage Conservation')).toBe('Heritage Conservation')
    expect(resolveDepartmentForCategory(undefined)).toBe('General Municipal Operations')
  })

  it('exposes aliases for historical query matching', () => {
    const roadAliases = getDepartmentAliases('Roads')
    expect(roadAliases).toContain('Roads')
    expect(roadAliases).toContain('public works department')
    expect(roadAliases).toContain('roads & infrastructure')
  })
})

describe('department directory validation (#861)', () => {
  it('normalizes department identifiers consistently', () => {
    expect(normalizeDepartmentId('  ROAD & Infrastructure  ')).toBe('road-infrastructure')
    expect(normalizeDepartmentId('Water_Supply')).toBe('water-supply')
    expect(normalizeDepartmentId(null)).toBe('')
  })

  it('normalizes legacy department record fields', () => {
    const result = normalizeDepartmentRecord({
      id: '  WATER_SUPPLY ',
      name: 'Water Supply',
      email: ' WATER@EXAMPLE.COM ',
    })

    expect(result.departmentId).toBe('water-supply')
    expect(result.departmentName).toBe('Water')
    expect(result.email).toBe('water@example.com')
    expect(result.id).toBe('  WATER_SUPPLY ')
  })

  it('accepts valid records with optional fields absent', () => {
    expect(validateDepartmentRecord({
      departmentId: 'roads',
      departmentName: 'Roads',
    })).toEqual([])
  })

  it('rejects malformed email and phone values', () => {
    const errors = validateDepartmentRecord({
      departmentId: 'roads',
      departmentName: 'Roads',
      email: 'invalid-email',
      phone: 'abc',
    })

    expect(errors.map(error => error.code)).toContain('INVALID_EMAIL')
    expect(errors.map(error => error.code)).toContain('INVALID_PHONE')
  })

  it('detects duplicate identifiers after normalization', () => {
    const result = validateDepartmentDirectory([
      { departmentId: 'Water Supply', departmentName: 'Water' },
      { departmentId: 'water_supply', departmentName: 'Water Supply' },
    ])

    expect(result.isValid).toBe(false)
    expect(result.errors.some(
      error => error.code === 'DUPLICATE_DEPARTMENT_ID'
    )).toBe(true)
  })

  it('rejects missing identifiers and department names', () => {
    const errors = validateDepartmentRecord({
      email: 'valid@example.com',
    })

    expect(errors.map(error => error.code)).toContain('REQUIRED_ID')
    expect(errors.map(error => error.code)).toContain('REQUIRED_NAME')
  })

  it('validates optional office hours without rejecting absent values', () => {
    expect(validateDepartmentRecord({
      departmentId: 'roads',
      departmentName: 'Roads',
    })).toEqual([])

    expect(validateDepartmentRecord({
      departmentId: 'roads',
      departmentName: 'Roads',
      officeHours: { weekdays: 123 },
    }).some(error => error.code === 'INVALID_OFFICE_HOURS_FIELD')).toBe(true)
  })

  it('returns a structured error when directory input is not an array', () => {
    const result = validateDepartmentDirectory(null)

    expect(result.isValid).toBe(false)
    expect(result.errors[0].code).toBe('INVALID_DIRECTORY')
  })
})
