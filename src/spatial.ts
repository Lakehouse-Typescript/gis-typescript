import { assertGeoJSON, bbox, checkBBox, checkPosition, finite, geometryOf, GisError } from './model.js'
import { distance as geodesicDistance } from './geodesy.js'
import type { BBox, Feature, Point, Position, ShapeInput } from './model.js'
import { matches, planarDistance, predicates } from './topology.js'
import type { Predicate } from './topology.js'

type Layer<F extends Feature> = readonly F[] | { features: readonly F[] }
function rows<F extends Feature>(layer: Layer<F>): readonly F[] {
  return 'features' in layer ? layer.features : layer
}
type Node = { bounds: BBox; index: number } | { bounds: BBox; children: Node[] }
function intersectsBox(a: BBox, b: BBox, margin: number): boolean {
  // Subtract in the same direction as a distance calculation. Expanding the
  // query first can lose the last bit when the radius nearly cancels an axis.
  return a[0] - b[2] <= margin && a[1] - b[3] <= margin && b[0] - a[2] <= margin && b[1] - a[3] <= margin
}

// JTS computes distances with a sum of squares. Account for roundoff and
// possible underflow before pruning. Exact distances still decide membership.
const normalDistance = 2 ** -511
const tolerance = 4 * Number.EPSILON
function lowerBound(a: BBox, b: BBox): number {
  const dx = Math.max(0, a[0] - b[2], b[0] - a[2])
  const dy = Math.max(0, a[1] - b[3], b[1] - a[3])
  const squared = dx * dx + dy * dy
  if (squared < normalDistance * normalDistance) return 0
  return (Number.isFinite(squared) ? Math.sqrt(squared) : Math.hypot(dx, dy)) * (1 - tolerance)
}
// The WGS84 meridional and prime vertical curvature radii both exceed 6,300 km.
// Bound the haversine terms independently to underestimate distance to every point in the box.
function geographicLowerBound([lon, lat]: Position, [w, s, e, n]: BBox): number {
  const rad = Math.PI / 180
  const dLat = Math.max(0, s - lat, lat - n)
  const dLon = Math.min(Math.max(0, w - lon, lon - e), 360 - Math.max(Math.abs(w - lon), Math.abs(e - lon)))
  const cosLat = (y: number) => (Math.abs(y) === 90 ? 0 : Math.cos(y * rad))
  const h =
    Math.sin((dLat * rad) / 2) ** 2 +
    cosLat(lat) * Math.min(cosLat(s), cosLat(n)) * Math.sin((dLon * rad) / 2) ** 2
  return Math.max(0, 12600000 * Math.asin(Math.sqrt(Math.min(h, 1))) - 1e-7)
}
function parent(children: Node[]): Node {
  const bounds: BBox = [Infinity, Infinity, -Infinity, -Infinity]
  for (const { bounds: b } of children) {
    bounds[0] = Math.min(bounds[0], b[0])
    bounds[1] = Math.min(bounds[1], b[1])
    bounds[2] = Math.max(bounds[2], b[2])
    bounds[3] = Math.max(bounds[3], b[3])
  }
  return { bounds, children }
}

/** Sort-tile-recursive packing keeps nearby feature envelopes in the same subtree. */
function pack(nodes: Node[]): Node | undefined {
  const capacity = 16
  const byCenter = (axis: number) => (a: Node, b: Node) =>
    a.bounds[axis] + a.bounds[axis + 2] - b.bounds[axis] - b.bounds[axis + 2]
  while (nodes.length > capacity) {
    const width = capacity * Math.ceil(Math.sqrt(nodes.length / capacity))
    const next: Node[] = []
    nodes.sort(byCenter(0))
    for (let i = 0; i < nodes.length; i += width) {
      const slice = nodes.slice(i, i + width).sort(byCenter(1))
      for (let j = 0; j < slice.length; j += capacity) next.push(parent(slice.slice(j, j + capacity)))
    }
    nodes = next
  }
  return nodes.length ? parent(nodes) : undefined
}

