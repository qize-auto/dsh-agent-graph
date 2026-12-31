'use strict'
const data = JSON.parse(document.getElementById('data').textContent)
const screen = document.getElementById('screen')
const label = {
  block: '有阻断项',
  pass: '范围内通过',
  warn: '有提醒',
  unknown: '待核实',
  confirmed: '已确认',
  partial: '部分可核',
  inferred: '推断',
  open: '待检查',
  reopened: '重新检查',
  pending_review: '待复核',
  blocked: '受阻',
  active: '执行中',
  done: '已结束',
  paused: '已暂停',
  assigned: '待领取',
  cancelled: '已取消',
}
const reason = {
  FAILED_TEST_CASE: '仍有未通过的签名测试项',
  APPROVED_BOUNDARY: '部分缺口已按独立范围签认，保留全局未知',
  WORK_IN_FLIGHT: '有在途的验证作业',
  OPEN_SUBTASK: '下级任务尚未完成',
  BACKPRESSURE: '见证服务积压达到上限',
  INTEGRITY: '历史记录核验异常',
  UNRECORDED_CHANGE: '当前工程存在未登记的修改',
  PENDING_IMPACT: '仍有必要影响未检查',
  OPEN_RISK: '存在需要处理的问题',
  EFFECT_UNKNOWN: '操作结果待核',
  REVIEW_REQUIRED: '独立复核尚未完成',
  SCOPE_INCOMPLETE: '部分依赖或文件未能核实',
  NOT_ENROLLED: '仅在内存检查，项目尚未登记',
  CONTRACT_MISMATCH: '接口不兼容',
  CONTRACT_UNKNOWN: '缺少接口依据',
  BROKEN_CONTRACT: '声明的契约或导出缺失',
  INDEPENDENT_RETENTION_REQUIRED: '需要独立保留证明',
  FAILED_CHECK: '存在未复测的失败',
  PENDING_REPLAY: '影响传播尚未完成',
  OSCILLATION: '检测到重复往返修改',
  BLOCKED_BY_TASK: '前置任务未完成',
  HISTORICAL_UNREVIEWED: '存在待核的历史项',
}
const claims = {
  inspect_recovery: '核对历史恢复时点差异',
  inspect: '复核关联影响',
  confirm_removal: '确认删除和数据去向',
  inspect_index: '核对暂存内容',
  inspect_head: '核对提交版本',
  inspect_ref: '核对分支',
  scope_exception: '核查越界归属',
}
const relations = {
  imports: '导入',
  package_init: '包初始化',
  fixture: '测试夹具',
  test_reference: '测试引用',
  mention: '文档引用',
  contract: '契约',
  resource: '资源',
  resolution: '路径解析',
  route: '路由',
  include: '头文件',
  relative: '相对引用',
  namespace: '命名空间',
}
const names = {
  open: '项目登记',
  handoff: '任务交接',
  task: '任务',
  claim: '资源领取',
  checkpoint: '检查点',
  evidence: '验证依据',
  review: '复核',
  risk: '风险',
  changes: '实际差异',
  recover: '恢复',
  audit: '核查',
  plan: '计划',
  seal: '见证',
  change: '隔离候选',
  team: '团队',
  assign: '分工',
  integrate: '组合预演',
}
const blindSpotLabel = {
  dynamic_import: '动态导入',
  runtime_reflection: '动态反射/执行',
  async_messaging: '异步事件/广播',
  sql_schema: 'SQL 表结构 DDL',
}
const tabs = ['接手概览', '影响路径', '核查队列', '工程全景', '历史记录']
const nav = document.getElementById('nav')
const available = new Set(data.paths)
const hubSet = new Set(data.hubs || [])
const blindByPath = new Map()
for (const spot of data.runtime_blind_spots || []) {
  if (!blindByPath.has(spot.path)) blindByPath.set(spot.path, [])
  blindByPath.get(spot.path).push(spot)
}
let pendingQueueScope = null
const focusStopwords = new Set([
  'app', 'src', 'api', 'backend', 'frontend', 'components', 'core', 'main', 'index', 'routes', 'route',
  'router', 'utils', 'util', 'common', 'shared', 'lib', 'service', 'services', 'model', 'models',
  'schema', 'schemas', 'type', 'types', 'view', 'views', 'page', 'pages', 'hook', 'hooks', 'store',
  'client', 'server', 'logic', 'repo', 'helper', 'helpers', 'config', 'handler', 'handlers',
  'controller', 'controllers',
])
function focusTokensFor(rootPath) {
  const split = (s) =>
    s.split(/[/_.\-]+/).map((w) => w.toLowerCase()).filter((w) => w.length >= 3 && !focusStopwords.has(w))
  const parts = String(rootPath || '').replace(/\.[^.]+$/, '').split('/')
  const stem = split(parts.at(-1) || '')
  return stem.length ? stem : parts.length > 1 ? split(parts.at(-2) || '') : []
}
function filterFocused(rootPath, rows) {
  const tokens = focusTokensFor(rootPath)
  const hitToken = (p) => tokens.some((tok) => p.toLowerCase().includes(tok))
  const out = []
  for (const x of rows) {
    if (x.dist === 1) out.push({ ...x, tier: '直连' })
    else if (x.kind === 'route' || x.kind === 'contract') out.push({ ...x, tier: '跨端/契约' })
    else if (hitToken(x.name) && x.dist <= 3) out.push({ ...x, tier: '同域匹配' })
    else if (x.dist === 2 && !hubSet.has(x.parent)) out.push({ ...x, tier: '2跳非Hub' })
  }
  return out
}
function addNodeBadges(container, pathName) {
  if (hubSet.has(pathName)) text(container, 'span', 'Hub', 'tag hub')
  const spots = blindByPath.get(pathName)
  if (spots?.length) {
    const tip = spots.map((s) => (blindSpotLabel[s.kind] || s.kind) + (s.line ? ':' + s.line : '')).join(' / ')
    const el = text(container, 'span', '盲区 ' + spots.length, 'tag blind')
    el.title = tip
  }
}
const downstream = new Map(),
  upstream = new Map()
