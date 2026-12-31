import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sensitiveText } from '../common.mjs'
import { sandbox } from './sandbox.mjs'

test('lexer tokens from function calls are not credentials; a real literal later on a line still is', () => {
  assert.equal(sensitiveText('token = tokens.pop()'), false)
  assert.equal(sensitiveText('const token = parser.takeToken(lexer)'), false)
  for (const x of [
    'token = "tokens.pop()"',
    'token=unquoted1234567890',
    'password="1234567890abc"',
    'token=tokens.pop(); secret = "abcdefghijklmnopqrstuvwxyz"',
    '{"access_token":"0123456789abcdef"}',
  ])
    assert.equal(sensitiveText(x), true, x)
})
test('redacted provider stays visible to known consumers; credentials and non-source secrets do not reach backups', async (t) => {
  const { client, state } = sandbox(t, {
    'app.py': 'from vendor import connect',
    'vendor.py': 'password = "example_secret_value"\ndef connect(): pass',
    'custom.propertiesx': 'token=example_secret_value',
    'config.json': '{"token":"example_secret_value"}',
    'nested/.env': 'example_secret_value',
  })
  const a = client()
  await a.enroll()
  const downstream = await a.request('impact', { paths: ['vendor.py'] })
  assert.ok(downstream.downstream.some((x) => x.path === 'app.py'))
  assert.ok(downstream.coverage.some((x) => x.kind === 'target_content_unavailable'))
  await assert.rejects(a.request('read', { section: 'file', path: 'vendor.py' }), /OUT_OF_SCOPE/)
  a.close()
  const raw = fs.readFileSync(path.join(state, 'zhibian.sqlite'))
  assert.ok(!raw.includes('example_secret_value'))
})
test('generated dist bundles matching sensitive patterns stay restricted without emitting restricted_source gaps', async (t) => {
  const { client, state } = sandbox(t, {
    'src/app.js': 'export const ok = 1',
    'dist/index.js': 'const fake="example_bundle_secret_value";const token="example_bundle_secret_value";',
  })
  const a = client()
  const opened = await a.enroll()
  assert.equal(
    opened.inventory.gaps.some((g) => g.path === 'dist/index.js' && g.kind === 'restricted_source'),
    false
  )
  await assert.rejects(a.request('read', { section: 'file', path: 'dist/index.js' }), /OUT_OF_SCOPE/)
  a.close()
  const raw = fs.readFileSync(path.join(state, 'zhibian.sqlite'))
  assert.ok(!raw.includes('example_bundle_secret_value'))
})
