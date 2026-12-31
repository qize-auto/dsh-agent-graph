import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import { digest, ensure, required, utc } from './common.mjs'
import { useBackup, fileDigest } from './vault.mjs'

const inventory = z.strictObject({
  version: z.literal(1),
  provider: z.literal('s3'),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
  account: z.string().regex(/^\d{12}$/),
  region: z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/),
  profile: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
  require_until: z.string().datetime({ offset: true }),
  objects: z
    .array(
      z.strictObject({
        name: z.enum(['manifest.json', 'zhibian.sqlite']),
        key: z.string().regex(/^[\p{L}0-9_./-]{1,1024}$/u),
        version_id: z.string().regex(/^[a-zA-Z0-9.+/=_-]{1,1024}$/),
      })
    )
    .length(2),
})
function awsReader(file, config) {
  ensure(
    file && path.isAbsolute(file) && fs.statSync(file).isFile() && /^aws(?:\.exe)?$/i.test(path.basename(file)),
    'BAD_POLICY',
    'Ask the storage administrator to specify the trusted AWS CLI executable.'
  )
  const env = {
    ...process.env,
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
    AWS_PAGER: '',
  }
  return (method, spec, dest) => {
    ensure(
      ['head-object', 'get-object-retention', 'get-object'].includes(method),
      'BAD_POLICY',
      'Unsupported storage operation.'
    )
    const args = [
      's3api',
      method,
      '--bucket=' + config.bucket,
      '--key=' + spec.key,
      '--version-id=' + spec.version_id,
      '--expected-bucket-owner=' + config.account,
      '--region=' + config.region,
      '--profile=' + config.profile,
      '--no-cli-pager',
      '--no-cli-auto-prompt',
      '--output=json',
    ]
    if (dest) args.push(dest)
    return JSON.parse(
      execFileSync(file, args, {
        encoding: 'utf8',
        windowsHide: true,
        cwd: path.dirname(file),
        env,
        timeout: 180000,
        maxBuffer: 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    )
  }
}
function read(reader, ...args) {
  try {
    return reader(...args)
  } catch {
    ensure(false, 'RETENTION_UNAVAILABLE', 'Independent readback failed. Retention for the current version is unconfirmed.')
  }
}
export function verifyStorage(settings, testReader) {
  const file = required(settings.storage, '--storage')
  const raw = fs.readFileSync(file, 'utf8')
  const parsed = inventory.safeParse(JSON.parse(raw.replace(/^\uFEFF/, '')))
  ensure(parsed.success, 'BAD_POLICY', 'Invalid storage verification manifest.')
  const config = parsed.data
  ensure(
    new Set(config.objects.map((x) => x.name)).size === 2 &&
      config.objects.every((x) => x.version_id !== 'null'),
    'BAD_POLICY',
    'Specify exact versions of two distinct objects.'
  )
  const floor = Date.parse(config.require_until)
  ensure(floor > Date.now(), 'BAD_POLICY', 'The minimum retention deadline must be in the future.')
  required(settings.manifest, '--manifest')
  const local = useBackup('verify', settings)
  const reader = testReader || awsReader(settings.aws, config)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhibian-verification-'))
  const checked = []
  try {
    for (const item of config.objects) {
      const src = path.join(settings.archive, item.name)
      const want = item.name === 'zhibian.sqlite' ? local.sha256 : fileDigest(src)
      const target = path.join(dir, item.name)
      const meta = read(reader, 'head-object', item)
      const lock = read(reader, 'get-object-retention', item)?.Retention
      const until = Date.parse(lock?.RetainUntilDate)
      ensure(
        meta?.VersionId === item.version_id && meta.ContentLength === fs.statSync(src).size,
        'RETENTION_VERSION',
        'The object version or length differs from the manifest.'
      )
      ensure(
        lock?.Mode === 'COMPLIANCE' &&
          meta.ObjectLockMode === 'COMPLIANCE' &&
          until >= floor &&
          Date.parse(meta.ObjectLockRetainUntilDate) === until,
        'RETENTION_UNPROVEN',
        'The retention mode, duration or receipt failed validation.'
      )
      const exact = read(reader, 'get-object', item, target)
      ensure(
        exact?.VersionId === item.version_id &&
          exact.ObjectLockMode === 'COMPLIANCE' &&
          Date.parse(exact.ObjectLockRetainUntilDate) === until &&
          exact.ContentLength === meta.ContentLength &&
          fs.existsSync(target) &&
          fileDigest(target) === want,
        'INTEGRITY',
        'The locked version differs from the verified local original.'
      )
      checked.push({ name: item.name, sha256: want, version: item.version_id, until: lock.RetainUntilDate })
    }
    ensure(useBackup('verify', settings).manifest === local.manifest, 'INTEGRITY', 'The local archive changed during readback.')
    return {
      provider: config.provider,
      inventory: digest(raw),
      at: utc(),
      manifest: local.manifest,
      project_id: local.project_id,
      workspace_id: local.workspace_id,
      head: local.head,
      through: local.events,
      checked,
      status: testReader ? 'fixture_verified' : 'object_versions_verified',
      scope: 'exact_backup_versions',
      independent_lock: false,
      production_permitted: false,
      limits: ['account_independence', 'replication_health', 'restore_drill'],
    }
  } finally {
    for (const item of config.objects) {
      fs.rmSync(path.join(dir, item.name), { force: true })
    }
    fs.rmdirSync(dir)
  }
}
