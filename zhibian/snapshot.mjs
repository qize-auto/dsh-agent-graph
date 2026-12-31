import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { restrictedImports } from './parsers.mjs'
import { digest, ensure, inside, projectPath, sensitiveName, sensitiveText } from './common.mjs'

const ignored = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.gradle',
  'vendor',
  '.idea',
])
const produced = new Set(['out', 'build', 'dist', 'coverage', 'target', '.next'])
export function excludedPath(rel, exclude = []) {
  const file = rel.toLowerCase()
  return (
    file
      .split('/')
      .slice(0, -1)
      .some((part) => ignored.has(part)) ||
    sensitiveName(rel) ||
    exclude.some((entry) => {
      const prefix = projectPath(entry).toLowerCase()
      return file === prefix || file.startsWith(prefix + '/')
    })
  )
}
const textExt =
  /\.(mdx?|txt|rst|json5?|jsonl|webmanifest|ya?ml|toml|ini|cfg|conf|csv|tsv|xml|html?|css|scss|less|[cm]?[jt]sx?|pyi?|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|bat|cmd|ps1|sql|graphql|proto|vue|svelte|r|jl|lock|gradle|tsx|properties|env\.(?:example|sample|template|dist)|config)$/i
export const isTest = (p) =>
  /(^|\/)(test_[^/]+|[^/]+_test)\.py$|\.(spec|test)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)(?:__tests__|tests?)\/(?!.*(?:conftest|fixture|helper|utils|setup|__init__))[^\n]+\.[cm]?[jt]sx?$/i.test(
    p
  )
function linkedMetadata(root, common) {
  function pointer(file) {
    const stat = fs.lstatSync(file)
    ensure(stat.isFile() && stat.nlink === 1 && stat.size < 16384, 'OUT_OF_SCOPE', 'Invalid worktree pointer.')
    return fs.readFileSync(file, 'utf8').trim()
  }
  const marker = path.join(root, '.git')
  const match = /^gitdir: (.+)$/.exec(pointer(marker))
  ensure(match, 'WRONG_PROJECT', 'The pointer does not specify a metadata directory.')
  const derived = path.resolve(root, match[1])
  const allowed = path.join(common, 'worktrees')
  ensure(
    path.relative(allowed, path.dirname(derived)) === '',
    'OUT_OF_SCOPE',
    'Worktree metadata is outside the authorized Git directory.'
  )
  ensure(
    path.relative(derived, fs.realpathSync.native(derived)) === '',
    'OUT_OF_SCOPE',
    'Links cannot redirect worktree metadata.'
  )
  const owner = path.resolve(derived, pointer(path.join(derived, 'commondir')))
  const back = path.resolve(derived, pointer(path.join(derived, 'gitdir')))
  ensure(
    path.relative(common, owner) === '' && path.relative(marker, back) === '',
    'WRONG_PROJECT',
    'The worktree binding does not match the authorized directory.'
  )
  return derived
}
export function rootIdentity(root, options = {}) {
  const s = fs.lstatSync(root, { bigint: true })
  ensure(s.isDirectory() && !s.isSymbolicLink(), 'NO_PROJECT', 'Invalid project root.')
  const marker = path.join(root, '.git')
  let git = 'none'
  if (fs.existsSync(marker)) {
    const t = fs.lstatSync(marker, { bigint: true })
    git = [String(t.dev), String(t.ino), String(t.birthtimeNs)]
    if (t.isFile() && t.size < 16384n) {
      git.push(digest(fs.readFileSync(marker)))
      if (options.gitCommon) {
        const metadata = linkedMetadata(root, options.gitCommon)
        const index = fs.lstatSync(metadata, { bigint: true })
        git.push(metadata, String(index.dev), String(index.ino))
      }
    }
  }
  return digest([root, String(s.dev), String(s.ino), String(s.birthtimeNs), git])
}

