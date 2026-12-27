import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as g from 'gis-typescript'

function run(args, input = '', status = 0) {
  const r = spawnSync(process.execPath, ['dist/cli.js', ...args], { input, encoding: 'utf8', timeout: 12000 })
  assert.equal(r.status, status, [args, r.error, r.stdout, r.stderr].join('\n'))
  if (status === 0) assert.equal(r.stderr, '')
  return r
}
const json = (args, input) => JSON.parse(run(args, input).stdout)
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gis-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return (name) => join(dir, name)
}

test('help, errors, stdin, metadata and typed reports', () => {
  assert.match(run(['--help']).stdout, /gis-ts/)
  assert.match(run(['convert', '--wrong'], '', 1).stderr, /Unknown option/)
  assert.match(run(['validate'], '{}', 1).stderr, /unknown GeoJSON type/)
  assert.match(run(['validate', '--geographic', '-i', 'wkt'], 'POINT (181 1)', 1).stderr, /range/)
  const r = run(['validate', '-i', 'wkt'], 'POLYGON((0 0,1 1,1 0,0 1,0 0))', 1)
  assert.equal(JSON.parse(r.stdout).valid, false)
  assert.deepEqual(json(['info', '-i', 'wkt'], 'SRID=4326;POINT (1 2)'), {
    features: 1,
    types: { Point: 1 },
    vertices: 1,
    bbox: [1, 2, 1, 2],
    srid: 4326,
  })
  assert.deepEqual(json(['measure', '--planar', '-i', 'wkt'], 'LINESTRING(1 2,4 6)'), { area: 0, length: 5 })
  assert.ok(json(['distance', '-74,40', '-73,41']).distance > 139000)
})
test('project, clip, and stream NDJSON to RFC 8142 and back', () => {
  const wkt = run(['project', '-i', 'wkt', '--to', '32633', '-f', 'wkt'], 'POINT (13 52)').stdout
  assert.match(wkt, /^SRID=32633;/)
  const [x, y] = json(['project', '-i', 'wkt', '--to', '4326'], wkt).coordinates
  assert.ok(Math.abs(x - 13) < 1e-8 && Math.abs(y - 52) < 1e-8)
  const data = Array.from({ length: 1500 }, (_, i) =>
    JSON.stringify(g.feature(g.point([1, 2]), { city: '東京' }, i)),
  ).join('\n')
  const records = run(['project', '-i', 'ndjson', '-f', 'geojsonseq', '--to', '3857'], data).stdout
  assert.equal(records.split('\x1e').length, 1501)
  const output = run(['convert', '-i', 'geojsonseq', '-f', 'ndjson'], records).stdout.trim().split('\n')
  assert.equal(output.length, 1500)
  assert.equal(JSON.parse(output.at(-1)).id, 1499)
  assert.equal(JSON.parse(output[0]).properties.city, '東京')
  assert.deepEqual(
    g.bbox(json(['clip', '--bbox', '-1,-1,1,1', '-i', 'wkt'], 'LINESTRING(-2 0,2 0)')),
    [-1, 0, 1, 0],
  )
})
test('Shapefile conversion includes attributes, refuses overwrites and rolls back sidecars', (t) => {
  const path = temp(t)
  const csv = 'longitude,latitude,name\n13,52,Berlin\n14,53,River\n'
  run(['convert', '-i', 'csv', '-o', path('cities.shp')], csv)
  assert.equal(run(['convert', path('cities.shp'), '-f', 'csv']).stdout, csv)
  assert.match(run(['convert', '-i', 'wkt', '-o', path('cities.shp')], 'POINT(1 2)', 1).stderr, /EEXIST/)
  writeFileSync(path('old.dbf'), 'retained')
  run(['convert', '-i', 'csv', '-o', path('old.shp')], csv, 1)
  assert.equal(existsSync(path('old.shp')), false)
  assert.equal(existsSync(path('old.shx')), false)
  assert.equal(readFileSync(path('old.dbf'), 'utf8'), 'retained')
  run(['convert', '-i', 'csv', '-o', path('cities.ndjson')], csv)
  assert.equal(json(['info', path('cities.ndjson')]).features, 2)
})
test('spatial joins preserve duplicate names and feature IDs, overlay checks SRIDs', (t) => {
  const path = temp(t)
  writeFileSync(
    path('zones.geojson'),
    JSON.stringify(g.feature(g.envelope([0, 0, 4, 4]), { name: 'zone' }, 1)),
  )
  writeFileSync(path('sites.csv'), 'longitude,latitude,name\n1,1,A\n5,1,B')
  const joined = json([
    'join',
    path('sites.csv'),
    path('zones.geojson'),
    '--how',
    'left',
    '--predicate',
    'within',
  ])
  assert.equal(joined.features[0].properties.left.name, 'A')
  assert.equal(joined.features[0].properties.right.name, 'zone')
  assert.equal(joined.features[0].properties.rightId, 1)
  assert.equal(joined.features[1].properties.right, null)
  const nearest = json(['join', path('sites.csv'), path('zones.geojson'), '--predicate', 'nearest'])
  assert.equal(nearest.features[1].properties.distance, 1)
  writeFileSync(path('box.wkt'), 'SRID=4326;' + g.toWKT(g.envelope([1, 1, 5, 5])))
  const intersection = json(['intersection', path('box.wkt'), path('zones.geojson')])
  assert.equal(g.planarArea(intersection), 9)
  writeFileSync(path('wrong.wkt'), 'SRID=3857;POINT(1 2)')
  assert.match(run(['union', path('box.wkt'), path('wrong.wkt')], '', 1).stderr, /same CRS/)
})

test('projected Shapefiles carry their CRS to the next command', (t) => {
  const path = temp(t)
  run(['project', '-i', 'wkt', '--to', '32633', '-o', path('survey.shp')], 'POINT Z (13 52 0)')
  assert.match(readFileSync(path('survey.prj'), 'utf8'), /UTM zone 33N/)
  assert.equal(json(['info', path('survey.shp')]).srid, 32633)
  const fc = json(['project', path('survey.shp'), '--to', '4326'])
  const [x, y, z] = fc.features[0].geometry.coordinates
  assert.ok(Math.abs(x - 13) < 1e-8 && Math.abs(y - 52) < 1e-8)
  assert.equal(z, 0)
})
