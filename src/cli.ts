#!/usr/bin/env node
import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'
import { definitionFor } from './crs.js'
import {
  assertGeoJSON,
  mapPositions,
  asFeatures,
  bbox,
  checkBBox,
  feature,
  featureCollection,
  finite,
  geometryOf,
  GisError,
  positions,
} from './model.js'
import type { Feature, GeoJSON, Geometry, ShapeInput } from './model.js'
import { area, inverse, length, planarArea, planarLength, projection, reproject } from './geodesy.js'
import type { CRS } from './geodesy.js'
import {
  buffer,
  centroid,
  clip,
  convexHull,
  difference,
  dissolve,
  intersection,
  predicates,
  rewind,
  simplify,
  symmetricDifference,
  union,
  validityProblem,
} from './topology.js'
import type { Predicate } from './topology.js'
import { joinStream } from './spatial.js'
import type { JoinOptions } from './spatial.js'
import { readFeatures } from './records.js'
import { detectFormat, load, save, saveRecords, stdout, stream } from './cli-io.js'
import type { Dataset } from './cli-io.js'

const invokedName = process.argv[1]?.split(/[\\/]/).pop()
const cliName = invokedName === 'gis-typescript' ? invokedName : 'gis-ts'

const help = `Usage: ${cliName} <command> [input] [second input] [options]

Read stdin with - or an omitted input. Write stdout by default.
  info                         Count features, geometry types and vertices
  validate [--geographic]      Check structure, topology and optional WGS84 ranges
  measure [--planar]           Area and boundary length, transforming tagged inputs to WGS84 by default
  distance lon,lat lon,lat     WGS84 distance and bearings
  convert [--rewind]           Convert data and optionally orient polygon rings
  project --to CRS [--from CRS]  Transform XY, default source is SRID or EPSG:4326
  buffer --radius N            Buffer each geometry in planar units
  simplify --tolerance N       Reduce vertices while preserving topology
  clip --bbox w,s,e,n          Clip each feature to a planar rectangle
  centroid | hull | dissolve   Aggregate the dataset into a single geometry
  union | intersection | difference | xor    Overlay two geometries
  join left right              Pair rows using an indexed spatial query
    --predicate intersects|within|contains|covers|coveredBy|touches|crosses|
                overlaps|disjoint|equals|nearest|withinDistance
    --how inner|left   --k N   --max-distance N
    --geographic   Use WGS84 metres for point distance joins

File options
  -i, --input-format FORMAT     Override the input extension
  -f, --output-format FORMAT    Choose geojson, ndjson, geojsonseq, csv, wkt, wkb, hex, shp, gpkg
  -o, --output PATH             Create a new file, inferring format from its extension
  --x NAME --y NAME [--z NAME]  CSV columns, default longitude and latitude
  --wkt NAME                    CSV column with WKT geometry
  --preserve-integer-properties Keep large GeoJSON integer properties as decimal strings
  --layer NAME                  Select or name a GeoPackage feature layer
  --right-layer NAME            Select a layer from the second GeoPackage
  --pretty                      Indent JSON output
  -h, --help                    Show this help
      --version                 Print the installed version

Example:
  ${cliName} distance 13.405,52.52 2.3522,48.8566

Use convert, project or join from gpkg/ndjson/geojsonseq to ndjson/geojsonseq for streaming.
Join indexes the right layer and streams the left rows.
`
const text = { type: 'string' } as const,
  flag = { type: 'boolean' } as const
