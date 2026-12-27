export const wgs84 =
  'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]'
export function definitionFor(id: number): string | undefined {
  if (id === 4326) return wgs84
  if (id === 0 || id === -1) return 'undefined'
  if (id === 3857)
    return (
      'PROJCS["WGS 84 / Pseudo-Mercator",' +
      wgs84 +
      ',PROJECTION["Mercator_1SP"],PARAMETER["central_meridian",0],PARAMETER["scale_factor",1],PARAMETER["false_easting",0],PARAMETER["false_northing",0],UNIT["metre",1],EXTENSION["PROJ4","+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +k=1 +units=m +nadgrids=@null"],AUTHORITY["EPSG","3857"]]'
    )
  if ((id >= 32601 && id <= 32660) || (id >= 32701 && id <= 32760)) {
    const zone = id % 100,
      south = id >= 32700
    return (
      'PROJCS["WGS 84 / UTM zone ' +
      zone +
      (south ? 'S' : 'N') +
      '",' +
      wgs84 +
      ',PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",' +
      (6 * zone - 183) +
      '],PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],PARAMETER["false_northing",' +
      (south ? 10000000 : 0) +
      '],UNIT["metre",1],AUTHORITY["EPSG","' +
      id +
      '"]]'
    )
  }
  return undefined
}
