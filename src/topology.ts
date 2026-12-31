import GeoJSONReader from 'jsts/org/locationtech/jts/io/GeoJSONReader.js'
import GeoJSONWriter from 'jsts/org/locationtech/jts/io/GeoJSONWriter.js'
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js'
import type JtsGeometry from 'jsts/org/locationtech/jts/geom/Geometry.js'
import Distance from 'jsts/org/locationtech/jts/algorithm/Distance.js'
import Orientation from 'jsts/org/locationtech/jts/algorithm/Orientation.js'
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js'
import OverlayOp from 'jsts/org/locationtech/jts/operation/overlay/OverlayOp.js'
import UnaryUnionOp from 'jsts/org/locationtech/jts/operation/union/UnaryUnionOp.js'
import BufferOp from 'jsts/org/locationtech/jts/operation/buffer/BufferOp.js'
import IsValidOp from 'jsts/org/locationtech/jts/operation/valid/IsValidOp.js'
import DistanceOp from 'jsts/org/locationtech/jts/operation/distance/DistanceOp.js'
import Centroid from 'jsts/org/locationtech/jts/algorithm/Centroid.js'
import InteriorPoint from 'jsts/org/locationtech/jts/algorithm/InteriorPoint.js'
import ConvexHull from 'jsts/org/locationtech/jts/algorithm/ConvexHull.js'
import TopologyPreservingSimplifier from 'jsts/org/locationtech/jts/simplify/TopologyPreservingSimplifier.js'
import {
  asFeatures,
  assertGeoJSON,
  checkPosition,
  envelope,
  finite,
  geometryCollection,
  geometryOf,
  GisError,
  mapPositions,
  parts,
  point,
} from './model.js'
import type { BBox, GeoJSON, Geometry, MultiPolygon, Point, Polygon, Position, ShapeInput } from './model.js'
import { signedArea } from './geodesy.js'

const reader = new GeoJSONReader(new GeometryFactory())
const writer = new GeoJSONWriter()
type NativeGeometry = JtsGeometry & { isEmpty(): boolean }
function read(obj: GeoJSON): NativeGeometry {
  const g =
    obj.type === 'FeatureCollection'
      ? {
          type: 'GeometryCollection',
          geometries: obj.features.flatMap((f) => (f.geometry ? [f.geometry] : [])),
        }
      : geometryOf(obj)
  return reader.read(g)
}

/** Orient shells counterclockwise and holes clockwise while retaining elevations and attributes. */
export function rewind<T extends GeoJSON>(obj: T): T {
  const copy = mapPositions(obj, (p) => p)
  for (const part of parts(copy))
    if (part.type === 'Polygon') {
      for (const [i, ring] of part.coordinates.entries()) {
        const clockwise = signedArea(ring) < 0
        const shell = i === 0
        if (clockwise === shell) ring.reverse()
      }
    }
  return copy
}
function write(g: NativeGeometry | null): Geometry {
  if (!g || g.isEmpty()) return geometryCollection([])
  const result: Geometry = writer.write(g)
  return rewind(mapPositions(result, (p) => p.slice(0, 2)))
}

export type Location = 'interior' | 'boundary' | 'exterior'
function locateInRing([x, y]: Position, ring: Position[]): Location {
  let inside = false
  for (let i = 1; i < ring.length; i++) {
    const [ax, ay] = ring[i - 1],
      [bx, by] = ring[i]
    if (y < Math.min(ay, by) || y > Math.max(ay, by) || x > Math.max(ax, bx)) continue
    const side = Orientation.index({ x: ax, y: ay }, { x: bx, y: by }, { x, y })
    if (side === 0 && x >= Math.min(ax, bx)) return 'boundary'
    // A half-open vertical interval counts a ray through a shared vertex only once.
    const straddles = ay > y ? by <= y : by > y
    const crossesRight = by > ay ? side > 0 : side < 0
    if (straddles && crossesRight) inside = !inside
  }
  return inside ? 'interior' : 'exterior'
}
export function locatePoint(p: Position, g: Polygon | MultiPolygon): Location {
  checkPosition(p)
  let boundary = false
  for (const rings of g.type === 'Polygon' ? [g.coordinates] : g.coordinates) {
    let location = locateInRing(p, rings[0])
    for (let i = 1; i < rings.length && location === 'interior'; i++) {
      const hole = locateInRing(p, rings[i])
      if (hole === 'interior') location = 'exterior'
      if (hole === 'boundary') location = 'boundary'
    }
    if (location === 'interior') return location
    if (location === 'boundary') boundary = true
  }
  return boundary ? 'boundary' : 'exterior'
}
export function pointInPolygon(p: Position, g: Polygon | MultiPolygon, includeBoundary = true): boolean {
  const location = locatePoint(p, g)
  return location === 'interior' || (includeBoundary && location === 'boundary')
}

