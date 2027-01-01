// Run `npm run demo` from the repository root.

import {
  feature,
  featureCollection,
  point,
  envelope,
  reproject,
  SpatialIndex,
  spatialJoin,
  utmZone,
} from 'gis-typescript'

// Illustrative survey areas in Berlin, with observations in longitude and latitude.
const sites = featureCollection([
  feature(point([13.3777, 52.5163]), { name: 'Brandenburg Gate' }),
  feature(point([13.4132, 52.5219]), { name: 'Alexanderplatz' }),
  feature(point([13.2844, 52.5199]), { name: 'Westend' }),
])
const areas = featureCollection([
  feature(envelope([13.35, 52.5, 13.4, 52.54]), { name: 'West survey' }),
  feature(envelope([13.4, 52.5, 13.45, 52.54]), { name: 'East survey' }),
])
const pairs = spatialJoin(sites, areas, { predicate: 'within', how: 'left' })
for (const { left, right } of pairs)
  console.log(left.properties.name, '→', right?.properties.name ?? 'Outside survey')

const origin = point([13.38, 52.515])
const crs = utmZone(origin.coordinates)
const projected = new SpatialIndex(reproject(sites, 4326, crs))
const [nearest] = projected.nearest(reproject(origin, 4326, crs))
console.log('Nearest site', nearest.feature.properties.name, Math.round(nearest.distance), 'm')
