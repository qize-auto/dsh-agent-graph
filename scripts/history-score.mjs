import { downstream, reverseEdges } from '../lib/core/dependents.js'

// git log -z --pretty=format:%x00%H%x00. Strip only the separator after
// the header. Trimming file names or splitting them on newlines loses paths.
export function parseLog(raw) {
  return raw.split(/\0[0-9a-f]{40,64}\0/).slice(1).map(part =>
    [...new Set(part.replace(/^\n/, '').split('\0').filter(Boolean))])
}

const round = n => Number(n.toFixed(3))
const mean = (rows, key) => rows.length ? round(rows.reduce((n, r) => n + r[key], 0) / rows.length) : null
const hits = (paths, reached) => paths.filter(p => reached.has(p)).length

export function scoreHistory({ nodes, edges }, commits) {
  const all = reverseEdges(edges)
  const hints = reverseEdges(edges.filter(e => e.provenance === 'inferred'))
  const other = reverseEdges(edges.filter(e => e.provenance !== 'inferred'))
  const primary = []
  const best = []
  const code = p => nodes[p].kind === 'code'
  const nonDoc = p => nodes[p].kind !== 'doc' &&
    !/\.(md|rst)$|(^|\/)(docs?|changelog|changes|history)(\.|\/|$)/i.test(p)
  for (const files of commits) {
    const changed = files.filter(p => Object.hasOwn(nodes, p))
    if (changed.length < 2 || changed.length > 12) continue
    const triggers = changed.filter(code)
    if (!triggers.length) continue
    let winner
    for (const trigger of triggers) {
      const rest = changed.filter(p => p !== trigger)
      const truth = rest.filter(code)
      const reached = downstream(all, [trigger], { depth: 8 })
      const hit = hits(rest, reached)
      if (trigger === triggers[0]) {
        primary.push({ trigger, hit, candidates: reached.size,
          recall: hit / rest.length, code: truth.length ? hits(truth, reached) / truth.length : null,
          hints: hits(rest, downstream(hints, [trigger], { depth: 8 })) / rest.length })
      }
      // Maintain original best-trigger / positive-hit and non-document metrics
      // solely for comparison with earlier reports, including their rounding.
      const targets = rest.filter(nonDoc)
      const row = { trigger, others: rest.length, codeOthers: targets.length,
        recallAll: round(hit / rest.length),
        recallCode: targets.length ? round(hits(targets, reached) / targets.length) : 1,
        recallInferred: round(hits(rest, downstream(hints, [trigger], { depth: 8 })) / rest.length),
        recallNonInferred: round(hits(rest, downstream(other, [trigger], { depth: 8 })) / rest.length) }
      if (!winner || row.recallAll > winner.recallAll ||
          (row.recallAll === winner.recallAll && row.recallCode > winner.recallCode)) winner = row
    }
    best.push(winner)
  }
  const rows = best.filter(row => row.recallAll > 0)
  const codeRows = rows.filter(row => row.codeOthers)
  const codePrimary = primary.filter(row => row.code !== null)
  const firstCandidates = primary.reduce((n, row) => n + row.candidates, 0)
  const firstHits = primary.reduce((n, row) => n + row.hit, 0)
  return {
    scanned: commits.length, allCommits: primary.length, zeroHits: primary.filter(row => !row.hit).length,
    firstRecall: mean(primary, 'recall'), firstCodeRecall: mean(codePrimary, 'code'),
    firstCodeCommits: codePrimary.length, firstInferred: mean(primary, 'hints'),
    firstCandidates, firstHits, firstPrecision: firstCandidates ? round(firstHits / firstCandidates) : null,
    commits: rows.length, coupledCommits: rows.length, codeCommits: codeRows.length,
    meanRecallAll: mean(rows, 'recallAll'), meanRecallCode: mean(codeRows, 'recallCode'),
    meanRecallInferred: mean(rows, 'recallInferred'), meanRecallNonInferred: mean(rows, 'recallNonInferred'),
    meanRecallAllCommits: mean(best, 'recallAll'),
    fullCoverageCommits: rows.filter(r => r.recallAll === 1).length,
    fullCoverageCode: codeRows.filter(r => r.recallCode === 1).length,
    rows: primary,
  }
}
