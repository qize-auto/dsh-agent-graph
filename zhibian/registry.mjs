import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { canonicalPath, digest, ensure, inside } from './common.mjs'
import { createService } from './service.mjs'
import { authenticate } from './authority.mjs'

const location = z.string().min(1)
const definition = z.strictObject({
  version: z.literal(1),
  projects: z.record(
    z.string().regex(/^[\p{L}\p{N}._-]{1,80}$/u),
    z.strictObject({
      root: location,
      state: location.optional(),
      mode: z.enum(['inspect', 'local']).optional(),
      strict: z.boolean().optional(),
      contracts: location.optional(),
      gitCommon: location.optional(),
      witness: location.optional(),
      attestors: location.optional(),
      legacy: location.optional(),
      restore: location.optional(),
      sandbox: location.optional(),
    })
  ),
})
export function createEndpoint(settings) {
  if (!settings.projects) return createService(settings)
  ensure(
    !settings.root &&
      !settings.state &&
      !settings.restore &&
      !settings.sandbox &&
      !settings.legacy &&
      !settings.witness &&
      !settings.attestors &&
      !settings.contracts,
    'INVALID_INPUT',
    '项目清单模式请在清单内指定各自工程、规则和状态目录'
  )
  const file = canonicalPath(settings.projects)
  const content = fs.readFileSync(file)
  ensure(content.length < 1024 * 1024, 'BAD_POLICY', '工程清单过大')
  const parsed = definition.safeParse(JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')))
  ensure(parsed.success, 'BAD_POLICY', '请提供版本 1 工程清单和明确的项目键')
  const hash = digest(content)
  const services = new Map()
  const dirs = []
  const entries = Object.entries(parsed.data.projects)
  ensure(entries.length && entries.length <= 64, 'BAD_POLICY', '单一清单支持 1 至 64 个工程')
  for (const [key, entry] of entries) {
    const config = { ...settings, projects: undefined, mode: 'local' }
    for (const [field, value] of Object.entries(entry)) {
      config[field] = ['strict', 'mode'].includes(field) ? value : path.resolve(path.dirname(file), value)
    }
    if (settings.mode === 'inspect') config.mode = 'inspect'
    if (settings.strict) config.strict = true
    const api = createService(config)
    for (const dir of [api.env.root, api.env.state, api.env.sandbox, api.env.restore].filter(Boolean)) {
      ensure(
        !inside(dir, file) && !dirs.some((other) => inside(other, dir) || inside(dir, other)),
        'OUT_OF_SCOPE',
        '配置、多个工程、恢复区与状态库的路径必须独立'
      )
      dirs.push(dir)
    }
    services.set(key, api)
  }
  const first = services.values().next().value.env
  return {
    env: { projects: file, mode: settings.mode || 'local', actor: first.actor, ttl: first.ttl },
    async call(name, a = {}) {
      ensure(digest(fs.readFileSync(file)) === hash, 'POLICY_DRIFT', '工程清单已发生变化，请重新连接')
      const { project_key, ...args } = a
      if (name === 'open' && !project_key && a.mode !== 'enroll' && !a.project_id) {
        const projects = []
        for (const [key, api] of services) {
          authenticate(api.env)
          projects.push({ key, name: path.basename(api.env.root), mode: api.env.mode })
        }
        return { selection_required: true, projects, next: '请在每次调用中明确传入 project_key' }
      }
      ensure(project_key, 'SELECT_PROJECT', '未指定项目键，不会沿用其他调用的工程')
      const service = services.get(project_key)
      ensure(service, 'UNKNOWN_PROJECT', '未获准的项目键')
      return service.call(name, args)
    },
    close() {
      for (const service of services.values()) service.close()
    },
  }
}
