import { distinct, safeLabel, ensure, page, projectPath } from './common.mjs'
import { indexEdges } from './analysis.mjs'

const terms = {
  日期: ['date', 'day', 'calendar'],
  时间: ['time', 'timestamp'],
  切换: ['switch', 'select', 'change'],
  刷新: ['refresh', 'reload', 'fetch'],
  图表: ['chart', 'plot', 'graph'],
  列表: ['list', 'rows', 'items'],
  数据: ['data', 'rows'],
  清空: ['clear', 'reset', 'empty'],
  空结果: ['empty', 'null', 'length', 'isempty'],
  为空: ['empty', 'null', 'length'],
  旧数据: ['stale', 'cache', 'previous', 'cached'],
  缓存: ['cache', 'memo'],
  超时: ['timeout', 'abort'],
  失败: ['error', 'fail', 'catch'],
  异常: ['error', 'exception', 'throw'],
  登录: ['login', 'signin', 'auth'],
  权限: ['role', 'permission', 'access'],
  用户: ['user', 'account'],
  订单: ['order'],
  价格: ['price', 'amount'],
  数量: ['quantity', 'count'],
  支付: ['payment', 'pay'],
  删除: ['delete', 'remove'],
  恢复: ['restore', 'recover'],
  保存: ['save', 'persist', 'write'],
  重试: ['retry', 'backoff'],
  重复: ['duplicate', 'repeat'],
  导出: ['export', 'download'],
  搜索: ['search', 'filter', 'query'],
  分页: ['page', 'cursor', 'offset'],
  请求: ['request', 'fetch', 'api'],
  配置: ['config', 'settings'],
  任务: ['task', 'job'],
  状态: ['state', 'status'],
  分支: ['branch'],
  交接: ['handoff', 'resume'],
  影响: ['impact', 'affected'],
  风险: ['risk'],
  撤销: ['revoke', 'undo'],
  验证: ['verify', 'validation', 'evidence'],
  测试: ['test', 'spec'],
  连接: ['connect', 'socket'],
}
const branch =
  /^\s*(?:if\b|else\b|elif\b|switch\b|case\b|while\b|except\b|catch\b|return\b.*\?|throw\b|raise\b|guard\b)/
