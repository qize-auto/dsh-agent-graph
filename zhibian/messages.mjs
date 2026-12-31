import { digest, ensure, id } from './common.mjs'

const messages = new Map()
const ttl = 5 * 60 * 1000
const maxBytes = 64 * 1024 * 1024
const chunkSize = 64 * 1024
let total = 0
function evict(key) {
  total -= messages.get(key).bytes
  messages.delete(key)
}
function clean() {
  const now = Date.now()
  for (const [key, entry] of messages) if (entry.until <= now) evict(key)
}
async function scope(api, input) {
  const ctx = await api.call('open', {
    mode: 'identity',
    project_key: input.project_key,
    project_id: input.project_id,
  })
  return digest([
    ctx.root,
    ctx.project_id,
    ctx.workspace_id,
    ctx.actor,
    api.env.binding,
    api.env.grant?.hash,
    api.env.mode,
    input.project_key,
  ])
}
function slice(entry, offset) {
  ensure(
    Number.isSafeInteger(offset) && offset >= 0 && offset < entry.text.length,
    'INVALID_INPUT',
    'Invalid segment offset.'
  )
  let right = Math.min(offset + chunkSize, entry.text.length)
  if (right < entry.text.length && /[\uD800-\uDBFF]/.test(entry.text[right - 1])) right--
  return {
    segmented: true,
    view: entry.key,
    op_id: entry.op,
    committed: entry.committed,
    offset,
    total: entry.text.length,
    sha256: entry.digest,
    next: right < entry.text.length ? right : null,
    chunk: entry.text.slice(offset, right),
    encoding: 'UTF-8 JSON',
    instruction:
      'Use read with section=message, the original view and next as offset. Join chunks in order and verify SHA-256 before parsing JSON.',
  }
}
export async function transmit(api, name, input, invoke) {
  clean()
  if (name === 'read' && input.section === 'message') {
    const entry = messages.get(input.view)
    ensure(
      entry && entry.scope === (await scope(api, input)),
      'UNKNOWN_MESSAGE',
      'The segment expired or is outside your scope. Repeat the read or check the original operation receipt.'
    )
    entry.until = Date.now() + ttl
    return slice(entry, input.offset || 0)
  }
  const data = await invoke(api, name, input)
  const raw = JSON.stringify(data)
  const bytes = Buffer.byteLength(raw)
  if (bytes <= 256 * 1024) return data
  ensure(bytes <= maxBytes, 'MESSAGE_LIMIT', 'Result too large. Reduce the page size or use the local CLI.', {
    op_id: data.op_id,
    committed: data.committed,
    bytes,
  })
  const entry = {
    text: raw,
    bytes,
    key: id('message'),
    op: data.op_id,
    committed: data.committed,
    digest: digest(raw),
    scope: await scope(api, input),
    until: Date.now() + ttl,
  }
  while (total + bytes > maxBytes || messages.size >= 16) evict(messages.keys().next().value)
  messages.set(entry.key, entry)
  total += bytes
  return slice(entry, 0)
}
