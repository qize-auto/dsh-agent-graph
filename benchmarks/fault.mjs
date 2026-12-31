// Only loaded in an isolated child process for one named regression test.
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

export const probes = [
  {
    module: 'cli.mjs', test: 'english.test.mjs', pattern: 'CLI help and both MCP',
    before: '--profile lite|full', after: '--profile unavailable', occurrences: 5,
    assertion: 'ERR_ASSERTION', marker: '--profile unavailable',
  },
  {
    module: 'analysis.mjs', test: 'retrieval.test.mjs', pattern: 'targeted impact',
    before: 'traceImpact(index, keys, options.target, options)',
    after: 'traceImpact(index, keys, options.target, { ...options, limit: 1 })',
    assertion: 'ERR_ASSERTION', marker: '1 !== 3',
  },
  {
    module: 'ranking.mjs', test: 'ranking.test.mjs', pattern: 'optional reading order',
    before: 'return scored.sort(', after: 'return scored.slice(0, 0).sort(',
    assertion: 'ERR_ASSERTION', marker: 'src/checkout.ts',
  },
  {
    module: 'retrieval.mjs', test: 'retrieval.test.mjs', pattern: 'targeted impact',
    before: 'page(chain.reverse(),', after: 'page(chain,',
    assertion: 'ERR_ASSERTION', marker: 'provider.ts',
  },
]

const probe = probes.find(item => item.module === process.env.ZHIBIAN_PROBE)
if (probe) {
  const target = pathToFileURL('zhibian/' + probe.module).href
  registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      if (url !== target) return result
      const original = String(result.source)
      assert.equal(original.split(probe.before).length - 1, probe.occurrences ?? 1, 'Mutation site changed')
      return { ...result, source: original.replaceAll(probe.before, probe.after) }
    },
  })
}
