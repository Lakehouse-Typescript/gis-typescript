import { definitionFor } from './crs.js'
import { asFeatures, assertGeoJSON, bbox, feature, featureCollection, GisError, positions } from './model.js'
import type { BBox, Feature, FeatureCollection, GeoJSON, Geometry, Polygon, Position } from './model.js'
import { signedArea } from './geodesy.js'
import { covers, locatePoint } from './topology.js'
import { capacity, containingPoint, pack } from './rtree.js'
import { readDBF, writeDBF } from './dbf.js'

export interface Shapefile {
  shp: Uint8Array
  shx: Uint8Array
  dbf: Uint8Array
  cpg: string
  prj?: string
}
export type ShapefileInput = Pick<Shapefile, 'shp'> & Partial<Omit<Shapefile, 'shp'>>

function viewOf(b: Uint8Array) {
  return new DataView(b.buffer, b.byteOffset, b.byteLength)
}
function readHeader(view: DataView, label: string) {
  if (
    view.byteLength < 100 ||
    view.getInt32(0) !== 9994 ||
    view.getInt32(28, true) !== 1000 ||
    view.getInt32(24) * 2 !== view.byteLength
  ) {
    throw new GisError('invalid header or file size', label)
  }
  const type = view.getInt32(32, true)
  if (![0, 1, 3, 5, 8, 11, 13, 15, 18].includes(type))
    throw new GisError('unsupported shape type ' + type, label)
  return type
}
function enclosesHole(shell: Position[], hole: Position[]): boolean {
  const polygon: Polygon = { type: 'Polygon', coordinates: [shell] }
  const location = locatePoint(hole[0], polygon)
  // Two shells can share the starting vertex. Check the whole hole in that case.
  if (location === 'boundary') {
    return covers(polygon, { type: 'Polygon', coordinates: [hole] })
  }
  return location === 'interior'
}

function polygons(rings: Position[][]): Geometry {
  type Shell = { area: number; rings: Position[][] }
  const shells: Shell[] = []
  const holes: { area: number; ring: Position[] }[] = []
  for (const ring of rings) {
    const area = signedArea(ring)
    if (!area) {
      throw new GisError('zero-area polygon ring', 'SHP')
    }
    if (area < 0) {
      shells.push({ area: -area, rings: [ring.reverse()] })
    } else {
      holes.push({ area, ring: ring.reverse() })
    }
  }
  // Avoid building a tree for small records or a handful of holes. Index only
  // outer rings so attaching holes never changes a later lookup.
  const tree =
    shells.length > capacity && holes.length > capacity
      ? pack(
          shells.map(({ rings }, index) => ({
            bounds: bbox({ type: 'LineString', coordinates: rings[0] })!,
            index,
          })),
        )
      : undefined

  // A multipart feature can contain islands. Attach each hole to its smallest enclosing shell.
  for (const hole of holes) {
    let owner: Shell | undefined
    const candidates = tree ? containingPoint(tree, hole.ring[0]).map((i) => shells[i]) : shells
    for (const shell of candidates) {
      if (shell.area <= hole.area || (owner && shell.area >= owner.area)) {
        continue
      }
      if (enclosesHole(shell.rings[0], hole.ring)) {
        owner = shell
      }
    }
    if (!owner) {
      throw new GisError('hole has no enclosing clockwise shell', 'SHP')
    }
    owner.rings.push(hole.ring)
  }
  return shells.length === 1
    ? { type: 'Polygon', coordinates: shells[0].rings }
    : { type: 'MultiPolygon', coordinates: shells.map((shell) => shell.rings) }
}
function readRecord(view: DataView, type: number): Geometry | null {
  const code = view.getInt32(0, true)
  if (code === 0 && view.byteLength === 4) return null
  if (code !== type || code === 0) throw new GisError('record type differs from header', 'SHP')
  const z = type > 10,
    base = type % 10
  const xy = (offset: number) => [view.getFloat64(offset, true), view.getFloat64(offset + 8, true)]
  if (base === 1) {
    if (z ? ![28, 36].includes(view.byteLength) : view.byteLength !== 20)
      throw new GisError('invalid point size', 'SHP')
    const coordinates = xy(4)
    if (z) coordinates.push(view.getFloat64(20, true))
    return { type: 'Point', coordinates }
  }
  if (view.byteLength < (base === 8 ? 40 : 44)) throw new GisError('truncated multipart record', 'SHP')
  const partCount = base === 8 ? 0 : view.getInt32(36, true)
  const count = view.getInt32(base === 8 ? 36 : 40, true)
  const start = base === 8 ? 40 : 44 + 4 * partCount
  const zOffset = start + count * 16 + 16
  const expected = z ? zOffset + count * 8 : start + count * 16
  if (
    count < 1 ||
    (base !== 8 && (partCount < 1 || partCount > count)) ||
    (view.byteLength !== expected && !(z && view.byteLength === expected + 16 + count * 8))
  ) {
    throw new GisError('inconsistent part count or record length', 'SHP')
  }
  const points: Position[] = Array.from({ length: count }, (_, i) => {
    const p = xy(start + 16 * i)
    if (z) p.push(view.getFloat64(zOffset + 8 * i, true))
    return p
  })
  if (base === 8) return { type: 'MultiPoint', coordinates: points }
  const parts: Position[][] = []
  for (let i = 0; i < partCount; i++) {
    const from = view.getInt32(44 + 4 * i, true)
    const to = i + 1 === partCount ? count : view.getInt32(48 + 4 * i, true)
    if ((i === 0 && from !== 0) || from < 0 || to <= from || to > count)
      throw new GisError('invalid part offsets', 'SHP')
    parts.push(points.slice(from, to))
  }
  if (base === 5) return polygons(parts)
  return parts.length === 1
    ? { type: 'LineString', coordinates: parts[0] }
    : { type: 'MultiLineString', coordinates: parts }
}

