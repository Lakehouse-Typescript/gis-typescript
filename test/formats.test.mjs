import test from 'node:test'
import assert from 'node:assert/strict'
import * as g from 'gis-typescript'

const xy = g.point([1, -2])
const xyz = g.point([1, -2, 0])
const line = g.lineString([
  [1, 2],
  [3, 4],
])
const rect = g.envelope([0, 0, 10, 10])
const ring = g.polygon([rect.coordinates[0], g.envelope([2, 2, 8, 8]).coordinates[0].reverse()])
const multi = g.multiPolygon([ring.coordinates, g.envelope([4, 4, 5, 5]).coordinates])
const lines = g.multiLineString([
  line.coordinates,
  [
    [6, 2],
    [9, 4],
    [10, 5],
  ],
])
const points = g.multiPoint([
  [1, 2],
  [3, 4],
])
const samples = [
  xy,
  xyz,
  line,
  rect,
  ring,
  multi,
  lines,
  points,
  g.geometryCollection([xy, xyz, g.geometryCollection([multi])]),
  g.geometryCollection([]),
  g.multiPoint([]),
  g.multiPolygon([]),
  g.multiLineString([]),
]
test('WKT and EWKT retain dimensions, collections, optional SRIDs and both MultiPoint spellings', () => {
  for (const geometry of samples) {
    assert.deepEqual(g.fromWKT(g.toWKT(geometry)), geometry)
    assert.deepEqual(g.readWKT(g.toWKT(geometry, { srid: 4326 })), { geometry, srid: 4326 })
  }
  assert.deepEqual(g.fromWKT('  point ( .1e+1 -2.0 )\n'), xy)
  assert.deepEqual(g.fromWKT('multipoINT(1 2,3 4)'), points)
  assert.deepEqual(g.fromWKT('GEOMETRYCOLLECTION Z (POINT(1 -2 0))'), g.geometryCollection([xyz]))
  assert.deepEqual(g.fromWKT('POINT EMPTY'), g.geometryCollection([]))
  assert.deepEqual(g.readWKT('SRID=0;point(1 -2)'), { geometry: xy, srid: 0 })
})
test('WKT consumes all input and rejects unsupported or inconsistent dimensions', () => {
  for (const text of [
    '',
    'POINT',
    'POINT (1 2 3 4)',
    'point (0 NaN)',
    'point (0 1e400)',
    'POINT M (1 2 3)',
    'POINT Z (1 2)',
    'POINT (1-2)',
    'point (1 2) xyz',
    'LINESTRING(0 0)',
    'CIRCLE EMPTY',
    'POINT(1 2);',
    'SRID=-1;POINT EMPTY',
    'POLYGON ((1 2,2 3,3 4,4 4))',
  ])
    assert.throws(() => g.fromWKT(text), undefined, text)
  assert.throws(
    () => g.fromWKT('GEOMETRYCOLLECTION ('.repeat(67) + 'POINT (1 2)' + ')'.repeat(67)),
    /nesting/,
  )
})
test('binary round trips both byte orders, nested geometries, embedded views, ISO Z and PostGIS Z', () => {
  for (const geometry of samples) {
    for (const littleEndian of [false, true])
      for (const opts of [{}, { extended: true }, { srid: 4326 }]) {
        const bytes = g.toWKB(geometry, { littleEndian, ...opts })
        const framed = Buffer.concat([Buffer.of(1, 2), bytes, Buffer.of(3)])
        const record = g.readWKB(framed.subarray(2, -1))
        assert.deepEqual(record.geometry, geometry)
        assert.equal(record.srid, opts.srid)
        assert.deepEqual(g.fromWKB('\\x' + g.toHex(bytes)), geometry)
      }
  }
  assert.equal(g.toHex(g.toWKB(g.point([1, 2]))), '0101000000000000000000f03f0000000000000040')
  assert.equal(g.toHex(g.toWKB(xyz, { srid: 4326 })).slice(0, 18), '01010000a0e6100000')
  assert.deepEqual(g.fromWKB('0101000000000000000000f87f000000000000f87f'), g.geometryCollection([]))
  const combined = g.toWKB(g.geometryCollection([xy]))
  combined.set(g.toWKB(xy, { littleEndian: false }), 9)
  assert.deepEqual(g.fromWKB(combined), g.geometryCollection([xy]))
})
test('truncation, impossible counts and invalid nested types fail before allocation', () => {
  const bytes = g.toWKB(multi)
  for (let i = 0; i < bytes.length; i++) assert.throws(() => g.readWKB(bytes.subarray(0, i)), g.GisError)
  for (const hex of [
    'a',
    'z0',
    '0102000000ffffffff',
    '0101000040',
    '0100000000',
    '0201000000',
    '01010000a0',
    '0100000020',
  ])
    assert.throws(() => g.fromWKB(hex), g.GisError)
  assert.throws(() => g.toWKB(xy, { srid: -1 }))
  assert.throws(() => g.readWKB(new Uint8Array([...bytes, 1])), /trailing/)
  bytes[10] = 2
  assert.throws(() => g.readWKB(bytes), /inconsistent/)
})
test('CSV handles quoting, embedded newlines, empty coordinates, Unicode and string identifiers', () => {
  const csv = '\uFEFFx,y,name,code\r\n1,2,"東京, ""駅""",003\r\n,,"two\nlines",9\r\n'
  const fc = g.fromCSV(csv, { x: 'x', y: 'y' })
  assert.deepEqual(fc.features[0], g.feature(g.point([1, 2]), { name: '東京, "駅"', code: '003' }))
  assert.deepEqual(fc.features[1], g.feature(null, { name: 'two\nlines', code: '9' }))
  assert.deepEqual(g.fromCSV(g.toCSV(fc)), fc)
  assert.deepEqual(
    g.fromCSV(g.toCSV(g.feature(ring, { s: 'ok' }), { wkt: 'geom' }), { wkt: 'geom' }).features[0].geometry,
    ring,
  )
  assert.deepEqual(
    g.fromCSV('longitude,latitude,h\n1,2,3', { z: 'h' }).features[0].geometry,
    g.point([1, 2, 3]),
  )
  for (const text of [
    '',
    'x,y\n1,2',
    'longitude,longitude\n1,2',
    'longitude,latitude\n1,',
    'longitude,latitude\nfoo,1',
    'longitude,latitude\n1,2,3',
  ])
    assert.throws(() => g.fromCSV(text))
  assert.throws(() => g.toCSV(ring))
  assert.throws(() => g.toCSV(g.feature(xy, { longitude: 3 })))
  assert.throws(() => g.toCSV(g.feature(xy, { nested: { k: 2 } })))
})
test('a geometry-only CSV keeps null shapes separate from blank lines', () => {
  const options = { wkt: 'geometry' }
  for (const geometries of [[null], [null, xy, null, null, ring, null]]) {
    const data = g.featureCollection(geometries.map((geometry) => g.feature(geometry, {})))
    const csv = g.toCSV(data, options)
    assert.deepEqual(g.fromCSV(csv + '\n', options), data)
  }
})

