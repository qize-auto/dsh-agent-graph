import { createServer } from 'node:http'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { ensure } from './common.mjs'
import { createService } from './service.mjs'
import { serverFor } from './mcp.mjs'

const loopback = '127.0.0.1'
const bodyLimit = 2 * 1024 * 1024
function reject(res, status) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    ...(status === 401 ? { 'WWW-Authenticate': 'Bearer realm="zhibian"' } : {}),
  })
  res.end()
}
async function receive(req, res, settings, origin) {
  if (req.headers.host !== origin.host || (req.headers.origin && req.headers.origin !== origin.origin))
    return reject(res, 403)
  if (req.url !== '/mcp') return reject(res, 404)
  const bearer = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1]
  if (!bearer) return reject(res, 401)
  const bytes = []
  let length = 0
  if (req.method === 'POST') {
    for await (const b of req) {
      length += b.length
      if (length > bodyLimit) return reject(res, 413)
      bytes.push(b)
    }
  } else if (!['GET', 'DELETE'].includes(req.method)) return reject(res, 405)
  let api
  try {
    api = createService({ ...settings, bearer, host: 'mcp-http' })
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (k === 'accept' || k === 'content-type' || k === 'origin' || k === 'host' || k.startsWith('mcp-')) {
        headers.set(k, String(v))
      }
    }
    const cancel = new AbortController()
    res.once('close', () => cancel.abort())
    const request = new Request(origin, {
      method: req.method,
      headers,
      signal: cancel.signal,
      body: req.method === 'POST' ? Buffer.concat(bytes) : undefined,
    })
    const handler = createMcpHandler(() => serverFor(api), { legacy: 'stateless' })
    const result = await handler.fetch(request)
    res.writeHead(result.status, { ...Object.fromEntries(result.headers), 'Cache-Control': 'no-store' })
    if (result.body) await pipeline(Readable.fromWeb(result.body), res)
    else res.end()
  } catch (error) {
    reject(res, error.code === 'ACCESS_DENIED' ? 401 : 500)
  } finally {
    api?.close()
  }
}
export async function startHttp(settings) {
  ensure(
    (!settings.bind || settings.bind === loopback) && settings.root && settings.access && !settings.credential,
    'ACCESS_DENIED',
    'HTTP requires 127.0.0.1, --root, --access and a personal token for each caller.'
  )
  const port = Number(settings.port ?? 0)
  ensure(Number.isInteger(port) && port >= 0 && port <= 65535, 'INVALID_INPUT', 'Invalid port.')
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, (req, res) => {
    const origin = new URL('http://' + loopback + ':' + server.address().port + '/mcp')
    receive(req, res, settings, origin).catch(() => reject(res, 400))
  })
  server.maxConnections = 48
  server.listen(port, loopback)
  await once(server, 'listening')
  return {
    url: 'http://' + loopback + ':' + server.address().port + '/mcp',
    close: () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeAllConnections()
      }),
  }
}
