import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { point, feature, SpatialIndex } from 'gis-typescript'

let state = 2307
const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 10000
const count = Number(process.argv[2] ?? 100000)
if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError('expected a positive feature count')
const samples = Array.from({ length: count }, (_, id) => feature(point([random(), random()]), { id }))
const queries = Array.from({ length: 1000 }, () => point([random(), random()]))
const time = () => performance.now()
const t0 = time()
const index = new SpatialIndex(samples)
const t1 = time()
const matches = queries.map((q) => index.nearest(q)[0])
const t2 = time()
let hits = 0
for (const {
  coordinates: [x, y],
} of queries)
  hits += index.search([x - 50, y - 50, x + 50, y + 50]).length
const t3 = time()
for (const [
  i,
  {
    coordinates: [x, y],
  },
] of queries.slice(0, 20).entries()) {
  let best = Infinity,
    id = -1
  for (const f of samples) {
    const [u, v] = f.geometry.coordinates
    const d = Math.hypot(x - u, y - v)
    if (d < best) {
      best = d
      id = f.properties.id
    }
  }
  assert.equal(id, matches[i].index)
}
console.log(
  JSON.stringify({
    node: process.version,
    features: index.size,
    queries: queries.length,
    buildMs: Math.round(t1 - t0),
    nearestMs: Math.round(t2 - t1),
    windowMs: Math.round(t3 - t2),
    windowHits: hits,
    checkedAgainstScan: 20,
    heapMiB: Math.round(process.memoryUsage().heapUsed / 1024 ** 2),
  }),
)
