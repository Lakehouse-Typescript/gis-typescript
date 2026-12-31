import { DatabaseSync } from 'node:sqlite'
import { bbox, feature, GisError, type Feature, type Geometry } from './model.js'
import { readWKB } from './wkb.js'
import { jsonInteger } from './integers.js'
import type { LayerDescription } from './geopackage.js'

const applicationId = 0x47504b47
export function identifier(s: string): string {
  if (!s.trim() || s.includes('\0')) {
    throw new GisError('expected a nonempty SQLite identifier')
  }
  return '"' + s.replaceAll('"', '""') + '"'
}

function decodeGeometry(data: unknown, srsId: number): Geometry | null {
  if (data === null) {
    return null
  }
  if (
    !(data instanceof Uint8Array) ||
    data.length < 13 ||
    data[0] !== 0x47 ||
    data[1] !== 0x50 ||
    data[2] !== 0
  ) {
    throw new GisError('invalid GeoPackage geometry header')
  }
  const flags = data[3],
    envelope = (flags >> 1) & 7
  if (flags & 0xe0 || envelope > 4) {
    throw new GisError('unsupported GeoPackage geometry flags')
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (view.getInt32(4, (flags & 1) === 1) !== srsId) {
    throw new GisError('geometry and layer SRS identifiers differ')
  }
  const offset = 8 + [0, 32, 48, 48, 64][envelope]
  const record = readWKB(data.subarray(offset))
  if (record.srid !== undefined || Boolean(flags & 16) !== (bbox(record.geometry) === null)) {
    throw new GisError('inconsistent GeoPackage geometry payload')
  }
  return record.geometry
}

export function openReader(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    // Layer metadata and all rows must come from the same SQLite snapshot.
    db.exec('PRAGMA trusted_schema=OFF; BEGIN')
    if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId) {
      throw new GisError('expected a GeoPackage file')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function layers(db: DatabaseSync): LayerDescription[] {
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

export function selectLayer(db: DatabaseSync, name?: string) {
  const tables = layers(db)
  const table = name === undefined ? tables[0] : tables.find((t) => t.name === name)
  if (!table || (name === undefined && tables.length !== 1)) {
    throw new GisError('select a feature layer from ' + tables.map((t) => t.name).join(', '))
  }
  return { table, features: readRows(db, table) }
}

function* readRows(db: DatabaseSync, table: LayerDescription): Generator<Feature> {
  const columns = db.prepare('SELECT name,type,pk FROM pragma_table_info(?)').all(table.name)
  const pk = columns.find((row) => row.pk === 1)?.name
  if (typeof pk !== 'string' || !columns.some((c) => c.name === table.column)) {
    throw new GisError('expected feature identifier and geometry columns')
  }
  const properties = columns
    .filter((c) => c.name !== pk && c.name !== table.column)
    .map((c) => ({ key: String(c.name), boolean: String(c.type).toUpperCase() === 'BOOLEAN' }))
  const records = db.prepare('SELECT * FROM ' + identifier(table.name) + ' ORDER BY ' + identifier(pk))
  records.setReadBigInts(true)
  for (const row of records.iterate()) {
    const keyValue = row[pk]
    if (typeof keyValue !== 'bigint') {
      throw new GisError('expected an integer feature key')
    }
    const fields = properties.map(({ key, boolean }) => {
      const value = row[key]
      if (value instanceof Uint8Array) {
        throw new GisError('expected scalar feature attributes', key)
      }
      if (value !== null && boolean) {
        return [key, Boolean(value)]
      }
      return [key, typeof value === 'bigint' ? jsonInteger(value) : value]
    })
    yield feature(
      decodeGeometry(row[table.column], table.srsId),
      Object.fromEntries(fields),
      jsonInteger(keyValue),
    )
  }
}
