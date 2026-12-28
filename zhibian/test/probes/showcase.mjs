import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { createService } from '../../service.mjs'
import { writeReport } from '../../report.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhibian-showcase-'))
const root = path.join(dir, '订单工作台 · 演示项目')
const file = (rel, value) => {
  const dst = path.join(root, rel)
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.writeFileSync(dst, value)
}
file('README.md', '# 订单工作台\n\n这是一个演示项目。运营人员按日期查看订单、退款与渠道分布。')
file('src/data/orders.ts', 'export const rows = [1,2,3]')
const files = [
  'src/data/orders',
  'src/data/cache',
  'src/service/query',
  'src/hooks/useOrders',
  'src/components/OrderChart',
  'src/views/Dashboard',
  'src/main',
]
for (let i = 1; i < files.length; i++) {
  const rel = path.posix.relative(path.posix.dirname(files[i]), files[i - 1])
  file(files[i] + '.ts', "import '" + (rel.startsWith('.') ? rel : './' + rel) + "'")
}
file('src/views/Report.ts', "import '../service/query'")
file('tests/query.test.ts', "import '../src/service/query'; test('returns empty list',()=>{})")
file('tests/cache.test.ts', "import '../src/data/cache';test('cache expires',()=>{})")
file('docs/data-flow.md', 'See src/data/orders.ts for details.')
file('docs/decisions.md', '记录日期筛选与超时处理的演进。')
file('package.json', JSON.stringify({ name: 'sample', scripts: { test: 'node --test' } }))
file('src/types/Order.ts', 'export interface Order { code: string }')
for (let i = 0; i < 18; i++) file('src/providers/region' + (i + 1) + '.ts', "import '../types/Order'")
const api = createService({ root, state: path.join(dir, 'ledger'), identity: '林舟', mode: 'demo' })
try {
  const { project_id } = await api.call('open', { mode: 'enroll', op_id: randomUUID() })
  const act = (name, fields) => api.call(name, { project_id, op_id: randomUUID(), ...fields })
  const { task_id } = await act('task', {
    action: 'create',
    goal: '修复切换日期后图表残留旧数据',
    criteria: ['空结果时显示空态，晚到的请求不能覆盖新日期。'],
    constraints: ['保留用户筛选条件，保持现有接口格式。'],
    paths: ['src/data', 'src/types'],
    next: '复查查询层的响应顺序，再用连续切换日期的用例验证图表状态。',
  })
  const step = async (tool, fields) => {
    const p = await api.call('resume', { task_id })
    return act(tool, {
      task_id,
      task_rev: p.versions.task_rev,
      lease_epoch: p.versions.lease_epoch,
      basis: p.impact_state.basis_id,
      ...fields,
    })
  }
  await step('task', { action: 'decision', text: '为请求加入序号，只接受当前日期的最后一份响应。' })
  await step('task', { action: 'failure', text: '仅清空图表仍会被晚到的旧响应覆盖。' })
  await step('plan', {
    action: 'save',
    paths: ['src/data/orders.ts'],
    reason: '检查数据源、缓存和展示组件之间的依赖。',
  })
  file('src/data/orders.ts', 'export const rows: number[] = []')
  file('src/types/Order.ts', 'export interface Order { code: string; date: string }')
  await step('changes', {
    action: 'record',
    reason: '补上空结果处理，同时标记订单日期。',
    feature_id: 'orders.by-date',
  })
  await step('evidence', { action: 'pass', paths: ['src/data/orders.ts'], detail: '样例文件已声明空数组。' })
  await step('risk', {
    action: 'record',
    title: '慢请求可能覆盖新选择',
    category: 'functional',
    severity: 'medium',
    scope: 'src/service/query.ts',
    owner: '林舟',
    reason: '隔离复现时出现一次旧日期响应晚到。',
    next: '增加乱序响应回归测试。',
  })
  const result = writeReport(api, { task: task_id, out: process.argv[2] })
  console.log(JSON.stringify(result))
} finally {
  api.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
