import test from 'node:test'
import assert from 'node:assert/strict'
import GeographicLib from 'geographiclib-geodesic'
import { SpatialIndex, spatialJoin, joinRows } from '../dist/spatial.js'
import {
  bbox,
  point,
  multiPoint,
  lineString,
  polygon,
  envelope,
  feature,
  featureCollection,
  geometryCollection,
} from '../dist/model.js'
import { distance, planarLength } from '../dist/geodesy.js'
import { matches, planarDistance } from '../dist/topology.js'

const district = polygon([envelope([0, 0, 10, 10]).coordinates[0], envelope([4, 4, 6, 6]).coordinates[0]])
const f = (x, y, id) => feature(point([x, y]), { name: 'left' }, id)
const zones = [
  feature(district, { name: 'park' }, 'p'),
  feature(envelope([10, 0, 12, 10]), { name: 'river' }, 'r'),
]
test('candidate bounds, boundary policy, hole, null, snapshot, source indices', () => {
  const source = structuredClone(zones)
  source.unshift(feature(null), feature(geometryCollection([])))
  const index = new SpatialIndex(source)
  source[2].geometry.coordinates[0][0][0] = 500
  assert.equal(index.size, 2)
  assert.deepEqual(
    index.search([5, 5, 5, 5]).map((h) => h.index),
    [2],
  )
  assert.deepEqual(index.query(point([5, 5])), [])
  const hits = index.query(point([10, 1]), 'coveredBy')
  assert.deepEqual(
    hits.map((h) => h.index),
    [2, 3],
  )
  hits[0].feature.properties.name = 'changed'
  assert.equal(index.query(point([1, 1]), 'within')[0].feature.properties.name, 'park')
  assert.deepEqual(index.query(point([10, 1]), 'within'), [])
  assert.deepEqual(
    index.query(point([1, 1]), 'disjoint').map((h) => h.index),
    [3],
  )
  assert.deepEqual(
    index.nearest(point([5, 5])).map((h) => h.distance),
    [1],
  )
})
test('disjoint keeps distant and hole geometries in source order and excludes touching areas', () => {
  const index = new SpatialIndex([
    feature(envelope([100, 100, 110, 110])),
    feature(null),
    feature(district),
    feature(envelope([5.5, 5, 6.5, 6])),
  ])
  assert.deepEqual(
    index.query(envelope([4.5, 4.5, 5.5, 5.5]), 'disjoint').map((hit) => hit.index),
    [0, 2],
  )
})
test('nearest ranks exact geometry distances and resolves ties by input order', () => {
  const index = new SpatialIndex([
    feature(
      lineString([
        [0, 0],
        [10, 10],
      ]),
    ),
    f(0, 9),
    f(1, 10),
    f(0, 8),
  ])
  const q = point([0, 10])
  assert.deepEqual(
    index.nearest(q, { k: 2 }).map((h) => h.index),
    [1, 2],
  )
  assert.deepEqual(index.nearest(q, { maxDistance: 0.99 }), [])
  assert.deepEqual(
    index.withinDistance(q, 1).map((h) => h.index),
    [1, 2],
  )
  assert.throws(() => index.nearest(q, { k: 0 }))
  assert.throws(() => index.withinDistance(q, NaN))
  assert.throws(() => index.search([9, 0, -1, 2]))
  assert.deepEqual(new SpatialIndex([]).nearest(q), [])
  assert.throws(() => new SpatialIndex([]).nearest(q, { metric: 'unknown' }), /metric/)
  assert.throws(() => new SpatialIndex([]).nearest(point([181, 0]), { metric: 'geodesic' }), /out of range/)
  assert.deepEqual(
    new SpatialIndex(Array.from({ length: 100 }, () => f(0, 10))).nearest(q, { k: 3 }).map((h) => h.index),
    [0, 1, 2],
  )
})
test('point layers use XY coordinates and resolve equal distances across branches', () => {
  const q = feature(point([0, 0, 1000]))
  q.bbox = q.geometry.bbox = [30, 30, 40, 40]
  assert.deepEqual(bbox(q), [0, 0, 0, 0])
  assert.deepEqual(bbox(q.geometry), [0, 0, 0, 0])
  const sites = [feature(null), feature(point([300, 400, -1000])), feature(geometryCollection([]))]
  for (let i = 0; i < 320; i++) sites.push(f(i % 2 ? 500 + i : -500 - i, 0, i))
  const index = new SpatialIndex(sites)
  assert.deepEqual(index.nearest(q, { maxDistance: 499 }), [])
  const [hit] = index.nearest(q, { maxDistance: 500 })
  assert.equal(hit.index, 1)
  assert.equal(hit.distance, 500)
  hit.feature.geometry.coordinates[0] = 999
  assert.deepEqual(
    index.nearest(q, { k: 3, maxDistance: 500 }).map((h) => h.index),
    [1, 3],
  )
  for (const x of [Number.MIN_VALUE, 1e-200, 1e200, Number.MAX_VALUE]) {
    const tree = new SpatialIndex([f(x, 0), f(-x, 0)])
    assert.equal(tree.nearest(q, { maxDistance: x })[0].distance, x)
  }
})
test('coincident sites share one geodesic calculation but keep their own rows and elevations', (t) => {
  const sites = Array.from({ length: 4096 }, (_, i) => feature(point([13, 52, i])))
  const index = new SpatialIndex([feature(null), ...sites])
  const q = point([14, 53])
  const maxDistance = distance(q.coordinates, [13, 52])
  const inverse = t.mock.method(GeographicLib.Geodesic.WGS84, 'Inverse')
  const hits = index.nearest(q, { k: 5, maxDistance, metric: 'geodesic' })
  assert.equal(inverse.mock.callCount(), 1)
  assert.deepEqual(
    hits,
    sites.slice(0, 5).map((site, i) => ({ index: i + 1, feature: site, distance: maxDistance })),
  )
  assert.deepEqual(index.nearest(q, { maxDistance: maxDistance - 1, metric: 'geodesic' }), [])
})

