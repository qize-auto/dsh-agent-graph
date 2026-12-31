import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { canonicalPath, digest, ensure, id, inside, Problem, required } from './common.mjs'

const roles = new Set(['coordinator', 'worker', 'reader', 'reviewer', 'archivist', 'risk_reader'])
const label = /^[\p{L}\p{N}._@-]{1,128}$/u
const safe = (name) => typeof name === 'string' && label.test(name) && !Object.hasOwn(Object.prototype, name)
const denied = () => new Problem('ACCESS_DENIED', 'Check the policy file, principal, expiration and permissions.')
function material(file, env, limit) {
  const p = canonicalPath(file)
  const st = fs.lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1 || st.size > limit) throw denied()
  if ([env.root, env.state, env.restore].some((dir) => dir && inside(dir, p))) throw denied()
  return fs
    .readFileSync(p, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim()
}
function readGrant(env) {
  try {
    const a = JSON.parse(material(env.access, env, 1024 * 1024))
    if (a.version !== 1 || !safe(a.realm) || !Number.isSafeInteger(a.revision) || a.revision < 1) throw denied()
    const key = env.bearer ?? material(env.credential, env, 256)
    if (!/^[a-f0-9]{64}$/.test(key)) throw denied()
    const hash = Buffer.from(digest(key), 'hex')
    const principals = new Map()
    const names = []
    for (const [name, p] of Object.entries(a.principals)) {
      if (
        !safe(name) ||
        !safe(p.person) ||
        !Array.isArray(p.roles) ||
        !p.roles.every((role) => roles.has(role)) ||
        !/^[a-f0-9]{64}$/.test(p.sha256)
      )
        throw denied()
      if (timingSafeEqual(hash, Buffer.from(p.sha256, 'hex'))) names.push(name)
      if (p.disabled || !p.roles.length || (p.expires !== undefined && !(Date.parse(p.expires) > Date.now())))
        continue
      principals.set(name, { name, person: p.person, roles: p.roles })
    }
    const who = principals.get(names[0])
    if (names.length !== 1 || !who || (env.identity && env.identity !== who.name)) throw denied()
    const binding = digest([canonicalPath(env.access), a.realm])
    return {
      who,
      principals,
      revision: a.revision,
      hash: digest(a),
      binding,
      credentialHash: hash.toString('hex'),
    }
  } catch {
    throw denied()
  }
}
export function generateRunKey(file) {
  ensure(required(file, '--out').toLowerCase().endsWith('.token'), 'INVALID_INPUT', 'Select a new .token file.')
  fs.writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600, flush: true })
  return { file: path.resolve(file), purpose: 'client_lease_binding' }
}
function bindClient(env, grant = null) {
  let token
  const file = env.runKey || env['run-key']
  if (file) {
    token = material(file, env, 256)
    ensure(/^[a-f0-9]{64}$/.test(token), 'ACCESS_DENIED', 'Invalid client key.')
  }
  const key =
    token || grant
      ? digest(['client-lease', env.actor, grant?.credentialHash, token ? digest(token) : null])
      : null
  ensure(
    env.writerBinding === undefined || env.writerBinding === key,
    'ACCESS_DENIED',
    'The client key or credential changed. Reconnect.'
  )
  env.writerBinding = key
  env.boundClient = !!file
}
export function authenticate(env) {
  if (!env.access && !env.credential) {
    ensure(safe(env.actor), 'INVALID_INPUT', 'Invalid principal name.')
    env.authenticated = false
    env.person = env.actor
    env.roles = ['local']
    env.binding = 'shared-local'
    bindClient(env)
    return
  }
  const grant = readGrant(env)
  if ((env.binding && env.binding !== grant.binding) || (env.authenticated && env.actor !== grant.who.name))
    throw denied()
  Object.assign(env, {
    actor: grant.who.name,
    person: grant.who.person,
    roles: grant.who.roles,
    grant,
    binding: grant.binding,
    authenticated: true,
    admin: grant.who.roles.includes('coordinator'),
  })
  bindClient(env, grant)
}
export function hasRole(env, actor, role) {
  return !env.authenticated || env.grant.principals.get(actor)?.roles.includes(role) === true
}
export function person(env, actor) {
  if (!env.authenticated) return actor
  return env.grant.principals.get(actor)?.person
}
export function authorize(env, tool, a, write) {
  authenticate(env)
  if (!write || !env.authenticated) return
  let required = 'worker'
  if (['open', 'team', 'assign', 'audit', 'integrate'].includes(tool)) required = 'coordinator'
  if (['seal', 'recover'].includes(tool)) required = 'archivist'
  if (tool === 'review' && a.action !== 'request') required = 'reviewer'
  if (!hasRole(env, env.actor, required)) throw denied()
}
export function checkAuthority(s, env, write) {
  if (env.authenticated) {
    const { revision, hash } = env.grant
    ensure(
      !s.grantRevision || revision > s.grantRevision || (revision === s.grantRevision && hash === s.grantHash),
      'POLICY_ROLLBACK',
      'The policy revision decreased or its contents changed without a new revision.'
    )
  }
  env.unsafeClock = Date.now() < (s.lastWriteMs || 0)
  if (write) ensure(!env.unsafeClock, 'CLOCK_ROLLBACK', 'The system clock predates the most recent write. Leases are frozen.')
}
export function bindWrite(s, env, tool, a) {
  authorize(env, tool, a, true)
  checkAuthority(s, env, true)
  if (env.authenticated) {
    s.grantRevision = env.grant.revision
    s.grantHash = env.grant.hash
  }
  s.lastWriteMs = Date.now()
}

// Created by an operator, outside both source and state. Never returned through an MCP call.
export function provision(destination, people) {
  const target = path.resolve(required(destination, '--out'))
  ensure(
    people && typeof people === 'object' && !Array.isArray(people) && Object.keys(people).length,
    'INVALID_INPUT',
    'Specify principals and roles.'
  )
  const manifest = { version: 1, realm: id('realm'), revision: 1, principals: {} }
  const keys = []
  for (const [name, entry] of Object.entries(people)) {
    const rights = Array.isArray(entry) ? entry : entry?.roles
    const owner = entry?.person || name
    ensure(
      safe(name) && safe(owner) && rights?.length && Array.isArray(rights) && rights.every((x) => roles.has(x)),
      'INVALID_INPUT',
      'Invalid principal or role.'
    )
    const secret = randomBytes(32).toString('hex')
    manifest.principals[name] = { person: owner, roles: rights, sha256: digest(secret) }
    keys.push({ name, secret })
  }
  ensure(
    Object.values(manifest.principals).some((x) => x.roles.includes('coordinator')),
    'INVALID_INPUT',
    'Specify at least one coordinator.'
  )
  fs.mkdirSync(target, { mode: 0o700 })
  const credentials = []
  for (const { name, secret } of keys) {
    const file = path.join(target, 'principal-' + name + '.token')
    fs.writeFileSync(file, secret, { flag: 'wx', mode: 0o600 })
    credentials.push({ name, file })
  }
  const access = path.join(target, 'authority.json')
  fs.writeFileSync(access, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  return { access, credentials, scope: 'These roles apply to a local project. Administrators must isolate credentials, access policies and state.' }
}
