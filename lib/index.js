/**
 * dsh-agent-graph Host half: project/session wiring, tools, per-turn brief,
 * advisory completion gate and the /agent-graph-api HTTP surface.
 *
 * Graph algorithms live in ./core/graph.js and are unit-tested separately.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import Schema from '@deepseek-ai/schemastery'
import {
  ProjectStore,
  projectIdFor,
  makeLogger,
  resolveDataDir,
  sessionIdOf,
} from './core/graph.js'

export const name = 'dsh-agent-graph'
export const inject = ['tools']

const WRITE_TOOL_RE = /^(write|edit|apply_patch|bash|pwsh|terminal_|run_code|notebook_edit)/

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('Turn the project graph on or off.'),
  dataDir: Schema.string().default('').description(
    'Where graph data lives. Empty means <DSH_HOME or ~/.dsh>/agent-graph.',
  ),
  maxFiles: Schema.number().default(900).description('Maximum files indexed per project.'),
  maxFileBytes: Schema.number().default(262144).description('Skip files larger than this many bytes.'),
  maxTotalBytes: Schema.number().default(33554432).description('Byte budget for one indexing pass.'),
  maxEdges: Schema.number().default(20000).description('Maximum inferred edges kept in one graph.'),
  autoIndex: Schema.boolean().default(true).description(
    'Index on first use and refresh before a step when files changed.',
  ),
  briefTokens: Schema.number().default(900).description('Approximate character budget for the per-turn brief.'),
  gateMode: Schema.string().default('strict').description(
    'strict: block present/update_goal on stale nodes. audit: only record what would be blocked.',
  ),
  blockOnInferred: Schema.boolean().default(false).description(
    'Also block on stale nodes invalidated only through inferred edges. Off by default: real-repo evaluation showed inferred-only impact recall near 1%.',
  ),
  autoVerifyOnIdle: Schema.boolean().default(false).description(
    'When a turn goes idle and stale nodes exist, run the detected test command and auto-verify on success. Off by default because it runs project tests.',
  ),
})

export async function apply(ctx, config) {
  const settings = { ...(config || {}) }
  const log = makeLogger(ctx)
  if (settings.enabled === false) {
    log.info('agent graph disabled by configuration')
    return
  }
  let createUserMessage = null
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    if (mod && typeof mod.createUserMessage === 'function') createUserMessage = mod.createUserMessage
  } catch {
    log.warn('createUserMessage unavailable; per-turn brief disabled')
  }

  const dataDir = resolveDataDir(settings)
  const projectsRoot = path.join(dataDir, 'projects')
  const options = {
    maxFiles: Math.max(50, Number(settings.maxFiles) || 900),
    maxFileBytes: Math.max(4096, Number(settings.maxFileBytes) || 262144),
    maxTotalBytes: Math.max(1048576, Number(settings.maxTotalBytes) || 33554432),
    maxEdges: Math.max(100, Number(settings.maxEdges) || 20000),
    autoIndex: settings.autoIndex !== false,
  }
  const projects = new Map()
  const sessionProject = new Map()
  let lastProjectId = ''
  let briefBudget = Math.max(200, Number(settings.briefTokens) || 900)

  const touchRecent = (store) => {
    lastProjectId = store.meta.project_id
    if (projects.size <= 12) return
    for (const [id, value] of projects) {
      if (id !== lastProjectId && value !== store) projects.delete(id)
      if (projects.size <= 8) break
    }
  }

  const ensureStore = (root) => {
    const real = path.resolve(root)
    const id = projectIdFor(real)
    const existing = projects.get(id)
    if (existing) {
      existing.gateStrictInferred = settings.blockOnInferred === true
      touchRecent(existing)
      return existing
    }
    const store = new ProjectStore(real, dataDir, options)
    store.gateStrictInferred = settings.blockOnInferred === true
    projects.set(store.meta.project_id, store)
    touchRecent(store)
    try {
      store.ensureIndexed()
    } catch (error) {
      log.warn('initial index failed', error && error.message ? error.message : error)
    }
    return store
  }

  const latestStore = () => {
    if (lastProjectId && projects.has(lastProjectId)) return projects.get(lastProjectId)
    let latest = null
    for (const store of projects.values()) {
      if (!latest || (store.lastIndexAt || 0) > (latest.lastIndexAt || 0)) latest = store
    }
    return latest
  }

  const storeForSession = (sessionId) => {
    const id = sessionProject.get(String(sessionId || ''))
    return id ? projects.get(id) || null : null
  }

  const rootForSession = (session) => {
    try {
      const workingDirectory = ctx.get('workingDirectory', false)
      if (workingDirectory && typeof workingDirectory.get === 'function') {
        const dir = workingDirectory.get(session)
        if (typeof dir === 'string' && dir.trim()) return dir.trim()
      }
    } catch {
      // Fall through to the session header.
    }
    try {
      const cwd = session && session.header ? session.header.cwd : undefined
      if (typeof cwd === 'string' && cwd.trim()) return cwd.trim()
    } catch {
      // Ignore malformed carriers.
    }
    return ''
  }

  const resolveStore = (agent, sessionId) => {
    try {
      const sid = String(sessionId || '')
      if (sid) {
        const known = storeForSession(sid)
        if (known) return known
      }
      const session = agent && agent.session ? agent.session : null
      if (session) {
        const resolvedSid = sessionIdOf(session)
        const dir = rootForSession(session)
        if (dir) {
          const store = ensureStore(dir)
          if (resolvedSid) sessionProject.set(String(resolvedSid), store.meta.project_id)
          return store
        }
        if (resolvedSid) {
          const known = storeForSession(resolvedSid)
          if (known) return known
        }
      }
    } catch (error) {
      log.warn('resolve project failed', error && error.message ? error.message : error)
    }
    return latestStore()
  }

  const parseJsonLoose = (text) => {
    if (typeof text !== 'string') return null
    const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
    try {
      return JSON.parse(trimmed)
    } catch {
      const start = trimmed.indexOf('{')
      const end = trimmed.lastIndexOf('}')
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(trimmed.slice(start, end + 1))
        } catch {
          return null
        }
      }
      return null
    }
  }

  /** Ask the connected model through a short-lived subagent. */
  const askSubagent = async (sessionId, prompt, cwd, timeoutMs = 150000) => {
    const agentsSvc = ctx.get('agents', false)
    const subagentsSvc = ctx.get('subagents', false)
    let parent = agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(String(sessionId || '')) : undefined
    if (!parent && agentsSvc && typeof agentsSvc.list === 'function') parent = agentsSvc.list()[0]
    if (!parent) return { ok: false, error: 'no live Session; open the project Session and retry' }
    const providers = subagentsSvc && typeof subagentsSvc.list === 'function' ? subagentsSvc.list() : []
    const provider = providers.includes('spawn') ? 'spawn' : providers[0]
    if (!provider) return { ok: false, error: 'no subagent provider' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const activation = await subagentsSvc.startActivation({
        provider,
        label: 'agent-graph llm helper',
        childId: crypto.randomUUID(),
        request: {
          cwd: cwd || process.cwd(),
          prompt: [{ type: 'text', text: prompt }],
          parent,
          signal: controller.signal,
        },
        signal: controller.signal,
        delivery: 'caller',
      })
      try {
        const result = await activation.result
        const text = (result.output || [])
          .filter((block) => block && block.type === 'text')
          .map((block) => block.text)
          .join('\n')
          .trim()
        return { ok: true, text, stopReason: result.stopReason }
      } finally {
        try {
          await activation.dispose()
        } catch {
          // Ignore disposal races.
        }
      }
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) }
    } finally {
      clearTimeout(timer)
    }
  }

  const readLabelsCache = (store) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(store.dir, 'labels.json'), 'utf8')) || {}
    } catch {
      return {}
    }
  }

  const generateLabels = async (store, sessionId, paths) => {
    const file = path.join(store.dir, 'labels.json')
    let cache = {}
    try {
      cache = JSON.parse(fs.readFileSync(file, 'utf8')) || {}
    } catch {
      cache = {}
    }
    const missing = [...new Set(Array.isArray(paths) ? paths : [])]
      .filter((rel) => rel && store.graph.nodes[rel] && !cache[rel])
      .slice(0, 15)
    if (!missing.length) return { ok: true, labels: cache, generated: 0 }
    const items = missing.map((rel) => {
      const detail = store.query(rel) || {}
      return {
        path: rel,
        role: detail.role || '',
        stage: detail.stage || '',
        purpose: String(detail.purpose || '').slice(0, 160),
        upstream: (detail.dependencies || []).slice(0, 4),
        downstream: (detail.dependents || []).slice(0, 4),
      }
    })
    const prompt = [
      '你是项目任务说明助手。为下列节点生成中文任务标签，帮助人类看懂“这个点是做什么的、处在流程哪一步”。',
      '要求：task 用一句中文说清它负责什么（不超过 40 字，不要翻译文件名）；step 用 2–6 个中文字表示阶段，如 需求/数据/实现/测试/文档/报告/配置/验证。',
      '只输出 JSON 对象，不要解释。格式：{"节点相对路径":{"task":"...","step":"..."}}',
      '',
      JSON.stringify(items, null, 2),
    ].join('\n')
    const answer = await askSubagent(sessionId, prompt, store.root)
    if (!answer.ok) return answer
    const parsed = parseJsonLoose(answer.text)
    if (!parsed || typeof parsed !== 'object') return { ok: false, error: 'model did not return JSON labels' }
    let generated = 0
    for (const rel of missing) {
      const entry = parsed[rel]
      if (!entry || typeof entry !== 'object') continue
      const task = String(entry.task || '').trim().slice(0, 120)
      const step = String(entry.step || '').trim().slice(0, 20)
      if (!task) continue
      cache[rel] = { task, step }
      generated += 1
    }
    try {
      fs.writeFileSync(file, JSON.stringify(cache, null, 2))
    } catch {
      // Cache is best effort.
    }
    return { ok: true, labels: cache, generated }
  }

  const generateClusterLabels = async (store, sessionId, clusters) => {
    const file = path.join(store.dir, 'cluster-labels.json')
    let cache = {}
    try {
      cache = JSON.parse(fs.readFileSync(file, 'utf8')) || {}
    } catch {
      cache = {}
    }
    const missing = (Array.isArray(clusters) ? clusters : [])
      .filter((entry) => entry && entry.name && !cache[entry.name])
      .slice(0, 12)
    if (!missing.length) return { ok: true, clusters: cache, generated: 0 }
    const prompt = [
      '你是项目结构说明助手。下面是项目里的目录簇（工作区文件夹）和其中文件样例。',
      '为每个目录写一句中文说明：它整体负责什么、在项目里扮演什么角色。不超过 45 字。',
      '只输出 JSON 对象，不要解释。格式：{"目录名":{"description":"..."}}',
      '',
      JSON.stringify(missing.map((entry) => ({
        name: entry.name,
        count: entry.count || 0,
        samples: (entry.samples || []).slice(0, 8),
      })), null, 2),
    ].join('\n')
    const answer = await askSubagent(sessionId, prompt, store.root)
    if (!answer.ok) return answer
    const parsed = parseJsonLoose(answer.text)
    if (!parsed || typeof parsed !== 'object') return { ok: false, error: 'model did not return JSON cluster labels' }
    let generated = 0
    for (const entry of missing) {
      const value = parsed[entry.name]
      if (!value || typeof value !== 'object') continue
      const description = String(value.description || '').trim().slice(0, 120)
      if (!description) continue
      cache[entry.name] = { description }
      generated += 1
    }
    try {
      fs.writeFileSync(file, JSON.stringify(cache, null, 2))
    } catch {
      // Best effort.
    }
    return { ok: true, clusters: cache, generated }
  }

  const runAutoVerify = (store, timeoutSec = 180) => {    const detected = store.detectTestCommand()
    if (!detected) return { ok: false, error: 'no supported test command detected (package.json test / pytest / cargo / go / make)' }
    const started = Date.now()
    const result = spawnSync(detected.command, detected.args, {
      cwd: store.root,
      timeout: Math.max(10, Math.min(900, Number(timeoutSec) || 180)) * 1000,
      encoding: 'utf8',
      windowsHide: true,
      shell: true,
      maxBuffer: 8 * 1024 * 1024,
    })
    const output = `${result.stdout || ''}${result.stderr || ''}`.slice(-6000)
    const ms = Date.now() - started
    if (result.status === 0) {
      const stale = Object.values(store.graph.nodes)
        .filter((node) => node.state === 'stale')
        .map((node) => node.rel)
      const verified = stale.length ? store.verify(stale, { evidenceKind: 'test', source: detected.label, actor: 'autoverify' }).verified : 0
      store.appendEvent('autoverify.passed', { command: detected.label, verified, ms })
      return { ok: true, command: detected.label, exit: 0, verified, output, ms }
    }
    store.appendFailure({
      kind: 'autoverify_failed',
      path: detected.source,
      message: `exit ${result.status}${result.signal ? ` signal ${result.signal}` : ''}`,
      actor: 'autoverify',
    })
    return {
      ok: false,
      command: detected.label,
      exit: result.status,
      error: `tests failed (exit ${result.status})`,
      output,
      ms,
    }
  }

  const extractClaims = async (store, sessionId, limit = 8) => {    const sessions = store.projectSessions(limit)
    if (!sessions.length) return { ok: false, error: 'no historical sessions for this project' }
    const excerpts = []
    for (const session of sessions) {
      try {
        const text = ProjectStore.readZstdFrames(session.file)
        const events = text.split(/\r?\n/).filter(Boolean).map((line) => {
          try {
            return JSON.parse(line)
          } catch {
            return null
          }
        }).filter(Boolean)
        let firstUser = ''
        let lastAssistant = ''
        const files = new Set()
        for (const event of events) {
          if (event.type === 'user/message' && !firstUser) {
            firstUser = ProjectStore.textOfContent(event.data && event.data.content)
          }
          if (event.type === 'assistant/message' && event.data && event.data.message) {
            lastAssistant = ProjectStore.textOfContent(event.data.message.content) || lastAssistant
          }
          if (event.type === 'tool/call' && event.data && typeof event.data.arguments === 'string') {
            const match = event.data.arguments.match(/"(?:file_path|path)"\s*:\s*"([^"]+)"/)
            if (match) files.add(match[1])
          }
        }
        excerpts.push(
          `会话 ${session.id}:\n用户: ${firstUser.slice(0, 300)}\n助手结论: ${lastAssistant.slice(0, 500)}\n涉及文件: ${[...files].slice(0, 12).join(', ')}`,
        )
      } catch {
        // Skip unreadable session.
      }
    }
    const prompt = [
      '你是项目历史分析助手。下面是若干历史会话摘要。',
      '请提取可长期复用的结论/决定/口径（claims），每条必须能在项目文件中找到证据路径。',
      '只输出 JSON 数组，不要解释。格式：[{"text":"...","evidence":["相对路径"],"confidence":0.6}]，最多 8 条。',
      '如果找不到可靠 claim，输出 []。',
      '',
      excerpts.join('\n\n'),
    ].join('\n')
    const answer = await askSubagent(sessionId, prompt, store.root)
    if (!answer.ok) return answer
    const claims = parseJsonLoose(answer.text)
    if (!Array.isArray(claims)) return { ok: false, error: 'model did not return a JSON array' }
    const result = store.addClaims(claims.slice(0, 8))
    return { ok: true, claims: result.accepted, coverage: result.coverage }
  }

  // ------------------------------------------------------------- prompt rules --
  try {
    const systemPrompt = ctx.get('systemPrompt', false)
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      systemPrompt.section({
        name: 'agent-graph:rules',
        order: 7400,
        interpolate: false,
        text: () =>
          'This profile maintains a per-project artifact graph (one graph per project). '
          + 'Before claiming a multi-step task is complete, call agent_graph_gate and report its reasons. '
          + 'After changing a file, call agent_graph_impact on it and re-check/verify the affected nodes '
          + 'with agent_graph_verify. If the gate blocks, do not claim completion: list the stale nodes, '
          + 'fix or re-verify them, then call agent_graph_gate again.',
      })
    }
  } catch (error) {
    log.warn('prompt section failed', error && error.message ? error.message : error)
  }

  // ------------------------------------------------------ per-turn graph brief --
  const injectedTurn = new Map()
  if (createUserMessage) {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (!decision || !Array.isArray(decision.messages)) return decision
        const agent = payload && payload.agent
        const store = resolveStore(agent)
        if (!store) return decision
        if (store.dirty && Date.now() - (store.lastIndexAt || 0) > 1500) {
          try {
            store.reindex()
          } catch {
            // Keep serving the previous snapshot.
          }
        }
        const sid = agent && agent.session ? sessionIdOf(agent.session) : ''
        const turn = Number(payload && payload.turn) || 0
        if (sid && injectedTurn.get(sid) === turn) return decision
        const counts = store.counts()
        if (!counts.files) return decision
        const stale = store.topStale(6)
        let text = `[Agent Graph] project=${store.meta.name} files=${counts.files} edges=${counts.edges} `
          + `stale=${counts.stale} unverified=${counts.unverified} missing=${counts.missing} `
          + `gate=${store.gate({ rescan: false }).status}`
        if (stale.length) text += `\nStale/missing: ${stale.map((n) => `${n.path}(${n.state})`).join(', ')}`
        text += '\nUse agent_graph_status / agent_graph_impact before claiming completion; run agent_graph_gate first.'
        if (text.length > briefBudget) text = `${text.slice(0, briefBudget - 3)}...`
        const synthetic = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: SOURCE_KIND },
        })
        if (sid) injectedTurn.set(sid, turn)
        return { ...decision, messages: [...decision.messages, synthetic] }
      } catch (error) {
        log.warn('pre-step brief failed', error && error.message ? error.message : error)
        return decision
      }
    }, { global: true })
  }

  // ---------------------------------------------------- auto label warmup --
  // After a turn closes, pre-generate Chinese labels for what this turn changed
  // plus its direct impact (capped), so the review view opens already readable.
  // Fire-and-forget: never block or slow the turn.
  const lastLabelWarmup = new Map()
  const autoVerifyLocks = new Set()
  const warmupLabelsForAgent = (agent) => {
    try {
      const store = resolveStore(agent)
      if (!store) return
      const activity = store.activity(12)
      const since = lastLabelWarmup.get(store.id) || 0
      const fresh = activity.changes.filter((row) => row.ts > since)
      if (!fresh.length) return
      const newest = fresh.reduce((max, row) => Math.max(max, row.ts), since)
      lastLabelWarmup.set(store.id, newest)
      const paths = new Set()
      for (const row of fresh) {
        paths.add(row.path)
        for (const dependent of (row.impact && row.impact.directPaths) || []) paths.add(dependent)
      }
      const wanted = [...paths].filter((rel) => store.graph.nodes[rel] && !/^claim:/.test(rel) && !readLabelsCache(store)[rel]).slice(0, 15)
      if (!wanted.length) return
      store.appendEvent('labels.warmup_seen', { fresh: fresh.length, wanted: wanted.length })
      const sessionId = agent && agent.session ? sessionIdOf(agent.session) : ''
      setTimeout(() => {
        generateLabels(store, sessionId, wanted).then(
          (result) => {
            if (result && result.ok) {
              store.appendEvent('labels.warmed', { count: result.generated, paths: wanted.length })
            }
          },
          () => {},
        )
      }, 0)
    } catch {
      // Warmup is strictly best effort.
    }
  }
  ctx.on('agent/status', (payload) => {
    if (!payload || payload.status !== 'idle') return
    warmupLabelsForAgent(payload.agent)
    if (settings.autoVerifyOnIdle) {
      try {
        const store = resolveStore(payload.agent)
        if (store && store.counts().stale > 0 && store.detectTestCommand() && !autoVerifyLocks.has(store.id)) {
          autoVerifyLocks.add(store.id)
          setTimeout(() => {
            try {
              runAutoVerify(store)
            } finally {
              autoVerifyLocks.delete(store.id)
            }
          }, 0)
        }
      } catch {
        // Auto-verify is best effort.
      }
    }
  }, { global: true })

  // ------------------------------------------------------------ write tracking --
  const observedReads = new Map()
  const debugTools = []
  ctx.on('tools/result', (exec) => {
    try {
      const toolName = exec && typeof exec.name === 'string' ? exec.name : ''
      const store = resolveStore(exec.agent)
      if (!store) return
      const session = exec && exec.agent && exec.agent.session ? exec.agent.session : null
      const sid = session ? sessionIdOf(session) : 'global'
      let args = exec && exec.arguments
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          args = {}
        }
      }
      if (!args || typeof args !== 'object') args = {}
      const target = normalizeRel(args.file_path || args.path || '', store)
      const info = {
        name: toolName,
        target,
        sid,
        hasStore: Boolean(store),
        argKeys: Object.keys(args).slice(0, 6),
      }
      debugTools.push(info)
      if (debugTools.length > 20) debugTools.shift()
      info.writeMatch = WRITE_TOOL_RE.test(toolName)
      info.reads = (observedReads.get(sid) || []).length
      info.added = 0
      if (toolName === 'read' && target) {
        const list = observedReads.get(sid) || []
        if (!list.includes(target)) list.push(target)
        observedReads.set(sid, list.slice(-24))
        return
      }
      if (!WRITE_TOOL_RE.test(toolName)) return
      store.dirty = true
      if (!target) return
      // A write that follows reads in the same Session becomes an observed edge:
      // the written artifact actually consumed those read artifacts.
      let added = 0
      for (const dependency of observedReads.get(sid) || []) {
        if (dependency === target) continue
        const exists = store.graph.edges.some(
          (edge) => edge.from === target && edge.to === dependency && edge.type === 'depends_on',
        )
        if (exists) continue
        store.graph.edges.push({
          from: target,
          to: dependency,
          type: 'depends_on',
          provenance: 'observed',
          confidence: 1,
        })
        added += 1
      }
      if (added) {
        info.added = added
        store.appendEvent('edges.observed', { from: target, count: added })
        store.save()
      }
    } catch (error) {
      debugTools.push({ name: 'error', message: String(error && error.message ? error.message : error) })
      if (debugTools.length > 20) debugTools.shift()
    }
  }, { global: true })

  ctx.on('fs/write-intent', async (target, actor, next) => {
    try {
      const display = target && typeof target.displayPath === 'string' ? target.displayPath : ''
      if (display) {
        for (const store of projects.values()) {
          if (display.startsWith(store.meta.root)) {
            store.dirty = true
            const rel = path.relative(store.meta.root, display).split(path.sep).join('/')
            const owner = store.lockOwner(rel)
            if (owner) {
              store.appendFailure({ kind: 'lock_conflict', path: rel, owner, message: 'write while artifact is locked' })
            }
            break
          }
        }
      }
    } catch {
      // Best effort.
    }
    return next()
  }, { global: true })

  // ------------------------------------------------------------------- tools ---
  const toolDisposers = []
  const registerTool = (tool) => {
    try {
      const disposer = ctx.tools.register(tool)
      if (typeof disposer === 'function') toolDisposers.push(disposer)
    } catch (error) {
      log.warn('tool registration failed', tool && tool.name, error && error.message ? error.message : error)
    }
  }

  registerTool({
    name: 'agent_graph_status',
    description:
      'Show the current project artifact graph: file/edge counts, stale/missing/unverified nodes, '
      + 'the completion gate status, and the most recently changed nodes.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          project: { type: 'string' },
          root: { type: 'string' },
          files: { type: 'number' },
          edges: { type: 'number' },
          stale: { type: 'number' },
          unverified: { type: 'number' },
          verified: { type: 'number' },
          missing: { type: 'number' },
          gate: { type: 'string' },
          reasons: { type: 'array', items: { type: 'string' } },
          staleNodes: { type: 'array', items: { type: 'object', additionalProperties: true } },
          lastIndexAt: { type: 'number' },
        },
        required: ['ok', 'project', 'gate'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `project ${value.project || '?'} | files ${value.files ?? 0} edges ${value.edges ?? 0} `
          + `| stale ${value.stale ?? 0} unverified ${value.unverified ?? 0} | gate ${value.gate}`,
      }],
    },
    async execute(_args, exec) {
      const store = resolveStore(exec && exec.agent)
      if (!store) return { ok: false, project: '', gate: 'unknown', reasons: ['no project resolved'] }
      const counts = store.counts()
      const gate = store.gate()
      return {
        ok: true,
        project: store.meta.name,
        root: store.meta.root,
        files: counts.files,
        edges: counts.edges,
        stale: counts.stale,
        unverified: counts.unverified,
        verified: counts.verified,
        missing: counts.missing,
        gate: gate.status,
        reasons: gate.reasons,
        staleNodes: store.topStale(8),
        lastIndexAt: store.lastIndexAt,
      }
    },
  })

  registerTool({
    name: 'agent_graph_gate',
    description:
      'Check whether the project graph allows claiming completion. Blocks when any node is stale or missing; '
      + 'warns when nodes are unverified. Call this before saying a multi-step task is done.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          reasons: { type: 'array', items: { type: 'string' } },
          stale: { type: 'number' },
          missing: { type: 'number' },
          unverified: { type: 'number' },
          hint: { type: 'string' },
        },
        required: ['ok', 'status'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `gate ${value.status}${value.reasons && value.reasons.length ? `: ${value.reasons.join('; ')}` : ''}`,
      }],
    },
    async execute(_args, exec) {
      const store = resolveStore(exec && exec.agent)
      if (!store) return { ok: false, status: 'unknown', reasons: ['no project resolved'], hint: 'Open or create a project first.' }
      const gate = store.gate()
      return {
        ok: true,
        status: gate.status,
        reasons: gate.reasons,
        stale: gate.counts.stale,
        missing: gate.counts.missing,
        unverified: gate.counts.unverified,
        hint: gate.status === 'pass'
          ? 'Graph is consistent; you may claim completion.'
          : 'Fix/re-verify stale nodes, or call agent_graph_verify for nodes you have checked.',
      }
    },
  })

  registerTool({
    name: 'agent_graph_impact',
    description:
      'List what depends on a project file (direct and transitive), so a local change can be checked '
      + 'everywhere it matters. Use it right after editing a spec, schema, config, or shared module.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Project-relative file path, e.g. docs/spec.md.' },
        depth: { type: 'number', description: 'Maximum depth (default all reachable files).' },
      },
      required: ['path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string' },
          direct: { type: 'array', items: { type: 'string' } },
          transitive: { type: 'array', items: { type: 'string' } },
          stale: { type: 'array', items: { type: 'string' } },
          total: { type: 'number' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `${value.path}: direct ${value.direct.length}, transitive ${value.transitive.length}, stale ${value.stale.length}`
          : `impact failed: ${value.error || 'unknown'}`,
      }],
    },
    async execute(args, exec) {
      const store = resolveStore(exec && exec.agent)
      const rel = normalizeRel(args && args.path, store)
      if (!store || !rel) return { ok: false, error: 'unknown path or no project' }
      const result = store.impact(rel, Number(args && args.depth) || undefined)
      if (!result) return { ok: false, error: `not indexed: ${rel}` }
      return { ok: true, ...result }
    },
  })

  registerTool({
    name: 'agent_graph_query',
    description: 'Show one indexed node: its state, hash, direct dependencies and dependents.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Project-relative file path.' },
      },
      required: ['path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string' },
          kind: { type: 'string' },
          state: { type: 'string' },
          hash: { type: 'string' },
          size: { type: 'number' },
          changedAt: { type: 'number' },
          role: { type: 'string' },
          purpose: { type: 'string' },
          stage: { type: 'string' },
          evidence: { type: 'array', items: { type: 'object', additionalProperties: true } },
          validity: { type: 'object', additionalProperties: true },
          claimStatus: { type: 'object', additionalProperties: true },
          staleReason: { type: 'string' },
          upstream: { type: 'array', items: { type: 'object', additionalProperties: true } },
          downstream: { type: 'array', items: { type: 'object', additionalProperties: true } },
          dependencies: { type: 'array', items: { type: 'string' } },
          dependents: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `${value.path} [${value.state}] deps ${value.dependencies.length} dependents ${value.dependents.length}`
          : `query failed: ${value.error || 'unknown'}`,
      }],
    },
    async execute(args, exec) {
      const store = resolveStore(exec && exec.agent)
      const rel = normalizeRel(args && args.path, store)
      if (!store || !rel) return { ok: false, error: 'unknown path or no project' }
      const result = store.query(rel)
      if (!result) return { ok: false, error: `not indexed: ${rel}` }
      return { ok: true, ...result }
    },
  })

  registerTool({
    name: 'agent_graph_verify',
    description:
      'Mark project files as verified after you have actually checked them (tests, diff review, or '
      + 'recomputation). Clears them from the gate; call agent_graph_gate afterwards.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Project-relative paths.' },
      },
      required: ['paths'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          verified: { type: 'number' },
          remainingStale: { type: 'number' },
          unknown: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'verified'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `verified ${value.verified}; remaining stale ${value.remainingStale}${value.unknown && value.unknown.length ? `; unknown ${value.unknown.join(', ')}` : ''}`,
      }],
    },
    async execute(args, exec) {
      const store = resolveStore(exec && exec.agent)
      if (!store) return { ok: false, verified: 0, remainingStale: 0, unknown: [] }
      const wanted = Array.isArray(args && args.paths) ? args.paths : []
      const known = []
      const unknown = []
      for (const raw of wanted) {
        const rel = normalizeRel(raw, store)
        if (rel && store.graph.nodes[rel]) known.push(rel)
        else unknown.push(String(raw))
      }
      const result = store.verify(known)
      return { ...result, unknown }
    },
  })

  registerTool({
    name: 'agent_graph_reindex',
    description:
      'Re-scan the current project: hash files, refresh inferred dependency edges, and mark changed '
      + 'files plus downstream consumers as stale. Use after large edits or when status looks outdated.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          files: { type: 'number' },
          edges: { type: 'number' },
          changed: { type: 'number' },
          added: { type: 'number' },
          removed: { type: 'number' },
          stale: { type: 'number' },
          truncated: { type: 'boolean' },
          ms: { type: 'number' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `indexed ${value.files ?? 0} files, ${value.edges ?? 0} edges; changed ${value.changed ?? 0}, added ${value.added ?? 0}, removed ${value.removed ?? 0}, stale ${value.stale ?? 0}`,
      }],
    },
    async execute(_args, exec) {
      const store = resolveStore(exec && exec.agent)
      if (!store) return { ok: false }
      try {
        const sid = exec && exec.agent && exec.agent.session ? sessionIdOf(exec.agent.session) : 'agent'
        return store.reindex({ actor: sid, sessionId: sid })
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) }
      }
    },
  })

  registerTool({
    name: 'agent_graph_evidence',
    description:
      'Record or list verification evidence for an artifact: test result, typecheck, contract check, differential test, or human review. '
      + 'Evidence is append-only and never claims truth by itself; it records what was checked and the outcome.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['record', 'list'] },
        path: { type: 'string', description: 'Project-relative artifact path.' },
        kind: { type: 'string', description: 'test|typecheck|contract|differential|human|manual' },
        status: { type: 'string', description: 'pass|fail|info' },
        source: { type: 'string', description: 'Command or reviewer identifier.' },
        detail: { type: 'string', description: 'Short free-form detail.' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: (_args, value) => [{
        type: 'text',
        text: value && value.ok
          ? (Array.isArray(value.evidence) ? `evidence: ${value.evidence.length}` : 'evidence recorded')
          : `evidence error: ${(value && value.error) || 'unknown'}`,
      }],
    },
    async execute(args, exec) {
      const store = resolveStore(exec && exec.agent)
      if (!store) return { ok: false, error: 'no project' }
      if (args && args.action === 'list') {
        return { ok: true, evidence: args.path ? store.evidenceFor(String(args.path), 20) : store.readEvidence(50) }
      }
      const sid = exec && exec.agent && exec.agent.session ? sessionIdOf(exec.agent.session) : 'system'
      return store.recordEvidence({
        path: String((args && args.path) || ''),
        kind: args && args.kind,
        status: args && args.status,
        source: args && args.source,
        detail: args && args.detail,
        actor: sid,
      })
    },
  })

  registerTool({
    name: 'agent_graph_autoverify',
    description:
      'Run the project test command (npm test / pytest / cargo test / go test / make test) and, if it passes, '
      + 'automatically mark all stale nodes as verified. If it fails, the failure is recorded and nothing is verified.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        timeoutSec: { type: 'number', description: 'Test timeout seconds, default 180, max 900.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          command: { type: 'string' },
          verified: { type: 'number' },
          output: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value && value.ok
          ? `tests passed (${value.command}); verified ${value.verified ?? 0} stale nodes in ${value.ms ?? 0}ms`
          : `autoverify failed: ${(value && value.error) || 'unknown'}${value && value.output ? `\n${String(value.output).slice(-800)}` : ''}`,
      }],
    },
    async execute(args, exec) {
      const store = resolveStore(exec && exec.agent)
      if (!store) return { ok: false, error: 'no project' }
      return runAutoVerify(store, args && args.timeoutSec)
    },
  })

  registerTool({
    name: 'agent_graph_claim',
    description:
      'Advisory artifact ownership for multi-agent work: acquire/release a project-relative path, or list locks. '
      + 'Locks expire; they are meant to prevent two agents editing the same artifact, not to enforce filesystem writes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['acquire', 'release', 'list'] },
        path: { type: 'string', description: 'Project-relative artifact path for acquire/release.' },
        ttlMinutes: { type: 'number', description: 'Lease minutes (default 30).' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: { ok: { type: 'boolean' }, error: { type: 'string' } },
        required: ['ok'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value && value.ok
          ? (value.locks ? `locks: ${Object.entries(value.locks).map(([k, v]) => `${k} (${v.owner})`).join(', ') || 'none'}` : `claim ${value.released ? 'released' : 'acquired'}`)
          : `claim error: ${(value && value.error) || 'unknown'}`,
      }],
    },
    async execute(args, exec) {
      const store = resolveStore(exec && exec.agent)
      if (!store) return { ok: false, error: 'no project' }
      const action = args && args.action
      if (action === 'list') return { ok: true, locks: store.listLocks() }
      const rel = args && args.path ? String(args.path) : ''
      if (!rel) return { ok: false, error: 'path is required' }
      const sid = exec && exec.agent && exec.agent.session ? sessionIdOf(exec.agent.session) : 'agent'
      if (action === 'release') return store.releaseLock(rel, sid)
      return store.acquireLock(rel, sid, (Number(args.ttlMinutes) || 30) * 60 * 1000)
    },
  })

  registerTool({
    name: 'agent_graph_lock',
    description:
      'Create or audit a version lock: a hash+edge snapshot of the project graph taken after verification. '
      + 'Use create before a risky change, and audit after it to see file content drift, state drift and edge drift.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['create', 'audit'], description: 'create a lock or audit the latest lock' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'object', additionalProperties: true },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value && value.ok
          ? (value.summary
            ? `version lock audit: ${value.summary.drift ?? 0} drift (files changed ${value.summary.filesChanged ?? 0}, added ${value.summary.filesAdded ?? 0}, removed ${value.summary.filesRemoved ?? 0}, edges +/- ${value.summary.edgesAdded ?? 0}/${value.summary.edgesRemoved ?? 0})`
            : 'version lock created')
          : `version lock error: ${(value && value.error) || 'unknown'}`,
      }],
    },
    async execute(args, exec) {
      const store = resolveStore(exec && exec.agent)
      if (!store) return { ok: false, error: 'no project' }
      try {
        if (args && args.action === 'audit') return store.auditVersionLock()
        const result = store.createVersionLock()
        return { ok: true, summary: { files: Object.keys(result.lock.files).length, edges: result.lock.edges.length } }
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) }
      }
    },
  })

  ctx.effect(() => () => {
    for (const disposer of toolDisposers.splice(0)) {
      try {
        disposer()
      } catch {
        // Ignore double disposal.
      }
    }
  }, 'dsh-agent-graph:tools')

  // ------------------------------------------------- completion hard guard --
  // Deny deliverable publication and goal completion while the current project
  // graph has stale/missing nodes. This is the part a prompt cannot guarantee.
  try {
    const guardDisposer = ctx.tools.guard((exec) => {
      try {
        const toolName = exec && typeof exec.name === 'string' ? exec.name : ''
        if (toolName !== 'present' && toolName !== 'update_goal') return undefined
        if (toolName === 'update_goal') {
          const action = exec.arguments && exec.arguments.action
          if (action !== 'complete') return undefined
        }
        const store = resolveStore(exec.agent)
        if (!store) return undefined
        // gate() refreshes if dirty; same-turn present/complete cannot skip stale marking.
        const gate = store.gate()
        if (gate.status === 'block') {
          if (settings.gateMode === 'audit') {
            store.appendEvent('gate.audit_would_block', { reasons: gate.reasons })
            return undefined
          }
          return `agent-graph: ${gate.reasons.join('; ')}. Run agent_graph_gate, fix or verify the stale nodes, then retry.`
        }
      } catch (error) {
        // This guard only runs for present / update_goal(complete): fail closed.
        try {
          if (settings && settings.gateMode === 'audit') return undefined
        } catch {
          // Ignore settings access errors and still fail closed.
        }
        const message = error && error.message ? error.message : String(error)
        return `agent-graph: completion gate failed (${message}). Cannot allow completion until the graph is consistent.`
      }
      return undefined
    })
    if (typeof guardDisposer === 'function') {
      ctx.effect(() => () => {
        try {
          guardDisposer()
        } catch {
          // Ignore double disposal.
        }
      }, 'dsh-agent-graph:guard')
    }
  } catch (error) {
    log.warn('completion guard registration failed', error && error.message ? error.message : error)
  }

  // --------------------------------------------------------------- HTTP API ---
  const normalizeRel = (value, store) => {
    if (!store || typeof value !== 'string' || !value.trim()) return ''
    let rel = value.trim().replace(/\\/g, '/')
    const root = store.meta.root.replace(/\\/g, '/')
    if (path.isAbsolute(rel) || rel.startsWith(root)) {
      try {
        rel = path.relative(store.meta.root, path.resolve(value)).split(path.sep).join('/')
      } catch {
        return ''
      }
    }
    rel = rel.replace(/^\.\//, '')
    return rel
  }

  const readBody = (req) =>
    new Promise((resolve) => {
      let text = ''
      let finished = false
      req.on('data', (chunk) => {
        if (finished) return
        text += chunk
        if (text.length > 1048576) {
          finished = true
          resolve('')
        }
      })
      req.on('end', () => {
        if (!finished) {
          finished = true
          resolve(text)
        }
      })
      req.on('error', () => {
        if (!finished) {
          finished = true
          resolve('')
        }
      })
    })

  try {
    const webServer = ctx.get('webServer', false)
    if (webServer && typeof webServer.register === 'function') {
      const sendJson = (res, status, value) => {
        if (!res || typeof res.end !== 'function') return
        try {
          res.statusCode = status
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
        } catch {
          // Headers may already be sent.
        }
        res.end(JSON.stringify(value))
      }
      const handler = async (req, res) => {
        try {
          const remote = req && req.socket ? req.socket.remoteAddress : ''
          if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
            sendJson(res, 403, { ok: false, error: 'loopback-only' })
            return
          }
          const url = new URL(req.url || '/', 'http://agent-graph.local')
          const method = (req.method || 'GET').toUpperCase()
          if (method === 'GET' && url.pathname === '/agent-graph-api/overview') {
            const sessionId = url.searchParams.get('sessionId') || ''
            const store = storeForSession(sessionId) || latestStore()
            if (!store) {
              sendJson(res, 200, { ok: true, empty: true, project: '', counts: {}, gate: { status: 'unknown', reasons: [] }, nodes: [], edges: [], recent: [] })
              return
            }
            const overview = store.overview()
            sendJson(res, 200, { ok: true, sessionId, ...overview })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/labels/warmup') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const sessionId = payload.sessionId || ''
            const store = storeForSession(sessionId) || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const agentsSvc = ctx.get('agents', false)
            let agent = agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(String(sessionId)) : undefined
            if (!agent && agentsSvc && typeof agentsSvc.list === 'function') agent = agentsSvc.list()[0]
            if (!agent) {
              sendJson(res, 409, { ok: false, error: 'no live agent for warmup' })
              return
            }
            try {
              const activity = store.activity(12)
              const paths = new Set()
              for (const row of activity.changes) {
                paths.add(row.path)
                for (const dependent of (row.impact && row.impact.directPaths) || []) paths.add(dependent)
              }
              const wanted = [...paths].filter((rel) => store.graph.nodes[rel] && !/^claim:/.test(rel) && !readLabelsCache(store)[rel]).slice(0, 15)
              const result = await generateLabels(store, sessionId, wanted)
              sendJson(res, 200, { ok: true, generated: result.generated || 0, paths: wanted.length, labels: result.labels })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/labels/clusters') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            try {
              const result = await generateClusterLabels(store, payload.sessionId, payload.clusters)
              sendJson(res, result.ok ? 200 : 502, result)
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/labels') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            try {
              const result = await generateLabels(store, payload.sessionId, payload.paths)
              sendJson(res, result.ok ? 200 : 502, result)
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/activity') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            if (!store) {
              sendJson(res, 200, { ok: true, summary: { changedPaths: 0, affected: 0, handled: 0, pending: 0, failed: 0, attempts: 0, allHandled: true }, changes: [], timeline: [] })
              return
            }
            sendJson(res, 200, { ok: true, ...store.activity(Number(url.searchParams.get('limit')) || 12) })
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/node') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            const rel = normalizeRel(url.searchParams.get('path') || '', store)
            const node = store && rel ? store.query(rel) : null
            sendJson(res, node ? 200 : 404, node ? { ok: true, node } : { ok: false, error: 'not found' })
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/impact') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            const rel = normalizeRel(url.searchParams.get('path') || '', store)
            const result = store && rel ? store.impact(rel, Number(url.searchParams.get('depth')) || undefined) : null
            sendJson(res, result ? 200 : 404, result ? { ok: true, ...result } : { ok: false, error: 'not found' })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/reindex') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const summary = store.reindex({ actor: payload.sessionId || 'http', sessionId: payload.sessionId || '' })
            sendJson(res, 200, { ok: true, ...summary })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/verify') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const paths = (Array.isArray(payload.paths) ? payload.paths : [])
              .map((value) => normalizeRel(value, store))
              .filter(Boolean)
            sendJson(res, 200, store.verify(paths))
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/history') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            if (!store) {
              sendJson(res, 200, { ok: true, snapshots: [], current: 0 })
              return
            }
            sendJson(res, 200, { ok: true, snapshots: store.history(), current: store.lastIndexAt })
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/snapshot') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            const ts = Number(url.searchParams.get('ts')) || 0
            const snapshot = store ? store.snapshot(ts) : null
            if (!snapshot) {
              sendJson(res, 404, { ok: false, error: 'snapshot not found' })
              return
            }
            sendJson(res, 200, { ok: true, ...snapshot })
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/diff') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const from = Number(url.searchParams.get('from')) || 0
            const to = Number(url.searchParams.get('to')) || store.lastIndexAt
            sendJson(res, 200, { ok: true, ...store.diff(from, to) })
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/metrics') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            const subagents = ctx.get('subagents', false)
            const agents = ctx.get('agents', false)
            let sessions = []
            try {
              if (agents && typeof agents.list === 'function') {
                sessions = agents.list().map((agent) => String(agent.id))
              }
            } catch {
              sessions = []
            }
            sendJson(res, 200, {
              ok: true,
              providers: subagents && typeof subagents.list === 'function' ? subagents.list() : [],
              sessions,
              snapshots: store ? store.history().length : 0,
              proposals: store ? store.listProposals().length : 0,
              store: store ? { dir: store.dir, lastIndexAt: store.lastIndexAt, counts: store.counts() } : null,
              observedReads: [...observedReads.entries()].map(([key, list]) => ({ session: key, reads: list })),
              tools: debugTools,
            })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/reopen') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const paths = (Array.isArray(payload.paths) ? payload.paths : [])
              .map((value) => normalizeRel(value, store))
              .filter(Boolean)
            sendJson(res, 200, store.reopen(paths))
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/backfill') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const sources = Array.isArray(payload.sources) && payload.sources.length
              ? payload.sources
              : ['git', 'tests', 'docs', 'manifest', 'sessions']
            try {
              const base = store.backfill(sources.filter((source) => source !== 'claims'))
              if (sources.includes('sessions')) {
                try {
                  base.sessionImport = store.importSessions(30)
                } catch (error) {
                  base.sessionImport = { ok: false, error: String(error && error.message ? error.message : error) }
                }
              }
              if (sources.includes('claims')) {
                try {
                  base.claims = await extractClaims(store, payload.sessionId)
                } catch (error) {
                  base.claims = { ok: false, error: String(error && error.message ? error.message : error) }
                }
              }
              base.coverage = store.coverage()
              sendJson(res, 200, base)
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/claims/extract') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            try {
              const result = await extractClaims(store, payload.sessionId, Number(payload.limit) || 8)
              sendJson(res, result.ok ? 200 : 502, result)
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/propose/auto') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const rel = normalizeRel(payload.path || '', store)
            if (!rel) {
              sendJson(res, 400, { ok: false, error: 'path is required' })
              return
            }
            let content = ''
            try {
              content = fs.readFileSync(path.join(store.root, rel), 'utf8')
            } catch (error) {
              sendJson(res, 404, { ok: false, error: 'target not readable' })
              return
            }
            const instruction = String(payload.instruction || '').trim() || '修复该节点存在的不一致'
            const node = store.query(rel)
            const prompt = [
              '你是受控的代码/文档修改助手。你会生成一个单次 find→replace 补丁，不直接改文件。',
              `目标文件: ${rel}`,
              `节点状态: ${node ? node.state : 'unknown'}，依赖: ${node ? node.dependents.slice(0, 10).join(', ') : ''}`,
              `修改要求: ${instruction}`,
              '严格要求：find 必须是原文中逐字出现且只出现一次的片段；replace 是替换后的文本；不要改其他内容。',
              '只输出 JSON，不要解释。格式：{"find":"...","replace":"...","risk":1,"explanation":"..."}',
              'risk: 1=机械修改，2=改口径/接口，3=高风险（对外/财务）。',
              '',
              '文件内容（截断到 60000 字符）：',
              content.slice(0, 60000),
            ].join('\n')
            try {
              const answer = await askSubagent(payload.sessionId, prompt, store.root)
              if (!answer.ok) {
                sendJson(res, 502, answer)
                return
              }
              const parsed = parseJsonLoose(answer.text)
              if (!parsed || typeof parsed.find !== 'string' || typeof parsed.replace !== 'string' || !parsed.find) {
                sendJson(res, 502, { ok: false, error: 'model did not return a valid find/replace JSON', raw: answer.text.slice(0, 500) })
                return
              }
              const occurrences = content.split(parsed.find).length - 1
              if (occurrences !== 1) {
                sendJson(res, 409, { ok: false, error: `model find text must occur exactly once (found ${occurrences})`, find: parsed.find.slice(0, 200) })
                return
              }
              const created = store.createProposal({
                path: rel,
                find: parsed.find,
                replace: parsed.replace,
                instruction: parsed.explanation || instruction,
                risk: Math.max(1, Math.min(3, Number(parsed.risk) || 2)),
                author: 'llm',
              })
              sendJson(res, 200, { ok: true, ...created, model: { stopReason: answer.stopReason } })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/evidence') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            const rel = url.searchParams.get('path') || ''
            sendJson(res, 200, { ok: true, evidence: store ? (rel ? store.evidenceFor(rel, 50) : store.readEvidence(100)) : [] })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/evidence') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            sendJson(res, 200, store.recordEvidence({
              path: payload.path,
              kind: payload.kind,
              status: payload.status,
              source: payload.source,
              detail: payload.detail,
              actor: payload.sessionId || 'http',
            }))
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/autoverify') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            try {
              sendJson(res, 200, runAutoVerify(store, payload.timeoutSec))
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/claims') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            sendJson(res, 200, { ok: true, locks: store ? store.listLocks() : {} })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/claims') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            if (payload.action === 'release') {
              sendJson(res, 200, store.releaseLock(String(payload.path || ''), payload.owner || ''))
            } else {
              sendJson(res, 200, store.acquireLock(String(payload.path || ''), String(payload.owner || payload.sessionId || 'session'), (Number(payload.ttlMinutes) || 30) * 60 * 1000))
            }
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/failures') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            sendJson(res, 200, { ok: true, failures: store ? store.readFailures(50) : [] })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/version-lock') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            try {
              const result = store.createVersionLock()
              sendJson(res, 200, {
                ok: true,
                generatedAt: result.lock.generatedAt,
                files: Object.keys(result.lock.files).length,
                edges: result.lock.edges.length,
                path: result.path,
              })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
            }
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/version-lock/audit') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            sendJson(res, 200, store.auditVersionLock())
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/coverage') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const coverage = store.coverage()
            if (url.searchParams.get('format') === 'md') {
              const lines = [
                `# Agent Graph Coverage Report`,
                '',
                `- project: ${coverage.project}`,
                `- root: ${coverage.root}`,
                `- generated: ${coverage.generatedAt}`,
                '',
                '## Nodes',
                '',
                '| total | verified | legacy | stale | missing | deferred |',
                '|---|---|---|---|---|---|',
                `| ${coverage.totals.files} | ${coverage.totals.verified} | ${coverage.totals.legacy} | ${coverage.totals.stale} | ${coverage.totals.missing} | ${coverage.totals.deferred} |`,
                '',
                '## Edges by provenance',
                '',
                '| provenance | count |',
                '|---|---|',
                ...Object.entries(coverage.edges.byProvenance).map(([key, value]) => `| ${key} | ${value} |`),
                '',
                '## Confidence',
                '',
                `- high (>=0.8): ${coverage.edges.byConfidence.high}`,
                `- medium (0.5-0.8): ${coverage.edges.byConfidence.medium}`,
                `- low (<0.5): ${coverage.edges.byConfidence.low}`,
                `- average: ${coverage.edges.averageConfidence}`,
                '',
                '## Traceability',
                '',
                `- verification edges: ${coverage.traceability ? coverage.traceability.verificationEdges : 0}`,
                `- code artifacts: ${coverage.traceability ? coverage.traceability.codeArtifacts : 0}`,
                `- covered by a test edge: ${coverage.traceability ? coverage.traceability.coveredCode : 0} (${coverage.traceability ? Math.round(coverage.traceability.testedRatio * 100) : 0}%)`,
                `- orphan nodes (no edge): ${coverage.traceability ? coverage.traceability.orphans : 0}`,
                '',
                '## Review backlog',
                '',
                `- edges: ${coverage.reviewQueue.edges.length}`,
                `- nodes: ${coverage.reviewQueue.nodes.length}`,
                '',
                '## Duplicate content groups',
                '',
                ...(coverage.duplicates.length
                  ? coverage.duplicates.map((dup) => `- ${dup.hash.slice(0, 12)}: ${dup.paths.join(', ')}`)
                  : ['- none']),
                '',
              ]
              res.statusCode = 200
              res.setHeader('content-type', 'text/markdown; charset=utf-8')
              res.setHeader('cache-control', 'no-store')
              res.end(lines.join('\n'))
              return
            }
            sendJson(res, 200, { ok: true, coverage })
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/review') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            sendJson(res, 200, { ok: true, review: store.reviewQueue(40) })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/review/confirm') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const result = payload.kind === 'node'
              ? store.confirmNode(String(payload.path || ''))
              : store.confirmEdge(payload)
            sendJson(res, result.ok ? 200 : 404, result)
            return
          }
          if (method === 'GET' && url.pathname === '/agent-graph-api/proposals') {
            const store = storeForSession(url.searchParams.get('sessionId') || '') || latestStore()
            sendJson(res, 200, { ok: true, proposals: store ? store.listProposals() : [] })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/propose') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const rel = normalizeRel(payload.path || '', store)
            if (!rel) {
              sendJson(res, 400, { ok: false, error: 'path is required' })
              return
            }
            sendJson(res, 200, store.createProposal({
              path: rel,
              instruction: payload.instruction,
              find: payload.find,
              replace: payload.replace,
              risk: payload.risk,
              author: payload.author,
            }))
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/approve') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            sendJson(res, 200, store.approveProposal(String(payload.proposalId || ''), payload.approver))
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/reject') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            sendJson(res, 200, store.rejectProposal(String(payload.proposalId || ''), payload.approver))
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/apply') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const result = store.applyProposal(String(payload.proposalId || ''))
            if (!result.ok) {
              sendJson(res, 409, result)
              return
            }
            let index = null
            try {
              index = store.reindex()
            } catch {
              index = null
            }
            sendJson(res, 200, { ok: true, proposal: result.proposal, index })
            return
          }
          if (method === 'POST' && url.pathname === '/agent-graph-api/chat') {
            const body = await readBody(req)
            let payload = {}
            try {
              payload = body ? JSON.parse(body) : {}
            } catch {
              payload = {}
            }
            const store = storeForSession(payload.sessionId || '') || latestStore()
            if (!store) {
              sendJson(res, 404, { ok: false, error: 'no project' })
              return
            }
            const rel = normalizeRel(payload.path || '', store)
            const question = typeof payload.message === 'string' ? payload.message.trim() : ''
            if (!rel || !question) {
              sendJson(res, 400, { ok: false, error: 'path and message are required' })
              return
            }
            const agents = ctx.get('agents', false)
            const subagents = ctx.get('subagents', false)
            let parent =
              agents && typeof agents.get === 'function' ? agents.get(String(payload.sessionId || '')) : undefined
            if (!parent && agents && typeof agents.list === 'function') {
              parent = agents.list()[0]
            }
            if (!parent) {
              sendJson(res, 503, {
                ok: false,
                error: 'node chat needs a live Session; ask from the project Session or use the main conversation',
              })
              return
            }
            const providers = subagents && typeof subagents.list === 'function' ? subagents.list() : []
            const provider = providers.includes('spawn') ? 'spawn' : providers[0]
            if (!provider) {
              sendJson(res, 503, { ok: false, error: 'no subagent provider available' })
              return
            }
            const node = store.query(rel)
            const brief = [
              `[Node scoped chat] project=${store.meta.name} root=${store.meta.root}`,
              `node=${node.path} kind=${node.kind} state=${node.state}`,
              `dependencies (out): ${node.dependencies.slice(0, 20).join(', ') || '(none)'}`,
              `dependents (in): ${node.dependents.slice(0, 20).join(', ') || '(none)'}`,
              'You answer questions about this node and propose fixes. You are read-only: do not write files, '
                + 'do not change state. If a fix is needed, describe the exact change and the files to re-verify. '
                + 'Answer in Chinese, concisely, and cite node paths.',
            ].join('\n')
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), 120000)
            try {
              const activation = await subagents.startActivation({
                provider,
                label: 'agent-graph node chat',
                childId: crypto.randomUUID(),
                request: {
                  cwd: store.root,
                  prompt: [{ type: 'text', text: `${brief}\n\nUser question: ${question}` }],
                  parent,
                  signal: controller.signal,
                },
                signal: controller.signal,
                delivery: 'caller',
              })
              try {
                const result = await activation.result
                const answer = (result.output || [])
                  .filter((block) => block && block.type === 'text')
                  .map((block) => block.text)
                  .join('\n')
                  .trim()
                sendJson(res, 200, { ok: true, answer: answer || '(empty answer)', stopReason: result.stopReason })
              } finally {
                try {
                  await activation.dispose()
                } catch {
                  // Ignore disposal races.
                }
              }
            } catch (error) {
              sendJson(res, 502, { ok: false, error: String(error && error.message ? error.message : error) })
            } finally {
              clearTimeout(timer)
            }
            return
          }
          sendJson(res, 404, { ok: false, error: 'not-found' })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error && error.message ? error.message : error) })
        }
      }
      const disposer = webServer.register({ kind: 'prefix', path: '/agent-graph-api', handler })
      if (typeof disposer === 'function') {
        ctx.effect(() => () => {
          try {
            disposer()
          } catch {
            // Ignore double disposal.
          }
        }, 'dsh-agent-graph:http')
      }
    }
  } catch (error) {
    log.warn('http api registration failed', error && error.message ? error.message : error)
  }

  log.info('ready', { dataDir, projectsRoot })
}
// build: 2026-11-14T01:18:02.5748862+08:00