test('GeoJSON and record streams keep adjacent large integer feature IDs distinct', async () => {
  const ids = [
    '-9223372036854775808',
    '-9007199254740993',
    Number.MIN_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    '9007199254740992',
    '9007199254740993',
    '9223372036854775807',
  ]
  const rows = ids.map((id) => '{"id":' + id + ',"type":"Feature","geometry":null,"properties":{}}')
  const expected = ids.map((id) => g.feature(null, {}, id))
  const collection = '{"type":"FeatureCollection","features":[' + rows.join(',') + ']}'
  assert.deepEqual(g.parseGeoJSON(collection), g.featureCollection(expected))
  for (const format of ['ndjson', 'geojsonseq']) {
    const text = rows.map((row) => (format === 'geojsonseq' ? '\x1e' : '') + row + '\n').join('')
    assert.deepEqual(await Array.fromAsync(g.readFeatures(text, { format })), expected)
  }
})

test('only feature IDs written as integer literals get the exact string representation', () => {
  const text = String.raw`{"type":"Feature","i\u0064":9007199254740993,
    "geometry":{"type":"Point","coordinates":[9007199254740993,0]},
    "properties":{"type":"Feature","id":9007199254740993},"extra":{"id":9007199254740993}}`
  assert.deepEqual(g.parseGeoJSON(text), { ...JSON.parse(text), id: '9007199254740993' })
  for (const token of ['"0007"', '42', '1.25', '1e20', '9007199254740993.0']) {
    const input = text.replace('9007199254740993', token)
    assert.deepEqual(g.parseGeoJSON(input), JSON.parse(input))
  }
})

