import { definitionFor, wgs84 } from './crs.js'
/** Node-only GeoPackage vector layer I/O. */
import { DatabaseSync } from 'node:sqlite'
import { linkSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { asFeatures, assertGeoJSON, bbox, feature, featureCollection, GisError, positions } from './model.js'
import type { Feature, FeatureCollection, GeoJSON, Geometry } from './model.js'
import { readWKB, toWKB } from './wkb.js'
import { jsonInteger, mixedIntegerFields, wideIntegerText } from './integers.js'

export interface GeoPackageLayer {
  name: string
  data: GeoJSON
  /** EPSG identifier. Supply a WKT definition for additional coordinate systems. */
  srsId?: number
  definition?: string
}
export interface LayerDescription {
  name: string
  column: string
  type: string
  srsId: number
  definition: string
}
const applicationId = 0x47504b47
function identifier(s: string): string {
  if (!s.trim() || s.includes('\0')) throw new GisError('expected a nonempty SQLite identifier')
  return '"' + s.replaceAll('"', '""') + '"'
}
function geometryBytes(g: Geometry, srsId: number): Uint8Array {
  const bounds = bbox(g)
  const body = toWKB(g)
  const offset = bounds ? 40 : 8
  const bytes = new Uint8Array(offset + body.length)
  const v = new DataView(bytes.buffer)
  bytes.set([0x47, 0x50, 0, bounds ? 3 : 17])
  v.setInt32(4, srsId, true)
  if (bounds) {
    const [w, s, e, n] = bounds
    ;[w, e, s, n].forEach((x, i) => v.setFloat64(8 + i * 8, x, true))
  }
  bytes.set(body, offset)
  return bytes
}
function decodeGeometry(data: unknown, srsId: number): Geometry | null {
  if (data === null) return null
  if (
    !(data instanceof Uint8Array) ||
    data.length < 13 ||
    data[0] !== 0x47 ||
    data[1] !== 0x50 ||
    data[2] !== 0
  )
    throw new GisError('invalid GeoPackage geometry header')
  const flags = data[3],
    envelope = (flags >> 1) & 7
  if (flags & 0xe0 || envelope > 4) throw new GisError('unsupported GeoPackage geometry flags')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (view.getInt32(4, (flags & 1) === 1) !== srsId)
    throw new GisError('geometry and layer SRS identifiers differ')
  const offset = 8 + [0, 32, 48, 48, 64][envelope]
  const record = readWKB(data.subarray(offset))
  if (record.srid !== undefined || Boolean(flags & 16) !== (bbox(record.geometry) === null))
    throw new GisError('inconsistent GeoPackage geometry payload')
  return record.geometry
}
function openRead<T>(path: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId)
      throw new GisError('expected a GeoPackage file')
    return fn(db)
  } finally {
    db.close()
  }
}
function layers(db: DatabaseSync): LayerDescription[] {
  const sql =
    "SELECT g.table_name, g.column_name, g.geometry_type_name,g.srs_id,s.definition FROM gpkg_geometry_columns g JOIN gpkg_contents c USING(table_name) JOIN gpkg_spatial_ref_sys s ON s.srs_id=g.srs_id WHERE c.data_type='features' ORDER BY g.table_name"
  return db
    .prepare(sql)
    .all()
    .map((row) => ({
      name: String(row.table_name),
      column: String(row.column_name),
      type: String(row.geometry_type_name),
      srsId: Number(row.srs_id),
      definition: String(row.definition),
    }))
}
export function listGeoPackageLayers(path: string): LayerDescription[] {
  return openRead(path, layers)
}