test('nearest merges tied branches by original row across gaps and an inclusive cutoff', () => {
  const rows = Array.from({ length: 1024 }, (_, i) => {
    if (i % 7 === 0) {
      return feature(null)
    }
    return f(i % 2 ? 1 : -1, 0)
  })
  const ties = rows.flatMap((row, i) => (row.geometry ? [i] : []))
  const closest = rows.length
  rows.push(f(0, 0))
  const index = new SpatialIndex(rows)
  const q = point([0, 0])
  for (const metric of ['planar', 'geodesic']) {
    const maxDistance = metric === 'planar' ? 1 : distance([0, 0], [1, 0])
    for (const k of [1, 2, 19, 300, rows.length]) {
      const hits = index.nearest(q, { metric, maxDistance, k })
      assert.deepEqual(
        hits.map((hit) => hit.index),
        [closest, ...ties].slice(0, k),
      )
    }
    const hits = index.withinDistance(q, maxDistance, metric)
    assert.deepEqual(
      hits.map((hit) => hit.index),
      [...ties, closest],
    )
  }
})

test('overlapping envelopes still need an exact match before a zero-distance tie can stop the join', () => {
  const rows = Array.from({ length: 512 }, (_, i) => feature(envelope([-i - 1, 0, 12, 12])))
  rows.unshift(feature(district))
  const result = spatialJoin([f(5, 5)], rows, { predicate: 'nearest', maxDistance: 0, k: 3 })
  assert.deepEqual(
    result.map((pair) => pair.rightIndex),
    [1, 2, 3],
  )
})

