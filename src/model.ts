/** Longitude then latitude in geographic data, easting then northing in projected data. */
export type Position = number[]
export type BBox = [number, number, number, number]
export type Bounds = BBox | [number, number, number, number, number, number]
export type Properties = Record<string, unknown> | null
interface Spatial {
  bbox?: Bounds
}
interface Shape<K extends string, C> extends Spatial {
  type: K
  coordinates: C
}
export type Point = Shape<'Point', Position>
export type LineString = Shape<'LineString', Position[]>
export type Polygon = Shape<'Polygon', Position[][]>
export type MultiPoint = Shape<'MultiPoint', Position[]>
export type MultiLineString = Shape<'MultiLineString', Position[][]>
export type MultiPolygon = Shape<'MultiPolygon', Position[][][]>
export interface GeometryCollection extends Spatial {
  type: 'GeometryCollection'
  geometries: Geometry[]
}
export type Geometry =
  Point | LineString | Polygon | MultiPoint | MultiLineString | MultiPolygon | GeometryCollection
export interface Feature<
  G extends Geometry | null = Geometry | null,
  P extends Properties = Properties,
> extends Spatial {
  type: 'Feature'
  geometry: G
  properties: P
  id?: string | number
}
export interface FeatureCollection<
  G extends Geometry | null = Geometry | null,
  P extends Properties = Properties,
> extends Spatial {
  type: 'FeatureCollection'
  features: Feature<G, P>[]
}
export type GeoJSON = Geometry | Feature | FeatureCollection
export type ShapeInput = Geometry | Feature

export class GisError extends Error {
  override name = 'GisError'
  constructor(
    message: string,
    readonly path = '$',
    options?: ErrorOptions,
  ) {
    super(path + ': ' + message, options)
  }
}

function ensure(ok: unknown, message: string, path: string): asserts ok {
  if (!ok) throw new GisError(message, path)
}

