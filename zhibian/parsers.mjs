import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { subprocessResolver } from './subprocess.mjs'
import { pythonExecutable } from './runtime.mjs'
import { analyzeLanguages } from './languages.mjs'
import { safeLabel, distinct, digest } from './common.mjs'

const posix = path.posix
const JS = /\.[cm]?[tj]sx?$/i
const PY = /\.pyi?$/i
const component = /\.(vue|svelte)$/i
const EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '.cjs', '.cts', '.d.ts', '.json']
const parseJson = (file, raw) => {
  const value = ts.parseConfigFileTextToJson(file, raw)
  if (value.error) throw Error('invalid configuration')
  return value.config
}
const sourcePos = (source, node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
const isString = (n) => n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
function normalizeRoute(raw) {
  if (!raw || typeof raw !== 'string') return ''
  let u = raw.split(/[?#]/)[0].trim()
  const httpMatch = /^https?:\/\/[^/]+(\/.*)$/i.exec(u)
  if (httpMatch) u = httpMatch[1]
  if (!u.startsWith('/')) return ''
  u = u
    .replace(/\/+/g, '/')
    .replace(/\{[^/}]+\}/g, '{*}')
    .replace(/<[^/>]+>/g, '{*}')
    .replace(/:([A-Za-z_][A-Za-z0-9_]*)(?=\/|$)/g, '{*}')
  if (u.length > 1 && u.endsWith('/')) u = u.slice(0, -1)
  return u
}

function hasLocalRequire(call) {
  for (let parent = call.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent) && parent.parameters.some((p) => p.name?.text === 'require')) return true
    if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
      for (const node of parent.statements) {
        if (ts.isFunctionDeclaration(node) && node.name?.text === 'require') return true
        if (
          ts.isVariableStatement(node) &&
          node.declarationList.declarations.some((d) => d.name?.text === 'require')
        )
          return true
        if (ts.isImportDeclaration(node)) {
          const clause = node.importClause
          if (
            clause?.name?.text === 'require' ||
            clause?.namedBindings?.elements?.some((e) => e.name.text === 'require')
          )
            return true
        }
      }
    }
  }
  return false
}
function jsRecord(f) {
  const implicitDefault = component.test(f.rel)
  if (component.test(f.rel)) {
    // Keep source line offsets when parsing only the script islands.
    const parts = []
    let cursor = 0
    for (const match of f.content.matchAll(/<!--[\s\S]*?-->|<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
      if (match[1] === undefined) continue
      const start = match.index + match[0].indexOf('>') + 1
      parts.push(f.content.slice(cursor, start).replace(/[^\n]/g, ' '), match[1], ';')
      cursor = start + match[1].length
    }
    f = { ...f, rel: f.rel + '.ts', content: parts.join('') }
  }
  const s = ts.createSourceFile(f.rel, f.content, ts.ScriptTarget.Latest, true)
  const rec = {
    imports: [],
    names: [],
    exports: [],
    uses: [],
    tests: [],
    refs: [],
    routes: [],
    signals: [],
    uncertain: false,
    esm: false,
  }
  if (s.parseDiagnostics.length)
    rec.error = { line: s.getLineAndCharacterOfPosition(s.parseDiagnostics[0].start || 0).line + 1 }
  const launch = subprocessResolver(s)
  const strConsts = new Map()
  const clientBases = new Map()
  const extractUrlExpr = (n) => {
    if (!n) return ''
    if (isString(n)) return n.text
    if (ts.isIdentifier(n)) return strConsts.has(n.text) ? strConsts.get(n.text) : '{*}'
    if (ts.isTemplateExpression(n)) {
      const parts = [n.head.text]
      for (const span of n.templateSpans) {
        const repl =
          ts.isIdentifier(span.expression) && strConsts.has(span.expression.text)
            ? strConsts.get(span.expression.text)
            : '{*}'
        parts.push(repl, span.literal.text)
      }
      return parts.join('')
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return extractUrlExpr(n.left) + extractUrlExpr(n.right)
    }
    return '{*}'
  }
  const toRouteCandidate = (joined) => {
    if (!joined || joined.length >= 256 || !joined.includes('/')) return ''
    const httpMatch = /^https?:\/\/[^/]+(\/.*)$/i.exec(joined)
    if (httpMatch) return httpMatch[1]
    if (joined.startsWith('/')) return joined
    if (joined.startsWith('{*}/')) return joined.slice(3)
    return ''
  }
  const collectBases = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const idName = n.name.text
      if (isString(n.initializer) && n.initializer.text.length < 256 && n.initializer.text.includes('/')) {
        strConsts.set(idName, n.initializer.text)
      } else if (ts.isCallExpression(n.initializer)) {
        const callee = n.initializer.expression.getText(s)
        if (/(?:^|\.)(?:axios|ky|ofetch|api)\.create$/i.test(callee) && n.initializer.arguments[0] && ts.isObjectLiteralExpression(n.initializer.arguments[0])) {
          for (const prop of n.initializer.arguments[0].properties) {
            if (ts.isPropertyAssignment(prop) && /^(?:baseURL|prefixUrl|baseUrl)$/i.test(prop.name.getText(s).replace(/^['"]|['"]$/g, ''))) {
              const rawVal = extractUrlExpr(prop.initializer)
              const val = toRouteCandidate(rawVal) || (rawVal.includes('/') && !rawVal.startsWith('{*}') ? rawVal : '')
              if (val) clientBases.set(idName, val)
            }
          }
        }
      }
    }
    ts.forEachChild(n, collectBases)
  }
  collectBases(s)
  const visit = (n) => {
    const line = () => sourcePos(s, n)
    if (
      ts.isIfStatement(n) ||
      ts.isConditionalExpression(n) ||
      ts.isSwitchStatement(n) ||
      ts.isCatchClause(n)
    ) {
      rec.signals.push([line(), 'branch'])
    } else if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) {
      rec.signals.push([line(), ts.isThrowStatement(n) ? 'throw' : 'return'])
    } else if (ts.isBinaryExpression(n) && ts.isAssignmentOperator(n.operatorToken.kind)) {
      rec.signals.push([line(), 'write', safeLabel(n.left.getText(s), 150)])
    } else if (ts.isAwaitExpression(n)) {
      rec.signals.push([line(), 'await'])
    }
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      const imp = ts.isImportDeclaration(n)
      const clause = imp ? n.importClause?.namedBindings : n.exportClause
      const names = (clause?.elements || []).map((x) => (x.propertyName || x.name).text)
      if (imp && n.importClause?.name) names.push('default')
      const reexports = !imp && clause?.elements?.map((x) => [(x.propertyName || x.name).text, x.name.text])
      const wildcard = !imp && !clause
      if (isString(n.moduleSpecifier))
        rec.imports.push({
          spec: n.moduleSpecifier.text,
          names,
          mode: 'import',
          line: line(),
          reexports: reexports || undefined,
          wildcard: wildcard || undefined,
        })
      if (!imp) {
        rec.esm = true
        if (!clause) rec.uncertain = true
        for (const el of clause?.elements || []) rec.exports.push(el.name.text)
      }
    }
    if (ts.isExportAssignment(n)) {
      rec.esm = true
      rec.exports.push('default')
    }
    if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      const e = n.moduleReference.expression
      if (isString(e)) rec.imports.push({ spec: e.text, names: [], mode: 'require', line: line() })
    }
    if (ts.isCallExpression(n)) {
      const child = launch(n)
      if (child) (rec.launches ??= []).push({ ...child, line: line() })
      const token = n.expression.getText(s)
      if (token === 'import' || (token === 'require' && !hasLocalRequire(n))) {
        const arg = n.arguments[0]
        if (isString(arg)) rec.imports.push({ spec: arg.text, names: [], mode: token, line: line() })
        else rec.refs.push([line(), 'dynamic', 'import'])
      } else if (/^[a-zA-Z_$][\w.$]{0,114}$/.test(token)) {
        rec.uses.push([line(), token])
        const route =
          /(?:^|\.)(?:[a-z0-9_]*router|app|api|server|fastify|hono)\.(get|head|post|put|patch|delete|options|all)$/i.exec(
            token
          )
        if (
          route &&
          isString(n.arguments[0]) &&
          n.arguments[0].text.startsWith('/') &&
          n.arguments.length > 1
        ) {
          rec.routes.push([line(), route[1].toUpperCase(), n.arguments[0].text.slice(0, 300)])
        }
        const clientCall = /^([A-Za-z_$][\w$]*)\.(get|head|post|put|patch|delete|options|request)$/i.exec(token)
        if (clientCall && clientBases.has(clientCall[1]) && n.arguments[0]) {
          const base = clientBases.get(clientCall[1]).replace(/\/+$/, '')
          const sub = extractUrlExpr(n.arguments[0])
          if (sub && sub !== '{*}') {
            const combined = sub.startsWith('http://') || sub.startsWith('https://')
              ? sub
              : base + (sub.startsWith('/') ? sub : '/' + sub)
            const candidate = toRouteCandidate(combined)
            if (candidate.length > 1) rec.refs.push([line(), 'route_ref', candidate])
          }
        }
        if (['it', 'test', 'describe'].includes(token) && isString(n.arguments[0]))
          rec.tests.push([line(), safeLabel(n.arguments[0].text), []])
      }
    }
    if (isString(n) && n.text.length < 256 && /[./]/.test(n.text)) rec.refs.push([line(), 'literal', n.text])
    if (ts.isTemplateExpression(n)) {
      const candidate = toRouteCandidate(extractUrlExpr(n))
      if (candidate.length > 1) rec.refs.push([line(), 'route_ref', candidate])
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      !(ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)
    ) {
      const candidate = toRouteCandidate(extractUrlExpr(n))
      if (candidate.length > 1) rec.refs.push([line(), 'route_ref', candidate])
    }
    if (
      ts.isFunctionDeclaration(n) ||
      ts.isClassDeclaration(n) ||
      ts.isModuleDeclaration(n) ||
      ts.isInterfaceDeclaration(n) ||
      ts.isTypeAliasDeclaration(n) ||
      ts.isEnumDeclaration(n) ||
      ts.isMethodDeclaration(n) ||
      ts.isVariableDeclaration(n) ||
      ts.isPropertySignature(n)
    ) {
      const owner = ts.isVariableDeclaration(n) ? n.parent.parent : n
      const name = n.name?.getText(s)
      if (name && name.length < 130) {
        rec.names.push([line(), name, ts.SyntaxKind[n.kind], s.getLineAndCharacterOfPosition(n.end).line + 1])
        if (owner.modifiers?.some((x) => x.kind === ts.SyntaxKind.ExportKeyword)) {
          rec.esm = true
          if (ts.isIdentifier(n.name) && !owner.modifiers.some((x) => x.kind === ts.SyntaxKind.DefaultKeyword))
            rec.exports.push(name)
          else rec.uncertain = true
        }
      }
      if (owner.modifiers?.some((x) => x.kind === ts.SyntaxKind.DefaultKeyword)) {
        rec.esm = true
        rec.exports.push('default')
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(s)
  if (implicitDefault && !rec.exports.includes('default')) rec.exports.push('default')
  return rec
}

const pythonHelper = fileURLToPath(new URL('./python-index.py', import.meta.url))
function pythonRecords(files, options) {
  if (!files.length) return []
  try {
    const source = JSON.stringify(files.map((f) => f.content))
    return JSON.parse(
      execFileSync(options.python || pythonExecutable(), ['-I', '-S', '-B', pythonHelper], {
        input: source,
        encoding: 'utf8',
        cwd: path.dirname(pythonHelper),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 60000,
        maxBuffer: 64 * 1024 * 1024,
      })
    )
  } catch {
    return files.map(() => ({ error: 'python_unavailable' }))
  }
}

// Keep dependency metadata only. Match launch targets by digest so even unresolved
// paths and arguments from restricted callers never reach the graph.
export function restrictedImports(rel, content, options) {
  try {
    const python = PY.test(rel)
    const record = python ? pythonRecords([{ content }], options)[0] : jsRecord({ rel, content })
    if (record?.error) return []
    const results = []
    for (const item of record.imports || []) {
      const spec = python ? item[1] : item.spec
      if (!/^[\w./@#-]{1,240}$/.test(spec)) continue
      const names = python ? item[2] : item.names
      if (python) results.push([item[0], spec, names])
      else results.push({ spec, line: item.line, names, mode: item.mode })
    }
    for (const { target, line, method } of record.launches || []) {
      if (target) results.push({ mode: 'subprocess', targetDigest: digest(target), line, method })
    }
    return results
  } catch {
    return []
  }
}

function ancestors(rel) {
  const result = []
  for (let d = posix.dirname(rel); ; d = posix.dirname(d)) {
    result.push(d)
    if (d === '.' || d === posix.dirname(d)) break
  }
  return result
}
function matchPattern(key, map) {
  if (!map || typeof map !== 'object') return
  if (Object.hasOwn(map, key)) return { value: map[key], match: '' }
  let best
  for (const [pattern, value] of Object.entries(map)) {
    const parts = pattern.split('*')
    const [prefix, suffix] = parts
    if (
      parts.length !== 2 ||
      !key.startsWith(prefix) ||
      !key.endsWith(suffix) ||
      key.length < prefix.length + suffix.length
    )
      continue
    if (
      !best ||
      prefix.length > best.length ||
      (prefix.length === best.length && suffix.length > best.suffix)
    ) {
      best = {
        length: prefix.length,
        suffix: suffix.length,
        value,
        match: key.slice(prefix.length, key.length - suffix.length),
      }
    }
  }
  return best
}
function candidatesFor(key, map) {
  const selected = matchPattern(key, map)
  return selected?.value.map((v) => v.replace('*', () => selected.match)) || []
}
function packageTarget(exp, mode, pattern = '', conditions = []) {
  if (typeof exp === 'string') return exp.replace('*', pattern)
  if (Array.isArray(exp)) return exp.map((x) => packageTarget(x, mode, pattern, conditions)).find(Boolean)
  if (exp && typeof exp === 'object') {
    for (const [key, val] of Object.entries(exp)) {
      if (key === mode || key === 'default' || key === 'node' || conditions.includes(key))
        return packageTarget(val, mode, pattern, conditions)
    }
  }
}
function resolvePackage(pkg, key, mode, conditions) {
  let sub = key.slice(pkg.name.length)
  let exp = pkg.exports
  if (exp) {
    if (typeof exp === 'object' && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith('.'))) {
      const rel = '.' + sub
      const hit = matchPattern(rel, exp)
      return hit && packageTarget(hit.value, mode, hit.match, conditions)
    }
    if (!sub) return packageTarget(exp, mode, '', conditions)
    return
  }
  return sub ? sub.slice(1) : (mode === 'import' && pkg.module) || pkg.main || 'index'
}

export function parseFiles(files, options, gaps) {
  const data = new Map(),
    records = new Map(),
    fileByPath = new Map(files.map((f) => [f.rel, f]))
  const configMap = new Map(),
    packages = new Map(),
    byName = new Map(),
    dirs = new Map(),
    pythonRoots = new Set(['.', 'src', 'lib', 'backend', ...(options.pythonRoots || [])])
  const exists = (p) => fileByPath.has(p)
  const issue = (path, kind, line = 1, ref = '') => gaps.push({ kind, path, line, ref: safeLabel(ref, 180) })
  const cache = options.cache
  let hits = 0
  let targetPaths
  const py = []
  for (const f of files) {
    const name = posix.basename(f.rel)
    if (!byName.has(name)) byName.set(name, [])
    byName.get(name).push(f.rel)
    if (f.scope === 'restricted' && f.imports?.length) {
      const imports = [], launches = []
      for (const item of f.imports) {
        if (item.mode !== 'subprocess') imports.push(item)
        else {
          targetPaths ??= new Map(files.map(file => [digest(file.rel), file.rel]))
          const target = targetPaths.get(item.targetDigest)
          if (target) launches.push({ target, line: item.line, method: item.method })
        }
      }
      records.set(f.rel, { imports, launches, restricted: true, names: [], uncertain: true })
      continue
    }
    if (f.scope !== 'text') continue
    if (
      ['package.json', 'tsconfig.json', 'jsconfig.json'].includes(name) ||
      /^tsconfig\..+\.json$/.test(name)
    ) {
      try {
        const val = parseJson(f.rel, f.content)
        if (!val || typeof val !== 'object') throw Error('invalid')
        data.set(f.rel, val)
        if (name !== 'package.json') configMap.set(f.rel, val)
        else {
          const d = posix.dirname(f.rel)
          const pkg = { ...val, dir: d, path: f.rel }
          dirs.set(d, pkg)
          if (val.name && typeof val.name === 'string') {
            if (!packages.has(val.name)) packages.set(val.name, [])
            packages.get(val.name).push(pkg)
          }
        }
      } catch {
        issue(f.rel, 'bad_config')
      }
    }
    if (!JS.test(f.rel) && !PY.test(f.rel) && !component.test(f.rel)) continue
    const saved = cache?.get(f.rel)
    if (saved?.hash === f.hash) {
      records.set(f.rel, saved.record)
      hits++
      continue
    }
    if (JS.test(f.rel) || component.test(f.rel)) {
      try {
        records.set(f.rel, jsRecord(f))
      } catch {
        records.set(f.rel, { error: 'syntax' })
      }
    } else py.push(f)
  }
  for (let j = 0; j < py.length; j += 800) {
    const chunk = py.slice(j, j + 800),
      parsed = pythonRecords(chunk, options)
    for (let i = 0; i < chunk.length; i++) records.set(chunk[i].rel, parsed[i])
  }
  if (cache) {
    cache.clear()
    for (const [p, record] of records) if (!record.error) cache.set(p, { hash: fileByPath.get(p).hash, record })
  }
  const configCache = new Map()
  function configAt(key, seen = new Set()) {
    if (configCache.has(key)) return configCache.get(key)
    if (seen.has(key) || seen.size >= 64) {
      issue(key, 'config_cycle')
      return null
    }
    seen.add(key)
    const config = configMap.get(key)
    if (!config) {
      issue(key, 'missing_config')
      return null
    }
    const dir = posix.dirname(key)
    let inherited = null
    if (config.extends) {
      if (typeof config.extends === 'string' && config.extends.startsWith('.')) {
        const stem = posix.join(dir, config.extends)
        inherited = configAt(stem.endsWith('.json') ? stem : stem + '.json', seen)
      } else issue(key, 'unsupported_extends')
    }
    const opts = config.compilerOptions || {}
    const base = typeof opts.baseUrl === 'string' ? posix.join(dir, opts.baseUrl) : inherited?.base
    const paths = opts.paths ? Object.create(null) : inherited?.paths || {}
    if (opts.paths)
      for (const [pattern, targets] of Object.entries(opts.paths)) {
        if (
          !Array.isArray(targets) ||
          !targets.length ||
          targets.some((x) => typeof x !== 'string') ||
          pattern.split('*').length > 2
        ) {
          issue(key, 'bad_config')
          continue
        }
        paths[pattern] = targets.map((x) => posix.join(base || dir, x))
      }
    const conditions = Array.isArray(opts.customConditions)
      ? opts.customConditions.filter((x) => typeof x === 'string')
      : inherited?.conditions || []
    const ret = { base, paths, conditions, keys: [key, ...(inherited?.keys || [])] }
    configCache.set(key, ret)
    return ret
  }
  for (const name of configMap.keys()) configAt(name)
  function configOf(rel) {
    for (const dir of ancestors(rel))
      for (const cfg of ['tsconfig.json', 'jsconfig.json']) {
        const p = posix.join(dir, cfg)
        if (configMap.has(p)) return configAt(p)
      }
  }
  function asFile(p, typed) {
    p = posix.normalize(p).replace(/\/$/, '') || '.'
    if (p.startsWith('../') || p.startsWith('/')) return
    let variants = []
    if (typed && /\.(?:js|jsx|mjs|cjs)$/.test(p)) {
      const ext = posix.extname(p)
      const list =
        ext === '.mjs' ? ['.mts', '.d.mts'] : ext === '.cjs' ? ['.cts', '.d.cts'] : ['.ts', '.tsx', '.d.ts']
      variants.push(...list.map((e) => p.slice(0, -ext.length) + e))
    }
    variants.push(p)
    for (const e of EXTS) variants.push(p + e)
    const pkg = dirs.get(p)
    if (pkg?.main && typeof pkg.main === 'string') variants.push(posix.join(p, pkg.main))
    for (const e of EXTS) variants.push(posix.join(p, 'index' + e))
    return variants.find(exists)
  }
  function resolveJs(p, spec, mode) {
    const name = spec.replace(/[?#].*$/, '')
    const typed = /\.[cm]?tsx?$/.test(p)
    if (spec.startsWith('.')) {
      const rel = posix.join(posix.dirname(p), name)
      const target = asFile(rel, typed)
      const runtime =
        typed && target !== rel && exists(rel) && /\.(?:js|jsx|mjs|cjs)$/.test(rel) ? rel : undefined
      return { target, runtime }
    }
    if (spec.startsWith('#')) {
      const owner = ancestors(p)
        .map((d) => dirs.get(d))
        .find(Boolean)
      const h = matchPattern(spec, owner?.imports)
      const value = h && packageTarget(h.value, mode, h.match)
      if (!value?.startsWith('./')) return { via: owner ? [owner.path] : [] }
      return { target: asFile(posix.join(owner.dir, value), typed), via: [owner.path] }
    }
    if (spec.startsWith('/')) return { target: asFile(name.slice(1), typed) }
    const cfg = configOf(p)
    if (cfg) {
      const refer = candidatesFor(name, cfg.paths)
      for (const ref of refer) {
        const target = asFile(ref, typed)
        if (target) return { target, via: cfg.keys }
      }
      if (refer.length) return { via: cfg.keys }
      if (cfg.base) {
        const target = asFile(posix.join(cfg.base, name), typed)
        if (target) return { target, via: cfg.keys }
      }
    }
    const key = name
      .split('/')
      .slice(0, name.startsWith('@') ? 2 : 1)
      .join('/')
    if (packages.has(key)) {
      const pkgs = packages.get(key)
      const owner = ancestors(p)
        .map((x) => dirs.get(x))
        .find(Boolean)
      const pkg = owner?.name === key && owner?.exports ? owner : pkgs.length === 1 ? pkgs[0] : null
      if (!pkg) return { ambiguous: true }
      const conditions = typed ? cfg?.conditions || [] : []
      const to = resolvePackage(pkg, name, mode, conditions)
      const canResolve = typeof to === 'string' && !to.startsWith('../') && !posix.isAbsolute(to)
      const target = canResolve ? asFile(posix.join(pkg.dir, to), typed) : undefined
      const via = [pkg.path]
      if (conditions.length && to !== resolvePackage(pkg, name, mode)) via.push(...cfg.keys)
      let hints = []
      if (!target && canResolve && /(^|\/)(dist|lib|build|out)\//.test(to)) {
        const suffix = name === key ? 'index' : name.slice(key.length + 1)
        hints = distinct(
          [asFile(posix.join(pkg.dir, suffix), true), asFile(posix.join(pkg.dir, 'src', suffix), true)].filter(
            Boolean
          )
        )
      }
      return { target, via, hints }
    }
    return { external: !/^(@\/|~\/|#|\/)/.test(spec) }
  }
  const knownPackages = new Set()
  for (const rel of records.keys())
    if (PY.test(rel)) {
      for (const r of pythonRoots) {
        const name = r === '.' ? rel : rel.startsWith(r + '/') ? rel.slice(r.length + 1) : ''
        if (name) knownPackages.add(name.split('/')[0].replace(/\.pyi?$/, ''))
      }
    }
  function resolvePy(rel, spec) {
    const dots = spec.match(/^\.+/)?.[0].length || 0
    const stem = spec.slice(dots).replaceAll('.', '/')
    const roots = dots ? [rel.split('/').slice(0, -dots).join('/')] : [...pythonRoots]
    if (dots >= rel.split('/').length) return {}
    const possible = []
    for (const base of roots) {
      const p = posix.join(base, stem)
      const hit = [p + '.py', posix.join(p, '__init__.py'), p + '.pyi'].find(exists)
      if (hit) possible.push(hit)
    }
    const uniq = distinct(possible)
    if (uniq.length > 1) return { ambiguous: true }
    return { target: uniq[0], external: !dots && !knownPackages.has(spec.split('.')[0]) }
  }

  const signals = []
  const edges = [],
    symbols = [],
    seen = new Set(),
    routes = new Map(),
    routesByNorm = new Map(),
    external = new Map(),
    configDeps = new Set()
  function add(from, to, type, line = 1, reason = '', hard = true, names = [], binding) {
    if (!to || to === from || !fileByPath.has(to)) return
    const key = [from, to, type, line, reason].join('\0')
    if (seen.has(key)) return
    seen.add(key)
    edges.push({
      from,
      to,
      type,
      line,
      reason: safeLabel(reason),
      provenance: hard ? 'static' : 'inferred',
      confidence: hard ? 1 : 0.35,
      names,
      ...binding,
    })
  }
  for (const [rel, r] of records) {
    if (r.error) {
      issue(rel, r.error === 'python_unavailable' ? r.error : 'syntax', r.error.line || r.line)
      continue
    }
    const py = PY.test(rel)
    for (const { target, method, line } of r.launches || []) {
      if (!target) issue(rel, 'dynamic', line, 'child_process.' + method)
      else if (!exists(target)) issue(rel, 'unresolved', line, target)
      else {
        add(rel, target, 'subprocess', line, 'child_process.' + method)
        if (fileByPath.get(target).scope !== 'text') issue(rel, 'target_content_unavailable', line, target)
      }
    }
    for (const [line, kind, target] of r.signals || []) signals.push({ path: rel, line, kind, target })
    for (const [line, name, type, end] of r.names)
      if (name && name.length < 120) symbols.push({ path: rel, line, name, type, end })
    for (const [line, name] of r.tests || []) if (name) symbols.push({ path: rel, line, name, type: 'test' })
    const registerRoute = (pathRel, lineNum, method, url, fn) => {
      const entry = { path: pathRel, line: lineNum, method, fn, url }
      if (!routes.has(url)) routes.set(url, [])
      if (!routes.get(url).some((x) => x.path === pathRel && x.line === lineNum && x.method === method))
        routes.get(url).push(entry)
      const norm = normalizeRoute(url)
      if (norm.length > 1) {
        if (!routesByNorm.has(norm)) routesByNorm.set(norm, [])
        if (!routesByNorm.get(norm).some((x) => x.path === pathRel && x.line === lineNum && x.method === method))
          routesByNorm.get(norm).push(entry)
      }
      symbols.push({ path: pathRel, line: lineNum, name: method + ' ' + url, type: 'route' })
    }
    for (const [line, method, url, fn] of r.routes || []) {
      registerRoute(rel, line, method, url, fn)
    }
    for (const item of r.imports) {
      const { line, spec, names, mode } = py ? { line: item[0], spec: item[1], names: item[2] } : item
      if (!spec) continue
      const result = py ? resolvePy(rel, spec) : resolveJs(rel, spec, mode)
      const target = result.target
      for (const cfg of result.via || []) {
        add(rel, cfg, 'resolution', line, spec)
        configDeps.add(cfg)
      }
      for (const hint of result.hints || []) add(rel, hint, 'build_candidate', line, spec, false, names)
      if (result.runtime) {
        issue(rel, 'runtime_type_collision', line, spec)
        add(rel, result.runtime, 'runtime_candidate', line, spec, false, names)
      }
      if (result.ambiguous) {
        issue(rel, 'ambiguous', line, spec)
        continue
      }
      let child = false
      if (py && (target?.endsWith('/__init__.py') || spec.endsWith('.') || (!target && !result.external))) {
        for (const n of names) {
          const mod = spec + (spec.endsWith('.') ? '' : '.') + n
          const matched = resolvePy(rel, mod)
          if (matched.target) {
            add(rel, matched.target, 'imports', line, mod, true, [n])
            child = true
          }
        }
      }
      if (!target && !child) {
        if (r.restricted) continue
        if (result.external) {
          external.set(spec, (external.get(spec) || 0) + 1)
        } else issue(rel, 'unresolved', line, spec)
        continue
      }
      if (py && target && !spec.startsWith('.')) {
        const owner = posix.dirname(target)
        for (const parent of ancestors(target)) {
          if (parent === '.' || rel.startsWith(parent + '/')) break
          const init = posix.join(parent, '__init__.py')
          if (exists(init) && init !== target) add(rel, init, 'package_init', line, spec)
          if (parent === owner && spec.indexOf('.') < 0) break
        }
      }
      const binding = item.reexports
        ? { reexports: item.reexports }
        : item.wildcard
          ? { wildcard: true }
          : undefined
      add(rel, target, 'imports', line, spec, true, names, binding)
      if (target && fileByPath.get(target)?.scope !== 'text')
        issue(rel, 'target_content_unavailable', line, spec)
      const provider = records.get(target)
      if (!py && provider?.esm && !provider.uncertain && names.length) {
        const missing = names.filter((n) => !provider.exports.includes(n))
        if (missing.length) issue(rel, 'missing_export', line, spec + ' ' + missing.join(' '))
      }
    }
  }

  const registerExtraRoute = (pathRel, lineNum, method, url, fn = '') => {
    const entry = { path: pathRel, line: lineNum, method, fn, url }
    if (!routes.has(url)) routes.set(url, [])
    if (!routes.get(url).some((x) => x.path === pathRel && x.line === lineNum && x.method === method))
      routes.get(url).push(entry)
    const norm = normalizeRoute(url)
    if (norm.length > 1) {
      if (!routesByNorm.has(norm)) routesByNorm.set(norm, [])
      if (!routesByNorm.get(norm).some((x) => x.path === pathRel && x.line === lineNum && x.method === method))
        routesByNorm.get(norm).push(entry)
    }
    symbols.push({ path: pathRel, line: lineNum, name: method + ' ' + url, type: 'route' })
  }
  // Resolve cross-file Python FastAPI/Flask router mounts (e.g. app.include_router(orders_router, prefix="/api/v1"))
  for (const [rel, r] of records) {
    if (!PY.test(rel) || r.restricted || !r.router_mounts?.length) continue
    const aliases = r.import_aliases || {}
    for (const [, expr, prefix] of r.router_mounts) {
      const head = expr.split('.')[0]
      const candidates = distinct([aliases[head + '::member'], aliases[head]].filter(Boolean))
      let target = null
      for (const spec of candidates) {
        const res = resolvePy(rel, spec)
        if (res.target && records.get(res.target)?.routes?.length) {
          target = res.target
          break
        }
      }
      if (!target) continue
      for (const [rLine, method, url, fn] of records.get(target).routes) {
        const fullUrl = url.startsWith(prefix) ? url : prefix + (url === '/' ? '' : url)
        registerExtraRoute(target, rLine, method, fullUrl || '/', fn)
      }
    }
  }
  // Extract Go (Gin/Echo/Chi/net-http) & Java (Spring Boot) backend HTTP routes for cross-stack linking
  for (const f of files) {
    if (f.scope !== 'text' || f.size > 1_048_576) continue
    if (/\.go$/i.test(f.rel) && !/_test\.go$/i.test(f.rel)) {
      const groups = new Map()
      const lines = f.content.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i]
        if (/^\s*\/\//.test(lineText)) continue
        const gm = /\b(\w+)\s*:?=\s*(\w+)\.Group\s*\(\s*"(\/[^"]*)"/.exec(lineText)
        if (gm) {
          const parentPrefix = groups.get(gm[2]) || ''
          groups.set(gm[1], (parentPrefix + gm[3]).replace(/\/+/g, '/').replace(/\/$/, ''))
          continue
        }
        const rm =
          /(?:\b(\w+)\.)?(GET|POST|PUT|DELETE|PATCH|HandleFunc|Handle)\s*\(\s*"(?:(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+)?(\/[^"]*)"/.exec(
            lineText
          )
        if (rm) {
          const prefix = rm[1] ? groups.get(rm[1]) || '' : ''
          const rawUrl = rm[4]
          const fullUrl = (prefix + (rawUrl === '/' && prefix ? '' : rawUrl)).replace(/\/+/g, '/') || '/'
          const method = rm[3] ? rm[3].toUpperCase() : /^Handle/i.test(rm[2]) ? 'ANY' : rm[2].toUpperCase()
          registerExtraRoute(f.rel, i + 1, method, fullUrl)
        }
      }
    } else if (/\.java$/i.test(f.rel) && !/Test\.java$/i.test(f.rel)) {
      let classPrefix = ''
      let sawClass = false
      const lines = f.content.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i]
        if (/^\s*(?:\/\/|\/\*|\*)/.test(lineText)) continue
        if (!sawClass && /\bclass\s+[A-Z]/.test(lineText)) sawClass = true
        const mm = /@(Get|Post|Put|Delete|Patch|Request)Mapping\b(?:\s*\(([^)]*)\))?/.exec(lineText)
        if (!mm) continue
        const kind = mm[1].toUpperCase()
        const inner = mm[2] || ''
        const pm = /(?:(?:value|path)\s*=\s*)?"([^"]*)"/.exec(inner)
        const rawSub = pm ? pm[1].trim() : ''
        const sub = rawSub ? (rawSub.startsWith('/') ? rawSub : '/' + rawSub) : ''
        if (!sawClass && kind === 'REQUEST' && sub) {
          classPrefix = sub.replace(/\/$/, '')
          continue
        }
        const fullUrl = (classPrefix + sub).replace(/\/+/g, '/') || '/'
        if (fullUrl.length > 1) {
          registerExtraRoute(f.rel, i + 1, kind === 'REQUEST' ? 'ANY' : kind, fullUrl)
        }
      }
    }
  }

  for (const [rel, r] of records) {
    if (r.restricted) continue
    for (const [line, type, raw] of r.refs || []) {
      if (type === 'dynamic') {
        issue(rel, 'dynamic', line, raw)
        continue
      }
      const resource = raw.split('?')[0]
      const directRoutes = routes.get(resource) || []
      const norm = normalizeRoute(raw)
      const matchedRoutes = directRoutes.length ? directRoutes : norm.length > 1 ? routesByNorm.get(norm) || [] : []
      for (const route of matchedRoutes)
        add(rel, route.path, 'route', line, route.method + ' ' + (route.url || resource), false)
      if (type === 'route_ref') continue
      const candidate = byName.get(posix.basename(resource))
      if (candidate?.length === 1 && !JS.test(resource) && !PY.test(resource)) {
        add(rel, candidate[0], 'resource', line, resource, false)
      }
    }
    if (PY.test(rel) && /(^|\/)test_[^/]+\.py$|_test\.py$/i.test(rel)) {
      const lines = fileByPath.get(rel).content.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        for (const ref of lines[i].matchAll(
          /(?:^|[^\w-])((?:[\w.-]+\/)*(?:test_[\w.-]+|[\w.-]+_test)\.py)(?=::|[\x60'":.,\s]|$)/g
        )) {
          const name = ref[1]
          const local = posix.join(posix.dirname(rel), name)
          const possible = byName.get(posix.basename(name))
          const target = exists(local)
            ? local
            : exists(name)
              ? name
              : possible?.length === 1
                ? possible[0]
                : null
          if (target) add(rel, target, 'test_reference', i + 1, name, false)
        }
      }
    }
    if (PY.test(rel) && r.tests?.length) {
      const catalog = new Map()
      for (const p of [rel, ...ancestors(rel).map((d) => posix.join(d, 'conftest.py'))]) {
        for (const [line, n, params, auto] of records.get(p)?.fixtures || []) {
          if (!catalog.has(n)) catalog.set(n, { line, params, auto, p })
        }
      }
      for (const [line, name, params] of r.tests) {
        const pending = new Set([...params, ...[...catalog.keys()].filter((n) => catalog.get(n).auto)])
        for (const n of pending) {
          const fix = catalog.get(n)
          if (!fix) continue
          add(rel, fix.p, 'fixture', line, name + ': ' + n)
          for (const pn of fix.params) pending.add(pn)
        }
      }
    }
  }
  for (const f of files) {
    if (f.scope !== 'text' || records.has(f.rel) || f.size > 1_048_576) continue
    const content = f.content
    for (const m of content.matchAll(
      /(?:src|href)=["']([^'"]+)["']|\b([\w./\\-]+\.(?:md|py|[cm]?[jt]sx?|html|csv|json|sql|gz|bat|ps1))\b/gi
    )) {
      const name = (m[1] || m[2]).replaceAll('\\', '/')
      const direct = posix.join(posix.dirname(f.rel), name)
      const matches = byName.get(posix.basename(name))
      const target = fileByPath.has(direct)
        ? direct
        : fileByPath.has(name)
          ? name
          : matches?.length === 1
            ? matches[0]
            : null
      if (target) add(f.rel, target, 'mention', 1, name, false)
    }
  }
  analyzeLanguages(files, options, add, issue, symbols)
  // Auto-infer cross-language schema/DTO contracts between backend models/routes (Python/Go/Java/C#/Rust) and TypeScript types.
  {
    const genericTypes = new Set([
      'Config',
      'State',
      'Error',
      'Result',
      'Entry',
      'Model',
      'Options',
      'Params',
      'Props',
      'Response',
      'Request',
      'Item',
      'Record',
      'Status',
      'Payload',
    ])
    const tsTypesByName = new Map()
    const backendTypesByName = new Map()
    const addType = (map, name, file) => {
      if (genericTypes.has(name)) return
      if (!map.has(name)) map.set(name, new Set())
      map.get(name).add(file)
    }
    const backendTestPath = /(^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go)|[^/]*Test\.(?:java|cs))$/i
    for (const f of files) {
      if (f.scope !== 'text' || f.size > 1_048_576) continue
      if (/\.(?:ts|tsx)$/i.test(f.rel)) {
        for (const m of f.content.matchAll(/\bexport\s+(?:interface|type|enum|class)\s+([A-Z][A-Za-z0-9_]{3,})\b/g)) {
          addType(tsTypesByName, m[1], f.rel)
        }
      } else if (PY.test(f.rel) && !backendTestPath.test(f.rel)) {
        for (const m of f.content.matchAll(/^\s*class\s+([A-Z][A-Za-z0-9_]{3,})\s*(?:\(|:)/gm)) {
          addType(backendTypesByName, m[1], f.rel)
        }
      }
    }
    const multiLangTypeKinds = new Set([
      'type_spec',
      'struct_item',
      'enum_item',
      'class_declaration',
      'interface_declaration',
      'record_declaration',
      'struct_declaration',
      'enum_declaration',
    ])
    for (const sym of symbols) {
      if (!multiLangTypeKinds.has(sym.type)) continue
      if (JS.test(sym.path) || PY.test(sym.path) || backendTestPath.test(sym.path)) continue
      if (/^[A-Z][A-Za-z0-9_]{3,}$/.test(sym.name)) addType(backendTypesByName, sym.name, sym.path)
    }
    for (const [name, tsFiles] of tsTypesByName) {
      const backendFiles = backendTypesByName.get(name)
      if (!backendFiles) continue
      for (const tsFile of tsFiles) {
        for (const backendFile of backendFiles) {
          add(tsFile, backendFile, 'contract', 1, 'auto_schema:' + name, false, [name])
        }
      }
    }
    // Bridge route-calling TS files (e.g. api.ts) to imported TS type/model/schema/dto files (including types/*.ts)
    const routeEdgesByCaller = new Map()
    const tsTypeImportsByCaller = new Map()
    const tsTypeFile = /(?:^|\/)(?:types?|models?|schemas?|contracts?|dtos?|interfaces?)(?:\/[^/]+)?\.(?:ts|tsx)$/i
    for (const e of edges) {
      if (e.type === 'route') {
        if (!routeEdgesByCaller.has(e.from)) routeEdgesByCaller.set(e.from, [])
        routeEdgesByCaller.get(e.from).push(e)
      } else if (e.type === 'imports' && /\.(?:ts|tsx)$/i.test(e.from) && tsTypeFile.test(e.to)) {
        if (!tsTypeImportsByCaller.has(e.from)) tsTypeImportsByCaller.set(e.from, [])
        tsTypeImportsByCaller.get(e.from).push(e)
      }
    }
    for (const [caller, rEdges] of routeEdgesByCaller) {
      const tEdges = tsTypeImportsByCaller.get(caller)
      if (!tEdges?.length) continue
      for (const re of rEdges) {
        const routeTokens = (re.reason || '')
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= 4 && !['http', 'https', 'post', 'delete', 'patch', 'index', 'list', 'data', 'info', 'item', 'items', 'status'].includes(w))
        if (!routeTokens.length) continue
        for (const te of tEdges) {
          const matchedNames = (te.names || []).filter((n) => {
            const nl = n.toLowerCase()
            return routeTokens.some((tok) => nl.includes(tok))
          })
          if (matchedNames.length) {
            add(te.to, re.to, 'contract', 1, 'auto_route_type:' + matchedNames.slice(0, 3).join(','), false, matchedNames.slice(0, 8))
          }
        }
      }
    }
  }
  for (const e of options.contracts || []) {
    if (!fileByPath.has(e.from) || !fileByPath.has(e.to)) {
      issue(e.from, 'missing_contract_endpoint', 1, e.to)
      continue
    }
    add(e.from, e.to, 'contract', 1, e.reason, true, e.fields || [])
  }
  for (const [rel, x] of records) {
    const used = new Set()
    for (const [line, token] of x.uses || []) {
      const k = token.split('.').at(-1)
      if (!used.has(k) && used.size < 600) {
        symbols.push({ path: rel, name: token, type: 'call', line })
        used.add(k)
      }
    }
  }
  return { edges, symbols, signals, external: [...external], cacheHits: hits }
}
