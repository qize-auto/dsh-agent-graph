// Loaded by Node's test runner. Observe only the entry test's own thread.
import { registerHooks } from 'node:module'
import { isMainThread } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { appendFileSync } from 'node:fs'
import path from 'node:path'

const entry = path.basename(process.argv[1] || '')
const source = path.resolve('zhibian')
if (isMainThread && entry.endsWith('.test.mjs') && process.env.ZHIBIAN_TRACE_DIR) {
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
