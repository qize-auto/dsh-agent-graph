/**
 * dsh-agent-graph core: project metadata, file indexing, heuristic reference
 * edges, staleness propagation, node queries, impact analysis and verification.
 *
 * Pure Node.js (fs/path/crypto only) so it can be unit-tested without the Host.
 */
import { invalidate, isHard, reverseEdges, downstream } from './dependents.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'

import { IGNORE_DIRS, IGNORE_FILES, TEXT_EXT, loadGraph, scanFiles, SCHEMA_VERSION } from './snapshot.js'

const TEST_PATH_RE = /(^|\/)(tests?|__tests__)\//i
const TEST_FILE_RE = /(^|\/)test_[^/]+\.py$/i
const TEST_SPEC_RE = /\.(test|spec)\.[a-z0-9]+$/i
export function isTestFile(rel) {
  return TEST_PATH_RE.test(rel) || TEST_FILE_RE.test(rel) || TEST_SPEC_RE.test(rel)
}
const KIND_BY_EXT = [
  [/\.(md|mdx|txt|rst|tex)$/i, 'doc'],
  [/\.(json|jsonl|ya?ml|toml|ini|cfg|conf|env)$/i, 'config'],
  [/\.(csv|tsv|parquet|feather)$/i, 'data'],
  [/\.(png|jpe?g|gif|webp|svg|pdf)$/i, 'asset'],
  [/\.(mp4|mov|webm|mkv|mp3|wav|m4a|ogg)$/i, 'media'],
  [/\.(js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|sql|vue|svelte)$/i, 'code'],
]

export function makeLogger(ctx) {
  let logger
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-agent-graph') : undefined
  } catch {
    logger = undefined
  }
  const call = (level, args) => {
    try {
      const fn = logger && logger[level]
      if (typeof fn === 'function') fn.call(logger, ...args)
    } catch {
      // Logging must never break the plugin.
    }
  }
  return {
    debug: (...a) => call('debug', a),
    info: (...a) => call('info', a),
    warn: (...a) => call('warn', a),
    error: (...a) => call('error', a),
  }
}

export function resolveDataDir(settings) {
  const explicit = typeof settings.dataDir === 'string' ? settings.dataDir.trim() : ''
  if (explicit) return path.resolve(explicit)
  const envHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = envHome || path.join(os.homedir(), '.dsh')
  return path.join(home, 'agent-graph')
}

export function sha1(text) {
  return crypto.createHash('sha1').update(text).digest('hex')
}