test('exact integer properties are opt-in and leave coordinates, bounds and foreign members numeric', () => {
  const raw = `{
    "properties": {
      "ref": -9223372036854775808,
      "nested": [9007199254740991, 9007199254740992, {"coordinates": 9223372036854775807}],
      "label": "0007", "decimal": 9007199254740992.0, "scale": 1e20
    },
    "type": "Feature",
    "bbox": [0, 0, 9007199254740992, 1],
    "geometry": {"type":"Point","coordinates":[9007199254740992, 1]},
    "extra": {"type":"Feature","properties":{"id":9007199254740993}}
  }`
  const expected = JSON.parse(raw)
  assert.deepEqual(g.parseGeoJSON(raw), expected)
  expected.properties.ref = '-9223372036854775808'
  expected.properties.nested = [
    Number.MAX_SAFE_INTEGER,
    '9007199254740992',
    { coordinates: '9223372036854775807' },
  ]
  const options = { preserveIntegerProperties: true }
  assert.deepEqual(g.parseGeoJSON('\uFEFF' + raw, options), expected)
  assert.throws(() => g.parseGeoJSON(raw, { ...options, geographic: true }), /out of range/)
})

test('integer properties survive collections and split UTF-8 streams even when only arrays need them', async () => {
  const ids = ['9007199254740992', '9007199254740993', '-9007199254740993', '9223372036854775807']
  const rows = ids.map((id) => `{"type":"Feature","geometry":null,"properties":{"市":[0, ${id}]}}`)
  rows.push('{"type":"Feature","geometry":null,"properties":null}')
  const expected = ids.map((id) => g.feature(null, { 市: [0, id] }))
  expected.push(g.feature(null, null))
  const collection = `{"type":"FeatureCollection","features":[${rows.join(',')}]}`
  const options = { preserveIntegerProperties: true }
  assert.deepEqual(g.parseGeoJSON(collection, options), g.featureCollection(expected))
  for (const format of ['ndjson', 'geojsonseq']) {
    const text = rows.map((row) => (format === 'geojsonseq' ? '\x1e' : '') + row + '\n').join('')
    const chunks = Array.from(new TextEncoder().encode(text), (b) => Uint8Array.of(b))
    const features = await Array.fromAsync(g.readFeatures(chunks, { ...options, format }))
    assert.deepEqual(features, expected)
    const encoded = await Array.fromAsync(g.writeFeatures(features, format))
    assert.deepEqual(await Array.fromAsync(g.readFeatures(encoded, { format })), expected)
  }
})

