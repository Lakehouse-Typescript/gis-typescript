import {
  feature,
  featureCollection,
  point,
  envelope,
  reproject,
  SpatialIndex,
  spatialJoin,
} from 'gis-typescript'

const areas = featureCollection([feature(envelope([12, 50, 14, 53]), { label: 'Central', capacity: 10 })])
const sites = featureCollection([feature(point([13, 52]), { station: 'B', samples: 3 })])
const index = new SpatialIndex(areas)
const [pair] = spatialJoin(sites, index, { predicate: 'within', how: 'left' })
const spare: number = (pair.right?.properties.capacity ?? 0) - pair.left.properties.samples
const projected = reproject(sites, 4326, 32633)
console.log(projected.features[0].properties.station, spare)
