import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { canonicalPath, digest, ensure, inside, Problem } from './common.mjs'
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
export function selectProject(services, key) {
  const service = services.get(key)
  if (service) return service
  // Apply the same authorization check as project discovery before listing keys.
  for (const api of services.values()) authenticate(api.env)
  throw new Problem('UNKNOWN_PROJECT', 'Retry with a project_key from detail.available_projects.', {
    available_projects: [...services.keys()],
  })
}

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
    'Set the root, policy and state for each project in the registry.'
  )
  const file = canonicalPath(settings.projects)
  const content = fs.readFileSync(file)
  ensure(content.length < 1024 * 1024, 'BAD_POLICY', 'The project registry is too large.')
  const parsed = definition.safeParse(JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')))
  ensure(parsed.success, 'BAD_POLICY', 'Provide a version 1 registry with explicit project keys.')
  const hash = digest(content)
  const services = new Map()
  const dirs = []
  const entries = Object.entries(parsed.data.projects)
  ensure(entries.length && entries.length <= 64, 'BAD_POLICY', 'A registry must contain 1 to 64 projects.')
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
        'Keep configuration, projects, restore targets and state directories separate.'
      )
      dirs.push(dir)
    }
    services.set(key, api)
  }
  const first = services.values().next().value.env
  return {
    env: { projects: file, mode: settings.mode || 'local', actor: first.actor, ttl: first.ttl },
    async call(name, a = {}) {
      ensure(digest(fs.readFileSync(file)) === hash, 'POLICY_DRIFT', 'The project registry changed. Reconnect to review it.')
      const { project_key, ...args } = a
      if (name === 'open' && !project_key && a.mode !== 'enroll' && !a.project_id) {
        const projects = []
        for (const [key, api] of services) {
          authenticate(api.env)
          projects.push({ key, name: path.basename(api.env.root), mode: api.env.mode })
        }
        return { selection_required: true, projects, next: 'Pass project_key on every request.' }
      }
      ensure(project_key, 'SELECT_PROJECT', 'Supply a project key. Selections do not carry over between calls.')
      return selectProject(services, project_key).call(name, args)
    },
    close() {
      for (const service of services.values()) service.close()
    },
  }
}
