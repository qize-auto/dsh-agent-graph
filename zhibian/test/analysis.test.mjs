import test from 'node:test'
import assert from 'node:assert/strict'
import { analyze, impact, changes, locate } from '../analysis.mjs'
import { digest } from '../common.mjs'

function graph(src) {
  const files = Object.entries(src).map(([rel, content]) => ({
    rel,
    hash: digest(content),
    content,
    size: Buffer.byteLength(content),
    scope: 'text',
  }))
  return analyze({ files, gaps: [], snapshot_id: digest(src) }, {})
}
test('all positions in six depths: path aliases cannot hide consumers', () => {
  for (const depth of [3, 4, 5, 10, 20, 100])
    for (let cut = 1; cut <= depth; cut++)
      for (const alias of [false, true]) {
        const input = {
          'src/m0.ts': 'export const n=0',
          'extra.ts': 'export const unrelated=1',
          'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
        }
        for (let i = 1; i <= depth; ++i)
          input['src/m' + i + '.ts'] = 'import "' + (alias && cut === i ? '@/' : './') + 'm' + (i - 1) + '"'
        const a = impact(graph(input), ['src/m0.ts'])
        const hard = a.downstream.filter((x) => x.hard)
        assert.equal(hard.length, depth, 'depth ' + depth + ' at ' + cut)
        assert.equal(hard.at(-1).distance, depth)
        assert.equal(hard.at(-1).path, 'src/m' + depth + '.ts')
      }
})
test('old and new resolution, conditional exports, no invented imports', () => {
  const input = {
    'lib/package.json': JSON.stringify({
      name: '@s/kit',
      exports: { '.': { import: './a.mjs', require: './b.cjs' } },
    }),
    'lib/a.mjs': 'export const n=1',
    'lib/b.cjs': 'exports.n=0',
    'lib/new.mjs': 'export const n=3',
    'app.mjs': "import {n} from '@s/kit'",
    'cli.cjs': "const kit=require('@s/kit')",
    'end.ts': "import './app.mjs'",
    'demo.ts': 'const text = "import \'./lib/a.mjs\'"',
  }
  const a = graph(input)
  assert.deepEqual(
    impact(a, ['lib/a.mjs'])
      .downstream.filter((q) => q.hard)
      .map((q) => q.path),
    ['app.mjs', 'end.ts']
  )
  const b = graph({ ...input, 'lib/package.json': input['lib/package.json'].replace('a.mjs', 'new.mjs') })
  assert.ok(changes(a, b).affected.some((r) => r.path === 'end.ts'))
  assert.equal(
    locate(b, 'n').some((x) => x.path === 'lib/new.mjs'),
    true
  )
})
test('deleted provider and missing symbol remain explicit, graph changes never invent transitive paths', () => {
  const base = { 'a.ts': 'export const x=0', 'b.ts': "import { x } from './a.js'", 'c.ts': "import './b'" }
  const a = graph(base),
    b = graph({ ...base, 'a.ts': 'export const m=1' })
  assert.ok(b.gaps.some((x) => x.path === 'b.ts' && x.kind === 'missing_export'))
  const c = graph({ 'b.ts': base['b.ts'], 'c.ts': base['c.ts'] })
  assert.ok(c.gaps.some((x) => x.path === 'b.ts' && x.kind === 'unresolved'))
  assert.ok(changes(a, c).affected.some((x) => x.path === 'c.ts'))
})
test('diamond, cycle, shared input, distinct roots and unrelated object', () => {
  const a = graph({
    'a.ts': "import './d'",
    'b.ts': "import './a'",
    'c.ts': "import './a'; import './x'",
    'd.ts': "import './b'; import './c'",
    'x.ts': '',
    'other.ts': '',
  })
  const q = impact(a, ['a.ts', 'x.ts'])
  assert.deepEqual(q.downstream.find((x) => x.path === 'd.ts').roots.sort(), ['a.ts', 'x.ts'])
  assert.ok(!q.downstream.some((x) => x.path === 'other.ts'))
})
test('Python syntax, package-relative imports, fixture order, missing targets', () => {
  const a = graph({
    'app/__init__.py': '',
    'app/impl.py': 'def compute():\n    return 1\n',
    'app/api.py': 'from .impl import compute\n',
    'app/str.py': '"""\nfrom .impl import compute\n"""',
    'tests/conftest.py':
      'import pytest\nfrom app.impl import compute\n@pytest.fixture\ndef top(mid):return mid\n@pytest.fixture\ndef mid(low):return low\n@pytest.fixture\ndef low():return compute()',
    'tests/test_api.py': 'def test_value(top):assert top==1',
  })
  const paths = impact(a, ['app/impl.py'])
    .downstream.filter((x) => x.hard)
    .map((x) => x.path)
  assert.ok(paths.includes('app/api.py'))
  assert.ok(paths.includes('tests/test_api.py'))
  assert.ok(!paths.includes('app/str.py'))
})
test('parameterized routes, APIRouter/Blueprint prefixes, and JS template URLs link cross-stack consumers', () => {
  const a = graph({
    'backend/orders.py': [
      'from fastapi import APIRouter',
      'router = APIRouter(prefix="/api/orders")',
      '@router.get("/{order_id}")',
      'def get_order(order_id: str):',
      '    return {"id": order_id}',
    ].join('\n'),
    'backend/flask_items.py': [
      'from flask import Blueprint',
      'bp = Blueprint("items", __name__, url_prefix="/api/items")',
      '@bp.route("/<int:item_id>/detail")',
      'def item_detail(item_id):',
      '    return {}',
    ].join('\n'),
    'server/express_routes.ts': [
      'export function mount(ordersRouter: any) {',
      '  ordersRouter.get("/api/v2/invoices/:invoiceId", (req: any, res: any) => res.json({}))',
      '}',
    ].join('\n'),
    'frontend/types/orders.ts': 'export interface OrderDetail { id: string }\n',
    'frontend/api.ts': [
      'import { OrderDetail } from "./types/orders"',
      'const API_BASE = "http://localhost:8000"',
      'export function loadOrder(id: string): Promise<OrderDetail> {',
      '  return fetch(`/api/orders/${id}`)',
      '}',
      'export function loadItem(itemId: number) {',
      '  return fetch(`${API_BASE}/api/items/${itemId}/detail?full=1`)',
      '}',
      'export function loadInvoice(id: string) {',
      '  return fetch(`https://api.example.com/api/v2/invoices/${id}`)',
      '}',
    ].join('\n'),
  })
  const pyImp = impact(a, ['backend/orders.py'], { focus: true })
  assert.ok(pyImp.downstream.some((x) => x.path === 'frontend/api.ts'))
  assert.ok(pyImp.focused.some((x) => x.path === 'frontend/api.ts'))
  assert.ok(pyImp.downstream.some((x) => x.path === 'frontend/types/orders.ts'))
  assert.ok(impact(a, ['backend/flask_items.py'], { focus: true }).focused.some((x) => x.path === 'frontend/api.ts'))
  assert.ok(impact(a, ['server/express_routes.ts'], { focus: true }).focused.some((x) => x.path === 'frontend/api.ts'))
})
test('multi-language DTO auto-contracts connect Python dataclass, Go structs, and Rust structs to TS types', () => {
  const a = graph({
    'py/models.py': '@dataclass\nclass SettlementSummary:\n    total: int\n',
    'go/go.mod': 'module example.local/demo\n\ngo 1.24\n',
    'go/billing.go': 'package billing\ntype InvoiceLedger struct { Amount int }\n',
    'rs/src/lib.rs': 'pub struct MarginQuote { pub ratio: f64 }\n',
    'web/schemas.ts': [
      'export interface SettlementSummary { total: number }',
      'export type InvoiceLedger = { amount: number }',
      'export interface MarginQuote { ratio: number }',
    ].join('\n'),
  })
  assert.ok(impact(a, ['py/models.py'], { focus: true }).focused.some((x) => x.path === 'web/schemas.ts'))
  assert.ok(impact(a, ['go/billing.go'], { focus: true }).focused.some((x) => x.path === 'web/schemas.ts'))
  assert.ok(impact(a, ['rs/src/lib.rs'], { focus: true }).focused.some((x) => x.path === 'web/schemas.ts'))
})
test('runtime blind spots avoid RegExp.exec/db.exec false positives and report safe line numbers', () => {
  const a = graph({
    'src/clean.js': [
      '// eval("commented out")',
      'const m = /^foo/.exec("foo")',
      'export function run(db) { return db.exec("SELECT 1") }',
    ].join('\n'),
    'src/risky.js': [
      'export function boot(url, code, db) {',
      '  const ws = new WebSocket(url)',
      '  db.run("CREATE TABLE events (id TEXT)")',
      '  return eval(code)',
      '}',
    ].join('\n'),
    'py/worker.py': [
      '# getattr(ignored, "x")',
      'def run(mod, name, ws):',
      '    ws.broadcast("tick")',
      '    return getattr(mod, name)()',
    ].join('\n'),
  })
  const cleanImp = impact(a, ['src/clean.js'])
  assert.equal(cleanImp.runtime_blind_spots.length, 0)
  const riskyImp = impact(a, ['src/risky.js'])
  assert.deepEqual(
    riskyImp.runtime_blind_spots.map((s) => [s.kind, s.line, s.match]),
    [
      ['async_messaging', 2, 'WebSocket'],
      ['sql_schema', 3, 'SQL DDL'],
      ['runtime_reflection', 4, 'eval'],
    ]
  )
  const pyImp = impact(a, ['py/worker.py'])
  assert.deepEqual(
    pyImp.runtime_blind_spots.map((s) => [s.kind, s.line, s.match]),
    [
      ['async_messaging', 3, 'broadcast'],
      ['runtime_reflection', 4, 'getattr'],
    ]
  )
})
test('focusDownstream uses stem tokens first so shared parent directories do not defeat hub pruning', () => {
  const files = {
    'pkg/domain/alpha_worker.js': 'export const alpha = 1\n',
    'pkg/domain/beta_other.js': 'import { hub } from "../hub.js"\nexport const beta = hub\n',
    'pkg/domain/alpha_consumer.js': 'import { hub } from "../hub.js"\nexport const useAlpha = hub\n',
  }
  const hubImports = ['import { alpha } from "./domain/alpha_worker.js"']
  for (let i = 0; i < 10; i++) {
    files[`pkg/ext/p${i}.js`] = `export const p${i} = ${i}\n`
    hubImports.push(`import { p${i} } from "./ext/p${i}.js"`)
    files[`pkg/consumers/c${i}.js`] = `import { hub } from "../hub.js"\nexport const c${i} = hub\n`
  }
  files['pkg/hub.js'] = hubImports.join('\n') + '\nexport const hub = alpha\n'
  const imp = impact(graph(files), ['pkg/domain/alpha_worker.js'], { focus: true })
  assert.ok(imp.hubs.includes('pkg/hub.js'))
  assert.ok(imp.focused.some((x) => x.path === 'pkg/domain/alpha_consumer.js'))
  assert.equal(
    imp.focused.some((x) => x.path === 'pkg/domain/beta_other.js'),
    false
  )
})
test('cross-file Python include_router, axios baseURL, string concat, Go Gin groups and Java Spring routes link cross-stack', () => {
  const a = graph({
    'backend/routes/orders.py': [
      'from fastapi import APIRouter',
      'router = APIRouter(prefix="/orders")',
      '@router.get("/{order_id}")',
      'def get_order(order_id: str):',
      '    return {"id": order_id}',
    ].join('\n'),
    'backend/main.py': [
      'from fastapi import FastAPI',
      'from backend.routes.orders import router as orders_router',
      'app = FastAPI()',
      'app.include_router(orders_router, prefix="/api/v1")',
    ].join('\n'),
    'go/go.mod': 'module example.local/api\n\ngo 1.24\n',
    'go/server.go': [
      'package main',
      'func mount(r Router) {',
      '  v1 := r.Group("/api/v1")',
      '  v1.GET("/shipments/:id", getShipment)',
      '}',
    ].join('\n'),
    'java/BillingController.java': [
      'package com.demo;',
      '@RequestMapping("/api/v1/billing")',
      'public class BillingController {',
      '  @GetMapping("/{invoiceId}/pdf")',
      '  public byte[] pdf(String invoiceId) { return null; }',
      '}',
    ].join('\n'),
    'frontend/api.ts': [
      'import axios from "axios"',
      'const API_BASE = "/api/v1"',
      'const apiClient = axios.create({ baseURL: API_BASE })',
      'export function fetchOrder(id: string) {',
      '  return apiClient.get("/orders/" + id)',
      '}',
      'export function fetchShipment(id: string) {',
      '  return fetch(API_BASE + "/shipments/" + id)',
      '}',
      'export function fetchInvoicePdf(id: string) {',
      '  return fetch(`${API_BASE}/billing/${id}/pdf`)',
      '}',
    ].join('\n'),
  })
  assert.ok(impact(a, ['backend/routes/orders.py'], { focus: true }).focused.some((x) => x.path === 'frontend/api.ts'))
  assert.ok(impact(a, ['go/server.go'], { focus: true }).focused.some((x) => x.path === 'frontend/api.ts'))
  assert.ok(impact(a, ['java/BillingController.java'], { focus: true }).focused.some((x) => x.path === 'frontend/api.ts'))
})
test('focusDownstream filters mention-only docs and substring false matches; route_ref avoids false resource edges; Go 1.22/Spring relative/dynamic baseURL link', () => {
  const a = graph({
    'backend/system_and_auth_routes.py': '@app.get("/api/auth/ping")\ndef ping(): return 1\n',
    'backend/main.py': 'from backend.system_and_auth_routes import ping\n',
    'PROJECT_HANDOFF.md': 'Refers to backend/main.py and backend/system_and_auth_routes.py\n',
    'WORK_LOG.md': 'Updated backend/system_and_auth_routes.py\n',
    'frontend/api.ts': [
      'import axios from "axios"',
      'const host = import.meta.env.VITE_HOST',
      'const v2Client = axios.create({ baseURL: `${host}/api/v2` })',
      'export function pingAuth(){ return fetch("/api/auth/ping") }',
      'export function getItem(id: string){ return v2Client.get(`/items/${id}`) }',
      'export function getEntry(id: string){ return v2Client.get(`entries/${id}`) }',
      'export function fakePath(dir: string){ return `${dir}/README.md` }',
    ].join('\n'),
    'frontend/AuthGateView.tsx': 'import { pingAuth } from "./api"\nexport const view = pingAuth\n',
    'go/go.mod': 'module example.local/v2\n\ngo 1.24\n',
    'go/mux.go': 'package main\nfunc init(){ http.HandleFunc("GET /api/v2/items/{id}", h) }\n',
    'java/EntriesController.java': [
      'package com.demo;',
      '@RequestMapping("/api/v2")',
      'public class EntriesController {',
      '  @GetMapping("entries/{id}")',
      '  public String get(String id) { return id; }',
      '}',
    ].join('\n'),
    'README.md': '# Demo\n',
  })
  const authImp = impact(a, ['backend/system_and_auth_routes.py'], { focus: true })
  assert.ok(authImp.focused.some((x) => x.path === 'frontend/AuthGateView.tsx'))
  assert.equal(authImp.focused.some((x) => x.path === 'PROJECT_HANDOFF.md'), false)
  assert.equal(authImp.focused.some((x) => x.path === 'WORK_LOG.md'), false)
  // route_ref must not invent a false resource edge from `${dir}/README.md` to README.md
  assert.equal(
    a.edges.some((e) => e.from === 'frontend/api.ts' && e.to === 'README.md' && e.type === 'resource'),
    false
  )
  assert.ok(impact(a, ['go/mux.go'], { focus: true }).focused.some((x) => x.path === 'frontend/api.ts'))
  assert.ok(impact(a, ['java/EntriesController.java'], { focus: true }).focused.some((x) => x.path === 'frontend/api.ts'))
})
