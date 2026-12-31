import type { BBox, Position } from './model.js'

export const capacity = 16
export interface Node {
  bounds: BBox
  /** Source row for a leaf, or the earliest source row in a branch. */
  index: number
  children?: Node[]
}

function parent(children: Node[]): Node {
  const bounds: BBox = [Infinity, Infinity, -Infinity, -Infinity]
  let index = Infinity
  for (const { bounds: b, index: row } of children) {
    index = Math.min(index, row)
    bounds[0] = Math.min(bounds[0], b[0])
    bounds[1] = Math.min(bounds[1], b[1])
    bounds[2] = Math.max(bounds[2], b[2])
    bounds[3] = Math.max(bounds[3], b[3])
  }
  return { bounds, index, children }
}

/** Sort-tile-recursive packing keeps nearby feature envelopes in the same subtree. */
export function pack(nodes: Node[]): Node | undefined {
  const byCenter = (axis: number) => (a: Node, b: Node) =>
    a.bounds[axis] + a.bounds[axis + 2] - b.bounds[axis] - b.bounds[axis + 2]
  while (nodes.length > capacity) {
    const width = capacity * Math.ceil(Math.sqrt(nodes.length / capacity))
    const next: Node[] = []
    nodes.sort(byCenter(0))
    for (let i = 0; i < nodes.length; i += width) {
      const slice = nodes.slice(i, i + width).sort(byCenter(1))
      for (let j = 0; j < slice.length; j += capacity) next.push(parent(slice.slice(j, j + capacity)))
    }
    nodes = next
  }
  return nodes.length ? parent(nodes) : undefined
}

/** Return candidate indices in input order, including points on a box edge. */
export function containingPoint(root: Node, [x, y]: Position): number[] {
  const stack = [root]
  const hits: number[] = []
  while (stack.length) {
    const node = stack.pop()!
    const [west, south, east, north] = node.bounds
    if (x < west || x > east || y < south || y > north) {
      continue
    }
    if (node.children) {
      stack.push(...node.children)
    } else {
      hits.push(node.index)
    }
  }
  return hits.sort((a, b) => a - b)
}
