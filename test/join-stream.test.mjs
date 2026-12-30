import test from 'node:test'
import assert from 'node:assert/strict'
import { feature, point, envelope, SpatialIndex, joinRows, spatialJoin, joinStream } from 'gis-typescript'

const features = [feature(point([0, 0]), { id: 0n }), feature(null), feature(point([4, 0]), { id: 2n })]
const areas = [
  feature(envelope([-1, -1, 1, 1]), { name: 'one' }),
  feature(envelope([-2, -2, 2, 2]), { name: 'two' }),
]

test('async joins consume a feature at a time and release unfinished sources', async () => {
  let reads = 0,
    closes = 0
  async function* source() {
    try {
      for (const feature of features) {
        reads++
        yield feature
      }
    } finally {
      closes++
    }
  }
  const index = new SpatialIndex(areas)
  const stream = joinStream(source(), index, { how: 'left' })
  assert.equal(reads, 0)
  assert.equal((await stream.next()).value.rightIndex, 0)
  assert.equal((await stream.next()).value.rightIndex, 1)
  assert.equal(reads, 1)
  await stream.return()
  assert.equal(closes, 1)
  for (const options of [
    { predicate: 'coveredBy', how: 'left' },
    { predicate: 'nearest', k: 2 },
    { predicate: 'withinDistance', maxDistance: 2, how: 'left' },
  ]) {
    const pairs = await Array.fromAsync(joinStream(source(), areas, options))
    assert.deepEqual(pairs, spatialJoin(features, index, options))
    assert.equal(pairs[0].left, features[0])
  }
  assert.equal(closes, 4)
})

test('cancellation between overlapping hits releases the input without pulling another row', async () => {
  const controller = new AbortController()
  let closed = false
  async function* source() {
    try {
      yield features[0]
      assert.fail('unexpected read')
    } finally {
      closed = true
    }
  }
  const stream = joinStream(source(), areas, { signal: controller.signal })
  assert.equal((await stream.next()).value.rightIndex, 0)
  controller.abort()
  await assert.rejects(stream.next(), { name: 'AbortError' })
  assert.ok(closed)
  await assert.rejects(joinStream([], areas, { signal: controller.signal }).next(), { name: 'AbortError' })
})

test('packed planar index hits preserve payloads, input order, boundary policy and distances', async () => {
  const west = { name: 'west' },
    east = { name: 'east' }
  const hits = Object.freeze([
    { item: east, index: 8, distance: 1 },
    { item: west, index: 2, distance: 2 },
  ])
  const tree = {
    query(geometry, predicate) {
      assert.equal(geometry, features[0].geometry)
      assert.equal(predicate, 'coveredBy')
      return [{ item: east, index: 8 }]
    },
    nearestK(geometry, k, limit) {
      assert.equal(geometry, features[0].geometry)
      assert.equal(k, 1)
      assert.equal(limit, 10)
      return hits.slice(0, k)
    },
    withinDistance(geometry, limit) {
      assert.equal(geometry, features[0].geometry)
      assert.equal(limit, 2)
      return hits
    },
  }
  const rows = features.slice(0, 2)
  const options = { how: 'left', predicate: 'coveredBy' }
  const pairs = await Array.fromAsync(joinStream(rows, tree, options))
  assert.deepEqual(pairs, [...joinRows(rows, tree, options)])
  assert.deepEqual(pairs, spatialJoin(rows, tree, options))
  assert.equal(pairs[0].right, east)
  assert.deepEqual(
    pairs.map((p) => [p.leftIndex, p.rightIndex]),
    [
      [0, 8],
      [1, null],
    ],
  )
  const nearest = spatialJoin(rows, tree, { predicate: 'nearest', maxDistance: 10 })
  assert.deepEqual(
    nearest.map((p) => [p.rightIndex, p.distance]),
    [[8, 1]],
  )
  const radius = spatialJoin(rows, tree, { predicate: 'withinDistance', maxDistance: 2 })
  assert.deepEqual(
    radius.map((p) => [p.rightIndex, p.distance]),
    [
      [2, 2],
      [8, 1],
    ],
  )
  assert.equal(radius[0].right, west)
  assert.throws(() => spatialJoin(rows, tree, { predicate: 'nearest', metric: 'geodesic' }), /planar/)
})

test('typed empty points and missing geometries keep left rows without spatial matches', async () => {
  const empty = feature(null, { id: 4 })
  empty.geometry = { type: 'Point', coordinates: [], dimensions: 'XYM' }
  const left = [empty, feature(null)]
  const right = {
    query: () => assert.fail('empty disjoint query'),
    nearestK: () => assert.fail('nearest query'),
    withinDistance: () => assert.fail('radius query'),
  }
  for (const target of [right, areas]) {
    const result = await Array.fromAsync(joinStream(left, target, { how: 'left', predicate: 'disjoint' }))
    assert.deepEqual(
      result.map((row) => [row.leftIndex, row.rightIndex]),
      [
        [0, null],
        [1, null],
      ],
    )
  }
})

test('a geometry accessor keeps full source records and runs once per left row', async () => {
  const records = [
    { id: 9007199254740995n, xy: [10, 20, 40] },
    { id: -1n, xy: null },
  ]
  const seen = []
  const pairs = await Array.fromAsync(
    joinStream(records, areas, {
      how: 'left',
      getGeometry(row, index) {
        seen.push(index)
        return row.xy && point([row.xy[0] - 10, row.xy[1] - 20])
      },
    }),
  )
  assert.deepEqual(seen, [0, 1])
  assert.deepEqual(
    pairs.map((p) => [p.left.id, p.leftIndex, p.rightIndex]),
    [
      [records[0].id, 0, 0],
      [records[0].id, 0, 1],
      [-1n, 1, null],
    ],
  )
  assert.equal(pairs[0].left, records[0])
  assert.deepEqual(records[0].xy, [10, 20, 40])
})

test('a decoded geometry column supports nulls, bigint attributes and bad field diagnostics', async () => {
  const rows = [
    { id: 1n, site: null },
    { id: 9007199254740999n, site: point([0, 0]) },
  ]
  const joined = await Array.fromAsync(joinStream(rows, areas, { geometryColumn: 'site', how: 'left' }))
  assert.deepEqual(
    joined.map((pair) => pair.rightIndex),
    [null, 0, 1],
  )
  assert.equal(joined[1].left, rows[1])
  await assert.rejects(joinStream(rows, areas, { geometryColumn: 'other' }).next(), /missing other at row 0/)
  await assert.rejects(
    joinStream(rows, areas, { geometryColumn: 'id' }).next(),
    /decoded geometry in id at row 0/,
  )
  await assert.rejects(
    joinStream(rows, areas, { geometryColumn: 'site', getGeometry: (row) => row.site }).next(),
    /column or an accessor/,
  )
})