export function finite(n: number, name: string): number {
  if (!Number.isFinite(n)) throw new GisError('expected a finite number', name)
  return n
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function checkPosition(value: unknown, path = '$', geographic = false): asserts value is Position {
  ensure(
    Array.isArray(value) && (value.length === 2 || value.length === 3),
    'expected [x, y] or [x, y, z]',
    path,
  )
  for (let i = 0; i < value.length; i++) finite(value[i], path + '[' + i + ']')
  if (geographic)
    ensure(Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90, 'longitude or latitude out of range', path)
}

export function checkBBox(value: unknown, path = 'bbox'): asserts value is BBox {
  ensure(Array.isArray(value) && value.length === 4, 'expected [minX, minY, maxX, maxY]', path)
  for (let i = 0; i < 4; i++) finite(value[i], path + '[' + i + ']')
  ensure(value[0] <= value[2] && value[1] <= value[3], 'expected ordered planar bounds', path)
}

export interface ValidationOptions {
  /** Check longitude and latitude ranges in addition to structural constraints. */
  geographic?: boolean
}

/** Validate at the input boundary. Errors identify the first offending path. */
export function assertGeoJSON(value: unknown, options: ValidationOptions = {}): asserts value is GeoJSON {
  const { geographic = false } = options
  function visit(v: unknown, path: string, kind: 'any' | 'feature' | 'geometry', depth: number) {
    ensure(depth <= 64, 'maximum geometry nesting exceeded', path)
    ensure(isObject(v), 'expected a GeoJSON object', path)
    if (v.bbox !== undefined) {
      const b = v.bbox
      const key = path + '.bbox'
      ensure(Array.isArray(b) && (b.length === 4 || b.length === 6), 'expected four or six bounds', key)
      const n = b.length / 2
      for (let i = 0; i < b.length; i++) finite(b[i], key + '[' + i + ']')
      for (let i = 1; i < n; i++) ensure(b[i] <= b[i + n], 'inverted bounds', key)
      if (geographic) {
        checkPosition(b.slice(0, n), key, true)
        checkPosition(b.slice(n), key, true)
      }
    }
    if (kind === 'feature') ensure(v.type === 'Feature', 'expected Feature', path)
    if (v.type === 'FeatureCollection') {
      ensure(
        kind === 'any' && Array.isArray(v.features),
        'expected a top-level array of features',
        path + '.features',
      )
      ensure(
        !('geometry' in v || 'properties' in v || 'coordinates' in v || 'geometries' in v),
        'unexpected geometry or feature member',
        path,
      )
      for (const [i, child] of v.features.entries())
        visit(child, path + '.features[' + i + ']', 'feature', depth + 1)
      return
    }
    if (v.type === 'Feature') {
      ensure(kind !== 'geometry', 'expected geometry', path)
      ensure(
        !('features' in v || 'coordinates' in v || 'geometries' in v),
        'unexpected collection or geometry member',
        path,
      )
      ensure(
        v.properties === null || isObject(v.properties),
        'expected an object or null',
        path + '.properties',
      )
      if (v.id !== undefined)
        ensure(
          typeof v.id === 'string' || Number.isFinite(v.id),
          'expected a string or finite number',
          path + '.id',
        )
      if (v.geometry !== null) visit(v.geometry, path + '.geometry', 'geometry', depth + 1)
      return
    }
    ensure(!('features' in v || 'geometry' in v || 'properties' in v), 'unexpected feature member', path)
    if (v.type === 'GeometryCollection') {
      ensure(
        !('coordinates' in v) && Array.isArray(v.geometries),
        'expected an array of geometries',
        path + '.geometries',
      )
      for (const [i, g] of v.geometries.entries())
        visit(g, path + '.geometries[' + i + ']', 'geometry', depth + 1)
      return
    }
    ensure(!('geometries' in v), 'unexpected geometries member', path)
    let dimension: number | undefined
    function coordinate(c: unknown, p: string) {
      checkPosition(c, p, geographic)
      dimension ??= c.length
      ensure(c.length === dimension, 'mixed coordinate dimensions', p)
    }
    function list(a: unknown, p: string, min: number, fn: (item: unknown, key: string) => void) {
      ensure(Array.isArray(a) && a.length >= min, 'expected an array with at least ' + min + ' elements', p)
      for (const [i, c] of a.entries()) fn(c, p + '[' + i + ']')
    }
    function line(a: unknown, p: string) {
      list(a, p, 2, coordinate)
    }
    function ring(a: unknown, p: string) {
      list(a, p, 4, coordinate)
      const pts = a as Position[]
      ensure(
        pts[0].every((x, i) => x === pts[pts.length - 1][i]),
        'ring must be closed',
        p,
      )
    }
    function poly(a: unknown, p: string) {
      list(a, p, 1, ring)
    }
    const c = v.coordinates,
      p = path + '.coordinates'
    switch (v.type) {
      case 'Point':
        coordinate(c, p)
        break
      case 'LineString':
        line(c, p)
        break
      case 'Polygon':
        poly(c, p)
        break
      case 'MultiPoint':
        list(c, p, 0, coordinate)
        break
      case 'MultiLineString':
        list(c, p, 0, line)
        break
      case 'MultiPolygon':
        list(c, p, 0, poly)
        break
      default:
        throw new GisError('unknown GeoJSON type', path + '.type')
    }
  }
  visit(value, '$', 'any', 0)
}

export interface ParseOptions extends ValidationOptions {
  /** Preserve large integer literals in feature properties as exact decimal strings. */
  preserveIntegerProperties?: boolean
}

function decodeGeoJSON(text: string, preserveIntegerProperties = false): unknown {
  // IDs are object members. Property values can also occur inside arrays.
  const candidate = preserveIntegerProperties ? /(?:[,:]|\[)\s*-?\d{16,}\s*[,}\]]/ : /:\s*-?\d{16,}\s*[,}]/
  if (!candidate.test(text)) {
    return JSON.parse(text)
  }

  // The reviver sees children before their parents. Keep the digits by holder
  // until we can distinguish feature properties from geometry and foreign members.
  const integers = new WeakMap<object, Map<string, string>>()
  function capture(this: object, key: string, value: unknown, context?: { source?: string }) {
    if (
      (key === 'id' || preserveIntegerProperties) &&
      typeof value === 'number' &&
      !Number.isSafeInteger(value) &&
      context?.source &&
      /^-?\d+$/.test(context.source)
    ) {
      const fields = integers.get(this) ?? new Map<string, string>()
      fields.set(key, context.source)
      integers.set(this, fields)
    }
    return value
  }
  const obj: unknown = JSON.parse(text, capture)
  function restoreProperties(value: unknown) {
    if (value === null || typeof value !== 'object') {
      return
    }
    const record = value as Record<string, unknown>
    for (const [key, source] of integers.get(value) ?? []) {
      record[key] = source
    }
    for (const child of Object.values(record)) {
      restoreProperties(child)
    }
  }
  function restore(row: unknown) {
    if (isObject(row) && row.type === 'Feature') {
      const id = integers.get(row)?.get('id')
      if (id !== undefined) {
        row.id = id
      }
      if (preserveIntegerProperties) {
        restoreProperties(row.properties)
      }
    }
  }
  if (isObject(obj) && obj.type === 'FeatureCollection' && Array.isArray(obj.features)) {
    obj.features.forEach(restore)
  } else {
    restore(obj)
  }
  return obj
}

