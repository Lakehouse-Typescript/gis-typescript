import { assertGeoJSON, bbox, checkBBox, checkPosition, finite, geometryOf, GisError } from './model.js'
import { distance as geodesicDistance } from './geodesy.js'
import type { BBox, Feature, Geometry, Point, Position, ShapeInput } from './model.js'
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

type Ranked = { index: number; distance: number }
let prepareIndexJoin: <F extends Feature>(index: SpatialIndex<F>, options: JoinOptions) => JoinLookup<F>

function checkPredicate(predicate: Predicate = 'intersects') {
  if (!predicates.includes(predicate)) {
    throw new GisError('unknown spatial predicate ' + predicate)
  }
}

function checkRadius(maxDistance: number) {
  if (finite(maxDistance, 'maxDistance') < 0) {
    throw new GisError('expected a non-negative distance')
  }
}

function checkMetric(metric: DistanceMetric = 'planar') {
  if (metric !== 'planar' && metric !== 'geodesic') {
    throw new GisError('unknown distance metric')
  }
}

function checkedNearest({ k = 1, maxDistance, metric = 'planar' }: NearestOptions) {
  if (!Number.isSafeInteger(k) || k < 1) {
    throw new GisError('expected a positive integer k')
  }
  if (maxDistance !== undefined) {
    checkRadius(maxDistance)
  }
  checkMetric(metric)
  return { k, maxDistance, metric }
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
  #copy(index: number): F {
    return structuredClone(this.#features[index])
  }
  #hit(index: number): Hit<F> {
    return { index, feature: this.#copy(index) }
  }
  #neighbor({ index, distance }: Ranked): Neighbor<F> {
    return { index, feature: this.#copy(index), distance }
  }
  /** Bounding-box candidates in input order. */
  search(bounds: BBox): Hit<F>[] {
    checkBBox(bounds)
    return this.#search(bounds).map((i) => this.#hit(i))
  }
  /** Evaluate predicate(query, candidate) after the envelope filter. */
  query(query: ShapeInput, predicate: Predicate = 'intersects'): Hit<F>[] {
    checkPredicate(predicate)
    return this.#query(query, predicate).map((i) => this.#hit(i))
  }
  #query(query: ShapeInput, predicate: Predicate = 'intersects'): number[] {
    const bounds = bbox(query)
    return bounds && this.#root ? this.#search(bounds, query, predicate) : []
  }
  withinDistance(query: ShapeInput, maxDistance: number, metric: DistanceMetric = 'planar'): Neighbor<F>[] {
    checkRadius(maxDistance)
    checkMetric(metric)
    return this.#withinDistance(query, maxDistance, metric).map((hit) => this.#neighbor(hit))
  }
  #withinDistance(query: ShapeInput, d: number, metric: DistanceMetric = 'planar'): Ranked[] {
    if (metric === 'geodesic') {
      return this.#nearest(query, { k: Math.max(1, this.size), maxDistance: d, metric }).sort(
        (a, b) => a.index - b.index,
      )
    }
    const b = bbox(query)
    if (!b) {
      return []
    }
    const result: Ranked[] = []
    const margin = Math.max(normalDistance, d * (1 + tolerance))
    for (const index of this.#search(b, undefined, 'intersects', margin)) {
      const distance = planarDistance(query, this.#features[index])
      if (distance <= d) {
        result.push({ index, distance })
      }
    }
    return result
  }
  /** Best-first search refines each leaf with its true geometry distance. */
  nearest(query: ShapeInput, options: NearestOptions = {}): Neighbor<F>[] {
    return this.#nearest(query, checkedNearest(options)).map((hit) => this.#neighbor(hit))
  }
  #nearest(
    query: ShapeInput,
    { k = 1, maxDistance = Infinity, metric = 'planar' }: NearestOptions,
  ): Ranked[] {
    let limit = maxDistance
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
    const results: Ranked[] = []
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
    if (closest >= 0) {
      return [{ index: closest, distance: limit }]
    }
    return results.sort((a, b) => a.distance - b.distance || a.index - b.index).slice(0, k)
  }

  // Give joins access to the ordered row indices without exposing the snapshot.
  static {
    prepareIndexJoin = (index, options) => {
      if ('metric' in options && options.metric === 'geodesic' && !index.#geographicPoints) {
        throw new GisError('geodesic queries require WGS84 point layers')
      }
      const neighbor = (hit: Ranked) => index.#copy(hit.index)
      if (options.predicate === 'nearest') {
        return joinMatches(options.how, (row) => index.#nearest(row, options), neighbor)
      }
      if (options.predicate === 'withinDistance') {
        return joinMatches(
          options.how,
          (row) => index.#withinDistance(row, options.maxDistance, options.metric),
          neighbor,
        )
      }
      return joinMatches(
        options.how,
        (row) => index.#query(row, options.predicate),
        (i) => index.#copy(i),
      )
    }
  }
}

