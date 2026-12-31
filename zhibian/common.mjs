import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const VERSION = '1.3.0'
export const id = (prefix) => prefix + '-' + randomUUID()
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map((x) => canonical(x ?? null)).join(',') + ']'
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .filter((k) => value[k] !== undefined)
        .map((k) => JSON.stringify(k) + ':' + canonical(value[k]))
        .join(',') +
      '}'
    )
  }
  return JSON.stringify(value)
}
export function digest(value) {
  const bytes = typeof value === 'string' || Buffer.isBuffer(value) ? value : canonical(value)
  return createHash('sha256').update(bytes).digest('hex')
}
export class Problem extends Error {
  constructor(code, reason, detail) {
    super(code + ': ' + reason)
    this.code = code
    this.detail = detail
  }
}
export function ensure(test, code, message, detail) {
  if (!test) throw new Problem(code, message, detail)
}
export const distinct = (a) => [...new Set(a)]
export const utc = () => new Date().toISOString()
export function required(s, name, limit = 8192) {
  ensure(
    typeof s === 'string' && s.trim() && s.length <= limit && !s.includes('\0'),
    'INVALID_INPUT',
    'Provide a valid ' + name
  )
  return s.trim()
}
export function inside(root, file) {
  const rel = path.relative(root, file)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}
export function canonicalPath(p) {
  let a = path.resolve(required(p, 'path'))
  const rest = []
  for (;;) {
    try {
      fs.lstatSync(a)
      return path.join(fs.realpathSync.native(a), ...rest)
    } catch (err) {
      if (err.code !== 'ENOENT' || path.dirname(a) === a) throw err
      rest.unshift(path.basename(a))
      a = path.dirname(a)
    }
  }
}
export function projectPath(p) {
  const raw = required(p, 'relative path', 2048)
  const rel = raw.replaceAll('\\', '/').replace(/^\.\//, '')
  ensure(
    !path.posix.isAbsolute(rel) &&
      !rel
        .split('/')
        .some(
          (s) =>
            !s ||
            s === '.' ||
            s === '..' ||
            /[\p{Cc}<>:"|?*]|[ .]$/u.test(s) ||
            /^(\.git|\.hg|\.svn|node_modules)$/i.test(s) ||
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)
        ),
    'INVALID_PATH',
    'Use a normalized relative path inside the project.'
  )
  return rel
}
export function fileAt(root, p) {
  const rel = projectPath(p)
  const abs = path.resolve(root, rel)
  ensure(inside(root, abs) && abs !== root, 'INVALID_PATH', 'The path is outside the project.')
  let a = root
  for (const segment of rel.split('/')) {
    a = path.join(a, segment)
    try {
      ensure(!fs.lstatSync(a).isSymbolicLink(), 'OUT_OF_SCOPE', 'Directory links and symbolic links are not followed.')
    } catch (e) {
      if (e.code === 'ENOENT') break
      throw e
    }
  }
  return abs
}
export const sensitiveName = (p) => {
  const norm = String(p || '').replaceAll('\\', '/')
  if (/(?:^|\/)\.env\.(?:example|sample|template|dist)$/i.test(norm)) return false
  return /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials?(?:\..*)?|secrets?(?:\..*)?|\.ssh|\.aws|\.gnupg|id_(?:dsa|rsa|ed25519)|[^/]*\.(?:pem|key|token|p8|keystore|pfx|p12|kdbx|jks|wallet|sqlite3?|db|mdb|sqlite-wal|db-wal))(?:\/|$)/i.test(
    norm
  )
}
export function sensitiveText(s, sourcePath = '') {
  if (
    /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:gh[pousr]_|sk-)[A-Za-z0-9_-]{20,}|(?:https?|postgres(?:ql)?|mongodb):\/\/[^/\s:@]+:[^/\s@]+@|authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+\S{8,}/i.test(
      s
    )
  )
    return true
  const pair =
    /(?:api[_-]?key|(?:access[_-]?)?token|password|secret|passwd|pwd)["']?\s*[:=]\s*(["']?)([\w+./=-]{10,})/gi
  for (const match of s.matchAll(pair)) {
    const [, quote, word] = match
    if (!quote && /\.(?:[cm]?[jt]sx?|pyi?|vue|svelte)$/i.test(sourcePath)) {
      const where = match.index + match[0].length
      const suffix = s.slice(where, where + 1)
      const left = s.slice(Math.max(0, match.index - 128), where - word.length).trimEnd()
      const identifier = /^[a-zA-Z_$][\w$]*$/
      if (
        identifier.test(word) &&
        left.endsWith('=') &&
        left
          .slice(0, -1)
          .trimEnd()
          .endsWith('.' + word)
      )
        continue
      if (
        left.endsWith(':') &&
        /\.tsx?$/i.test(sourcePath) &&
        /^[A-Z][a-zA-Z0-9_$]+$/.test(word) &&
        /[,;>}\s[]/.test(suffix)
      )
        continue
      if (
        /^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+$/.test(word) &&
        word.length < 72 &&
        (word.startsWith('process.env.') || word.startsWith('os.environ.') || /[,;[\]]/.test(suffix))
      )
        continue
    }
    if (
      !quote &&
      /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(word) &&
      s[match.index + match[0].length] === '('
    )
      continue
    return true
  }
  return false
}
export function safeLabel(s, n = 220) {
  if (!s || sensitiveText(s)) return ''
  return s
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n)
}
export function page(data, offset = 0, limit = 40) {
  ensure(
    Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= 500,
    'INVALID_INPUT',
    'Invalid page range.'
  )
  const items = data.slice(offset, offset + limit)
  const more = offset + items.length < data.length
  return {
    items,
    total: data.length,
    offset,
    remaining: Math.max(0, data.length - offset - items.length),
    next: more ? offset + items.length : null,
  }
}
export function atomicWrite(file, bytes) {
  const tmp = file + '.' + randomUUID() + '.partial'
  let fd
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmp, file)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    try {
      fs.unlinkSync(tmp)
    } catch {}
  }
}