export function readGeoPackage(path: string, name?: string): LayerDescription & { data: FeatureCollection } {
  return openRead(path, (db) => {
    const tables = layers(db)
    const table =
      name === undefined ? (tables.length === 1 ? tables[0] : undefined) : tables.find((t) => t.name === name)
    if (!table) throw new GisError('select a feature layer from ' + tables.map((t) => t.name).join(', '))
    const columns = db.prepare('SELECT name,type,pk FROM pragma_table_info(?)').all(table.name)
    const pk = columns.find((row) => row.pk === 1)?.name
    if (typeof pk !== 'string' || !columns.some((c) => c.name === table.column))
      throw new GisError('expected feature identifier and geometry columns')
    const properties = columns.filter((c) => c.name !== pk && c.name !== table.column)
    const features: Feature[] = []
    const records = db.prepare('SELECT * FROM ' + identifier(table.name) + ' ORDER BY ' + identifier(pk))
    records.setReadBigInts(true)
    for (const row of records.iterate()) {
      const keyValue = row[pk]
      if (typeof keyValue !== 'bigint') throw new GisError('expected an integer feature key')
      const id = jsonInteger(keyValue)
      const fields = properties.map((c) => {
        const key = String(c.name),
          value = row[key]
        if (value instanceof Uint8Array) throw new GisError('expected scalar feature attributes', key)
        if (value !== null && String(c.type).toUpperCase() === 'BOOLEAN') return [key, Boolean(value)]
        return [key, typeof value === 'bigint' ? jsonInteger(value) : value]
      })
      features.push(feature(decodeGeometry(row[table.column], table.srsId), Object.fromEntries(fields), id))
    }
    return { ...table, data: featureCollection(features) }
  })
}

const schema = `
PRAGMA application_id = 1196444487;
PRAGMA user_version = 10400;
CREATE TABLE gpkg_spatial_ref_sys (
  srs_name TEXT NOT NULL, srs_id INTEGER PRIMARY KEY, organization TEXT NOT NULL,
  organization_coordsys_id INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT
);
CREATE TABLE gpkg_contents (
  table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, identifier TEXT UNIQUE,
  description TEXT DEFAULT '', last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
  srs_id INTEGER REFERENCES gpkg_spatial_ref_sys(srs_id)
);
CREATE TABLE gpkg_geometry_columns (
  table_name TEXT NOT NULL UNIQUE REFERENCES gpkg_contents(table_name), column_name TEXT NOT NULL,
  geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL REFERENCES gpkg_spatial_ref_sys(srs_id),
  z TINYINT NOT NULL, m TINYINT NOT NULL, PRIMARY KEY(table_name,column_name)
);`

function sqliteInteger(value: unknown, path: string): number | bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (wideIntegerText(value)) {
    const integer = BigInt(value)
    if (BigInt.asIntN(64, integer) === integer) return integer
  }
  throw new GisError('expected an exact signed 64-bit integer', path)
}