export const predicates = [
  'intersects',
  'contains',
  'within',
  'covers',
  'coveredBy',
  'equals',
  'touches',
  'overlaps',
  'crosses',
  'disjoint',
] as const
export type Predicate = (typeof predicates)[number]
export function matches(left: ShapeInput, right: ShapeInput, predicate: Predicate): boolean {
  const a = geometryOf(left),
    b = geometryOf(right)
  if (!predicates.includes(predicate)) throw new GisError('unknown spatial predicate ' + predicate)
  if (a.type === 'Point' && b.type === 'Point') {
    const same = a.coordinates[0] === b.coordinates[0] && a.coordinates[1] === b.coordinates[1]
    if (predicate === 'disjoint') return !same
    return same && predicate !== 'overlaps' && predicate !== 'crosses' && predicate !== 'touches'
  }
  if (a.type === 'Point' && (b.type === 'Polygon' || b.type === 'MultiPolygon')) {
    const side = locatePoint(a.coordinates, b)
    switch (predicate) {
      case 'within':
        return side === 'interior'
      case 'intersects':
      case 'coveredBy':
        return side !== 'exterior'
      case 'disjoint':
        return side === 'exterior'
      case 'touches':
        return side === 'boundary'
      default:
        return false
    }
  }
  if (b.type === 'Point' && (a.type === 'Polygon' || a.type === 'MultiPolygon')) {
    return matches(b, a, reversePredicate(predicate))
  }
  const l = read(a),
    r = read(b)
  if (l.isEmpty() || r.isEmpty())
    return predicate === 'disjoint' || (predicate === 'equals' && l.isEmpty() && r.isEmpty())
  if (
    (a.type === 'GeometryCollection' || b.type === 'GeometryCollection') &&
    predicate !== 'intersects' &&
    predicate !== 'disjoint'
  ) {
    throw new GisError('use intersects or disjoint for heterogeneous geometry collections')
  }
  switch (predicate) {
    case 'within':
      return RelateOp.contains(r, l)
    case 'coveredBy':
      return RelateOp.covers(r, l)
    case 'equals':
      return RelateOp.equalsTopo(l, r)
    default:
      return RelateOp[predicate](l, r)
  }
}
export function reversePredicate(p: Predicate): Predicate {
  switch (p) {
    case 'covers':
      return 'coveredBy'
    case 'coveredBy':
      return 'covers'
    case 'contains':
      return 'within'
    case 'within':
      return 'contains'
    default:
      return p
  }
}
export const intersects = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'intersects')
export const disjoint = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'disjoint')
export const within = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'within')
export const contains = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'contains')
export const covers = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'covers')
export const coveredBy = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'coveredBy')
export const equals = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'equals')
export const touches = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'touches')
export const crosses = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'crosses')
export const overlaps = (a: ShapeInput, b: ShapeInput) => matches(a, b, 'overlaps')

/** Return the nine entries of the DE-9IM matrix in row-major order. */
export function relate(a: ShapeInput, b: ShapeInput): string {
  return RelateOp.relate(read(a), read(b)).toString()
}

export interface GeometryProblem {
  reason: string
  position?: Position
  featureIndex?: number
}
export function validityProblem(obj: GeoJSON): GeometryProblem | null {
  assertGeoJSON(obj)
  for (const [i, f] of asFeatures(obj).entries()) {
    if (!f.geometry) continue
    const error = new IsValidOp(read(f)).getValidationError()
    if (error) {
      const p = error.getCoordinate()
      return {
        reason: error.getMessage(),
        ...(p ? { position: [p.x, p.y] } : {}),
        ...(obj.type === 'FeatureCollection' ? { featureIndex: i } : {}),
      }
    }
  }
  return null
}
export function isValid(obj: unknown): obj is GeoJSON {
  try {
    assertGeoJSON(obj)
    return validityProblem(obj) === null
  } catch {
    return false
  }
}

function distanceToSegment([x, y]: Position, [ax, ay]: Position, [bx, by]: Position): number {
  if (ax === bx || ay === by) {
    // The segment fills its bounding box. Avoid dividing by its squared length
    // and multiplying back, which can move an exact match outside a radius.
    const dx = Math.max(0, Math.min(ax, bx) - x, x - Math.max(ax, bx))
    const dy = Math.max(0, Math.min(ay, by) - y, y - Math.max(ay, by))
    return Math.hypot(dx, dy)
  }
  // Use the same distance as a point at either endpoint, including for ties.
  const dx = bx - ax
  const dy = by - ay
  if ((x - ax) * dx + (y - ay) * dy <= 0) {
    return Math.hypot(x - ax, y - ay)
  }
  if ((x - bx) * dx + (y - by) * dy >= 0) {
    return Math.hypot(x - bx, y - by)
  }
  return Distance.pointToLinePerpendicular({ x, y }, { x: ax, y: ay }, { x: bx, y: by })
}