type Candidate = { distance: number; node: Node; exact: boolean }
class MinQueue {
  private items: Candidate[] = []
  get size() {
    return this.items.length
  }
  add(item: Candidate) {
    let i = this.items.length
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (this.items[parent].distance <= item.distance) break
      this.items[i] = this.items[parent]
      i = parent
    }
    this.items[i] = item
  }
  pop(): Candidate {
    const first = this.items[0],
      tail = this.items.pop()!
    if (!this.size) return first
    let i = 0
    while (2 * i + 1 < this.size) {
      let child = 2 * i + 1
      if (child + 1 < this.size && this.items[child + 1].distance < this.items[child].distance) child++
      if (this.items[child].distance >= tail.distance) break
      this.items[i] = this.items[child]
      i = child
    }
    this.items[i] = tail
    return first
  }
}

export interface Hit<F extends Feature = Feature> {
  index: number
  feature: F
}
export interface Neighbor<F extends Feature = Feature> extends Hit<F> {
  distance: number
}
export type DistanceMetric = 'planar' | 'geodesic'
export interface NearestOptions {
  k?: number
  maxDistance?: number
  metric?: DistanceMetric
}

function radius(value: number): number {
  if (finite(value, 'maxDistance') < 0) throw new GisError('expected a non-negative distance')
  return value
}