export type JoinOptions = { how?: 'inner' | 'left' } & (
  | { predicate?: Predicate }
  | { predicate: 'withinDistance'; maxDistance: number; metric?: DistanceMetric }
  | ({ predicate: 'nearest' } & NearestOptions)
)
export interface Joined<L = Feature, R = Feature> {
  left: L
  leftIndex: number
  right: R | null
  rightIndex: number | null
  distance?: number
}

interface IndexedItem<R> {
  readonly index: number
  readonly item: R
}
interface IndexedNeighbor<R> extends IndexedItem<R> {
  readonly distance: number
}

/** A reusable planar index such as geos-typescript's STRtree. */
export interface PlanarIndex<R> {
  query(geometry: Geometry, predicate?: Predicate): readonly IndexedItem<R>[]
  nearestK(geometry: Geometry, k: number, maxDistance?: number): readonly IndexedNeighbor<R>[]
  withinDistance(geometry: Geometry, maxDistance: number): readonly IndexedNeighbor<R>[]
}

export type JoinTarget<R> = Layer<R & Feature> | SpatialIndex<R & Feature> | PlanarIndex<R>
type JoinLookup<R> = <L>(left: L, leftIndex: number, query: Feature) => Generator<Joined<L, R>>

// Capture the validated values once, before requesting a row from the source.
function checkedJoinOptions(options: JoinOptions): JoinOptions {
  const { how, predicate } = options
  if (how !== undefined && how !== 'left' && how !== 'inner') {
    throw new GisError('expected left or inner join')
  }
  if (predicate === 'nearest') {
    return { how, predicate, ...checkedNearest(options) }
  }
  if ('k' in options && options.k !== undefined) {
    throw new GisError('k requires nearest')
  }
  if (predicate === 'withinDistance') {
    const { maxDistance, metric } = options
    checkRadius(maxDistance)
    checkMetric(metric)
    return { how, predicate, maxDistance, metric }
  }
  checkPredicate(predicate)
  if ('maxDistance' in options && options.maxDistance !== undefined) {
    throw new GisError('maxDistance requires a distance predicate')
  }
  if ('metric' in options && options.metric !== undefined) {
    throw new GisError('metric requires a distance predicate')
  }
  return { how, predicate }
}

function prepareJoin<R>(right: JoinTarget<R>, input: JoinOptions): JoinLookup<R> {
  const options = checkedJoinOptions(input)
  if ('nearestK' in right) {
    if ('metric' in options && options.metric !== undefined && options.metric !== 'planar') {
      throw new GisError('external indices use planar distances')
    }
    const find = ({ geometry }: Feature) => {
      if (geometry === null || (options.predicate === 'disjoint' && !bbox(geometry))) {
        return []
      }
      if (options.predicate === 'nearest') {
        return right.nearestK(geometry, options.k ?? 1, options.maxDistance)
      }
      if (options.predicate === 'withinDistance') {
        // Radius joins follow source order even when the index returns nearest first.
        return right.withinDistance(geometry, options.maxDistance).toSorted((a, b) => a.index - b.index)
      }
      return right.query(geometry, options.predicate)
    }
    return joinMatches(options.how, find, (hit) => hit.item)
  }
  const index = right instanceof SpatialIndex ? right : new SpatialIndex(right)
  return prepareIndexJoin(index, options)
}

