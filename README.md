# GIS TypeScript

Measure routes, join observations to survey areas, reproject vector layers, and exchange data with desktop GIS tools. Use ordinary GeoJSON objects from TypeScript or run `gis-ts` on files and pipes.

Node.js 22.18+ · ESM · [Feature guide](FEATURES.md) · [Berlin example](examples/berlin.mjs) · [Typed example](examples/typed.ts) · [Apache 2.0](LICENSE)

## Quick start

From the source directory, build the package and run the example.

```sh
npm ci
npm run demo
node dist/cli.js --help
```

The example assigns Brandenburg Gate and Alexanderplatz to two survey areas, keeps an observation outside both areas, and finds the nearest site 213 metres from the query point.

For another project, run `npm pack` here, then install the generated file with `npm install /path/to/gis-typescript-0.1.0.tgz`. The installed commands are `gis-ts` and `gis-typescript`.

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

For large data, use `ndjson` or `geojsonseq` on both sides of `convert` and `project` with stdout. These pipelines process one record at a time and respect downstream backpressure.

```sh
gis-ts project observations.ndjson --to 3857 -f ndjson > projected.ndjson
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
