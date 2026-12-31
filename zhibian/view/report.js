'use strict'

// Localize the report chrome only. Paths and project content keep their original spelling.
const chinese = /^zh(?:-|$)/i.test(navigator.language)
const ui = (en, zh) => chinese ? zh : en
document.documentElement.lang = ui('en', 'zh-CN')
const data = JSON.parse(document.getElementById('data').textContent)
const screen = document.getElementById('screen')
const label = {
  block: ui('Blocked', '有阻断项'),
  pass: ui('Passed in scope', '范围内通过'),
  warn: ui('Warnings', '有提醒'),
  unknown: ui('Unverified', '待核实'),
  confirmed: ui('Confirmed', '已确认'),
  partial: ui('Partial', '部分可核'),
  inferred: ui('Inferred', '推断'),
  open: ui('Open', '待检查'),
  reopened: ui('Reopened', '重新检查'),
  pending_review: ui('In review', '待复核'),
  blocked: ui('Blocked', '受阻'),
  active: ui('Active', '执行中'),
  done: ui('Complete', '已结束'),
  paused: ui('Paused', '已暂停'),
  assigned: ui('Unclaimed', '待领取'),
  cancelled: ui('Cancelled', '已取消'),
}
const reason = {
  FAILED_TEST_CASE: ui('Some signed tests have not passed', '仍有未通过的签名测试项'),
  APPROVED_BOUNDARY: ui('An independent reviewer approved a scoped exception. Global coverage is still incomplete.', '部分缺口已按独立范围签认，保留全局未知'),
  WORK_IN_FLIGHT: ui('Verification in progress', '有在途的验证作业'),
  OPEN_SUBTASK: ui('Open subtasks', '下级任务尚未完成'),
  BACKPRESSURE: ui('Witness backlog at capacity', '见证服务积压达到上限'),
  INTEGRITY: ui('History verification failed', '历史记录核验异常'),
  UNRECORDED_CHANGE: ui('Unrecorded workspace changes', '当前工程存在未登记的修改'),
  PENDING_IMPACT: ui('Required impact checks remain', '仍有必要影响未检查'),
  OPEN_RISK: ui('Unresolved risks', '存在需要处理的问题'),
  EFFECT_UNKNOWN: ui('Operation outcome unknown', '操作结果待核'),
  REVIEW_REQUIRED: ui('Independent review pending', '独立复核尚未完成'),
  SCOPE_INCOMPLETE: ui('Some files or dependencies could not be verified', '部分依赖或文件未能核实'),
  NOT_ENROLLED: ui('In-memory inspection only. Project not enrolled.', '仅在内存检查，项目尚未登记'),
  CONTRACT_MISMATCH: ui('Incompatible interface', '接口不兼容'),
  CONTRACT_UNKNOWN: ui('Insufficient contract evidence', '缺少接口依据'),
  BROKEN_CONTRACT: ui('Missing contract or export', '声明的契约或导出缺失'),
  INDEPENDENT_RETENTION_REQUIRED: ui('Independent retention evidence required', '需要独立保留证明'),
  FAILED_CHECK: ui('Failures need a retest', '存在未复测的失败'),
  PENDING_REPLAY: ui('Impact analysis incomplete', '影响传播尚未完成'),
  OSCILLATION: ui('Repeated changes detected', '检测到重复往返修改'),
  BLOCKED_BY_TASK: ui('Prerequisite task incomplete', '前置任务未完成'),
  HISTORICAL_UNREVIEWED: ui('Historical checks pending', '存在待核的历史项'),
}
const claims = {
  inspect_recovery: ui('Check recovery differences', '核对历史恢复时点差异'),
  inspect: ui('Review affected code', '复核关联影响'),
  confirm_removal: ui('Confirm deletion and data handling', '确认删除和数据去向'),
  inspect_index: ui('Check staged changes', '核对暂存内容'),
  inspect_head: ui('Check the committed version', '核对提交版本'),
  inspect_ref: ui('Check the branch', '核对分支'),
  scope_exception: ui('Identify the source of an out-of-scope change', '核查越界归属'),
}
const relations = {
  imports: ui('Import', '导入'),
  package_init: ui('Package initialization', '包初始化'),
  fixture: ui('Test fixture', '测试夹具'),
  test_reference: ui('Test reference', '测试引用'),
  mention: ui('Documentation', '文档引用'),
  contract: ui('Contract', '契约'),
  resource: ui('Resource', '资源'),
  resolution: ui('Path resolution', '路径解析'),
  route: ui('Route', '路由'),
  include: ui('Header', '头文件'),
  relative: ui('Relative reference', '相对引用'),
  namespace: ui('Namespace', '命名空间'),
}
const names = {
  open: ui('Enrollment', '项目登记'),
  handoff: ui('Handoff', '任务交接'),
  task: ui('Task', '任务'),
  claim: ui('Lease', '资源领取'),
  checkpoint: ui('Checkpoint', '检查点'),
  evidence: ui('Evidence', '验证依据'),
  review: ui('Review', '复核'),
  risk: ui('Risk', '风险'),
  changes: ui('Changes', '实际差异'),
  recover: ui('Recovery', '恢复'),
  audit: ui('Audit', '核查'),
  plan: ui('Plan', '计划'),
  seal: ui('Witness', '见证'),
  change: ui('Isolated candidate', '隔离候选'),
  team: ui('Team', '团队'),
  assign: ui('Assignment', '分工'),
  integrate: ui('Integration preview', '组合预演'),
}
const blindSpotLabel = {
  dynamic_import: ui('Dynamic import', '动态导入'),
  runtime_reflection: ui('Reflection or execution', '动态反射/执行'),
  async_messaging: ui('Async messages', '异步事件/广播'),
  sql_schema: ui('SQL schema change', 'SQL 表结构 DDL'),
}
const tabs = [ui('Overview', '接手概览'), ui('Impact paths', '影响路径'), ui('Review queue', '核查队列'), ui('Project guide', '工程全景'), ui('History', '历史记录')]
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
    if (x.dist === 1) out.push({ ...x, tier: ui('Direct', '直连') })
    else if (x.kind === 'route' || x.kind === 'contract') out.push({ ...x, tier: ui('Route or contract', '跨端/契约') })
    else if (hitToken(x.name) && x.dist <= 3) out.push({ ...x, tier: ui('Related name', '同域匹配') })
    else if (x.dist === 2 && !hubSet.has(x.parent)) out.push({ ...x, tier: ui('Two hops, no hub', '2跳非Hub') })
  }
  return out
}
function addNodeBadges(container, pathName) {
  if (hubSet.has(pathName)) text(container, 'span', 'Hub', 'tag hub')
  const spots = blindByPath.get(pathName)
  if (spots?.length) {
    const tip = spots.map((s) => (blindSpotLabel[s.kind] || s.kind) + (s.line ? ':' + s.line : '')).join(' / ')
    const el = text(container, 'span', ui('Blind spots · ', '盲区 ') + spots.length, 'tag blind')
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
  (a, b) => queueRank(a) - queueRank(b) || a.object.localeCompare(b.object, document.documentElement.lang, { numeric: true })
)
const title = (p) => (p === '@task' ? ui('Acceptance criteria', '任务验收') : p === '@git' ? ui('Git reference', '版本指针') : p)
const date = (raw) => new Date(raw).toLocaleString(document.documentElement.lang, { hour12: false })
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
  if (tab !== undefined) button(row, ui('View all →', '查看全部 →'), () => show(tab))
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
      text(el, 'p', ui('No matches', '当前没有匹配项'), 'empty')
      return
    }
    const chunk = items.slice(page * size, (page + 1) * size)
    if (group) render(el, chunk)
    else for (const item of chunk) render(el, item)
    if (items.length > size) {
      const pager = box(el, 'pager')
      const prev = button(
        pager,
        ui('Previous', '上一页'),
        () => {
          page--
          display()
        },
        'page'
      )
      prev.disabled = page === 0
      text(pager, 'span', page + 1 + ' / ' + Math.ceil(items.length / size) + ui(' · ', ' 页，共 ') + items.length + ui(' items', ' 项'))
      const next = button(
        pager,
        ui('Next', '下一页'),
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
        ? ui('Start', '起点')
        : (n.strong ? ui('Confirmed link', '确定关系') : ui('Possible link', '候选关系')) +
            ' · ' +
            (relations[n.kind] || n.kind) +
            ui(' · line ', ' · 第 ') +
            n.line +
            ui('', ' 行'),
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
  text(row, 'span', x.hard ? label[x.state] || ui('Pending', '待核查') : ui('Hint', '提示'), 'tag ' + (x.hard ? 'hard' : 'inferred'))
  text(item, 'p', claims[x.claim] || x.claim)
  text(
    item,
    'div',
    ui('Round ', '第 ') +
      x.generation +
      ui(' · ', ' 轮 · ') +
      x.remaining +
      ui(x.remaining === 1 ? ' pending cause · ' : ' pending causes · ', ' 个待核原因 · ') +
      x.roots.slice(0, 3).map(title).join(ui(', ', '、')),
    'fine'
  )
}
function overview() {
  const t = data.task,
    g = data.gate
  heading(
    t?.goal || data.title,
    (t ? ui('Owner · ', '持有人 ') + (t.owner || ui('Unclaimed', '待领取')) + ' · ' + (label[t.status] || t.status) : data.project.purpose) +
      ui(' · Global status — ', '　·　全局') +
      label[g.global],
    true
  )
  const stats = box(screen, 'metrics')
  const metricItems = [
    [ui('Project files', '项目文件'), data.inventory.total],
    [ui('Dependencies', '依赖关系'), data.edges.length],
    [ui('Required checks', '必要检查'), g.counts.required],
    [ui('Coverage gaps', '覆盖缺口'), data.gaps.length],
  ]
  if (data.roi) {
    metricItems.push(
      [ui('Routes and contracts', '跨端路由/契约'), data.roi.cross_lang_contracts],
      [ui('Blocked attempts', '硬拦截次数'), data.roi.rejections_blocked],
      [ui('Verified evidence', '已核实证据'), data.roi.verified_evidence],
      [ui('Reopened checks', '自动重开次数'), data.roi.reopened_obligations],
      [ui('Files with blind spots', '运行时盲区文件'), data.roi.runtime_blind_spot_files ?? 0]
    )
  }
  for (const [key, num] of metricItems) {
    const c = box(stats, 'metric')
    text(c, 'span', key)
    text(c, 'strong', num.toLocaleString(), num && key === ui('Required checks', '必要检查') ? 'pending' : '')
  }
  const grid = box(screen, 'grid'),
    left = box(grid),
    right = box(grid)
  const p = panel(left, t ? ui('Handoff and next steps', '交接与下一步') : ui('Project overview', '项目概览'), 3)
  if (t) {
    text(p, 'p', data.project.purpose, 'subtitle')
    const next = box(p, 'next')
    text(next, 'h3', ui('Next step', '下一步'))
    text(next, 'p', t.next)
    list(p, ui('Acceptance criteria', '验收条件'), t.criteria)
    list(p, ui('Scope', '工作边界'), t.constraints)
    list(p, ui('Decisions', '已做决定'), t.decisions)
    list(p, ui('Failed attempts', '失败尝试'), t.failures)
    list(p, ui('Progress', '进度记录'), t.notes)
  } else {
    text(p, 'p', data.project.architecture, 'subtitle')
    list(
      p,
      ui('Visible tasks', '可见任务'),
      data.tasks.map((x) => x.goal + ' · ' + (x.owner || ui('Unclaimed', '待领取')) + (x.expired ? ui(' (lease expired)', '（租约已过期）') : ''))
    )
    list(p, ui('Entry points and dependencies', '入口与依赖'), data.project.chains)
  }
  const impact = panel(left, ui('Impact paths', '影响路径'), 1)
  if (start) {
    const rows = walk(start),
      tip = rows.filter((x) => x.strong).at(-1) || rows.at(-1)
    const steps = tip ? chain(tip) : [{ name: start, dist: 0 }]
    text(
      impact,
      'p',
      ui('From ', '从 ') + start + ui(', found ', ' 出发，关联 ') + rows.length + ui(' related files. Example path length · ', ' 个文件，示例路径 ') + (steps.length - 1) + ui(' hops.', ' 层。'),
      'subtitle'
    )
    draw(impact, steps.slice(0, 7))
    if (steps.length > 7) button(impact, ui('Show the remaining ', '继续查看剩余 ') + (steps.length - 7) + ui(' hops →', ' 层 →'), () => show(1))
  } else text(impact, 'p', ui('No files are visible.', '当前没有可见文件。'), 'empty')
  const q = panel(right, ui('Review queue', '核查队列'), 2)
  for (const why of g.reasons) text(q, 'p', reason[why] || why, 'statusline')
  for (const row of data.queue
    .slice()
    .sort((a, b) => Number(b.hard) - Number(a.hard))
    .slice(0, 5))
    rowTask(q, row)
  if (!data.queue.length) text(q, 'p', ui('No outstanding checks.', '没有已登记的未结义务。'), 'empty')
  if (data.queue.length > 5) button(q, ui('View ', '另有 ') + (data.queue.length - 5) + ui(' more →', ' 项 →'), () => show(2))
  const recent = panel(right, ui('Recent activity', '最近记录'), 4)
  for (const entry of data.history.slice(0, 3)) logRow(recent, entry, true)
  if (!data.history.length) text(recent, 'p', ui('No events recorded.', '暂无已登记的事件。'), 'empty')
}
function explore() {
  heading(ui('Impact paths', '影响路径'), ui('Choose a file to trace consumers or dependencies in the exported snapshot.', '输入工程内的文件路径，检查它的下游消费者或上游依赖。每次展开仍以导出时的快照为准。'))
  const controls = panel(screen, ui('Starting point', '选择起点'))
  const bar = box(controls, 'tools')
  const query = filter(bar, ui('Search file paths', '搜索文件路径'))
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
  const direction = select(bar, [ui('Downstream consumers', '下游消费者'), ui('Upstream dependencies', '上游依赖')], ui('Direction', '方向'))
  const scope = select(bar, [ui('Include possible links', '含候选关系'), ui('Confirmed links only', '仅确定关系'), ui('Focused view (exclude hubs)', '高置信聚焦（Hub剪枝）')], ui('Relationship', '关系'))
  const submit = button(bar, ui('Trace paths', '分析路径'), () => update(), 'action')
  const note = text(controls, 'p', '', 'subtitle')
  const blindNote = box(controls)
  const area = box(controls)
  function update() {
    area.replaceChildren()
    blindNote.replaceChildren()
    if (!available.has(query.value)) {
      note.textContent = ui('Choose a file from the inventory.', '请选择清单中存在的文件。')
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
        ? ui(' (filtered ', '（已剪枝 ') + (((rawResults.length - results.length) / rawResults.length) * 100).toFixed(1) + ui('%)', '%）')
        : ''
    note.textContent =
      (isFocus ? ui('Showing ', '聚焦 ') + results.length + ' / ' + rawResults.length + ui(' files', ' 个文件') + cutPct : results.length + ui(' related files', ' 个关联文件')) +
      ui(' · up to ', ' · 最远 ') +
      deepest +
      ui(' hops · ', ' 层 · ') +
      results.filter((x) => tests.has(x.name)).length +
      ui(' test candidates · ', ' 个测试候选 · ') +
      relatedBlind.length +
      ui(' with blind spots', ' 个含运行时盲区')
    if (relatedBlind.length) {
      const strip = box(blindNote, 'blind-banner')
      text(
        strip,
        'span',
        ui('This path includes ', '当前影响链路包含 ') + relatedBlind.length + ui((relatedBlind.length === 1 ? ' file' : ' files') + ' with dynamic imports, reflection, messaging or SQL changes. Verify behavior at runtime.', ' 个运行时盲区文件（动态导入/反射/异步消息/SQL DDL），静态图无法穷尽，请结合运行测试核验。')
      )
      button(
        strip,
        ui('Review blind spots →', '查看盲区明细 →'),
        () => {
          pendingQueueScope = '5'
          show(2)
        },
        'link'
      )
    }
    if (!results.length) {
      text(area, 'p', ui('No known relationships in this scope.', '当前所选范围中没有已知关系。'), 'empty')
      return
    }
    const grid = box(area, 'grid'),
      left = box(grid),
      right = box(grid)
    function route(x) {
      right.replaceChildren()
      text(right, 'h3', ui('Path details · ', '路径明细 · ') + x.dist + ui(x.dist === 1 ? ' hop' : ' hops', ' 层'), 'subheading')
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
        text(badges, 'span', x.dist + ui(x.dist === 1 ? ' hop' : ' hops', ' 层'), 'tag ' + (x.strong ? 'confirmed' : 'inferred'))
        text(
          item,
          'p',
          (x.strong ? ui('Confirmed', '确定') : ui('Possible', '候选')) +
            ' · ' +
            (relations[x.kind] || x.kind) +
            ' · ' +
            (up ? x.parent : x.name) +
            ui(' line ', ' 第 ') +
            x.line +
            ui('', ' 行'),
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
  heading(ui('Review queue', '核查队列'), ui('Review required checks, inferred links and coverage gaps separately. Test behavior that static analysis cannot confirm.', '必要检查、推断提示、覆盖缺口与运行时盲区分别列出。提示与盲区由人结合运行测试核验。'), true)
  const p = panel(screen, ui('Open checks', '当前待办'))
  const bar = box(p, 'tools')
  const scope = select(bar, [ui('All items', '全部待办'), ui('Required checks', '必要检查'), ui('Inferred links', '推断提示'), ui('Coverage gaps', '覆盖缺口'), ui('Issues and risks', '问题与风险'), ui('Runtime blind spots', '运行时盲区')], ui('Category', '类别'))
  if (pendingQueueScope) {
    scope.value = pendingQueueScope
    pendingQueueScope = null
  }
  const q = filter(bar, ui('Filter by path, reason, risk or blind spot', '筛选文件、原因、风险或盲区'))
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
        text(item, 'p', x.kind + (x.line ? ui(' · line ', ' · 第 ') + x.line + ui('', ' 行') : ''))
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
          (x.match || x.kind) + (x.line ? ui(' · line ', ' · 第 ') + x.line + ui('', ' 行') : ''),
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
    summary.textContent = ui('Total · ', '共 ') + rows.length + ui(' items', ' 项')
    pageList(list, rows, row)
  }
  scope.onchange = q.oninput = render
  render()
}
function chapters() {
  heading(ui('Project guide', '工程全景'), ui('Review 13 topics and their sources, from project goals to runtime constraints.', '从用途、架构到运行边界，按来源核查 13 个主题。'))
  const p = panel(screen, ui('Project knowledge', '项目知识'))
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
        ui('Sources · ', '依据　') + refs.map((x) => (x.startsWith('inventory:') ? ui('Project inventory', '工程清单') : x)).join(' · '),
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
  heading(ui('History', '历史记录'), ui('The latest 200 events appear first. Look up an operation ID for the full record and corrections.', '按事件编号倒序展示最近 200 条记录。完整原件和更正链可按操作号查询。'))
  const grid = box(screen, 'grid'),
    p = panel(grid, ui('Project events', '项目事件'))
  const q = filter(box(p, 'tools'), ui('Search by actor, reason or operation ID', '搜索执行者、原因或操作号')),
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
  const cp = panel(box(grid), ui('Recovery checkpoints', '恢复清单'))
  pageList(
    box(cp),
    data.checkpoints.slice().reverse(),
    (el, x) => {
      const it = box(el, 'item')
      text(it, 'h3', x.reason)
      text(it, 'p', date(x.at) + ' · ' + x.files + ui(' files', ' 个文件'))
      text(it, 'div', ui('Excluded · ', '排除 ') + x.excluded + ui(' · gaps · ', ' 项，缺口 ') + x.gaps + ui(' items', ' 项'), 'fine')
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
document.getElementById('timestamp').textContent = ui('Exported ', '导出于 ') + date(data.exported_at)
document.getElementById('snapshot').textContent =
  ui('Snapshot ', '快照 ') + data.snapshot_id.slice(0, 16) + ui(' · Event #', '　·　事件 #') + data.seq
document.title = data.title + ui(' · Zhibian', ' · 知变')
tabs.forEach((name, i) => button(nav, name, () => show(i), 'tab'))
show(0)