/** Read SHP coordinates in their original CRS, with optional index and attributes. */
export function readShapefile(input: ShapefileInput): FeatureCollection {
  const shp = viewOf(input.shp),
    type = readHeader(shp, 'SHP')
  const shx = input.shx && viewOf(input.shx)
  if (shx && readHeader(shx, 'SHX') !== type) throw new GisError('shape type differs from SHP', 'SHX')
  const attributes = input.dbf && readDBF(input.dbf, input.cpg)
  const features: Feature[] = []
  let offset = 100,
    i = 0
  while (offset < shp.byteLength) {
    if (offset + 12 > shp.byteLength) throw new GisError('truncated record header', 'SHP')
    const size = shp.getInt32(offset + 4) * 2
    if (size < 4 || offset + 8 + size > shp.byteLength)
      throw new GisError('invalid record size', 'SHP record ' + i)
    if (
      shx &&
      (108 + i * 8 > shx.byteLength ||
        shx.getInt32(100 + 8 * i) * 2 !== offset ||
        shx.getInt32(104 + 8 * i) * 2 !== size)
    ) {
      throw new GisError('index differs from record', 'SHX record ' + i)
    }
    const geometry = readRecord(new DataView(shp.buffer, shp.byteOffset + offset + 8, size), type)
    const row = attributes?.[i]
    if (row !== null) features.push(feature(geometry, row ?? {}, i))
    offset += size + 8
    i++
  }
  if (shx && shx.byteLength !== 100 + 8 * i) throw new GisError('record count differs from SHP', 'SHX')
  if (attributes && attributes.length !== i) throw new GisError('record count differs from SHP', 'DBF')
  return featureCollection(features)
}

