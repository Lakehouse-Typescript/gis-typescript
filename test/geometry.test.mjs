import test from 'node:test'
import assert from 'node:assert/strict'
import * as g from 'gis-typescript'

const rect = g.envelope([0, 0, 8, 8])
const hole = g.envelope([2, 2, 6, 6])
const ring = g.polygon([rect.coordinates[0], hole.coordinates[0]])
const p = g.point
const near = (a, b, tol = 1e-8) => assert.ok(Math.abs(a - b) <= tol, a + ' vs ' + b)

test('validation retains JSON members and reports the first invalid nested ordinate', () => {
  const f = g.feature(g.geometryCollection([p([3, 4, 5]), ring]), null, 0)
  f.foreign = { key: true }
  const fc = g.featureCollection([g.feature(null), f])
  assert.deepEqual(g.parseGeoJSON('\uFEFF' + JSON.stringify(fc)), fc)
  assert.deepEqual(g.bbox(fc), [0, 0, 8, 8])
  assert.equal(Array.from(g.positions(fc)).length, 11)
  assert.equal(Array.from(g.parts(fc)).length, 2)
  f.geometry.geometries[1] = structuredClone(ring)
  f.geometry.geometries[1].coordinates[1][2][0] = NaN
  assert.throws(
    () => g.assertGeoJSON(fc),
    (e) => e.path === '$.features[1].geometry.geometries[1].coordinates[1][2][0]',
  )
})
test('input guards catch malformed geometry, members, dimensions, bounds and recursion', () => {
  for (const obj of [
    null,
    {},
    [],
    { type: 'Circle' },
    { type: 'Point', coordinates: [1] },
    { type: 'Point', coordinates: [1, 2, 3, 4] },
    { type: 'Point', coordinates: [1, 2], properties: {} },
    {
      type: 'LineString',
      coordinates: [
        [1, 2],
        [3, 4, 5],
      ],
    },
    { type: 'LineString', coordinates: [] },
    {
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [1, 2],
          [0, 1],
          [1, 1],
        ],
      ],
    },
    { type: 'Feature', properties: {} },
    { type: 'Feature', geometry: null, properties: [] },
    { type: 'FeatureCollection', features: [rect] },
    { type: 'GeometryCollection', geometries: [g.feature(rect)] },
    { ...rect, bbox: [1, 1, 3, -2] },
    { ...rect, bbox: [0, 0, 10] },
    { ...g.feature(null), id: false },
  ]) {
    assert.equal(g.isGeoJSON(obj), false, JSON.stringify(obj))
    assert.equal(g.isValid(obj), false)
  }
  const loop = { type: 'GeometryCollection', geometries: [] }
  loop.geometries.push(loop)
  assert.throws(() => g.assertGeoJSON(loop), /nesting/)
  assert.equal(g.isGeoJSON(p([195, 93])), true)
  assert.equal(g.isGeoJSON(p([195, 93]), { geographic: true }), false)
  assert.equal(g.isGeoJSON({ ...p([179, 0]), bbox: [179, -1, -179, 1] }, { geographic: true }), true)
  assert.throws(() => g.envelope([0, 0, 0, 1]))
  assert.throws(() => g.point([Infinity, 1]))
})
test('coordinate mapping preserves metadata and copies positions before invoking user code', () => {
  const fc = g.featureCollection([
    g.feature(
      g.multiPoint([
        [1, 2, 0],
        [3, 4, 1],
      ]),
      { id: 0 },
      'a',
    ),
    g.feature(null, null),
  ])
  fc.bbox = fc.features[0].bbox = fc.features[0].geometry.bbox = [1, 2, 3, 4]
  fc.vendor = 9
  const copy = g.mapPositions(fc, (p) => {
    p[0] += 10
    return p
  })
  assert.deepEqual(g.bbox(copy), [11, 2, 13, 4])
  assert.deepEqual(g.bbox(fc), [1, 2, 3, 4])
  assert.ok(!('bbox' in copy) && !('bbox' in copy.features[0]) && !('bbox' in copy.features[0].geometry))
  assert.equal(copy.vendor, 9)
  assert.equal(copy.features[0].id, 'a')
  assert.equal(copy.features[1].geometry, null)
  assert.throws(() => g.mapPositions(fc, () => [1, NaN]))
})
test('ellipsoid direct and inverse solutions cover the equator, dateline and antipodes', () => {
  near(g.distance([0, 0], [1, 0]), 111319.49079327357)
  near(g.distance([0, 0], [180, 0]), 20003931.458625447)
  near(g.bearing([0, 0], [-1, 0]), 270)
  const r = g.inverse([179, 0], [-179, 0])
  near(r.distance, 222638.98158654713)
  const end = g.destination([179, 0, 15], r.distance, r.initialBearing)
  near(end[0], -179)
  near(end[1], 0)
  assert.equal(end[2], 15)
  const circle = g.geodesicCircle([12, 48], 100, 32)
  assert.equal(circle.coordinates[0].length, 33)
  for (const pt of circle.coordinates[0]) near(g.distance([12, 48], pt), 100, 1e-6)
  assert.throws(() => g.geodesicCircle([0, 0], 10, 2))
  assert.throws(() => g.distance([0, 100], [1, 1]))
})
test('path interpolation clamps, skips repeated vertices and interpolates Z', () => {
  const line = g.lineString([
    [0, 0, 0],
    [0, 0, 0],
    [3, 4, 10],
  ])
  assert.deepEqual(g.along(line, 2.5, 'planar'), [1.5, 2, 5])
  assert.deepEqual(g.along(line, -1), [0, 0, 0])
  assert.deepEqual(g.along(line, 1e8), [3, 4, 10])
  const path = g.lineString([
    [0, 0],
    [1, 0],
    [2, 0],
  ])
  near(g.along(path, g.length(path) * 0.75)[0], 1.5)
  near(g.planarLength(line), 5)
})
test('along preserves the stored longitude and elevation at a measured dateline vertex', () => {
  const stop = [-180, -40, 300]
  const prefix = g.lineString([[160, -40, 100], [179, -40, 200], stop])
  const route = g.lineString([...prefix.coordinates, [-178, -40, 400]])
  const at = g.length(prefix)
  for (const line of [prefix, route]) {
    const position = g.along(line, at)
    assert.deepEqual(position, stop)
    assert.notEqual(position, stop)
  }
})
test('along keeps the first elevation at a repeated planar vertex without snapping nearby distances', () => {
  const prefix = g.lineString([
    [0, 0, 0],
    [1, 1, 100],
    [8, 1, 200],
  ])
  const route = g.lineString([...prefix.coordinates, [8, 1, 800], [9, 1, 900]])
  const at = g.planarLength(prefix)
  const step = 2 ** -49 // One floating-point step at 7 + sqrt(2).
  assert.deepEqual(g.along(route, at, 'planar'), [8, 1, 200])
  assert.ok(g.along(route, at - step, 'planar')[0] < 8)
  assert.ok(g.along(route, at + step, 'planar')[0] > 8)
})
test('areas use ring roles, preserve precision at large offsets and include all boundaries', () => {
  assert.equal(g.planarArea(ring), 48)
  assert.equal(g.planarArea(g.envelope([1e10, 1e10, 1e10 + 3, 1e10 + 4])), 12)
  assert.equal(g.planarLength(ring), 48)
  near(g.area(g.envelope([0, 0, 1, 1])), 12308778361.469452, 1e-4)
  near(g.area(ring), g.area(rect) - g.area(hole))
  near(g.length(ring), g.length(rect) + g.length(hole), 1e-6)
  const rewound = g.rewind(ring)
  assert.ok(g.signedArea(rewound.coordinates[0]) > 0 && g.signedArea(rewound.coordinates[1]) < 0)
  assert.ok(g.signedArea(ring.coordinates[1]) > 0)
  assert.deepEqual(
    g.geographicBBox(
      g.multiPoint([
        [179, 10],
        [-179, -3],
        [178, 2],
      ]),
    ),
    [178, -3, -179, 10],
  )
  assert.equal(g.geographicBBox(g.geometryCollection([])), null)
})
test('projected coordinates use XY order, preserve elevation and implement all UTM zones', () => {
  const [x, y, z] = g.projection('OGC:CRS84', 'EPSG:3857')([13, 52, 17])
  near(x, 1447153.3803125564)
  near(y, 6800125.454397307)
  assert.equal(z, 17)
  assert.equal(g.utmZone([180, 0]), 32660)
  assert.equal(g.utmZone([6, 60]), 32632)
  assert.equal(g.utmZone([20, 76]), 32633)
  assert.equal(g.utmZone([151, -33]), 32756)
  for (let i = 1; i <= 60; i++)
    for (const lat of [-45, 45]) {
      const start = [i * 6 - 183, lat]
      const zone = g.utmZone(start)
      const out = g.reproject(p(start), 4326, zone)
      near(out.coordinates[0], 500000)
      const restored = g.reproject(out, zone, 4326)
      restored.coordinates.forEach((n, j) => near(n, start[j]))
    }
  assert.throws(() => g.utmZone([0, 85]))
  assert.throws(() => g.projection(4326, 3857)([0, 90]))
  assert.throws(() => g.projection(999999, 4326), /projection/)
})
test('UTM zone boundaries distinguish the west side from the meridian in both hemispheres', () => {
  for (const [lat, base] of [
    [45, 32600],
    [-45, 32700],
  ]) {
    for (let zone = 1; zone < 60; zone++) {
      const edge = zone * 6 - 180
      // One representable step on either side of each internal zone boundary.
      const step = edge === 0 ? Number.MIN_VALUE : 2 ** (Math.floor(Math.log2(Math.abs(edge))) - 52)
      assert.equal(g.utmZone([edge - step, lat]), base + zone)
      assert.equal(g.utmZone([edge, lat]), base + zone + 1)
      assert.equal(g.utmZone([edge + step, lat]), base + zone + 1)
    }
    assert.equal(g.utmZone([-180, lat]), base + 1)
    assert.equal(g.utmZone([180, lat]), base + 60)
  }
  assert.equal(g.utmZone([3 - 2 ** -51, 60]), 32631)
  assert.equal(g.utmZone([3, 60]), 32632)
  assert.equal(g.utmZone([-Number.MIN_VALUE, 75]), 32630)
  assert.equal(g.utmZone([0, 75]), 32631)
})
test('projected dateline vertices round-trip to valid WGS84 positions including elevation', () => {
  for (const source of [3857, 32601, 32660]) {
    for (const lon of [-180, 180]) {
      const original = [lon, 0, 12]
      const projected = g.projection(4326, source)(original)
      const restored = g.projection(source, 'CRS:84')(projected)
      near(g.distance(original, restored), 0)
      assert.equal(restored[2], 12)
      if (source === 3857) assert.equal(restored[0], lon)
    }
  }
  assert.throws(() => g.projection(3857, 4326)([2e8, 0]), /out of range/)
})
test('tile edges clamp at the poles and world longitude edges', () => {
  assert.deepEqual(g.tileAt([180, -90], 2), { x: 3, y: 3, z: 2 })
  assert.deepEqual(g.tileAt([-180, 90], 2), { x: 0, y: 0, z: 2 })
  assert.deepEqual(g.tileAt([0, 0], 2), { x: 2, y: 2, z: 2 })
  const world = g.tileBounds({ x: 0, y: 0, z: 0 })
  near(world[3], 85.0511287798066)
  near(world[1], -world[3])
  assert.throws(() => g.tileAt([0, 0], -1))
  assert.throws(() => g.tileBounds({ x: 1, y: 2, z: 0 }))
})
test('northwest corners round-trip through tile bounds at low and high zooms', () => {
  for (const z of [0, 2, 10, 30]) {
    const n = 2 ** z
    const step = Math.max(1, n / 1024)
    for (let y = 0; y < n; y += step) {
      const tile = { x: n - 1 - y, y, z }
      const [west, , , north] = g.tileBounds(tile)
      assert.deepEqual(g.tileAt([west, north], z), tile)
    }
  }
})
test('tile lookup distinguishes points immediately across a shared edge', () => {
  const tile = { x: 1, y: 1, z: 2 }
  const [west, , , north] = g.tileBounds(tile)
  // Both coordinates have magnitude between 64 and 128, so this is one floating-point step.
  const step = 2 ** -46
  assert.deepEqual(g.tileAt([west - step, north + step], 2), { x: 0, y: 0, z: 2 })
  assert.deepEqual(g.tileAt([west + step, north - step], 2), tile)
  assert.deepEqual(g.tileAt([-1e-15, 1e-15], 2), tile)
  assert.deepEqual(g.tileAt([1e-15, -1e-15], 2), { x: 2, y: 2, z: 2 })
})
test('exact point location distinguishes holes, vertices and outer edges', () => {
  for (const [xy, loc] of [
    [[1, 1], 'interior'],
    [[3, 3], 'exterior'],
    [[2, 4], 'boundary'],
    [[8, 8], 'boundary'],
    [[4, 8], 'boundary'],
    [[9, 0], 'exterior'],
    [[-1, 0], 'exterior'],
    [[1, 2], 'interior'],
  ]) {
    assert.equal(g.locatePoint(xy, ring), loc)
    assert.equal(g.covers(ring, p(xy)), loc !== 'exterior')
    assert.equal(g.contains(ring, p(xy)), loc === 'interior')
    assert.equal(g.pointInPolygon(xy, ring, false), loc === 'interior')
    assert.equal(g.touches(p(xy), ring), loc === 'boundary')
  }
  assert.equal(g.locatePoint([1, 1], g.multiPolygon([hole.coordinates, rect.coordinates])), 'interior')
})
test('overlays preserve area identities, shared edges and mixed dimensions', () => {
  const b = g.envelope([6, 1, 9, 3])
  assert.equal(g.planarArea(g.intersection(rect, b)), 4)
  assert.equal(g.planarArea(g.union(rect, b)), 66)
  assert.equal(g.planarArea(g.difference(rect, b)), 60)
  assert.equal(g.planarArea(g.symmetricDifference(rect, b)), 62)
  assert.equal(g.planarArea(g.dissolve(g.geometryCollection([rect, b]))), 66)
  assert.equal(g.relate(rect, b), '212101212')
  assert.ok(g.overlaps(rect, b))
  assert.equal(g.intersection(rect, g.envelope([8, 0, 10, 8])).type, 'LineString')
  const line = g.lineString([
    [-1, 3],
    [9, 3],
  ])
  assert.ok(g.crosses(line, ring))
  assert.equal(g.planarLength(g.intersection(line, ring)), 4)
  assert.equal(g.planarLength(g.clip(line, [0, 0, 2, 4])), 2)
  assert.ok(g.equals(g.intersection(rect, hole), hole))
  assert.equal(g.nearestPoints(p([4, 4]), ring)[0][0], 4)
  assert.equal(g.planarDistance(ring, p([4, 4])), 2)
})
test('centroid, interior point, validity, hull, buffer and simplification', () => {
  assert.deepEqual(g.centroid(ring), p([4, 4]))
  assert.ok(g.contains(ring, g.pointOnSurface(ring)))
  assert.ok(g.equals(g.convexHull(ring), rect))
  assert.equal(g.planarArea(g.buffer(rect, -1)), 36)
  near(g.planarArea(g.buffer(p([0, 0]), 1, 128)), Math.PI, 0.0001)
  const bow = g.polygon([
    [
      [0, 0],
      [2, 2],
      [0, 2],
      [2, 0],
      [0, 0],
    ],
  ])
  assert.equal(g.isValid(bow), false)
  const problem = g.validityProblem(g.featureCollection([g.feature(rect), g.feature(bow)]))
  assert.equal(problem.featureIndex, 1)
  assert.deepEqual(problem.position, [1, 1])
  assert.deepEqual(
    g.simplify(
      g.lineString([
        [0, 0],
        [1, 0.01],
        [2, 0],
      ]),
      0.1,
    ),
    g.lineString([
      [0, 0],
      [2, 0],
    ]),
  )
  assert.throws(() => g.buffer(rect, 1, 0))
  assert.throws(() => g.simplify(rect, -1))
})
test('empty and missing geometries have explicit results', () => {
  const empty = g.geometryCollection([])
  assert.deepEqual(g.intersection(rect, g.envelope([9, 9, 10, 10])), empty)
  assert.deepEqual(g.difference(rect, rect), empty)
  assert.deepEqual(g.buffer(rect, -100), empty)
  assert.deepEqual(g.union(empty, rect), rect)
  assert.equal(g.planarDistance(empty, rect), Infinity)
  assert.equal(g.nearestPoints(empty, rect), null)
  assert.equal(g.centroid(empty), null)
  assert.equal(g.pointOnSurface(empty), null)
  assert.equal(g.bbox(g.feature(null)), null)
  assert.equal(g.length(g.feature(null)), 0)
  assert.throws(() => g.geometryOf(g.feature(null)))
})
