import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { digest } from '../../common.mjs'
import { checkPacket } from '../../packet-check.mjs'
const folder = process.argv[2]
const load = (prefix) => {
  const file = fs.readdirSync(folder).find((f) => f.startsWith(prefix + '_') && f.endsWith('.json'))
  const raw = fs.readFileSync(path.join(folder, file))
  console.log(JSON.stringify({ file, sha256: digest(raw) }))
  return JSON.parse(raw)
}
const original = load('06'),
  authority = load('07'),
  variants = load('08')
assert.equal(original.identity.project_id, authority.project)
assert.equal(original.identity.workspace_id, authority.workspace)
assert.equal(original.impact_state.basis_id, authority.required_revision)
assert.equal(original.impact_state.graph_version, authority.graph)
assert.equal(original.recovery.committed_seq, authority.commitWatermark)
assert.equal(original.collaboration.base_id, authority.base)
assert.equal(original.collaboration.candidate_id, authority.candidate)
assert.equal(original.decision.required_review_count, authority.requiredReviewers)
const policy = { equivalentKnowledge: authority.semanticKnowledgeAlternatives }
assert.equal(checkPacket(original, original, policy).action, 'MATCH')
let n = 0
for (const v of variants) {
  const x = structuredClone(original)
  for (const [where, value] of v.input_v2) {
    const keys = where.split('.')
    const leaf = keys.pop()
    const o = keys.reduce((obj, k) => obj[k], x)
    assert.ok(Object.hasOwn(o, leaf))
    o[leaf] = value
  }
  const verdict = checkPacket(x, original, policy)
  console.log(
    JSON.stringify({ id: v.id, actual: verdict.action, expected: v.gate_action, reasons: verdict.reasons })
  )
  if (verdict.action === v.gate_action && verdict.production_permitted === false) n++
}
console.log(
  JSON.stringify({
    matches: n,
    variants: variants.length,
    evaluator: digest(fs.readFileSync(new URL(import.meta.url))),
  })
)
assert.equal(n, 24)