export function nowIso() {
  return new Date().toISOString()
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

export function safeSlug(value) {
  const base = String(value || 'project')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (base || 'project').slice(0, 64)
}

export function projectIdFor(root) {
  return `prj_${sha1(path.resolve(root)).slice(0, 16)}`
}

export function detectKind(rel) {
  const lower = rel.toLowerCase()
  for (const [re, kind] of KIND_BY_EXT) if (re.test(lower)) return kind
  return 'misc'
}

const ROLE_BY_KIND = { doc: '说明', config: '配置', data: '数据', code: '实现', asset: '素材', media: '媒体', claim: '结论', misc: '其他' }

export function roleFor(rel, kind) {
  if (kind === 'claim') return '结论'
  const lower = rel.toLowerCase()
  if (/(^|\/)(tests?|__tests__)\//.test(lower) || /\.(test|spec)\.[a-z0-9]+$/.test(lower) || /(^|\/)test_[^/]+\.py$/.test(lower)) return '验证'
  if (/(^|\/)(readme|architecture|contract|spec|design|adr)([.\-/]|$)/.test(lower)) return '契约/说明'
  if (/(^|\/)(package\.json|pyproject\.toml|requirements\.txt|tsconfig\.json|dockerfile|makefile)$/.test(lower) || /\.(ya?ml|toml|ini|env)$/.test(lower)) return '配置'
  return ROLE_BY_KIND[kind] || '其他'
}

// Static ESM/CJS specs: import/export ... from, side-effect import, require(), and dynamic import().
// On top of file-level imports, resolve attribute uses (import pkg; pkg.Name),
// import aliases, JS package.json main/exports, and pytest fixtures used by tests.
const JS_FROM_RE = /\b(?:import|export)\s+(?:type\s+)?((?:[\w$]+\s*,\s*)?(?:\{[^{}'";]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+))\s*from\s*['"]([^'"]+)['"]/g
const JS_BARE_IMPORT_RE = /(?:^|[^\w.$])import\s+['"]([^'"]+)['"]/g
const JS_CALL_IMPORT_RE = /(?:require|import)\s*\(\s*['"]([^'"]+)['"]/g
const JS_REQUIRE_ALIAS_RE = /(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?)?(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const PY_FROM_FULL_RE = /^\s*from\s+([.\w]+)\s+import\s+(\([^)]*\)|[^\n]+)/gm
const BARREL_RE = /(?:^|\/)(?:__init__\.py|index\.(?:js|mjs|cjs|ts|tsx|jsx))$/i
const PY_IMPORT_RE = /^\s*import\s+([^\n#]+)/gm

function isPathSpec(spec) {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../') || spec.includes('/') || spec.includes('\\')
}

function moduleCandidates(fromRel, spec) {
  if (!spec || /^[a-z]+:|^#/.test(spec)) return []
  const baseDir = path.posix.dirname(fromRel)
  const clean = spec.split('?')[0].split('#')[0].trim()
  if (!clean) return []
  const candidates = []
  const push = (value) => {
    const normalized = path.posix.normalize(value)
    if (normalized && !normalized.startsWith('..')) candidates.push(normalized)
  }
  if (/\.py$/i.test(fromRel)) {
    const dots = clean.match(/^\.+/)?.[0].length || 0
    const rest = clean.slice(dots).replace(/\./g, '/')
    if (!dots && !/^[A-Za-z_][\w.]*$/.test(clean)) return []
    if (dots && dots > fromRel.split('/').length - 1) return []
    let dir = dots ? baseDir : ''
    for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir)
    const base = path.posix.join(dir, rest)
    if (rest) push(base + '.py')
    push(path.posix.join(base, '__init__.py'))
  } else if (isPathSpec(clean)) {
    const base = path.posix.join(baseDir, clean)
    push(base)
    for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']) push(base + ext)
    for (const ext of ['.js', '.ts', '.mjs', '.cjs', '.tsx', '.jsx']) {
      push(path.posix.join(base, 'index' + ext))
    }
  }
  return candidates
}

function contentFrom(contentByRel, rel) {
  if (!contentByRel || !rel) return ''
  if (typeof contentByRel.get === 'function') return contentByRel.get(rel) || ''
  return contentByRel[rel] || ''
}

function packageMainRel(dir, pkg, nodes) {
  const tryRel = (value) => {
    if (!value || typeof value !== 'string') return ''
    const cleaned = value.split('?')[0].split('#')[0].trim().replace(/^\.\//, '')
    if (!cleaned) return ''
    const candidate = path.posix.normalize(dir === '.' ? cleaned : path.posix.join(dir, cleaned))
    if (nodes[candidate]) return candidate
    for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']) {
      if (nodes[candidate + ext]) return candidate + ext
    }
    for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']) {
      const indexed = path.posix.join(candidate, 'index' + ext)
      if (nodes[indexed]) return indexed
    }
    return ''
  }
  const pickExport = (exp) => {
    if (!exp) return ''
    if (typeof exp === 'string') return tryRel(exp)
    if (typeof exp !== 'object') return ''
    return tryRel(exp.require) || tryRel(exp.node) || tryRel(exp.default) || tryRel(exp.import)
  }
  if (pkg && pkg.exports) {
    const hit = pickExport(pkg.exports['.']) || (typeof pkg.exports === 'string' ? pickExport(pkg.exports) : '')
    if (hit) return hit
  }
  return tryRel(pkg && pkg.main) || tryRel(pkg && pkg.module) || ''
}

function packageCatalog(nodes, contentByRel) {
  const byDir = new Map()
  const byName = new Map()
  const roots = new Set()
  const catalog = { byDir, byName, roots, reexports: new Map(), bindings: new Map() }
  for (const rel of Object.keys(nodes)) {
    roots.add(rel.split('/')[0])
    if (path.posix.basename(rel) !== 'package.json') continue
    const raw = contentFrom(contentByRel, rel)
    if (!raw) continue
    let pkg
    try {
      pkg = JSON.parse(raw)
    } catch {
      continue
    }
    const dir = path.posix.dirname(rel)
    const rec = { dir, name: typeof pkg.name === 'string' ? pkg.name : '', main: packageMainRel(dir, pkg, nodes) }
    byDir.set(dir, rec)
    if (rec.name) byName.set(rec.name, rec)
  }
  return catalog
}

function packageDirOf(candidate, packages) {
  if (!packages) return null
  if (packages.byDir.has(candidate)) return packages.byDir.get(candidate)
  if (candidate === '' && packages.byDir.has('.')) return packages.byDir.get('.')
  return null
}

function parseImportedSymbols(clause) {
  if (!clause) return []
  const text = String(clause).replace(/^\(|\)$/g, '').replace(/#.*$/gm, '').trim()
  if (!text || text === '*') return []
  const symbols = []
  for (const part of text.split(',')) {
    let bits = part.trim()
    if (!bits || bits === '*' || bits.startsWith('{') || bits.startsWith('}')) continue
    bits = bits.replace(/^type\s+/, '').replace(/[{}]/g, '').trim()
    if (!bits) continue
    const match = bits.match(/^([A-Za-z_][\w]*)(?:\s+as\s+[A-Za-z_][\w]*)?$/)
    if (!match) continue
    const asMatch = bits.match(/^([A-Za-z_][\w]*)(?:\s+as\s+([A-Za-z_][\w]*))$/)
    const requested = match[1]
    const published = asMatch ? asMatch[2] : requested
    symbols.push({ requested, published })
  }
  // Brace form: { Command as Cmd, Group }
  const brace = String(clause).match(/\{([^}]*)\}/)
  if (brace) {
    for (const part of brace[1].split(',')) {
      const bits = part.trim().replace(/^type\s+/, '')
      if (!bits || bits === '*') continue
      const asMatch = bits.match(/^([A-Za-z_][\w]*)(?:\s+as\s+([A-Za-z_][\w]*))$/)
      const simple = bits.match(/^([A-Za-z_][\w]*)$/)
      if (asMatch) symbols.push({ requested: asMatch[1], published: asMatch[2] })
      else if (simple) symbols.push({ requested: simple[1], published: simple[1] })
    }
  }
  const seen = new Set()
  return symbols.filter((item) => {
    const key = `${item.requested}\0${item.published}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function jsClauseBinding(clause, spec) {
  const text = String(clause || '').trim()
  const symbols = parseImportedSymbols(text)
  let alias = ''
  const namespace = text.match(/^(?:([A-Za-z_$][\w$]*)\s*,\s*)?\*\s+as\s+([A-Za-z_$][\w$]*)$/)
  if (namespace) alias = namespace[2]
  else {
    const def = text.match(/^([A-Za-z_$][\w$]*)(?:\s*,|$)/)
    if (def && !text.startsWith('{')) alias = def[1]
  }
  return { spec, symbols, alias }
}

function parsePyImportList(clause) {
  const items = []
  const text = String(clause || '').replace(/#.*$/g, '').trim()
  if (!text) return items
  for (const part of text.split(',')) {
    const bits = part.trim()
    if (!bits) continue
    const match = bits.match(/^([.\w]+)(?:\s+as\s+([A-Za-z_][\w]*))?$/)
    if (!match) continue
    const spec = match[1]
    const alias = match[2] || spec.split('.')[0]
    items.push({ spec, symbols: [], alias })
  }
  return items
}

function importedBindings(rel, content) {
  if (!/\.(js|mjs|cjs|ts|tsx|jsx|py)$/i.test(rel)) return []
  const out = []
  const push = (item) => {
    if (!item || !item.spec) return
    out.push({ spec: item.spec, symbols: item.symbols || [], alias: item.alias || '' })
  }
  let match
  if (/\.(js|mjs|cjs|ts|tsx|jsx)$/i.test(rel)) {
    content = scanText(rel, content)
    JS_FROM_RE.lastIndex = 0
    while ((match = JS_FROM_RE.exec(content))) push(jsClauseBinding(match[1] || '', match[2]))
    JS_BARE_IMPORT_RE.lastIndex = 0
    while ((match = JS_BARE_IMPORT_RE.exec(content))) push({ spec: match[1], symbols: [], alias: '' })
    JS_REQUIRE_ALIAS_RE.lastIndex = 0
    while ((match = JS_REQUIRE_ALIAS_RE.exec(content))) {
      push({ spec: match[2], symbols: [], alias: match[1] || '' })
    }
    JS_CALL_IMPORT_RE.lastIndex = 0
    while ((match = JS_CALL_IMPORT_RE.exec(content))) push({ spec: match[1], symbols: [], alias: '' })
  }
  if (/\.py$/i.test(rel)) {
    PY_FROM_FULL_RE.lastIndex = 0
    while ((match = PY_FROM_FULL_RE.exec(content))) {
      const symbols = parseImportedSymbols(match[2] || '')
      const spec = match[1]
      // from pkg import Name — no module alias; from pkg import * also has none
      push({ spec, symbols, alias: '' })
    }
    PY_IMPORT_RE.lastIndex = 0
    while ((match = PY_IMPORT_RE.exec(content))) {
      for (const item of parsePyImportList(match[1] || '')) push(item)
    }
  }
  return out
}

// Per-index only. Fixture bodies can reuse a path with different text.
function bindingsFor(rel, content, catalog) {
  if (!catalog) return importedBindings(rel, content)
  const cached = catalog.bindings.get(rel)
  if (cached?.content === content) return cached.items
  const items = importedBindings(rel, content)
  if (!cached) catalog.bindings.set(rel, { content, items })
  return items
}

function resolveModule(fromRel, spec, nodes, packages = null) {
  if (!spec) return ''
  const candidates = moduleCandidates(fromRel, spec)
  for (const candidate of candidates) {
    if (candidate !== fromRel && nodes[candidate]) return candidate
  }
  if (packages && !/\.py$/i.test(fromRel)) {
    const dirs = new Set(candidates)
    if (isPathSpec(spec)) {
      dirs.add(path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec)))
    }
    for (const dir of dirs) {
      const rec = packageDirOf(dir, packages)
      if (rec && rec.main && rec.main !== fromRel && nodes[rec.main]) return rec.main
    }
    if (/^[A-Za-z_][\w.-]*$/.test(spec) && packages.byName.has(spec)) {
      const rec = packages.byName.get(spec)
      if (rec && rec.main && rec.main !== fromRel && nodes[rec.main]) {
        const inside = rec.dir === '.' || fromRel === rec.dir || fromRel.startsWith(`${rec.dir}/`)
        if (inside || packages.byName.size === 1) return rec.main
      }
    }
  }
  if (/\.py$/i.test(fromRel) && /^[A-Za-z_][\w.]*$/.test(spec) && !spec.endsWith('.py')) {
    const suffix = spec.replace(/\./g, '/')
    const roots = packages?.roots || new Set(Object.keys(nodes).map((candidate) => candidate.split('/')[0]))
    const sourceRoot = fromRel.split('/')[0]
    const sourceIsTest = ['tests', 'test', 'spec', '__tests__', 'testing'].includes(sourceRoot)
    const packageRoots = new Set(['src', 'lib', 'packages'])
    for (const root of roots) {
      const allowed = root === sourceRoot || packageRoots.has(root) || sourceIsTest
      if (!allowed) continue
      for (const candidate of [`${root}/${suffix}.py`, `${root}/${suffix}/__init__.py`]) {
        if (candidate !== fromRel && nodes[candidate]) return candidate
      }
    }
  }
  return ''
}

function reexportMap(barrelRel, content, nodes, packages = null) {
  const map = new Map()
  if (!content) return map
  if (packages?.reexports.has(barrelRel)) return packages.reexports.get(barrelRel)
  packages?.reexports.set(barrelRel, map)
  for (const binding of bindingsFor(barrelRel, content, packages)) {
    const target = resolveModule(barrelRel, binding.spec, nodes, packages)
    if (!target || target === barrelRel) continue
    for (const symbol of binding.symbols) {
      if (symbol.published) map.set(symbol.published, target)
    }
  }
  return map
}

function submoduleRel(packageRel, name, nodes) {
  if (!packageRel || !name || !nodes) return ''
  const dir = BARREL_RE.test(packageRel) ? path.posix.dirname(packageRel) : path.posix.dirname(packageRel)
  const bases = []
  if (BARREL_RE.test(packageRel)) bases.push(dir)
  else {
    bases.push(packageRel.replace(/\.[^.]+$/, ''))
    bases.push(dir)
  }
  const seen = new Set()
  for (const base of bases) {
    const candidates = [
      `${base}/${name}.py`,
      `${base}/${name}/__init__.py`,
      `${base}/${name}.js`,
      `${base}/${name}.mjs`,
      `${base}/${name}.cjs`,
      `${base}/${name}.ts`,
      `${base}/${name}.tsx`,
      `${base}/${name}.jsx`,
      `${base}/${name}/index.js`,
      `${base}/${name}/index.mjs`,
      `${base}/${name}/index.cjs`,
      `${base}/${name}/index.ts`,
    ]
    for (const candidate of candidates) {
      const normalized = path.posix.normalize(candidate)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      if (nodes[normalized]) return normalized
    }
  }
  return ''
}

function aliasModuleFor(binding, fromRel, nodes, packages) {
  if (!binding || !binding.alias) return ''
  const resolved = resolveModule(fromRel, binding.spec, nodes, packages)
  if (binding.spec && binding.spec.includes('.') && !isPathSpec(binding.spec) && binding.spec.split('.')[0] === binding.alias) {
    return resolveModule(fromRel, binding.alias, nodes, packages) || resolved
  }
  return resolved
}

function scanText(rel, content) {
  if (/\.py$/i.test(rel)) return String(content || '').replace(/[ \t]+#.*$/gm, '')
  return String(content || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\'"])\/\/.*$/gm, '$1')
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Deterministic import edges: much higher precision than token/basename matching. */
export function staticImportEdges(rel, content, nodes, contentByRel = null, packages = packageCatalog(nodes, contentByRel)) {
  const edges = []
  const seen = new Set()
  const push = (to, confidence = 0.85) => {
    if (!to || to === rel || seen.has(to)) return
    seen.add(to)
    edges.push({ from: rel, to, type: 'imports', provenance: 'static', confidence })
  }
  for (const binding of bindingsFor(rel, content, packages)) {
    const resolved = resolveModule(rel, binding.spec, nodes, packages)
    if (/\.py$/i.test(rel) && (/^\.+$/.test(binding.spec) || resolved.endsWith('/__init__.py'))) {
      const prefix = binding.spec.endsWith('.') ? binding.spec : binding.spec + '.'
      for (const symbol of binding.symbols) {
        push(resolveModule(rel, prefix + symbol.requested, nodes, packages))
      }
    }
    if (!resolved) continue
    push(resolved)
    if (!binding.symbols.length || !BARREL_RE.test(resolved) || !contentByRel) continue
    const barrelContent = contentFrom(contentByRel, resolved)
    if (!barrelContent) continue
    const published = reexportMap(resolved, barrelContent, nodes, packages)
    for (const symbol of binding.symbols) {
      const target = published.get(symbol.requested)
      if (target) push(target, 0.8)
    }
  }
  return edges
}

/** Attribute / alias uses: `import pkg` then `pkg.Name` or `pkg.sub`. */
export function staticUseEdges(rel, content, nodes, contentByRel = null, packages = packageCatalog(nodes, contentByRel)) {
  const edges = []
  const seen = new Set()
  const push = (to, confidence = 0.8) => {
    if (!to || to === rel || seen.has(to)) return
    seen.add(to)
    edges.push({ from: rel, to, type: 'imports', provenance: 'static', confidence })
  }
  const aliases = []
  const seenAlias = new Set()
  for (const binding of bindingsFor(rel, content, packages)) {
    const moduleRel = aliasModuleFor(binding, rel, nodes, packages)
    if (!binding.alias || !moduleRel) continue
    const key = `${binding.alias}\0${moduleRel}`
    if (seenAlias.has(key)) continue
    seenAlias.add(key)
    aliases.push({ alias: binding.alias, moduleRel })
  }
  const text = scanText(rel, content)
  for (const item of aliases) {
    const pattern = new RegExp(`\\b${escapeRegExp(item.alias)}\\.([A-Za-z_][\\w]*)`, 'g')
    const names = new Set()
    let match
    while ((match = pattern.exec(text))) names.add(match[1])
    if (!names.size) continue
    const barrelContent = contentFrom(contentByRel, item.moduleRel)
    const published = reexportMap(item.moduleRel, barrelContent, nodes, packages)
    for (const name of names) {
      if (published.has(name)) push(published.get(name))
      const sub = submoduleRel(item.moduleRel, name, nodes)
      if (sub) push(sub)
    }
  }
  return edges
}

function splitTopLevel(text, sep) {
  const parts = []
  let current = ''
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  for (const char of String(text || '')) {
    if (char === '(') depthParen += 1
    else if (char === ')') depthParen = Math.max(0, depthParen - 1)
    else if (char === '{') depthBrace += 1
    else if (char === '}') depthBrace = Math.max(0, depthBrace - 1)
    else if (char === '[') depthBracket += 1
    else if (char === ']') depthBracket = Math.max(0, depthBracket - 1)
    if (char === sep && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      parts.push(current)
      current = ''
    } else current += char
  }
  if (current.trim()) parts.push(current)
  return parts
}

function paramNames(signature) {
  let text = String(signature || '').trim()
  text = text.replace(/^\(/, '').replace(/\)\s*(->[^:]*)?:?\s*$/s, '')
  text = text.replace(/#.*$/gm, '')
  const names = []
  for (const raw of splitTopLevel(text, ',')) {
    let part = raw.trim()
    if (!part || part === '*' || part === '/') continue
    part = part.replace(/^\*+/, '').trim()
    const match = part.match(/^([A-Za-z_][\w]*)/)
    if (match && match[1] !== 'self' && match[1] !== 'cls') names.push(match[1])
  }
  return names
}

function parsePythonDefBlocks(content) {
  const lines = String(content || '').split(/\r?\n/)
  const blocks = []
  for (let i = 0; i < lines.length; i += 1) {
    const start = lines[i].match(/^(\s*)def\s+([A-Za-z_][\w]*)\s*\(/)
    if (!start) continue
    const indent = start[1]
    const name = start[2]
    let endSig = i
    while (endSig < lines.length && endSig < i + 24) {
      if (/\)\s*(->[^:#]*)?:\s*(#.*)?$/.test(lines[endSig]) || /\)\s*(->[^:#]*)?:?\s*$/.test(lines[endSig])) break
      endSig += 1
    }
    if (endSig >= lines.length) endSig = Math.min(i + 24, lines.length - 1)
    const signature = lines.slice(i, endSig + 1).join('\n').replace(/^(\s*)def\s+[A-Za-z_][\w]*\s*/, '')
    const body = []
    let k = endSig + 1
    while (k < lines.length) {
      if (!lines[k].trim()) {
        body.push(lines[k])
        k += 1
        continue
      }
      const nextIndent = (lines[k].match(/^(\s*)/) || ['', ''])[1]
      if (nextIndent.length <= indent.length) break
      body.push(lines[k])
      k += 1
    }
    blocks.push({
      name,
      params: paramNames(signature),
      body: body.join('\n'),
      startLine: i,
      endLine: k - 1,
    })
    i = endSig
  }
  return { lines, blocks }
}

function isPytestFixtureDecorated(lines, defLine) {
  for (let i = defLine - 1; i >= 0 && i >= defLine - 40; i -= 1) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    if (/@pytest\.fixture\b/.test(trimmed)) return true
    if (trimmed.startsWith('@')) continue
    if (
      /^(params|ids|scope|autouse|name)\s*=/.test(trimmed)
      || trimmed.startsWith(')')
      || trimmed.startsWith('(')
      || trimmed.endsWith(',')
      || trimmed.endsWith('(')
      || trimmed.endsWith('[')
      || trimmed.endsWith('{')
      || trimmed.startsWith(']')
      || trimmed.startsWith('}')
    ) continue
    break
  }
  return false
}

function identifiersIn(text) {
  return [...new Set(String(text || '').match(/\b[A-Za-z_][\w]*\b/g) || [])]
}

function resolveImportedName(fromRel, content, name, nodes, packages, contentByRel) {
  const targets = new Set()
  for (const binding of bindingsFor(fromRel, content, packages)) {
    if (binding.alias !== name && !binding.symbols.some((symbol) => symbol.published === name)) continue
    const resolved = resolveModule(fromRel, binding.spec, nodes, packages)
    if (binding.alias === name && resolved) targets.add(resolved)
    for (const symbol of binding.symbols) {
      if (symbol.published !== name || !resolved) continue
      targets.add(resolved)
      if (BARREL_RE.test(resolved) && contentByRel) {
        const published = reexportMap(resolved, contentFrom(contentByRel, resolved), nodes, packages)
        if (published.has(symbol.requested)) targets.add(published.get(symbol.requested))
      }
    }
  }
  return [...targets]
}

function buildFixtureIndex(nodes, contentByRel, packages) {
  const byRel = new Map()
  if (!nodes || !contentByRel) return byRel
  for (const rel of Object.keys(nodes)) {
    if (!/(^|\/)conftest\.py$/i.test(rel)) continue
    const content = contentFrom(contentByRel, rel)
    if (!content) continue
    const { lines, blocks } = parsePythonDefBlocks(content)
    const fixtures = new Map()
    for (const block of blocks) {
      if (!isPytestFixtureDecorated(lines, block.startLine)) continue
      const targets = new Set()
      for (const ident of identifiersIn(block.body)) {
        for (const target of resolveImportedName(rel, content, ident, nodes, packages, contentByRel)) {
          targets.add(target)
        }
      }
      for (const edge of staticUseEdges(rel, block.body, nodes, contentByRel, packages)) targets.add(edge.to)
      fixtures.set(block.name, { targets: [...targets], params: block.params })
    }
    for (const info of fixtures.values()) {
      for (const param of info.params) {
        const dep = fixtures.get(param)
        if (!dep) continue
        for (const target of dep.targets) {
          if (!info.targets.includes(target)) info.targets.push(target)
        }
      }
    }
    byRel.set(rel, fixtures)
  }
  return byRel
}

function ancestorConftests(rel, fixtureIndex) {
  const parts = rel.split('/')
  const found = []
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const dir = parts.slice(0, i).join('/')
    const candidate = dir ? `${dir}/conftest.py` : 'conftest.py'
    if (fixtureIndex.has(candidate)) found.push(candidate)
  }
  return found
}

export function staticFixtureEdges(rel, content, nodes, fixtureIndex) {
  if (!fixtureIndex || !isTestFile(rel) || !/\.py$/i.test(rel)) return []
  if (/(^|\/)conftest\.py$/i.test(rel)) return []
  const available = new Map()
  for (const conf of ancestorConftests(rel, fixtureIndex)) {
    for (const [name, info] of fixtureIndex.get(conf) || []) {
      if (!available.has(name)) available.set(name, info.targets || [])
    }
  }
  if (!available.size) return []
  const { blocks } = parsePythonDefBlocks(content)
  const used = new Set()
  for (const block of blocks) {
    for (const param of block.params) {
      if (available.has(param)) used.add(param)
    }
  }
  const edges = []
  const seen = new Set()
  for (const name of used) {
    for (const to of available.get(name) || []) {
      if (!to || to === rel || seen.has(to)) continue
      seen.add(to)
      edges.push({ from: rel, to, type: 'imports', provenance: 'static', confidence: 0.8 })
    }
  }
  return edges
}

function cleanSummary(text) {
  return String(text || '').replace(/[#>*`_\[\]|]/g, ' ').replace(/\s+/g, ' ').trim()
}

/** One-line "what is this file for" summary. */
export function purposeForText(rel, kind, content) {
  const base = path.basename(rel)
  const text = String(content || '')
  if (kind === 'doc') {
    const lines = text.split(/\r?\n/)
    let title = ''
    let summary = ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (!title && /^#{1,3}\s+/.test(trimmed)) {
        title = trimmed.replace(/^#{1,3}\s+/, '')
        continue
      }
      if (!summary && /^([-*+]|\d+\.)\s+/.test(trimmed)) {
        summary = trimmed.replace(/^([-*+]|\d+\.)\s+/, '')
        continue
      }
      if (!summary && !/^[#|>!]/.test(trimmed)) summary = trimmed
      if (title && summary) break
    }
    const value = [title, summary].filter(Boolean).join('：')
    return cleanSummary(value || base).slice(0, 160)
  }
  if (kind === 'code') {
    const block = text.match(/\/\*+([\s\S]*?)\*\//)
    let comment = block ? cleanSummary(block[1]) : ''
    if (!comment) {
      const comments = text.split(/\r?\n/).slice(0, 14)
        .map((line) => line.trim())
        .filter((line) => /^(\/\/|#|\*)/.test(line))
        .map((line) => line.replace(/^(\/\/|#|\*)\s?/, ''))
      comment = cleanSummary(comments.join(' '))
    }
    const exported = [...text.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z0-9_$]+)/g)]
      .slice(0, 3)
      .map((match) => match[1])
    const bits = [comment.slice(0, 110)]
    if (exported.length) bits.push('导出 ' + exported.join(', '))
    return cleanSummary(bits.filter(Boolean).join('；') || `实现 ${base}`).slice(0, 160)
  }
  if (kind === 'config') {
    if (/\.json$/i.test(rel)) {
      try {
        const parsed = JSON.parse(text)
        return cleanSummary('配置：' + Object.keys(parsed).slice(0, 8).join(', ')).slice(0, 160)
      } catch {
        // Fall through to key scan.
      }
    }
    const keys = [...text.matchAll(/^([A-Za-z0-9_.-]+)\s*:/gm)].slice(0, 8).map((match) => match[1])
    return cleanSummary('配置：' + (keys.join(', ') || base)).slice(0, 160)
  }
  if (kind === 'data') {
    const lines = text ? text.split(/\r?\n/).length : 0
    return `数据文件：${lines} 行 / ${text.length} 字符`
  }
  return `${ROLE_BY_KIND[kind] || kind}：${base}`
}

export function sessionIdOf(session) {
  if (!session) return ''
  return session.id ?? session.sessionId ?? ''
}

const COMMON_BASENAMES = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json',
  'readme.md', 'readme', 'index.js', 'index.ts', 'index.tsx', 'main.js', 'main.ts',
  'config.js', 'config.ts', 'config.json', 'settings.json', 'setup.py', '__init__.py',
  'license', 'license.md', 'changelog.md', 'dockerfile', 'makefile', 'cargo.toml',
  'go.mod', 'requirements.txt', 'pyproject.toml', '.gitignore', '.env.example',
])

/**
 * One project graph: metadata, graph snapshot and a bounded event tail.
 */
export class ProjectStore {
  constructor(root, dataDir, options) {
    this.root = path.resolve(root)
    this.id = projectIdFor(this.root)
    this.dir = path.join(dataDir, 'projects', this.id)
    this.options = options
    fs.mkdirSync(this.dir, { recursive: true })
    const metaFile = path.join(this.dir, 'project.json')
    let meta = readJson(metaFile, null)
    if (!meta || typeof meta !== 'object') {
      meta = {
        schema_version: '1.0',
        project_id: this.id,
        name: path.basename(this.root) || 'project',
        slug: safeSlug(path.basename(this.root)),
        root: this.root,
        created_at: nowIso(),
        last_index_at: 0,
      }
      writeJsonAtomic(metaFile, meta)
    }
    this.meta = meta
    this.graph = loadGraph(path.join(this.dir, 'graph.json'), this.meta.last_index_at)
    this.events = []
    this.dirty = false
    this.lastIndexAt = Number(this.graph.lastIndexAt) || 0
    this.truncated = Boolean(this.graph.truncated)
    this.loadEvents()
  }

  loadEvents() {
    try {
      const file = path.join(this.dir, 'events.jsonl')
      if (!fs.existsSync(file)) return
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').slice(-80)
      for (const line of lines) {
        try {
          this.events.push(JSON.parse(line))
        } catch {
          // Skip a torn line.
        }
      }
    } catch {
      // Event tail is diagnostics only.
    }
  }

  appendEvent(type, data) {
    const event = { seq: (this.events.at(-1)?.seq ?? 0) + 1, ts: nowIso(), type, data }
    this.events.push(event)
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200)
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      fs.appendFileSync(path.join(this.dir, 'events.jsonl'), `${JSON.stringify(event)}\n`)
    } catch {
      // Journal is best effort.
    }
  }

  assertCurrent() {
    const file = path.join(this.dir, 'graph.json')
    if (this.graph.revision || fs.existsSync(file)) {
      const disk = loadGraph(file, true)
      if (disk.revision !== this.graph.revision) throw Error('graph changed in another writer; reopen project')
    }
  }

  save() {
    const lock = path.join(this.dir, 'graph.write-lock')
    const fd = fs.openSync(lock, 'wx')
    try {
      this.assertCurrent()
      const next = { ...this.graph, schemaVersion: SCHEMA_VERSION, revision: crypto.randomUUID(),
        lastIndexAt: this.lastIndexAt, truncated: this.truncated }
      const meta = { ...this.meta, last_index_at: this.lastIndexAt, updated_at: nowIso() }
      writeJsonAtomic(path.join(this.dir, 'project.json'), meta)
      writeJsonAtomic(path.join(this.dir, 'graph.json'), next)
      this.graph = next
      this.meta = meta
    } finally {
      fs.closeSync(fd)
      fs.unlinkSync(lock)
    }
  }

  counts() {
    const counts = { files: 0, edges: this.graph.edges.length, verified: 0, unverified: 0, stale: 0, missing: 0, legacy: 0, deferred: 0 }
    for (const node of Object.values(this.graph.nodes)) {
      counts.files += 1
      if (node.state === 'legacy-unverified') counts.legacy += 1
      if (node.deferred && node.state !== 'deferred') counts.deferred += 1
      if (counts[node.state] !== undefined && node.state !== 'legacy-unverified') counts[node.state] += 1
    }
    return counts
  }

  detectTestCommand() {
    try {
      const pkgPath = path.join(this.root, 'package.json')
      if (fs.existsSync(pkgPath)) {
        const pkg = readJson(pkgPath, {})
        const script = pkg && pkg.scripts && pkg.scripts.test
        if (typeof script === 'string' && script.trim() && !/no test specified/i.test(script)) {
          return { command: 'npm', args: ['test', '--silent'], source: 'package.json#scripts.test', label: script }
        }
      }
      const venvPython = process.platform === 'win32'
        ? path.join(this.root, '.venv', 'Scripts', 'python.exe')
        : path.join(this.root, '.venv', 'bin', 'python')
      const hasPytest = fs.existsSync(path.join(this.root, 'pytest.ini'))
        || fs.existsSync(path.join(this.root, 'pyproject.toml'))
        || fs.existsSync(path.join(this.root, 'tox.ini'))
        || fs.existsSync(path.join(this.root, 'tests'))
      if (hasPytest) {
        return { command: fs.existsSync(venvPython) ? venvPython : 'python', args: ['-m', 'pytest', '-q'], source: 'pytest', label: 'pytest -q' }
      }
      if (fs.existsSync(path.join(this.root, 'Cargo.toml'))) {
        return { command: 'cargo', args: ['test', '--quiet'], source: 'Cargo.toml', label: 'cargo test' }
      }
      if (fs.existsSync(path.join(this.root, 'go.mod'))) {
        return { command: 'go', args: ['test', './...'], source: 'go.mod', label: 'go test ./...' }
      }
      if (fs.existsSync(path.join(this.root, 'Makefile'))) {
        const makefile = fs.readFileSync(path.join(this.root, 'Makefile'), 'utf8')
        if (/^test\s*:/m.test(makefile)) return { command: 'make', args: ['test'], source: 'Makefile#test', label: 'make test' }
      }
    } catch {
      return null
    }
    return null
  }

  /** Reindex immediately when writes have marked the graph dirty. Fail closed on error. */
  refreshIfDirty(rescan = false) {
    if (!this.dirty && !rescan) return { refreshed: false, ok: true }
    try {
      if (!this.lastIndexAt && this.options.autoIndex === false) throw Error('manual index required')
      const result = this.reindex({ ifChanged: true })
      this.dirty = false
      return { refreshed: !result.unchanged, ok: true }
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      return { refreshed: false, ok: false, error: message }
    }
  }

  gate({ rescan = true } = {}) {
    const refresh = this.refreshIfDirty(rescan)
    if (!refresh.ok) {
      const failed = this.counts()
      failed.softStale = 0
      failed.hardStale = 0
      return {
        status: 'block',
        reasons: [`graph is dirty and reindex failed${refresh.error ? `: ${refresh.error}` : ''}`],
        counts: failed,
        refreshFailed: true,
      }
    }
    const counts = this.counts()
    const reasons = []
    let softStale = 0
    let hardStale = 0
    for (const node of Object.values(this.graph.nodes)) {
      if (node.state !== 'stale') continue
      if (!isHard(node.invalidatedByProvenance)) softStale += 1
      else hardStale += 1
    }
    counts.softStale = softStale
    counts.hardStale = hardStale
    const strictInferred = this.gateStrictInferred === true
    const blockingStale = strictInferred ? counts.stale : hardStale
    if (blockingStale) reasons.push(`${blockingStale} stale node(s) need re-verification`)
    if (softStale && !strictInferred) reasons.push(`${softStale} inferred-only stale node(s) are warnings, not blocks`)
    if (counts.missing) reasons.push(`${counts.missing} missing node(s) still referenced`)
    if (this.truncated) reasons.push('incomplete index: ' + JSON.stringify(this.graph.limits || {}))
    if (counts.deferred) reasons.push(counts.deferred + ' previously indexed file(s) now outside scan')
    if (!counts.files) reasons.push('no indexed artifacts')
    const status = blockingStale || counts.missing || this.truncated || counts.deferred || !counts.files
      ? 'block'
      : counts.unverified || counts.legacy || counts.deferred || softStale
        ? 'warn'
        : 'pass'
    return { status, reasons, counts }
  }

  topStale(limit = 8) {
    return Object.values(this.graph.nodes)
      .filter((n) => n.state === 'stale' || n.state === 'missing')
      .sort((a, b) => (b.changedAt || 0) - (a.changedAt || 0))
      .slice(0, Math.max(0, limit))
      .map((n) => ({ path: n.rel, state: n.state, kind: n.kind }))
  }

  collectFiles() {
    return scanFiles(this.root, this.options)
  }

  buildEdges(files) {
    const nodes = this.graph.nodes
    const byBase = new Map()
    for (const rel of Object.keys(nodes)) {
      const base = rel.split('/').pop()
      if (!base || base.length < 3) continue
      if (!byBase.has(base)) byBase.set(base, [])
      const list = byBase.get(base)
      if (list.length < 24) list.push(rel)
    }
    const edges = []
    const seen = new Set()
    const tokenRe = /[A-Za-z0-9_][A-Za-z0-9_./\\-]{2,120}/g
    const contentByRel = new Map(files.filter(f => !f.binary).map(f => [f.rel, f.content]))
    const packages = packageCatalog(nodes, contentByRel)
    const fixtureIndex = buildFixtureIndex(nodes, contentByRel, packages)
    const add = (edge) => {
      const key = edge.from + '\0' + edge.to
      if (seen.has(key)) return
      if (edges.length >= this.options.maxEdges) {
        this.graph.limits.maxEdges = edge.from
        return
      }
      seen.add(key)
      edges.push(edge)
    }
    // Keep deterministic imports before optional text hints when near the cap.
    for (const [rel, content] of contentByRel) {
      for (const edge of staticImportEdges(rel, content, nodes, contentByRel, packages)) add(edge)
      for (const edge of staticUseEdges(rel, content, nodes, contentByRel, packages)) add(edge)
      for (const edge of staticFixtureEdges(rel, content, nodes, fixtureIndex)) add(edge)
      if (this.graph.limits.maxEdges) return edges
    }
    for (const [rel, content] of contentByRel) {
      const tokens = content.slice(0, 131072).match(tokenRe) || []
      let used = 0
      for (const token of tokens) {
        if (used >= 3000 || this.graph.limits.maxEdges) break
        used += 1
        const normalized = token.replace(/\\/g, '/').replace(/^\.\//, '')
        const base = normalized.split('/').pop()
        const candidates = new Set()
        // A path-like mention is trusted when it resolves to an indexed node.
        if (normalized.includes('/') && nodes[normalized] && normalized !== rel) {
          candidates.add(normalized)
        }
        // A bare basename is only trusted when it is unique in the project and
        // not a generic file name (package.json, index.js, README...).
        if (
          !normalized.includes('/') &&
          base &&
          base.length >= 4 &&
          !COMMON_BASENAMES.has(base.toLowerCase()) &&
          byBase.has(base) &&
          byBase.get(base).length === 1
        ) {
          for (const candidate of byBase.get(base)) if (candidate !== rel) candidates.add(candidate)
        }
        for (const target of candidates) {
          add({ from: rel, to: target, type: 'references', provenance: 'inferred', confidence: 0.4 })
        }
      }
    }
    return edges
  }

  /** Map test files to the source files they import (or, failing that, by name). */
  buildTestMapping() {
    const nodes = this.graph.nodes
    const testRels = Object.keys(nodes).filter((rel) => isTestFile(rel))
    const baseOf = (rel) => {
      let base = rel.split('/').pop()
      base = base.replace(/\.(test|spec)\.[a-z0-9]+$/i, '').replace(/^test_/, '').replace(/\.(py|js|ts|mjs|cjs|tsx|jsx)$/i, '')
      return base.toLowerCase()
    }
    const edgeMap = new Map()
    const imports = new Map()
    for (const edge of this.graph.edges || []) {
      if ((edge.provenance === 'static' || edge.type === 'imports') && nodes[edge.to] && !isTestFile(edge.to)) {
        if (!imports.has(edge.from)) imports.set(edge.from, new Set())
        imports.get(edge.from).add(edge.to)
      }
      if (edge.type === 'verifies' && edge.provenance === 'tests') continue
      ProjectStore.mergeEdge(edgeMap, edge)
    }
    const byBase = new Map()
    for (const rel of Object.keys(nodes)) {
      if (isTestFile(rel)) continue
      const base = baseOf(rel)
      if (!base || base.length < 3) continue
      if (!byBase.has(base)) byBase.set(base, [])
      byBase.get(base).push(rel)
    }
    let importBacked = 0
    let named = 0
    for (const test of testRels) {
      const backed = imports.has(test)
      if (!backed && (!nodes[test].size || COMMON_BASENAMES.has(path.posix.basename(test).toLowerCase()))) continue
      const targets = imports.get(test) || (byBase.get(baseOf(test)) || []).slice(0, 2)
      for (const target of targets) {
        if (edgeMap.size >= this.options.maxEdges) {
          this.graph.limits.maxEdges ||= test
          break
        }
        ProjectStore.mergeEdge(edgeMap, {
          from: test, to: target, type: 'verifies', provenance: 'tests', confidence: backed ? 0.85 : 0.5,
        })
        if (backed) importBacked += 1
        else named += 1
      }
    }
    this.graph.edges = [...edgeMap.values()]
    return {
      testFiles: testRels.length,
      testEdges: importBacked + named,
      importBacked,
      named,
    }
  }

  reindex(meta = {}) {
    const previous = this.graph
    const started = Date.now()
    try {
      this.assertCurrent()
      const scan = this.collectFiles()
      if (meta.ifChanged && this.lastIndexAt && previous.fingerprint === scan.fingerprint) {
        return { ok: true, unchanged: true }
      }
      this.graph = { ...previous, fingerprint: scan.fingerprint, limits: scan.limits }
      return this.indexSnapshot(scan.files, meta, started)
    } catch (error) {
      this.graph = previous
      this.lastIndexAt = previous.lastIndexAt || 0
      this.truncated = Boolean(previous.truncated)
      this.dirty = true
      throw error
    }
  }

  indexSnapshot(files, meta, started) {
    const actor = meta && meta.actor ? String(meta.actor) : 'system'
    const sessionId = meta && meta.sessionId ? String(meta.sessionId) : ''
    try {
      this.archiveSnapshot()
    } catch {
      // History is best effort.
    }
    const previous = { ...this.graph.nodes }
    const previousEdges = this.graph.recoveryEdges || this.graph.edges
    const aliases = { ...this.graph.duplicateAliases }
    const byPath = new Map(files.map(f => [f.rel, f]))
    for (const [rel, canonical] of Object.entries(aliases)) {
      if (previous[canonical]) previous[rel] = previous[canonical]
      if (!byPath.has(rel) || byPath.get(rel).hash !== byPath.get(canonical)?.hash) delete aliases[rel]
    }
    this.graph.duplicateAliases = aliases
    const nodes = Object.create(null)
    const changes = []
    const changed = []
    const added = []
    for (const info of files) {
      const { binary, content, size, hash } = info
      const kind = detectKind(info.rel)
      const prev = Object.hasOwn(previous, info.rel) ? previous[info.rel] : undefined
      let state = 'unverified'
      if (prev) {
        state = prev.state === 'verified' ? 'verified' : prev.state || 'unverified'
        if (prev.hash !== hash) {
          state = 'stale'
          changed.push(info.rel)
        }
      } else {
        added.push(info.rel)
      }
      const hashChanged = Boolean(prev && prev.hash !== hash)
      const ext = path.extname(info.rel).toLowerCase()
      nodes[info.rel] = {
        id: info.rel,
        rel: info.rel,
        kind,
        role: roleFor(info.rel, kind),
        purpose: prev && !hashChanged && prev.purpose
          ? prev.purpose
          : (binary
            ? `媒体文件（${ext.replace('.', '') || 'binary'}，${(size / 1024).toFixed(1)} KiB）`
            : purposeForText(info.rel, kind, content)),
        media: binary,
        hash,
        size,
        mtime: info.mtime,
        state,
        changedAt: hashChanged ? Date.now() : prev?.changedAt || Date.now(),
        verifiedHash: prev?.verifiedHash || '',
        verifiedAt: prev?.verifiedAt || 0,
        staleAt: hashChanged ? Date.now() : prev?.staleAt || 0,
        invalidatedBy: hashChanged ? 'self' : prev?.invalidatedBy || '',
        invalidatedDistance: hashChanged ? 0 : prev?.invalidatedDistance,
        invalidatedByProvenance: hashChanged ? 'self' : prev?.invalidatedByProvenance || '',
      }
      if (!prev) changes.push({ type: 'added', path: info.rel, toHash: hash, toState: state, actor, sessionId })
      else if (prev.hash !== hash) {
        changes.push({
          type: 'changed',
          path: info.rel,
          fromHash: prev.hash,
          toHash: hash,
          fromState: prev.state,
          toState: state,
          actor,
          sessionId,
        })
      }
    }
    // Keep synthetic nodes (LLM claims) that have no file on disk.
    for (const [rel, node] of Object.entries(previous)) {
      if (!nodes[rel] && (node.synthetic || node.kind === 'claim' || (node.legacy && !node.hash))) {
        nodes[rel] = { ...node }
      }
    }
    const removed = []
    for (const rel of Object.keys(previous)) {
      if (nodes[rel]) continue
      if (!fs.existsSync(path.join(this.root, rel))) {
        // File is really gone: drop the node rather than keeping a ghost that
        // can never be verified back into a truthful state.
        removed.push(rel)
        changes.push({ type: 'removed', path: rel, fromHash: previous[rel].hash, fromState: previous[rel].state, actor, sessionId })
        continue
      }
      nodes[rel] = { ...previous[rel], deferred: true,
        state: previous[rel].state === 'stale' ? 'stale' : 'unverified' }
    }
    this.graph.nodes = nodes
    // Resolve imports against all physical names before folding duplicates.
    const redirect = (rel) => aliases[rel] || rel
    const generated = this.buildEdges(files)
    for (const duplicate of Object.keys(aliases)) delete nodes[duplicate]
    const inferred = generated.map((edge) => ({
      ...edge,
      from: redirect(edge.from),
      to: redirect(edge.to),
    })).filter((edge) => edge.from !== edge.to && nodes[edge.from] && nodes[edge.to])
    // Keep the last known dependencies until a complete scan can replace them.
    // Otherwise an intervening edit could be forgotten while a file is deferred.
    const keptObserved = (this.graph.edges || []).filter(
      (edge) => nodes[edge.from] && nodes[edge.to] && (nodes[edge.from].deferred ||
        (edge.provenance && edge.provenance !== 'inferred' && edge.provenance !== 'static' && edge.type !== 'imports')),
    )
    const contracts = (this.options.contracts || [])
      .filter(e => nodes[e.from] && nodes[e.to])
      .map(({ from, to }) => ({ from, to, type: 'contract', provenance: 'declared', confidence: 1 }))
    const seenEdges = new Set()
    const merged = []
    for (const edge of [...contracts, ...keptObserved, ...inferred]) {
      if (edge.type === 'verifies' && edge.provenance === 'tests') continue
      const key = `${edge.from}\u0000${edge.to}\u0000${edge.type || 'references'}`
      if (seenEdges.has(key)) continue
      if (merged.length >= this.options.maxEdges) {
        this.graph.limits.maxEdges ||= edge.from
        // Preserve previously declared and observed evidence on a reduced budget.
        if (edge.provenance === 'static' || edge.provenance === 'inferred') continue
      }
      seenEdges.add(key)
      merged.push(edge)
    }
    this.graph.edges = merged
    const testMapping = this.buildTestMapping()
    const truncated = Object.keys(this.graph.limits).length > 0
    this.truncated = truncated
    this.lastIndexAt = Math.max(Date.now(), this.lastIndexAt + 1)
    // An edge cap may temporarily hide a whole path. Preserve the last complete
    // relationships for deletions and replay edits once coverage returns.
    const capped = Boolean(this.graph.limits.maxEdges)
    const pending = [...new Set([...(this.graph.pendingChanges || []), ...changed, ...removed])]
    this.graph.pendingChanges = capped ? pending : []
    if (capped) this.graph.recoveryEdges = previousEdges
    else delete this.graph.recoveryEdges
    invalidate(nodes, this.graph.edges, previousEdges, pending, added, pending.filter(rel => !nodes[rel]))
    this.save()
    this.dirty = false
    this.appendChanges(changes)
    this.appendEvent('index.completed', {
      files: files.length,
      edges: this.graph.edges.length,
      changed: changed.length,
      added: added.length,
      removed: removed.length,
      truncated,
      ms: Date.now() - started,
    })
    return {
      ok: true,
      limits: this.graph.limits,
      files: files.length,
      edges: this.graph.edges.length,
      changed: changed.length,
      added: added.length,
      removed: removed.length,
      stale: this.counts().stale,
      truncated,
      testMapping,
      ms: Date.now() - started,
    }
  }

  ensureIndexed() {
    if (this.options.autoIndex && (!this.lastIndexAt || Object.keys(this.graph.nodes).length === 0)) {
      return this.reindex()
    }
    return null
  }

  // ------------------------------------------------------------- history ---

  snapshotDir() {
    return path.join(this.dir, 'snapshots')
  }

  /** Persist the current graph state before it is replaced by a reindex. */
  archiveSnapshot() {
    if (!this.lastIndexAt || !Object.keys(this.graph.nodes).length) return null
    const dir = this.snapshotDir()
    fs.mkdirSync(dir, { recursive: true })
    const ts = this.lastIndexAt
    const payload = {
      ts,
      nodes: Object.fromEntries(
        Object.entries(this.graph.nodes).map(([rel, node]) => [rel, { state: node.state, kind: node.kind }]),
      ),
      edges: this.graph.edges.map((edge) => [edge.from, edge.to]),
    }
    writeJsonAtomic(path.join(dir, `${ts}.json`), payload)
    try {
      const files = fs
        .readdirSync(dir)
        .filter((name) => /^\d+\.json$/.test(name))
        .sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)))
      while (files.length > 15) {
        const oldest = files.shift()
        try {
          fs.unlinkSync(path.join(dir, oldest))
        } catch {
          // Ignore a racing removal.
        }
      }
    } catch {
      // Pruning is best effort.
    }
    return ts
  }

  history() {
    const out = []
    try {
      const dir = this.snapshotDir()
      if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir)) {
          if (!/^\d+\.json$/.test(name)) continue
          const ts = Number(name.slice(0, -5))
          if (Number.isFinite(ts)) out.push(ts)
        }
      }
    } catch {
      // Ignore unreadable history.
    }
    out.sort((a, b) => a - b)
    if (this.lastIndexAt) out.push(this.lastIndexAt)
    return [...new Set(out)]
  }

  /** One snapshot, or the live graph when `ts` matches the current index time. */
  snapshot(ts) {
    const wanted = Number(ts)
    if (wanted && wanted === this.lastIndexAt) {
      return {
        ts: wanted,
        nodes: Object.fromEntries(
          Object.entries(this.graph.nodes).map(([rel, node]) => [rel, { state: node.state, kind: node.kind }]),
        ),
        edges: this.graph.edges.map((edge) => [edge.from, edge.to]),
        current: true,
      }
    }
    try {
      const file = path.join(this.snapshotDir(), `${wanted}.json`)
      const raw = readJson(file, null)
      if (!raw || !raw.nodes) return null
      return { ts: wanted, nodes: raw.nodes, edges: raw.edges || [], current: false }
    } catch {
      return null
    }
  }

  diff(fromTs, toTs) {
    const from = this.snapshot(fromTs) || { nodes: {}, edges: [] }
    const to = this.snapshot(toTs) || { nodes: {}, edges: [] }
    const fromNodes = from.nodes || {}
    const toNodes = to.nodes || {}
    const added = Object.keys(toNodes).filter((rel) => !fromNodes[rel])
    const removed = Object.keys(fromNodes).filter((rel) => !toNodes[rel])
    const stateChanged = []
    for (const rel of Object.keys(toNodes)) {
      if (!fromNodes[rel]) continue
      if (fromNodes[rel].state !== toNodes[rel].state) {
        stateChanged.push({ path: rel, from: fromNodes[rel].state, to: toNodes[rel].state })
      }
    }
    const key = (edge) => `${edge[0]}\u0000${edge[1]}`
    const fromEdges = new Set((from.edges || []).map(key))
    const toEdges = new Set((to.edges || []).map(key))
    const edgesAdded = [...toEdges].filter((k) => !fromEdges.has(k)).map((k) => k.split('\u0000'))
    const edgesRemoved = [...fromEdges].filter((k) => !toEdges.has(k)).map((k) => k.split('\u0000'))
    return {
      from: fromTs,
      to: toTs,
      added: added.slice(0, 200),
      removed: removed.slice(0, 200),
      stateChanged: stateChanged.slice(0, 200),
      edgesAdded: edgesAdded.slice(0, 200),
      edgesRemoved: edgesRemoved.slice(0, 200),
      counts: {
        added: added.length,
        removed: removed.length,
        stateChanged: stateChanged.length,
        edgesAdded: edgesAdded.length,
        edgesRemoved: edgesRemoved.length,
      },
    }
  }

  reopen(paths) {
    const reopened = []
    for (const rel of paths) {
      const node = this.graph.nodes[rel]
      if (!node) continue
      node.state = 'stale'
      node.changedAt = Date.now()
      node.staleAt = Date.now()
      node.invalidatedBy = 'manual reopen'
      node.invalidatedDistance = 0
      node.invalidatedByProvenance = 'manual'
      reopened.push(rel)
    }
    this.appendEvent('nodes.reopened', { paths: reopened.slice(0, 40) })
    this.save()
    return { ok: true, reopened: reopened.length, remainingStale: this.counts().stale }
  }

  // ------------------------------------------------------------ proposals ---

  proposalPath() {
    return path.join(this.dir, 'proposals.json')
  }

  listProposals() {
    const list = readJson(this.proposalPath(), [])
    return Array.isArray(list) ? list : []
  }

  saveProposals(list) {
    writeJsonAtomic(this.proposalPath(), list)
  }

  createProposal(input) {
    const list = this.listProposals()
    const id = `prop_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const proposal = {
      id,
      path: String(input.path || ''),
      instruction: String(input.instruction || ''),
      find: String(input.find || ''),
      replace: String(input.replace || ''),
      risk: Number(input.risk) || 1,
      status: 'pending',
      author: String(input.author || 'session'),
      createdAt: Date.now(),
    }
    list.push(proposal)
    this.saveProposals(list.slice(-200))
    this.appendEvent('proposal.created', { id, path: proposal.path })
    return { ok: true, proposal }
  }

  approveProposal(id, approver) {
    const list = this.listProposals()
    const proposal = list.find((item) => item.id === id)
    if (!proposal) return { ok: false, error: 'proposal not found' }
    if (proposal.status === 'applied') return { ok: false, error: 'already applied' }
    proposal.status = 'approved'
    proposal.approvedBy = String(approver || 'human')
    proposal.approvedAt = Date.now()
    this.saveProposals(list)
    this.appendEvent('proposal.approved', { id, approver: proposal.approvedBy })
    return { ok: true, proposal }
  }

  rejectProposal(id, approver) {
    const list = this.listProposals()
    const proposal = list.find((item) => item.id === id)
    if (!proposal) return { ok: false, error: 'proposal not found' }
    proposal.status = 'rejected'
    proposal.approvedBy = String(approver || 'human')
    proposal.approvedAt = Date.now()
    this.saveProposals(list)
    this.appendEvent('proposal.rejected', { id })
    return { ok: true, proposal }
  }

  /**
   * Apply a proposal as a controlled single-occurrence text replacement.
   * High-risk proposals require an explicit approval first.
   */
  applyProposal(id) {
    const list = this.listProposals()
    const proposal = list.find((item) => item.id === id)
    if (!proposal) return { ok: false, error: 'proposal not found' }
    if (proposal.status === 'applied') return { ok: false, error: 'already applied' }
    if (proposal.status === 'rejected') return { ok: false, error: 'proposal rejected' }
    if (proposal.risk >= 2 && proposal.status !== 'approved') {
      return { ok: false, error: 'approval required for risk >= 2' }
    }
    if (!proposal.find) return { ok: false, error: 'proposal has no find text' }
    const abs = path.resolve(this.root, proposal.path)
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      return { ok: false, error: 'path outside project' }
    }
    let content
    try {
      content = fs.readFileSync(abs, 'utf8')
    } catch (error) {
      return { ok: false, error: `cannot read target: ${error && error.message ? error.message : error}` }
    }
    const occurrences = content.split(proposal.find).length - 1
    if (occurrences !== 1) {
      return { ok: false, error: `find text must occur exactly once (found ${occurrences})` }
    }
    const next = content.replace(proposal.find, proposal.replace)
    const tmp = `${abs}.agent-graph-${Date.now()}.tmp`
    fs.writeFileSync(tmp, next)
    fs.renameSync(tmp, abs)
    proposal.status = 'applied'
    proposal.appliedAt = Date.now()
    this.saveProposals(list)
    this.appendEvent('proposal.applied', { id, path: proposal.path })
    this.dirty = true
    return { ok: true, proposal }
  }

  locksPath() {
    return path.join(this.dir, 'locks.json')
  }

  listLocks() {
    const now = Date.now()
    const locks = readJson(this.locksPath(), {})
    const alive = {}
    for (const [rel, value] of Object.entries(locks)) {
      if (value && value.expiresAt > now) alive[rel] = value
    }
    if (Object.keys(alive).length !== Object.keys(locks).length) writeJsonAtomic(this.locksPath(), alive)
    return alive
  }

  lockOwner(rel) {
    const lock = this.listLocks()[rel]
    return lock ? lock.owner : ''
  }

  acquireLock(rel, owner, ttlMs = 30 * 60 * 1000) {
    if (!rel || !owner) return { ok: false, error: 'path and owner are required' }
    const locks = this.listLocks()
    const existing = locks[rel]
    if (existing && existing.owner !== owner) {
      return { ok: false, error: `locked by ${existing.owner} until ${new Date(existing.expiresAt).toISOString()}` }
    }
    locks[rel] = { owner, acquiredAt: Date.now(), expiresAt: Date.now() + Math.max(60000, ttlMs) }
    writeJsonAtomic(this.locksPath(), locks)
    this.appendEvent('lock.acquired', { path: rel, owner })
    return { ok: true, lock: locks[rel] }
  }

  releaseLock(rel, owner) {
    const locks = this.listLocks()
    if (!locks[rel]) return { ok: true, released: false }
    if (owner && locks[rel].owner !== owner) return { ok: false, error: `owned by ${locks[rel].owner}` }
    delete locks[rel]
    writeJsonAtomic(this.locksPath(), locks)
    this.appendEvent('lock.released', { path: rel, owner: owner || locks[rel].owner || '' })
    return { ok: true, released: true }
  }

  failuresPath() {
    return path.join(this.dir, 'failures.jsonl')
  }

  evidencePath() {
    return path.join(this.dir, 'evidence.jsonl')
  }

  writeEvidence(records) {
    const ts = Date.now()
    const entries = records.map(record => ({
      ts,
      path: String(record.path),
      hash: this.graph.nodes[record.path]?.hash || '',
      revision: this.graph.revision,
      fingerprint: this.graph.fingerprint,
      kind: String(record.kind || 'manual'),
      status: String(record.status || 'info'),
      source: String(record.source || ''),
      detail: String(record.detail || '').slice(0, 500),
      actor: String(record.actor || 'system'),
      batch: record.batch || '',
    }))
    try {
      fs.appendFileSync(this.evidencePath(), entries.map(row => JSON.stringify(row)).join('\n') + '\n')
    } catch {
      return { ok: false, error: 'cannot write evidence ledger' }
    }
    this.appendEvent('evidence.recorded', { count: entries.length, path: entries[0].path, status: entries[0].status })
    return { ok: true, evidence: entries[0] }
  }

  recordEvidence(record) {
    if (!record?.path) return { ok: false, error: 'path is required' }
    return this.writeEvidence([record])
  }

  readEvidence(limit = 100) {
    try {
      const file = this.evidencePath()
      if (!fs.existsSync(file)) return []
      return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-limit).map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      }).filter(Boolean)
    } catch {
      return []
    }
  }

  evidenceFor(rel, limit = 6) {
    return this.readEvidence(500).filter((item) => item.path === rel).slice(-limit)
  }

  appendFailure(record) {
    try {
      fs.appendFileSync(this.failuresPath(), JSON.stringify({ ts: Date.now(), ...record }) + '\n')
    } catch {
      // Failure ledger is best effort.
    }
  }

  readFailures(limit = 100) {
    try {
      const file = this.failuresPath()
      if (!fs.existsSync(file)) return []
      return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-limit).map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      }).filter(Boolean)
    } catch {
      return []
    }
  }

  appendChange(record) {
    this.appendChanges([record])
  }

  appendChanges(records) {
    if (!records.length) return
    try {
      const ts = Date.now()
      const lines = records.map(record => JSON.stringify({ actor: 'system', sessionId: '', ts, ...record }))
      fs.appendFileSync(path.join(this.dir, 'changes.jsonl'), lines.join('\n') + '\n')
    } catch (error) {
      this.appendEvent('changes.write_failed', { count: records.length, error: error.message })
    }
  }

  readChanges(limit = 500) {
    try {
      const file = path.join(this.dir, 'changes.jsonl')
      if (!fs.existsSync(file)) return []
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
      return lines.slice(-Math.max(1, Math.min(5000, limit))).map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      }).filter(Boolean)
    } catch {
      return []
    }
  }

  /** Human-facing task review: what changed, what is affected, what is still open. */
  activity(limit = 12) {
    const changes = this.readChanges(800)
    const events = (this.events || []).slice(-400)
    const byPath = new Map()
    for (const change of changes) {
      if (!change.path) continue
      if (!byPath.has(change.path)) byPath.set(change.path, { path: change.path, ts: change.ts, records: [] })
      byPath.get(change.path).records.push(change)
      byPath.get(change.path).ts = Math.max(byPath.get(change.path).ts, change.ts)
    }
    const candidates = [...byPath.values()].sort((a, b) => b.ts - a.ts)
    const verifyCount = new Map()
    const reopenCount = new Map()
    const applyCount = new Map()
    for (const event of events) {
      const data = event.data || {}
      if (event.type === 'nodes.verified') for (const p of data.paths || []) verifyCount.set(p, (verifyCount.get(p) || 0) + 1)
      if (event.type === 'nodes.reopened') for (const p of data.paths || []) reopenCount.set(p, (reopenCount.get(p) || 0) + 1)
      if (event.type === 'proposal.applied' && data.path) applyCount.set(data.path, (applyCount.get(data.path) || 0) + 1)
    }
    const rows = []
    const affectedUnion = new Set()
    let handled = 0
    let pending = 0
    let failed = 0
    for (const entry of candidates) {
      if (rows.length >= Math.max(1, Math.min(40, limit))) break
      if (!this.graph.nodes[entry.path]) continue
      const impact = this.impact(entry.path)
      if (!impact) continue
      const affected = [impact.path, ...(impact.direct || []), ...(impact.transitive || [])]
      const unique = [...new Set(affected)]
      const status = { handled: 0, pending: 0, failed: 0 }
      const pendingPaths = []
      const failedPaths = []
      for (const rel of unique) {
        affectedUnion.add(rel)
        const node = this.graph.nodes[rel]
        if (!node) continue
        if (node.state === 'missing') {
          status.failed += 1
          failedPaths.push(rel)
        } else if (node.state === 'verified') {
          status.handled += 1
        } else {
          status.pending += 1
          pendingPaths.push({ path: rel, state: node.state })
        }
      }
      handled += status.handled
      pending += status.pending
      failed += status.failed
      const attempts = (verifyCount.get(entry.path) || 0) + (reopenCount.get(entry.path) || 0) + (applyCount.get(entry.path) || 0)
      const lastRecord = entry.records[entry.records.length - 1]
      rows.push({
        path: entry.path,
        ts: entry.ts,
        actor: lastRecord && lastRecord.actor ? lastRecord.actor : 'system',
        sessionId: lastRecord && lastRecord.sessionId ? lastRecord.sessionId : '',
        lastType: lastRecord ? lastRecord.type : 'changed',
        state: this.graph.nodes[entry.path].state,
        role: roleFor(entry.path, this.graph.nodes[entry.path].kind),
        stage: this.workflowStage(entry.path),
        purpose: this.ensurePurpose(this.graph.nodes[entry.path]),
        impact: {
          direct: (impact.direct || []).length,
          transitive: (impact.transitive || []).length,
          total: unique.length,
          handled: status.handled,
          pending: status.pending,
          failed: status.failed,
          pendingPaths: pendingPaths.slice(0, 12),
          failedPaths: failedPaths.slice(0, 8),
          directPaths: (impact.direct || []).slice(0, 40),
          transitivePaths: (impact.transitive || []).slice(0, 60),
          affectedNodes: unique.slice(0, 120).map((rel) => ({
            path: rel,
            state: this.graph.nodes[rel] ? this.graph.nodes[rel].state : 'missing',
          })),
        },
        attempts,
        records: entry.records.slice(-8).map((r) => ({ ts: r.ts, type: r.type, toState: r.toState || '' })),
      })
    }
    const timeline = []
    for (const change of changes.slice(-200)) {
      timeline.push({ ts: change.ts, type: change.type || 'changed', path: change.path })
    }
    for (const event of events) {
      const data = event.data || {}
      if (event.type === 'nodes.verified') {
        for (const p of data.paths || []) timeline.push({ ts: event.ts, type: 'verified', path: p })
      } else if (event.type === 'nodes.reopened') {
        for (const p of data.paths || []) timeline.push({ ts: event.ts, type: 'reopened', path: p })
      } else if (event.type === 'proposal.applied') {
        timeline.push({ ts: event.ts, type: 'applied', path: data.path })
      } else if (event.type === 'review.edge.confirmed' || event.type === 'review.node.confirmed') {
        timeline.push({ ts: event.ts, type: 'reviewed', path: data.path || (data.from ? `${data.from} → ${data.to}` : '') })
      }
    }
    timeline.sort((a, b) => b.ts - a.ts)
    let unionHandled = 0
    let unionPending = 0
    let unionFailed = 0
    for (const rel of affectedUnion) {
      const node = this.graph.nodes[rel]
      if (!node || node.state === 'missing') unionFailed += 1
      else if (node.state === 'verified') unionHandled += 1
      else unionPending += 1
    }
    const summary = {
      changedPaths: rows.length,
      affected: affectedUnion.size,
      handled: unionHandled,
      pending: unionPending,
      failed: unionFailed,
      attempts: rows.reduce((sum, row) => sum + row.attempts, 0),
      allHandled: unionPending === 0 && unionFailed === 0,
      failures: this.readFailures(100).length,
      lockedArtifacts: Object.keys(this.listLocks()).length,
    }
    // Group ledger entries into execution steps (gap > 5 minutes starts a new step).
    const groups = []
    let currentGroup = null
    for (const change of changes.slice().sort((a, b) => a.ts - b.ts)) {
      if (!currentGroup || change.ts - currentGroup.ts > 5 * 60 * 1000) {
        currentGroup = { ts: change.ts, paths: [] }
        groups.push(currentGroup)
      }
      currentGroup.ts = Math.max(currentGroup.ts, change.ts)
      if (!currentGroup.paths.includes(change.path)) currentGroup.paths.push(change.path)
    }
    const rowByPath = new Map(rows.map((row) => [row.path, row]))
    const steps = groups.slice(-10).map((group, index) => {
      const paths = group.paths.slice(0, 20)
      const known = paths.map((path) => rowByPath.get(path)).filter(Boolean)
      const stepPending = known.reduce((sum, row) => sum + row.impact.pending, 0)
      const stepFailed = known.reduce((sum, row) => sum + row.impact.failed, 0)
      const stepHandled = known.reduce((sum, row) => sum + row.impact.handled, 0)
      return {
        index: groups.length - Math.min(10, groups.length) + index + 1,
        startedAt: group.ts,
        paths,
        handled: stepHandled,
        pending: stepPending,
        failed: stepFailed,
        status: stepFailed ? 'failed' : stepPending ? 'open' : 'done',
      }
    })
    const changesetMap = new Map()
    for (const row of rows) {
      const bucket = Math.floor(row.ts / (15 * 60 * 1000))
      const key = `${row.actor}\u0000${row.sessionId}\u0000${bucket}`
      if (!changesetMap.has(key)) {
        changesetMap.set(key, {
          id: `cs_${bucket}_${String(row.actor).slice(-6)}`,
          actor: row.actor,
          sessionId: row.sessionId,
          startedAt: row.ts,
          paths: [],
          handled: 0,
          pending: 0,
          failed: 0,
        })
      }
      const entry = changesetMap.get(key)
      entry.startedAt = Math.min(entry.startedAt, row.ts)
      entry.paths.push(row.path)
      entry.handled += row.impact.handled
      entry.pending += row.impact.pending
      entry.failed += row.impact.failed
    }
    const changesets = [...changesetMap.values()].map((entry) => ({
      ...entry,
      status: entry.failed ? 'failed' : entry.pending ? 'open' : 'done',
    }))
    return {
      generatedAt: new Date().toISOString(),
      summary,
      steps,
      changesets,
      failures: this.readFailures(10),
      changes: rows,
      timeline: timeline.slice(0, 120),
    }
  }

  nodeSummary(node) {
    if (!node) return null
    const purpose = this.ensurePurpose(node)
    return {
      path: node.rel,
      kind: node.kind,
      state: node.state,
      size: node.size,
      hash: node.hash,
      changedAt: node.changedAt,
      role: roleFor(node.rel, node.kind),
      purpose,
    }
  }

  ensurePurpose(node) {
    if (!node) return ''
    if (node.purpose) return node.purpose
    if (node.kind === 'claim' && node.claim) {
      node.purpose = node.claim
      return node.purpose
    }
    let content = ''
    try {
      const abs = path.join(this.root, node.rel)
      if (fs.existsSync(abs)) content = fs.readFileSync(abs, 'utf8').slice(0, 65536)
    } catch {
      content = ''
    }
    node.purpose = purposeForText(node.rel, node.kind, content)
    return node.purpose
  }

  workflowStage(rel) {
    const node = this.graph.nodes[rel]
    if (!node) return '未知'
    const role = roleFor(rel, node.kind)
    if (role === '验证') return '验证'
    if (node.kind === 'claim') return '结论'
    let dependencies = 0
    let dependents = 0
    for (const edge of this.graph.edges) {
      if (edge.from === rel) dependencies += 1
      if (edge.to === rel) dependents += 1
    }
    if (!dependencies && dependents) return '前提 / 输入'
    if (dependencies && !dependents) return '交付 / 输出'
    if (dependencies && dependents) return '中间产物'
    return '孤立节点'
  }

  neighborChain(rel, direction, depth = 2, limit = 20) {
    const forward = direction === 'down'
    const link = new Map()
    for (const edge of this.graph.edges) {
      const from = forward ? edge.to : edge.from
      const to = forward ? edge.from : edge.to
      if (!link.has(from)) link.set(from, [])
      link.get(from).push(to)
    }
    const seen = new Set([rel])
    let frontier = [rel]
    const out = []
    for (let level = 1; level <= depth; level += 1) {
      const next = []
      for (const current of frontier) {
        for (const neighbor of link.get(current) || []) {
          if (seen.has(neighbor)) continue
          seen.add(neighbor)
          next.push(neighbor)
          const node = this.graph.nodes[neighbor]
          if (node && out.length < limit) {
            out.push({
              path: neighbor,
              purpose: this.ensurePurpose(node),
              role: roleFor(neighbor, node.kind),
              state: node.state,
              depth: level,
            })
          }
        }
      }
      frontier = next
      if (!frontier.length) break
    }
    return out
  }

  query(rel) {
    const node = this.graph.nodes[rel]
    if (!node) return null
    const dependencies = this.graph.edges.filter((e) => e.from === rel).map((e) => e.to)
    const dependents = this.graph.edges.filter((e) => e.to === rel).map((e) => e.from)
    let staleReason = ''
    if (node.state === 'missing') {
      staleReason = '文件已不在磁盘，但仍被图引用；需要恢复文件或移除引用。'
    } else if (node.state === 'stale') {
      const cluster = (rel) => (rel.includes('/') ? rel.split('/')[0] : '(root)')
      const changed = dependencies
        .map((dep) => this.graph.nodes[dep])
        .filter(Boolean)
        .sort((a, b) => {
          const local = (cluster(a.rel) === cluster(rel) ? 0 : 1) - (cluster(b.rel) === cluster(rel) ? 0 : 1)
          return local || (b.changedAt || 0) - (a.changedAt || 0)
        })[0]
      staleReason = changed
        ? `上游「${changed.rel}」在 ${new Date(changed.changedAt || Date.now()).toLocaleString()} 变更后，本节点尚未重新验证。`
        : '上游变更后，本节点尚未重新验证。'
    }
    const cluster = (rel) => (rel.includes('/') ? rel.split('/')[0] : '(root)')
    const ordered = (list) => list
      .slice()
      .sort((a, b) => {
        const local = (cluster(a.path) === cluster(rel) ? 0 : 1) - (cluster(b.path) === cluster(rel) ? 0 : 1)
        return local || a.depth - b.depth
      })
      .slice(0, 15)
    return {
      ...this.nodeSummary(node),
      stage: this.workflowStage(rel),
      evidence: this.evidenceFor(rel, 6),
      ...(node.kind === 'claim' ? {
        claimStatus: (() => {
          const evidencePaths = (this.graph.edges || []).filter((edge) => edge.from === rel).map((edge) => edge.to)
          const missing = evidencePaths.filter((path) => !this.graph.nodes[path] || this.graph.nodes[path].state !== 'verified')
          return { evidencePaths: evidencePaths.slice(0, 20), missing, supported: evidencePaths.length > 0 && missing.length === 0 }
        })(),
      } : {}),
      validity: {
        verifiedAt: node.verifiedAt || 0,
        verifiedHash: node.verifiedHash || '',
        currentHash: node.hash || '',
        hashChanged: Boolean(node.verifiedHash && node.verifiedHash !== node.hash),
        staleSince: node.staleAt || 0,
        invalidatedBy: node.invalidatedBy || '',
      },
      staleReason,
      upstream: ordered(this.neighborChain(rel, 'up', 2)),
      downstream: ordered(this.neighborChain(rel, 'down', 2)),
      dependencies: dependencies.slice(0, 40),
      dependents: dependents.slice(0, 40),
    }
  }

  impact(rel, depth = Infinity) {
    if (!this.graph.nodes[rel]) return null
    const affected = downstream(reverseEdges(this.graph.edges), [rel], { depth: Math.max(1, depth) })
    const direct = []
    const transitive = []
    for (const [dependent, info] of affected) {
      if (info.distance === 1) direct.push(dependent)
      else transitive.push(dependent)
    }
    const stale = [...new Set([rel, ...direct, ...transitive])].filter((p) => {
      const n = this.graph.nodes[p]
      return n && (n.state === 'stale' || n.state === 'missing')
    })
    return { path: rel, direct, transitive, stale, total: 1 + direct.length + transitive.length }
  }

  verify(paths, meta = {}) {
    const fail = error => ({ ok: false, verified: 0, remainingStale: this.counts().stale, error })
    const expected = meta.revision ?? this.graph.revision
    const refresh = this.refreshIfDirty(true)
    if (!refresh.ok) return fail(refresh.error)
    if (expected !== this.graph.revision) return fail('review is out of date; inspect the current graph')
    if (this.truncated || this.counts().deferred) return fail('incomplete index')
    const unique = [...new Set(paths)]
    if (!unique.length) return fail('no paths selected')
    for (const rel of unique) {
      if (!Object.hasOwn(this.graph.nodes, rel) || this.graph.nodes[rel].state === 'missing') {
        return fail('unknown or missing artifact: ' + rel)
      }
    }
    const batch = crypto.randomUUID()
    const records = unique.map(rel => ({
      path: rel, kind: meta.evidenceKind || 'manual', status: 'pass',
      source: meta.source || 'verify', actor: meta.actor || 'system', detail: meta.detail, batch,
    }))
    const evidence = this.writeEvidence(records)
    if (!evidence.ok) return fail(evidence.error)
    const previous = this.graph
    const nodes = { ...previous.nodes }
    const now = Date.now()
    for (const rel of unique) {
      nodes[rel] = { ...nodes[rel], state: 'verified', legacy: false, deferred: false,
        verifiedHash: nodes[rel].hash, verifiedAt: now, changedAt: now, verificationBatch: batch,
        staleAt: 0, invalidatedBy: '', invalidatedDistance: undefined, invalidatedByProvenance: '' }
      if (meta.source === 'review') nodes[rel].reviewedAt = now
    }
    this.graph = { ...previous, nodes }
    try {
      this.save()
    } catch (error) {
      this.graph = previous
      this.writeEvidence(records.map(r => ({ ...r, status: 'aborted', detail: error.message })))
      return fail(error.message)
    }
    this.appendEvent('nodes.verified', { batch, paths: unique.slice(0, 40), verified: unique.length })
    return { ok: true, verified: unique.length, remainingStale: this.counts().stale }
  }

  // ------------------------------------------------------------- sessions ---

  /** Decompress a session.v4.jsonl.zstd file that may contain many frames. */
  static readZstdFrames(file) {
    try {
      const buffer = fs.readFileSync(file)
      const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
      const starts = []
      for (let i = 0; i + 4 <= buffer.length; i += 1) {
        if (buffer[i] === 0x28 && buffer[i + 1] === 0xb5 && buffer[i + 2] === 0x2f && buffer[i + 3] === 0xfd) starts.push(i)
      }
      let text = ''
      for (let k = 0; k < starts.length; k += 1) {
        const end = k + 1 < starts.length ? starts[k + 1] : buffer.length
        try {
          text += zlib.zstdDecompressSync(buffer.subarray(starts[k], end)).toString('utf8')
        } catch {
          // Skip a corrupt frame; later frames still decode.
        }
      }
      return text
    } catch {
      return ''
    }
  }

  static sessionRoots() {
    const root = path.join(os.homedir(), '.dsh', 'sessions')
    const out = []
    try {
      for (const projectDir of fs.readdirSync(root, { withFileTypes: true })) {
        if (!projectDir.isDirectory()) continue
        const projectPath = path.join(root, projectDir.name)
        for (const sessionDir of fs.readdirSync(projectPath, { withFileTypes: true })) {
          if (!sessionDir.isDirectory()) continue
          const file = path.join(projectPath, sessionDir.name, 'session.v4.jsonl.zstd')
          if (fs.existsSync(file)) out.push({ id: sessionDir.name, file })
        }
      }
    } catch {
      // No persisted sessions.
    }
    return out
  }

  /** Historical sessions for this project, newest first. */
  projectSessions(limit = 80) {
    const result = []
    for (const session of ProjectStore.sessionRoots()) {
      try {
        const stat = fs.statSync(session.file)
        const headerText = ProjectStore.readZstdFrames(session.file)
        const firstLine = headerText.split(/\r?\n/).find(Boolean)
        if (!firstLine) continue
        const header = JSON.parse(firstLine)
        if (!header || header.type !== 'session') continue
        if (path.resolve(String(header.cwd || '')) !== this.root) continue
        result.push({ ...session, mtime: stat.mtimeMs, header })
      } catch {
        // Ignore unreadable sessions.
      }
    }
    result.sort((a, b) => b.mtime - a.mtime)
    return result.slice(0, limit)
  }

  static textOfContent(content) {
    if (!Array.isArray(content)) return ''
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
  }

  /** Import deterministic signals from historical sessions (read→write edges). */
  importSessions(limit = 40) {
    const sessions = this.projectSessions(limit)
    const stats = { sessions: sessions.length, events: 0, toolCalls: 0, readPaths: 0, writePaths: 0, edges: 0 }
    const edgeMap = new Map()
    for (const edge of this.graph.edges || []) ProjectStore.mergeEdge(edgeMap, edge)
    const ensureNode = (rel) => {
      if (this.graph.nodes[rel]) return this.graph.nodes[rel]
      const abs = path.join(this.root, rel)
      let content = ''
      try {
        if (!fs.existsSync(abs)) return null
        content = fs.readFileSync(abs, 'utf8').slice(0, 262144)
      } catch {
        return null
      }
      const node = {
        id: rel,
        rel,
        kind: detectKind(rel),
        hash: sha1(content),
        size: content.length,
        mtime: Date.now(),
        state: 'legacy-unverified',
        legacy: true,
        changedAt: Date.now(),
      }
      this.graph.nodes[rel] = node
      return node
    }
    for (const session of sessions) {
      let events = []
      try {
        const text = ProjectStore.readZstdFrames(session.file)
        events = text.split(/\r?\n/).filter(Boolean).map((line) => {
          try {
            return JSON.parse(line)
          } catch {
            return null
          }
        }).filter(Boolean)
      } catch {
        continue
      }
      stats.events += events.length
      const reads = new Set()
      const writes = new Set()
      for (const event of events) {
        if (!event || event.type !== 'tool/call') continue
        const data = event.data || {}
        if (typeof data.name !== 'string') continue
        stats.toolCalls += 1
        let args = data.arguments
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args)
          } catch {
            args = null
          }
        }
        if (!args || typeof args !== 'object') continue
        const rel = args.file_path || args.path
        if (typeof rel !== 'string' || !rel) continue
        const normalized = path.relative(this.root, path.resolve(this.root, rel)).split(path.sep).join('/')
        if (!normalized || normalized.startsWith('..')) continue
        if (data.name === 'read') reads.add(normalized)
        if (['write', 'edit', 'apply_patch'].includes(data.name)) writes.add(normalized)
      }
      for (const rel of reads) if (ensureNode(rel)) stats.readPaths += 1
      for (const rel of writes) if (ensureNode(rel)) stats.writePaths += 1
      for (const write of writes) {
        for (const read of reads) {
          if (write === read) continue
          const before = edgeMap.size
          ProjectStore.mergeEdge(edgeMap, {
            from: write,
            to: read,
            type: 'depends_on',
            provenance: 'session',
            confidence: 0.6,
          })
          if (edgeMap.size > before) stats.edges += 1
        }
      }
    }
    this.graph.edges = [...edgeMap.values()]
    this.appendEvent('sessions.imported', stats)
    this.save()
    this.dirty = false
    return { ok: true, stats, coverage: this.coverage() }
  }

  /** Merge LLM-extracted claims as claim nodes with evidence edges. */
  addClaims(claims) {
    const accepted = []
    const edgeMap = new Map()
    for (const edge of this.graph.edges || []) ProjectStore.mergeEdge(edgeMap, edge)
    for (const claim of Array.isArray(claims) ? claims : []) {
      if (!claim || typeof claim.text !== 'string' || !claim.text.trim()) continue
      const text = claim.text.trim().slice(0, 600)
      const rel = `claim:${sha1(text).slice(0, 12)}`
      if (!this.graph.nodes[rel]) {
        this.graph.nodes[rel] = {
          id: rel,
          rel,
          kind: 'claim',
          role: '结论',
          purpose: text,
          hash: sha1(text),
          size: text.length,
          mtime: Date.now(),
          state: 'legacy-unverified',
          legacy: true,
          synthetic: true,
          claim: text,
          changedAt: Date.now(),
        }
      }
      const confidence = Math.max(0.2, Math.min(0.95, Number(claim.confidence) || 0.5))
      for (const evidence of Array.isArray(claim.evidence) ? claim.evidence : []) {
        const target = String(evidence).replace(/\\/g, '/').replace(/^\.\//, '')
        if (!this.graph.nodes[target]) continue
        ProjectStore.mergeEdge(edgeMap, {
          from: rel,
          to: target,
          type: 'depends_on',
          provenance: 'llm-extracted',
          confidence,
        })
      }
      accepted.push({ id: rel, text, evidence: claim.evidence || [], confidence })
    }
    this.graph.edges = [...edgeMap.values()]
    this.appendEvent('claims.extracted', { count: accepted.length })
    this.save()
    this.dirty = false
    return { ok: true, accepted, coverage: this.coverage() }
  }

  // ------------------------------------------------------------- backfill ---

  /** Merge one edge into a keyed map, keeping the strongest provenance/confidence. */
  static mergeEdge(map, edge) {
    if (!edge || !edge.from || !edge.to || edge.from === edge.to) return
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.type || 'references'}`
    const previous = map.get(key)
    if (!previous) {
      map.set(key, {
        from: edge.from,
        to: edge.to,
        type: edge.type || 'references',
        provenance: edge.provenance || 'inferred',
        confidence: Number(edge.confidence) || 0.4,
        sources: [edge.provenance || 'inferred'],
      })
      return
    }
    if ((Number(edge.confidence) || 0) > previous.confidence) {
      previous.provenance = edge.provenance || previous.provenance
      previous.confidence = Number(edge.confidence) || previous.confidence
    }
    previous.sources = [...new Set([...(previous.sources || []), edge.provenance || 'inferred'])]
  }

  gitCoChangeEdges(limit = 200) {
    try {
      const output = execFileSync(
        'git',
        ['-C', this.root, 'log', '--name-only', '--pretty=format:__COMMIT__', '-n', String(limit)],
        { encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      )
      const commits = []
      let current = null
      for (const raw of output.split(/\r?\n/)) {
        const line = raw.trim()
        if (line === '__COMMIT__') {
          current = []
          commits.push(current)
        } else if (line && current) {
          current.push(line)
        }
      }
      const pairCounts = new Map()
      for (const files of commits) {
        const unique = [...new Set(files)].slice(0, 30)
        for (let i = 0; i < unique.length; i += 1) {
          for (let j = i + 1; j < unique.length; j += 1) {
            const key = [unique[i], unique[j]].sort().join('\u0000')
            pairCounts.set(key, (pairCounts.get(key) || 0) + 1)
          }
        }
      }
      return { commits: commits.length, pairs: [...pairCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 600) }
    } catch {
      return { commits: 0, pairs: [], error: 'git unavailable' }
    }
  }

  backfill(sources = ['git', 'tests', 'docs', 'manifest']) {
    const started = Date.now()
    this.archiveSnapshot()
    const wanted = new Set(Array.isArray(sources) ? sources : [])
    const edgeMap = new Map()
    for (const edge of this.graph.edges || []) ProjectStore.mergeEdge(edgeMap, edge)
    const stats = { git: null, tests: 0, docs: 0, manifest: 0, nodesAdded: 0 }

    if (wanted.has('git')) {
      const co = this.gitCoChangeEdges(220)
      stats.git = { commits: co.commits, pairs: co.pairs.length, error: co.error || null }
      for (const [key] of co.pairs) {
        const [a, b] = key.split('\u0000')
        if (!this.graph.nodes[a] || !this.graph.nodes[b]) continue
        ProjectStore.mergeEdge(edgeMap, { from: a, to: b, type: 'co-change', provenance: 'git-cochange', confidence: 0.3 })
        ProjectStore.mergeEdge(edgeMap, { from: b, to: a, type: 'co-change', provenance: 'git-cochange', confidence: 0.3 })
      }
    }

    if (wanted.has('tests')) {
      const isTest = (rel) => /(^|\/)(tests?|__tests__)\//i.test(rel) || /\.(test|spec)\.[a-z0-9]+$/i.test(rel) || /(^|\/)test_[^/]+\.py$/i.test(rel)
      const nonTests = Object.keys(this.graph.nodes).filter((rel) => !isTest(rel))
      const baseOf = (rel) => {
        let base = rel.split('/').pop()
        base = base.replace(/\.(test|spec)\.[a-z0-9]+$/i, '').replace(/^test_/, '').replace(/\.(py|js|ts|mjs|cjs|tsx|jsx)$/i, '')
        return base.toLowerCase()
      }
      for (const rel of Object.keys(this.graph.nodes)) {
        if (!isTest(rel)) continue
        const base = baseOf(rel)
        if (!base || base.length < 3) continue
        const targets = nonTests.filter((candidate) => candidate !== rel && candidate.toLowerCase().includes(base)).slice(0, 3)
        for (const target of targets) {
          ProjectStore.mergeEdge(edgeMap, { from: rel, to: target, type: 'verifies', provenance: 'tests', confidence: 0.6 })
          stats.tests += 1
        }
      }
    }

    if (wanted.has('docs')) {
      const linkRe = /\]\(([^)\s]+)\)/g
      for (const [rel] of Object.entries(this.graph.nodes)) {
        if (!/\.(md|mdx|rst)$/i.test(rel)) continue
        let content = ''
        try {
          content = fs.readFileSync(path.join(this.root, rel), 'utf8').slice(0, 262144)
        } catch {
          continue
        }
        let match
        while ((match = linkRe.exec(content))) {
          const link = match[1]
          if (!link || /^(https?:|mailto:|#)/i.test(link)) continue
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), decodeURIComponent(link.split('#')[0])))
          const target = this.graph.nodes[resolved]
          if (!target || resolved === rel) continue
          ProjectStore.mergeEdge(edgeMap, { from: rel, to: resolved, type: 'references', provenance: 'declared', confidence: 0.7 })
          stats.docs += 1
        }
      }
    }

    if (wanted.has('manifest')) {
      const file = path.join(this.root, '.agent-graph', 'backfill.json')
      const manifest = readJson(file, null)
      if (manifest && typeof manifest === 'object') {
        for (const entry of Array.isArray(manifest.nodes) ? manifest.nodes : []) {
          if (!entry || !entry.path) continue
          const rel = String(entry.path).replace(/\\/g, '/')
          if (!this.graph.nodes[rel]) {
            this.graph.nodes[rel] = {
              id: rel,
              rel,
              kind: entry.kind || detectKind(rel),
              hash: '',
              size: 0,
              mtime: 0,
              state: 'legacy-unverified',
              legacy: true,
              changedAt: Date.now(),
            }
            stats.nodesAdded += 1
          }
        }
        for (const edge of Array.isArray(manifest.edges) ? manifest.edges : []) {
          if (!edge || !edge.from || !edge.to) continue
          if (!this.graph.nodes[edge.from] || !this.graph.nodes[edge.to]) continue
          ProjectStore.mergeEdge(edgeMap, {
            from: edge.from,
            to: edge.to,
            type: edge.type || 'depends_on',
            provenance: edge.provenance || 'declared',
            confidence: Number(edge.confidence) || 0.9,
          })
          stats.manifest += 1
        }
      }
    }

    // Duplicate-content merge: identical files collapse onto the shortest path
    // (canonical), and all edges are redirected; aliases survive future reindexes.
    const byHash = new Map()
    for (const [rel, node] of Object.entries(this.graph.nodes)) {
      if (!node.hash || !node.size || node.kind === 'claim' || node.kind === 'code') continue
      if (!byHash.has(node.hash)) byHash.set(node.hash, [])
      byHash.get(node.hash).push(rel)
    }
    const aliases = { ...(this.graph.duplicateAliases || {}) }
    let duplicatesMerged = 0
    for (const [, group] of byHash) {
      if (group.length < 2) continue
      group.sort((a, b) => a.length - b.length || a.localeCompare(b))
      const canonical = group[0]
      for (const duplicate of group.slice(1)) {
        aliases[duplicate] = canonical
        delete this.graph.nodes[duplicate]
        duplicatesMerged += 1
      }
    }
    if (duplicatesMerged) {
      const redirect = (rel) => aliases[rel] || rel
      const remapped = new Map()
      for (const edge of edgeMap.values()) {
        ProjectStore.mergeEdge(remapped, { ...edge, from: redirect(edge.from), to: redirect(edge.to) })
      }
      this.graph.edges = [...remapped.values()]
      this.graph.duplicateAliases = aliases
      stats.duplicatesMerged = duplicatesMerged
    } else {
      this.graph.edges = [...edgeMap.values()]
    }

    for (const node of Object.values(this.graph.nodes)) {
      if (node.state === 'unverified' && !node.legacy) {
        node.state = 'legacy-unverified'
        node.legacy = true
      }
    }
    this.appendEvent('backfill.completed', { sources: [...wanted], stats, ms: Date.now() - started })
    this.save()
    this.dirty = false
    return { ok: true, sources: [...wanted], stats, coverage: this.coverage(), ms: Date.now() - started }
  }

  coverage() {
    const counts = this.counts()
    const edges = this.graph.edges || []
    const byProvenance = {}
    const buckets = { high: 0, medium: 0, low: 0 }
    let confidenceSum = 0
    for (const edge of edges) {
      const provenance = edge.provenance || 'unknown'
      byProvenance[provenance] = (byProvenance[provenance] || 0) + 1
      const confidence = Number(edge.confidence) || 0
      confidenceSum += confidence
      if (confidence >= 0.8) buckets.high += 1
      else if (confidence >= 0.5) buckets.medium += 1
      else buckets.low += 1
    }
    const byHash = new Map()
    for (const [rel, node] of Object.entries(this.graph.nodes)) {
      if (!node.hash) continue
      if (!byHash.has(node.hash)) byHash.set(node.hash, [])
      byHash.get(node.hash).push(rel)
    }
    const duplicates = [...byHash.entries()]
      .filter(([, paths]) => paths.length > 1)
      .slice(0, 30)
      .map(([hash, paths]) => ({ hash, paths: paths.slice(0, 8) }))
    const review = this.reviewQueue(200)
    const degree = new Map()
    for (const edge of edges) {
      degree.set(edge.from, (degree.get(edge.from) || 0) + 1)
      degree.set(edge.to, (degree.get(edge.to) || 0) + 1)
    }
    const verificationEdges = edges.filter((edge) => edge.type === 'verifies')
    const verifiedTargets = new Set(verificationEdges.map((edge) => edge.to))
    const codeNodes = Object.values(this.graph.nodes).filter((node) => node.kind === 'code' && !node.synthetic)
    const mediaNodes = Object.values(this.graph.nodes).filter((node) => node.media)
    const verifiedMedia = mediaNodes.filter((node) => node.state === 'verified')
    const coveredCode = codeNodes.filter((node) => verifiedTargets.has(node.rel))
    const orphans = Object.values(this.graph.nodes).filter((node) => !node.synthetic && (degree.get(node.rel) || 0) === 0)
    const traceability = {
      verificationEdges: verificationEdges.length,
      codeArtifacts: codeNodes.length,
      coveredCode: coveredCode.length,
      testedRatio: codeNodes.length ? Number((coveredCode.length / codeNodes.length).toFixed(3)) : 0,
      orphans: orphans.length,
      orphanSample: orphans.slice(0, 20).map((node) => node.rel),
      mediaArtifacts: mediaNodes.length,
      mediaVerified: verifiedMedia.length,
    }
    return {
      generatedAt: nowIso(),
      project: this.meta.name,
      root: this.root,
      totals: counts,
      edges: {
        total: edges.length,
        byProvenance,
        byConfidence: buckets,
        averageConfidence: edges.length ? Number((confidenceSum / edges.length).toFixed(3)) : 0,
      },
      coverage: {
        files: counts.files,
        verified: counts.verified,
        legacy: counts.legacy,
        verifiedRatio: counts.files ? Number((counts.verified / counts.files).toFixed(3)) : 0,
        reviewBacklog: review.edges.length + review.nodes.length,
        lowConfidenceEdges: buckets.low,
        lockedArtifacts: Object.keys(this.listLocks()).length,
      },
      traceability,
      duplicates,
      duplicatesMerged: Object.keys(this.graph.duplicateAliases || {}).length,
      reviewQueue: { edges: review.edges.slice(0, 30), nodes: review.nodes.slice(0, 30) },
      lastIndexAt: this.lastIndexAt,
    }
  }

  versionLockPath() {
    return path.join(this.dir, 'version-lock.json')
  }

  createVersionLock() {
    const refresh = this.refreshIfDirty(true)
    if (!refresh.ok || this.truncated) return { ok: false, error: refresh.error || 'incomplete index' }
    const files = {}
    for (const [rel, node] of Object.entries(this.graph.nodes)) {
      files[rel] = {
        hash: node.hash,
        state: node.state,
        kind: node.kind,
        verifiedHash: node.verifiedHash || '',
        verifiedAt: node.verifiedAt || 0,
      }
    }
    const edges = this.graph.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      type: edge.type || 'references',
      provenance: edge.provenance || 'inferred',
      confidence: edge.confidence ?? 0.5,
    })).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.type.localeCompare(b.type))
    const lock = {
      version: 1,
      generatedAt: new Date().toISOString(),
      project: this.meta.project_id,
      root: this.root,
      counts: this.counts(),
      files,
      edges,
    }
    writeJsonAtomic(this.versionLockPath(), lock)
    this.appendEvent('version.locked', { files: Object.keys(files).length, edges: edges.length })
    return { ok: true, lock, path: this.versionLockPath() }
  }

  auditVersionLock() {
    const refresh = this.refreshIfDirty(true)
    if (!refresh.ok || this.truncated) return { ok: false, error: refresh.error || 'incomplete index' }
    const lock = readJson(this.versionLockPath(), null)
    if (!lock || !lock.files) return { ok: false, error: 'no version lock; create one first' }
    if (lock.version !== 1 || lock.project !== this.id || !Array.isArray(lock.edges)) {
      return { ok: false, error: 'incompatible version lock' }
    }
    const current = this.graph.nodes
    const files = { added: [], removed: [], changed: [], stateChanged: [] }
    for (const rel of Object.keys(current)) {
      if (!lock.files[rel]) {
        files.added.push(rel)
        continue
      }
      const node = current[rel]
      if (node.hash !== lock.files[rel].hash) files.changed.push(rel)
      if (lock.files[rel].state !== node.state) files.stateChanged.push(rel)
    }
    for (const rel of Object.keys(lock.files)) if (!current[rel]) files.removed.push(rel)
    const edgeKey = edge => [edge.from, edge.to, edge.type || 'references',
      edge.provenance || 'inferred', edge.confidence ?? 0.5].join('\0')
    const currentEdges = new Set(this.graph.edges.map(edgeKey))
    const lockEdges = new Set(lock.edges.map(edgeKey))
    const edgeAdded = [...currentEdges].filter((key) => !lockEdges.has(key))
    const edgeRemoved = [...lockEdges].filter((key) => !currentEdges.has(key))
    const summary = {
      lockedAt: lock.generatedAt,
      filesAdded: files.added.length,
      filesRemoved: files.removed.length,
      filesChanged: files.changed.length,
      stateChanged: files.stateChanged.length,
      edgesAdded: edgeAdded.length,
      edgesRemoved: edgeRemoved.length,
      drift: files.added.length + files.removed.length + files.changed.length + files.stateChanged.length + edgeAdded.length + edgeRemoved.length,
    }
    return {
      ok: true,
      summary,
      added: files.added.slice(0, 50),
      removed: files.removed.slice(0, 50),
      changed: files.changed.slice(0, 50),
      stateChanged: files.stateChanged.slice(0, 50),
      edgeAdded: edgeAdded.slice(0, 50),
      edgeRemoved: edgeRemoved.slice(0, 50),
    }
  }

  reviewQueue(limit = 100) {
    const edges = (this.graph.edges || [])
      .filter((edge) => Number(edge.confidence) < 0.5 || edge.provenance === 'inferred' || edge.provenance === 'git-cochange')
      .slice(0, limit)
      .map((edge) => ({
        from: edge.from,
        to: edge.to,
        type: edge.type || 'references',
        provenance: edge.provenance,
        confidence: edge.confidence,
      }))
    const nodes = Object.values(this.graph.nodes)
      .filter((node) => node.state === 'legacy-unverified' || node.deferred || node.legacy)
      .slice(0, limit)
      .map((node) => ({ path: node.rel, state: node.state, kind: node.kind, deferred: Boolean(node.deferred) }))
    return { edges, nodes }
  }

  confirmEdge(input) {
    const from = input && input.from
    const to = input && input.to
    const type = (input && input.type) || 'references'
    const edge = (this.graph.edges || []).find(
      (item) => item.from === from && item.to === to && (item.type || 'references') === type,
    )
    if (!edge) return { ok: false, error: 'edge not found' }
    edge.provenance = 'asserted'
    edge.confidence = 1
    edge.sources = [...new Set([...(edge.sources || []), 'reviewed'])]
    this.appendEvent('review.edge.confirmed', { from, to, type })
    this.save()
    return { ok: true, edge }
  }

  confirmNode(rel, revision) {
    const result = this.verify([rel], { source: 'review', revision })
    if (!result.ok) return result
    this.appendEvent('review.node.confirmed', { path: rel })
    return { ok: true, node: this.nodeSummary(this.graph.nodes[rel]) }
  }

  overview() {
    const gate = this.gate()
    const counts = gate.counts
    const rows = Object.values(this.graph.nodes)
    const rank = { stale: 0, missing: 1, unverified: 2, verified: 3 }
    rows.sort((a, b) => (rank[a.state] ?? 9) - (rank[b.state] ?? 9) || a.rel.localeCompare(b.rel))
    const nodes = rows.slice(0, 360).map((node) => ({
      id: node.rel,
      rel: node.rel,
      kind: node.kind,
      role: roleFor(node.rel, node.kind),
      stage: this.workflowStage(node.rel),
      purpose: this.ensurePurpose(node),
      state: node.state,
      dir: node.rel.includes('/') ? node.rel.split('/')[0] : '(root)',
    }))
    const visible = new Set(nodes.map((n) => n.id))
    const edges = this.graph.edges
      .filter((e) => visible.has(e.from) && visible.has(e.to))
      .slice(0, 1200)
      .map((e) => ({ from: e.from, to: e.to, type: e.type }))
    return {
      project: this.meta.name,
      projectId: this.meta.project_id,
      root: this.meta.root,
      counts,
      gate,
      revision: this.graph.revision,
      nodes,
      edges,
      truncated: rows.length > nodes.length,
      recent: this.events.slice(-10).reverse(),
      lastIndexAt: this.lastIndexAt,
    }
  }
}

export { IGNORE_DIRS, IGNORE_FILES, TEXT_EXT, KIND_BY_EXT }
