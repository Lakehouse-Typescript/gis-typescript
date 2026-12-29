import { parse } from 'csv-parse/browser/esm/sync'
import { stringify } from 'csv-stringify/browser/esm/sync'
import { asFeatures, feature, featureCollection, GisError, parseGeoJSON, point } from './model.js'
import type { Feature, FeatureCollection, GeoJSON, Geometry, ValidationOptions } from './model.js'
import { fromWKT, toWKT } from './wkt.js'

export interface CSVOptions {
  /** Use a single WKT field in place of x/y columns. */
  wkt?: string
  x?: string
  y?: string
  z?: string
}
function columns(options: CSVOptions): string[] {
  if (options.wkt !== undefined && [options.x, options.y, options.z].some((v) => v !== undefined))
    throw new GisError('select WKT or coordinate columns')
  const names =
    options.wkt !== undefined
      ? [options.wkt]
      : [options.x ?? 'longitude', options.y ?? 'latitude', ...(options.z === undefined ? [] : [options.z])]
  if (names.some((n) => !n) || new Set(names).size !== names.length)
    throw new GisError('expected distinct, nonempty geometry column names')
  return names
}

/** Read scalar attributes as strings to preserve leading zeros and identifier precision. */
export function fromCSV(text: string, options: CSVOptions = {}): FeatureCollection {
  const names = columns(options)
  const [header, ...rows] = parse(text, { bom: true, skip_empty_lines: true })
  if (!header || header.some((k) => !k) || new Set(header).size !== header.length)
    throw new GisError('expected unique CSV headers')
  const indices = names.map((name) => {
    const i = header.indexOf(name)
    if (i < 0) throw new GisError('missing column ' + name, 'CSV')
    return i
  })
  const fields = header.flatMap((k, i) => (indices.includes(i) ? [] : [{ k, i }]))
  return featureCollection(
    rows.map((row, i) => {
      const values = indices.map((j) => row[j].trim())
      let geometry: Geometry | null = null
      if (values.some(Boolean)) {
        if (options.wkt) geometry = fromWKT(values[0])
        else {
          const p = values.map((v, j) => {
            if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v) || !Number.isFinite(Number(v)))
              throw new GisError('expected a finite coordinate', 'CSV record ' + (i + 2) + '.' + names[j])
            return Number(v)
          })
          geometry = point(p)
        }
      }
      return feature(geometry, Object.fromEntries(fields.map(({ k, i }) => [k, row[i]])))
    }),
  )
}

export function toCSV(input: GeoJSON, options: CSVOptions = {}): string {
  const header = columns(options),
    features = asFeatures(input)
  const keys = new Set<string>()
  for (const f of features)
    for (const k of Object.keys(f.properties ?? {})) {
      if (!k || header.includes(k)) throw new GisError('empty or conflicting CSV property ' + k)
      keys.add(k)
    }
  const rows = features.map((f) => {
    let coords = header.map(() => '')
    if (f.geometry) {
      if (options.wkt) coords = [toWKT(f.geometry)]
      else {
        if (f.geometry.type !== 'Point' || f.geometry.coordinates.length !== header.length)
          throw new GisError('select WKT or matching point dimensions for CSV export')
        coords = f.geometry.coordinates.map(String)
      }
    }
    const props = Array.from(keys, (key) => {
      const v = f.properties && Object.hasOwn(f.properties, key) ? f.properties[key] : null
      if (v == null) return ''
      if (typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)) return String(v)
      throw new GisError('expected a scalar CSV value', key)
    })
    return [...coords, ...props]
  })
  // A bare empty field on its own line would be skipped as whitespace on read.
  return stringify([[...header, ...keys], ...rows], { quoted_empty: header.length + keys.size === 1 })
}

export interface RecordOptions extends ValidationOptions {
  format?: 'ndjson' | 'geojsonseq'
  /** Maximum number of UTF-16 code units per record. */
  maxRecordLength?: number
}
type Chunk = string | Uint8Array
/** Read UTF-8 chunks with backpressure. Each record may carry a geometry, feature, or collection. */
export async function* readFeatures(
  source: AsyncIterable<Chunk> | Iterable<Chunk>,
  options: RecordOptions = {},
): AsyncGenerator<Feature> {
  const seq = options.format === 'geojsonseq'
  const delimiter = seq ? '\x1e' : '\n'
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const max = options.maxRecordLength ?? 16 * 1024 * 1024
  if (!Number.isSafeInteger(max) || max <= 0) throw new GisError('expected a positive record length limit')
  let pending = '',
    record = 0
  function* emit(text: string): Generator<Feature> {
    if (text.length > max) throw new GisError('record too long', 'record ' + (record + 1))
    if (seq && record === 0 && text.trim()) throw new GisError('expected a record separator')
    record++
    if (!text.trim()) return
    try {
      yield* asFeatures(parseGeoJSON(text, options))
    } catch (cause) {
      throw new GisError(
        cause instanceof Error ? cause.message : String(cause),
        'record ' + (seq ? record - 1 : record),
        { cause },
      )
    }
  }
  for await (const chunk of source) {
    const text =
      typeof chunk === 'string' ? decoder.decode() + chunk : decoder.decode(chunk, { stream: true })
    let start = 0
    while (true) {
      const end = text.indexOf(delimiter, start)
      if (end < 0) break
      yield* emit(pending + text.slice(start, end))
      pending = ''
      start = end + 1
    }
    pending += text.slice(start)
    if (pending.length > max) throw new GisError('record too long', 'record ' + (record + 1))
  }
  yield* emit(pending + decoder.decode())
}

export async function* writeFeatures(
  source: AsyncIterable<Feature> | Iterable<Feature>,
  format: 'ndjson' | 'geojsonseq' = 'ndjson',
): AsyncGenerator<string> {
  const prefix = format === 'geojsonseq' ? '\x1e' : ''
  for await (const f of source) yield prefix + JSON.stringify(f) + '\n'
}
