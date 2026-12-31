import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const cwd = mkdtempSync(join(tmpdir(), 'gis-package-'))
const run = (exe, args, input) => execFileSync(exe, args, { cwd, encoding: 'utf8', input, timeout: 120000 })
try {
  const raw = execFileSync('npm', ['pack', '--silent', '--pack-destination', cwd], {
    encoding: 'utf8',
  }).trim()
  const name = raw.split('\n').at(-1)
  assert.match(name, /^gis-typescript-.*\.tgz$/)
  const entries = run('tar', ['-tf', name]).trim().split('\n')
  for (const entry of [
    'dist/index.js',
    'dist/index.d.ts',
    'dist/cli.js',
    'dist/geopackage.js',
    'README.md',
    'GUIDE.md',
    'FEATURES.md',
    'LICENSE',
    'examples/berlin.mjs',
  ])
    assert(entries.includes('package/' + entry), entry)
  assert(
    entries.every((path) =>
      /^package\/(dist\/|examples\/|package.json|README.md|GUIDE.md|LICENSE|FEATURES.md)/.test(path),
    ),
    'unexpected file in archive',
  )
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ name: 'gis-consumer', private: true, type: 'module' }),
  )
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline', './' + name])
  const library = join(cwd, 'node_modules', 'gis-typescript')
  assert(!existsSync(join(library, 'src')))
  for (const example of ['typed.ts', 'berlin.mjs'])
    writeFileSync(join(cwd, example), readFileSync(join(library, 'examples', example)))
  const test = [
    "import { feature,featureCollection,point,polygon,fromWKT,toWKB,readWKB,SpatialIndex,spatialJoin,joinRows } from 'gis-typescript'",
    "import { listGeoPackageLayers,streamGeoPackage } from 'gis-typescript/geopackage'",
    "const p=feature(point([1,2]),{name:'Berlin'})",
    'const area=feature(polygon([[[0,0],[2,0],[2,3],[0,0]]]),{id:23})',
    'const mixed=featureCollection([p,area,feature(null,null)])',
    "const result=spatialJoin([p],[area],{predicate:'coveredBy'})",
    'const prop: number | undefined = result[0]?.right?.properties.id',
    "joinRows(streamGeoPackage('sites.gpkg', 'sites'), [area])",
    "new SpatialIndex(mixed).query(readWKB(toWKB(fromWKT('POINT(1 2)'))).geometry)",
    '// @ts-expect-error nearest uses a numeric limit',
    "spatialJoin([p],[area],{predicate:'nearest',k:'four'})",
    '// @ts-expect-error a distance join requires a limit',
    "spatialJoin([p],[area],{predicate:'withinDistance'})",
  ].join('\n')
  writeFileSync(join(cwd, 'consumer.ts'), test)
  const tsc = resolve('node_modules/.bin/tsc')
  try {
    writeFileSync(
      join(cwd, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2023', module: 'NodeNext', types: [], outDir: 'out' },
        include: ['typed.ts', 'consumer.ts'],
      }),
    )
    run(tsc, ['-p', 'tsconfig.json'])
  } catch (error) {
    console.error(error.stdout)
    throw error
  }
  assert.equal(run(process.execPath, ['out/typed.js']).trim(), 'B 7')
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `import { readGeoPackage, streamGeoPackage, writeGeoPackage } from 'gis-typescript/geopackage'
  import assert from 'node:assert/strict'
  import { point } from 'gis-typescript'
  writeGeoPackage('points.gpkg',[{name:'points',data:point([1,2])}])
  const rows = readGeoPackage('points.gpkg').data.features
  assert.equal(rows.length, 1)
  assert.deepEqual([...streamGeoPackage('points.gpkg')], rows)`,
  ])
  const demo = run(process.execPath, ['berlin.mjs'])
  assert.match(demo, /Nearest site Brandenburg Gate \d+ m/)
  for (const bin of ['gis-ts', 'gis-typescript']) {
    const path = join(cwd, 'node_modules', '.bin', bin)
    assert.deepEqual(JSON.parse(run(path, ['convert', '-i', 'wkt'], 'POINT(1 2)')), {
      type: 'Point',
      coordinates: [1, 2],
    })
  }
  console.log(
    name + ' installed and verified, ' + entries.length + ' files, both commands and typed examples passed',
  )
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