function parseCommand() {
  const args: string[] = []
  const raw = process.argv.slice(2)
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]
    if (token === '--') {
      args.push(...raw.slice(i))
      break
    }
    if (
      ['--radius', '--bbox', '--tolerance', '--max-distance', '--k'].includes(token) &&
      /^-(?:\d|\.)/.test(raw[i + 1] ?? '')
    ) {
      args.push(token + '=' + raw[++i])
    } else if (raw[0] === 'distance' && /^-(?:\d|\.)/.test(token)) args.push(' ' + token)
    else args.push(token)
  }
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { ...flag, short: 'h' },
      version: flag,
      'input-format': { ...text, short: 'i' },
      'output-format': { ...text, short: 'f' },
      output: { ...text, short: 'o' },
      pretty: flag,
      geographic: flag,
      planar: flag,
      rewind: flag,
      x: text,
      y: text,
      z: text,
      wkt: text,
      'preserve-integer-properties': flag,
      layer: text,
      'right-layer': text,
      from: text,
      to: text,
      radius: text,
      tolerance: text,
      bbox: text,
      predicate: text,
      how: text,
      k: text,
      'max-distance': text,
    },
  })
}
function parseOrExit() {
  try {
    return parseCommand()
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      error.message =
        error.message.split('. To specify a positional argument')[0] + `\nRun ${cliName} --help for usage.`
    }
    console.error(`${cliName}: ` + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  }
}
const {
  values: v,
  positionals: [command, ...files],
} = parseOrExit()
const csv = { x: v.x, y: v.y, z: v.z, wkt: v.wkt }
const geojson = { preserveIntegerProperties: v['preserve-integer-properties'] }
function required(s: string | undefined, name: string) {
  if (!s?.trim()) throw new GisError('expected --' + name)
  return s
}
const numeric = (s: string | undefined, name: string) => finite(Number(required(s, name)), name)
function tuple(s: string): number[] {
  return s.split(',').map((item, i) => numeric(item, 'coordinate ' + (i + 1)))
}
function single(obj: GeoJSON): ShapeInput {
  if (obj.type === 'FeatureCollection') throw new GisError('expected a single geometry or feature')
  return obj
}
type Source = Pick<Dataset, 'srid' | 'definition'>
function sourceCRS({ srid, definition }: Source): CRS {
  if (srid !== undefined && srid <= 0)
    throw new GisError('undefined source CRS, use project --from with a known coordinate system')
  if (srid !== undefined && definitionFor(srid)) return srid
  return definition ?? srid ?? 4326
}
function geographicGeometry(input: Dataset): GeoJSON {
  const crs = sourceCRS(input)
  return crs === 4326 ? input.geometry : reproject(input.geometry, crs, 4326)
}
function mapShape(input: GeoJSON, fn: (g: Geometry) => Geometry): GeoJSON {
  function transform(row: Feature): Feature {
    const result = { ...row, geometry: row.geometry && fn(row.geometry) }
    delete result.bbox
    return result
  }
  if (input.type === 'Feature') return transform(input)
  if (input.type === 'FeatureCollection') {
    const out = { ...input, features: input.features.map(transform) }
    delete out.bbox
    return out
  }
  return fn(input)
}
function joinOptions(): JoinOptions {
  const how = v.how ?? 'inner'
  if (how !== 'inner' && how !== 'left') throw new GisError('expected inner or left join')
  const predicate = v.predicate ?? 'intersects'
  const metric = v.geographic ? 'geodesic' : 'planar'
  if (v.geographic && predicate !== 'nearest' && predicate !== 'withinDistance')
    throw new GisError('--geographic requires a distance predicate')
  const maxDistance = v['max-distance'] === undefined ? undefined : numeric(v['max-distance'], 'max-distance')
  if (maxDistance !== undefined && maxDistance < 0)
    throw new GisError('expected a non-negative --max-distance')
  if (v.k !== undefined && predicate !== 'nearest') throw new GisError('--k requires nearest')
  if (predicate === 'nearest') {
    const k = v.k === undefined ? 1 : numeric(v.k, 'k')
    if (!Number.isSafeInteger(k) || k < 1) throw new GisError('expected a positive integer --k')
    return { predicate, how, metric, k, maxDistance }
  }
  if (predicate === 'withinDistance') {
    if (maxDistance === undefined) throw new GisError('expected --max-distance')
    return { predicate, how, metric, maxDistance }
  }
  if (maxDistance !== undefined) throw new GisError('--max-distance requires a distance predicate')
  if (!predicates.includes(predicate as Predicate)) throw new GisError('unknown predicate ' + predicate)
  return { predicate: predicate as Predicate, how }
}
async function loadRight(left: Source) {
  const right = await load(files[1], undefined, csv, v['right-layer'], geojson)
  if (!v.geographic && left.srid !== undefined && right.srid !== undefined && left.srid !== right.srid) {
    throw new GisError('project both inputs to the same CRS first')
  }
  return right
}
async function* joinedFeatures(
  rows: AsyncIterable<Feature> | Iterable<Feature>,
  rightLayer: Dataset,
  options: JoinOptions,
  leftCRS: CRS,
) {
  const geographic = 'metric' in options && options.metric === 'geodesic'
  const targets = asFeatures(geographic ? geographicGeometry(rightLayer) : rightLayer.geometry)
  if (geographic) {
    for (const row of targets) {
      if (row.geometry && row.geometry.type !== 'Point' && bbox(row))
        throw new GisError('geodesic queries require WGS84 point layers')
      assertGeoJSON(row, { geographic: true })
    }
  }
  const project = geographic && leftCRS !== 4326 ? projection(leftCRS, 4326) : null
  // Only the search coordinates change. Keep the original geometry, including Z, in the result.
  const pairs = project
    ? joinStream(rows, targets, {
        ...options,
        getGeometry: ({ geometry }) => geometry && mapPositions(geometry, project),
      })
    : joinStream(rows, targets, options)
  for await (const { left, leftIndex, right, rightIndex, distance } of pairs) {
    yield feature(
      left.geometry,
      {
        left: left.properties,
        right: right?.properties ?? null,
        leftIndex,
        rightIndex,
        leftId: left.id,
        rightId: right?.id,
        distance,
      },
      left.id,
    )
  }
}
type RecordFormat = 'ndjson' | 'geojsonseq'
async function streamCommand(
  path: string,
  inputFormat: RecordFormat | 'gpkg',
  out: string,
  outputFormat: RecordFormat,
  options: JoinOptions | null,
) {
  async function write(rows: AsyncIterable<Feature> | Iterable<Feature>, source: Source) {
    if (options) {
      const right = await loadRight(source)
      const pairs = joinedFeatures(rows, right, options, v.geographic ? sourceCRS(source) : 4326)
      return saveRecords(pairs, out, outputFormat)
    }
    if (command === 'convert' && !v.rewind) {
      return saveRecords(rows, out, outputFormat)
    }
    const project =
      command === 'project' ? projection(v.from ?? sourceCRS(source), required(v.to, 'to')) : null
    async function* transform() {
      for await (const row of rows) {
        yield project ? mapPositions(row, project) : rewind(row)
      }
    }
    return saveRecords(transform(), out, outputFormat)
  }

  if (inputFormat === 'gpkg') {
    if (path === '-') {
      throw new GisError('GeoPackage input needs a file path')
    }
    const { openReader, selectLayer } = await import('./geopackage-reader.js')
    using db = openReader(path)
    const { table, features } = selectLayer(db, v.layer)
    await write(features, { srid: table.srsId, definition: table.definition })
    return
  }
  return write(readFeatures(stream(path), { ...geojson, format: inputFormat }), {})
}