function distanceToPath(p: Position, path: Position[]): number {
  let best = Infinity
  for (let i = 1; i < path.length; i++) {
    const d = distanceToSegment(p, path[i - 1], path[i])
    if (d < best) {
      best = d
    }
    if (best === 0) {
      break
    }
  }
  return best
}

function distanceFromPoint(p: Position, geometry: Geometry): number {
  let best = Infinity
  for (const part of parts(geometry)) {
    if (part.type === 'Point') {
      best = Math.min(best, Math.hypot(p[0] - part.coordinates[0], p[1] - part.coordinates[1]))
    } else if (part.type === 'LineString') {
      best = Math.min(best, distanceToPath(p, part.coordinates))
    } else {
      if (locatePoint(p, part) !== 'exterior') {
        return 0
      }
      for (const ring of part.coordinates) {
        best = Math.min(best, distanceToPath(p, ring))
      }
    }
    if (best === 0) {
      break
    }
  }
  return best
}

export function planarDistance(a: ShapeInput, b: ShapeInput): number {
  const g = geometryOf(a),
    h = geometryOf(b)
  if (g.type === 'Point' && h.type === 'Point') {
    return Math.hypot(g.coordinates[0] - h.coordinates[0], g.coordinates[1] - h.coordinates[1])
  }
  if (g.type === 'Point') {
    return distanceFromPoint(g.coordinates, h)
  }
  if (h.type === 'Point') {
    return distanceFromPoint(h.coordinates, g)
  }
  const l = read(g),
    r = read(h)
  return l.isEmpty() || r.isEmpty() ? Infinity : DistanceOp.distance(l, r)
}
export function nearestPoints(a: ShapeInput, b: ShapeInput): [Position, Position] | null {
  const l = read(a),
    r = read(b)
  if (l.isEmpty() || r.isEmpty()) return null
  const [p, q] = DistanceOp.nearestPoints(l, r)
  return [
    [p.x, p.y],
    [q.x, q.y],
  ]
}
export function centroid(input: GeoJSON): Point | null {
  const p = Centroid.getCentroid(read(input))
  return p ? point([p.x, p.y]) : null
}
export function pointOnSurface(input: GeoJSON): Point | null {
  const p = InteriorPoint.getInteriorPoint(read(input))
  return p ? point([p.x, p.y]) : null
}
export function convexHull(input: GeoJSON): Geometry {
  return write(new ConvexHull(read(input)).getConvexHull())
}
export function simplify(input: ShapeInput, tolerance: number): Geometry {
  if (finite(tolerance, 'tolerance') < 0) throw new GisError('expected non-negative tolerance')
  return write(TopologyPreservingSimplifier.simplify(read(input), tolerance))
}
export function buffer(input: ShapeInput, radius: number, quadrantSegments = 8): Geometry {
  if (!Number.isInteger(quadrantSegments) || quadrantSegments < 1 || quadrantSegments > 4096)
    throw new GisError('expected 1 to 4096 segments per quadrant')
  return write(BufferOp.bufferOp(read(input), finite(radius, 'radius'), quadrantSegments))
}
export function dissolve(input: GeoJSON): Geometry {
  const g = read(input)
  return g.isEmpty() ? geometryCollection([]) : write(UnaryUnionOp.union(g))
}
function overlay(
  a: ShapeInput,
  b: ShapeInput,
  operation: 'union' | 'intersection' | 'difference' | 'symDifference',
): Geometry {
  const l = read(a),
    r = read(b)
  if (l.isEmpty() || r.isEmpty()) {
    if (operation === 'intersection' || (operation === 'difference' && l.isEmpty()))
      return geometryCollection([])
    return write(l.isEmpty() ? r : l)
  }
  if (l.isGeometryCollection() || r.isGeometryCollection())
    throw new GisError('overlay requires single or multi geometries')
  return write(OverlayOp[operation](l, r))
}
export const union = (a: ShapeInput, b: ShapeInput) => overlay(a, b, 'union')
export const intersection = (a: ShapeInput, b: ShapeInput) => overlay(a, b, 'intersection')
export const difference = (a: ShapeInput, b: ShapeInput) => overlay(a, b, 'difference')
export const symmetricDifference = (a: ShapeInput, b: ShapeInput) => overlay(a, b, 'symDifference')
export const clip = (a: ShapeInput, bounds: BBox) => intersection(a, envelope(bounds))