export function parseGeoJSON(text: string, options?: ParseOptions): GeoJSON {
  const obj = decodeGeoJSON(text.replace(/^\uFEFF/, ''), options?.preserveIntegerProperties)
  assertGeoJSON(obj, options)
  return obj
}
export function isGeoJSON(value: unknown, options?: ValidationOptions): value is GeoJSON {
  try {
    assertGeoJSON(value, options)
    return true
  } catch {
    return false
  }
}
function checked<T extends GeoJSON>(obj: T): T {
  assertGeoJSON(obj)
  return obj
}
export function point(coordinates: Position): Point {
  return checked({ type: 'Point', coordinates })
}
export function lineString(coordinates: Position[]): LineString {
  return checked({ type: 'LineString', coordinates })
}
export function polygon(coordinates: Position[][]): Polygon {
  return checked({ type: 'Polygon', coordinates })
}
export function multiPoint(coordinates: Position[]): MultiPoint {
  return checked({ type: 'MultiPoint', coordinates })
}
export function multiLineString(coordinates: Position[][]): MultiLineString {
  return checked({ type: 'MultiLineString', coordinates })
}
export function multiPolygon(coordinates: Position[][][]): MultiPolygon {
  return checked({ type: 'MultiPolygon', coordinates })
}
export function geometryCollection(geometries: Geometry[]): GeometryCollection {
  return checked({ type: 'GeometryCollection', geometries })
}
export function feature<G extends Geometry | null, P extends Properties = Record<string, unknown>>(
  geometry: G,
  properties: P = {} as P,
  id?: string | number,
): Feature<G, P> {
  return checked({ type: 'Feature', geometry, properties, ...(id === undefined ? {} : { id }) })
}
/** Keep the union of the supplied features so mixed layers preserve per-row types. */
export function featureCollection<F extends Feature>(
  features: F[],
): { type: 'FeatureCollection'; features: F[]; bbox?: Bounds } {
  return checked({ type: 'FeatureCollection', features })
}
export function asFeatures(obj: GeoJSON): Feature[] {
  if (obj.type === 'FeatureCollection') return obj.features
  return [obj.type === 'Feature' ? obj : feature(obj)]
}
export function geometryOf(obj: ShapeInput): Geometry {
  if (obj.type !== 'Feature') return obj
  if (!obj.geometry) throw new GisError('expected a feature with geometry')
  return obj.geometry
}
export function* geometries(obj: GeoJSON): Generator<Exclude<Geometry, GeometryCollection>> {
  switch (obj.type) {
    case 'FeatureCollection':
      for (const f of obj.features) yield* geometries(f)
      break
    case 'Feature':
      if (obj.geometry) yield* geometries(obj.geometry)
      break
    case 'GeometryCollection':
      for (const g of obj.geometries) yield* geometries(g)
      break
    default:
      yield obj
  }
}
export function* parts(obj: GeoJSON): Generator<Point | LineString | Polygon> {
  for (const g of geometries(obj)) {
    switch (g.type) {
      case 'MultiPoint':
        for (const coordinates of g.coordinates) yield { type: 'Point', coordinates }
        break
      case 'MultiLineString':
        for (const coordinates of g.coordinates) yield { type: 'LineString', coordinates }
        break
      case 'MultiPolygon':
        for (const coordinates of g.coordinates) yield { type: 'Polygon', coordinates }
        break
      default:
        yield g
    }
  }
}
export function* positions(obj: GeoJSON): Generator<Position> {
  for (const g of parts(obj)) {
    switch (g.type) {
      case 'Point':
        // GeoParquet uses [] for POINT EMPTY, which contributes no position.
        if (g.coordinates.length) {
          yield g.coordinates
        }
        break
      case 'LineString':
        yield* g.coordinates
        break
      case 'Polygon':
        for (const ring of g.coordinates) yield* ring
        break
    }
  }
}
export function bbox(obj: GeoJSON): BBox | null {
  const geometry = obj.type === 'Feature' ? obj.geometry : obj
  if (geometry?.type === 'Point') {
    const [x, y] = geometry.coordinates
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y, x, y]
  }
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity
  for (const [x, y] of positions(obj)) {
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
  }
  return minX === Infinity ? null : [minX, minY, maxX, maxY]
}
export function envelope(bounds: BBox): Polygon {
  checkBBox(bounds)
  const [w, s, e, n] = bounds
  if (w === e || s === n) throw new GisError('a polygon requires positive width and height')
  return polygon([
    [
      [w, s],
      [e, s],
      [e, n],
      [w, n],
      [w, s],
    ],
  ])
}

/** Rebuild coordinates, retain foreign members, and discard bounds invalidated by the mapping. */
export function mapPositions<T extends GeoJSON>(input: T, fn: (position: Position) => Position): T {
  function map(obj: GeoJSON): GeoJSON {
    const copy = { ...obj }
    delete copy.bbox
    const line = (a: Position[]) => a.map((p) => fn(p.slice()))
    const poly = (a: Position[][]) => a.map(line)
    switch (copy.type) {
      case 'FeatureCollection':
        copy.features = copy.features.map((f) => map(f) as Feature)
        break
      case 'Feature':
        copy.geometry = copy.geometry && (map(copy.geometry) as Geometry)
        break
      case 'GeometryCollection':
        copy.geometries = copy.geometries.map((g) => map(g) as Geometry)
        break
      case 'Point':
        copy.coordinates = fn(copy.coordinates.slice())
        break
      case 'MultiPoint':
      case 'LineString':
        copy.coordinates = line(copy.coordinates)
        break
      case 'MultiLineString':
      case 'Polygon':
        copy.coordinates = poly(copy.coordinates)
        break
      case 'MultiPolygon':
        copy.coordinates = copy.coordinates.map(poly)
        break
    }
    return copy
  }
  return checked(map(input) as T)
}