const optionsByCommand: Record<string, string[]> = {
  info: [],
  validate: ['geographic'],
  measure: ['planar'],
  distance: [],
  convert: ['rewind'],
  project: ['from', 'to'],
  buffer: ['radius'],
  simplify: ['tolerance'],
  clip: ['bbox'],
  centroid: [],
  hull: [],
  dissolve: [],
  union: [],
  intersection: [],
  difference: [],
  xor: [],
  join: ['how', 'predicate', 'max-distance', 'k', 'geographic'],
}
async function main() {
  if (v.version) {
    const { version } = createRequire(import.meta.url)('../package.json') as { version: string }
    return stdout(version + '\n')
  }
  if (!command || command === 'help' || v.help) return stdout(help)
  if (!Object.hasOwn(optionsByCommand, command))
    throw new GisError('unknown command ' + command + ' (see --help)')
  const report = ['info', 'measure', 'validate', 'distance'].includes(command)
  const binary = ['union', 'intersection', 'difference', 'xor', 'join'].includes(command)
  const allowed = ['pretty', ...optionsByCommand[command]]
  if (binary) allowed.push('right-layer')
  if (command !== 'distance') {
    allowed.push('input-format', 'x', 'y', 'z', 'wkt', 'layer', 'preserve-integer-properties')
  }
  if (!report) allowed.push('output-format', 'output')
  for (const key of Object.keys(v))
    if (!allowed.includes(key)) throw new GisError('--' + key + ' does not apply to ' + command)
  const json = (result: unknown) => stdout(JSON.stringify(result, null, v.pretty ? 2 : undefined) + '\n')
  if (command === 'distance') {
    if (files.length !== 2) throw new GisError('expected two longitude,latitude pairs')
    return json(inverse(tuple(files[0]), tuple(files[1])))
  }
  if (binary ? files.length !== 2 : files.length > 1)
    throw new GisError('expected ' + (binary ? 'two inputs' : 'one input'))
  if (files[0] === '-' && files[1] === '-') throw new GisError('only one input can read stdin')
  const path = files[0] ?? '-',
    out = v.output ?? '-'
  const inputFormat = detectFormat(path, v['input-format']),
    outputFormat = detectFormat(out, v['output-format'])
  if (v['right-layer'] !== undefined && detectFormat(files[1]) !== 'gpkg')
    throw new GisError('--right-layer requires a GeoPackage as the second input')
  const options = command === 'join' ? joinOptions() : null
  if (
    (command === 'convert' || command === 'project' || command === 'join') &&
    (inputFormat === 'gpkg' || inputFormat === 'ndjson' || inputFormat === 'geojsonseq') &&
    (outputFormat === 'ndjson' || outputFormat === 'geojsonseq')
  ) {
    return streamCommand(path, inputFormat, out, outputFormat, options)
  }
  const input = await load(path, inputFormat, csv, v.layer, geojson)
  const obj = input.geometry
  let srid = input.srid,
    definition = input.definition
  let result: GeoJSON
  switch (command) {
    case 'info': {
      const types: Record<string, number> = {}
      const rows = asFeatures(obj)
      for (const row of rows) {
        const type = row.geometry?.type ?? 'null'
        types[type] = (types[type] ?? 0) + 1
      }
      let vertices = 0
      for (const _ of positions(obj)) vertices++
      return json({ features: rows.length, types, vertices, bbox: bbox(obj), srid })
    }
    case 'validate': {
      if (v.geographic) {
        assertGeoJSON(obj, { geographic: true })
      }
      const problem = validityProblem(obj)
      if (problem) process.exitCode = 1
      return json({ valid: !problem, problem })
    }
    case 'measure': {
      if (v.planar) return json({ area: planarArea(obj), length: planarLength(obj) })
      const geographic = geographicGeometry(input)
      return json({ squareMetres: area(geographic), metres: length(geographic) })
    }
    case 'convert':
      result = v.rewind ? rewind(obj) : obj
      break
    case 'project': {
      const target = required(v.to, 'to')
      result = reproject(obj, v.from ?? sourceCRS(input), target)
      definition = /^(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS)\s*\[/i.test(target) ? target : undefined
      srid = /^(EPSG:)?\d+$/i.test(target) ? Number(target.split(':').pop()) : undefined
      break
    }
    case 'buffer': {
      const r = numeric(v.radius, 'radius')
      result = mapShape(obj, (g) => buffer(g, r))
      break
    }
    case 'simplify': {
      const t = numeric(v.tolerance, 'tolerance')
      result = mapShape(obj, (g) => simplify(g, t))
      break
    }
    case 'clip': {
      const bounds = tuple(required(v.bbox, 'bbox'))
      checkBBox(bounds)
      result = mapShape(obj, (g) => clip(g, bounds))
      break
    }
    case 'centroid':
      result = centroid(obj) ?? { type: 'GeometryCollection', geometries: [] }
      break
    case 'hull':
      result = convexHull(obj)
      break
    case 'dissolve':
      result = dissolve(obj)
      break
    default: {
      const right = await loadRight(input)
      if (options) {
        const rows = joinedFeatures(asFeatures(obj), right, options, v.geographic ? sourceCRS(input) : 4326)
        const features = []
        for await (const row of rows) features.push(row)
        result = featureCollection(features)
      } else {
        const ops: Record<string, typeof union> = {
          union,
          intersection,
          difference,
          xor: symmetricDifference,
        }
        result = ops[command](geometryOf(single(obj)), geometryOf(single(right.geometry)))
      }
    }
  }
  if (outputFormat === 'gpkg' && command === 'project' && srid === undefined)
    throw new GisError('choose a numeric target EPSG code for GeoPackage')
  await save({ geometry: result, srid, definition }, out, outputFormat, v.pretty, csv, v.layer)
}
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0)
  throw error
})
main().catch((error) => {
  console.error(`${cliName}: ` + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
})
