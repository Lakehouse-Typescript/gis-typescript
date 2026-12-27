import { assertGeoJSON, geometryCollection, geometryOf, GisError, positions } from './model.js'
import type { Geometry, Position, ShapeInput } from './model.js'

export interface GeometryRecord {
  geometry: Geometry
  srid?: number
}
export interface WKTOptions {
  srid?: number
}
export function checkSRID(srid: number): number {
  if (!Number.isInteger(srid) || srid < 0 || srid > 0xffffffff)
    throw new GisError('expected an unsigned 32-bit SRID')
  return srid
}

export function dimension(g: Geometry): number {
  return positions(g).next().value?.length ?? 2
}

export function toWKT(input: ShapeInput, options: WKTOptions = {}): string {
  const g = geometryOf(input)
  assertGeoJSON(g)
  const tuple = (p: Position) => p.join(' ')
  const group = (values: string[]) => '(' + values.join(', ') + ')'
  const line = (a: Position[]) => group(a.map(tuple))
  const polygon = (a: Position[][]) => group(a.map(line))
  function encode(g: Geometry): string {
    const name = g.type.toUpperCase()
    if (g.type === 'GeometryCollection')
      return name + ' ' + (g.geometries.length ? group(g.geometries.map(encode)) : 'EMPTY')
    if (g.coordinates.length === 0) return name + ' EMPTY'
    const key = name + (dimension(g) === 3 ? ' Z ' : ' ')
    switch (g.type) {
      case 'Point':
        return key + group([tuple(g.coordinates)])
      case 'LineString':
        return key + line(g.coordinates)
      case 'MultiPoint':
        return key + group(g.coordinates.map((p) => group([tuple(p)])))
      case 'Polygon':
      case 'MultiLineString':
        return key + polygon(g.coordinates)
      case 'MultiPolygon':
        return key + group(g.coordinates.map(polygon))
    }
  }
  return (options.srid === undefined ? '' : 'SRID=' + checkSRID(options.srid) + ';') + encode(g)
}

/** Parse WKT or EWKT. The SRID stays separate from GeoJSON geometry. */
export function readWKT(text: string): GeometryRecord {
  let offset = 0
  const token = /\s*([a-z]+|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[(),;=])/iy
  function fail(message: string): never {
    throw new GisError(message, 'WKT offset ' + offset)
  }
  function peek(): string {
    token.lastIndex = offset
    return token.exec(text)?.[1].toUpperCase() ?? ''
  }
  function take(expected?: string): string {
    const s = peek()
    if (!s || (expected !== undefined && s !== expected)) fail('expected ' + (expected ?? 'token'))
    offset = token.lastIndex
    return s
  }
  function accept(s: string): boolean {
    if (peek() !== s) return false
    offset = token.lastIndex
    return true
  }
  function numeric(): number {
    const n = Number(take())
    if (!Number.isFinite(n)) fail('expected a finite coordinate')
    return n
  }
  function group<T>(fn: () => T): T[] {
    take('(')
    const result = [fn()]
    while (accept(',')) result.push(fn())
    take(')')
    return result
  }
  function parse(depth: number, inheritedZ = false): Geometry {
    if (depth > 64) fail('maximum nesting exceeded')
    const name = take()
    const z = accept('Z') || inheritedZ
    if (peek() === 'M' || peek() === 'ZM') fail('expected XY or XYZ coordinates')
    if (accept('EMPTY')) {
      switch (name) {
        case 'MULTIPOINT':
          return { type: 'MultiPoint', coordinates: [] }
        case 'MULTILINESTRING':
          return { type: 'MultiLineString', coordinates: [] }
        case 'MULTIPOLYGON':
          return { type: 'MultiPolygon', coordinates: [] }
        case 'POINT':
        case 'LINESTRING':
        case 'POLYGON':
        case 'GEOMETRYCOLLECTION':
          return geometryCollection([])
        default:
          fail('unknown geometry type ' + name)
      }
    }
    function position(): Position {
      const x = numeric()
      if (!/\s/.test(text[offset] ?? '')) fail('expected whitespace between ordinates')
      const y = numeric()
      const next = peek()
      if (!z && (next === ',' || next === ')')) return [x, y]
      if (!/\s/.test(text[offset] ?? '')) fail('expected whitespace between ordinates')
      return [x, y, numeric()]
    }
    function single(): Position {
      take('(')
      const p = position()
      take(')')
      return p
    }
    const path = () => group(position)
    const rings = () => group(path)
    switch (name) {
      case 'POINT':
        return { type: 'Point', coordinates: single() }
      case 'LINESTRING':
        return { type: 'LineString', coordinates: path() }
      case 'POLYGON':
        return { type: 'Polygon', coordinates: rings() }
      case 'MULTIPOINT':
        return { type: 'MultiPoint', coordinates: group(() => (peek() === '(' ? single() : position())) }
      case 'MULTILINESTRING':
        return { type: 'MultiLineString', coordinates: rings() }
      case 'MULTIPOLYGON':
        return { type: 'MultiPolygon', coordinates: group(rings) }
      case 'GEOMETRYCOLLECTION':
        return { type: 'GeometryCollection', geometries: group(() => parse(depth + 1, z)) }
      default:
        fail('unknown geometry type ' + name)
    }
  }
  let srid: number | undefined
  if (accept('SRID')) {
    take('=')
    const id = take()
    if (!/^\d+$/.test(id)) fail('expected an integer SRID')
    srid = checkSRID(Number(id))
    take(';')
  }
  const geometry = parse(0)
  if (text.slice(offset).trim()) fail('unexpected trailing input')
  assertGeoJSON(geometry)
  return srid === undefined ? { geometry } : { geometry, srid }
}
export function fromWKT(text: string): Geometry {
  return readWKT(text).geometry
}
