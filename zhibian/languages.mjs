import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { distinct, safeLabel } from './common.mjs'

const posix = path.posix
const types = {
  go: 'go',
  java: 'java',
  cs: 'c-sharp',
  c: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  h: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  hh: 'cpp',
  rs: 'rust',
  rb: 'ruby',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  ps1: 'powershell',
  psm1: 'powershell',
}
const worker = fileURLToPath(new URL('./syntax-worker.mjs', import.meta.url))
const addMap = (map, k, v) => {
  if (!map.has(k)) map.set(k, [])
  map.get(k).push(v)
}
function* ancestors(p) {
  for (let d = posix.dirname(p); ; d = posix.dirname(d)) {
    yield d
    if (d === '.' || d === '/') break
  }
}
function readRecords(files, opts, issue) {
  const records = new Map(),
    fresh = []
  for (const f of files) {
    if (f.scope !== 'text') continue
    if (/\.(?:swift|lua|kt|kts|scala|ex|exs|dart|zig|jl|r|erl|hs|clj|vb|fs|m|mm|groovy|pl|pas)$/i.test(f.rel)) {
      issue(f.rel, 'unsupported_language')
      continue
    }
    const ext = posix.extname(f.rel).slice(1).toLowerCase()
    if (!Object.hasOwn(types, ext)) continue
    const saved = opts.syntaxCache?.get(f.rel)
    if (saved && saved.hash === f.hash) records.set(f.rel, saved.record)
    else fresh.push({ f, language: types[ext] })
  }
  for (let i = 0; i < fresh.length;) {
    const chunk = []
    let size = 0
    while (i < fresh.length && chunk.length < 800 && size < 16 * 1024 * 1024) {
      const item = fresh[i++]
      chunk.push(item)
      size += item.f.size
    }
    let parsed
    try {
      const input = JSON.stringify(chunk.map((x) => [x.language, x.f.content]))
      parsed = JSON.parse(
        execFileSync(process.execPath, [worker], {
          cwd: path.dirname(worker),
          input,
          windowsHide: true,
          timeout: 60000,
          maxBuffer: 64 * 1024 * 1024,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      )
    } catch {
      parsed = []
    }
    for (let j = 0; j < chunk.length; j++) {
      const { f } = chunk[j]
      const record = parsed[j]
      if (!record || record.error) {
        issue(f.rel, 'parser_unavailable')
        continue
      }
      records.set(f.rel, record)
      opts.syntaxCache?.set(f.rel, { hash: f.hash, record })
    }
  }
  if (opts.syntaxCache) for (const p of opts.syntaxCache.keys()) if (!records.has(p)) opts.syntaxCache.delete(p)
  return records
}

export function analyzeLanguages(files, options, add, issue, symbols) {
  const extensions = readRecords(files, options, issue)
  if (!extensions.size) return
  const all = new Set(files.map((x) => x.rel)),
    packages = new Map(),
    classes = new Map(),
    javaPackages = new Map(),
    gofiles = new Map()
  for (const f of files) {
    if (posix.basename(f.rel) !== 'go.mod' || !f.content) continue
    const module = /^\s*module\s+["']?([^\s"']+)/m.exec(f.content)?.[1]
    if (module) addMap(packages, module, { dir: posix.dirname(f.rel), path: f.rel })
  }
  for (const [p, r] of extensions) {
    if (r.syntax) issue(p, 'syntax')
    if (r.partial) issue(p, 'parser_limit')
    if (r.language === 'go' && !p.endsWith('_test.go')) addMap(gofiles, posix.dirname(p), p)
    for (const [line, name, type, end] of r.names) {
      symbols.push({ path: p, line, name: safeLabel(name), type, end })
      if (!['java', 'c-sharp'].includes(r.language) || !/class|interface|enum|struct|record/.test(type))
        continue
      for (const ns of r.packages.filter(Boolean)) {
        addMap(classes, r.language + ':' + ns + '.' + name, p)
        if (r.language === 'java') addMap(javaPackages, ns, p)
      }
    }
  }
  const goNames = [...packages.keys()].sort((a, b) => b.length - a.length)
  for (const [p, r] of extensions)
    for (const { type, target, line } of r.imports) {
      const dir = posix.dirname(p)
      const link = (to, hard = true) => add(p, to, type, line, target, hard)
      const gap = (kind) => issue(p, kind, line, target)
      const local = (variants, hard = true) => {
        const known = distinct(variants).filter((v) => all.has(v))
        if (!known.length) gap('unresolved')
        else if (known.length > 1) {
          gap('ambiguous')
          for (const v of known) link(v, false)
        } else link(known[0], hard)
      }
      if (type === 'dynamic') {
        gap('dynamic')
        continue
      }
      if (type === 'go') {
        const root = goNames.find((k) => target === k || target.startsWith(k + '/'))
        if (!root) continue
        if (packages.get(root).length !== 1) {
          gap('ambiguous')
          continue
        }
        const module = packages.get(root)[0]
        const basis = posix.join(module.dir, target.slice(root.length))
        const members = gofiles.get(basis) || []
        link(module.path)
        if (!members.length) gap('unresolved')
        for (const to of members) link(to)
      } else if (type === 'java') {
        let key = target
        while (key.includes('.') && !classes.has('java:' + key)) key = key.slice(0, key.lastIndexOf('.'))
        const selected = classes.get('java:' + key)
        if (selected) local(selected)
      } else if (type === 'java_wildcard') {
        for (const to of javaPackages.get(target) || []) link(to, false)
      } else if (type === 'namespace') {
        for (const symbol of r.types)
          for (const to of classes.get('c-sharp:' + target + '.' + symbol) || []) link(to, false)
      } else if (type === 'mod') {
        const folder = ['main.rs', 'lib.rs', 'mod.rs'].includes(posix.basename(p)) ? dir : p.slice(0, -3)
        local([posix.join(folder, target + '.rs'), posix.join(folder, target, 'mod.rs')])
      } else if (type === 'use') {
        const [prefix, mod] = target.split('::')
        const crate = [...ancestors(p)].find(
          (v) => all.has(posix.join(v, 'lib.rs')) || all.has(posix.join(v, 'main.rs'))
        )
        const base = prefix === 'crate' ? crate : prefix === 'super' ? posix.dirname(dir) : dir
        if (!base || !mod) {
          gap('unresolved')
          continue
        }
        local([posix.join(base, mod + '.rs'), posix.join(base, mod, 'mod.rs')], false)
      } else if (type === 'relative' || type === 'include' || type === 'shell') {
        const rel = posix.join(dir, target)
        if (r.language === 'ruby') local([rel, rel + '.rb'])
        else if (type === 'shell') local([rel, target], false)
        else local([rel])
      }
    }
}
