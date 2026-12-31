#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { provision, generateRunKey } from './authority.mjs'
import { createEndpoint } from './registry.mjs'
import { VERSION, Problem, digest, distinct, ensure, inside, required } from './common.mjs'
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
  'cmd',
  'cwd',
  'paths',
  'remove',
  'base',
  'profile',
]
const options = Object.fromEntries(
  [...flags, 'port', 'projects', 'aws', 'storage', 'key', 'replica', 'max-chunks'].map((k) => [
    k,
    { type: 'string' },
  ])
)
for (const k of ['help', 'version', 'stdin', 'strict', 'repair', 'register', 'include-edited', 'all-tests', 'git-root'])
  options[k] = { type: 'boolean' }
const usage = [
  'Zhibian ' + VERSION + ' · Local impact analysis, handoffs and recovery',
  '  zhibian inspect <project-dir>',
  '  zhibian config --root <directory> [--identity <identity>] [--state <state-dir>] [--profile lite|full]',
  '  zhibian mcp --root <directory> [--mode inspect|local] [--contracts <policy>] [--profile lite|full]',
  '  zhibian mcp-auto [--identity <identity>] [--mode inspect|local] [--profile lite|full] [--default-root <fallback-root>] [--projects <registry>]',
  '  zhibian init [--root <directory>] [--identity <identity>] [--state <state-dir>] [--profile lite|full] [--register] [--key <project-key>] [--projects <registry>]',
  '  zhibian projects [--projects <registry>] [--remove <project-key>]',
  '  zhibian status [--root <directory>] [--state <state-dir>] [--contracts <policy>]',
  '  zhibian diff-impact [--root <directory>] [--base <git-ref>] [--contracts <policy>]',
  '  zhibian run-tests --cmd <command> [--root <directory>] [--task <task-id>] [--identity <identity>] [--paths <globs>] [--include-edited]',
  '  zhibian call <tool> --root <directory> [--json <object> | --stdin]',
  '  zhibian client-key --out <new.token>   Use --run-key <token-file> to bind the client.',
  '  Linked worktrees require --git-common <common-git-dir>.',
  '  --attestors <policy> enables signed receipts for individually authenticated projects.',
  '  zhibian authority --out <new-dir> --stdin   Read principals and roles as JSON.',
  '  Use --access <policy> and --credential <token-file> for project permissions.',
  '  zhibian backup --state <state> --out <new-backup>',
  '  zhibian verify --archive <archive> [--manifest <trusted-digest>]',
  '  zhibian extract --archive <archive> --manifest <digest> --restore <directory> [--checkpoint <id>] [--layer working|head|index]',
  '  zhibian fork --archive <archive> --manifest <digest> --root <restored-copy> --state <new-state>',
  '  zhibian report --root <project> --out <new-report.html> [--task <task-id>]',
  '  zhibian watch --root <project> --task <task-id> --identity <owner> --reason <reason> [--interval <ms>] [--rounds <count>]',
  '  zhibian http --root <project> --access <policy> [--port 0]',
  '  zhibian replica-key --out <new.key>',
  '  zhibian replicate --archive <archive> --manifest <trusted-digest> --replica <replica> --key <key> [--max-chunks 128] [--repair]',
  '  zhibian replica-status --replica <replica> --key <key>',
  '  zhibian receive --replica <replica> --key <key> --manifest <digest> --out <new-backup>',
  '  zhibian verify-storage --archive <archive> --manifest <digest> --storage <manifest> --aws <absolute-aws-path>',
  '  zhibian salvage --state <damaged-state> --out <new-archive>',
  '  zhibian tools [--profile lite|full] | doctor | demo | --version',
  '  Use --projects <registry> with mcp, call or config to select multiple projects.',
  '  Use --sandbox for isolated candidates, --legacy for older archives and --witness for external receipts.',
  '  --restore selects a new directory. --ttl sets the lease in seconds. --strict requires independent retention.',
  '  inspect is read-only. local allows explicit enrollment and writes to external state.',
].join('\n')
const write = (data) => process.stdout.write(JSON.stringify(data, null, 2) + '\n')
function parse() {
  try {
    return parseArgs({ options, allowPositionals: true })
  } catch {
    throw new Problem('INVALID_INPUT', 'Invalid arguments. Run --help for usage.')
  }
}
function jsonInput(values) {
  ensure(!(values.json !== undefined && values.stdin), 'INVALID_INPUT', 'Choose one JSON input source.')
  try {
    const str = values.stdin ? fs.readFileSync(0, 'utf8') : (values.json ?? '{}')
    return JSON.parse(str.replace(/^\uFEFF/, ''))
  } catch {
    throw new Problem('INVALID_INPUT', 'Supply a UTF-8 JSON object.')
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
  if (values.profile) args.push('--profile', values.profile)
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
const PROJECT_MANIFESTS = [
  'package.json',
  'pyproject.toml',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
]
const STANDARD_SUBTIERS = new Set([
  'frontend',
  'backend',
  'web',
  'server',
  'client',
  'api',
  'app',
  'src',
  'packages',
  'apps',
  'services',
  'libs',
  'docs',
  'tests',
  'test',
  'scripts',
  'tools',
])
function hasAnyFile(dir, names) {
  return names.some((n) => fs.existsSync(path.join(dir, n)))
}
function canonicalDir(dir) {
  const abs = path.resolve(dir)
  try {
    return fs.realpathSync.native(abs)
  } catch {
    return abs
  }
}
function resolveProjectRoot(startDir, { preferGitRoot = false } = {}) {
  if (!startDir) return ''
  const abs = path.resolve(startDir)
  // 1. Explicit Zhibian boundary markers always take highest priority
  for (let cur = abs; ; ) {
    if (
      fs.existsSync(path.join(cur, '.zhibian-root')) ||
      fs.existsSync(path.join(cur, 'tools', 'zhibian.json'))
    ) {
      return cur
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  const gitRoot = findGitRoot(abs)
  // 2. Prevent an outer misc-workspace .git from swallowing a standalone nested project
  if (!preferGitRoot && gitRoot && gitRoot !== abs) {
    for (let cur = abs; cur !== gitRoot; ) {
      const base = path.basename(cur).toLowerCase()
      const isStandaloneNested =
        !STANDARD_SUBTIERS.has(base) &&
        hasAnyFile(cur, PROJECT_MANIFESTS) &&
        (fs.existsSync(path.join(cur, '.gitignore')) || fs.existsSync(path.join(cur, 'AGENTS.md')))
      if (isStandaloneNested) return cur
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  if (gitRoot) return gitRoot
  // 3. Non-Git directory: walk up to nearest project manifest
  for (let cur = abs; ; ) {
    if (hasAnyFile(cur, PROJECT_MANIFESTS)) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return ''
}
function readLegacyStateRoot(stateDir) {
  const sqliteFile = path.join(stateDir, 'zhibian.sqlite')
  if (!fs.existsSync(sqliteFile)) return null
  let db
  try {
    db = new DatabaseSync(sqliteFile, { readOnly: true, allowExtension: false })
    const row = db.prepare('SELECT value FROM head WHERE id=1').get()
    const head = row?.value ? JSON.parse(row.value) : null
    return typeof head?.root === 'string' ? head.root : null
  } catch {
    return null
  } finally {
    db?.close()
  }
}
function resolveStateDir(rootDir) {
  const absRoot = canonicalDir(rootDir)
  const norm = (p) => (process.platform === 'win32' ? canonicalDir(p).toLowerCase() : canonicalDir(p))
  const repoName = sanitizeProjectKey(path.basename(absRoot))
  const baseDir = path.join(os.homedir(), '.zhibian', 'local')
  const legacyDir = path.join(baseDir, repoName)
  const legacyRoot = readLegacyStateRoot(legacyDir)
  if (legacyRoot && norm(legacyRoot) === norm(absRoot)) return legacyDir
  const shortHash = digest(norm(absRoot)).slice(0, 8)
  return path.join(baseDir, `${repoName}-${shortHash}`)
}
function tomlString(s) {
  return !String(s).includes("'") ? `'${s}'` : JSON.stringify(String(s))
}
function defaultProjectsFile() {
  return path.join(os.homedir(), '.zhibian', 'projects.json')
}
function sanitizeProjectKey(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return cleaned || 'project'
}
function readProjectsRegistry(file) {
  if (!fs.existsSync(file)) return { version: 1, projects: {} }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  ensure(
    parsed && parsed.version === 1 && parsed.projects && typeof parsed.projects === 'object',
    'BAD_POLICY',
    'Expected a version 1 registry with a projects object.'
  )
  return parsed
}
function writeProjectsRegistry(file, data) {
  const dirs = []
  for (const [, entry] of Object.entries(data.projects || {})) {
    for (const field of ['root', 'state', 'sandbox', 'restore']) {
      if (!entry[field]) continue
      const dir = path.resolve(path.dirname(file), entry[field])
      ensure(
        !inside(dir, file) && !dirs.some((other) => inside(other, dir) || inside(dir, other)),
        'OUT_OF_SCOPE',
        'Project or state directories overlap in the registry.'
      )
      dirs.push(dir)
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}
function matchSimplePattern(pattern, rel) {
  const p = String(pattern || '').replaceAll('\\', '/').trim()
  if (!p) return false
  if (p === '*' || p === rel) return true
  if (!p.includes('*')) return rel.startsWith(p.replace(/\/$/, '') + '/')
  const parts = p.split('*')
  let idx = 0
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]
    if (!seg) continue
    const found = rel.indexOf(seg, idx)
    if (found < 0 || (i === 0 && found !== 0)) return false
    idx = found + seg.length
  }
  return parts.at(-1) === '' || rel.endsWith(parts.at(-1))
}
function splitShellTokens(cmd) {
  const out = []
  let cur = ''
  let quote = ''
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}
function inferExecutedTests(cmd, stdout, stderr, root, runCwd, testSet) {
  const rootAbs = path.resolve(root)
  const toRel = (raw) => {
    const cleaned = String(raw || '')
      .trim()
      .replace(/^["'`(\[]+|["'`)\],:;]+$/g, '')
      .split('::')[0]
      .replaceAll('\\', '/')
    if (!cleaned || cleaned.startsWith('-')) return ''
    if (testSet.has(cleaned)) return cleaned
    if (cleaned.includes('*')) {
      const prefix = path.relative(rootAbs, runCwd).replaceAll('\\', '/')
      const normalized = cleaned.replace(/^\.\//, '')
      return prefix && prefix !== '.' && !normalized.startsWith(prefix + '/')
        ? prefix + '/' + normalized
        : normalized
    }
    const rel = path.relative(rootAbs, path.resolve(runCwd, cleaned)).replaceAll('\\', '/')
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return ''
    return rel
  }
  const testFilePattern =
    /(?:^|[\s"'`(\[])((?:[\w./\\-]+[/\\])?(?:[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[\w.-]+\.py|[\w.-]+_test\.(?:py|go)|[\w.-]+Test\.(?:java|cs)))(?=::|[\s"'`)\],:]|$)/gi
  const fromOutput = new Set()
  const combined = (stdout || '') + '\n' + (stderr || '')
  for (const m of combined.matchAll(testFilePattern)) {
    const rel = toRel(m[1])
    if (rel && testSet.has(rel)) fromOutput.add(rel)
  }
  if (fromOutput.size) return { mode: 'parsed_from_output', matched: fromOutput }

  const matchCmdTokens = (cmdStr, baseDir) => {
    const tokens = splitShellTokens(cmdStr).slice(1)
    const matched = new Set()
    const baseRel = path.relative(rootAbs, baseDir).replaceAll('\\', '/')
    for (const tok of tokens) {
      if (!tok || tok.startsWith('-') || !/[./\\*]/.test(tok)) continue
      const cleaned = tok.replace(/^["']|["']$/g, '').replaceAll('\\', '/')
      const rel = cleaned.includes('*')
        ? baseRel && baseRel !== '.' && !cleaned.replace(/^\.\//, '').startsWith(baseRel + '/')
          ? baseRel + '/' + cleaned.replace(/^\.\//, '')
          : cleaned.replace(/^\.\//, '')
        : path.relative(rootAbs, path.resolve(baseDir, cleaned)).replaceAll('\\', '/')
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      for (const candidate of testSet) {
        if (matchSimplePattern(rel, candidate)) matched.add(candidate)
      }
    }
    return matched
  }
  const fromCmd = matchCmdTokens(cmd, runCwd)
  if (fromCmd.size) return { mode: 'parsed_from_cmd', matched: fromCmd }

  const rawTokens = splitShellTokens(cmd)
  const bin = path.basename(rawTokens[0] || '').toLowerCase()
  if (/^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?$/.test(bin)) {
    const scriptName =
      rawTokens[1] === 'run' ? rawTokens[2] : rawTokens[1] === 'test' ? 'test' : rawTokens[1]
    if (scriptName && !scriptName.startsWith('-')) {
      for (const pkgDir of distinct([runCwd, rootAbs])) {
        const pkgFile = path.join(pkgDir, 'package.json')
        if (!fs.existsSync(pkgFile)) continue
        try {
          const scriptVal = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).scripts?.[scriptName]
          if (typeof scriptVal === 'string') {
            const fromScript = matchCmdTokens(scriptVal, pkgDir)
            if (fromScript.size) return { mode: 'parsed_from_script', matched: fromScript }
          }
        } catch {}
      }
    }
  }
  return { mode: 'all_repo_tests', matched: testSet }
}
function collectGitChangedPaths(rootDir, baseRef = '') {
  const runGit = (args) =>
    spawnSync('git', args, { cwd: rootDir, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  if (baseRef) {
    const diff = runGit(['diff', '--name-only', `${baseRef}...HEAD`])
    ensure(diff.status === 0, 'INVALID_INPUT', 'Unable to compare against Git reference ' + baseRef)
    return distinct((diff.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean))
  }
  const hasHead = runGit(['rev-parse', '--verify', 'HEAD']).status === 0
  const unstaged = runGit(['diff', '--name-only'])
  const staged = hasHead ? runGit(['diff', '--cached', '--name-only']) : runGit(['ls-files', '--cached'])
  const untracked = runGit(['ls-files', '--others', '--exclude-standard'])
  ensure(unstaged.status === 0 && staged.status === 0, 'NO_PROJECT', 'The selected directory is not a working Git repository.')
  return distinct(
    [unstaged.stdout, staged.stdout, untracked.stdout]
      .join('\n')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  )
}
function autoResolveValues(values, { allowMultiProjects = false } = {}) {
  const explicitProjects = values.projects || process.env.ZHIBIAN_PROJECTS
  const detectedRoot = resolveProjectRoot(process.cwd(), { preferGitRoot: Boolean(values['git-root']) })
  if (allowMultiProjects) {
    if (explicitProjects) {
      return {
        ...values,
        projects: path.resolve(explicitProjects),
        root: undefined,
        state: undefined,
        contracts: undefined,
        identity: values.identity || process.env.ZHIBIAN_IDENTITY || 'agent',
      }
    }
    const regFile = defaultProjectsFile()
    if (
      !values.root &&
      !process.env.ZHIBIAN_ROOT &&
      !detectedRoot &&
      !values['default-root'] &&
      !process.env.ZHIBIAN_DEFAULT_ROOT &&
      fs.existsSync(regFile)
    ) {
      return {
        ...values,
        projects: regFile,
        root: undefined,
        state: undefined,
        contracts: undefined,
        identity: values.identity || process.env.ZHIBIAN_IDENTITY || 'agent',
      }
    }
  }
  const resolvedRoot =
    values.root ||
    process.env.ZHIBIAN_ROOT ||
    detectedRoot ||
    values['default-root'] ||
    process.env.ZHIBIAN_DEFAULT_ROOT ||
    process.cwd()
  const resolvedState = values.state || process.env.ZHIBIAN_STATE || resolveStateDir(resolvedRoot)
  const autoContracts = path.join(resolvedRoot, 'tools', 'zhibian.json')
  const resolvedContracts =
    values.contracts ||
    process.env.ZHIBIAN_CONTRACTS ||
    (fs.existsSync(autoContracts) ? autoContracts : undefined)
  return {
    ...values,
    projects: undefined,
    root: resolvedRoot,
    state: resolvedState,
    identity: values.identity || process.env.ZHIBIAN_IDENTITY || 'agent',
    ...(resolvedContracts ? { contracts: resolvedContracts } : {}),
  }
}
function createAutoMcpProvider(values, mode, ttl) {
  const singleCache = new Map()
  let fallbackApi = null
  const forSingleRoot = (dir) => {
    const picked = resolveProjectRoot(dir, { preferGitRoot: Boolean(values['git-root']) }) || path.resolve(dir)
    const root = canonicalDir(picked)
    const key = process.platform === 'win32' ? root.toLowerCase() : root
    if (!singleCache.has(key)) {
      const state = resolveStateDir(root)
      const autoContracts = path.join(root, 'tools', 'zhibian.json')
      const contracts = values.contracts || process.env.ZHIBIAN_CONTRACTS || (fs.existsSync(autoContracts) ? autoContracts : undefined)
      singleCache.set(
        key,
        createEndpoint({
          ...values,
          projects: undefined,
          root,
          state,
          identity: values.identity || process.env.ZHIBIAN_IDENTITY || 'agent',
          ...(contracts ? { contracts } : {}),
          mode,
          ttl,
          host: 'mcp-stdio',
        })
      )
    }
    return singleCache.get(key)
  }
  return {
    fallback() {
      if (!fallbackApi) {
        const rv = autoResolveValues(values, { allowMultiProjects: true })
        fallbackApi = createEndpoint({ ...rv, mode, ttl, host: 'mcp-stdio' })
      }
      return fallbackApi
    },
    resolveForRoots(dirs) {
      const resolved = distinct(
        dirs.map((d) => canonicalDir(resolveProjectRoot(d, { preferGitRoot: Boolean(values['git-root']) }) || d))
      )
      if (resolved.length === 1) return forSingleRoot(resolved[0])
      const services = new Map()
      const usedKeys = new Set()
      for (const root of resolved) {
        let key = sanitizeProjectKey(path.basename(root))
        if (usedKeys.has(key)) key = `${key}-${digest(root).slice(0, 6)}`
        usedKeys.add(key)
        services.set(key, forSingleRoot(root))
      }
      return {
        env: { mode, actor: values.identity || process.env.ZHIBIAN_IDENTITY || 'agent', ttl },
        async call(name, a = {}) {
          const { project_key, ...args } = a
          if (name === 'open' && !project_key && a.mode !== 'enroll' && !a.project_id) {
            return {
              selection_required: true,
              projects: [...services.entries()].map(([key, api]) => ({
                key,
                name: path.basename(api.env.root),
                mode: api.env.mode,
              })),
              next: 'Multiple projects found. Pass project_key on every request.',
            }
          }
          ensure(project_key, 'SELECT_PROJECT', 'Provide a project key. Project selection does not carry over.')
          const service = services.get(project_key)
          ensure(service, 'UNKNOWN_PROJECT', 'Unauthorized project key.')
          return service.call(name, args)
        },
        close() {},
      }
    },
    close() {
      fallbackApi?.close()
      fallbackApi = null
      for (const api of singleCache.values()) api.close()
      singleCache.clear()
    },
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
  if (action === 'tools') {
    const profile = values.profile || process.env.ZHIBIAN_PROFILE || 'full'
    return write(tools(profile).map(({ name, description }) => ({ name: 'zhibian_' + name, description })))
  }
  if (action === 'doctor' || action === 'demo') {
    ensure(!arg && !Object.keys(values).length, 'INVALID_INPUT', 'The demo and diagnostics take no project arguments.')
    const { doctor, demo } = await import('./diagnostics.mjs')
    return write(await (action === 'doctor' ? doctor() : demo()))
  }
  if (action === 'projects') {
    const regFile = path.resolve(values.projects || process.env.ZHIBIAN_PROJECTS || defaultProjectsFile())
    const data = readProjectsRegistry(regFile)
    if (values.remove) {
      ensure(Object.hasOwn(data.projects, values.remove), 'UNKNOWN_PROJECT', 'No registry entry for ' + values.remove)
      delete data.projects[values.remove]
      writeProjectsRegistry(regFile, data)
      return write({
        projects_file: regFile,
        removed: values.remove,
        remaining: Object.keys(data.projects).sort(),
      })
    }
    const items = Object.entries(data.projects).map(([key, entry]) => {
      const rootDir = path.resolve(path.dirname(regFile), entry.root)
      const stateDir = entry.state ? path.resolve(path.dirname(regFile), entry.state) : null
      return {
        key,
        root: rootDir,
        state: stateDir,
        mode: entry.mode || 'local',
        contracts: entry.contracts ? path.resolve(path.dirname(regFile), entry.contracts) : null,
        state_exists: Boolean(stateDir && fs.existsSync(path.join(stateDir, 'zhibian.sqlite'))),
      }
    })
    return write({
      projects_file: regFile,
      exists: fs.existsSync(regFile),
      count: items.length,
      projects: items,
    })
  }
  ensure(
    [
      'mcp',
      'mcp-auto',
      'init',
      'status',
      'diff-impact',
      'run-tests',
      'config',
      'inspect',
      'call',
      'watch',
      'http',
      'report',
    ].includes(action) && !rest.length,
    'INVALID_INPUT',
    'Run --help for available commands.'
  )
  const resolvedValues = ['mcp-auto', 'init', 'status', 'diff-impact', 'run-tests'].includes(action)
    ? autoResolveValues(
        { ...values, ...(arg && !values.root ? { root: arg } : {}) },
        { allowMultiProjects: action === 'mcp-auto' }
      )
    : values
  if (action === 'inspect' && arg && !resolvedValues.root) resolvedValues.root = arg
  else if (!['mcp-auto', 'init', 'status', 'diff-impact', 'run-tests'].includes(action))
    ensure(action === 'call' ? arg : !arg, 'INVALID_INPUT', 'Specify a valid tool or directory.')
  const mode = ['inspect', 'report', 'status', 'diff-impact'].includes(action)
    ? 'inspect'
    : resolvedValues.mode || 'local'
  const ttl = Number(resolvedValues.ttl ?? 1800)
  ensure(
    ['local', 'inspect'].includes(mode) && Number.isSafeInteger(ttl) && ttl >= 5 && ttl <= 86400,
    'INVALID_INPUT',
    'Choose a valid mode and a lease of 5 to 86,400 seconds.'
  )
  if (action === 'http') {
    const { startHttp } = await import('./http.mjs')
    const handle = await startHttp({ ...resolvedValues, mode, ttl })
    process.once('SIGINT', handle.close)
    process.once('SIGTERM', handle.close)
    return write({ url: handle.url, authentication: 'bearer', scope: 'loopback' })
  }
  ensure(
    !resolvedValues.projects || ['mcp', 'mcp-auto', 'config', 'call'].includes(action),
    'INVALID_INPUT',
    'The project registry supports mcp, mcp-auto, config and call.'
  )
  const profile =
    values.profile ||
    process.env.ZHIBIAN_PROFILE ||
    (['mcp-auto', 'init'].includes(action) ? 'lite' : 'full')
  ensure(['lite', 'full'].includes(profile), 'INVALID_INPUT', 'Choose lite or full for the tool profile.')
  if (
    action === 'mcp-auto' &&
    !values.root &&
    !process.env.ZHIBIAN_ROOT &&
    !values.projects &&
    !process.env.ZHIBIAN_PROJECTS
  ) {
    const provider = createAutoMcpProvider(values, mode, ttl)
    return (await import('./mcp.mjs')).start(provider, { profile })
  }
  const api = createEndpoint({
    ...resolvedValues,
    mode,
    ttl,
    host: ['mcp', 'mcp-auto'].includes(action) ? 'mcp-stdio' : 'cli',
  })
  if (action === 'mcp' || action === 'mcp-auto') return (await import('./mcp.mjs')).start(api, { profile })
  try {
    if (action === 'init') {
      const { doctor } = await import('./diagnostics.mjs')
      const doc = await doctor()
      const opened = await invoke(api, 'open', { mode: 'inspect' })
      const universalArgs = [
        cli,
        'mcp-auto',
        '--identity',
        resolvedValues.identity,
        ...(profile === 'full' ? ['--profile', 'full'] : []),
      ]
      let registryInfo = null
      const regFile = path.resolve(values.projects || process.env.ZHIBIAN_PROJECTS || defaultProjectsFile())
      if (values.register) {
        const projectKey = values.key ? sanitizeProjectKey(values.key) : sanitizeProjectKey(path.basename(resolvedValues.root))
        ensure(/^[\p{L}\p{N}._-]{1,80}$/u.test(projectKey), 'INVALID_INPUT', 'Invalid project key.')
        const reg = readProjectsRegistry(regFile)
        reg.projects[projectKey] = {
          root: path.resolve(resolvedValues.root),
          state: path.resolve(resolvedValues.state),
          mode: resolvedValues.mode || 'local',
          ...(resolvedValues.contracts ? { contracts: path.resolve(resolvedValues.contracts) } : {}),
        }
        writeProjectsRegistry(regFile, reg)
        registryInfo = {
          projects_file: regFile,
          key: projectKey,
          total_projects: Object.keys(reg.projects).length,
        }
      }
      const multiArgs = [
        cli,
        'mcp-auto',
        '--projects',
        regFile,
        '--identity',
        resolvedValues.identity,
        ...(profile === 'full' ? ['--profile', 'full'] : []),
      ]
      return write({
        version: VERSION,
        profile,
        tools_exposed: tools(profile).length,
        doctor: { ok: doc.sqlite_write && doc.git.available, node: doc.node, python: doc.python.available, tools: doc.tools },
        project: {
          root: resolvedValues.root,
          state: resolvedValues.state,
          contracts: resolvedValues.contracts || null,
          registered: opened.registered,
          total_files: opened.inventory.total,
          gap_count: opened.inventory.gap_count,
        },
        ...(registryInfo ? { registry: registryInfo } : {}),
        client_configs: {
          mcp_json: {
            mcpServers: { zhibian: { command: process.execPath, args: universalArgs } },
          },
          antigravity_or_cursor_json: {
            mcpServers: { zhibian: { command: process.execPath, args: universalArgs } },
          },
          codex_toml: `[mcp_servers.zhibian]\ncommand = ${tomlString(process.execPath)}\nargs = [${universalArgs.map(tomlString).join(', ')}]\nstartup_timeout_sec = 120`,
          multi_project_json: {
            mcpServers: { zhibian: { command: process.execPath, args: multiArgs } },
          },
          multi_project_codex_toml: `[mcp_servers.zhibian]\ncommand = ${tomlString(process.execPath)}\nargs = [${multiArgs.map(tomlString).join(', ')}]\nstartup_timeout_sec = 120`,
        },
      })
    }
    if (action === 'run-tests') {
      const cmd = required(values.cmd, '--cmd', 2000)
      ensure(mode === 'local', 'ACCESS_DENIED', 'run-tests requires local mode to record evidence.')
      const runCwd = values.cwd ? path.resolve(resolvedValues.root, values.cwd) : path.resolve(resolvedValues.root)
      ensure(
        runCwd === path.resolve(resolvedValues.root) || inside(resolvedValues.root, runCwd),
        'OUT_OF_SCOPE',
        '--cwd must be inside the project.'
      )
      const started = Date.now()
      const res = spawnSync(cmd, {
        cwd: runCwd,
        shell: true,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      })
      const duration_ms = Date.now() - started
      const stdout = res.stdout || ''
      const stderr = res.stderr || ''
      const output_sha256 = digest(stdout + '\n' + stderr)
      const exitCode = res.status ?? 1
      if (exitCode !== 0) {
        process.exitCode = 1
        return write({
          ok: false,
          command: cmd,
          cwd: runCwd,
          exit_code: exitCode,
          duration_ms,
          output_sha256,
          closed_count: 0,
          passed_objects: [],
          stdout_tail: stdout.slice(-1200),
          stderr_tail: stderr.slice(-1200),
        })
      }
      const opened = await invoke(api, 'open', { mode: 'inspect' })
      ensure(opened.registered, 'NOT_READY', 'Enroll the project with open before recording results.')
      const liveTasks = (opened.tasks || []).filter((t) => t.status === 'active' && !t.expired)
      const targetTask = values.task
        ? (opened.tasks || []).find((t) => t.task_id === values.task)
        : liveTasks.filter((t) => t.owner === resolvedValues.identity).length === 1
          ? liveTasks.find((t) => t.owner === resolvedValues.identity)
          : liveTasks.length === 1
            ? liveTasks[0]
            : null
      ensure(targetTask, 'UNKNOWN_TASK', 'Use --task to select the active task for this evidence.')
      const gate = await invoke(api, 'gate', {
        project_id: opened.project_id,
        task_id: targetTask.task_id,
        compact: true,
        limit: 500,
      })
      const testRead = await invoke(api, 'read', {
        project_id: opened.project_id,
        section: 'tests',
        limit: 500,
      })
      const testSet = new Set((testRead.items || []).map((x) => x.path))
      const taskScope = new Set(
        ((await invoke(api, 'task', { project_id: opened.project_id, action: 'list' })).tasks || [])
          .find((t) => t.task_id === targetTask.task_id)
          ?.paths || []
      )
      const explicitPatterns = values.paths
        ? values.paths
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : null
      const inferred = explicitPatterns
        ? { mode: 'explicit_paths', matched: null }
        : values['all-tests']
          ? { mode: 'all_repo_tests', matched: testSet }
          : inferExecutedTests(cmd, stdout, stderr, resolvedValues.root, runCwd, testSet)
      const candidates = distinct(
        (gate.required || [])
          .filter((item) => {
            if (item.claim !== 'inspect' || item.object.startsWith('@')) return false
            if (explicitPatterns) return explicitPatterns.some((pat) => matchSimplePattern(pat, item.object))
            if (inferred.matched?.has(item.object)) return true
            if (values['include-edited'] && taskScope.has(item.object)) return true
            return false
          })
          .map((item) => item.object)
      )
      let basis = gate.basis_id
      let rev = targetTask.task_rev
      const passedObjects = []
      const summaryLine = `Local command "${cmd}" exited with code 0 (${duration_ms} ms, match mode ${inferred.mode}, output sha256=${output_sha256.slice(0, 16)})`
      for (let i = 0; i < candidates.length; i += 80) {
        const batch = candidates.slice(i, i + 80)
        const details =
          batch.length > 1
            ? Object.fromEntries(batch.map((p) => [p, `${p}: ${summaryLine}`]))
            : undefined
        const ev = await invoke(api, 'evidence', {
          action: 'pass',
          op_id: 'run-tests-' + randomUUID(),
          project_id: opened.project_id,
          task_id: targetTask.task_id,
          task_rev: rev,
          lease_epoch: targetTask.lease_epoch,
          basis,
          paths: batch,
          requirement: 'inspect',
          method: 'cli_test_run',
          detail: summaryLine,
          ...(details ? { details } : {}),
        })
        basis = ev.basis_id
        rev = ev.task_rev
        passedObjects.push(...batch)
      }
      const afterGate = await invoke(api, 'gate', {
        project_id: opened.project_id,
        task_id: targetTask.task_id,
        compact: true,
        limit: 500,
      })
      return write({
        ok: true,
        command: cmd,
        cwd: runCwd,
        exit_code: 0,
        duration_ms,
        output_sha256,
        match_mode: inferred.mode,
        task_id: targetTask.task_id,
        closed_count: passedObjects.length,
        passed_objects: passedObjects,
        remaining_required: afterGate.counts.required,
        gate_status: afterGate.status,
        global_status: afterGate.global_status,
        basis_id: afterGate.basis_id,
      })
    }
    if (action === 'diff-impact') {
      const baseRef = values.base || ''
      const changed = collectGitChangedPaths(resolvedValues.root, baseRef)
      const inv = await invoke(api, 'read', { section: 'inventory', limit: 500 })
      const allNodes = new Set()
      let offset = 0
      let pageRes = inv
      while (true) {
        for (const item of pageRes.items || []) allNodes.add(item.path)
        if (!pageRes.next) break
        offset = pageRes.next
        pageRes = await invoke(api, 'read', { section: 'inventory', offset, limit: 500, view: pageRes.view })
      }
      const existingChanged = changed.filter((p) => allNodes.has(p))
      const deletedOrOutside = changed.filter((p) => !allNodes.has(p))
      if (!existingChanged.length) {
        return write({
          version: VERSION,
          root: resolvedValues.root,
          base: baseRef || 'HEAD (working tree)',
          changed_files: [],
          deleted_or_outside: deletedOrOutside,
          focused_count: 0,
          downstream_count: 0,
          noise_reduction_pct: 0,
          tests_to_run: [],
          cross_lang_hits: [],
          hubs: [],
          runtime_blind_spots: [],
          coverage_gaps: [],
          focused: [],
        })
      }
      const imp = await invoke(api, 'impact', { paths: existingChanged, focus: true, compact: true, limit: 500 })
      const downCount = imp.counts?.downstream ?? 0
      const focusCount = imp.counts?.focused ?? (imp.focused || []).length
      const noiseCut = downCount ? Number((((downCount - focusCount) / downCount) * 100).toFixed(1)) : 0
      const crossLang = (imp.focused || [])
        .filter((x) => x.tier === 'contract_or_route' || x.tier === 'route_or_type_consumer')
        .map((x) => x.path)
      return write({
        version: VERSION,
        root: resolvedValues.root,
        base: baseRef || 'HEAD (working tree)',
        changed_files: existingChanged,
        deleted_or_outside: deletedOrOutside,
        focused_count: focusCount,
        downstream_count: downCount,
        noise_reduction_pct: noiseCut,
        tests_to_run: imp.tests || [],
        cross_lang_hits: distinct(crossLang),
        hubs: imp.hubs || [],
        runtime_blind_spots: imp.runtime_blind_spots || [],
        coverage_gaps: imp.coverage || [],
        focused: imp.focused || [],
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
