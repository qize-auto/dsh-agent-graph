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
    const testFile = isTest(f.rel)
    const runtimeSignals = []
    if (f.scope === 'text' && !testFile && f.size <= 1_048_576 && /\.(?:py|[cm]?[jt]sx?)$/i.test(f.rel)) {
      if (/\b(?:importlib\.import_module|__import__|getattr\s*\(|exec\s*\(|eval\s*\()/.test(f.content))
        runtimeSignals.push('runtime_reflection')
      if (/\b(?:WebSocket|broadcast|redis\.publish|KafkaProducer|celery|pika\.)/i.test(f.content))
        runtimeSignals.push('async_messaging')
      if (/\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i.test(f.content))
        runtimeSignals.push('sql_schema')
    }
    nodes[f.rel] = {
      path: f.rel,
      hash: f.hash,
      scope: f.scope,
      mode: f.mode,
      size: f.size,
      test: testFile,
      ...(runtimeSignals.length ? { runtime_signals: runtimeSignals } : {}),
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
      if (selected && edge.type === 'contract' && edge.names.length && !edge.names.includes(selected))
        continue
      incoming.get(provider).add(edge)
      if (edge.from === root) continue
      if (selected && edge.reexports) {
        for (const [input, output] of edge.reexports) if (input === selected) queue.push([edge.from, output])
      } else queue.push([edge.from, edge.wildcard ? selected : null])
    }
  }
  return { incoming, outgoing: index.outgoing }
}
function detectRuntimeBlindSpots(graph, paths) {
  const adviceByKind = {
    dynamic_import: '包含动态导入，需通过运行时测试核验目标模块',
    runtime_reflection: '包含动态反射/动态执行（getattr/importlib/eval），静态依赖图无法穷尽调用目标',
    async_messaging: '包含异步事件/消息总线/WebSocket 广播，需联调测试核验消费端协议',
    sql_schema: '包含 SQL 表结构 DDL，需结合数据库迁移与读写回归核验',
  }
  const spots = []
  const dynamicFiles = new Set((graph.gaps || []).filter((g) => g.kind === 'dynamic').map((g) => g.path))
  for (const p of paths) {
    if (dynamicFiles.has(p)) {
      spots.push({ path: p, kind: 'dynamic_import', advice: adviceByKind.dynamic_import })
    }
    for (const sig of graph.nodes[p]?.runtime_signals || []) {
      spots.push({ path: p, kind: sig, advice: adviceByKind[sig] || '需运行时核验' })
    }
  }
  return spots
}
function focusDownstream(graph, index, roots, downstream) {
  const rootSet = new Set(roots)
  const rootTokens = new Set(
    roots.flatMap((r) =>
      r
        .replace(/\.[^.]+$/, '')
        .split(/[/_.\-]+/)
        .map((w) => w.toLowerCase())
        .filter((w) => w.length >= 3 && !['app', 'src', 'api', 'backend', 'frontend', 'components', 'practical', 'chanlun', 'core', 'main', 'index', 'routes'].includes(w))
    )
  )
  const hubs = new Set()
  for (const p of Object.keys(graph.nodes)) {
    if (rootSet.has(p)) continue
    const inc = (index.incoming.get(p) || []).length
    const out = (index.outgoing.get(p) || []).length
    if ((inc >= 8 && out >= 8) || inc + out >= 22) hubs.add(p)
  }
  const routeConsumers = new Set(
    downstream
      .filter((d) => d.causes.some((c) => c.type === 'route' || c.type === 'contract'))
      .map((d) => d.path)
  )
  const tokenMatch = (p) => {
    const lower = p.toLowerCase()
    for (const tok of rootTokens) if (lower.includes(tok)) return true
    return false
  }
  const focused = []
  for (const d of downstream) {
    const hasContractOrRoute = d.causes.some((c) => c.type === 'route' || c.type === 'contract')
    if (d.distance === 1) {
      focused.push({ path: d.path, distance: d.distance, hard: d.hard, tier: 'direct', via: d.via })
      continue
    }
    if (hasContractOrRoute) {
      focused.push({ path: d.path, distance: d.distance, hard: d.hard, tier: 'contract_or_route', via: d.via })
      continue
    }
    if (tokenMatch(d.path) && d.distance <= 3) {
      focused.push({ path: d.path, distance: d.distance, hard: d.hard, tier: 'domain_match', via: d.via })
      continue
    }
    if (d.distance === 2 && !hubs.has(d.via)) {
      focused.push({ path: d.path, distance: d.distance, hard: d.hard, tier: 'non_hub_2hop', via: d.via })
      continue
    }
    if (!hubs.has(d.path)) {
      const bridgeEdges = (index.outgoing.get(d.path) || []).filter((e) => routeConsumers.has(e.to))
      const matchedEdge = bridgeEdges.find((e) => (e.names || []).some((n) => tokenMatch(n)))
      if (matchedEdge) {
        focused.push({
          path: d.path,
          distance: d.distance,
          hard: d.hard,
          tier: 'route_or_type_consumer',
          via: matchedEdge.to,
        })
      }
    }
  }
  return { focused, hubs: [...hubs].sort() }
}
export function impact(graph, roots, options = {}) {
  const keys = distinct(roots)
  ensure(keys.length > 0, 'INVALID_INPUT', '至少指定一个起点')
  for (const k of keys) ensure(Object.hasOwn(graph.nodes, k), 'UNKNOWN_PATH', '未登记的起点 ' + k)
  ensure(!options.symbol || keys.length === 1, 'INVALID_INPUT', '按符号查找需要一个明确的定义文件')
  const all = indexEdges(graph)
  const index = options.symbol ? restrictSymbol(all, keys[0], options.symbol) : all
  const { downstream, incomplete } = track(index, keys, options)
  const focusPack = options.priority || options.focus ? focusDownstream(graph, index, keys, downstream) : null
  const runtime_blind_spots = detectRuntimeBlindSpots(graph, distinct([...keys, ...downstream.map((d) => d.path)]))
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
    focused: focusPack?.focused,
    hubs: focusPack?.hubs,
    runtime_blind_spots,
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
// Equal bytes are evidence for a possible move, never authority to transfer an identity or proof.
// Group by content once so mass copies of the same template cannot produce a quadratic list.
function contentTransitions(before, after, initial) {
  const groups = new Map()
  const changed = initial.filter((x) => !x.layer && x.before !== x.after && x.type !== 'unobserved')
  for (const change of changed) {
    if (!change.before || before.nodes[change.path]?.scope !== 'text') continue
    if (!groups.has(change.before)) groups.set(change.before, { origins: [], destinations: [] })
    groups.get(change.before).origins.push(change.path)
  }
  if (!groups.size) return []
  for (const change of changed) {
    const group = groups.get(change.after)
    if (group && after.nodes[change.path]?.scope === 'text') group.destinations.push(change.path)
  }
  const matches = [...groups].filter(([, group]) => group.destinations.length)
  if (!matches.length) return []
  function counts(graph) {
    const map = new Map()
    for (const node of Object.values(graph.nodes)) {
      if (node.scope === 'text' && groups.has(node.hash)) map.set(node.hash, (map.get(node.hash) || 0) + 1)
    }
    return map
  }
  function consumers(graph, paths) {
    const index = indexEdges(graph)
    return distinct(
      paths.flatMap((p) => (index.incoming.get(p) || []).filter(strength).map((e) => e.from))
    ).sort()
  }
  const left = counts(before)
  const right = counts(after)
  return matches.map(([hash, { origins, destinations }]) => {
    const ambiguous = left.get(hash) !== 1 || right.get(hash) !== 1
    const source = origins.length === 1 ? origins[0] : null
    const occupant = source && Object.hasOwn(after.nodes, source) ? after.nodes[source] : null
    return {
      kind: ambiguous ? 'ambiguous' : occupant ? 'old_name_reused' : 'possible_move',
      origins: origins.sort(),
      destinations: destinations.sort(),
      identity_confirmed: false,
      old_version: hash,
      current_version: occupant?.scope === 'text' ? occupant.hash : null,
      former_consumers: consumers(before, origins),
      new_consumers: consumers(after, destinations),
      current_consumers: consumers(after, origins),
    }
  })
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
  const slice = options.slice
  if (slice) {
    const expected = new Set(slice.roots)
    ensure(
      expected.size === roots.length && roots.every((root) => expected.has(root)),
      'INCOMPLETE_ROOT',
      '本轮起点与保存的记录不一致'
    )
  }
  const selected = slice ? slice.roots.slice(slice.start, slice.end) : roots
  const relevant = slice ? new Set(selected) : null
  const results = new Map()
  function add(rel, cause) {
    if (relevant && !relevant.has(cause.root)) return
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
    const r = track(indexEdges(graph), selected, { includeRoots: true, version, budget: options.budget })
    incomplete ||= r.incomplete
    for (const row of r.downstream) for (const cause of row.causes) add(row.path, cause)
  }
  const transitions = slice ? [] : contentTransitions(before, after, initial)
  return {
    initial,
    roots,
    edge_delta,
    transitions,
    affected: [...results.values()].sort(byDistance),
    incomplete,
  }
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
