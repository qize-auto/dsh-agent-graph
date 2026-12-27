// All links point from consumer to input. A single hint makes a path advisory.
// Explicit test imports have a static edge too. Name matches have no such evidence.
const hard = new Set(['static', 'declared', 'asserted', 'observed', 'session', 'self', 'manual'])
export function isHard(provenance, confidence = 1) {
  return hard.has(provenance) || (provenance === 'tests' && confidence >= 0.8)
}

export function reverseEdges(edges) {
  const reverse = new Map()
  for (const edge of edges) {
    if (!reverse.has(edge.to)) reverse.set(edge.to, [])
    reverse.get(edge.to).push(edge)
  }
  return reverse
}

// Breadth first, with a cursor instead of copying the queue on each pop.
// The roots are excluded even if reached again via a cycle.
export function downstream(reverse, roots, { hardOnly = false, depth = Infinity } = {}) {
  const seen = new Set(roots)
  const queue = [...seen]
  const found = new Map()
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i]
    const distance = (found.get(current)?.distance || 0) + 1
    if (distance > depth) break
    for (const edge of reverse.get(current) || []) {
      if (seen.has(edge.from) || (hardOnly && !isHard(edge.provenance, edge.confidence))) continue
      seen.add(edge.from)
      queue.push(edge.from)
      found.set(edge.from, { via: current, distance, provenance: edge.provenance })
    }
  }
  return found
}

export function affectedPaths(reverse, roots) {
  const definite = downstream(reverse, roots, { hardOnly: true })
  const paths = downstream(reverse, roots)
  for (const [rel, hint] of paths) {
    paths.set(rel, definite.get(rel) || { ...hint, provenance: 'inferred' })
  }
  return paths
}

// Two linear walks avoid order-dependent decisions. A longer all-hard path
// takes precedence over a shorter advisory path. Never stop at a stale node.
export function invalidate(nodes, edges, previousEdges, changed, added, removed) {
  const roots = [...changed, ...added, ...removed]
  if (!roots.length || !Object.keys(nodes).length) return
  const deleted = new Set(removed)
  const former = removed.length ? previousEdges.filter((edge) => deleted.has(edge.to)) : []
  const reverse = reverseEdges(edges.concat(former))
  const now = Date.now()
  for (const [rel, reason] of affectedPaths(reverse, roots)) {
    const node = nodes[rel]
    if (!node || node.state === 'missing') continue
    if (reason.provenance === 'inferred' && node.state === 'stale' && isHard(node.invalidatedByProvenance)) continue
    node.state = 'stale'
    node.changedAt = node.staleAt = now
    node.invalidatedBy = reason.via
    node.invalidatedDistance = reason.distance
    node.invalidatedByProvenance = reason.provenance
  }
}
