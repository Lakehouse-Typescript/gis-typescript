import assert from 'node:assert/strict'
import test from 'node:test'
import { bbox, fromWKB, isValid, planarArea, polygonizeMask, signedArea, toWKB } from 'gis-typescript'

test('projects the edges of a one-channel matrix and keeps holes, islands and empty masks', () => {
  const data = Uint8Array.from([1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1, 0, 0, 0, 1, 1, 1, 1, 1, 1])
  const original = data.slice()
  const shape = polygonizeMask({ rows: 5, cols: 5, data }, { origin: [1e8, 1e8], pixelSize: [0.5, -2] })
  assert.deepEqual(
    shape.coordinates.map((p) => p.length),
    [2, 1],
  )
  assert.deepEqual(
    shape.coordinates[0].map((ring) => ring.length),
    [5, 5],
  )
  assert.deepEqual(bbox(shape), [1e8, 1e8 - 10, 1e8 + 2.5, 1e8])
  assert.equal(planarArea(shape), 17)
  assert.deepEqual(fromWKB(toWKB(shape)), shape)
  assert.equal(isValid(shape), true)
  assert.deepEqual(data, original)
  assert.deepEqual(polygonizeMask({ rows: 0, cols: 0, data: [] }).coordinates, [])
})

test('extracts alpha from a packed subview and validates the raster layout', () => {
  const pixels = {
    width: 2,
    height: 1,
    data: Uint8ClampedArray.from([9, 9, 1, 2, 3, 0, 0, 0, 0, 255, 9]).subarray(2, 10),
  }
  const shape = polygonizeMask(pixels, { channel: 3 })
  assert.deepEqual(bbox(shape), [1, 0, 2, 1])
  assert.equal(planarArea(shape), 1)
  assert.throws(() => polygonizeMask(pixels), /channel/)
  assert.throws(() => polygonizeMask(pixels, { channel: 4 }), /channel/)
  assert.throws(() => polygonizeMask({ ...pixels, width: 3 }, { channel: 0 }), /channel/)
  assert.throws(() => polygonizeMask({ ...pixels, width: -1 }), /dimensions/)
  assert.throws(() => polygonizeMask(pixels, { channel: 3, origin: [1e20, 0] }), /local origin/)
  assert.throws(() => polygonizeMask(pixels, { channel: 3, origin: [0, -1e20] }), /local origin/)
  assert.throws(() => polygonizeMask(pixels, { pixelSize: [1, 0] }), /pixel sizes/)
  assert.throws(() => polygonizeMask({ width: 1, height: 1, data: [NaN] }), /finite mask values/)
})

test('corner contacts give simple rings with the correct winding and area', () => {
  for (const mask of [0, 1, 17, 170, 186, 239, 341, 495, 511]) {
    const data = Uint8Array.from({ length: 9 }, (_, i) => (mask >> i) & 1)
    const shape = polygonizeMask({ width: 3, height: 3, data })
    assert.equal(isValid(shape), true)
    assert.equal(
      planarArea(shape),
      data.reduce((n, x) => n + x, 0),
    )
    for (const [outer, ...holes] of shape.coordinates) {
      assert.ok(signedArea(outer) > 0)
      for (const hole of holes) assert.ok(signedArea(hole) < 0)
    }
  }
})
