import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  listGeoPackageLayers,
  readGeoPackage,
  streamGeoPackage,
  writeGeoPackage,
} from 'gis-typescript/geopackage'
import { feature, featureCollection, point, geometryCollection, envelope, parseGeoJSON } from 'gis-typescript'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gis-gpkg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, path: join(dir, 'test.gpkg') }
}
test('multiple feature layers retain identifiers, CRS, null, empty and XYZ geometries', (t) => {
  const { path } = temp(t)
  const data = featureCollection([
    feature(point([0, 2, 0]), { name: '竹', active: true, height: 1, 'tag "two"': null }, 0),
    feature(geometryCollection([]), { name: 'empty', active: false, height: 1.25, 'tag "two"': 'test' }, 1),
    feature(null, { name: 'null', active: null, height: null, 'tag "two"': null }, 4),
  ])
  writeGeoPackage(path, [
    { name: '03 "sites"', data },
    { name: 'roads', data: envelope([1e6, 2e6, 3e6, 4e6]), srsId: 3857 },
  ])
  const list = listGeoPackageLayers(path)
  assert.deepEqual(
    list.map((l) => [l.name, l.type, l.srsId]),
    [
      ['03 "sites"', 'GEOMETRY', 4326],
      ['roads', 'POLYGON', 3857],
    ],
  )
  assert.throws(() => readGeoPackage(path), /select/)
  assert.throws(() => readGeoPackage(path, 'missing'), /select/)
  assert.throws(() => streamGeoPackage(path).next(), /select/)
  assert.throws(() => streamGeoPackage(path, 'missing').next(), /select/)
  assert.deepEqual([...streamGeoPackage(path, '03 "sites"')], data.features)
  assert.deepEqual(readGeoPackage(path, '03 "sites"').data, data)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 10400)
    assert.deepEqual(
      { ...db.prepare("SELECT min_x,min_y,max_x,max_y FROM gpkg_contents WHERE table_name='roads'").get() },
      { min_x: 1e6, min_y: 2e6, max_x: 3e6, max_y: 4e6 },
    )
  } finally {
    db.close()
  }
})
test('large signed 64-bit keys and attributes survive SQLite, GeoJSON and a second GeoPackage', (t) => {
  const { path, dir } = temp(t)
  const data = featureCollection([feature(point([2, 1]), { code: 0, open: false }, 0)])
  writeGeoPackage(path, [{ name: 'stations', data }])
  const db = new DatabaseSync(path)
  try {
    db.exec(`INSERT INTO stations(fid, code, open) VALUES
      (-9223372036854775808, 9223372036854775807, 1),
      (9007199254740991, -9007199254740991, 0),
      (9007199254740992, -9007199254740992, NULL),
      (9007199254740993, -9007199254740993, 1),
      (9223372036854775807, NULL, 0)`)
  } finally {
    db.close()
  }
  const saved = JSON.parse(JSON.stringify(readGeoPackage(path).data))
  assert.deepEqual([...streamGeoPackage(path)], saved.features)
  assert.deepEqual(
    saved.features.map(({ id, properties: p }) => [id, p.code, p.open]),
    [
      ['-9223372036854775808', '9223372036854775807', true],
      [0, 0, false],
      [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, false],
      ['9007199254740992', '-9007199254740992', null],
      ['9007199254740993', '-9007199254740993', true],
      ['9223372036854775807', null, false],
    ],
  )
  const copy = join(dir, 'copy.gpkg')
  writeGeoPackage(copy, [{ name: 'stations', data: saved }])
  assert.deepEqual(readGeoPackage(copy).data, saved)
  const check = new DatabaseSync(copy, { readOnly: true })
  try {
    const row = check
      .prepare(
        'SELECT typeof(code) AS kind, CAST(code AS TEXT) AS code FROM stations WHERE fid=9007199254740993',
      )
      .get()
    assert.deepEqual({ ...row }, { kind: 'integer', code: '-9007199254740993' })
  } finally {
    check.close()
  }
})