function gitState(root, files, gaps, options) {
  const marker = path.join(root, '.git')
  if (!fs.existsSync(marker)) return null
  const out = {
    head: null,
    branch: null,
    tracked: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicts: [],
    excluded: [],
  }
  const stat = fs.lstatSync(marker)
  const linked = stat.isFile() && options.gitCommon ? linkedMetadata(root, options.gitCommon) : null
  if ((!stat.isDirectory() && !linked) || options.git === false) {
    gaps.push({ kind: 'git_unavailable', path: '.git', reason: 'External worktree metadata or Git access is not authorized.' })
    return out
  }
  out.linked = !!linked
  out.shallow = fs.existsSync(path.join(linked ? options.gitCommon : marker, 'shallow'))
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('GIT_')) delete env[k]
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
  })
  const run = (...args) =>
    execFileSync(
      options.gitBinary || 'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '-C', root, ...args],
      {
        cwd: path.dirname(process.execPath),
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      }
    )
  try {
    const indexed = run('ls-files', '--stage', '-z').split('\0').filter(Boolean)
    try {
      out.branch = run('symbolic-ref', '-q', '--short', 'HEAD').trim()
    } catch {}
    try {
      out.head = run('rev-parse', '--verify', 'HEAD').trim()
    } catch {
      ensure(out.branch, 'GIT_INCOMPLETE', 'Cannot verify Git HEAD.')
    }
    const tree = new Map()
    if (out.head)
      for (const entry of run('ls-tree', '-r', '-z', out.head).split('\0')) {
        if (!entry) continue
        const [mode, , hash] = entry.slice(0, entry.indexOf('\t')).split(' ')
        tree.set(entry.slice(entry.indexOf('\t') + 1), { mode, hash })
      }
    const seen = new Set()
    const byRel = new Map(files.map((f) => [f.rel, f]))
    const index = []
    for (const row of indexed) {
      const match = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]*)$/.exec(row)
      ensure(match, 'GIT_INCOMPLETE', 'Cannot read the staging index.')
      const [, mode, hash, stage, rel] = match
      const f = byRel.get(rel)
      seen.add(rel)
      const record = { rel, mode, hash, stage: Number(stage) }
      index.push(record)
      if (stage !== '0') {
        out.conflicts.push(rel)
        continue
      }
      const before = tree.get(rel)
      if (!before || before.hash !== hash || before.mode !== mode) out.staged.push(rel)
      if (!f) out.unstaged.push(rel)
      else if (f.gitHash && f.gitHash !== hash && f.gitNormalized !== hash) out.unstaged.push(rel)
      else if (f.gitHash !== hash && f.gitNormalized === hash) (out.line_endings ??= []).push(rel)
      if (!f?.gitHash) out.excluded.push(rel)
      if (mode === '160000' || mode === '120000') gaps.push({ path: rel, kind: 'special_git_entry' })
      if (f) f.tracked = true
    }
    for (const p of tree.keys()) if (!seen.has(p)) out.staged.push(p)
    if (out.conflicts.length) gaps.push({ path: '.git', kind: 'git_conflicts' })
    out.tracked = seen.size
    out.untracked = files.filter((f) => !seen.has(f.rel)).map((f) => f.rel)
    out.index_digest = digest(index)
    out.index_entries = index.map((x) => [x.rel, x.mode, x.hash, x.stage])
    out.head_entries = [...tree].map(([rel, x]) => [rel, x.mode, x.hash])
    if (options.capture) {
      out.index = index
      out.tree = [...tree].map(([rel, item]) => ({ rel, ...item }))
    }
    out.algorithm = out.head?.length === 64 || index[0]?.hash.length === 64 ? 'sha256' : 'sha1'
    return out
  } catch (error) {
    gaps.push({ path: '.git', kind: 'git_incomplete', reason: error.code || 'Git inventory failed.' })
    return out
  }
}
export function gitHash(bytes, algorithm = 'sha1') {
  return createHash(algorithm)
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex')
}
function gitChecksum(f, buf, algorithm) {
  f.gitHash = gitHash(buf, algorithm)
  if (buf.includes('\r\n') && !buf.includes(0)) {
    f.gitNormalized = gitHash(Buffer.from(buf.toString('binary').replace(/\r\n/g, '\n'), 'binary'), algorithm)
  }
}