function writeBounds(view: DataView, start: number, box: BBox) {
  box.forEach((v, i) => view.setFloat64(start + 8 * i, v, true))
}
function file(size: number, type: number, bounds: BBox) {
  const bytes = new Uint8Array(size),
    v = viewOf(bytes)
  v.setInt32(0, 9994)
  v.setInt32(24, size / 2)
  v.setInt32(28, 1000, true)
  v.setInt32(32, type, true)
  writeBounds(v, 36, bounds)
  return bytes
}
function oriented(rings: Position[][]): Position[][] {
  return rings.map((ring, i) => {
    const area = signedArea(ring)
    if (!area) throw new GisError('zero-area polygon ring', 'SHP')
    const clockwise = area < 0
    const shell = i === 0
    return clockwise === shell ? ring : ring.slice().reverse()
  })
}
function record(g: Geometry | null): Uint8Array {
  if (!g) return new Uint8Array(4)
  const bounds = bbox(g)
  if (!bounds) throw new GisError('use null for empty shapes', 'SHP')
  const hasZ = positions(g).next().value?.length === 3
  function writePoint(view: DataView, offset: number, p: Position) {
    view.setFloat64(offset, p[0], true)
    view.setFloat64(offset + 8, p[1], true)
  }
  if (g.type === 'Point') {
    const bytes = new Uint8Array(hasZ ? 36 : 20)
    bytes[0] = hasZ ? 11 : 1
    if (hasZ) {
      viewOf(bytes).setFloat64(20, g.coordinates[2], true)
      viewOf(bytes).setFloat64(28, -1e39, true)
    }
    writePoint(viewOf(bytes), 4, g.coordinates)
    return bytes
  }
  let parts: Position[][], type: number
  switch (g.type) {
    case 'MultiPoint':
      parts = [g.coordinates]
      type = 8
      break
    case 'LineString':
      parts = [g.coordinates]
      type = 3
      break
    case 'MultiLineString':
      parts = g.coordinates
      type = 3
      break
    case 'Polygon':
      parts = oriented(g.coordinates)
      type = 5
      break
    case 'MultiPolygon':
      parts = g.coordinates.flatMap(oriented)
      type = 5
      break
    case 'GeometryCollection':
      throw new GisError('expected one shape family per file', 'SHP')
  }
  const count = parts.reduce((n, p) => n + p.length, 0)
  const start = type === 8 ? 40 : 44 + parts.length * 4
  const zStart = start + 16 * count
  const bytes = new Uint8Array(zStart + (hasZ ? 16 + 8 * count : 0)),
    v = viewOf(bytes)
  v.setInt32(0, type + (hasZ ? 10 : 0), true)
  writeBounds(v, 4, bounds)
  if (type !== 8) v.setInt32(36, parts.length, true)
  v.setInt32(type === 8 ? 36 : 40, count, true)
  let cursor = 0,
    minZ = Infinity,
    maxZ = -Infinity
  for (const [i, path] of parts.entries()) {
    if (type !== 8) v.setInt32(44 + 4 * i, cursor, true)
    for (const p of path) {
      writePoint(v, start + 16 * cursor, p)
      if (hasZ) {
        minZ = Math.min(minZ, p[2])
        maxZ = Math.max(maxZ, p[2])
        v.setFloat64(zStart + 16 + 8 * cursor, p[2], true)
      }
      cursor++
    }
  }
  if (hasZ) {
    v.setFloat64(zStart, minZ, true)
    v.setFloat64(zStart + 8, maxZ, true)
  }
  return bytes
}

/** Create an XY or XYZ SHP/SHX/DBF set in memory. Names and numeric values must fit their DBF fields. */
export function writeShapefile(
  input: GeoJSON,
  options: { srsId?: number; definition?: string } = {},
): Shapefile {
  const prj = options.definition ?? (options.srsId === undefined ? undefined : definitionFor(options.srsId))
  if (options.srsId !== undefined && !prj)
    throw new GisError('supply a WKT definition for SRS ' + options.srsId)
  assertGeoJSON(input)
  const features = asFeatures(input)
  let type = 0,
    size = 100
  const records = features.map((f) => {
    const bytes = record(f.geometry)
    if (type && bytes[0] && type !== bytes[0]) throw new GisError('expected one shape family per file', 'SHP')
    type = type || bytes[0]
    size += 8 + bytes.length
    return bytes
  })
  if (size > 0x7fffffff) throw new GisError('SHP output exceeds 2 GiB')
  const bounds = bbox(input) ?? [0, 0, 0, 0]
  const shp = file(size, type, bounds),
    shx = file(100 + records.length * 8, type, bounds)
  const data = viewOf(shp),
    index = viewOf(shx)
  if (type > 10) {
    let minZ = Infinity,
      maxZ = -Infinity
    for (const p of positions(input)) {
      minZ = Math.min(minZ, p[2])
      maxZ = Math.max(maxZ, p[2])
    }
    for (const view of [data, index]) {
      view.setFloat64(68, minZ, true)
      view.setFloat64(76, maxZ, true)
      view.setFloat64(84, -1e39, true)
      view.setFloat64(92, -1e39, true)
    }
  }
  let offset = 100
  for (const [i, bytes] of records.entries()) {
    index.setInt32(100 + i * 8, offset / 2)
    index.setInt32(104 + i * 8, bytes.length / 2)
    data.setInt32(offset, i + 1)
    data.setInt32(offset + 4, bytes.length / 2)
    shp.set(bytes, offset + 8)
    offset += 8 + bytes.length
  }
  return { shp, shx, dbf: writeDBF(features), cpg: 'UTF-8', ...(prj ? { prj } : {}) }
}