test('lazy GeoPackage reads release the snapshot on break, exhaustion and decode failure', (t) => {
  const { path } = temp(t)
  const rows = streamGeoPackage(path)
  const first = feature(point([1, 2]), { city: '東京' }, 1)
  const last = feature(null, { city: null }, 2)
  writeGeoPackage(path, [{ name: 'sites', data: featureCollection([last, first]) }])
  const writer = new DatabaseSync(path)
  try {
    writer.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=0')
    assert.deepEqual([...rows], [first, last])
    writer.exec("UPDATE sites SET geom=x'00' WHERE fid=2")
    // A reader that fetches the whole layer would fail before the first result.
    for (const row of streamGeoPackage(path)) {
      assert.deepEqual(row, first)
      break
    }
    writer.exec('BEGIN EXCLUSIVE; ROLLBACK')
    const failing = streamGeoPackage(path)
    assert.deepEqual(failing.next().value, first)
    assert.throws(() => failing.next(), /geometry header/)
    writer.exec('BEGIN EXCLUSIVE; ROLLBACK')
  } finally {
    writer.close()
  }
})

test('unquoted 64-bit GeoJSON IDs survive a GeoPackage round trip', (t) => {
  const { path } = temp(t)
  const data = parseGeoJSON(`{"type":"FeatureCollection","features":[
    {"type":"Feature","id":9007199254740992,"geometry":null,"properties":{}},
    {"type":"Feature","id":9007199254740993,"geometry":null,"properties":{}}
  ]}`)
  writeGeoPackage(path, [{ name: 'sites', data }])
  assert.deepEqual(
    readGeoPackage(path).data.features.map((f) => f.id),
    ['9007199254740992', '9007199254740993'],
  )
})

test('CLI imports unquoted 64-bit GeoJSON properties into GeoPackage without rounding', (t) => {
  const { path } = temp(t)
  const input = `{"type":"FeatureCollection","features":[
    {"type":"Feature","id":9007199254740992,"geometry":null,"properties":{"ref":42}},
    {"type":"Feature","id":9007199254740993,"geometry":null,"properties":{"ref":-9223372036854775808}}
  ]}`
  execFileSync(
    process.execPath,
    ['--no-warnings', 'dist/cli.js', 'convert', '--preserve-integer-properties', '-o', path],
    { input },
  )
  assert.deepEqual(readGeoPackage(path).data.features, [
    feature(null, { ref: 42 }, '9007199254740992'),
    feature(null, { ref: '-9223372036854775808' }, '9007199254740993'),
  ])
})

test('GeoPackage validates integer ranges and preserves numeric-looking text fields', (t) => {
  const { path } = temp(t)
  const write = (...rows) => writeGeoPackage(path, [{ name: 'sites', data: featureCollection(rows) }])
  const key = '9007199254740993'
  for (const id of ['001', '3', '+9007199254740993', '9223372036854775808', '-9223372036854775809', 2 ** 53])
    assert.throws(() => write(feature(null, {}, id)))
  assert.throws(() => write(feature(null, {}, key), feature(null, {}, key)))
  assert.throws(() => write(feature(null, { code: 123 }), feature(null, { code: '9223372036854775808' })))
  assert.throws(() => write(feature(null, { code: 1.5 }), feature(null, { code: key })))
  write(feature(null, { code: key }, 1), feature(null, { code: '001' }, key), feature(null, { code: '0' }))
  assert.deepEqual(
    readGeoPackage(path).data.features.map((f) => [f.id, f.properties.code]),
    [
      [1, key],
      [2, '0'],
      [key, '001'],
    ],
  )
})

