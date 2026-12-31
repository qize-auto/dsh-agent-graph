import { canonical, ensure, projectPath, required } from './common.mjs'

const missing = Symbol('missing')
function read(target, files) {
  const file = files.get(target.path)
  if (file?.scope !== 'text') return missing
  let obj
  try {
    obj = JSON.parse(file.content.replace(/^\uFEFF/, ''))
  } catch {
    return missing
  }
  for (const part of target.pointer.split('/').slice(1)) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
    if (obj === null || typeof obj !== 'object' || !Object.hasOwn(obj, key)) return missing
    obj = obj[key]
  }
  return obj
}
export function validateAssertions(entries) {
  ensure(Array.isArray(entries) && entries.length <= 256, 'BAD_POLICY', 'Invalid contract check list.')
  const names = new Set()
  for (const x of entries) {
    required(x.name, 'name')
    ensure(
      !names.has(x.name) && ['accepted', 'equals', 'subset'].includes(x.operator),
      'BAD_POLICY',
      'Duplicate contract name or invalid comparison operator.'
    )
    names.add(x.name)
    for (const target of [x.producer, x.consumer]) {
      ensure(
        target &&
          projectPath(target.path) === target.path &&
          typeof target.pointer === 'string' &&
          (target.pointer === '' || target.pointer.startsWith('/')) &&
          !/~(?![01])/.test(target.pointer),
        'BAD_POLICY',
        'Supply a normalized project path and a JSON Pointer.'
      )
    }
  }
  return entries
}
export function assertionsFor(entries, files) {
  const byPath = new Map(files.map((f) => [f.rel, f]))
  return entries.map((rule) => {
    const sends = read(rule.producer, byPath),
      accepts = read(rule.consumer, byPath)
    let verdict
    if (sends !== missing && accepts !== missing && (rule.nullable || (sends !== null && accepts !== null))) {
      if (rule.operator === 'equals') verdict = canonical(sends) === canonical(accepts)
      if (Array.isArray(accepts)) {
        const allowed = new Set(accepts.map(canonical))
        if (rule.operator === 'accepted') verdict = allowed.has(canonical(sends))
        if (rule.operator === 'subset' && Array.isArray(sends) && sends.length)
          verdict = sends.every((v) => allowed.has(canonical(v)))
      }
    }
    return {
      name: rule.name,
      producer: rule.producer,
      consumer: rule.consumer,
      operator: rule.operator,
      status: verdict === undefined ? 'unknown' : verdict ? 'compatible' : 'incompatible',
    }
  })
}
