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
    '请由存储管理员明确指定受信的 AWS CLI 可执行文件'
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
      '不支持该存储操作'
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
    ensure(false, 'RETENTION_UNAVAILABLE', '独立读取失败，无法确认当前版本的保留状态')
  }
}
export function verifyStorage(settings, testReader) {
  const file = required(settings.storage, '--storage')
  const raw = fs.readFileSync(file, 'utf8')
  const parsed = inventory.safeParse(JSON.parse(raw.replace(/^\uFEFF/, '')))
  ensure(parsed.success, 'BAD_POLICY', '存储核对清单格式无效')
  const config = parsed.data
  ensure(
    new Set(config.objects.map((x) => x.name)).size === 2 &&
      config.objects.every((x) => x.version_id !== 'null'),
    'BAD_POLICY',
    '清单必须给出两个不同对象的明确版本'
  )
  const floor = Date.parse(config.require_until)
  ensure(floor > Date.now(), 'BAD_POLICY', '最低保留截止时间必须在将来')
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
        '对象版本或长度与清单不一致'
      )
      ensure(
        lock?.Mode === 'COMPLIANCE' &&
          meta.ObjectLockMode === 'COMPLIANCE' &&
          until >= floor &&
          Date.parse(meta.ObjectLockRetainUntilDate) === until,
        'RETENTION_UNPROVEN',
        '保留模式、期限或回执不满足条件'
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
        '锁定版本回读结果与已核对的本地原件不符'
      )
      checked.push({ name: item.name, sha256: want, version: item.version_id, until: lock.RetainUntilDate })
    }
    ensure(useBackup('verify', settings).manifest === local.manifest, 'INTEGRITY', '回读期间本机归档发生变化')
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