test('left, inner, nearest and radius joins preserve cardinality and both property sets', () => {
  const left = featureCollection([f(0, 1, 0), f(10, 1, 1), f(20, 2, 2), feature(null, null, 3)])
  const right = new SpatialIndex(zones)
  const pairs = spatialJoin(left, right, { how: 'left' })
  assert.deepEqual(
    pairs.map((r) => [r.left.id, r.right?.id ?? null]),
    [
      [0, 'p'],
      [1, 'p'],
      [1, 'r'],
      [2, null],
      [3, null],
    ],
  )
  assert.equal(pairs[0].left.properties.name, 'left')
  assert.equal(pairs[0].right.properties.name, 'park')
  assert.equal(spatialJoin(left, right, { predicate: 'within' }).length, 0)
  assert.deepEqual(
    [...joinRows(left.features, right, { predicate: 'nearest' })].map((r) => r.distance),
    [0, 0, 8],
  )
  assert.equal(spatialJoin(left, zones, { predicate: 'withinDistance', maxDistance: 8 }).length, 4)
})
test('seeded multi-level index agrees with exhaustive search for envelopes, distances and every tested predicate', () => {
  let seed = 484
  const rng = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 100
  const rows = Array.from({ length: 680 }, (_, i) => {
    const x = rng(),
      y = rng()
    return i % 4 === 0 ? feature(envelope([x, y, x + 3, y + 3])) : f(x, y, i)
  })
  const index = new SpatialIndex(rows)
  for (let n = 0; n < 24; n++) {
    const q = point([rng(), rng()])
    const rank = rows.map((f, i) => ({ i, d: planarDistance(q, f) })).sort((a, b) => a.d - b.d || a.i - b.i)
    const nearest = index.nearest(q, { k: 5 })
    assert.deepEqual(
      nearest.map((h) => h.index),
      rank.slice(0, 5).map((h) => h.i),
    )
    assert.deepEqual(
      index.withinDistance(q, 6).map((h) => h.index),
      rank
        .filter((h) => h.d <= 6)
        .map((h) => h.i)
        .sort((a, b) => a - b),
    )
    for (const p of ['intersects', 'within', 'coveredBy', 'touches', 'disjoint']) {
      const ids = rows.flatMap((f, i) => (matches(q, f, p) ? [i] : []))
      assert.deepEqual(
        index.query(q, p).map((h) => h.index),
        ids,
      )
    }
  }
})

test('geodesic joins use ellipsoidal metres and wrap at the dateline and poles', () => {
  const options = { metric: 'geodesic' }
  const sites = [f(-179.9, 0), f(175, 0), f(45, 90), f(-130, 90)]
  const index = new SpatialIndex(sites),
    q = point([179.9, 0])
  assert.equal(index.nearest(q)[0].index, 1)
  assert.equal(index.nearest(q, options)[0].index, 0)
  assert.deepEqual(
    index.withinDistance(q, 23000, 'geodesic').map((h) => h.index),
    [0],
  )
  assert.deepEqual(
    index.nearest(point([-100, 90]), { ...options, k: 2, maxDistance: 0 }).map((h) => h.index),
    [2, 3],
  )
  assert.equal(
    spatialJoin([feature(q)], index, { predicate: 'nearest', ...options })[0].distance,
    distance(q.coordinates, [-179.9, 0]),
  )
  assert.equal(
    spatialJoin([feature(q)], index, { predicate: 'withinDistance', maxDistance: 22000, ...options }).length,
    0,
  )
  assert.throws(() => new SpatialIndex(zones).nearest(q, options), /point layers/)
  assert.throws(() => index.nearest(point([200, 0]), options), /out of range/)
  let seed = 0xabc
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  const sample = () => [360 * random() - 180, 180 * random() - 90]
  const points = Array.from({ length: 520 }, () => sample())
  const tree = new SpatialIndex(points.map((pos) => feature(point(pos))))
  for (const query of [
    [-180, -90],
    [180, 90],
    [-179.95, 20],
    [0, 0],
    ...Array.from({ length: 18 }, sample),
  ]) {
    const rank = points
      .map((pos, i) => ({ i, d: distance(query, pos) }))
      .sort((a, b) => a.d - b.d || a.i - b.i)
    const actual = tree.nearest(point(query), { ...options, k: 8 })
    assert.deepEqual(
      actual.map((h) => h.index),
      rank.slice(0, 8).map((r) => r.i),
    )
    assert.deepEqual(
      tree.withinDistance(point(query), rank[4].d, 'geodesic').map((h) => h.index),
      rank
        .slice(0, 5)
        .map((r) => r.i)
        .sort((a, b) => a - b),
    )
  }
})

