// The original trace observes only the entry test's main thread. A separate
// replay uses an inherited preload to observe actual CLI process starts.
import { registerHooks } from 'node:module'
import { isMainThread } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { appendFileSync } from 'node:fs'
import path from 'node:path'

const entry = path.basename(process.argv[1] || '')
const source = path.resolve('zhibian')
if (isMainThread && process.env.ZHIBIAN_CLI_TRACE && process.argv[1]) {
  if (entry.endsWith('.test.mjs')) process.env.ZHIBIAN_CALLER = entry
  if (path.resolve(process.argv[1]) === process.env.ZHIBIAN_CLI_ENTRY && process.env.ZHIBIAN_CALLER)
    appendFileSync(process.env.ZHIBIAN_CLI_TRACE, process.env.ZHIBIAN_CALLER + '\n')
} else if (isMainThread && entry.endsWith('.test.mjs') && process.env.ZHIBIAN_TRACE_DIR) {
  const output = path.join(process.env.ZHIBIAN_TRACE_DIR, entry + '.txt')
  registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      if (url.startsWith('file:')) {
        const file = fileURLToPath(url)
        if (path.dirname(file) === source && file.endsWith('.mjs'))
          appendFileSync(output, path.basename(file) + '\n')
        if (file === path.join(source, 'test', entry)) appendFileSync(output, '@entry\n')
      }
      return result
    },
  })
}