const stop = new Set([
  '什么',
  '这是',
  '没有',
  '不再',
  '无法',
  '之后',
  '为什么',
  '还是',
  '一个',
  'the',
  'and',
  'for',
  'when',
  'with',
  'from',
])
function groups(query, custom) {
  const labels = new Map()
  const base = query.toLowerCase()
  const dict = { ...terms, ...custom }
  for (const [name, words] of Object.entries(dict)) {
    if (base.includes(name.toLowerCase()))
      labels.set(name, distinct([name, ...words].map((x) => x.toLowerCase())))
  }
  if (/\p{Script=Han}/u.test(base)) {
    for (const part of new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(base)) {
      const key = part.segment
      if (part.isWordLike && key.length > 1 && !stop.has(key) && !labels.has(key)) labels.set(key, [key])
    }
  }
  for (const key of base.match(/[\p{L}\d_$-]{2,}/gu) || []) {
    if (!/\p{Script=Han}/u.test(key) && !stop.has(key)) labels.set(key, [key])
  }
  for (const phrase of base.match(/\p{Script=Han}+/gu) || []) {
    if (
      phrase.length >= 2 &&
      phrase.length <= 6 &&
      !stop.has(phrase) &&
      ![...labels.keys()].some((t) => phrase.includes(t))
    )
      labels.set(phrase, [phrase])
  }
  if (!labels.size) labels.set(base, [base])
  return [...labels.entries()].slice(0, 32)
}
function details(result, file, links, graph, allSymbols) {
  const incoming = links.incoming.get(result.path) || []
  const outgoing = links.outgoing.get(result.path) || []
  const lines = file.content?.split(/\r?\n/) || []
  const at = result.line || 1
  const branches = []
  for (let i = 0; i < lines.length; i++) {
    if (branch.test(lines[i])) branches.push({ line: i + 1, excerpt: safeLabel(lines[i]) })
  }
  branches.sort((a, b) => Math.abs(a.line - at) - Math.abs(b.line - at))
  const scope = (allSymbols.get(result.path) || [])
    .filter((x) => x.line <= at && x.end >= at)
    .sort((a, b) => b.line - a.line)[0]
  return {
    ...result,
    excerpt: safeLabel(lines[at - 1]),
    definition: scope || null,
    branches: branches.slice(0, 4),
    callers: incoming
      .slice(0, 10)
      .map((e) => ({ path: e.from, line: e.line, via: e.type, provenance: e.provenance })),
    dependencies: outgoing
      .slice(0, 10)
      .map((e) => ({ path: e.to, line: e.line, via: e.type, provenance: e.provenance })),
    tests: distinct(incoming.filter((e) => graph.nodes[e.from]?.test).map((e) => e.from)).slice(0, 12),
    counts: { consumers: incoming.length, dependencies: outgoing.length, branches: branches.length },
  }
}
export function searchProject(snap, graph, state, a, options) {
  const query = a.query.toLowerCase()
  const groupsList = groups(query, options.terminology)
  const matched = new Set(),
    allSymbols = new Map(),
    files = new Map()
  const results = new Map(),
    exact = graph.nodes[query]?.path === query
  if (exact && graph.nodes[query].scope === 'text') {
    const file = snap.files.find((f) => f.rel === query)
    const item = details(
      { path: query, line: 1, score: 500, reason: 'exact_path', type: 'file', matches: [] },
      file,
      indexEdges(graph),
      graph,
      allSymbols
    )
    return { ...page([item], a.offset, a.limit), unmatched: [], ranking: 'exact_path', execution_proven: false }
  }
  for (const sym of graph.symbols) {
    if (exact && sym.path !== query) continue
    if (!allSymbols.has(sym.path)) allSymbols.set(sym.path, [])
    allSymbols.get(sym.path).push(sym)
  }
  const links = indexEdges(graph)
  const prior = new Set()
  for (const task of Object.values(state.tasks)) {
    const history = [task.goal, ...task.failures, ...task.decisions].join(' ').toLowerCase()
    if (history.includes(query)) for (const p of [...task.watch, ...task.scope]) prior.add(p)
  }
  for (const f of snap.files) {
    files.set(f.rel, f)
    if (exact && f.rel !== query) continue
    if (f.scope !== 'text') continue
    const name = f.rel.toLowerCase()
    const content = f.content.toLowerCase()
    const syms = allSymbols.get(f.rel) || []
    const fp = name === query
    let value = fp ? 500 : name.split('/').at(-1) === query ? 230 : name.includes(query) ? 70 : 0
    let line = 1,
      type = 'file',
      reason = fp ? 'exact_path' : value ? 'path' : 'terms'
    const location = content.indexOf(query)
    if (location !== -1) {
      value += 90
      line = content.slice(0, location).split('\n').length
      type = 'text'
      reason = 'text'
    }
    let score = 0
    for (const sym of syms) {
      const token = sym.name.toLowerCase()
      const rank =
        (token === query ? 160 : token.includes(query) ? 70 : 0) +
        (token.includes(query) && sym.type === 'route' ? 55 : 0)
      const points = rank && (sym.type === 'call' ? rank / 2 : rank)
      if (points > score) {
        score = points
        line = sym.line
        type = sym.type
        reason = 'symbol'
      }
    }
    value += score
    const hits = []
    for (const [word, variants] of groupsList) {
      const actual = variants.find((v) => content.includes(v) || name.includes(v))
      if (!actual) continue
      matched.add(word)
      hits.push({ word, matched: actual })
      value += 8 + (name.includes(actual) ? 3 : 0)
    }
    if (prior.has(f.rel)) value += 3
    if (!value) continue
    if (!score && location === -1 && hits.length) {
      let best = 0
      const lines = content.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const count = hits.reduce((v, h) => v + Number(lines[i].includes(h.matched)), 0)
        const gain = count * (branch.test(lines[i]) ? 3 : 2)
        if (gain > best) {
          best = gain
          line = i + 1
          type = 'text'
        }
      }
      value += best
    }
    if (hits.length >= 2) value += Math.min(35, hits.length * hits.length)
    if (!fp && /\.(md|rst|txt)$/i.test(f.rel)) value *= 0.8
    results.set(f.rel, { path: f.rel, line, type, score: Math.round(value), reason, matches: hits })
  }
  // A caller with UI labels can lead to an implementation without those labels. Expand only one hop as a hint.
  const ranked = (x, y) => y.score - x.score || x.path.localeCompare(y.path)
  if (!exact)
    for (const row of [...results.values()].sort(ranked).slice(0, 8)) {
      for (const edge of links.outgoing.get(row.path) || []) {
        const file = files.get(edge.to)
        if (file?.scope !== 'text') continue
        const existing = results.get(edge.to)
        const extra = edge.provenance === 'inferred' ? 1 : 4
        if (existing) existing.score += extra
        else
          results.set(edge.to, {
            path: edge.to,
            line: 1,
            type: 'dependency',
            score: extra,
            reason: 'from ' + row.path,
            matches: [],
          })
      }
    }
  const p = page([...results.values()].sort(ranked), a.offset, a.limit)
  return {
    ...p,
    items: p.items.map((item) => details(item, files.get(item.path), links, graph, allSymbols)),
    unmatched: groupsList.map((x) => x[0]).filter((x) => !matched.has(x)),
    ranking: 'lexical_and_dependencies',
    execution_proven: false,
  }
}
export function traceImpact(index, roots, target, a) {
  const end = projectPath(target)
  function find(hardOnly) {
    const parent = new Map(roots.map((k) => [k, null]))
    const q = roots.slice()
    for (let i = 0; i < q.length; i++) {
      const current = q[i]
      if (current === end) break
      for (const e of index.incoming.get(current) || []) {
        if (parent.has(e.from) || (hardOnly && e.provenance === 'inferred')) continue
        parent.set(e.from, e)
        q.push(e.from)
      }
    }
    if (!parent.has(end)) return null
    const chain = []
    let cursor = end
    while (parent.get(cursor)) {
      const e = parent.get(cursor)
      chain.push({
        input: e.to,
        consumer: e.from,
        line: e.line,
        type: e.type,
        reason: e.reason,
        provenance: e.provenance,
      })
      cursor = e.to
    }
    return { root: cursor, target: end, hard: hardOnly, ...page(chain.reverse(), a.offset, a.limit || 100) }
  }
  const trace = find(true) || find(false)
  ensure(trace, 'NO_PATH', 'No path connects the selected start and target in this graph.')
  return trace
}