for (const [p, q, hard, line, kind] of data.edges) {
  for (const [map, src, dst] of [
    [downstream, p, q],
    [upstream, q, p],
  ]) {
    if (!map.has(src)) map.set(src, [])
    map.get(src).push({ name: dst, hard, line, kind })
  }
}
const byFanout = [...downstream.keys()].sort((a, b) => downstream.get(b).length - downstream.get(a).length)
const roots = [...new Set(data.queue.flatMap((x) => x.roots).filter((p) => available.has(p)))]
let start = roots[0] || byFanout[0] || data.paths[0]
let longest = -1
for (const candidate of roots.slice(0, 8)) {
  const length = walk(candidate, false, false).at(-1)?.dist || 0
  if (length > longest) {
    start = candidate
    longest = length
  }
}
const queueRank = (x) =>
  x.hard ? (x.object === '@task' ? 0 : x.object === start ? 1 : x.roots.includes(start) ? 2 : 3) : 4
data.queue.sort(
  (a, b) => queueRank(a) - queueRank(b) || a.object.localeCompare(b.object, 'zh-CN', { numeric: true })
)
const title = (p) => (p === '@task' ? '任务验收' : p === '@git' ? '版本指针' : p)
const date = (raw) => new Date(raw).toLocaleString('zh-CN', { hour12: false })
const text = (parent, tag, content, cls) => {
  const element = document.createElement(tag)
  if (content !== undefined) element.textContent = content
  if (cls) element.className = cls
  parent.append(element)
  return element
}
const box = (el, c) => text(el, 'div', undefined, c)
function button(el, content, onClick, cls = 'link') {
  const b = text(el, 'button', content, cls)
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}
function pathButton(el, p) {
  if (available.has(p))
    return button(
      el,
      p,
      () => {
        start = p
        show(1)
      },
      'path'
    )
  return text(el, 'span', title(p), 'path')
}
function pill(el, name, cls = 'tag') {
  return text(el, 'span', label[name] || name, cls + ' ' + name)
}
function heading(main, sub, withStatus = false) {
  const row = box(screen, 'tagline'),
    left = box(row)
  text(left, 'h1', main)
  text(left, 'p', sub, 'subtitle')
  if (withStatus) pill(row, data.gate.status, 'label')
}
function panel(el, title, tab) {
  const p = box(el, 'panel'),
    row = box(p, 'row')
  text(row, 'h2', title)
  if (tab !== undefined) button(row, '查看全部 →', () => show(tab))
  return p
}
function list(el, heading, items) {
  if (!items?.length) return
  text(el, 'h3', heading, 'subheading')
  const group = box(el, 'stack')
  for (const item of items) text(group, 'span', '•  ' + item)
}
function pageList(el, items, render, size = 16, group = false) {
  let page = 0
  const display = () => {
    el.replaceChildren()
    if (items.length === 0) {
      text(el, 'p', '当前没有匹配项', 'empty')
      return
    }
    const chunk = items.slice(page * size, (page + 1) * size)
    if (group) render(el, chunk)
    else for (const item of chunk) render(el, item)
    if (items.length > size) {
      const pager = box(el, 'pager')
      const prev = button(
        pager,
        '上一页',
        () => {
          page--
          display()
        },
        'page'
      )
      prev.disabled = page === 0
      text(pager, 'span', page + 1 + ' / ' + Math.ceil(items.length / size) + ' 页，共 ' + items.length + ' 项')
      const next = button(
        pager,
        '下一页',
        () => {
          page++
          display()
        },
        'page'
      )
      next.disabled = (page + 1) * size >= items.length
    }
  }
  display()
}
function select(el, labels, aria) {
  const s = text(el, 'select')
  s.setAttribute('aria-label', aria)
  for (const [i, v] of labels.entries()) text(s, 'option', v).value = i
  return s
}
function filter(el, placeholder) {
  const input = text(el, 'input')
  input.type = 'search'
  input.placeholder = placeholder
  input.setAttribute('aria-label', placeholder)
  return input
}
function walk(from, up = false, hints = true) {
  const edges = up ? upstream : downstream
  const rows = []
  const hardVisited = new Set()
  for (const strong of hints ? [true, false] : [true]) {
    const seen = new Set([from])
    const queue = [{ name: from, dist: 0 }]
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i]
      for (const edge of edges.get(cur.name) || []) {
        if (seen.has(edge.name) || (strong && !edge.hard)) continue
        seen.add(edge.name)
        const row = { ...edge, dist: cur.dist + 1, parent: cur.name, strong, prior: cur }
        queue.push(row)
        if (!hardVisited.has(row.name)) rows.push(row)
        if (strong) hardVisited.add(row.name)
      }
    }
  }
  return rows
}
function draw(el, nodes) {
  const flow = box(el, 'flow')
  for (const n of nodes) {
    const part = box(flow, n.strong === false ? 'node weak' : 'node')
    text(part, 'span', n.dist, 'dot')
    pathButton(part, n.name)
    text(
      part,
      'p',
      n.dist === 0
        ? '起点'
        : (n.strong ? '确定关系' : '候选关系') +
            ' · ' +
            (relations[n.kind] || n.kind) +
            ' · 第 ' +
            n.line +
            ' 行',
      'fine'
    )
  }
}
function chain(node) {
  const arr = []
  for (let n = node; n; n = n.prior) arr.push(n)
  return arr.reverse()
}
function rowTask(el, x) {
  const item = box(el, 'item'),
    row = box(item, 'row')
  pathButton(row, x.object)
  text(row, 'span', x.hard ? label[x.state] || '待核查' : '提示', 'tag ' + (x.hard ? 'hard' : 'inferred'))
  text(item, 'p', claims[x.claim] || x.claim)
  text(
    item,
    'div',
    '第 ' +
      x.generation +
      ' 轮 · ' +
      x.remaining +
      ' 个待核原因 · ' +
      x.roots.slice(0, 3).map(title).join('、'),
    'fine'
  )
}
function overview() {
  const t = data.task,
    g = data.gate
  heading(
    t?.goal || data.title,
    (t ? '持有人 ' + (t.owner || '待领取') + '　·　' + (label[t.status] || t.status) : data.project.purpose) +
      '　·　全局' +
      label[g.global],
    true
  )
  const stats = box(screen, 'metrics')
  const metricItems = [
    ['项目文件', data.inventory.total],
    ['依赖关系', data.edges.length],
    ['必要检查', g.counts.required],
    ['覆盖缺口', data.gaps.length],
  ]
  if (data.roi) {
    metricItems.push(
      ['跨端路由/契约', data.roi.cross_lang_contracts],
      ['硬拦截次数', data.roi.rejections_blocked],
      ['已核实证据', data.roi.verified_evidence],
      ['自动重开次数', data.roi.reopened_obligations],
      ['运行时盲区文件', data.roi.runtime_blind_spot_files ?? 0]
    )
  }
  for (const [key, num] of metricItems) {
    const c = box(stats, 'metric')
    text(c, 'span', key)
    text(c, 'strong', num.toLocaleString(), num && key === '必要检查' ? 'pending' : '')
  }
  const grid = box(screen, 'grid'),
    left = box(grid),
    right = box(grid)
  const p = panel(left, t ? '交接与下一步' : '项目概览', 3)
  if (t) {
    text(p, 'p', data.project.purpose, 'subtitle')
    const next = box(p, 'next')
    text(next, 'h3', '下一步')
    text(next, 'p', t.next)
    list(p, '验收条件', t.criteria)
    list(p, '工作边界', t.constraints)
    list(p, '已做决定', t.decisions)
    list(p, '失败尝试', t.failures)
    list(p, '进度记录', t.notes)
  } else {
    text(p, 'p', data.project.architecture, 'subtitle')
    list(
      p,
      '可见任务',
      data.tasks.map((x) => x.goal + ' · ' + (x.owner || '待领取') + (x.expired ? '（租约已过期）' : ''))
    )
    list(p, '入口与依赖', data.project.chains)
  }
  const impact = panel(left, '影响路径', 1)
  if (start) {
    const rows = walk(start),
      tip = rows.filter((x) => x.strong).at(-1) || rows.at(-1)
    const steps = tip ? chain(tip) : [{ name: start, dist: 0 }]
    text(
      impact,
      'p',
      '从 ' + start + ' 出发，关联 ' + rows.length + ' 个文件，示例路径 ' + (steps.length - 1) + ' 层。',
      'subtitle'
    )
    draw(impact, steps.slice(0, 7))
    if (steps.length > 7) button(impact, '继续查看剩余 ' + (steps.length - 7) + ' 层 →', () => show(1))
  } else text(impact, 'p', '当前没有可见文件。', 'empty')
  const q = panel(right, '核查队列', 2)
  for (const why of g.reasons) text(q, 'p', reason[why] || why, 'statusline')
  for (const row of data.queue
    .slice()
    .sort((a, b) => Number(b.hard) - Number(a.hard))
    .slice(0, 5))
    rowTask(q, row)
  if (!data.queue.length) text(q, 'p', '没有已登记的未结义务。', 'empty')
  if (data.queue.length > 5) button(q, '另有 ' + (data.queue.length - 5) + ' 项 →', () => show(2))
  const recent = panel(right, '最近记录', 4)
  for (const entry of data.history.slice(0, 3)) logRow(recent, entry, true)
  if (!data.history.length) text(recent, 'p', '暂无已登记的事件。', 'empty')
}
function explore() {
  heading('影响路径', '输入工程内的文件路径，检查它的下游消费者或上游依赖。每次展开仍以导出时的快照为准。')
  const controls = panel(screen, '选择起点')
  const bar = box(controls, 'tools')
  const query = filter(bar, '搜索文件路径')
  query.value = start || ''
  const datalist = text(bar, 'datalist')
  datalist.id = 'paths'
  query.setAttribute('list', 'paths')
  const suggest = () => {
    datalist.replaceChildren()
    let n = 0
    for (const p of data.paths)
      if (p.toLowerCase().includes(query.value.toLowerCase())) {
        text(datalist, 'option').value = p
        if (++n >= 30) break
      }
  }
  query.addEventListener('input', suggest)
  const direction = select(bar, ['下游消费者', '上游依赖'], '方向')
  const scope = select(bar, ['含候选关系', '仅确定关系', '高置信聚焦（Hub剪枝）'], '关系')
  const submit = button(bar, '分析路径', () => update(), 'action')
  const note = text(controls, 'p', '', 'subtitle')
  const blindNote = box(controls)
  const area = box(controls)
  function update() {
    area.replaceChildren()
    blindNote.replaceChildren()
    if (!available.has(query.value)) {
      note.textContent = '请选择清单中存在的文件。'
      return
    }
    start = query.value
    const up = direction.value === '1'
    const isFocus = scope.value === '2' && !up
    const rawResults = walk(start, up, scope.value !== '1')
    const results = isFocus ? filterFocused(start, rawResults) : rawResults
    let deepest = 0
    const tests = new Set(data.tests)
    for (const x of results) deepest = Math.max(deepest, x.dist)
    const relatedBlind = [start, ...results.map((x) => x.name)].filter((p) => blindByPath.has(p))
    const cutPct =
      isFocus && rawResults.length
        ? '（已剪枝 ' + (((rawResults.length - results.length) / rawResults.length) * 100).toFixed(1) + '%）'
        : ''
    note.textContent =
      (isFocus ? '聚焦 ' + results.length + ' / ' + rawResults.length + ' 个文件' + cutPct : results.length + ' 个关联文件') +
      ' · 最远 ' +
      deepest +
      ' 层 · ' +
      results.filter((x) => tests.has(x.name)).length +
      ' 个测试候选 · ' +
      relatedBlind.length +
      ' 个含运行时盲区'
    if (relatedBlind.length) {
      const strip = box(blindNote, 'blind-banner')
      text(
        strip,
        'span',
        '当前影响链路包含 ' + relatedBlind.length + ' 个运行时盲区文件（动态导入/反射/异步消息/SQL DDL），静态图无法穷尽，请结合运行测试核验。'
      )
      button(
        strip,
        '查看盲区明细 →',
        () => {
          pendingQueueScope = '5'
          show(2)
        },
        'link'
      )
    }
    if (!results.length) {
      text(area, 'p', '当前所选范围中没有已知关系。', 'empty')
      return
    }
    const grid = box(area, 'grid'),
      left = box(grid),
      right = box(grid)
    function route(x) {
      right.replaceChildren()
      text(right, 'h3', '路径明细 · ' + x.dist + ' 层', 'subheading')
      const rows = chain(x)
      pageList(box(right), rows, draw, 12, true)
    }
    pageList(
      left,
      results,
      (el, x) => {
        const item = box(el, 'item'),
          row = box(item, 'row')
        button(row, x.name, () => route(x), 'path')
        const badges = box(row, 'badges')
        if (x.tier) text(badges, 'span', x.tier, 'tag confirmed')
        addNodeBadges(badges, x.name)
        text(badges, 'span', x.dist + ' 层', 'tag ' + (x.strong ? 'confirmed' : 'inferred'))
        text(
          item,
          'p',
          (x.strong ? '确定' : '候选') +
            ' · ' +
            (relations[x.kind] || x.kind) +
            ' · ' +
            (up ? x.parent : x.name) +
            ' 第 ' +
            x.line +
            ' 行',
          'fine'
        )
      },
      12
    )
    route(results.filter((x) => x.strong).at(-1) || results.at(-1))
  }
  query.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit.click()
  })
  scope.onchange = direction.onchange = update
  suggest()
  update()
}
function queue() {
  heading('核查队列', '必要检查、推断提示、覆盖缺口与运行时盲区分别列出。提示与盲区由人结合运行测试核验。', true)
  const p = panel(screen, '当前待办')
  const bar = box(p, 'tools')
  const scope = select(bar, ['全部待办', '必要检查', '推断提示', '覆盖缺口', '问题与风险', '运行时盲区'], '类别')
  if (pendingQueueScope) {
    scope.value = pendingQueueScope
    pendingQueueScope = null
  }
  const q = filter(bar, '筛选文件、原因、风险或盲区')
  const summary = text(p, 'div', '', 'subtitle')
  const list = box(p)
  const render = () => {
    let rows = data.queue
    let row = rowTask
    if (scope.value === '1') rows = rows.filter((x) => x.hard)
    if (scope.value === '2') rows = rows.filter((x) => !x.hard)
    if (scope.value === '3') {
      rows = data.gaps
      row = (el, x) => {
        const item = box(el, 'item')
        pathButton(item, x.path)
        text(item, 'p', x.kind + (x.line ? ' · 第 ' + x.line + ' 行' : ''))
      }
    }
    if (scope.value === '4') {
      rows = data.gate.risks
      row = (el, x) => {
        const item = box(el, 'item')
        text(item, 'h3', x.title)
        text(item, 'p', x.severity + ' · ' + x.owner)
      }
    }
    if (scope.value === '5') {
      rows = data.runtime_blind_spots || []
      row = (el, x) => {
        const item = box(el, 'item'),
          r = box(item, 'row')
        pathButton(r, x.path)
        text(r, 'span', blindSpotLabel[x.kind] || x.kind, 'tag inferred')
        text(item, 'p', x.advice || '')
        text(
          item,
          'div',
          (x.match || x.kind) + (x.line ? ' · 第 ' + x.line + ' 行' : ''),
          'fine'
        )
      }
    }
    if (q.value)
      rows = rows.filter((x) =>
        (JSON.stringify(x) + (claims[x.claim] || '') + (blindSpotLabel[x.kind] || ''))
          .toLowerCase()
          .includes(q.value.toLowerCase())
      )
    summary.textContent = '共 ' + rows.length + ' 项'
    pageList(list, rows, row)
  }
  scope.onchange = q.oninput = render
  render()
}
function chapters() {
  heading('工程全景', '从用途、架构到运行边界，按来源核查 13 个主题。')
  const p = panel(screen, '项目知识')
  p.classList.add('chapters')
  const sources = new Map(data.sources.map((x) => [x.id, x]))
  for (const chapter of data.project.chapters) {
    const it = box(p, 'item'),
      row = box(it, 'row')
    text(row, 'h3', chapter.topic)
    pill(row, chapter.state)
    text(it, 'p', chapter.summary)
    const refs = chapter.source_ids.map((x) => sources.get(x)?.locator).filter(Boolean)
    if (refs.length)
      text(
        it,
        'div',
        '依据　' + refs.map((x) => (x.startsWith('inventory:') ? '工程清单' : x)).join(' · '),
        'fine'
      )
  }
}
function logRow(el, x, compact = false) {
  const it = box(el, 'item log')
  text(it, 'strong', '#' + x.seq)
  const body = box(it)
  text(body, 'h3', (names[x.tool] || x.tool) + ' · ' + x.by)
  if (x.reason) text(body, 'p', x.reason)
  text(body, 'div', date(x.at) + (x.action ? ' · ' + x.action : ''), 'fine')
  if (!compact) text(body, 'div', x.op + ' · ' + x.hash.slice(0, 16), 'fine')
}
function history() {
  heading('历史记录', '按事件编号倒序展示最近 200 条记录。完整原件和更正链可按操作号查询。')
  const grid = box(screen, 'grid'),
    p = panel(grid, '项目事件')
  const q = filter(box(p, 'tools'), '搜索执行者、原因或操作号'),
    list = box(p)
  const render = () =>
    pageList(
      list,
      data.history.filter((x) =>
        (JSON.stringify(x) + (names[x.tool] || '')).toLowerCase().includes(q.value.toLowerCase())
      ),
      logRow
    )
  q.oninput = render
  render()
  const cp = panel(box(grid), '恢复清单')
  pageList(
    box(cp),
    data.checkpoints.slice().reverse(),
    (el, x) => {
      const it = box(el, 'item')
      text(it, 'h3', x.reason)
      text(it, 'p', date(x.at) + ' · ' + x.files + ' 个文件')
      text(it, 'div', '排除 ' + x.excluded + ' 项，缺口 ' + x.gaps + ' 项', 'fine')
      text(it, 'div', x.id, 'fine')
    },
    10
  )
}
function show(i) {
  for (const [k, el] of [...nav.children].entries()) {
    if (k === i) el.setAttribute('aria-current', 'page')
    else el.removeAttribute('aria-current')
  }
  screen.replaceChildren()
  ;[overview, explore, queue, chapters, history][i]()
  window.scrollTo({ top: 0 })
}
document.getElementById('project').textContent = data.title
document.getElementById('timestamp').textContent = '导出于 ' + date(data.exported_at)
document.getElementById('snapshot').textContent =
  '快照 ' + data.snapshot_id.slice(0, 16) + '　·　事件 #' + data.seq
document.title = data.title + ' · 知变'
tabs.forEach((name, i) => button(nav, name, () => show(i), 'tab'))
show(0)
