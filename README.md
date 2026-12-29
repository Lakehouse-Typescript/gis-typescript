# GIS TypeScript

Find the nearest landmark, measure a route or check which survey area contains a point. Use GeoJSON objects and GeoPackage layers in Node.js or pass files and streams to the `gis-ts` CLI.

Node.js 22.18+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/gis-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/gis-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

The [Berlin survey](examples/berlin.mjs) matches three locations to two survey areas. Run it from the repository root.

```sh
npm ci
npm run demo
```

Brandenburg Gate falls in the west survey, Alexanderplatz in the east and Westend outside both. The nearest-neighbor search puts Brandenburg Gate 213 metres from the search point.

## Guides

[Join points to areas](GUIDE.md#join-points-to-areas) · [Choose a measurement model](GUIDE.md#choose-the-measurement-model) · [Read GeoPackage layers](GUIDE.md#geopackage-layers) · [Typed example](examples/typed.ts)
