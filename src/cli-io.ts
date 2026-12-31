import { createReadStream, createWriteStream } from 'node:fs'
import { link, lstat, mkdtemp, readFile, rm, writeFile, unlink } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { once } from 'node:events'
import { asFeatures, featureCollection, geometryOf, GisError, parseGeoJSON } from './model.js'
import type { Feature, GeoJSON, ParseOptions } from './model.js'
import { readShapefile, writeShapefile } from './shapefile.js'
import { fromCSV, readFeatures, toCSV, writeFeatures } from './records.js'
import type { CSVOptions } from './records.js'
import { readWKT, toWKT } from './wkt.js'
import { readWKB, toHex, toWKB } from './wkb.js'

export type Dataset = { geometry: GeoJSON; srid?: number; definition?: string }
const formats = ['geojson', 'ndjson', 'geojsonseq', 'wkt', 'wkb', 'hex', 'csv', 'shp', 'gpkg'] as const
type Format = (typeof formats)[number]
export function detectFormat(path: string, explicit?: string): Format {
  let name = explicit ?? extname(path).slice(1).toLowerCase()
  if (!name || name === 'json') name = 'geojson'
  if (name === 'jsonl' || name === 'geojsonl') name = 'ndjson'
  if (!formats.includes(name as Format))
    throw new GisError('unknown format ' + name + ' (choose ' + formats.join(', ') + ')')
  return name as Format
}
export async function* stream(path: string) {
  yield* path === '-' ? process.stdin : createReadStream(path)
}

async function sidecar(path: string, ext: string) {
  const base = path.slice(0, -4)
  for (const suffix of [ext, ext.toUpperCase()]) {
    try {
      return await readFile(base + '.' + suffix)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return undefined
}
export async function load(
  path: string,
  explicit?: string,
  csv?: CSVOptions,
  layer?: string,
  geojson?: ParseOptions,
): Promise<Dataset> {
  const format = detectFormat(path, explicit)
  if (format === 'ndjson' || format === 'geojsonseq') {
    const features = []
    for await (const f of readFeatures(stream(path), { ...geojson, format })) {
      features.push(f)
    }
    return { geometry: featureCollection(features) }
  }
  if (format === 'gpkg') {
    if (path === '-') throw new GisError('GeoPackage input needs a file path')
    const { readGeoPackage } = await import('./geopackage.js')
    const source = readGeoPackage(path, layer)
    return { geometry: source.data, srid: source.srsId, definition: source.definition }
  }
  const data = path === '-' ? await buffer(process.stdin) : await readFile(path)
  if (format === 'shp') {
    if (path === '-') return { geometry: readShapefile({ shp: data }) }
    if (extname(path).toLowerCase() !== '.shp') throw new GisError('expected a .shp file')
    const [shx, dbf, cpg, prj] = await Promise.all(
      ['shx', 'dbf', 'cpg', 'prj'].map((ext) => sidecar(path, ext)),
    )
    const definition = prj?.toString().trim() || undefined
    const id = definition?.match(/(?:AUTHORITY|ID)\s*\[\s*"EPSG"\s*,\s*"?(\d+)"?\s*\]\s*\]$/i)
    return {
      geometry: readShapefile({ shp: data, shx, dbf, cpg: cpg?.toString().trim() }),
      definition,
      srid: id ? Number(id[1]) : undefined,
    }
  }
  if (format === 'wkb') return readWKB(data)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
  switch (format) {
    case 'wkt':
      return readWKT(text)
    case 'hex':
      return readWKB(text)
    case 'csv':
      return { geometry: fromCSV(text, csv) }
    case 'geojson':
      return { geometry: parseGeoJSON(text, geojson) }
  }
}

export async function stdout(data: Uint8Array | string) {
  if (!process.stdout.write(data)) await once(process.stdout, 'drain')
}
export async function saveRecords(
  rows: AsyncIterable<Feature> | Iterable<Feature>,
  path: string,
  format: 'ndjson' | 'geojsonseq',
) {
  const records = writeFeatures(rows, format)
  if (path === '-') {
    for await (const record of records) await stdout(record)
    return
  }
  // Fail before consuming a potentially unbounded stream. The final link still
  // protects a destination created while the input is being processed.
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (existing) throw new GisError('EEXIST, output already exists: ' + path)
  // A late parse or projection error must leave the requested path available for a retry.
  const dir = await mkdtemp(join(dirname(path), '.gis-'))
  const file = join(dir, 'records')
  try {
    await pipeline(records, createWriteStream(file, { flags: 'wx' }))
    await link(file, path)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
export async function save(
  data: Dataset,
  path: string,
  explicit?: string,
  pretty = false,
  csv?: CSVOptions,
  layer?: string,
) {
  const format = detectFormat(path, explicit)
  const obj = data.geometry
  if (format === 'gpkg') {
    if (path === '-') throw new GisError('use --output name.gpkg for GeoPackage output')
    const { writeGeoPackage } = await import('./geopackage.js')
    if (data.definition && data.srid === undefined)
      throw new GisError('project the source to a numeric EPSG code for GeoPackage')
    writeGeoPackage(path, [
      { name: layer ?? 'features', data: obj, srsId: data.srid, definition: data.definition },
    ])
    return
  }
  if (format === 'shp') {
    if (extname(path).toLowerCase() !== '.shp')
      throw new GisError('use --output name.shp for Shapefile output')
    const files = writeShapefile(obj, { srsId: data.srid, definition: data.definition })
    const created: string[] = []
    try {
      for (const [suffix, bytes] of Object.entries(files)) {
        const name = suffix === 'shp' ? path : path.slice(0, -4) + '.' + suffix
        await writeFile(name, bytes, { flag: 'wx' })
        created.push(name)
      }
    } catch (error) {
      await Promise.allSettled(created.map((name) => unlink(name)))
      throw error
    }
    return
  }
  let payload: string | Uint8Array
  if (format === 'ndjson' || format === 'geojsonseq') return saveRecords(asFeatures(obj), path, format)
  if (format === 'geojson') payload = JSON.stringify(obj, null, pretty ? 2 : undefined) + '\n'
  else if (format === 'csv') payload = toCSV(obj, csv)
  else {
    if (obj.type === 'FeatureCollection') throw new GisError('WKT and WKB require one geometry or feature')
    const g = geometryOf(obj)
    const options = { srid: data.srid }
    if (format === 'wkt') payload = toWKT(g, options) + '\n'
    else {
      const bytes = toWKB(g, options)
      payload = format === 'hex' ? toHex(bytes) + '\n' : bytes
    }
  }
  if (path === '-') await stdout(payload)
  else await writeFile(path, payload, { flag: 'wx' })
}
