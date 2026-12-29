import { GisError, type MultiPolygon, type Position } from './model.js'

/** Contiguous pixels in row order, including a one-channel Mat or interleaved RGBA image. */
export type RasterMask = { readonly data: ArrayLike<number> } & (
  { readonly rows: number; readonly cols: number } | { readonly width: number; readonly height: number }
)

export interface MaskOptions {
  /** Zero-based channel for interleaved input. Required for images with several channels. */
  channel?: number
  /** Coordinates of the outer corner of the first pixel. */
  origin?: readonly [number, number]
  /** Signed column and row steps in map units. */
  pixelSize?: readonly [number, number]
}

/** Trace the cell edges of a nonzero mask, one polygon per edge-connected component. */
export function polygonizeMask(input: RasterMask, options: MaskOptions = {}): MultiPolygon {
  const width = 'cols' in input ? input.cols : input.width
  const height = 'rows' in input ? input.rows : input.height
  const { data } = input
  const cells = width * height
  const [x0, y0] = options.origin ?? [0, 0]
  const [dx, dy] = options.pixelSize ?? [1, 1]
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 0 ||
    height < 0 ||
    !Number.isSafeInteger(cells) ||
    !Number.isSafeInteger(data.length) ||
    data.length < 0 ||
    (!cells && data.length)
  )
    throw new GisError('expected nonnegative integer mask dimensions matching the pixel data')
  if (![x0, y0, dx, dy, x0 + width * dx, y0 + height * dy].every(Number.isFinite) || !dx || !dy)
    throw new GisError('expected a finite mask origin and nonzero pixel sizes')
  const coordinates: Position[][][] = []
  if (!cells) return { type: 'MultiPolygon', coordinates }
  const channels = data.length / cells
  const channel = options.channel ?? (channels === 1 ? 0 : -1)
  if (!Number.isInteger(channels) || !Number.isInteger(channel) || channel < 0 || channel >= channels)
    throw new GisError('choose a channel from the interleaved pixel data')

  // Adjacent pixel edges must remain distinct after translation. An offset
  // can round away a step even when the opposite edge is representable.
  for (const [start, step, count] of [
    [x0, dx, width],
    [y0, dy, height],
  ] as const) {
    let previous = start
    for (let i = 1; i <= count; i++) {
      const value = start + i * step
      if (value === previous) throw new GisError('use a local origin to keep pixel edges distinct')
      previous = value
    }
  }

  const mask = new Uint8Array(cells)
  for (let i = 0; i < cells; i++) {
    const v = data[i * channels + channel]
    if (!Number.isFinite(v)) throw new GisError('expected finite mask values')
    if (v !== 0) mask[i] = 1
  }
  // Vertex ids have an extra column for the right edge. Trace clockwise in screen coordinates.
  const stride = width + 1
  const move = [1, stride, -1, -stride]
  const pending: number[] = []
  const edges = new Map<number, number>()
  const edge = (vertex: number, direction: number) => {
    edges.set(vertex, (edges.get(vertex) ?? 0) | (1 << direction))
  }
  const visit = (pixel: number) => {
    if (mask[pixel] === 1) {
      mask[pixel] = 2
      pending.push(pixel)
    }
  }
  const position = (id: number) => [x0 + (id % stride) * dx, y0 + Math.floor(id / stride) * dy]

  for (let seed = 0; seed < cells; seed++) {
    if (mask[seed] !== 1) continue
    visit(seed)
    while (pending.length) {
      const p = pending.pop()!
      const v = p + Math.floor(p / width)
      const col = p % width
      if (p < width || !mask[p - width]) edge(v, 0)
      else visit(p - width)
      if (col === width - 1 || !mask[p + 1]) edge(v + 1, 1)
      else visit(p + 1)
      if (p + width >= cells || !mask[p + width]) edge(v + stride + 1, 2)
      else visit(p + width)
      if (!col || !mask[p - 1]) edge(v + stride, 3)
      else visit(p - 1)
    }

    // The first edge is on the exterior. At a diagonal pinch follow the same
    // empty region, keeping touching holes in distinct simple rings.
    const rings: Position[][] = []
    for (const start of edges.keys()) {
      while (edges.has(start)) {
        let v = start
        let direction = 31 - Math.clz32(edges.get(start)!)
        const first = direction
        const ring: Position[] = [position(start)]
        do {
          const available = edges.get(v)!
          const left = (direction + 3) % 4
          const next = available & (1 << left) ? left : 31 - Math.clz32(available)
          if (next !== direction) ring.push(position(v))
          const rest = available ^ (1 << next)
          if (rest) edges.set(v, rest)
          else edges.delete(v)
          v += move[next]
          direction = next
        } while (v !== start)
        if (direction === first) ring.shift()
        ring.push(ring[0].slice())
        if (dx < 0 !== dy < 0) ring.reverse()
        rings.push(ring)
      }
    }
    coordinates.push(rings)
  }
  return { type: 'MultiPolygon', coordinates }
}
