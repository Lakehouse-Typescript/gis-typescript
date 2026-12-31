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

test('built-in joins copy only consumed matches and keep the indexed features isolated', async (t) => {
  const index = new SpatialIndex(Array.from({ length: 64 }, (_, id) => feature(point([0, 0]), { id })))
  const clone = t.mock.method(globalThis, 'structuredClone')
  for (const options of [
    { predicate: 'intersects' },
    { predicate: 'disjoint' },
    { predicate: 'withinDistance', maxDistance: 0 },
    { predicate: 'nearest', k: 64 },
    { predicate: 'withinDistance', maxDistance: 0, metric: 'geodesic' },
    { predicate: 'nearest', k: 64, metric: 'geodesic' },
  ]) {
    const left = [options.predicate === 'disjoint' ? features[2] : features[0]]
    const copies = clone.mock.callCount()
    const sync = joinRows(left, index, options)
    const first = sync.next().value
    assert.equal(first.rightIndex, 0)
    assert.equal(clone.mock.callCount(), copies + 1)
    first.right.properties.id = -1
    sync.return()

    const controller = new AbortController()
    const stream = joinStream(left, index, { ...options, signal: controller.signal })
    assert.equal((await stream.next()).value.right.properties.id, 0)
    assert.equal((await stream.next()).value.right.properties.id, 1)
    controller.abort()
    await assert.rejects(stream.next(), { name: 'AbortError' })
    assert.equal(clone.mock.callCount(), copies + 3)
  }
})

test('changing a yielded row leaves the remaining distances and join settings intact', async () => {
  const left = [feature(point([0, 0])), feature(point([1, 0]))]
  const right = [feature(point([2, 0])), feature(point([4, 0]))]
  const options = { predicate: 'nearest', k: 2 }
  const stream = joinStream(left, right, options)
  const first = (await stream.next()).value
  assert.equal(first.distance, 2)
  first.left.geometry.coordinates[0] = 100
  options.k = 1
  const rest = await Array.fromAsync(stream)
  assert.deepEqual(
    rest.map(({ leftIndex, rightIndex, distance }) => [leftIndex, rightIndex, distance]),
    [
      [0, 1, 4],
      [1, 0, 1],
      [1, 1, 3],
    ],
  )
})

test('invalid joins fail before reading the left side, even when it is empty', async () => {
  const external = {
    query: () => assert.fail('unexpected query'),
    nearestK: () => assert.fail('unexpected nearest'),
    withinDistance: () => assert.fail('unexpected radius'),
  }
  const unread = {
    [Symbol.asyncIterator]: () => assert.fail('unexpected read'),
  }
  for (const target of [areas, new SpatialIndex(areas), external]) {
    for (const [options, error] of [
      [{ predicate: 'invalid' }, /unknown spatial predicate/],
      [{ predicate: 'intersects', maxDistance: 1 }, /distance predicate/],
      [{ predicate: 'within', metric: 'geodesic' }, /distance predicate/],
      [{ predicate: 'withinDistance', maxDistance: 1, k: 1 }, /k requires nearest/],
      [{ predicate: 'nearest', k: 0 }, /positive integer/],
      [{ predicate: 'nearest', k: 1.5 }, /positive integer/],
      [{ predicate: 'nearest', maxDistance: -1 }, /non-negative/],
      [{ predicate: 'withinDistance' }, /finite number/],
      [{ predicate: 'withinDistance', maxDistance: Infinity }, /finite number/],
      [{ predicate: 'withinDistance', maxDistance: -1 }, /non-negative/],
      [{ predicate: 'nearest', metric: 'unknown' }, /metric|planar/],
      [{ predicate: 'nearest', metric: 'geodesic' }, /point layers|planar/],
      [{ predicate: 'withinDistance', maxDistance: 1, metric: 'geodesic' }, /point layers|planar/],
    ]) {
      assert.throws(() => spatialJoin([], target, options), error)
      assert.throws(() => joinRows([], target, options).next(), error)
      await assert.rejects(joinStream([], target, options).next(), error)
      await assert.rejects(joinStream(unread, target, options).next(), error)
    }
  }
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