// Every visible path gets a scope. Unsupported content never vanishes from the manifest.
export function scan(root, options = {}) {
  const {
    maxFiles = 120000,
    maxFileBytes = 4 * 1024 * 1024,
    maxBytes = 384 * 1024 * 1024,
    capture = false,
  } = options
  const identity = rootIdentity(root, options)
  const files = [],
    gaps = [],
    excluded = []
  let used = 0,
    reused = 0
  let halted = false
  const policy = new Set((options.exclude || []).map((p) => projectPath(p).toLowerCase()))
  const git = options.git !== false && fs.existsSync(path.join(root, '.git'))
  function walk(dir, prefix, generated, level) {
    if (level > 96) {
      gaps.push({ kind: 'depth', path: prefix })
      return
    }
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      gaps.push({ kind: 'unreadable_directory', path: prefix || '.' })
      return
    }
    for (const ent of entries) {
      if (halted) return
      const rel = prefix + ent.name
      const file = dir + path.sep + ent.name
      if (ent.isSymbolicLink() || (!ent.isFile() && !ent.isDirectory())) {
        gaps.push({ kind: 'link_or_special', path: rel })
        continue
      }
      if (ent.isFile() && rel === '.git') {
        excluded.push(rel)
        continue
      }
      if (ent.isDirectory()) {
        const lower = ent.name.toLowerCase()
        if (ignored.has(lower) || policy.has(rel.toLowerCase()) || sensitiveName(rel)) {
          excluded.push(rel + '/')
          continue
        }
        walk(file, rel + '/', generated || produced.has(lower), level + 1)
        continue
      }
      if (files.length >= maxFiles) {
        halted = true
        gaps.push({ kind: 'max_files', path: rel })
        return
      }
      const f = { rel, scope: 'unreadable', hash: null, size: 0 }
      files.push(f)
      try {
        const stat = fs.lstatSync(file)
        if (!stat.isFile() || stat.isSymbolicLink()) throw Error('path changed')
        if (stat.nlink > 1) {
          f.scope = 'restricted'
          f.size = stat.size
          f.hash = digest([stat.size, stat.ctimeMs, stat.nlink, String(stat.ino)])
          gaps.push({ kind: 'hardlink', path: rel })
          continue
        }
        f.size = stat.size
        f.mode = stat.mode & 0o777
        const old = options.reuse?.get(rel)
        const time = old?.stamp
        if (
          !capture &&
          time &&
          old.size === stat.size &&
          old.mode === f.mode &&
          time[0] === stat.dev &&
          time[1] === stat.ino &&
          time[2] === stat.birthtimeMs &&
          time[3] === stat.ctimeMs &&
          time[4] === stat.mtimeMs &&
          used + stat.size <= maxBytes &&
          stat.size <= maxFileBytes &&
          ['text', 'binary', 'artifact'].includes(old.scope) &&
          (old.scope === 'artifact') === generated &&
          (!git || old.gitHash)
        ) {
          // Only a prior authorized file with the same path, identity and metadata can take this path.
          files[files.length - 1] = git ? { ...old, tracked: false } : old
          used += stat.size
          reused++
          continue
        }
        projectPath(rel)
        if (!inside(root, file)) throw Error('path changed')
        const meta = () => {
          f.hash = digest([stat.size, stat.mtimeMs, stat.ctimeMs, String(stat.ino)])
        }
        if (sensitiveName(rel) || policy.has(rel.toLowerCase())) {
          f.scope = 'restricted'
          meta()
          continue
        }
        if (used + stat.size > maxBytes || stat.size > maxFileBytes) {
          f.scope = 'metadata'
          meta()
          gaps.push({ kind: 'size_limit', path: rel })
          continue
        }
        // Read-only previews may reuse verified content. Commit, gate and checkpoint scans never pass a cache.
        f.stamp = [stat.dev, stat.ino, stat.birthtimeMs, stat.ctimeMs, stat.mtimeMs]
        const bytes = fs.readFileSync(file)
        const after = fs.lstatSync(file)
        if (
          !after.isFile() ||
          after.size !== bytes.length ||
          bytes.length !== stat.size ||
          stat.ino !== after.ino ||
          stat.mtimeMs !== after.mtimeMs ||
          stat.ctimeMs !== after.ctimeMs
        )
          throw Error('unstable')
        used += bytes.length
        const text =
          (textExt.test(rel) ||
            /\.(?:mod|hh|hpp|hxx|cxx|cc|bash|psm1|swift|kts|scala|ex|exs|dart|zig|erl|hs|clj|vb|fs|m|mm|groovy|pl|pas)$/i.test(
              rel
            ) ||
            !path.extname(rel)) &&
          !bytes.subarray(0, 8192).includes(0)
        const content = text ? bytes.toString('utf8') : ''
        if (sensitiveText(text ? content : bytes.toString('utf8'), text ? rel : '')) {
          f.scope = 'restricted'
          meta()
          if (!generated && text && /\.(?:[cm]?[jt]sx?|pyi?|vue|svelte)$/i.test(rel)) {
            f.imports = restrictedImports(rel, content, options)
            gaps.push({ path: rel, kind: 'restricted_source' })
          }
          continue
        }
        f.hash = digest(bytes)
        f.scope = generated ? 'artifact' : text ? 'text' : 'binary'
        if (git) gitChecksum(f, bytes, options.gitAlgorithm)
        if (f.scope === 'text') f.content = content
        if (capture) f.bytes = bytes
      } catch (e) {
        gaps.push({ kind: 'unreadable_or_unstable', path: rel, reason: e.code || 'file changed' })
      }
    }
  }
  walk(root, '', false, 0)
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  excluded.sort()
  const repo = gitState(root, files, gaps, options)
  const prior = options.previous
  if (
    prior &&
    prior.identity === identity &&
    !repo &&
    !prior.git &&
    !gaps.length &&
    !prior.gaps.length &&
    reused === files.length &&
    files.length === options.reuse?.size &&
    digest(excluded) === digest(prior.excluded)
  ) {
    return {
      files,
      excluded,
      gaps,
      identity,
      reused,
      git: null,
      snapshot_id: prior.snapshot_id,
      bytes: used,
      unchanged: true,
    }
  }
  if (repo?.algorithm === 'sha256' && !options.gitAlgorithm)
    return scan(root, { ...options, gitAlgorithm: 'sha256' })
  const basis = {
    files: files.map((f) => [f.rel, f.hash, f.scope, f.mode]),
    excluded,
    gaps,
    git: repo ? [repo.head, repo.branch, repo.index_digest] : null,
    policy: options.policyHash || null,
  }
  return { files, excluded, gaps, identity, reused, git: repo, snapshot_id: digest(basis), bytes: used }
}

