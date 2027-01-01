# Vector GIS guide

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

[Data model](#data-model) · [Raster footprints](#raster-footprints) · [Coordinates and measurements](#coordinates-and-measurements) · [Planar topology](#planar-topology) · [Spatial index and joins](#spatial-index-and-joins) · [File exchange](#file-exchange)

## Data model

The library works with the seven [GeoJSON geometry types](https://www.rfc-editor.org/rfc/rfc7946.html), features, and feature collections. Coordinates are XY or XYZ. Within a simple or multi geometry, each position uses the same dimension. A feature can carry a string or finite numeric ID, a property object or null, and a geometry or null.

| Task               | API                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Construct geometry | `point`, `lineString`, `polygon`, `multiPoint`, `multiLineString`, `multiPolygon`, `geometryCollection`, `envelope` |
| Construct layers   | `feature`, `featureCollection`, `asFeatures`, `geometryOf`                                                          |
| Check input        | `parseGeoJSON`, `assertGeoJSON`, `isGeoJSON`, `isValid`, `validityProblem`                                          |
| Traverse           | `geometries` yields simple and multi geometries, `parts` expands multis, `positions` yields vertices                |
| Transform          | `mapPositions`, `rewind`, `reproject`                                                                               |
| Compute bounds     | `bbox`, `geographicBBox`, `tileAt`, `tileBounds`                                                                    |

Use `assertGeoJSON(value, { geographic: true })` to check WGS84 ranges at an input boundary. Structural errors carry a path such as `$.features[1].geometry.coordinates[2]`. `validityProblem` checks topology and returns the first problem with its location when available. A valid input returns `null`. `rewind` orients exterior rings counterclockwise and holes clockwise.

`mapPositions` gives each callback a coordinate copy, retains feature properties and foreign members, and removes cached bounds. `bbox` always recomputes XY limits from the vertices. Empty inputs yield `null` bounds. `geographicBBox` finds the shortest longitude interval covering the vertices. West greater than east indicates a dateline crossing.

## Raster footprints

Use `polygonizeMask` to trace the outer edges of selected pixels. It accepts a packed matrix with `rows` and `cols` or image data with `width` and `height`. A nonzero value selects a pixel. For interleaved images, choose a zero-based channel such as alpha at index 3.

```ts
import { planarArea, polygonizeMask } from 'gis-typescript'

const mask = { rows: 2, cols: 3, data: Uint8Array.of(1, 1, 0, 0, 1, 0) }
const footprint = polygonizeMask(mask, { origin: [100, 200], pixelSize: [2, -3] })
planarArea(footprint) // 18 square map units
```

The origin marks the outer corner of the first pixel. Signed steps map columns and rows to X and Y. The default origin is `[0, 0]` and each step defaults to one. The result is a MultiPolygon with one polygon per edge-connected region, clockwise holes and counterclockwise shells. Corner contacts keep separate regions distinct. A blank mask produces an empty MultiPolygon. Use a local origin when the pixel size is small compared with the coordinate magnitude.

## Coordinates and measurements

| Model              | Functions                                                                           | Units                                           |
| ------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| WGS84 ellipsoid    | `inverse`, `distance`, `bearing`, `destination`, `length`, `area`, `geodesicCircle` | Metres, square metres, degrees                  |
| Cartesian plane    | `planarDistance`, `nearestPoints`, `planarLength`, `planarArea`, `signedArea`       | Input units and their squares                   |
| Linear referencing | `along(line, distance, mode)`                                                       | Metres by default or `'planar'` for input units |
| Projection         | `projection(from, to)`, `reproject(obj, from, to)`, `utmZone(position)`             | Source and target CRS units                     |
| XYZ map tiles      | `tileAt(position, zoom)`, `tileBounds(tile)`                                        | Integer zoom 0 through 30, geographic bounds    |

`projection` creates a reusable XY transform. Use EPSG 4326, 3857, all WGS84 UTM zones, or a definition understood by [Proj4js](https://github.com/proj4js/proj4js). `utmZone` returns the full EPSG identifier and includes the Norway and Svalbard zones. Projections pass elevation through. For interchange as RFC 7946 GeoJSON, project back to longitude and latitude.

[GeographicLib](https://github.com/geographiclib/geographiclib-js) supplies ellipsoidal calculations. Area uses the smaller side of each ring, subtracting holes by ring order. Length includes polygon boundaries and hole boundaries. Measurements use horizontal coordinates. A geodesic circle samples destinations at equal azimuth intervals. Split dateline-crossing geometries into local parts for planar operations.

To recover a vertex exactly with `along`, measure the line up to that vertex with `length` or, in planar mode, `planarLength`. If several vertices share that distance, `along` returns a copy of the first one, including its elevation.

The CLI uses the source SRID or projection definition for `measure` and geographic distance joins. It transforms vertices to WGS84 for the calculation. Inputs such as plain GeoJSON use longitude and latitude by default. Use `measure --planar` for lengths and areas in the original coordinate units.

## Planar topology

The predicate functions follow [Simple Features](https://www.ogc.org/standards/sfa/) semantics using [JSTS](https://github.com/bjornharrtell/jsts) and a point-in-polygon path with robust orientation tests.

- `intersects`, `disjoint`, `contains`, `within`, `covers`, `coveredBy`, `equals`, `touches`, `crosses`, and `overlaps` compare geometries or features. `matches(left, right, predicate)` selects the operation by name. `relate` returns a nine-character DE-9IM matrix.
- `locatePoint(position, polygon)` returns `interior`, `boundary`, or `exterior`. `pointInPolygon` includes the boundary by default. Pass `false` as the third argument for interior membership.
- `intersection`, `union`, `difference`, `symmetricDifference`, and `clip` operate on single or multi geometries. Shared edges and vertices can produce lines or points. `dissolve` merges a layer. `centroid`, `pointOnSurface`, and `convexHull` work across a layer.
- `buffer(shape, radius, quadrantSegments)` defaults to eight segments per quadrant. A negative polygon radius creates an inset. `simplify(shape, tolerance)` uses topology-preserving simplification.
- Geometry-producing topology operations return XY data. Empty overlay results use an empty GeometryCollection. For heterogeneous collections, use `intersects` or `disjoint` directly, and `parts` for operations on individual members.

## Spatial index and joins

`new SpatialIndex(layer)` accepts an array of features or a feature collection. It builds a packed R-tree over a snapshot and skips null or empty geometries. Results include the original zero-based row index and a feature copy. Rebuild the index to capture changes.

| Method                                          | Result                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------- |
| `search([minX, minY, maxX, maxY])`              | Overlapping bounding boxes in source order                            |
| `query(geometry, predicate)`                    | Exact matches with the query as the left operand                      |
| `nearest(geometry, { k, maxDistance, metric })` | Up to k neighbors by geometry distance, breaking ties in source order |
| `withinDistance(geometry, radius, metric)`      | Inclusive radius matches in source order                              |

Planar distances are the default. For WGS84 points, `metric: 'geodesic'` selects ellipsoid distances in metres and accounts for longitude wrapping. `spatialJoin(left, right, options)` accepts a layer or an existing index on the right. `joinRows` yields one pair at a time from an iterable left side. [`joinStream`](GUIDE.md#stream-a-geoparquet-join) accepts async features from a GeoParquet reader. All three join methods also accept a `geos-typescript` STRtree for planar queries. Defaults are an inner join and `intersects`. For a radius join, choose `predicate: 'withinDistance'` and `maxDistance`. For nearest neighbors, choose `predicate: 'nearest'` and optionally `k`, which defaults to 1.

Use `--layer` and `--right-layer` to select two GeoPackage layers. With `--geographic`, the point layers can use different projected coordinate systems. The result keeps the left geometry and elevation. For large surveys, stream a [GeoPackage layer](GUIDE.md#geopackage-layers), NDJSON or a GeoJSON sequence to NDJSON or a GeoJSON sequence. The CLI indexes the right layer once and emits matches in left row order. File output becomes available when all records succeed.

```sh
gis-ts join survey.gpkg survey.gpkg --layer sites --right-layer wells --predicate nearest --geographic
gis-ts join observations.ndjson zones.geojson --predicate coveredBy --how left -f ndjson
```

## File exchange

| Format                                                                                                                     | Entry points                                      | Conventions                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| GeoJSON                                                                                                                    | `parseGeoJSON`, `JSON.stringify`                  | UTF-8, geometry, feature, or collection                                                                               |
| NDJSON and [GeoJSON sequences](https://www.rfc-editor.org/rfc/rfc8142.html)                                                | `readFeatures`, `writeFeatures`                   | Async iterables of UTF-8 bytes or strings, default record limit of 16 Mi UTF-16 code units                            |
| CSV                                                                                                                        | `fromCSV`, `toCSV`                                | Named longitude and latitude columns, custom `x`, `y` and optional `z`, or a `wkt` column. Attributes read as strings |
| WKT and EWKT                                                                                                               | `readWKT`, `fromWKT`, `toWKT`                     | XY or XYZ, optional `SRID=…;` prefix                                                                                  |
| WKB and [EWKB](https://postgis.net/docs/ST_AsEWKB.html)                                                                    | `readWKB`, `fromWKB`, `toWKB`, `toHex`, `fromHex` | Little or big endian, ISO Z and extended Z, byte views or hex input                                                   |
| [Shapefile](https://www.esri.com/content/dam/esrisites/sitecore-archive/Files/Pdfs/library/whitepapers/pdfs/shapefile.pdf) | `readShapefile`, `writeShapefile`                 | SHP, SHX, DBF and CPG. XY and XYZ input and output                                                                    |
| [GeoPackage](https://www.geopackage.org/spec140/)                                                                          | `gis-typescript/geopackage`                       | SQLite feature layers, XY and XYZ, nullable geometry and scalar attributes                                            |

`readWKT` and `readWKB` return `{ geometry, srid? }`. The `from` variants return geometry alone. Set `{ srid: 4326 }` on write for extended encoding. The WKB writer also accepts `{ littleEndian: false }`. Single empty points, lines, and polygons map to an empty GeometryCollection. WKT and WKB exchange geometry, while GeoJSON and GeoPackage also carry feature attributes.

Shapefile input uses original coordinates. The CLI reads PRJ projection definitions and writes a PRJ sidecar for known target coordinate systems. For in-memory output, pass `{ srsId: 32633 }` or a WKT `definition` to `writeShapefile`. The reader uses CPG or the DBF encoding hint, then UTF-8. It reads Z values and uses XY or XYZ positions for GIS operations. The writer creates one shape family and coordinate dimension per dataset, emits UTF-8 attributes, and accepts distinct ASCII identifiers up to ten characters. It preserves null shapes, uses record positions as IDs, and represents blank character fields as empty strings. Use clockwise outer rings and counterclockwise inner rings in source Shapefiles.

GeoPackage output uses a new path and one transaction for all layers. Supplied feature IDs are unique signed 64-bit integers. The writer generates keys for features that omit IDs. Attribute columns support strings, numbers, booleans, and null. The writer reserves `fid` and `geom`. It includes CRS definitions for 4326, 3857 and WGS84 UTM, and accepts WKT definitions for additional EPSG codes. Choose `--layer` to read a particular table from a multilayer file.

`parseGeoJSON` and `readFeatures` preserve integer feature IDs outside the JavaScript safe integer range as decimal strings. For example, an unquoted `9007199254740993` becomes `"9007199254740993"`. Quote large IDs before passing them through other JSON parsers that may round them.

Property values follow normal JSON number handling by default. Pass `{ preserveIntegerProperties: true }` to either reader or use `--preserve-integer-properties` in the CLI to keep large integer properties as decimal strings, including inside nested objects and arrays. Coordinates, bounds and numbers written with a decimal point or exponent keep their usual numeric handling.

GeoPackage keys, SQLite integer attributes and whole-number DBF fields use JavaScript numbers within the safe integer range. Larger magnitudes use decimal strings. Use that same representation when writing large GeoPackage keys. A column mixing safe integers and these decimal strings writes as integers. All-string attributes stay text, including padded codes such as `"0042"`.

For a one-column WKT CSV, `toCSV` quotes an empty geometry field as `""`. This keeps a feature with a null geometry distinct from a blank line.