test('failure in a later layer leaves the directory unchanged and existing files survive', (t) => {
  const { path, dir } = temp(t)
  const layer = { name: 'sites', data: point([2, 3]) }
  for (const bad of [
    { name: 'sites', data: point([0, 1]) },
    { name: 'gpkg_foo', data: layer.data },
    { name: 'attrs', data: feature(layer.data, { geom: 'value' }) },
    { name: 'ids', data: feature(layer.data, {}, 'text') },
    { name: 'attrs', data: feature(layer.data, { list: [1] }) },
    { name: 'coords', data: point([190, 90]) },
    { name: 'crs', data: point([1, 2]), srsId: 9876 },
  ]) {
    assert.throws(() => writeGeoPackage(path, [layer, bad]))
    assert.deepEqual(readdirSync(dir), [])
  }
  writeFileSync(path, 'original')
  assert.throws(() => writeGeoPackage(path, [layer]), /EEXIST/)
  assert.equal(readFileSync(path, 'utf8'), 'original')
  assert.deepEqual(readdirSync(dir), ['test.gpkg'])
})
test('automatic IDs skip assigned keys and corrupted geometry flags raise an error', (t) => {
  const { path } = temp(t)
  const data = featureCollection([feature(point([1, 1])), feature(null, {}, 1)])
  writeGeoPackage(path, [{ name: 'places', data }])
  assert.deepEqual(
    readGeoPackage(path).data.features.map((f) => f.id),
    [1, 2],
  )
  const db = new DatabaseSync(path)
  try {
    const bytes = db.prepare('SELECT geom FROM places WHERE fid=2').get().geom
    bytes[3] = 255
    db.prepare('UPDATE places SET geom=? WHERE fid=2').run(bytes)
  } finally {
    db.close()
  }
  assert.throws(() => readGeoPackage(path), /flags/)
})
test('CLI carries the source SRID through a GeoPackage and projects back to WGS84', (t) => {
  const { path } = temp(t)
  const run = (args, input) =>
    execFileSync(process.execPath, ['--no-warnings', 'dist/cli.js', ...args], { input, encoding: 'utf8' })
  run(['project', '--to', '32633', '-o', path, '--layer', 'stations', '-i', 'wkt'], 'POINT (13 52)')
  assert.equal(readGeoPackage(path).srsId, 32633)
  const fc = JSON.parse(run(['project', path, '--layer', 'stations', '--to', '4326']))
  const seq = run(['project', path, '--layer', 'stations', '--to', '4326', '-f', 'geojsonseq'])
  assert.equal(seq, '\x1e' + JSON.stringify(fc.features[0]) + '\n')
  const [x, y] = fc.features[0].geometry.coordinates
  assert.ok(Math.abs(x - 13) < 1e-8 && Math.abs(y - 52) < 1e-8)
})

test('geographic distance joins transform each layer independently and keep the source coordinates', (t) => {
  const { path } = temp(t)
  const left = feature(point([0, 0, 12]), { name: 'start' }, 42)
  writeGeoPackage(path, [
    { name: 'sites', srsId: 3857, data: featureCollection([left, feature(null, {}, 43)]) },
    { name: 'targets', srsId: 32631, data: feature(point([500000, 0]), { name: 'east' }, 7) },
  ])
  const run = (args, input) =>
    execFileSync(process.execPath, ['--no-warnings', 'dist/cli.js', 'join', ...args], {
      input,
      encoding: 'utf8',
    })
  const layers = [path, path, '--layer', 'sites', '--right-layer', 'targets', '--geographic', '--how', 'left']
  const [hit, empty] = JSON.parse(run([...layers, '--predicate', 'nearest'])).features
  const ndjson = run([...layers, '--predicate', 'nearest', '-f', 'ndjson'])
  assert.deepEqual(
    ndjson
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    [hit, empty],
  )
  const planar = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      'dist/cli.js',
      'join',
      path,
      path,
      '--layer',
      'sites',
      '--right-layer',
      'targets',
      '-f',
      'ndjson',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(planar.status, 1)
  assert.match(planar.stderr, /same CRS/)
  assert.equal(planar.stdout, '')
  assert.deepEqual(hit.geometry, left.geometry)
  assert.equal(hit.id, 42)
  assert.equal(hit.properties.rightId, 7)
  assert.ok(Math.abs(hit.properties.distance - 333958.47238) < 0.00001)
  assert.equal(empty.properties.rightIndex, null)
  const radius = ['--predicate', 'withinDistance', '--max-distance', '10']
  assert.equal(JSON.parse(run([...layers, ...radius])).features[0].properties.rightIndex, null)
  const streamed = run(
    ['-', path, '-i', 'geojsonseq', '-f', 'ndjson', '--right-layer', 'targets', '--geographic', ...radius],
    '\x1e' + JSON.stringify(point([3, 0])) + '\n',
  )
  assert.ok(JSON.parse(streamed).properties.distance < 1e-6)
})

test('a late GeoPackage error keeps prior stdout records and never publishes a partial file', (t) => {
  const { path, dir } = temp(t)
  const first = feature(point([13, 52]), { name: 'Gate' }, 1)
  writeGeoPackage(path, [{ name: 'sites', data: first }])
  const db = new DatabaseSync(path)
  try {
    db.exec("INSERT INTO sites(fid, geom) VALUES (2, x'00')")
  } finally {
    db.close()
  }
  const run = (...args) => {
    const result = spawnSync(process.execPath, ['--no-warnings', 'dist/cli.js', 'convert', path, ...args], {
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /geometry header/)
    return result.stdout
  }
  assert.equal(run('-f', 'ndjson'), JSON.stringify(first) + '\n')
  assert.equal(run('-o', join(dir, 'sites.ndjson')), '')
  assert.deepEqual(readdirSync(dir), ['test.gpkg'])
})