export function stableScan(root, options = {}) {
  for (let i = 0; i < 2; i++) {
    const a = scan(root, options),
      b = scan(root, { ...options, capture: false })
    if (a.snapshot_id === b.snapshot_id && a.identity === b.identity) return a
  }
  ensure(false, 'UNSTABLE_WORKSPACE', 'Consecutive scans differ. Wait for writes to finish and verify again.')
}
export function inventory(snap) {
  const counts = {}
  for (const f of snap.files) counts[f.scope] = (counts[f.scope] || 0) + 1
  const g = snap.git
  return {
    snapshot_id: snap.snapshot_id,
    total: snap.files.length,
    counts,
    reused: snap.reused || 0,
    bytes: snap.bytes,
    skipped_dirs: snap.excluded.slice(0, 50),
    skipped_count: snap.excluded.length,
    gaps: snap.gaps.slice(0, 30),
    gap_count: snap.gaps.length,
    git: g
      ? {
          head: g.head,
          branch: g.branch,
          index_digest: g.index_digest,
          linked: g.linked || false,
          shallow: g.shallow || false,
          tracked: g.tracked,
          staged: g.staged.length,
          unstaged: g.unstaged.length,
          untracked_or_ignored: g.untracked.length,
          unchecked: g.excluded.length,
          conflicts: g.conflicts.length,
          line_endings: g.line_endings?.length || 0,
        }
      : null,
  }
}
