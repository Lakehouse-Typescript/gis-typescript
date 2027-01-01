# GIS measurements, spatial joins and vector files

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

- [Install the CLI](#install-the-cli)
- [Join points to areas](#join-points-to-areas)
- [Choose the measurement model](#choose-the-measurement-model)
- [Work with files](#work-with-files)
- [GeoPackage layers](#geopackage-layers)
- [Development](#development)

## Install the CLI

For another project, run `npm pack` here, then install the generated file with `npm install /path/to/gis-typescript-0.1.0.tgz`. The installed commands are `gis-ts` and `gis-typescript`.

Run `node dist/cli.js --help` in the checkout to see the command reference.

## Join points to areas

The coordinates below follow GeoJSON order, longitude first and latitude
second. Keep the points and polygons in the same coordinate system for the join.

```ts
import { envelope, feature, point, spatialJoin } from 'gis-typescript'

const sites = [
  feature(point([13.3777, 52.5163]), { name: 'Brandenburg Gate' }),
  feature(point([13.2844, 52.5199]), { name: 'Westend' }),
]
const areas = [feature(envelope([13.35, 52.5, 13.4, 52.54]), { name: 'West survey' })]

for (const { left, right } of spatialJoin(sites, areas, { predicate: 'within', how: 'left' })) {
  console.log(left.properties.name, right?.properties.name ?? 'Outside survey')
}
```

The predicate runs in left-to-right order. Choose `within` for a point in the interior, or `coveredBy` to include points on the boundary. Each matching pair retains both features and their original row indices. A left join gives unmatched rows a `null` right feature.

### Reuse an area layer

Build one index when several batches of sites share the same survey areas. Using the arrays above, `joinRows` yields each result as you iterate.

```ts
import { joinRows, SpatialIndex } from 'gis-typescript'

const surveys = new SpatialIndex(areas)
for (const pair of joinRows(sites, surveys, { predicate: 'coveredBy', how: 'left' })) {
  console.log(pair.leftIndex, pair.rightIndex)
}
// 0 0
// 1 null
```

The index captures a snapshot. Rebuild it after editing area boundaries or attributes.
Each batch starts its left row indices at zero. To combine batches in a table,
keep a site identifier alongside the area name. A left join preserves sites outside
the surveyed area, and overlapping areas can produce several rows for one site.

### Stream a GeoParquet join

For a large survey, build the index once and stream sites from
`parquet-typescript`. Here `areaBytes` and `siteBytes` hold GeoParquet data
in the same coordinate system. Each result carries the original site,
its zero-based position in the stream and the matching area.

```ts
import { joinStream } from 'gis-typescript'
import { STRtree } from 'geos-typescript'
import { readGeoParquet, streamGeoParquet } from 'parquet-typescript'

const { features } = await readGeoParquet(areaBytes)
const index = new STRtree(features)
const sites = streamGeoParquet(siteBytes)
for await (const { left, right, leftIndex } of joinStream(sites, index, {
  predicate: 'coveredBy',
  how: 'left',
})) {
  console.log(leftIndex, left.id, right?.id ?? null)
}
```

The join consumes one site and all of its matches before requesting the next
site. Breaking the loop closes the source iterator. For cancellation during
reads, pass the same `signal` to `streamGeoParquet` and `joinStream`.

With the built-in `SpatialIndex`, `joinRows` and `joinStream` keep the ordered
indices and distances for the current site. They copy each matching feature
as you read its pair. If you stop after the first pair, the reader skips copying
features for the remaining matches.

All three join methods check options before reading the first site, even for
an empty input. Use `k` only with `nearest`. Use `metric` and `maxDistance` only
with `nearest` or `withinDistance`. To change options, start a new join.

For rows from `streamGeoParquetRows` or GeoArrow's `iterGeometryRows`,
set `geometryColumn: 'site'` to select a decoded column. For a computed
geometry, pass `getGeometry: row => point([row.x, row.y])` instead. The
join calls the accessor once per row and keeps the complete source record
in `left`. This lets you project query coordinates while preserving the originals.

A GEOS tree returns the original indexed items and uses planar distances.
Use `SpatialIndex` for WGS84 point distances with `metric: 'geodesic'`.
For either index, radius joins follow source order and nearest joins follow
distance, with input order resolving ties.

## Choose the measurement model

Use `[longitude, latitude]` in decimal degrees for WGS84. A third coordinate holds elevation. WGS84 distance and length use metres, area uses square metres, and bearings use degrees clockwise from north.

```ts
import { distance, point, feature, SpatialIndex } from 'gis-typescript'

const origin = [179.9, 0]
const station = [-179.9, 0]
console.log(Math.round(distance(origin, station))) // 22264

const index = new SpatialIndex([feature(point(station), { station: 'East' })])
const [hit] = index.nearest(point(origin), { metric: 'geodesic', maxDistance: 25000 })
console.log(hit.feature.properties.station) // East
```

For buffers, overlays, and planar distances, use a projected CRS appropriate to the site. The following example creates a 250-metre buffer in the local UTM zone and transforms the result back to geographic coordinates.

```ts
import { buffer, point, reproject, utmZone } from 'gis-typescript'

const site = point([13.3777, 52.5163])
const crs = utmZone(site.coordinates)
const footprint = buffer(reproject(site, 4326, crs), 250, 16)
const geographic = reproject(footprint, crs, 4326)
```

## Work with files

Use `node dist/cli.js` from the checkout or `gis-ts` after installation. The CLI infers formats from extensions. Select formats explicitly with `-i` for input and `-f` for output. An omitted input or `-` reads stdin. `-o` creates a new file.

```sh
printf 'longitude,latitude,name\n13.3777,52.5163,Gate\n' | gis-ts convert -i csv -o sites.geojson
gis-ts validate sites.geojson --geographic
gis-ts project sites.geojson --to 32633 -o survey.gpkg --layer sites
gis-ts buffer survey.gpkg --radius 250 -o coverage.gpkg
gis-ts project coverage.gpkg --to 4326 -o coverage.geojson
gis-ts join sites.geojson coverage.geojson --predicate within --how left --pretty
```

The join emits left geometry plus nested `left` and `right` attributes, source IDs, row indices, and distance for nearest and radius joins. With a point layer on each side, pass `--geographic` to measure in WGS84 metres.

```sh
gis-ts distance -74,40 -73,41
printf 'SRID=4326;POINT (13 52)' | gis-ts project -i wkt --to 32633 -f wkt
printf 'LINESTRING (0 0, 3 4)' | gis-ts measure -i wkt --planar
printf 'POINT (1 2)' | gis-ts convert -i wkt -f hex
```

For large files, `convert`, `project` and `join` can stream a GeoPackage layer, NDJSON or a GeoJSON sequence to `ndjson` or `geojsonseq`. Joins keep the right index in memory and read the left side one feature at a time. Standard output can contain complete records before a later error. With `-o`, the file appears only after every record succeeds.

```sh
gis-ts project observations.ndjson --to 3857 -f ndjson > projected.ndjson
gis-ts project survey.gpkg --layer sites --to 4326 -o sites.ndjson
```

If a property such as `station_id` contains 64-bit integers, use `--preserve-integer-properties` when reading GeoJSON, NDJSON or GeoJSON sequences. The option applies to both inputs of a join. It keeps values such as `9007199254740993` as decimal strings and leaves small integers numeric.

```sh
gis-ts convert stations.ndjson --preserve-integer-properties -o stations.gpkg
```

## GeoPackage layers

The Node entry point uses built-in SQLite. A single write can create several feature layers together. Supply an EPSG identifier for projected data. Geographic input defaults to 4326.

```ts
import { feature, point } from 'gis-typescript'
import { listGeoPackageLayers, readGeoPackage, writeGeoPackage } from 'gis-typescript/geopackage'

const gate = feature(point([13.3777, 52.5163]), { name: 'Gate' }, 1)
writeGeoPackage('berlin.gpkg', [{ name: 'landmarks', data: gate }])
console.log(listGeoPackageLayers('berlin.gpkg').map((layer) => layer.name))
const { data, srsId } = readGeoPackage('berlin.gpkg', 'landmarks')
console.log(data.features.length, srsId) // 1 4326
```

Use `streamGeoPackage` to read features in primary-key order, one feature at a time.
You can pass the iterator straight to `joinRows` or `joinStream`. Supply the layer name
when the file contains several feature layers.

```ts
import { streamGeoPackage } from 'gis-typescript/geopackage'

for (const site of streamGeoPackage('berlin.gpkg', 'landmarks')) {
  console.log(site.id, site.properties?.name)
}
```

The synchronous iterator opens a read transaction on the first request. It closes the
database when the loop finishes, breaks or throws. When calling `next()` manually,
call `return()` if you stop early. Use `readGeoPackage` for the whole layer and its CRS.

## Development

```sh
npm run typecheck
npm test
npm run test:package
npm run format:check
npm run bench
```

The package check installs the archive in a fresh project, compiles TypeScript usage, runs the example, and invokes both binaries. The local benchmark builds a 100,000-feature index and checks sampled nearest results against a full scan.

The independent checks use a local Python 3.10+ environment with Shapely 2, pyproj, PyShp, NumPy, and Pyogrio. The script detects `.venv` automatically. Set `PYTHON` to select another interpreter.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install shapely pyproj pyshp numpy pyogrio
npm run test:reference
```

That check compares relationships, overlay areas, projections, ellipsoidal measurements, EWKB, Shapefile and GeoPackage exchange with GEOS, PROJ, PyShp, and GDAL. The reference environment and benchmarks run locally.