test('axis-aligned edges keep exact radius matches and source-order nearest ties', () => {
  const query = point([1, 7, 100])
  const previous = 7 - 2 ** -50
  const tiedPoint = f(1, 14)
  const hole = envelope([-10, 0, 15, 16])
  for (const shape of [
    lineString([
      [0, 0],
      [25, 0],
    ]),
    lineString([
      [8, 25],
      [8, 0],
    ]),
    envelope([0, -1, 25, 0]),
    polygon([envelope([-15, -5, 30, 20]).coordinates[0], hole.coordinates[0]]),
  ]) {
    const target = feature(shape)
    assert.equal(planarDistance(query, target), 7)
    assert.equal(planarDistance(target, query), 7)
    const index = new SpatialIndex([target, tiedPoint])
    assert.equal(index.nearest(query, { maxDistance: 7 })[0].index, 0)
    assert.deepEqual(
      index.withinDistance(query, 7).map((hit) => hit.index),
      [0, 1],
    )
    assert.deepEqual(index.withinDistance(query, previous), [])
    assert.deepEqual(index.nearest(query, { maxDistance: previous }), [])
    const pairs = spatialJoin([feature(query)], index, { predicate: 'withinDistance', maxDistance: 7 })
    assert.deepEqual(
      pairs.map((pair) => pair.rightIndex),
      [0, 1],
    )
  }
})

test('diagonal edges keep both sides of an inclusive radius and tie with the projected point', () => {
  // Both segments pass through [30, 40]. The perpendicular offset [-12, 9] has length 15.
  const targets = [
    feature(
      lineString([
        [0, 0],
        [51, 68],
      ]),
    ),
    feature(
      lineString([
        [33, 44],
        [0, 0],
      ]),
    ),
    f(30, 40),
  ]
  const index = new SpatialIndex(targets)
  const previous = 15 - 2 ** -49
  for (const query of [
    point([18, 49]),
    multiPoint([
      [100, 100],
      [18, 49],
    ]),
  ]) {
    for (const target of targets) {
      assert.equal(planarDistance(query, target), 15)
      assert.equal(planarDistance(target, query), 15)
    }
    assert.deepEqual(index.withinDistance(query, previous), [])
    assert.deepEqual(index.nearest(query, { maxDistance: previous }), [])
    assert.equal(index.nearest(query, { maxDistance: 15 })[0].index, 0)
    const pairs = spatialJoin([feature(query)], index, { predicate: 'withinDistance', maxDistance: 15 })
    assert.deepEqual(
      pairs.map((pair) => pair.rightIndex),
      [0, 1, 2],
    )
  }
})

test('a diagonal ties with its perpendicular foot even for non-integer lengths', () => {
  const origin = point([0, 0])
  for (const [x, y] of [
    [1, 1],
    [1, 5],
    [0.5, 0.5],
  ]) {
    const foot = f(x, y)
    const edge = feature(
      lineString([
        [x - y, y + x],
        [x + y, y - x],
      ]),
    )
    const index = new SpatialIndex([foot, edge])
    assert.equal(planarDistance(origin, edge), planarDistance(origin, foot))
    assert.equal(index.nearest(origin)[0].index, 0)
  }
})

test('diagonal distances keep representable results at extreme coordinate scales', () => {
  for (const size of [2 ** -700, 2 ** 700, Number.MAX_VALUE]) {
    const diagonal = lineString([
      [-size, -size],
      [size, size],
    ])
    assert.equal(planarDistance(point([0, 0]), diagonal), 0)
    const d = planarDistance(point([0, size]), diagonal)
    assert.ok(Math.abs(d / size - Math.SQRT1_2) <= Number.EPSILON)
  }
})

