import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { canonicalPath, inside, ensure, required, digest } from './common.mjs'

export function writeReport(api, settings) {
  const out = canonicalPath(required(settings.out, '--out'))
  ensure(path.extname(out).toLowerCase() === '.html', 'INVALID_INPUT', 'Choose a new HTML file.')
  for (const dir of [api.env.root, api.env.state, api.env.sandbox, api.env.legacy, api.env.restore].filter(
    Boolean
  )) {
    ensure(!inside(dir, out), 'OUT_OF_SCOPE', 'Save the report outside the project and state directory.')
  }
  ensure(!fs.existsSync(out), 'EXISTS', 'The report already exists.')
  const data = api.report(settings.task)
  const text = JSON.stringify(data)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
  const load = (name) => fs.readFileSync(new URL('./view/' + name, import.meta.url), 'utf8')
  const nonce = randomBytes(18).toString('base64')
  const html = load('report.html')
    .replaceAll('%%NONCE%%', nonce)
    .replace('%%STYLE%%', () => load('report.css'))
    .replace('%%VIEW%%', () => load('report.js'))
    .replace('%%DATA%%', () => text)
  fs.writeFileSync(out, html, { flag: 'wx', mode: 0o600 })
  return {
    report: out,
    snapshot_id: data.snapshot_id,
    sha256: digest(html),
    pending: data.gate.counts.required,
    scope: 'offline_view',
  }
}
