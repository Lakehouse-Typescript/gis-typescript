import GeographicLib from 'geographiclib-geodesic'
import proj4 from 'proj4'
import { planarHypot } from './planar.js'
import { checkPosition, finite, GisError, mapPositions, parts, polygon, positions } from './model.js'
import type { BBox, GeoJSON, LineString, Polygon, Position } from './model.js'

const earth = GeographicLib.Geodesic.WGS84
export type CRS = number | string

function resolveCRS(crs: CRS): string {
  const code = String(crs).trim()
  if (/^(?:EPSG:)?\d+$/i.test(code)) {
    const id = Number(code.split(':').pop())
    if (!Number.isSafeInteger(id) || id <= 0) throw new GisError('invalid EPSG identifier')
    if ((id >= 32601 && id <= 32660) || (id >= 32701 && id <= 32760)) {
      return '+proj=utm +zone=' + (id % 100) + (id >= 32700 ? ' +south' : '') + ' +datum=WGS84 +units=m'
    }
    return 'EPSG:' + id
  }
  if (['CRS:84', 'OGC:CRS84', 'WGS84'].includes(code.toUpperCase())) return 'EPSG:4326'
  return code
}

/** Build one reusable horizontal transform. Z passes through unchanged. */
export function projection(from: CRS, to: CRS): (p: Position) => Position {
  const source = resolveCRS(from),
    target = resolveCRS(to)
  try {
    const transform = proj4(source, target)
    return (p: Position) => {
      checkPosition(p, 'position', source === 'EPSG:4326')
      if (source === 'EPSG:4326' && target === 'EPSG:3857' && Math.abs(p[1]) === 90) {
        throw new GisError('Web Mercator is undefined at the poles')
      }
      const [x, y] = transform.forward([p[0], p[1]])
      const out = [x, y, ...p.slice(2)]
      if (target === 'EPSG:4326') {
        // Radians converted to degrees can land a few ulps beyond a geographic boundary.
        if (Math.abs(x) > 180 && Math.abs(x) <= 180 + 1e-12) out[0] = Math.sign(x) * 180
        if (Math.abs(y) > 90 && Math.abs(y) <= 90 + 1e-12) out[1] = Math.sign(y) * 90
      }
      checkPosition(out, 'transformed position', target === 'EPSG:4326')
      return out
    }
  } catch (cause) {
    throw new GisError('cannot construct projection from ' + from + ' to ' + to, 'crs', { cause })
  }
}
export function reproject<T extends GeoJSON>(obj: T, from: CRS, to: CRS): T {
  return mapPositions(obj, projection(from, to))
}

/** WGS84 UTM zone, including the Norway and Svalbard exceptions. */
export function utmZone(p: Position): number {
  checkPosition(p, 'position', true)
  const [lon, lat] = p
  if (lat < -80 || lat > 84) throw new GisError('UTM covers latitudes from 80°S to 84°N')
  // All zone edges are whole degrees. Adding 180 first can round a point
  // just west of a meridian onto the meridian itself.
  const degree = Math.floor(lon)
  let zone = Math.min(60, Math.floor((degree + 180) / 6) + 1)
  if (lat >= 56 && lat < 64 && lon >= 3 && lon < 12) zone = 32
  if (lat >= 72 && lon >= 0 && lon < 42) zone = lon < 9 ? 31 : lon < 21 ? 33 : lon < 33 ? 35 : 37
  return (lat < 0 ? 32700 : 32600) + zone
}

export interface Geodesic {
  distance: number
  initialBearing: number
  finalBearing: number
}
const positive = (n: number) => ((n % 360) + 360) % 360
/** Solve the WGS84 inverse problem. Distance is in metres and bearings are degrees clockwise from north. */
export function inverse(a: Position, b: Position): Geodesic {
  checkPosition(a, 'start', true)
  checkPosition(b, 'end', true)
  const r = earth.Inverse(a[1], a[0], b[1], b[0])
  return { distance: r.s12!, initialBearing: positive(r.azi1!), finalBearing: positive(r.azi2!) }
}
export function distance(a: Position, b: Position): number {
  return inverse(a, b).distance
}
export function bearing(a: Position, b: Position): number {
  return inverse(a, b).initialBearing
}
export function destination(start: Position, metres: number, azimuth: number): Position {
  checkPosition(start, 'start', true)
  const r = earth.Direct(start[1], start[0], finite(azimuth, 'azimuth'), finite(metres, 'metres'))
  return [r.lon2!, r.lat2!, ...start.slice(2)]
}
export function geodesicCircle(center: Position, radius: number, steps = 64): Polygon {
  if (finite(radius, 'radius') <= 0 || !Number.isInteger(steps) || steps < 3 || steps > 1000000) {
    throw new GisError('expected a positive radius and 3 to 1000000 steps')
  }
  const ring = Array.from({ length: steps }, (_, i) => destination(center, radius, (-360 * i) / steps))
  ring.push(ring[0].slice())
  return polygon([ring])
}