test('MultiPoint measures the closest member against edges, holes and empty parts', () => {
  const edge = lineString([
    [0, 0],
    [25, 0],
  ])
  const query = multiPoint([[1, 7]])
  assert.equal(planarDistance(query, edge), 7)
  assert.equal(planarDistance(edge, query), 7)
  assert.equal(planarDistance(multiPoint([]), edge), Infinity)
  assert.equal(planarDistance(query, geometryCollection([])), Infinity)
  const inHole = [5, 5]
  assert.equal(planarDistance(multiPoint([[20, 20], inHole]), district), 1)
  assert.equal(planarDistance(district, multiPoint([inHole, [2, 2]])), 0)
})

test('integer point distances agree across the point index, edges and path length', () => {
  const origin = point([0, 0])
  for (const [x, y, radius] of [
    [20, 99, 101],
    [21, 220, 221],
  ]) {
    const edge = lineString([
      [x - y, y + x],
      [x + y, y - x],
    ])
    const target = f(x, y)
    const points = new SpatialIndex([target, f(radius, 0)])
    const mixed = new SpatialIndex([feature(edge), target])
    assert.equal(planarLength(lineString([origin.coordinates, [x, y]])), radius)
    assert.equal(planarDistance(origin, target), radius)
    assert.equal(planarDistance(origin, edge), radius)
    for (const index of [points, mixed]) {
      assert.equal(index.nearest(origin, { maxDistance: radius })[0].index, 0)
      assert.deepEqual(
        index.withinDistance(origin, radius).map((hit) => hit.distance),
        [radius, radius],
      )
    }
  }
})

test('nested point members keep exact radius matches and nearest ties in either query direction', () => {
  const edge = lineString([
    [0, 0],
    [25, 0],
  ])
  const sites = multiPoint([
    [20, 30, 0],
    [1, 7, 100],
  ])
  const far = envelope([80, 80, 90, 90])
  const nested = geometryCollection([far, geometryCollection([geometryCollection([]), point([1, 7])])])
  for (const query of [nested, geometryCollection([far, sites])]) {
    const index = new SpatialIndex([feature(edge), f(1, 14)])
    assert.equal(index.nearest(query)[0].index, 0)
    assert.deepEqual(
      index.withinDistance(query, 7).map((hit) => hit.index),
      [0, 1],
    )
    assert.deepEqual(index.withinDistance(query, 7 - 2 ** -50), [])
    const pairs = spatialJoin([feature(edge)], [feature(query)], {
      predicate: 'withinDistance',
      maxDistance: 7,
    })
    assert.deepEqual(
      pairs.map((pair) => pair.distance),
      [7],
    )
  }
})

test('rounding down a point member distance cannot admit a match outside the radius', () => {
  const edge = lineString([
    [0, 0],
    [7, 0],
  ])
  const sites = geometryCollection([multiPoint([[1, 61]])])
  const index = new SpatialIndex([feature(sites)])
  const below = 61 - 2 ** -47
  assert.deepEqual(index.withinDistance(edge, below), [])
  assert.deepEqual(index.nearest(edge, { maxDistance: below }), [])
  assert.equal(index.nearest(edge, { maxDistance: 61 })[0].distance, 61)
})

test('mixed collections consider point and non-point pairs and skip empty members', () => {
  const empty = multiPoint([])
  const sites = geometryCollection([geometryCollection([multiPoint([[1, 7]])]), envelope([30, 30, 35, 35])])
  const region = geometryCollection([empty, envelope([0, -1, 25, 0])])
  assert.equal(planarDistance(sites, region), 7)
  assert.equal(planarDistance(region, sites), 7)
  assert.equal(planarDistance(sites, geometryCollection([region, envelope([36, 30, 40, 35])])), 1)
  assert.equal(planarDistance(sites, geometryCollection([region, point([31, 31])])), 0)
  assert.equal(planarDistance(sites, geometryCollection([empty])), Infinity)
})

