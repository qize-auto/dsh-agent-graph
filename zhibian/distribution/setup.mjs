import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { execFileSync } from 'node:child_process'
import { canonicalPath, ensure, inside, VERSION } from '../common.mjs'

const cli = path.resolve(import.meta.dirname, '../cli.mjs')
const terminalLabel = '知变 · 通用 MCP   ' + VERSION
const clean = (p) => p.trim().replace(/^"(.*)"$/, '$1')
function call(...args) {
  const answer = execFileSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  })
  return JSON.parse(answer)
}
function configure(project, out, mode, identity) {
  const root = canonicalPath(project)
  const file = canonicalPath(out)
  const config = call('config', '--root', root, '--mode', mode, '--identity', identity)
  const args = config.mcpServers.zhibian.args
  const state = args[args.indexOf('--state') + 1]
  ensure(
    !inside(root, file) && !inside(state, file) && path.extname(file).toLowerCase() === '.json',
    'OUT_OF_SCOPE',
    '请将配置保存到工程和状态库以外的新 JSON 文件'
  )
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log('已生成 ' + file)
  console.log('请将其中的 zhibian 项加入客户端的 MCP 服务器列表。移动程序或项目后需要重新生成。')
}
function explain(error) {
  if (error.code === 'EEXIST') return '文件已经存在，请选一个新文件名。'
  try {
    return JSON.parse(error.stdout).error.message
  } catch {}
  return error.message
}
async function run() {
  const arg = process.argv.slice(2)
  if (arg[0] === '--config') return configure(...arg.slice(1))
  const r = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    while (true) {
      console.log('\n' + terminalLabel + '\n')
      console.log('  1   检查运行环境')
      console.log('  2   演示六层影响、任务交接和恢复')
      console.log('  3   为本地项目生成 MCP 配置')
      console.log('  4   导出本地工程交接报告')
      console.log('  0   退出\n')
      const choice = (await r.question('选择操作  ›  ')).trim()
      try {
        if (choice === '0') break
        if (choice === '1') {
          const info = call('doctor')
          console.log(
            '\n  Node ' + info.node + '    SQLite ' + info.sqlite + '    MCP 工具 ' + info.tools + ' 个'
          )
          console.log('  外置记录 ' + (info.sqlite_write ? '可用' : '运行时不符合要求'))
          for (const key of ['javascript', 'python', 'git'])
            console.log('  ' + key + '  ' + (info[key].available ? info[key].version || '可用' : '不可用'))
        } else if (choice === '2') {
          const info = call('demo')
          console.log('\n  影响层数 ' + info.hops + '，首次发现 ' + info.initial_required + ' 项必要检查')
          console.log(
            '  第二个客户端已接手，本地复核 ' +
              info.final_gate +
              '，恢复校验 ' +
              (info.restored ? '通过' : '失败')
          )
          console.log('  已核对 ' + info.verified_events + ' 条演练记录。演练使用临时示例工程。')
        } else if (choice === '3' || choice === '4') {
          const root = clean(await r.question('工程目录  ›  '))
          if (!root) continue
          if (choice === '3') {
            const mode =
              (await r.question('1 只读浏览   2 外置记录与协作    [1]  ›  ')).trim() === '2'
                ? 'local'
                : 'inspect'
            const identity = clean(await r.question('客户端标识，如 agent-one    [local]  ›  ')) || 'local'
            const out = clean(await r.question('新配置文件的完整路径，扩展名 .json  ›  '))
            configure(root, out, mode, identity)
            if (mode === 'local')
              console.log('本机标识用于区分操作记录。需要人员权限时，请使用说明中的独立凭据模式。')
          } else {
            const out = clean(await r.question('新报告的完整路径，扩展名 .html  ›  '))
            const info = call('report', '--root', root, '--out', out)
            console.log('已生成 ' + info.report + '，必要检查 ' + info.pending + ' 项。')
          }
        }
      } catch (e) {
        console.error('操作未完成　' + explain(e))
      }
    }
  } finally {
    r.close()
  }
}
run().catch((e) => {
  console.error(explain(e))
  process.exitCode = 1
})
