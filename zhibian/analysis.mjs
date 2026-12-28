import path from 'node:path'
import { digest, distinct, ensure, safeLabel } from './common.mjs'
import { isTest } from './snapshot.mjs'
import { traceImpact } from './retrieval.mjs'
import { readingOrder } from './ranking.mjs'
import { parseFiles } from './parsers.mjs'

export function analyze(scan, options = {}) {
  const gaps = scan.gaps.slice()
  const parsed = parseFiles(scan.files, options, gaps)
  const nodes = Object.create(null)
  const docs = []
  for (const f of scan.files) {
    nodes[f.rel] = {
      path: f.rel,
      hash: f.hash,
      scope: f.scope,
      mode: f.mode,
      size: f.size,
      test: isTest(f.rel),
    }
    if (f.scope === 'text' && /\.mdx?$/i.test(f.rel)) {
      const title = safeLabel(f.content.match(/^#\s+(.+)$/m)?.[1])
      const purpose = safeLabel(
        f.content.split(/\r?\n/).find((s) => s.trim().length > 10 && !/^[#>|!*]/.test(s))
      )
      docs.push({ path: f.rel, title, purpose })
    }
  }
  const order = (a, b) => a.path.localeCompare(b.path) || a.line - b.line
  parsed.edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.line - b.line)
  parsed.symbols.sort(order)
  const git = scan.git?.index_entries
    ? {
        index: scan.git.index_entries,
        head: scan.git.head_entries,
        commit: scan.git.head,
        branch: scan.git.branch,
      }
    : null
  return {
    nodes,
    git,
    docs,
    edges: parsed.edges,
    symbols: parsed.symbols,
    signals: parsed.signals,
    gaps,
    external: parsed.external,
    snapshot_id: scan.snapshot_id,
    graph_version: digest([parsed.edges, gaps]),
    cacheHits: parsed.cacheHits,
  }
}

const indexes = new WeakMap()
export function indexEdges(graph) {
  const existing = indexes.get(graph)
  if (existing && existing.version === graph.graph_version) return existing
  const incoming = new Map(),
    outgoing = new Map()
  for (const e of graph.edges) {
    if (!incoming.has(e.to)) incoming.set(e.to, [])
    if (!outgoing.has(e.from)) outgoing.set(e.from, [])
    incoming.get(e.to).push(e)
    outgoing.get(e.from).push(e)
  }
  const index = { incoming, outgoing, version: graph.graph_version }
  if (graph.graph_version) indexes.set(graph, index)
  return index
}

const strength = (e) => e.provenance !== 'inferred'
const byDistance = (a, b) =>
  Number(b.hard) - Number(a.hard) || a.distance - b.distance || a.path.localeCompare(b.path)
function track(index, roots, { budget = 4_000_000, includeRoots = false, version = 'current' } = {}) {
  const out = new Map()
  let visits = 0
  const initial = new Set(roots)
  function walk(root, hardOnly) {
    const visited = new Map([[root, 0]])
    const q = [root]
    for (let i = 0; i < q.length; i++) {
      const via = q[i],
        distance = visited.get(via) + 1
      for (const e of index.incoming.get(via) || []) {
        if (++visits > budget) return false
        if ((hardOnly && !strength(e)) || e.from === root) continue
        const prior = visited.get(e.from)
        if (prior === undefined) {
          visited.set(e.from, distance)
          q.push(e.from)
        }
        if (prior !== undefined && prior !== distance) continue
        if (!includeRoots && initial.has(e.from)) continue
        let node = out.get(e.from)
        if (!node) {
          node = { path: e.from, hard: false, distance, via, causes: new Map() }
          out.set(e.from, node)
        }
        const previous = node.causes.get(root)
        if (previous?.hard && !hardOnly) continue
        if (!previous || previous.hard !== hardOnly) {
          const cause = {
            root,
            via,
            distance,
            hard: hardOnly,
            version,
            type: e.type,
            line: e.line,
            reason: e.reason,
            parents: [via],
          }
          node.causes.set(root, cause)
          if ((hardOnly && !node.hard) || (hardOnly === node.hard && node.distance > distance))
            Object.assign(node, { hard: hardOnly, distance, via })
        } else if (!previous.parents.includes(via)) previous.parents.push(via)
      }
    }
    return true
  }
  let incomplete = false
  for (const hardOnly of [true, false]) {
    for (const r of initial) {
      if (!walk(r, hardOnly)) {
        incomplete = true
        break
      }
    }
    if (incomplete) break
  }
  const downstream = Array.from(out.values(), (n) => ({
    ...n,
    roots: [...n.causes.keys()],
    causes: [...n.causes.values()],
  })).sort(byDistance)
  return { downstream, incomplete }
}
function restrictSymbol(index, root, symbol) {
  // Explicit names narrow the first hop. Beyond a non-re-exporting consumer we keep file-level reachability.
  const incoming = new Map(),
    seen = new Map()
  const queue = [[root, symbol]]
  for (let i = 0; i < queue.length; i++) {
    const [provider, selected] = queue[i]
    if (!seen.has(provider)) seen.set(provider, new Set())
    const visited = seen.get(provider)
    if (visited.has(null) || visited.has(selected)) continue
    visited.add(selected)
    if (!incoming.has(provider)) incoming.set(provider, new Set())
    for (const edge of index.incoming.get(provider) || []) {
      if (selected && edge.type === 'imports' && edge.names.length && !edge.names.includes(selected)) continue
      if (selected && edge.type === 'contract' && edge.names.length && !edge.names.includes(selected)) continue
      incoming.get(provider).add(edge)
      if (edge.from === root) continue
      if (selected && edge.reexports) {
        for (const [input, output] of edge.reexports) if (input === selected) queue.push([edge.from, output])
      } else queue.push([edge.from, edge.wildcard ? selected : null])
    }
  }
  return { incoming, outgoing: index.outgoing }
}
export function impact(graph, roots, options = {}) {
  const keys = distinct(roots)
  ensure(keys.length > 0, 'INVALID_INPUT', '至少指定一个起点')
  for (const k of keys) ensure(Object.hasOwn(graph.nodes, k), 'UNKNOWN_PATH', '未登记的起点 ' + k)
  ensure(!options.symbol || keys.length === 1, 'INVALID_INPUT', '按符号查找需要一个明确的定义文件')
  const all = indexEdges(graph)
  const index = options.symbol ? restrictSymbol(all, keys[0], options.symbol) : all
  const { downstream, incomplete } = track(index, keys, options)
  const upstream = keys.flatMap((k) =>
    (index.outgoing.get(k) || []).map((e) => ({
      path: e.to,
      from: k,
      line: e.line,
      type: e.type,
      reason: e.reason,
      hard: strength(e),
    }))
  )
  const trace = options.target ? traceImpact(index, keys, options.target, options) : undefined
  return {
    roots: keys,
    reading_order: options.priority ? readingOrder(graph, index, keys, downstream) : undefined,
    downstream,
    upstream,
    trace,
    symbol: options.symbol || null,
    scope: options.symbol ? 'named_binding' : 'file',
    tests: downstream.filter((r) => graph.nodes[r.path]?.test && r.hard).map((r) => r.path),
    coverage: graph.gaps,
    incomplete,
    snapshot_id: graph.snapshot_id,
  }
}

function graphDiff(a, b) {
  const encode = (e) =>
    JSON.stringify([e.from, e.to, e.type, e.provenance, e.names || [], e.reason, e.reexports, e.wildcard])
  const left = new Set(a.edges.map(encode)),
    right = new Set(b.edges.map(encode))
  const added = b.edges.filter((e) => !left.has(encode(e)))
  const removed = a.edges.filter((e) => !right.has(encode(e)))
  return { added, removed }
}
export function changes(before, after, options = {}) {
  const initial = []
  const listTruncated = after.gaps.some((x) => x.kind === 'max_files')
  const obscured = after.gaps.filter((x) =>
    [
      'depth',
      'unreadable_directory',
      'link_or_special',
      'hardlink',
      'unreadable_or_unstable',
      'size_limit',
    ].includes(x.kind)
  )
  const unavailable = (rel) =>
    obscured.some((x) => x.path === '.' || x.path === rel || rel.startsWith(x.path.replace(/\/$/, '') + '/'))
  for (const rel of new Set([...Object.keys(before.nodes), ...Object.keys(after.nodes)])) {
    const a = Object.hasOwn(before.nodes, rel) ? before.nodes[rel] : null,
      b = Object.hasOwn(after.nodes, rel) ? after.nodes[rel] : null
    if (a && b && a.hash === b.hash && a.scope === b.scope && a.mode === b.mode) continue
    initial.push({
      path: rel,
      type:
        (!b && listTruncated) || unavailable(rel) ? 'unobserved' : !a ? 'added' : !b ? 'deleted' : 'modified',
      before: a?.hash || null,
      after: b?.hash || null,
      scope: (b || a).scope,
    })
  }
  if (before.git && after.git) {
    for (const layer of ['index', 'head']) {
      const map = (rows) =>
        new Map(rows.map(([rel, mode, hash, stage]) => [rel, [mode, hash, stage].join(':')]))
      const left = map(before.git[layer]),
        right = map(after.git[layer])
      for (const rel of new Set([...left.keys(), ...right.keys()])) {
        if (left.get(rel) === right.get(rel)) continue
        initial.push({
          path: rel,
          type: !left.has(rel) ? 'added' : !right.has(rel) ? 'deleted' : 'modified',
          layer,
          before: left.get(rel) || null,
          after: right.get(rel) || null,
          scope: 'git',
        })
      }
    }
    if (before.git.branch !== after.git.branch || before.git.commit !== after.git.commit) {
      initial.push({
        path: '@git',
        layer: 'ref',
        type: 'modified',
        scope: 'git',
        before: digest([before.git.branch, before.git.commit]),
        after: digest([after.git.branch, after.git.commit]),
      })
    }
  }
  const edge_delta = graphDiff(before, after)
  const rebinding = distinct([...edge_delta.added, ...edge_delta.removed].filter(strength).map((e) => e.from))
  const roots = distinct([...initial.map((x) => x.path), ...rebinding])
  const results = new Map()
  function add(rel, cause) {
    let a = results.get(rel)
    if (!a) {
      a = { path: rel, hard: false, distance: Infinity, causes: [], roots: [] }
      results.set(rel, a)
    }
    a.causes.push(cause)
    if (!a.roots.includes(cause.root)) a.roots.push(cause.root)
    if ((cause.hard && !a.hard) || (a.hard === cause.hard && a.distance > cause.distance)) {
      a.hard = cause.hard
      a.distance = cause.distance
      a.via = cause.via
    }
  }
  for (const x of initial)
    add(x.path, {
      root: x.path,
      via: x.type,
      type: x.type,
      hard: true,
      distance: 0,
      layer: x.layer || 'working',
    })
  for (const p of rebinding) add(p, { root: p, via: 'resolution', type: 'binding', hard: true, distance: 0 })
  let incomplete = false
  for (const [version, graph] of [
    ['before', before],
    ['after', after],
  ]) {
    const r = track(indexEdges(graph), roots, { includeRoots: true, version, budget: options.budget })
    incomplete ||= r.incomplete
    for (const row of r.downstream) for (const cause of row.causes) add(row.path, cause)
  }
  return { initial, roots, edge_delta, affected: [...results.values()].sort(byDistance), incomplete }
}

export function locate(graph, query) {
  const raw = query.toLowerCase().trim()
  const words = distinct(raw.split(/[\s,;/\\._\-，。]+/).filter((w) => w.length > 1)).slice(0, 12)
  const score = (s) => {
    const t = s.toLowerCase()
    return t === raw ? 100 : t.includes(raw) ? 60 : words.reduce((n, w) => n + Number(t.includes(w)) * 5, 0)
  }
  const out = []
  for (const s of graph.symbols) {
    const value = score(s.name)
    if (value) out.push({ ...s, score: value + (s.type === 'call' ? 0 : 15) })
  }
  for (const p of Object.keys(graph.nodes)) {
    const value = Math.max(score(p), score(path.posix.basename(p)))
    if (value) out.push({ path: p, line: 1, type: 'file', score: value })
  }
  for (const d of graph.docs) {
    const value = score(d.title + ' ' + d.purpose)
    if (value) out.push({ ...d, line: 1, type: 'doc', score: value })
  }
  return out.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line)
}