/** A packed, read-only spatial snapshot. All result indices refer to the original row order. */
export class SpatialIndex<F extends Feature = Feature> {
  readonly #features: readonly F[]
  readonly #root: Node | undefined
  readonly #points: boolean
  readonly #geographicPoints: boolean
  readonly size: number
  constructor(layer: Layer<F>) {
    const features = rows(layer)
    assertGeoJSON({ type: 'FeatureCollection', features })
    this.#features = structuredClone(features)
    const nodes: Node[] = []
    let points = true,
      geographic = true
    this.#features.forEach((f, index) => {
      const bounds = bbox(f)
      if (!bounds) return
      if (f.geometry?.type !== 'Point') points = false
      if (Math.abs(bounds[0]) > 180 || Math.abs(bounds[1]) > 90) geographic = false
      nodes.push({ bounds, index })
    })
    this.#points = points
    this.#geographicPoints = points && geographic
    this.size = nodes.length
    this.#root = pack(nodes)
  }

  #search(bounds: BBox, query?: ShapeInput, predicate: Predicate = 'intersects', margin = 0): number[] {
    const stack = this.#root ? [this.#root] : []
    const hits: number[] = []
    while (stack.length) {
      const node = stack.pop()!
      const overlaps = intersectsBox(node.bounds, bounds, margin)
      if (!overlaps && predicate !== 'disjoint') continue
      if ('index' in node) {
        // Separate envelopes prove disjointness. Overlapping envelopes need an exact test.
        if (!query || !overlaps || matches(query, this.#features[node.index], predicate))
          hits.push(node.index)
      } else stack.push(...node.children)
    }
    return hits.sort((a, b) => a - b)
  }
  #hit(index: number): Hit<F> {
    return { index, feature: structuredClone(this.#features[index]) }
  }
  /** Bounding-box candidates in input order. */
  search(bounds: BBox): Hit<F>[] {
    checkBBox(bounds)
    return this.#search(bounds).map((i) => this.#hit(i))
  }
  /** Evaluate predicate(query, candidate) after the envelope filter. */
  query(query: ShapeInput, predicate: Predicate = 'intersects'): Hit<F>[] {
    if (!predicates.includes(predicate)) throw new GisError('unknown spatial predicate ' + predicate)
    const bounds = bbox(query)
    if (!bounds || !this.#root) return []
    return this.#search(bounds, query, predicate).map((i) => this.#hit(i))
  }
  withinDistance(query: ShapeInput, maxDistance: number, metric: DistanceMetric = 'planar'): Neighbor<F>[] {
    const d = radius(maxDistance)
    if (metric === 'geodesic')
      return this.nearest(query, { k: Math.max(1, this.size), maxDistance: d, metric }).sort(
        (a, b) => a.index - b.index,
      )
    if (metric !== 'planar') throw new GisError('unknown distance metric')
    const b = bbox(query)
    if (!b) return []
    const result: Neighbor<F>[] = []
    const margin = Math.max(normalDistance, d * (1 + tolerance))
    for (const i of this.#search(b, undefined, 'intersects', margin)) {
      const distance = planarDistance(query, this.#features[i])
      if (distance <= d) result.push({ ...this.#hit(i), distance })
    }
    return result
  }
  /** Best-first search refines each leaf with its true geometry distance. */
  nearest(query: ShapeInput, options: NearestOptions = {}): Neighbor<F>[] {
    const k = options.k ?? 1
    if (!Number.isSafeInteger(k) || k < 1) throw new GisError('expected a positive integer k')
    let limit = options.maxDistance === undefined ? Infinity : radius(options.maxDistance)
    const metric = options.metric ?? 'planar'
    if (metric !== 'planar' && metric !== 'geodesic') throw new GisError('unknown distance metric')
    const b = bbox(query)
    if (!b) return []
    const geometry = geometryOf(query)
    let origin: Position | undefined
    if (metric === 'geodesic') {
      if (!this.#geographicPoints || geometry.type !== 'Point')
        throw new GisError('geodesic queries require WGS84 point layers')
      checkPosition(geometry.coordinates, 'query', true)
      origin = geometry.coordinates
    }
    if (!this.#root) return []
    const planarPoints = !origin && this.#points && geometry.type === 'Point'
    let closest = -1
    const queue = new MinQueue()
    const results: { index: number; distance: number }[] = []
    queue.add({ node: this.#root, distance: 0, exact: false })
    while (queue.size) {
      const { node, distance, exact } = queue.pop()
      if (distance > limit) break
      if ('children' in node) {
        for (const child of node.children) {
          const exactPoint = planarPoints && 'index' in child
          const d = origin
            ? geographicLowerBound(origin, child.bounds)
            : exactPoint
              ? Math.hypot(child.bounds[0] - b[0], child.bounds[1] - b[1])
              : lowerBound(child.bounds, b)
          if (!(d <= limit)) continue
          // Point envelopes already give the exact planar distance. A single nearest
          // neighbor can tighten the bound immediately without queueing every leaf.
          if (exactPoint && k === 1) {
            if (d < limit || closest < 0 || child.index < closest) {
              closest = child.index
              limit = d
            }
          } else queue.add({ node: child, distance: d, exact: exactPoint })
        }
      } else if (!exact) {
        const candidate = this.#features[node.index]
        const d = origin
          ? geodesicDistance(origin, (candidate.geometry as Point).coordinates)
          : planarDistance(query, candidate)
        if (d <= limit) queue.add({ node, distance: d, exact: true })
      } else {
        results.push({ index: node.index, distance })
        // Resolve ties by source order even when several branches have the same lower bound.
        if (results.length === k) limit = distance
      }
    }
    if (closest >= 0) return [{ ...this.#hit(closest), distance: limit }]
    return results
      .sort((a, b) => a.distance - b.distance || a.index - b.index)
      .slice(0, k)
      .map(({ index, distance }) => ({ ...this.#hit(index), distance }))
  }
}

export type JoinOptions = { how?: 'inner' | 'left' } & (
  | { predicate?: Predicate }
  | { predicate: 'withinDistance'; maxDistance: number; metric?: DistanceMetric }
  | ({ predicate: 'nearest' } & NearestOptions)
)
export interface Joined<L extends Feature = Feature, R extends Feature = Feature> {
  left: L
  leftIndex: number
  right: R | null
  rightIndex: number | null
  distance?: number
}

/** Stream joined pairs without merging or renaming either table's properties. */
export function* joinRows<L extends Feature, R extends Feature>(
  left: Iterable<L>,
  right: Layer<R> | SpatialIndex<R>,
  options: JoinOptions = {},
): Generator<Joined<L, R>> {
  const index = right instanceof SpatialIndex ? right : new SpatialIndex(right)
  if (options.how !== undefined && options.how !== 'left' && options.how !== 'inner')
    throw new GisError('expected left or inner join')
  let leftIndex = 0
  for (const row of left) {
    const hits =
      options.predicate === 'nearest'
        ? index.nearest(row, options)
        : options.predicate === 'withinDistance'
          ? index.withinDistance(row, options.maxDistance, options.metric)
          : index.query(row, options.predicate)
    if (hits.length === 0 && options.how === 'left')
      yield { left: row, leftIndex, right: null, rightIndex: null }
    for (const hit of hits) {
      const pair: Joined<L, R> = { left: row, leftIndex, right: hit.feature, rightIndex: hit.index }
      if ('distance' in hit && typeof hit.distance === 'number') pair.distance = hit.distance
      yield pair
    }
    leftIndex++
  }
}
export function spatialJoin<L extends Feature, R extends Feature>(
  left: Layer<L>,
  right: Layer<R> | SpatialIndex<R>,
  options: JoinOptions = {},
): Joined<L, R>[] {
  return Array.from(joinRows(rows(left), right, options))
}
