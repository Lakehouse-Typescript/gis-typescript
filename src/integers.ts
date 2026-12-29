import type { Feature } from './model.js'

/** Keep exact integers JSON-compatible while retaining ordinary numeric properties. */
export function jsonInteger(value: bigint): number | string {
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : value.toString()
}

export function wideIntegerText(value: unknown): value is string {
  return typeof value === 'string' && /^-?[1-9]\d{15,19}$/.test(value) && !Number.isSafeInteger(Number(value))
}

/** A wide integer can share a numeric column with smaller values. Text-only columns stay text. */
export function mixedIntegerFields(rows: readonly Feature[]): Set<string> {
  const numeric = new Set<string>()
  const wide = new Set<string>()
  for (const { properties } of rows) {
    for (const [name, value] of Object.entries(properties ?? {})) {
      if (typeof value === 'number') numeric.add(name)
      else if (wideIntegerText(value)) wide.add(name)
    }
  }
  return new Set([...wide].filter((name) => numeric.has(name)))
}
