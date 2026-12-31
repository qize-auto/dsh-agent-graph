import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { execFileSync } from 'node:child_process'
import { canonicalPath, ensure, inside, VERSION } from '../common.mjs'

const cli = path.resolve(import.meta.dirname, '../cli.mjs')
const terminalLabel = 'Zhibian MCP   ' + VERSION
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
    'Choose a new JSON file outside the project and state directory.'
  )
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log('Created ' + file)
  console.log('Add the zhibian entry to your MCP client. Regenerate it if the program or project moves.')
}
function explain(error) {
  if (error.code === 'EEXIST') return 'That file already exists. Choose a new name.'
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
      console.log('  1   Check the environment')
      console.log('  2   Try a six-level dependency review, handoff and restore')
      console.log('  3   Configure an MCP client')
      console.log('  4   Export an offline project report')
      console.log('  0   Exit\n')
      const choice = (await r.question('Choose an option  ›  ')).trim()
      try {
        if (choice === '0') break
        if (choice === '1') {
          const info = call('doctor')
          console.log(
            '\n  Node ' + info.node + '    SQLite ' + info.sqlite + '    MCP tools ' + info.tools
          )
          console.log('  External state ' + (info.sqlite_write ? 'available' : 'unsupported runtime'))
          for (const key of ['javascript', 'python', 'git'])
            console.log('  ' + key + '  ' + (info[key].available ? info[key].version || 'available' : 'unavailable'))
        } else if (choice === '2') {
          const info = call('demo')
          console.log('\n  Dependency depth ' + info.hops + ', initially found ' + info.initial_required + ' required checks')
          console.log(
            '  Second client took over. Local review ' +
              info.final_gate +
              ', recovery ' +
              (info.restored ? 'passed' : 'failed')
          )
          console.log('  Verified ' + info.verified_events + ' events in the temporary demo project.')
        } else if (choice === '3' || choice === '4') {
          const root = clean(await r.question('Project directory  ›  '))
          if (!root) continue
          if (choice === '3') {
            const mode =
              (await r.question('1 Read-only   2 Local records and collaboration    [1]  ›  ')).trim() === '2'
                ? 'local'
                : 'inspect'
            const identity = clean(await r.question('Client identity, e.g. agent-one    [local]  ›  ')) || 'local'
            const out = clean(await r.question('Full path to a new .json configuration file  ›  '))
            configure(root, out, mode, identity)
            if (mode === 'local')
              console.log('Client names identify local activity. Configure individual credentials for access control.')
          } else {
            const out = clean(await r.question('Full path to a new .html report  ›  '))
            const info = call('report', '--root', root, '--out', out)
            console.log('Created ' + info.report + ', with ' + info.pending + ' required checks.')
          }
        }
      } catch (e) {
        console.error('Operation failed. ' + explain(e))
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
