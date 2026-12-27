import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeGeoPackage, readGeoPackage } from 'gis-typescript/geopackage'
import * as gis from '../dist/index.js'

const localPython = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python'
const python = process.env.PYTHON ?? (existsSync(localPython) ? localPython : 'python3')
const dir = mkdtempSync(join(tmpdir(), 'gis-reference-'))
const { envelope, feature, polygon, point, lineString } = gis
const box = (...v) => envelope(v)
const donut = polygon([box(0, 0, 8, 8).coordinates[0], box(2, 2, 5, 5).coordinates[0].reverse()])
const shapes = [
  feature(donut, { name: 'Elbe 河', budget: 9.5, open: false }),
  feature(null, { name: '空', budget: null, open: null }),
  feature(gis.multiPolygon([box(10, 0, 11, 1).coordinates, box(12, 0, 13, 1).coordinates]), {
    name: 'München',
    budget: -19.25,
    open: true,
  }),
]
const geometries = [
  point([0, 0]),
  point([3, 3]),
  point([5, 3]),
  point([7, 7]),
  lineString([
    [0, 0],
    [8, 0],
  ]),
  lineString([
    [-2, -2],
    [10, 10],
  ]),
  lineString([
    [0, 8],
    [8, 0],
  ]),
  donut,
  box(-2, -2, 0, 0),
  box(0, 0, 1, 1),
  box(1, 3, 6, 7),
  shapes[2].geometry,
  gis.multiPoint([
    [7, 7],
    [8, 9],
  ]),
  gis.multiLineString([
    [
      [1, 2],
      [3, 4],
    ],
    [
      [4, 5],
      [8, 9],
    ],
  ]),
]
let seed = 5317
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
const lonlat = () => [rand() * 360 - 180, rand() * 160 - 80]
const pairs = geometries.flatMap((a) => geometries.map((b) => [a, b]))
for (let i = 0; i < 80; i++) {
  const triangle = () => {
    const x = rand() * 5,
      y = rand() * 5
    return polygon([
      [
        [x, y],
        [x + 2, y + 0.5],
        [x + 1, y + 4],
        [x, y],
      ],
    ])
  }
  pairs.push([triangle(), triangle()])
}
const projection = Array.from({ length: 140 }, (_, i) => {
  const p = lonlat()
  return [p, i % 2 ? gis.utmZone(p) : 3857]
})
const inverse = [
  [
    [0, 0],
    [179.9999, 0.00001],
  ],
  [
    [179, 72],
    [-179, 73],
  ],
  ...Array.from({ length: 100 }, () => [lonlat(), lonlat()]),
]
const areas = [
  donut,
  box(179, -2, 181, 2),
  ...Array.from({ length: 50 }, () => {
    const [x, y] = lonlat()
    return box(x, y, x + 0.5, y + 0.5)
  }),
].map((g) => gis.mapPositions(g, ([x, y]) => [x > 180 ? x - 360 : x, y]))
const binary = [
  ...geometries,
  point([1, 2, 0]),
  lineString([
    [0, 1, 3],
    [4, 5, 6],
  ]),
  gis.geometryCollection([donut, point([1, 2])]),
].map((input) => ({ input, hex: gis.toHex(gis.toWKB(input, { srid: 4326 })) }))
let comparisons = 0
function near(actual, expected, tolerance, where) {
  comparisons++
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    where + ' got ' + actual + ' expected ' + expected,
  )
}
try {
  const files = gis.writeShapefile(gis.featureCollection(shapes))
  for (const [ext, data] of Object.entries(files)) writeFileSync(join(dir, 'shapes.' + ext), data)
  const heights = gis.writeShapefile(
    feature(
      lineString([
        [350000, 5700000, -2],
        [350020, 5700000, 0],
        [350030, 5700010, 8],
      ]),
      { name: 'path' },
    ),
    { srsId: 32633 },
  )
  for (const [ext, data] of Object.entries(heights)) writeFileSync(join(dir, 'heights.' + ext), data)
  const sites = gis.featureCollection([
    feature(point([1, 2]), { name: 'Río', live: true, n: 3.125 }, 1),
    feature(null, { name: '駅', live: false, n: -29.25 }, 8),
  ])
  writeGeoPackage(
    join(dir, 'output.gpkg'),
    [4326, 3857, 32633, 32755].map((srsId) => ({ srsId, data: sites, name: 'sites_' + srsId })),
  )
  const operations = ['intersection', 'union', 'difference', 'symmetricDifference']
  const overlays = pairs.map(([a, b]) =>
    Object.fromEntries(operations.map((name) => [name, gis[name](a, b)])),
  )
  const result = JSON.parse(
    execFileSync(python, ['scripts/reference.py', dir], {
      input: JSON.stringify({ shapes, pairs, projection, inverse, areas, binary, overlays }),
      encoding: 'utf8',
      maxBuffer: 8_000_000,
    }),
  )
  console.log(result.versions)
  const gpkg = readGeoPackage(join(dir, 'input.gpkg'))
  assert.equal(gpkg.name, 'spots')
  assert.equal(gpkg.srsId, 4326)
  assert.deepEqual(gpkg.data.features, [
    feature(point([1, 2, 3]), { place: 'Park', value: 5 }, 1),
    feature(null, { place: 'Port', value: -2 }, 2),
  ])
  const data = Object.fromEntries(
    ['shp', 'dbf', 'shx'].map((ext) => [ext, readFileSync(join(dir, 'paths.' + ext))]),
  )
  const [path, missing] = gis.readShapefile(data).features
  assert.deepEqual(
    path.geometry,
    gis.multiLineString([
      [
        [1, 2, 0],
        [3, 4, 8],
      ],
      [
        [5, 6, 10],
        [6, 7, 11],
      ],
    ]),
  )
  assert.deepEqual(path.properties, { city: 'München', value: -12.75 })
  assert.equal(missing.geometry, null)
  assert.deepEqual(missing.properties, { city: '空', value: null })
  for (const [i, hex] of result.wkb.entries())
    assert.deepEqual(gis.readWKB(hex), { geometry: binary[i].input, srid: 4326 })
  for (const [i, [p, code]] of projection.entries()) {
    const xy = gis.projection(4326, code)(p)
    xy.forEach((v, j) => near(v, result.projection[i][j], 1e-5, 'projection ' + i))
    gis
      .projection(
        code,
        4326,
      )(xy)
      .forEach((v, j) => near(v, p[j], 1e-8, 'inverse projection ' + i))
  }
  for (const [i, [a, b]] of inverse.entries()) {
    const answer = gis.inverse(a, b)
    const [azi1, azi2, d] = result.inverse[i]
    near(answer.distance, d, 1e-6, 'distance ' + i)
    near(answer.initialBearing, (azi1 + 360) % 360, 1e-9, 'initial bearing ' + i)
    near(answer.finalBearing, (azi2 + 360) % 360, 1e-9, 'final bearing ' + i)
    gis.destination(a, d, answer.initialBearing).forEach((v, j) => near(v, b[j], 1e-8, 'destination ' + i))
  }
  areas.forEach((g, i) => near(gis.area(g), result.areas[i], 0.1, 'area ' + i))
  const failures = []
  for (const [i, [a, b]] of pairs.entries()) {
    for (const [name, expected] of Object.entries(result.pairs[i])) {
      try {
        const value = overlays[i][name] ?? gis[name](a, b)
        if (typeof expected === 'number')
          near(typeof value === 'number' ? value : gis.planarArea(value), expected, 1e-9, name + ' ' + i)
        else {
          comparisons++
          assert.equal(value, expected)
        }
      } catch (error) {
        failures.push({ i, name, error: error.message })
      }
    }
  }
  if (failures.length) {
    console.error(failures.slice(0, 20))
    throw new Error(failures.length + ' reference differences')
  }
  console.log(
    comparisons +
      ' numerical and predicate comparisons passed, ' +
      operations.length * pairs.length +
      ' complete overlay comparisons, plus ' +
      binary.length +
      ' EWKB exchanges and bidirectional Shapefile and GeoPackage exchange',
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