/** Signed shoelace area using local offsets to preserve small areas at large eastings. */
export function signedArea(ring: Position[]): number {
  if (ring.length < 3) return 0
  const [x, y] = ring[0]
  let sum = 0
  for (let i = 1; i < ring.length - 1; i++) {
    const a = ring[i],
      b = ring[i + 1]
    sum += (a[0] - x) * (b[1] - y) - (b[0] - x) * (a[1] - y)
  }
  return sum / 2
}
function geodesicRingArea(ring: Position[]) {
  const poly = earth.Polygon(false)
  for (const p of ring) {
    checkPosition(p, 'ring', true)
    poly.AddPoint(p[1], p[0])
  }
  return poly.Compute(false, true).area!
}
function surface(input: GeoJSON, calculate: (ring: Position[]) => number): number {
  let total = 0
  for (const g of parts(input))
    if (g.type === 'Polygon') {
      for (const [i, ring] of g.coordinates.entries()) total += (i === 0 ? 1 : -1) * Math.abs(calculate(ring))
    }
  return total
}
export function planarArea(input: GeoJSON): number {
  return surface(input, signedArea)
}
/** Square metres. Each ring denotes the smaller side of its ellipsoidal boundary. */
export function area(input: GeoJSON): number {
  return surface(input, geodesicRingArea)
}
function pathLength(input: GeoJSON, metric: (a: Position, b: Position) => number): number {
  let total = 0
  for (const g of parts(input)) {
    if (g.type === 'Point') continue
    const paths = g.type === 'Polygon' ? g.coordinates : [g.coordinates]
    for (const path of paths) for (let i = 1; i < path.length; i++) total += metric(path[i - 1], path[i])
  }
  return total
}
function euclidean(a: Position, b: Position): number {
  return planarHypot(b[0] - a[0], b[1] - a[1])
}
export function planarLength(input: GeoJSON): number {
  return pathLength(input, euclidean)
}
/** Metres along lines and polygon boundaries, including holes. */
export function length(input: GeoJSON): number {
  return pathLength(input, distance)
}

/** Interpolate at a distance from the start of a line, clamping to the endpoints. */
export function along(line: LineString, at: number, mode: 'geodesic' | 'planar' = 'geodesic'): Position {
  finite(at, 'distance')
  const path = line.coordinates
  if (at <= 0) {
    return path[0].slice()
  }
  let travelled = 0
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1],
      b = path[i]
    const segment = mode === 'geodesic' ? inverse(a, b) : null
    const d = segment?.distance ?? euclidean(a, b)
    // Sum in the same order as pathLength so measured vertices match exactly.
    const end = travelled + d
    if (at === end) {
      return b.slice()
    }
    if (at < end) {
      const remaining = at - travelled
      const t = remaining / d
      const p = a.map((x, i) => x + t * (b[i] - x))
      return segment ? [...destination(a, remaining, segment.initialBearing).slice(0, 2), ...p.slice(2)] : p
    }
    travelled = end
  }
  return path[path.length - 1].slice()
}

/** The smallest longitude interval containing all vertices. West > east denotes a dateline crossing. */
export function geographicBBox(input: GeoJSON): BBox | null {
  const lons: number[] = []
  let south = Infinity,
    north = -Infinity
  for (const p of positions(input)) {
    checkPosition(p, 'position', true)
    lons.push(p[0])
    south = Math.min(south, p[1])
    north = Math.max(north, p[1])
  }
  if (!lons.length) return null
  lons.sort((a, b) => a - b)
  let west = lons[0],
    east = lons[lons.length - 1],
    gap = 360 - east + west
  for (let i = 1; i < lons.length; i++) {
    const d = lons[i] - lons[i - 1]
    if (d > gap) {
      gap = d
      west = lons[i]
      east = lons[i - 1]
    }
  }
  return [west, south, east, north]
}

export interface Tile {
  x: number
  y: number
  z: number
}
function tileSize(z: number) {
  if (!Number.isInteger(z) || z < 0 || z > 30) throw new GisError('zoom must be an integer from 0 to 30')
  return 2 ** z
}
function tileLongitude(column: number, n: number): number {
  return (360 * column) / n - 180
}
function tileLatitude(row: number, n: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / n))) * 180) / Math.PI
}
/** Shared edges belong to the tile to the east or south. Clamp at the world limits. */
export function tileAt(p: Position, z: number): Tile {
  checkPosition(p, 'position', true)
  const n = tileSize(z)
  const [lon, lat] = p
  const clamp = (i: number) => Math.max(0, Math.min(n - 1, i))
  const phi = (lat * Math.PI) / 180
  // Projection can round a point across an edge. Find the nearest grid line,
  // then choose its side in degrees using the same edges as tileBounds.
  const column = Math.round((n * (lon + 180)) / 360)
  const row = Math.round((n * (1 - Math.asinh(Math.tan(phi)) / Math.PI)) / 2)
  return {
    x: clamp(lon < tileLongitude(column, n) ? column - 1 : column),
    y: clamp(lat > tileLatitude(row, n) ? row - 1 : row),
    z,
  }
}
export function tileBounds({ x, y, z }: Tile): BBox {
  const n = tileSize(z)
  if (![x, y].every((v) => Number.isInteger(v) && v >= 0 && v < n))
    throw new GisError('tile outside zoom level')
  return [tileLongitude(x, n), tileLatitude(y + 1, n), tileLongitude(x + 1, n), tileLatitude(y, n)]
}
