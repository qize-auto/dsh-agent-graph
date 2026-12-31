import path from 'node:path'

function stem(p) {
  return path.posix
    .basename(p)
    .toLowerCase()
    .replace(/\.[^.]+$/, '')
    .replace(/\.(test|spec)$/, '')
    .replace(/^(test|spec)_|_test$|^_+/g, '')
}
export function readingOrder(graph, index, roots, rows) {
  const names = new Set(
    roots.map(stem).filter((x) => x.length > 2 && !['app', 'main', 'index', 'init', 'core'].includes(x))
  )
  const anchors = new Set(roots)
  const definitions = new Set(),
    calls = new Map()
  for (const s of graph.symbols) {
    const name = s.name.split('.').at(-1)
    if (s.type === 'call') {
      if (!calls.has(s.path)) calls.set(s.path, new Set())
      calls.get(s.path).add(name)
    } else if (anchors.has(s.path) && name.length >= 4) definitions.add(name)
  }
  const scored = rows.map((r) => {
    const reasons = [r.hard ? 'Confirmed dependency' : 'Inferred link', r.distance + ' hops']
    let score = Math.round(70 / (r.distance + 1))
    const adjust = (value, label) => {
      score += value
      reasons.push(label)
    }
    if (r.roots.length > 1) adjust(Math.min(16, r.roots.length * 4), 'Multiple starting points')
    if (r.causes.some((c) => c.type === 'contract')) adjust(10, 'Explicit contract')
    const symbols = [...(calls.get(r.path) || [])].filter((x) => definitions.has(x))
    if (symbols.length)
      adjust(Math.min(15, 5 + symbols.length * 2), 'Matching calls to ' + symbols.slice(0, 3).join(', '))
    if (graph.nodes[r.path]?.test) adjust(7, 'Test candidate')
    if (names.has(stem(r.path))) adjust(14, 'Matching module name')
    const direct = (index.outgoing.get(r.path) || []).filter(
      (e) => anchors.has(e.to) && e.type === 'imports' && e.names.length
    )
    if (direct.length) adjust(4, 'Named import')
    if (/(^|\/)(?:examples?|samples?|demos?|docs?|benchmarks?|fixtures?)\//i.test(r.path))
      adjust(-24, 'Example or support directory')
    return { path: r.path, distance: r.distance, hard: r.hard, score, reasons }
  })
  return scored.sort(
    (a, b) =>
      Number(b.hard) - Number(a.hard) ||
      b.score - a.score ||
      a.distance - b.distance ||
      a.path.localeCompare(b.path)
  )
}