function insertLayer(db: DatabaseSync, layer: GeoPackageLayer) {
  const { name, data, srsId = 4326 } = layer
  assertGeoJSON(data, { geographic: srsId === 4326 })
  if (/^(gpkg|sqlite)_/i.test(name)) throw new GisError('reserved layer name ' + name)
  const rows = asFeatures(data)
  const fields = new Map<string, string>()
  const seen = new Set(['fid', 'geom'])
  const types = new Set<string>()
  const dims = new Set<number>()
  const ids = new Set<number | bigint>()
  const mixed = mixedIntegerFields(rows)
  for (const f of rows) {
    if (f.id !== undefined) {
      const id = sqliteInteger(f.id, name)
      if (ids.has(id)) throw new GisError('GeoPackage feature IDs must be unique', name)
      ids.add(id)
    }
    if (f.geometry) {
      types.add(f.geometry.type.toUpperCase())
      for (const p of positions(f.geometry)) dims.add(p.length)
    }
    for (const [key, v] of Object.entries(f.properties ?? {})) {
      if (!fields.has(key)) {
        if (seen.has(key.toLowerCase())) throw new GisError('duplicate or reserved field ' + key, name)
        seen.add(key.toLowerCase())
        fields.set(key, '')
      }
      if (v == null) continue
      if (mixed.has(key)) {
        fields.set(key, 'INTEGER')
        continue
      }
      const next =
        typeof v === 'boolean'
          ? 'BOOLEAN'
          : typeof v === 'string'
            ? 'TEXT'
            : Number.isFinite(v)
              ? Number.isSafeInteger(v)
                ? 'INTEGER'
                : 'REAL'
              : ''
      const old = fields.get(key)
      if (
        !next ||
        (old && old !== next && !(['INTEGER', 'REAL'].includes(old) && ['INTEGER', 'REAL'].includes(next)))
      )
        throw new GisError('use a consistent scalar type for ' + key, name)
      fields.set(key, old === 'REAL' ? 'REAL' : next)
    }
  }
  const type = types.size === 1 ? [...types][0] : 'GEOMETRY'
  const z = dims.size === 2 ? 2 : dims.has(3) ? 1 : 0
  const columns = [
    'fid INTEGER PRIMARY KEY AUTOINCREMENT',
    'geom ' + type,
    ...Array.from(fields, ([k, t]) => identifier(k) + ' ' + (t || 'TEXT')),
  ]
  db.exec('CREATE TABLE ' + identifier(name) + ' (' + columns.join(',') + ')')
  const bounds = bbox(data) ?? [null, null, null, null]
  db.prepare(
    "INSERT INTO gpkg_contents(table_name,data_type,identifier,min_x,min_y,max_x,max_y,srs_id) VALUES (?,'features',?,?,?,?,?,?)",
  ).run(name, name, ...bounds, srsId)
  db.prepare("INSERT INTO gpkg_geometry_columns VALUES (?,'geom',?,?,?,0)").run(name, type, srsId, z)
  const statement = db.prepare(
    'INSERT INTO ' + identifier(name) + ' VALUES (' + columns.map(() => '?').join(',') + ')',
  )
  let next = 1
  for (const f of rows) {
    while (ids.has(next)) next++
    const values = Array.from(fields.keys(), (key) => {
      const value = f.properties && Object.hasOwn(f.properties, key) ? f.properties[key] : null
      if (value != null && mixed.has(key)) return sqliteInteger(value, key)
      if (typeof value === 'boolean') return Number(value)
      if (typeof value === 'string' || typeof value === 'number') return value
      return null
    })
    const id = f.id === undefined ? next++ : sqliteInteger(f.id, name)
    statement.run(id, f.geometry ? geometryBytes(f.geometry, srsId) : null, ...values)
  }
}

/** Create a new GeoPackage, publishing the file only after all layers commit. */
export function writeGeoPackage(path: string, layers: readonly GeoPackageLayer[]): void {
  if (!layers.length) throw new GisError('expected at least one feature layer')
  const temp = mkdtempSync(join(dirname(path), '.gis-'))
  const source = join(temp, 'features.gpkg')
  try {
    const db = new DatabaseSync(source)
    try {
      db.exec('BEGIN')
      db.exec(schema)
      const definitions = new Map<number, string>([
        [-1, 'undefined'],
        [0, 'undefined'],
        [4326, wgs84],
      ])
      for (const { srsId = 4326, definition } of layers) {
        if (!Number.isInteger(srsId) || srsId < -1 || srsId > 2147483647)
          throw new GisError('invalid SRS identifier')
        const wkt = definitionFor(srsId) ?? definition
        if (!wkt || (definitions.has(srsId) && definitions.get(srsId) !== wkt))
          throw new GisError('expected one CRS definition for SRS ' + srsId)
        definitions.set(srsId, wkt)
      }
      const add = db.prepare('INSERT INTO gpkg_spatial_ref_sys VALUES (?,?,?,?,?,NULL)')
      for (const [id, wkt] of definitions) {
        const name =
          id === -1
            ? 'Undefined Cartesian'
            : id === 0
              ? 'Undefined geographic'
              : id === 4326
                ? 'WGS 84'
                : 'EPSG:' + id
        add.run(name, id, id <= 0 ? 'NONE' : 'EPSG', id, wkt)
      }
      for (const layer of layers) insertLayer(db, layer)
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    linkSync(source, path)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
