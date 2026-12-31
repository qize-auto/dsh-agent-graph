import { setTimeout as pause } from 'node:timers/promises'
import { id, required, ensure, utc } from './common.mjs'

// A foreground, explicitly authorized observation window. Ownership changes stop it.
export async function observe(api, settings, emit = () => {}) {
  const task_id = required(settings.task_id, '--task')
  const reason = required(settings.reason, '--reason')
  const interval = Number(settings.interval ?? 3000)
  const rounds = Number(settings.rounds ?? 0)
  ensure(
    Number.isSafeInteger(interval) &&
      interval >= 100 &&
      interval <= 3600000 &&
      Number.isSafeInteger(rounds) &&
      rounds >= 0,
    'INVALID_INPUT',
    'Set the interval to 100–3,600,000 ms and rounds to a nonnegative integer.'
  )
  const state = await api.call('resume', { task_id })
  const { project_id } = state.identity
  ensure(
    state.readiness.holder === api.env.actor && api.env.mode === 'local',
    'NOT_OWNER',
    'Only the current lease holder can start observation.'
  )
  const epoch = state.versions.lease_epoch
  let rev = state.versions.task_rev
  const session = id('watch')
  const started = utc()
  const summary = {
    session,
    project_id,
    task_id,
    started,
    recorded: 0,
    round: 0,
    unobserved_intervals_possible: true,
    reason: 'FINISHED',
  }
  const details = { project_id, task_id, lease_epoch: epoch }
  const ledger = async (action) =>
    api.call('changes', {
      ...details,
      action,
      op_id: session + '-' + action,
      task_rev: rev,
      reason,
      session,
      interval,
    })
  await ledger('watch_start')
  await emit({ ...summary, event: 'started' })
  try {
    while ((!rounds || summary.round < rounds) && !settings.signal?.aborted) {
      await pause(interval, undefined, { signal: settings.signal })
      summary.round++
      const tasks = await api.call('task', { project_id, action: 'list' })
      const t = tasks.tasks.find((x) => x.task_id === task_id)
      if (t?.owner !== api.env.actor || t.lease_epoch !== epoch || Date.parse(t.expires_at) <= Date.now()) {
        summary.reason = 'AUTHORITY_CHANGED'
        break
      }
      if (t.task_rev !== rev) {
        summary.reason = 'TASK_CHANGED'
        break
      }
      const change = await api.call('changes', { project_id, task_id, action: 'diff', full: true })
      if (change.before === change.after && !change.roots.length) continue
      const result = await api.call('changes', {
        ...details,
        action: 'record',
        op_id: session + '-' + summary.round,
        task_rev: rev,
        basis: change.basis_id,
        reason,
        session,
      })
      rev = result.task_rev
      if (result.delta) {
        summary.recorded++
        await emit({
          event: 'changed',
          round: summary.round,
          after_checkpoint: result.after_checkpoint,
          op_id: result.op_id,
          delta: result.delta,
          affected: result.affected_count,
        })
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') summary.reason = 'STOPPED'
    else if (['ACCESS_DENIED', 'NOT_OWNER', 'STALE_REVISION'].includes(e.code))
      summary.reason = 'AUTHORITY_CHANGED'
    else throw e
  }
  if (['FINISHED', 'STOPPED'].includes(summary.reason)) {
    if (settings.signal?.aborted) summary.reason = 'STOPPED'
    await ledger('watch_end')
  }
  return { ...summary, event: 'ended', end: utc() }
}
