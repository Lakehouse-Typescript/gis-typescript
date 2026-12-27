import { assertGeoJSON, geometryOf, GisError } from './model.js'
import type { Geometry, Position, ShapeInput } from './model.js'
import { checkSRID, dimension } from './wkt.js'
import type { GeometryRecord } from './wkt.js'

const kinds = [
  'Point',
  'LineString',
  'Polygon',
  'MultiPoint',
  'MultiLineString',
  'MultiPolygon',
  'GeometryCollection',
] as const
const zFlag = 0x80000000,
  sridFlag = 0x20000000
export interface WKBOptions {
  littleEndian?: boolean
  /** An SRID selects the extended WKB layout. */
  srid?: number
  extended?: boolean
}

/** Write ISO WKB or PostGIS EWKB into an exactly sized byte array. */
export function toWKB(input: ShapeInput, options: WKBOptions = {}): Uint8Array {
  const g = geometryOf(input)
  assertGeoJSON(g)
  const le = options.littleEndian ?? true
  const extended = options.extended || options.srid !== undefined
  function measure(g: Geometry): number {
    switch (g.type) {
      case 'Point':
        return 5 + 8 * g.coordinates.length
      case 'LineString':
        return 9 + 8 * g.coordinates.length * dimension(g)
      case 'Polygon':
        return 9 + g.coordinates.reduce((n, r) => n + 4 + r.length * 8 * r[0].length, 0)
      case 'MultiPoint':
        return 9 + g.coordinates.length * (5 + 8 * dimension(g))
      case 'MultiLineString':
        return 9 + g.coordinates.reduce((n, c) => n + measure({ type: 'LineString', coordinates: c }), 0)
      case 'MultiPolygon':
        return 9 + g.coordinates.reduce((n, c) => n + measure({ type: 'Polygon', coordinates: c }), 0)
      case 'GeometryCollection':
        return 9 + g.geometries.reduce((n, child) => n + measure(child), 0)
    }
  }
  const bytes = new Uint8Array(measure(g) + (options.srid === undefined ? 0 : 4))
  const view = new DataView(bytes.buffer)
  let cursor = 0
  function uint(n: number) {
    view.setUint32(cursor, n, le)
    cursor += 4
  }
  function position(p: Position) {
    for (const coord of p) {
      view.setFloat64(cursor, coord, le)
      cursor += 8
    }
  }
  function list<T>(a: T[], write: (item: T) => void) {
    uint(a.length)
    for (const item of a) write(item)
  }
  const line = (a: Position[]) => list(a, position)
  function write(g: Geometry, srid?: number) {
    bytes[cursor++] = le ? 1 : 0
    const z = dimension(g) === 3
    uint(
      kinds.indexOf(g.type) + 1 + (z ? (extended ? zFlag : 1000) : 0) + (srid === undefined ? 0 : sridFlag),
    )
    if (srid !== undefined) uint(checkSRID(srid))
    switch (g.type) {
      case 'Point':
        position(g.coordinates)
        break
      case 'LineString':
        line(g.coordinates)
        break
      case 'Polygon':
        list(g.coordinates, line)
        break
      case 'MultiPoint':
        list(g.coordinates, (coordinates) => write({ type: 'Point', coordinates }))
        break
      case 'MultiLineString':
        list(g.coordinates, (coordinates) => write({ type: 'LineString', coordinates }))
        break
      case 'MultiPolygon':
        list(g.coordinates, (coordinates) => write({ type: 'Polygon', coordinates }))
        break
      case 'GeometryCollection':
        list(g.geometries, (child) => write(child))
        break
    }
  }
  write(g, options.srid)
  return bytes
}

export function toHex(bytes: Uint8Array): string {
  const table = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
  let result = ''
  for (const byte of bytes) result += table[byte]
  return result
}
export function fromHex(text: string): Uint8Array {
  const s = text.trim().replace(/^(?:\\x|0x)/i, '')
  if (s.length % 2 || !/^[\da-f]+$/i.test(s)) throw new GisError('expected complete hexadecimal bytes')
  return Uint8Array.from({ length: s.length / 2 }, (_, i) => parseInt(s.slice(i * 2, i * 2 + 2), 16))
}

