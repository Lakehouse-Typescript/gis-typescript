# GIS TypeScript — Spatial analysis for GeoJSON and GeoPackage

Match points to polygons, find the nearest feature and measure routes in Node.js. Use GeoJSON objects in TypeScript or run `gis-ts` on files and pipes.

Node.js 22.18+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/gis-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/gis-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Run the [Berlin survey](examples/berlin.mjs) from this checkout.

```sh
npm ci
npm run demo
```

The spatial join places Brandenburg Gate in the west survey and Alexanderplatz in the east. Westend lies outside both areas. A nearest-neighbor query finds Brandenburg Gate 213 metres from the search point.

## Guides

[Join points to areas](GUIDE.md#join-points-to-areas) · [Choose a measurement model](GUIDE.md#choose-the-measurement-model) · [Read GeoPackage layers](GUIDE.md#geopackage-layers) · [Typed example](examples/typed.ts)
