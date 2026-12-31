#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { provision, generateRunKey } from './authority.mjs'
import { createEndpoint } from './registry.mjs'
import { VERSION, Problem, ensure } from './common.mjs'
import { failure, invoke, tools } from './protocol.mjs'

const cli = fileURLToPath(import.meta.url)
const flags = [
  'root',
  'state',
  'identity',
  'run-key',
  'mode',
  'restore',
  'contracts',
  'ttl',
  'json',
  'access',
  'credential',
  'out',
  'sandbox',
  'archive',
  'manifest',
  'checkpoint',
  'layer',
  'witness',
  'attestors',
  'legacy',
  'git-common',
  'task',
  'interval',
  'rounds',
  'reason',
  'default-root',
]
const options = Object.fromEntries(
  [...flags, 'port', 'projects', 'aws', 'storage', 'key', 'replica', 'max-chunks'].map((k) => [
    k,
    { type: 'string' },
  ])
)
for (const k of ['help', 'version', 'stdin', 'strict', 'repair']) options[k] = { type: 'boolean' }
const usage = [
  '知变 ' + VERSION + ' · 本地项目分析、交接与恢复',
  '  zhibian inspect <工程路径>',
  '  zhibian config --root <目录> [--identity <主体>] [--state <外置目录>]',
  '  zhibian mcp --root <目录> [--mode inspect|local] [--contracts <规则文件>]',
  '  zhibian mcp-auto [--identity <主体>] [--mode inspect|local] [--default-root <兜底目录>]',
  '  zhibian init [--root <目录>] [--identity <主体>] [--state <外置目录>]',
  '  zhibian status [--root <目录>] [--state <外置目录>] [--contracts <规则文件>]',
  '  zhibian call <工具名> --root <目录> [--json <对象> | --stdin]',
  '  zhibian client-key --out <全新凭据.token>。使用 --run-key <凭据文件> 绑定持有客户端。',
  '  独立 Git 工作树另需 --git-common <主仓库的 Git 公共目录>。',
  '  --attestors <外部证明策略> 为使用个人凭据的工程配置只读签名回执。',
  '  zhibian authority --out <全新目录> --stdin  从标准输入读主体与角色 JSON',
  '  --access <授权文件> 与 --credential <个人凭据文件> 启用本机项目级权限。',
  '  zhibian backup --state <库> --out <新备份目录>',
  '  zhibian verify --archive <备份目录> [--manifest <外部摘要>]',
  '  zhibian extract --archive <备份目录> --manifest <摘要> --restore <目录> [--checkpoint <编号>] [--layer working|head|index]',
  '  zhibian fork --archive <备份目录> --manifest <摘要> --root <已恢复副本> --state <新库>',
  '  zhibian report --root <工程> --out <新 HTML 文件> [--task <任务号>]',
  '  zhibian watch --root <工程> --task <任务号> --identity <当前持有人> --reason <原因> [--interval <毫秒>] [--rounds <轮数>]',
  '  zhibian http --root <工程> --access <授权文件> [--port 0]',
  '  zhibian replica-key --out <新密钥.key>',
  '  zhibian replicate --archive <备份目录> --manifest <外部摘要> --replica <副本库> --key <密钥> [--max-chunks 128] [--repair]',
  '  zhibian replica-status --replica <副本库> --key <密钥>',
  '  zhibian receive --replica <副本库> --key <密钥> --manifest <摘要> --out <新备份目录>',
  '  zhibian verify-storage --archive <备份目录> --manifest <摘要> --storage <对象清单> --aws <受信 CLI 绝对路径>',
  '  zhibian salvage --state <损坏的库> --out <全新备份目录>',
  '  zhibian tools | doctor | demo | --version',
  '  mcp、call 和 config 可用 --projects <项目清单> 选择多个工程。',
  '  --sandbox 指定隔离试作父目录，--legacy 预检旧项目档，--witness 绑定外部见证。',
  '  --restore 指向新的隔离目录。--ttl 为任务租期秒数。--strict 要求独立保留。',
  '  inspect 只读。local 允许显式登记并写入外置状态库。',
].join('\n')
const write = (data) => process.stdout.write(JSON.stringify(data, null, 2) + '\n')
function parse() {
  try {
    return parseArgs({ options, allowPositionals: true })
  } catch {
    throw new Problem('INVALID_INPUT', '参数错误，使用 --help 查看调用方式')
  }
}
function jsonInput(values) {
  ensure(!(values.json !== undefined && values.stdin), 'INVALID_INPUT', '请选择一个 JSON 输入来源')
  try {
    const str = values.stdin ? fs.readFileSync(0, 'utf8') : (values.json ?? '{}')
    return JSON.parse(str.replace(/^\uFEFF/, ''))
  } catch {
    throw new Problem('INVALID_INPUT', '参数必须是 UTF-8 JSON 对象')
  }
}
function config(env, values) {
  const selection = env.projects ? ['--projects', env.projects] : ['--root', env.root, '--state', env.state]
  const args = [cli, 'mcp', ...selection, '--mode', env.mode, '--identity', env.actor]
  for (const field of [
    'restore',
    'contracts',
    'access',
    'credential',
    'sandbox',
    'witness',
    'attestors',
    'legacy',
    'git-common',
    'run-key',
  ])
    if (values[field]) args.push('--' + field, path.resolve(values[field]))
  if (values.strict) args.push('--strict')
  if (values.ttl) args.push('--ttl', String(env.ttl))
  return { mcpServers: { zhibian: { command: process.execPath, args } } }
}
function findGitRoot(startDir) {
  if (!startDir) return ''
  let cur = path.resolve(startDir)
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) return ''
    cur = parent
  }
}
function autoResolveValues(values) {
  const resolvedRoot =
    values.root ||
    process.env.ZHIBIAN_ROOT ||
    findGitRoot(process.cwd()) ||
    values['default-root'] ||
    process.env.ZHIBIAN_DEFAULT_ROOT ||
    process.cwd()
  const repoName = path.basename(path.resolve(resolvedRoot)) || 'default'
  const resolvedState =
    values.state || process.env.ZHIBIAN_STATE || path.join(os.homedir(), '.zhibian', 'local', repoName)
  const autoContracts = path.join(resolvedRoot, 'tools', 'zhibian.json')
  const resolvedContracts =
    values.contracts ||
    process.env.ZHIBIAN_CONTRACTS ||
    (fs.existsSync(autoContracts) ? autoContracts : undefined)
  return {
    ...values,
    root: resolvedRoot,
    state: resolvedState,
    identity: values.identity || process.env.ZHIBIAN_IDENTITY || 'agent',
    ...(resolvedContracts ? { contracts: resolvedContracts } : {}),
  }
}
async function main() {
  const {
    values,
    positionals: [action, arg, ...rest],
  } = parse()
  if (action === 'client-key') return write(generateRunKey(values.out))
  if (values.version) return write({ version: VERSION })
  if (values.help || !action || action === 'help') return process.stdout.write(usage + '\n')
  if (['replica-key', 'replicate', 'replica-status', 'receive'].includes(action)) {
    const { createKey, replicate, replicaStatus, receive } = await import('./replica.mjs')
    if (action === 'replica-key') return write(createKey(values.out))
    return write({ replicate, receive, 'replica-status': replicaStatus }[action](values))
  }
  if (action === 'verify-storage') return write((await import('./retention.mjs')).verifyStorage(values))
  if (['backup', 'salvage', 'verify', 'extract', 'fork'].includes(action)) {
    const { saveBackup, useBackup } = await import('./vault.mjs')
    return write(
      ['backup', 'salvage'].includes(action)
        ? await saveBackup({ ...values, rebuild: action === 'salvage' })
        : useBackup(action, values)
    )
  }
  if (action === 'authority') return write(provision(values.out, jsonInput(values)))
  if (action === 'tools')
    return write(tools().map(({ name, description }) => ({ name: 'zhibian_' + name, description })))
  if (action === 'doctor' || action === 'demo') {
    ensure(!arg && !Object.keys(values).length, 'INVALID_INPUT', '演练和诊断无需工程参数')
    const { doctor, demo } = await import('./diagnostics.mjs')
    return write(await (action === 'doctor' ? doctor() : demo()))
  }
  ensure(
    ['mcp', 'mcp-auto', 'init', 'status', 'config', 'inspect', 'call', 'watch', 'http', 'report'].includes(
      action
    ) && !rest.length,
    'INVALID_INPUT',
    '使用 --help 查看命令'
  )
  const resolvedValues = ['mcp-auto', 'init', 'status'].includes(action)
    ? autoResolveValues({ ...values, ...(arg && !values.root ? { root: arg } : {}) })
    : values
  if (action === 'inspect' && arg && !resolvedValues.root) resolvedValues.root = arg
  else if (!['mcp-auto', 'init', 'status'].includes(action))
    ensure(action === 'call' ? arg : !arg, 'INVALID_INPUT', '请输入正确的工具或目录')
  const mode = ['inspect', 'report', 'status'].includes(action)
    ? 'inspect'
    : resolvedValues.mode || 'local'
  const ttl = Number(resolvedValues.ttl ?? 1800)
  ensure(
    ['local', 'inspect'].includes(mode) && Number.isSafeInteger(ttl) && ttl >= 5 && ttl <= 86400,
    'INVALID_INPUT',
    '模式无效或租期超出 5 到 86400 秒'
  )
  if (action === 'http') {
    const { startHttp } = await import('./http.mjs')
    const handle = await startHttp({ ...resolvedValues, mode, ttl })
    process.once('SIGINT', handle.close)
    process.once('SIGTERM', handle.close)
    return write({ url: handle.url, authentication: 'bearer', scope: 'loopback' })
  }
  ensure(
    !resolvedValues.projects || ['mcp', 'config', 'call'].includes(action),
    'INVALID_INPUT',
    '项目清单支持 mcp、config 和 call'
  )
  const api = createEndpoint({
    ...resolvedValues,
    mode,
    ttl,
    host: ['mcp', 'mcp-auto'].includes(action) ? 'mcp-stdio' : 'cli',
  })
  if (action === 'mcp' || action === 'mcp-auto') return (await import('./mcp.mjs')).start(api)
  try {
    if (action === 'init') {
      const { doctor } = await import('./diagnostics.mjs')
      const doc = await doctor()
      const opened = await invoke(api, 'open', { mode: 'inspect' })
      const universalArgs = [cli, 'mcp-auto', '--identity', resolvedValues.identity]
      return write({
        version: VERSION,
        doctor: { ok: doc.sqlite_write && doc.git.available, node: doc.node, python: doc.python.available, tools: doc.tools },
        project: {
          root: resolvedValues.root,
          state: resolvedValues.state,
          contracts: resolvedValues.contracts || null,
          registered: opened.registered,
          total_files: opened.inventory.total,
          gap_count: opened.inventory.gap_count,
        },
        client_configs: {
          antigravity_or_cursor_json: {
            mcpServers: { zhibian: { command: process.execPath, args: universalArgs } },
          },
          codex_toml: `[mcp_servers.zhibian]\ncommand = '${process.execPath}'\nargs = [${universalArgs.map((x) => `'${x}'`).join(', ')}]\nstartup_timeout_sec = 120`,
        },
      })
    }
    if (action === 'status') {
      const rep = api.report(resolvedValues.task)
      const tasks = rep.registered ? (await invoke(api, 'task', { action: 'list' })).tasks : []
      const taskSummary = {
        total: tasks.length,
        active_live: tasks.filter((x) => x.status === 'active' && !x.expired).length,
        active_expired: tasks.filter((x) => x.status === 'active' && x.expired).length,
        done: tasks.filter((x) => x.status === 'done').length,
        paused: tasks.filter((x) => x.status === 'paused').length,
      }
      return write({
        version: VERSION,
        title: rep.title,
        root: resolvedValues.root,
        state: resolvedValues.state,
        contracts: resolvedValues.contracts || null,
        registered: rep.registered,
        snapshot_id: rep.snapshot_id,
        files: rep.inventory.total,
        gaps: rep.inventory.gap_count,
        runtime_blind_spots: (rep.runtime_blind_spots || []).length,
        gate_status: rep.gate.status,
        global_status: rep.gate.global,
        required: rep.gate.counts.required,
        hints: rep.gate.counts.hints,
        tasks: taskSummary,
        roi: rep.roi,
      })
    }
    if (action === 'report') return write((await import('./report.mjs')).writeReport(api, resolvedValues))
    if (action === 'watch') {
      const control = new AbortController()
      process.once('SIGINT', () => control.abort())
      process.once('SIGTERM', () => control.abort())
      const { observe } = await import('./observer.mjs')
      return write(await observe(api, { ...resolvedValues, task_id: resolvedValues.task, signal: control.signal }, write))
    }
    if (action === 'config') return write(config(api.env, resolvedValues))
    return write(
      await invoke(api, action === 'inspect' ? 'open' : arg, action === 'inspect' ? {} : jsonInput(resolvedValues))
    )
  } finally {
    api.close()
  }
}
main().catch((error) => {
  const stream = ['mcp', 'mcp-auto'].includes(process.argv[2]) ? process.stderr : process.stdout
  stream.write(JSON.stringify(failure(error)) + '\n')
  process.exitCode = 2
})
