import path from 'node:path'
import { safeLabel, distinct, ensure, projectPath } from './common.mjs'
import { indexEdges } from './analysis.mjs'
import { testIndex } from './case-runs.mjs'

export function facts(state, graph) {
  const entries = state.facts || Object.entries(state.knowledge || {}).map(([topic, x]) => ({ ...x, topic }))
  return entries.map((item) => {
    const active = state.knowledge?.[item.topic]?.id === item.id
    const changed = (item.citations || []).filter((c) => graph.nodes[c.path]?.hash !== c.hash)
    return {
      ...item,
      status: !active ? 'superseded' : changed.length ? 'stale' : 'current',
      mismatched: changed.map((c) => c.path),
    }
  })
}

export function modules(g) {
  const groups = new Map()
  const key = (p) => (p.includes('/') ? p.split('/')[0] : '.')
  for (const node of Object.values(g.nodes)) {
    const name = key(node.path)
    if (!groups.has(name))
      groups.set(name, {
        module: name,
        files: 0,
        tests: 0,
        dependencies: new Set(),
        consumers: new Set(),
        externalLinks: 0,
      })
    const m = groups.get(name)
    m.files++
    if (node.test) m.tests++
  }
  for (const e of g.edges) {
    if (e.provenance === 'inferred') continue
    const consumer = key(e.from),
      source = key(e.to)
    if (consumer !== source) {
      groups.get(consumer).dependencies.add(source)
      groups.get(source).consumers.add(consumer)
      groups.get(source).externalLinks++
    }
  }
  return [...groups.values()]
    .map((m) => ({ ...m, dependencies: [...m.dependencies], consumers: [...m.consumers] }))
    .sort((a, b) => b.externalLinks - a.externalLinks || b.files - a.files || a.module.localeCompare(b.module))
}
export function entrypoints(snap, g) {
  const list = []
  for (const f of snap.files) {
    if (f.scope !== 'text') continue
    const source = { path: f.rel, hash: f.hash, executed: false }
    if (/(^|\/)package\.json$/i.test(f.rel)) {
      let pkg
      try {
        pkg = JSON.parse(f.content.replace(/^\uFEFF/, ''))
      } catch {
        continue
      }
      for (const [script, cmd] of Object.entries(pkg?.scripts || {})) {
        if (typeof cmd === 'string')
          list.push({
            ...source,
            kind: 'declared_script',
            script: safeLabel(script),
            command: safeLabel(cmd, 500),
          })
      }
      const bins = typeof pkg?.bin === 'string' ? { bin: pkg.bin } : pkg?.bin || {}
      for (const [type, value] of Object.entries({ main: pkg?.main, module: pkg?.module, ...bins })) {
        if (typeof value !== 'string' || !value) continue
        const target = path.posix.join(path.posix.dirname(f.rel), value)
        list.push({ ...source, kind: type, target, found: Object.hasOwn(g.nodes, target) })
      }
    }
    if (
      /(^|\/)(main|app|cli|server|manage|start|index|__main__)\.[a-z0-9]+$|(^|\/)(dockerfile|makefile|compose\.ya?ml|pyproject\.toml)$/i.test(
        f.rel
      )
    )
      list.push({ ...source, kind: 'candidate', target: f.rel })
  }
  return list
}

export function testCases(graph, state = {}, task = null) {
  const links = indexEdges(graph)
  const execution = testIndex(state, graph, task)
  return graph.symbols
    .filter((x) => x.type === 'test')
    .map((x) => ({
      ...x,
      ...execution(x),
      kind: 'static_definition',
      dependencies: distinct(
        (links.outgoing.get(x.path) || [])
          .filter((e) => e.provenance !== 'inferred' && (e.type !== 'fixture' || e.line === x.line))
          .map((e) => e.to)
      ),
    }))
}
export function flow(graph, snap, path) {
  const file = projectPath(path)
  const source = snap.files.find((x) => x.rel === file)
  ensure(source?.scope === 'text', 'OUT_OF_SCOPE', 'Select an authorized text file.')
  const lines = source.content.split(/\r?\n/)
  const symbols = graph.symbols.filter((x) => x.path === file)
  const definitions = symbols
    .filter((x) => x.end && /function|method|class/i.test(x.type))
    .sort((a, b) => b.line - a.line)
  const points = [...(graph.signals || []).filter((x) => x.path === file)]
  for (const sym of symbols) {
    if (['call', 'route', 'test'].includes(sym.type))
      points.push({ path: file, line: sym.line, kind: sym.type, target: sym.name })
  }
  for (const e of indexEdges(graph).outgoing.get(file) || [])
    points.push({ path: file, line: e.line, kind: e.type, target: e.to, provenance: e.provenance })
  return points
    .sort((a, b) => a.line - b.line)
    .map((x) => ({
      ...x,
      owner: definitions.find((f) => f.line <= x.line && f.end >= x.line)?.name || null,
      hash: source.hash,
      excerpt: safeLabel(lines[x.line - 1], 320),
      executed: false,
    }))
}