/** Accept nested byte order markers and views into larger buffers. Validate lengths before allocation. */
export function readWKB(input: Uint8Array | string): GeometryRecord {
  const bytes = typeof input === 'string' ? fromHex(input) : input
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let cursor = 0
  let srid: number | undefined
  function fail(message: string): never {
    throw new GisError(message, 'WKB byte ' + cursor)
  }
  function requireBytes(n: number) {
    if (n > bytes.length - cursor) fail('truncated geometry')
  }
  function read(depth: number, expected?: number, expectedZ?: boolean): Geometry {
    if (depth > 64) fail('maximum nesting exceeded')
    requireBytes(5)
    const marker = bytes[cursor++]
    if (marker > 1) fail('invalid byte order')
    const le = marker === 1
    function uint() {
      requireBytes(4)
      const n = view.getUint32(cursor, le)
      cursor += 4
      return n
    }
    const type = uint()
    const code = type & 0x1fffffff
    const isoZ = code >= 1000 && code < 2000
    const z = !!(type & zFlag) || isoZ
    const base = isoZ ? code - 1000 : code
    if (type & 0x40000000 || base < 1 || base > 7 || (isoZ && type & zFlag))
      fail('expected XY or XYZ WKB type')
    if (expected !== undefined && (expected !== base || expectedZ !== z))
      fail('inconsistent multi geometry member')
    if (type & sridFlag) {
      const id = uint()
      if (depth !== 0 && id !== srid) fail('conflicting nested SRID')
      srid = id
    }
    const stride = z ? 24 : 16
    function position(): Position {
      requireBytes(stride)
      const p = [view.getFloat64(cursor, le), view.getFloat64(cursor + 8, le)]
      if (z) p.push(view.getFloat64(cursor + 16, le))
      cursor += stride
      return p
    }
    function list<T>(minimumBytes: number, item: () => T): T[] {
      const count = uint()
      requireBytes(count * minimumBytes)
      const result: T[] = []
      for (let i = 0; i < count; i++) result.push(item())
      return result
    }
    const line = () => list(stride, position)
    const empty: Geometry = { type: 'GeometryCollection', geometries: [] }
    function child(kind: 'Point'): Position
    function child(kind: 'LineString'): Position[]
    function child(kind: 'Polygon'): Position[][]
    function child(kind: 'Point' | 'LineString' | 'Polygon') {
      const member = read(depth + 1, kinds.indexOf(kind) + 1, z)
      if (member.type !== kind) fail('empty multi geometry member')
      return member.coordinates
    }
    switch (base) {
      case 1: {
        const p = position()
        return p.every(Number.isNaN) ? empty : { type: 'Point', coordinates: p }
      }
      case 2: {
        const coordinates = line()
        return coordinates.length ? { type: 'LineString', coordinates } : empty
      }
      case 3: {
        const coordinates = list(4, line)
        return coordinates.length ? { type: 'Polygon', coordinates } : empty
      }
      case 4:
        return { type: 'MultiPoint', coordinates: list(5, () => child('Point')) }
      case 5:
        return { type: 'MultiLineString', coordinates: list(5, () => child('LineString')) }
      case 6:
        return { type: 'MultiPolygon', coordinates: list(5, () => child('Polygon')) }
      case 7:
        return { type: 'GeometryCollection', geometries: list(5, () => read(depth + 1)) }
      default:
        fail('unknown geometry type')
    }
  }
  const geometry = read(0)
  if (cursor !== bytes.length) fail('unexpected trailing bytes')
  assertGeoJSON(geometry)
  return srid === undefined ? { geometry } : { geometry, srid }
}
export function fromWKB(input: Uint8Array | string): Geometry {
  return readWKB(input).geometry
}