// Fix membership, order and distances before yielding the mutable left row.
// Copy each right feature only when the consumer asks for its pair.
function joinMatches<T extends number | { index: number; distance?: number }, R>(
  how: JoinOptions['how'],
  find: (query: Feature) => readonly T[],
  resolve: (match: T) => R,
): JoinLookup<R> {
  return function* joinOne<L>(left: L, leftIndex: number, query: Feature) {
    const hits = find(query)
    if (how === 'left' && hits.length === 0) {
      yield { left, leftIndex, right: null, rightIndex: null }
    }
    for (const hit of hits) {
      const rightIndex = typeof hit === 'number' ? hit : hit.index
      const pair: Joined<L, R> = { left, leftIndex, right: resolve(hit), rightIndex }
      if (typeof hit !== 'number' && typeof hit.distance === 'number') {
        pair.distance = hit.distance
      }
      yield pair
    }
  }
}

/** Stream joined pairs without merging or renaming either table's properties. */
export function* joinRows<L extends Feature, R = Feature>(
  left: Iterable<L>,
  right: JoinTarget<R>,
  options: JoinOptions = {},
): Generator<Joined<L, R>> {
  const joinOne = prepareJoin(right, options)
  let i = 0
  for (const row of left) {
    yield* joinOne(row, i++, row)
  }
}

type StreamOptions = JoinOptions & { signal?: AbortSignal }
type Accessor<L> = (row: L, index: number) => Geometry | null
type Selector<L> =
  | { getGeometry: Accessor<L>; geometryColumn?: never }
  | { geometryColumn: keyof L & string; getGeometry?: never }

function columnGeometry<L>(column: keyof L & string, external: boolean): Accessor<L> {
  return (row, index) => {
    if (row == null || !Object.hasOwn(row, column)) {
      throw new GisError('missing ' + column + ' at row ' + index)
    }
    const value: unknown = row[column]
    if (value === null) {
      return null
    }
    if (
      typeof value !== 'object' ||
      !('type' in value) ||
      !('coordinates' in value || 'geometries' in value)
    ) {
      throw new GisError('expected a decoded geometry in ' + column + ' at row ' + index)
    }
    // GEOS validates its own layouts, including typed empties and measured coordinates.
    if (!external) {
      if ('coordinates' in value && Array.isArray(value.coordinates) && !value.coordinates.length) {
        return null
      }
      assertGeoJSON(value)
    }
    return value as Geometry
  }
}

/** Pull the next feature after all matches for the current row have been consumed. */
export function joinStream<L extends Feature, R = Feature>(
  left: AsyncIterable<L> | Iterable<L>,
  right: JoinTarget<R>,
  options?: StreamOptions,
): AsyncGenerator<Joined<L, R>>
/** Query a geometry column or projected copy while keeping the original input row. */
export function joinStream<L, R = Feature>(
  left: AsyncIterable<L> | Iterable<L>,
  right: JoinTarget<R>,
  options: StreamOptions & Selector<L>,
): AsyncGenerator<Joined<L, R>>
export async function* joinStream<L, R = Feature>(
  left: AsyncIterable<L> | Iterable<L>,
  right: JoinTarget<R>,
  options: StreamOptions & Partial<Selector<L>> = {},
): AsyncGenerator<Joined<L, R>> {
  const { signal, geometryColumn } = options
  signal?.throwIfAborted()
  if (geometryColumn !== undefined && options.getGeometry) {
    throw new GisError('choose a geometry column or an accessor')
  }
  const getGeometry =
    geometryColumn === undefined
      ? options.getGeometry
      : columnGeometry<L>(geometryColumn, 'nearestK' in right)
  const joinOne = prepareJoin(right, options)
  let i = 0
  for await (const row of left) {
    signal?.throwIfAborted()
    const query: Feature = getGeometry
      ? { type: 'Feature', geometry: getGeometry(row, i), properties: null }
      : (row as Feature)
    for (const pair of joinOne(row, i++, query)) {
      yield pair
      signal?.throwIfAborted()
    }
  }
}

export function spatialJoin<L extends Feature, R = Feature>(
  left: Layer<L>,
  right: JoinTarget<R>,
  options: JoinOptions = {},
): Joined<L, R>[] {
  return Array.from(joinRows(rows(left), right, options))
}
