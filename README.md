# GIS TypeScript - Spatial joins and measurements for GeoJSON and GeoPackage

Find the nearest landmark, measure a route or check which survey area contains a point. Use GeoJSON objects and GeoPackage layers in Node.js or pass files and streams to the `gis-ts` CLI.

Node.js 22.18+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/gis-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/gis-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

The [Berlin survey](examples/berlin.mjs) matches three locations to two survey areas. Run it from the repository root.

```sh
npm ci
npm run demo
```

Brandenburg Gate falls in the west survey, Alexanderplatz in the east and Westend outside both. The nearest-neighbor search puts Brandenburg Gate 213 metres from the search point.

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `gis-ts`.

Run `node dist/cli.js distance 13.405,52.52 2.3522,48.8566` to measure the distance from Berlin to Paris, about 880 km. Each pair uses longitude first. For polygon intersections, try the [parcel example](https://github.com/Lakehouse-Typescript/geos-typescript).

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `gis-ts`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `gis-ts` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/gis-ts" --version
```

## Guides

[Join points to areas](GUIDE.md#join-points-to-areas) · [Choose a measurement model](GUIDE.md#choose-the-measurement-model) · [Read GeoPackage layers](GUIDE.md#geopackage-layers) · [Typed example](examples/typed.ts)