test('sequence reader handles split UTF-8, CRLF, blank lines and pretty printed records', async () => {
  const a = g.feature(xy, { name: '東京 🌍' }, 0),
    b = g.feature(null, null)
  for (const format of ['ndjson', 'geojsonseq']) {
    const records = await Array.fromAsync(g.writeFeatures([a, b], format))
    const text =
      format === 'ndjson'
        ? records.join('\n').trimEnd().replaceAll('\n', '\r\n')
        : '\x1e' + JSON.stringify(a, null, 2) + '\n' + records[1]
    const bytes = Array.from(new TextEncoder().encode(text), (n) => Uint8Array.of(n))
    assert.deepEqual(await Array.fromAsync(g.readFeatures(bytes, { format })), [a, b])
  }
  assert.deepEqual(await Array.fromAsync(g.readFeatures([JSON.stringify(g.featureCollection([a, b]))])), [
    a,
    b,
  ])
  await assert.rejects(Array.fromAsync(g.readFeatures(['\n{}'])), /record 2/)
  await assert.rejects(Array.fromAsync(g.readFeatures(['{}'], { format: 'geojsonseq' })), /separator/)
  await assert.rejects(Array.fromAsync(g.readFeatures(['1234'], { maxRecordLength: 3 })), /too long/)
  await assert.rejects(Array.fromAsync(g.readFeatures([Uint8Array.of(0xc2)])), /encoded data/)
})
test('Shapefile families, attributes, islands and null shapes interoperate without mutating input', () => {
  for (const shape of [xy, points, line, lines, rect, ring, multi]) {
    const rows = g.featureCollection([
      g.feature(shape, { n: 12.25, ok: true, city: 'Łódź' }, 0),
      g.feature(null, { n: null, ok: null, city: '' }, 1),
    ])
    const copy = structuredClone(rows)
    const files = g.writeShapefile(rows)
    assert.deepEqual(g.readShapefile(files), rows)
    assert.deepEqual(rows, copy)
    assert.equal(g.readShapefile({ shp: files.shp }).features.length, 2)
  }
  for (const fc of [g.featureCollection([]), g.featureCollection([g.feature(null, {}, 0)])])
    assert.deepEqual(g.readShapefile(g.writeShapefile(fc)), fc)
})
test('Shapefile holes stay with their enclosing shell at a shared vertex', () => {
  // Both shells touch at the start of the hole. Even the smaller shell's bounds contain it.
  const shape = g.fromWKT(
    'MULTIPOLYGON (((0 0,10 0,10 10,0 10,0 0),(0 0,1 2,2 1,0 0)),((0 0,-1 3,-3 3,-3 -3,3 -3,3 -1,0 0)))',
  )
  assert.ok(g.isValid(shape))
  const reversed = g.multiPolygon(shape.coordinates.toReversed())
  for (const input of [shape, reversed, g.mapPositions(shape, ([x, y]) => [x, y, x + y])]) {
    const output = g.readShapefile(g.writeShapefile(input)).features[0].geometry
    assert.deepEqual(output, input)
    assert.equal(g.locatePoint([1, 1], output), 'exterior')
  }

  const [[, hole], [neighbor]] = shape.coordinates
  const orphan = g.writeShapefile(g.polygon([neighbor, hole]))
  assert.throws(() => g.readShapefile(orphan), /no enclosing clockwise shell/)
})

test('Shapefile holes on an island use the smallest enclosing shell', () => {
  const island = [g.envelope([3, 3, 7, 7]).coordinates[0], g.envelope([4, 4, 6, 6]).coordinates[0].reverse()]
  for (const shells of [
    [ring.coordinates, island],
    [island, ring.coordinates],
  ]) {
    const shape = g.multiPolygon(shells)
    assert.deepEqual(g.readShapefile(g.writeShapefile(shape)).features[0].geometry, shape)
  }
})

test('Shapefile hole lookup preserves part order and includes shell edges across tree nodes', () => {
  const parcels = Array.from({ length: 289 }, (_, i) => {
    const index = (i * 73) % 289
    const x = (index % 17) * 12
    const y = Math.floor(index / 17) * 12
    return [
      g.envelope([x, y, x + 10, y + 10]).coordinates[0],
      g.envelope([x + 2, y + 2, x + 8, y + 8]).coordinates[0].reverse(),
    ]
  })
  // This island and the surrounding parcel both enclose the island's hole.
  const island = [g.envelope([3, 3, 7, 7]).coordinates[0], g.envelope([4, 4, 6, 6]).coordinates[0].reverse()]
  const touching = g.fromWKT('POLYGON ((-11 0,-1 0,-1 10,-11 10,-11 0),(-11 0,-10 2,-9 1,-11 0))')
  const shape = g.multiPolygon([...parcels, island, touching.coordinates])
  assert.deepEqual(g.readShapefile(g.writeShapefile(shape)).features[0].geometry, shape)
})

