import type { Position } from './model.js'

// Math.hypot rescales its inputs, which can move an exact integer distance by one ulp.
function integerLength(dx: number, dy: number): number | undefined {
  if (Number.isInteger(dx) && Number.isInteger(dy)) {
    const squared = dx * dx + dy * dy
    const radius = Math.round(Math.sqrt(squared))
    if (Number.isSafeInteger(squared) && radius * radius === squared) {
      return radius
    }
  }
  return undefined
}

/** Match exact integer radii across point queries, segment ends and the index. */
export function planarHypot(dx: number, dy: number): number {
  return integerLength(dx, dy) ?? Math.hypot(dx, dy)
}

export function distanceToSegment([x, y]: Position, [ax, ay]: Position, [bx, by]: Position): number {
  if (ax === bx || ay === by) {
    // An axis-aligned segment fills its bounding box.
    const dx = Math.max(0, Math.min(ax, bx) - x, x - Math.max(ax, bx))
    const dy = Math.max(0, Math.min(ay, by) - y, y - Math.max(ay, by))
    return planarHypot(dx, dy)
  }
  // The projection below multiplies three differences. Scale extreme coordinates
  // by a power of two before subtraction to keep these products in range.
  const size = Math.max(Math.abs(ax), Math.abs(ay), Math.abs(bx), Math.abs(by), Math.abs(x), Math.abs(y))
  if (Number.isFinite(size) && (size > 2 ** 300 || size < 2 ** -300)) {
    const scale = 2 ** Math.min(1023, Math.floor(Math.log2(size)))
    return (
      scale * distanceToSegment([x / scale, y / scale], [ax / scale, ay / scale], [bx / scale, by / scale])
    )
  }
  const dx = bx - ax
  const dy = by - ay
  if ((x - ax) * dx + (y - ay) * dy <= 0) {
    return planarHypot(x - ax, y - ay)
  }
  if ((x - bx) * dx + (y - by) * dy >= 0) {
    return planarHypot(x - bx, y - by)
  }
  const cross = (x - ax) * dy - (y - ay) * dx
  // Use one division when the length is exact. Otherwise measure the
  // perpendicular vector just like a point at the foot of the projection.
  const length = integerLength(dx, dy)
  if (length !== undefined) {
    return Math.abs(cross) / length
  }
  const squared = dx * dx + dy * dy
  return planarHypot((cross * dy) / squared, (cross * dx) / squared)
}
