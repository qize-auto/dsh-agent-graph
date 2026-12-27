import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const IGNORE_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target',
  '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.next',
  '.cache', 'coverage', '.idea', '.vscode', 'logs',
])
export const IGNORE_FILES = new Set(['.DS_Store', 'Thumbs.db', '.env'])
export const TEXT_EXT = new Set([
  '.md', '.mdx', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini',
  '.cfg', '.conf', '.csv', '.tsv', '.xml', '.html', '.htm', '.css', '.scss',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs',
  '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh', '.ps1',
  '.sql', '.graphql', '.proto', '.vue', '.svelte', '.tex', '.r', '.jl',
])
const MEDIA_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.pdf',
  '.mp4', '.mov', '.webm', '.mkv', '.mp3', '.wav', '.m4a', '.ogg',
])
const MEDIA_MAX_BYTES = 8 * 1024 * 1024

export const SCHEMA_VERSION = 1
const states = new Set(['verified', 'unverified', 'legacy-unverified', 'stale', 'missing', 'deferred'])

// A missing first index is normal. Never silently replace an unreadable baseline.
export function loadGraph(file, indexed) {
  try {
    const graph = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (graph.schemaVersion !== undefined && graph.schemaVersion !== SCHEMA_VERSION) {
      throw Error('unsupported schema ' + graph.schemaVersion)
    }
    if (!graph.nodes || Array.isArray(graph.nodes) || typeof graph.nodes !== 'object' ||
        !Array.isArray(graph.edges)) throw Error('invalid graph structure')
    for (const [rel, node] of Object.entries(graph.nodes)) {
      if (node?.rel !== rel || !states.has(node.state) || typeof node.hash !== 'string') {
        throw Error('invalid node ' + rel)
      }
    }
    if (graph.edges.some(e => typeof e?.from !== 'string' || typeof e?.to !== 'string')) {
      throw Error('invalid edge')
    }
    return graph
  } catch (err) {
    if (err.code === 'ENOENT' && !indexed) return { nodes: {}, edges: [], lastIndexAt: 0 }
    throw Error('Cannot load graph.json. Restore a known snapshot before retrying. ' + err.message)
  }
}

// The hash, summary and imports must all come from the same read. Buffers and
// file content live for a single scan only and are never written to graph.json.
export function scanFiles(root, options) {
  const files = []
  const dirKey = name => process.platform === 'win32' ? name.toLowerCase() : name
  const excluded = new Set((options.excludeRootDirs || []).map(dirKey))
  const limits = {}
  let total = 0
  function walk(dir, depth) {
    if (depth > 12) {
      limits.maxDepth = path.relative(root, dir)
      return
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (limits.maxFiles || limits.maxTotalBytes) return
      const name = entry.name
      const abs = path.join(dir, name)
      if (entry.isDirectory()) {
        if (depth === 0 && excluded.has(dirKey(name))) continue
        if (!IGNORE_DIRS.has(name) && (!name.startsWith('.') || name === '.config')) walk(abs, depth + 1)
        continue
      }
      if (!entry.isFile() || IGNORE_FILES.has(name)) continue
      const ext = path.extname(name).toLowerCase()
      const binary = MEDIA_EXT.has(ext)
      if (ext && !TEXT_EXT.has(ext) && !binary) continue
      const rel = path.relative(root, abs).split(path.sep).join('/')
      const stat = fs.statSync(abs)
      if (stat.size > (binary ? MEDIA_MAX_BYTES : options.maxFileBytes)) {
        limits[binary ? 'maxMediaBytes' : 'maxFileBytes'] ||= rel
        continue
      }
      if (files.length >= options.maxFiles) {
        limits.maxFiles = rel
        return
      }
      if (total + stat.size > options.maxTotalBytes) {
        limits.maxTotalBytes = rel
        return
      }
      const buffer = fs.readFileSync(abs)
      if (buffer.length !== stat.size) throw Error('file changed during scan: ' + rel)
      if (!binary && buffer.subarray(0, 4096).includes(0)) continue
      total += buffer.length
      files.push({ abs, rel, binary, size: buffer.length, mtime: Math.round(stat.mtimeMs),
        hash: crypto.createHash('sha1').update(buffer).digest('hex'),
        content: binary ? '' : buffer.toString('utf8') })
    }
  }
  walk(root, 0)
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
    files.map(f => [f.rel, f.hash]), limits, options.maxEdges,
  ])).digest('hex')
  return { files, limits, fingerprint, truncated: Object.keys(limits).length > 0 }
}