test('point distances between collections avoid underflow and overflow when squaring coordinates', () => {
  for (const n of [1e-200, 1e200]) {
    const sites = geometryCollection([multiPoint([[n, n]])])
    const origin = geometryCollection([point([0, 0])])
    const distance = Math.hypot(n, n)
    assert.equal(planarDistance(sites, origin), distance)
    const index = new SpatialIndex([feature(sites)])
    assert.deepEqual(index.withinDistance(origin, 0), [])
    assert.equal(index.nearest(origin, { maxDistance: distance })[0].distance, distance)
  }
})

test('a shared nearest endpoint ties across point, vertical and diagonal features', () => {
  const query = point([0, 0])
  const index = new SpatialIndex([
    feature(
      lineString([
        [1, 5],
        [1, 6],
      ]),
    ),
    feature(
      lineString([
        [1, 5],
        [2, 6],
      ]),
    ),
    feature(
      lineString([
        [2, 6],
        [1, 5],
      ]),
    ),
    f(1, 5),
  ])
  const hits = index.nearest(query, { k: 4 })
  assert.deepEqual(
    hits.map((hit) => hit.index),
    [0, 1, 2, 3],
  )
  assert.ok(hits.every((hit) => hit.distance === Math.hypot(1, 5)))
})

test('point distances consider segment ends, diagonals and all nonempty parts', () => {
  const origin = point([0, 0])
  const path = lineString([
    [3, 4],
    [3, 4],
    [8, 4],
    [10, 6],
  ])
  assert.equal(planarDistance(origin, path), 5)
  const diagonal = lineString([
    [0, 6],
    [6, 0],
  ])
  const collection = geometryCollection([geometryCollection([]), path, diagonal, point([7, 0])])
  assert.ok(Math.abs(planarDistance(origin, collection) - Math.sqrt(18)) < 1e-14)
  assert.equal(planarDistance(collection, point([2, 4])), 0)
  assert.equal(planarDistance(origin, geometryCollection([])), Infinity)
})

test('inclusive radius checks preserve the distance of the exact geometry', () => {
  const query = point([0, 0])
  const rectangle = envelope([1, 5, 2, 6])
  const radius = planarDistance(query, rectangle)
  const layer = [feature(rectangle), ...Array.from({ length: 80 }, (_, i) => f(100 + i, 100, i))]
  const index = new SpatialIndex(layer)
  assert.equal(index.nearest(query, { maxDistance: radius })[0].distance, radius)
  assert.equal(index.withinDistance(query, radius)[0].distance, radius)
  assert.deepEqual(index.nearest(query, { maxDistance: radius - 1e-14 }), [])

  const tiny = feature(envelope([1e-180, 1e-180, 1, 1]))
  const tinyIndex = new SpatialIndex([tiny])
  const edge = planarDistance(query, tiny)
  assert.equal(tinyIndex.nearest(query, { maxDistance: edge })[0].distance, edge)
  assert.equal(tinyIndex.withinDistance(query, edge)[0].distance, edge)
})

test('radius expansion preserves points on both sides of a cancelling coordinate', () => {
  for (const sign of [-1, 1]) {
    const query = point([sign, 0])
    const stations = [f(-1e-20 * sign, 0), f(-1e-10 * sign, 0)]
    const index = new SpatialIndex(stations)
    const radius = planarDistance(query, stations[0])
    assert.deepEqual(
      index.withinDistance(query, radius).map((h) => h.index),
      [0],
    )
    assert.deepEqual(
      index.nearest(query, { k: 2, maxDistance: radius }).map((h) => h.index),
      [0],
    )
    assert.deepEqual(index.withinDistance(query, radius - Number.EPSILON), [])
  }
})
