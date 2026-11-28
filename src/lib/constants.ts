/**
 * Client-safe shared constants (importable from both browser and server code).
 * Kept free of any server-only imports (no db engine imports).
 */

export const MEASUREMENTS = [
  'piece', 'kg', 'g', 'liter', 'ml', 'box', 'pack', 'meter', 'cm', 'roll', 'bottle', 'carton',
] as const

export type Measurement = typeof MEASUREMENTS[number]