test('deleted DBF rows maintain alignment, prototype-looking attribute names stay data', () => {
  const rows = g.featureCollection([g.feature(xy, { constructor: 1 }), g.feature(xy, { constructor: 2 })])
  assert.throws(() => g.writeShapefile(rows), /identifiers/)
  const f = g.writeShapefile(
    g.featureCollection([g.feature(xy, { ['__proto__']: 'safe' }), g.feature(xy, { ['__proto__']: 'two' })]),
  )
  const view = new DataView(f.dbf.buffer)
  f.dbf[view.getUint16(8, true)] = 42
  const output = g.readShapefile(f)
  assert.equal(output.features.length, 1)
  assert.equal(output.features[0].id, 1)
  assert.equal(output.features[0].properties.__proto__, 'two')
})
test('DBF preserves integer identifiers, significant leading Unicode and mixed-width round trips', () => {
  const codes = ['9007199254740992', '9007199254740993', '-9223372036854775808', '9007199254740991', '0']
  const data = g.featureCollection(codes.map((code) => g.feature(xy, { code, name: '\ufeffWest' })))
  const files = g.writeShapefile(data)
  // Use an external-style dBASE numeric column with twenty digits and zero decimal places.
  files.dbf[32 + 11] = 'N'.charCodeAt(0)
  const result = g.readShapefile(files)
  assert.deepEqual(
    result.features.map((f) => f.properties.code),
    ['9007199254740992', '9007199254740993', '-9223372036854775808', Number.MAX_SAFE_INTEGER, 0],
  )
  assert.equal(result.features[0].properties.name, '\ufeffWest')
  const copy = g.writeShapefile(result)
  assert.equal(copy.dbf[32 + 11], 'N'.charCodeAt(0))
  assert.deepEqual(g.readShapefile(copy), result)
  assert.deepEqual(
    g.readShapefile(g.writeShapefile(data)).features.map((f) => f.properties.code),
    codes,
  )
})

test('Shapefile writer rejects lossy coercions and reader detects damaged sidecars', () => {
  for (const data of [
    g.featureCollection([g.feature(xy), g.feature(xyz)]),
    g.geometryCollection([line]),
    g.featureCollection([g.feature(line), g.feature(xy)]),
    g.feature(xy, { n: 1 / 3 }),
    g.feature(xy, { label: 'a'.repeat(255) }),
    g.feature(xy, { a: [], b: 1 }),
    g.feature(xy, { v: 1, V: 2 }),
  ])
    assert.throws(() => g.writeShapefile(data))
  const files = g.writeShapefile(g.featureCollection([g.feature(ring, { name: 'a' })]))
  for (const key of ['shp', 'shx', 'dbf'])
    assert.throws(() => g.readShapefile({ ...files, [key]: files[key].subarray(0, 9) }))
  files.shx[103] = 0
  assert.throws(() => g.readShapefile(files), /index/)
  files.shp[152] = 0xff
  assert.throws(() => g.readShapefile({ shp: files.shp }), /offset/)
})

test('Shapefile XYZ output records elevations and CRS alongside every supported family', () => {
  for (const shape of [xy, points, line, lines, rect, ring, multi]) {
    const data = g.mapPositions(shape, ([x, y]) => [x, y, x - y])
    const files = g.writeShapefile(data, { srsId: 32633 })
    assert.match(files.prj, /UTM zone 33N/)
    assert.deepEqual(g.readShapefile(files).features[0].geometry, data)
    for (const b of [files.shp, files.shx]) {
      const view = new DataView(b.buffer)
      const values = Array.from(g.positions(data), (p) => p[2])
      assert.equal(view.getFloat64(68, true), Math.min(...values))
      assert.equal(view.getFloat64(76, true), Math.max(...values))
    }
  }
  assert.throws(() => g.writeShapefile(xy, { srsId: 999999 }), /definition/)
})

test('DBF measures UTF-8 bytes at the field limit and pads adjacent values', () => {
  const name = '🚲'.repeat(63) + 'é'
  const rows = [
    { name, n: -12.25, ok: true },
    { name: '猫', n: 1, ok: false },
    { name: '', n: null, ok: null },
  ]
  const files = g.writeShapefile(g.featureCollection(rows.map((row) => g.feature(xy, row))))
  assert.equal(files.dbf[48], 254)
  assert.deepEqual(g.readShapefile(files).features.map((f) => f.properties), rows)
  for (const suffix of ['a', '🌍']) {
    assert.throws(() => g.writeShapefile(g.feature(xy, { name: name + suffix })), /DBF width/)
  }
})
