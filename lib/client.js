/**
 * dsh-agent-graph — Web client half.
 *
 * Registers the "知变" Conversation View tab. Renders a real 3D projection of the
 * project graph on canvas (orbit, zoom, hit-test, impact highlight), with a 2D
 * fallback, history time-travel, node details, impact analysis, verify/reopen,
 * and a node-scoped read-only chat backed by the Host.
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-graph',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const React = require('react')
    const h = React.createElement
    const useState = React.useState
    const useEffect = React.useEffect
    const useRef = React.useRef
    const useCallback = React.useCallback
    const useMemo = React.useMemo

    const API = '/agent-graph-api'
    const VIEW_ID = 'agent-graph'
    const POLL_MS = 20000
    const KIND_Z = { doc: -70, config: -100, data: 70, code: 0, asset: 40, misc: 0 }

    function encode(value) {
      return encodeURIComponent(value === null || value === undefined ? '' : String(value))
    }

    function describeError(error) {
      const message = error && error.message ? String(error.message) : String(error || '')
      if (!message) return '图谱接口请求失败'
      if (/failed to fetch|networkerror|load failed|fetch failed/i.test(message)) {
        return '无法连接图谱接口：' + message
      }
      return message
    }

    function requestJson(path, options) {
      const init = {
        method: (options && options.method) || 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      }
      if (options && options.body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(options.body)
      }
      return fetch(path, init).then((response) =>
        response.text().then((text) => {
          let payload = null
          if (text) {
            try {
              payload = JSON.parse(text)
            } catch {
              payload = null
            }
          }
          if (!response.ok) {
            const detail = payload && payload.error ? `（${payload.error}）` : ''
            throw new Error('HTTP ' + response.status + detail)
          }
          if (payload === null) throw new Error('接口返回的不是 JSON')
          return payload
        }),
      )
    }

    function stateColor(state) {
      if (state === 'stale') return '#e05a5a'
      if (state === 'missing') return '#8a8f98'
      if (state === 'unverified') return '#d9a12b'
      if (state === 'legacy-unverified') return '#4f8cff'
      if (state === 'verified') return '#37a86b'
      return '#7f8c9a'
    }

    function stateLabel(state) {
      if (state === 'stale') return '过期'
      if (state === 'missing') return '缺失'
      if (state === 'unverified') return '未验证'
      if (state === 'legacy-unverified') return '待复核'
      if (state === 'verified') return '已验证'
      return String(state || '未知')
    }

    function gateColor(status) {
      if (status === 'block') return '#e05a5a'
      if (status === 'warn') return '#d9a12b'
      if (status === 'pass') return '#37a86b'
      return '#7f8c9a'
    }

    /* --------------------------------------------------- change review --- */

    function reviewTypeLabel(type) {
      if (type === 'verified') return '已验证'
      if (type === 'reopened') return '重开'
      if (type === 'applied') return '应用提案'
      if (type === 'reviewed') return '复核'
      if (type === 'added') return '新增'
      if (type === 'removed') return '删除'
      return '变更'
    }

    function reviewTypeColor(type) {
      if (type === 'verified') return '#37a86b'
      if (type === 'reopened') return '#e05a5a'
      if (type === 'applied') return '#8f6fd8'
      if (type === 'reviewed') return '#8a8f98'
      if (type === 'removed') return '#e05a5a'
      return '#4f8cff'
    }

    function ChangeReview(props) {
      const activity = props.activity || { summary: {}, steps: [], changes: [], timeline: [] }
      const labels = props.labels || {}
      const changes = activity.changes || []
      const steps = activity.steps || []
      const summary = activity.summary || {}
      const timeline = activity.timeline || []
      const selected = changes.find((row) => row.path === props.selected) || changes[0] || null
      const labelOf = (path) => (labels[path] && labels[path].task) || ''
      const stepOf = (path) => (labels[path] && labels[path].step) || ''
      const busy = props.busy
      const onSelect = props.onSelect
      const onOpenGraph = props.onOpenGraph
      const onVerifyMany = props.onVerifyMany

      if (!changes.length) {
        return h('div', { className: 'dsh-ag-review-mode' },
          h('div', { className: 'dsh-ag-review-empty' },
            h('div', { className: 'dsh-ag-review-empty-title' }, '最近没有变更记录'),
            h('div', { className: 'dsh-ag-muted' }, '修改文件、让 AI 执行任务或应用提案后，这里会出现“改了什么、影响了谁、是否处理完”。'),
            h('div', { className: 'dsh-ag-actions' },
              h('button', { type: 'button', className: 'dsh-ag-btn dsh-ag-btn-on', onClick: () => onOpenGraph('') }, '打开结构图'))))
      }

      const statusMap = new Map((selected && selected.impact && selected.impact.affectedNodes ? selected.impact.affectedNodes : []).map((node) => [node.path, node.state]))
      const direct = (selected && selected.impact && selected.impact.directPaths) || []
      const transitive = ((selected && selected.impact && selected.impact.transitivePaths) || [])
        .filter((rel) => rel !== (selected && selected.path) && !direct.includes(rel))
      const root = selected ? selected.path : ''
      const rows = Math.max(direct.length, transitive.length, 1)
      const height = Math.max(340, rows * 34 + 70)
      const yFor = (index, count) => (count <= 1 ? height / 2 : 45 + (height - 90) * (index / (count - 1)))
      const rootY = height / 2
      const nodeStatus = (rel) => statusMap.get(rel) || (rel === root ? selected.state : 'unknown')

      function box(rel, x, y, width, isRoot) {
        const state = nodeStatus(rel)
        const label = rel.split('/').pop()
        return h('g', {
          key: 'cr-' + rel,
          transform: `translate(${x},${y - 15})`,
          style: { cursor: 'pointer' },
          onClick: () => onOpenGraph(rel),
        },
          h('rect', { width, height: 30, rx: 8, fill: 'var(--dsw-alias-bg-primary, #fff)', stroke: stateColor(state), strokeWidth: isRoot ? 2 : 1.2 }),
          h('circle', { cx: 14, cy: 15, r: 5, fill: stateColor(state) }),
          h('text', { x: 26, y: 19, fontSize: 13, fill: 'currentColor' }, label.length > (isRoot ? 20 : 24) ? label.slice(0, isRoot ? 19 : 23) + '…' : label),
          h('title', null, `${rel}\n${stateLabel(state)}`))
      }

      const svgChildren = []
      // Aggregated bus from the direct column to the transitive column.
      if (direct.length && transitive.length) {
        const xs = 560
        const ys = direct.map((_, index) => yFor(index, direct.length))
        svgChildren.push(h('line', { key: 'bus', x1: xs, y1: Math.min(...ys), x2: xs, y2: Math.max(...ys), stroke: 'currentColor', opacity: 0.25 }))
        for (let index = 0; index < transitive.length; index += 1) {
          svgChildren.push(h('path', {
            key: 'bt' + index,
            d: `M ${xs} ${(Math.min(...ys) + Math.max(...ys)) / 2} C ${xs + 60} ${(Math.min(...ys) + Math.max(...ys)) / 2}, ${xs + 40} ${yFor(index, transitive.length)}, ${xs + 90} ${yFor(index, transitive.length)}`,
            fill: 'none',
            stroke: stateColor(nodeStatus(transitive[index])),
            strokeWidth: 1,
            opacity: 0.35,
          }))
        }
      }
      direct.forEach((rel, index) => {
        const y = yFor(index, direct.length)
        svgChildren.push(h('line', {
          key: 'rd' + index,
          x1: 210,
          y1: rootY,
          x2: 300,
          y2: y,
          stroke: stateColor(nodeStatus(rel)),
          strokeWidth: 1.2,
          opacity: 0.45,
        }))
        svgChildren.push(box(rel, 300, y, 210, false))
      })
      transitive.forEach((rel, index) => {
        svgChildren.push(box(rel, 650, yFor(index, transitive.length), 270, false))
      })
      svgChildren.unshift(box(root, 10, rootY, 190, true))

      const progress = selected ? selected.impact.total : 0
      const handled = selected ? selected.impact.handled : 0
      const pending = selected ? selected.impact.pending : 0
      const failed = selected ? selected.impact.failed : 0
      const pct = progress ? Math.round((handled / progress) * 100) : 100
      const pendingPaths = selected ? selected.impact.pendingPaths : []

      return h('div', { className: 'dsh-ag-review-mode' },
        h('div', { className: 'dsh-ag-review-summary' },
          summaryCard('变更文件', summary.changedPaths || 0, '#4f8cff'),
          summaryCard('受影响节点', summary.affected || 0, '#8f6fd8'),
          summaryCard('已处理', summary.handled || 0, '#37a86b'),
          summaryCard('待处理', summary.pending || 0, '#d9a12b'),
          summaryCard('失败', summary.failed || 0, '#e05a5a'),
          summaryCard('验证/重试次数', summary.attempts || 0, '#6f7b8a')),
        summary.allHandled
          ? h('div', { className: 'dsh-ag-review-banner dsh-ag-review-done' }, '关联点全部处理完毕：本次变更涉及的所有节点都已验证。')
          : h('div', { className: 'dsh-ag-review-banner dsh-ag-review-open' }, `还有 ${summary.pending + summary.failed} 个关联点未处理；点击左侧变更查看具体清单。`),
        steps.length
          ? h('div', { className: 'dsh-ag-steps-row' },
              h('span', { className: 'dsh-ag-steps-label' }, '执行步骤'),
              steps.map((step) => h('button', {
                type: 'button',
                key: 'step-' + step.index,
                className: 'dsh-ag-step' + (step.status === 'done' ? ' dsh-ag-step-done' : step.status === 'failed' ? ' dsh-ag-step-failed' : ' dsh-ag-step-open'),
                onClick: () => {
                  const path = (step.paths || []).find((candidate) => changes.some((row) => row.path === candidate))
                  if (path) onSelect(path)
                },
                title: (step.paths || []).join(', '),
              },
                h('span', { className: 'dsh-ag-step-no' }, `第 ${step.index} 步`),
                h('span', { className: 'dsh-ag-step-state' }, step.status === 'done' ? '✓ 已处理' : step.status === 'failed' ? '✕ 有失败' : '● 进行中'),
                h('span', { className: 'dsh-ag-step-meta' }, `${(step.paths || []).length} 个文件 · 待处理 ${step.pending}`))))
          : null,
        activity.changesets && activity.changesets.length
          ? h('div', { className: 'dsh-ag-steps-row' },
              h('span', { className: 'dsh-ag-steps-label' }, '变更集'),
              activity.changesets.slice(0, 8).map((entry) => h('span', {
                key: entry.id,
                className: 'dsh-ag-step' + (entry.status === 'done' ? ' dsh-ag-step-done' : entry.status === 'failed' ? ' dsh-ag-step-failed' : ' dsh-ag-step-open'),
                title: (entry.paths || []).join(', '),
              },
                h('span', { className: 'dsh-ag-step-no' }, String(entry.actor || 'system').slice(-10)),
                h('span', { className: 'dsh-ag-step-meta' }, `${(entry.paths || []).length} 文件 · 待 ${entry.pending}`))))
          : null,
          h('div', { className: 'dsh-ag-changes' },
            h('div', { className: 'dsh-ag-section-title' }, `本次变更（${changes.length}）`),
            changes.map((row) => h('button', {
              type: 'button',
              key: 'ch-' + row.path,
              className: 'dsh-ag-change-row' + (selected && selected.path === row.path ? ' dsh-ag-change-row-on' : ''),
              onClick: () => onSelect(row.path),
              title: row.path,
            },
              h('div', { className: 'dsh-ag-change-top' },
                h('i', { className: 'dsh-ag-dot', style: { background: stateColor(row.state) } }),
                h('span', { className: 'dsh-ag-change-name' }, labelOf(row.path) || row.path.split('/').pop()),
                h('span', { className: 'dsh-ag-change-time' }, row.ts ? new Date(row.ts).toLocaleTimeString() : '')),
              h('div', { className: 'dsh-ag-change-path' }, row.path),
              h('div', { className: 'dsh-ag-change-meta' },
                `${row.actor && row.actor !== 'system' ? '由 ' + String(row.actor).slice(-8) + ' · ' : ''}${row.role || ''}${row.stage ? ' · ' + row.stage : ''} · 影响 ${row.impact.total} · 待处理 ${row.impact.pending}` + (row.impact.failed ? ` · 失败 ${row.impact.failed}` : '')),
              row.attempts ? h('div', { className: 'dsh-ag-change-attempts' }, `验证/重试 ${row.attempts} 次`) : null)),
            h('button', { type: 'button', className: 'dsh-ag-btn', onClick: () => onOpenGraph('') }, '打开结构图')),
          h('div', { className: 'dsh-ag-impact-panel' },
            h('div', { className: 'dsh-ag-impact-head' },
              h('div', { className: 'dsh-ag-impact-title' }, selected ? selected.path : ''),
              h('button', { type: 'button', className: 'dsh-ag-btn', onClick: () => onOpenGraph(root) }, '在结构图中定位')),
            h('div', { className: 'dsh-ag-impact-legend' },
              h('span', null, '左：变更'), h('span', null, '中：直接影响'), h('span', null, '右：传递影响')),
            h('div', { className: 'dsh-ag-impact-scroll' },
              h('svg', { viewBox: `0 0 940 ${height}`, preserveAspectRatio: 'xMidYMid meet', className: 'dsh-ag-svg', role: 'img', 'aria-label': '变更影响图' },
                h('g', { color: 'var(--dsw-alias-text-secondary, #57606a)' }, svgChildren))),
            transitive.length > 18 ? h('div', { className: 'dsh-ag-muted' }, `仅显示前 18 个传递影响（共 ${transitive.length}）`) : null),
          h('div', { className: 'dsh-ag-review-detail' },
            h('div', { className: 'dsh-ag-section-title' }, '处理状态'),
            selected ? h('div', { className: 'dsh-ag-progress' },
              h('div', { className: 'dsh-ag-progress-bar' }, h('i', { style: { width: pct + '%' } })),
              h('div', { className: 'dsh-ag-progress-label' }, `${handled}/${progress} 已处理 · ${pct}%`)) : null,
            selected ? h('div', { className: 'dsh-ag-purpose-text' }, selected.purpose || '') : null,
            selected && labelOf(selected.path) ? h('div', { className: 'dsh-ag-zh-label' }, labelOf(selected.path)) : null,
            selected && stepOf(selected.path) ? h('div', { className: 'dsh-ag-stage' }, `阶段：${stepOf(selected.path)}`) : null,
            pendingPaths.length
              ? h('div', null,
                  h('div', { className: 'dsh-ag-section-title' }, `待处理（${pending}）`),
                  pendingPaths.map((item) => h('button', {
                    type: 'button',
                    key: 'pend-' + item.path,
                    className: 'dsh-ag-pending-row',
                    onClick: () => onOpenGraph(item.path),
                    title: item.path,
                  },
                    h('i', { className: 'dsh-ag-dot', style: { background: stateColor(item.state) } }),
                    h('span', { className: 'dsh-ag-pending-name' }, item.path.split('/').pop()),
                    h('span', { className: 'dsh-ag-pending-state' }, stateLabel(item.state)))))
              : h('div', { className: 'dsh-ag-muted' }, '没有待处理节点'),
            selected && selected.impact.failedPaths && selected.impact.failedPaths.length
              ? h('div', { className: 'dsh-ag-failed' }, `失败：${selected.impact.failedPaths.join(', ')}`)
              : null,
            selected && pendingPaths.length
              ? h('button', {
                  type: 'button',
                  className: 'dsh-ag-btn dsh-ag-btn-on',
                  disabled: busy,
                  onClick: () => onVerifyMany(pendingPaths.map((item) => item.path)),
                }, `验证全部待处理（${pendingPaths.length}）`)
              : null)),
        h('div', { className: 'dsh-ag-timeline' },
          h('div', { className: 'dsh-ag-section-title' }, '最近动作'),
          h('div', { className: 'dsh-ag-timeline-items' },
            timeline
              .filter((item) => {
                const path = String(item.path || '')
                if (!path) return true
                if (changes.some((row) => row.path === path)) return true
                return statusMap.has(path)
              })
              .slice(0, 14).map((item, index) => h('div', { className: 'dsh-ag-timeline-item', key: 'tl' + index, title: item.path || '' },
              h('i', { className: 'dsh-ag-dot', style: { background: reviewTypeColor(item.type) } }),
              h('span', { className: 'dsh-ag-timeline-type' }, reviewTypeLabel(item.type)),
              h('span', { className: 'dsh-ag-timeline-path' }, String(item.path || '').split('/').pop()),
              h('span', { className: 'dsh-ag-timeline-time' }, item.ts ? new Date(item.ts).toLocaleTimeString() : '')))))
    }

    function summaryCard(label, value, color) {
      return h('div', { className: 'dsh-ag-summary-card', key: label },
        h('div', { className: 'dsh-ag-summary-value', style: { color } }, String(value)),
        h('div', { className: 'dsh-ag-summary-label' }, label))
    }



    function clusterOf(rel) {
      if (!rel) return '(root)'
      return rel.includes('/') ? rel.split('/')[0] : '(root)'
    }

    function isProblemNode(node) {
      if (!node) return false
      if (node.state === 'legacy-unverified') return true
      return node.state !== 'verified'
    }

    function stateRank(state) {
      if (state === 'stale') return 0
      if (state === 'missing') return 1
      if (state === 'unverified') return 2
      if (state === 'legacy-unverified') return 3
      return 4
    }

    /**
     * Usable 2D graph explorer:
     * overview (directory clusters) → drill into a cluster (file grid) → select node.
     * Search, "有问题的节点" filter, breadcrumb, legend and hover details are always visible.
     */
    function Graph2D(props) {
      const nodes = props.nodes || []
      const edges = props.edges || []
      const selected = props.selected
      const impactSet = props.impactSet
      const onSelect = props.onSelect
      const labels = props.labels || {}
      const clusterLabels = props.clusterLabels || {}
      const onRequestLabels = props.onRequestLabels || (() => {})
      const onDescribeCluster = props.onDescribeCluster || (() => {})
      const onDescribeClusters = props.onDescribeClusters || (() => {})
      const [query, setQuery] = useState('')
      const [problemOnly, setProblemOnly] = useState(false)
      const [cluster, setCluster] = useState('')
      const [page, setPage] = useState(0)
      const [focus, setFocus] = useState(false)
      const [hover, setHover] = useState('')

      const nodesByRel = useMemo(() => {
        const map = new Map()
        for (const node of nodes) map.set(node.rel, node)
        return map
      }, [nodes])

      const clusters = useMemo(() => {
        const map = new Map()
        for (const node of nodes) {
          const key = clusterOf(node.rel)
          if (!map.has(key)) map.set(key, { name: key, nodes: [] })
          map.get(key).nodes.push(node)
        }
        return [...map.values()].map((entry) => {
          const counts = { verified: 0, unverified: 0, stale: 0, missing: 0, legacy: 0 }
          for (const node of entry.nodes) {
            if (node.state === 'legacy-unverified') counts.legacy += 1
            else if (counts[node.state] !== undefined) counts[node.state] += 1
          }
          return { ...entry, counts, problems: entry.nodes.filter(isProblemNode).length }
        }).sort((a, b) => b.nodes.length - a.nodes.length)
      }, [nodes])

      const clusterByName = useMemo(() => {
        const map = new Map()
        for (const entry of clusters) map.set(entry.name, entry)
        return map
      }, [clusters])

      const problemCount = useMemo(() => nodes.filter(isProblemNode).length, [nodes])

      useEffect(() => {
        if (selected && !cluster) {
          const key = clusterOf(selected)
          if (clusterByName.has(key)) setCluster(key)
        }
      }, [selected, cluster, clusterByName])

      const matched = useMemo(() => {
        const needle = query.trim().toLowerCase()
        if (!needle) return []
        return nodes
          .filter((node) => node.rel.toLowerCase().includes(needle))
          .slice(0, 80)
      }, [nodes, query])

      const problemNodes = useMemo(() => {
        const list = nodes.filter(isProblemNode)
        list.sort((a, b) => stateRank(a.state) - stateRank(b.state) || a.rel.localeCompare(b.rel))
        return list
      }, [nodes])

      function selectNode(rel) {
        onSelect(rel)
        const key = clusterOf(rel)
        if (key !== cluster) {
          setCluster(key)
          setPage(0)
        }
      }

      const clusterEdges = useMemo(() => {
        const weights = new Map()
        for (const edge of edges) {
          const a = clusterOf(edge.from)
          const b = clusterOf(edge.to)
          if (!a || !b || a === b) continue
          const key = [a, b].sort().join('\u0000')
          weights.set(key, (weights.get(key) || 0) + 1)
        }
        return [...weights.entries()]
          .map(([key, weight]) => {
            const [a, b] = key.split('\u0000')
            return { a, b, weight }
          })
          .filter((edge) => clusterByName.has(edge.a) && clusterByName.has(edge.b))
          .sort((a, b) => b.weight - a.weight)
          .slice(0, 70)
      }, [edges, clusterByName])

      const selectedNode = selected ? nodesByRel.get(selected) : null

      const focusModel = useMemo(() => {
        if (!focus || !selected || !nodesByRel.has(selected)) return null
        const neighbors = new Set()
        for (const edge of edges) {
          if (edge.from === selected) neighbors.add(edge.to)
          if (edge.to === selected) neighbors.add(edge.from)
        }
        const list = [selected, ...[...neighbors].filter((rel) => nodesByRel.has(rel)).slice(0, 42)]
        const positions = new Map()
        const centerX = 500
        const centerY = 300
        positions.set(selected, { x: centerX, y: centerY, center: true })
        const others = list.slice(1)
        others.forEach((rel, index) => {
          const angle = (Math.PI * 2 * index) / Math.max(1, others.length) - Math.PI / 2
          const radius = 190 + (index % 3) * 34
          positions.set(rel, { x: centerX + Math.cos(angle) * radius, y: centerY + Math.sin(angle) * radius, center: false })
        })
        return { list, positions }
      }, [focus, selected, edges, nodesByRel])

      const drill = useMemo(() => {        const entry = clusterByName.get(cluster)
        if (!entry) return null
        let list = entry.nodes
        if (problemOnly) list = list.filter(isProblemNode)
        list = list.slice().sort((a, b) => stateRank(a.state) - stateRank(b.state) || a.rel.localeCompare(b.rel))
        const pageSize = 96
        const totalPages = Math.max(1, Math.ceil(list.length / pageSize))
        const safePage = Math.min(page, totalPages - 1)
        const pageNodes = list.slice(safePage * pageSize, safePage * pageSize + pageSize)
        const columns = 8
        const cellW = 118
        const cellH = 78
        const positions = new Map()
        pageNodes.forEach((node, index) => {
          const col = index % columns
          const row = Math.floor(index / columns)
          positions.set(node.rel, { x: 56 + col * cellW, y: 48 + row * cellH })
        })
        return { entry, list, pageNodes, totalPages, safePage, positions, width: 1000, height: 72 + Math.ceil(pageNodes.length / columns) * cellH }
      }, [cluster, clusterByName, problemOnly, page])

      useEffect(() => {
        if (!drill) return
        onRequestLabels(drill.list.slice(0, 15).map((node) => node.rel))
        onDescribeCluster(drill.entry.name, drill.list.slice(0, 8).map((node) => node.rel))
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [drill ? drill.entry.name : ''])
      useEffect(() => {
        if (!clusters.length) return
        onDescribeClusters(clusters.map((entry) => ({
          name: entry.name,
          count: entry.nodes.length,
          samples: entry.nodes.slice(0, 8).map((node) => node.rel),
        })))
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [clusters.length])

      const overview = useMemo(() => {
        const width = 1000
        const height = 640
        const columns = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(clusters.length))))
        const rows = Math.max(1, Math.ceil(clusters.length / columns))
        const cellW = width / columns
        const cellH = height / rows
        const positions = new Map()
        clusters.forEach((entry, index) => {
          const col = index % columns
          const row = Math.floor(index / columns)
          const radius = Math.max(24, Math.min(46, 16 + Math.sqrt(entry.nodes.length) * 2.2))
          positions.set(entry.name, {
            x: cellW * col + cellW / 2,
            y: cellH * row + cellH / 2,
            radius,
          })
        })
        return { width, height, positions }
      }, [clusters])

      function renderOverview() {
        const items = []
        for (const edge of clusterEdges) {
          const a = overview.positions.get(edge.a)
          const b = overview.positions.get(edge.b)
          if (!a || !b) continue
          items.push(h('line', {
            key: 'ce' + edge.a + edge.b,
            x1: a.x,
            y1: a.y,
            x2: b.x,
            y2: b.y,
            stroke: 'currentColor',
            strokeWidth: Math.min(4, 0.6 + Math.log2(edge.weight + 1)),
            opacity: 0.12,
          }))
        }
        for (const entry of clusters) {
          const position = overview.positions.get(entry.name)
          if (!position) continue
          const dominant = entry.counts.stale ? 'stale' : entry.counts.unverified || entry.counts.legacy ? 'unverified' : 'verified'
          const active = selected && clusterOf(selected) === entry.name
          items.push(h('g', {
            key: 'c' + entry.name,
            transform: `translate(${position.x},${position.y})`,
            style: { cursor: 'pointer' },
            onClick: () => { setCluster(entry.name); setPage(0); setQuery('') },
          },
            h('circle', { r: position.radius, fill: stateColor(dominant), opacity: active ? 0.9 : 0.75, stroke: active ? 'var(--dsw-alias-text-primary, #1f2328)' : 'transparent', strokeWidth: active ? 2 : 0 }),
            h('text', { textAnchor: 'middle', dy: 6, fontSize: Math.max(18, Math.min(24, position.radius * 0.55)), fill: '#fff', fontWeight: 600 }, String(entry.nodes.length)),
            h('text', { textAnchor: 'middle', y: position.radius + 26, fontSize: 18, fill: 'currentColor', fontWeight: 600 }, entry.name.length > 18 ? entry.name.slice(0, 17) + '…' : entry.name),
            h('text', { textAnchor: 'middle', y: position.radius + 45, fontSize: 13, opacity: 0.65 }, entry.problems ? `${entry.problems} 个待处理` : '全部已验证'),
            h('title', null, `${entry.name}\n${entry.nodes.length} 个节点 · ${entry.problems} 个待处理\n点击进入`),
          ))
        }
        return h('svg', {
          viewBox: `0 0 ${overview.width} ${overview.height}`,
          preserveAspectRatio: 'xMidYMid meet',
          className: 'dsh-ag-svg',
          role: 'img',
          'aria-label': '项目目录簇总览',
        }, h('g', { color: 'var(--dsw-alias-text-secondary, #57606a)' }, items))
      }

      function renderDrill() {
        if (!drill) return null
        return h('div', { className: 'dsh-ag-grid' },
          drill.pageNodes.map((node) => {
            const isSelected = node.rel === selected
            const inImpact = impactSet && impactSet.has(node.rel)
            const dim = impactSet && impactSet.size > 0 && !inImpact
            const parts = node.rel.split('/')
            const name = parts[parts.length - 1]
            const folder = parts.slice(0, -1).join('/') || '(root)'
            return h('button', {
              type: 'button',
              key: 'd' + node.rel,
              className: 'dsh-ag-card' + (isSelected ? ' dsh-ag-card-on' : '') + (inImpact ? ' dsh-ag-card-impact' : ''),
              style: { opacity: dim ? 0.4 : 1 },
              onClick: () => onSelect(node.rel),
              onMouseEnter: () => setHover(node.rel),
              onMouseLeave: () => setHover(''),
            },
              h('div', { className: 'dsh-ag-card-top' },
                h('i', { className: 'dsh-ag-dot', style: { background: stateColor(node.state) } }),
                h('span', { className: 'dsh-ag-card-name' }, (labels[node.rel] && labels[node.rel].task) || name)),
              h('div', { className: 'dsh-ag-card-meta' },
                `${node.role || node.kind || '文件'}${node.stage ? ' · ' + node.stage : ''} · ${stateLabel(node.state)}`),
              h('div', { className: 'dsh-ag-card-purpose' }, labels[node.rel] && labels[node.rel].task ? name : (node.purpose || folder)),
              h('div', { className: 'dsh-ag-card-path' }, node.rel),
            )
          }))
      }

      function renderFocus() {
        if (!focusModel) return null
        const { list, positions } = focusModel
        const lines = []
        for (const edge of edges) {
          if (!positions.has(edge.from) || !positions.has(edge.to)) continue
          const from = positions.get(edge.from)
          const to = positions.get(edge.to)
          lines.push(h('line', { key: 'fe' + edge.from + edge.to, x1: from.x, y1: from.y, x2: to.x, y2: to.y, stroke: '#e08b3a', strokeWidth: 1, opacity: 0.35 }))
        }
        const items = list.map((rel) => {
          const node = nodesByRel.get(rel)
          if (!node) return null
          const position = positions.get(rel)
          const isSelected = rel === selected
          const label = rel.split('/').pop()
          return h('g', { key: 'f' + rel, transform: `translate(${position.x},${position.y})`, style: { cursor: 'pointer' }, onClick: () => onSelect(rel) },
            h('circle', { r: isSelected ? 20 : 12, fill: stateColor(node.state), stroke: isSelected ? '#e08b3a' : 'transparent', strokeWidth: 2 }),
            h('text', { y: isSelected ? 34 : 26, textAnchor: 'middle', fontSize: 11, fill: 'currentColor' }, label.length > 18 ? label.slice(0, 17) + '…' : label),
            h('title', null, `${rel}\n${stateLabel(node.state)}`),
          )
        }).filter(Boolean)
        return h('svg', { viewBox: '0 0 1000 600', preserveAspectRatio: 'xMidYMid meet', className: 'dsh-ag-svg', role: 'img', 'aria-label': '选中节点的关系聚焦' },
          h('g', null, lines), h('g', null, items))
      }

      const sideList = query.trim() ? matched : (problemOnly ? problemNodes.slice(0, 80) : (cluster ? (drill ? drill.list.slice(0, 80) : []) : []))
      const hoverNode = hover ? nodesByRel.get(hover) : null

      return h('div', { className: 'dsh-ag-explorer' },
        h('div', { className: 'dsh-ag-guide' }, '① 左侧选目录簇 ② 点文件 ③ 右侧看状态/依赖/影响/对话；"有问题的节点"只看需要处理的。'),
        h('div', { className: 'dsh-ag-explorer-body' },
          h('div', { className: 'dsh-ag-explorer-side' },
            h('input', {
              className: 'dsh-ag-search',
              placeholder: '搜索文件、claim 或目录…',
              value: query,
              onChange: (event) => { setQuery(event.target.value); setPage(0) },
            }),
            h('div', { className: 'dsh-ag-filter-row' },
              h('button', { type: 'button', className: 'dsh-ag-btn' + (!problemOnly ? ' dsh-ag-btn-on' : ''), onClick: () => { setProblemOnly(false); setPage(0) } }, `全部 ${nodes.length}`),
              h('button', { type: 'button', className: 'dsh-ag-btn' + (problemOnly ? ' dsh-ag-btn-on' : ''), onClick: () => { setProblemOnly(true); setPage(0) } }, `有问题 ${problemCount}`)),
            h('div', { className: 'dsh-ag-side-title' }, query.trim() ? `搜索到 ${matched.length} 个` : '目录簇'),
            h('div', { className: 'dsh-ag-cluster-list' },
              query.trim()
                ? sideList.map((node) => h('button', {
                    type: 'button',
                    key: 's' + node.rel,
                    className: 'dsh-ag-node-row' + (selected === node.rel ? ' dsh-ag-node-row-on' : ''),
                    onClick: () => selectNode(node.rel),
                    title: node.rel,
                  },
                    h('i', { className: 'dsh-ag-dot', style: { background: stateColor(node.state) } }),
                    h('span', { className: 'dsh-ag-node-row-name' }, node.rel.split('/').pop()),
                    h('span', { className: 'dsh-ag-node-row-state' }, stateLabel(node.state))))
                : clusters.map((entry) => h('button', {
                    type: 'button',
                    key: 'c' + entry.name,
                    className: 'dsh-ag-cluster-row' + (cluster === entry.name ? ' dsh-ag-cluster-row-on' : ''),
                    onClick: () => { setCluster(entry.name); setPage(0); setQuery('') },
                  },
                    h('i', { className: 'dsh-ag-dot', style: { background: stateColor(entry.counts.stale ? 'stale' : entry.counts.unverified || entry.counts.legacy ? 'unverified' : 'verified') } }),
                    h('span', { className: 'dsh-ag-cluster-name' }, entry.name),
                    h('span', { className: 'dsh-ag-cluster-count' }, entry.nodes.length),
                    entry.problems ? h('span', { className: 'dsh-ag-cluster-warn' }, entry.problems) : null,
                    clusterLabels[entry.name] ? h('div', { className: 'dsh-ag-cluster-desc' }, clusterLabels[entry.name].description) : null)))),
          h('div', { className: 'dsh-ag-explorer-canvas' },
            h('div', { className: 'dsh-ag-crumb' },
              h('button', { type: 'button', className: 'dsh-ag-btn', onClick: () => { setCluster(''); setPage(0); setFocus(false) } }, '全部项目'),
              cluster ? h('span', { className: 'dsh-ag-crumb-sep' }, '/') : null,
              cluster ? h('span', { className: 'dsh-ag-crumb-current' }, cluster) : null,
              cluster && clusterLabels[cluster] ? h('span', { className: 'dsh-ag-crumb-desc' }, clusterLabels[cluster].description) : null,
              h('span', { className: 'dsh-ag-crumb-spacer' }),
              h('button', { type: 'button', className: 'dsh-ag-btn' + (focus ? ' dsh-ag-btn-on' : ''), disabled: !selected, onClick: () => setFocus((value) => !value) }, focus ? '退出聚焦' : '聚焦关系')),
            h('div', { className: 'dsh-ag-legend' },
              ['verified', 'unverified', 'legacy-unverified', 'stale', 'missing'].map((state) =>
                h('span', { key: state, className: 'dsh-ag-legend-item' },
                  h('i', { style: { background: stateColor(state) } }),
                  stateLabel(state))),
              h('span', { className: 'dsh-ag-legend-item dsh-ag-legend-hint' }, '连线 = 依赖（越粗越多）')),
            h('div', { className: 'dsh-ag-canvas-scroll' }, renderFocus() || (cluster ? renderDrill() : renderOverview())),
            drill && !focus
              ? h('div', { className: 'dsh-ag-pager' },
                  h('button', { type: 'button', className: 'dsh-ag-btn', disabled: drill.safePage <= 0, onClick: () => setPage(drill.safePage - 1) }, '上一页'),
                  h('span', null, `${drill.safePage + 1} / ${drill.totalPages} · ${drill.list.length} 个`),
                  h('button', { type: 'button', className: 'dsh-ag-btn', disabled: drill.safePage >= drill.totalPages - 1, onClick: () => setPage(drill.safePage + 1) }, '下一页'))
              : null,
            hoverNode
              ? h('div', { className: 'dsh-ag-hover' }, `${hoverNode.rel} · ${stateLabel(hoverNode.state)}`)
              : null),
        ),
      )
    }

    /* ---------------------------------------------------------------- 3D --- */

    function layout3d(nodes) {
      const groups = new Map()
      for (const node of nodes) {
        const dir = node.dir || '(root)'
        if (!groups.has(dir)) groups.set(dir, [])
        groups.get(dir).push(node)
      }
      const columns = [...groups.keys()].sort()
      const positions = new Map()
      const colW = 165
      const rowH = 22
      columns.forEach((dir, col) => {
        const list = groups.get(dir).slice().sort((a, b) => a.rel.localeCompare(b.rel))
        list.forEach((node, row) => {
          positions.set(node.id, {
            x: (col - (columns.length - 1) / 2) * colW,
            y: (row - (list.length - 1) / 2) * rowH,
            z: KIND_Z[node.kind] !== undefined ? KIND_Z[node.kind] : 0,
          })
        })
      })
      return positions
    }

    function Graph3D(props) {
      const nodes = props.nodes || []
      const edges = props.edges || []
      const selected = props.selected
      const impactSet = props.impactSet
      const onSelect = props.onSelect
      const canvasRef = useRef(null)
      const projectedRef = useRef([])
      const dragRef = useRef(null)
      const [yaw, setYaw] = useState(0.7)
      const [pitch, setPitch] = useState(0.32)
      const [zoom, setZoom] = useState(1)
      const positions = useMemo(() => layout3d(nodes), [nodes])

      const project = useCallback(
        (point, width, height) => {
          const cy = Math.cos(yaw)
          const sy = Math.sin(yaw)
          const cp = Math.cos(pitch)
          const sp = Math.sin(pitch)
          const x1 = point.x * cy - point.z * sy
          const z1 = point.x * sy + point.z * cy
          const y1 = point.y * cp - z1 * sp
          const z2 = point.y * sp + z1 * cp
          const scale = (620 / (620 + z2)) * zoom
          return { sx: width / 2 + x1 * scale, sy: height / 2 + y1 * scale, depth: z2, scale }
        },
        [yaw, pitch, zoom],
      )

      useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        const width = canvas.width
        const height = canvas.height
        ctx.clearRect(0, 0, width, height)
        const projected = new Map()
        for (const node of nodes) {
          const point = positions.get(node.id)
          if (!point) continue
          projected.set(node.id, project(point, width, height))
        }
        projectedRef.current = projected
        const dimAll = impactSet && impactSet.size > 0
        // Edges first, far to near.
        const edgeRows = []
        for (const edge of edges) {
          const from = projected.get(edge.from)
          const to = projected.get(edge.to)
          if (!from || !to) continue
          edgeRows.push({ edge, from, to, depth: (from.depth + to.depth) / 2 })
        }
        edgeRows.sort((a, b) => b.depth - a.depth)
        for (const row of edgeRows) {
          const active = dimAll && impactSet.has(row.edge.from) && impactSet.has(row.edge.to)
          ctx.beginPath()
          ctx.moveTo(row.from.sx, row.from.sy)
          ctx.lineTo(row.to.sx, row.to.sy)
          ctx.strokeStyle = active ? 'rgba(224,139,58,0.55)' : 'rgba(130,150,170,0.16)'
          ctx.lineWidth = active ? 1.6 : 0.8
          ctx.stroke()
        }
        // Nodes, far to near.
        const nodeRows = []
        for (const node of nodes) {
          const p = projected.get(node.id)
          if (!p) continue
          nodeRows.push({ node, p })
        }
        nodeRows.sort((a, b) => b.p.depth - a.p.depth)
        for (const row of nodeRows) {
          const node = row.node
          const p = row.p
          const isSelected = selected === node.rel
          const inImpact = impactSet && impactSet.has(node.rel)
          const dim = dimAll && !inImpact
          const radius = Math.max(2, Math.min(9, 4.4 * p.scale))
          if (inImpact || isSelected) {
            ctx.beginPath()
            ctx.arc(p.sx, p.sy, radius + 3.5, 0, Math.PI * 2)
            ctx.strokeStyle = inImpact ? 'rgba(224,139,58,0.85)' : 'rgba(120,200,255,0.9)'
            ctx.lineWidth = 1.4
            ctx.stroke()
          }
          ctx.beginPath()
          ctx.arc(p.sx, p.sy, radius, 0, Math.PI * 2)
          ctx.fillStyle = stateColor(node.state)
          ctx.globalAlpha = dim ? 0.22 : 1
          ctx.fill()
          ctx.globalAlpha = 1
          if (isSelected || (inImpact && impactSet.size <= 60)) {
            ctx.font = '10px ui-monospace, Consolas, monospace'
            ctx.fillStyle = 'rgba(220,235,245,0.9)'
            ctx.fillText(node.rel.split('/').pop(), p.sx + radius + 4, p.sy + 3)
          }
        }
      }, [nodes, edges, selected, impactSet, positions, project, yaw, pitch, zoom])

      function hitTest(x, y) {
        let best = null
        let bestDist = 12
        for (const [rel, p] of projectedRef.current) {
          const dist = Math.hypot(p.sx - x, p.sy - y)
          if (dist < bestDist) {
            best = rel
            bestDist = dist
          }
        }
        return best
      }

      function onPointerDown(event) {
        dragRef.current = { x: event.clientX, y: event.clientY, yaw, pitch, moved: false }
        event.currentTarget.setPointerCapture && event.currentTarget.setPointerCapture(event.pointerId)
      }
      function onPointerMove(event) {
        const drag = dragRef.current
        if (!drag) return
        const dx = event.clientX - drag.x
        const dy = event.clientY - drag.y
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true
        setYaw(drag.yaw + dx * 0.008)
        setPitch(Math.max(-1.2, Math.min(1.2, drag.pitch + dy * 0.006)))
      }
      function onPointerUp(event) {
        const drag = dragRef.current
        dragRef.current = null
        if (drag && !drag.moved) {
          const rect = event.currentTarget.getBoundingClientRect()
          const x = ((event.clientX - rect.left) / rect.width) * event.currentTarget.width
          const y = ((event.clientY - rect.top) / rect.height) * event.currentTarget.height
          const rel = hitTest(x, y)
          if (rel) onSelect(rel)
        }
      }
      function onWheel(event) {
        event.preventDefault()
        setZoom((value) => Math.max(0.35, Math.min(3, value - event.deltaY * 0.0012)))
      }
      function resetView() {
        setYaw(0.7)
        setPitch(0.32)
        setZoom(1)
      }

      return h(
        'div',
        { className: 'dsh-ag-3d' },
        h('canvas', {
          ref: canvasRef,
          width: 1000,
          height: 600,
          className: 'dsh-ag-3d-canvas',
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerLeave: () => { dragRef.current = null },
          onWheel,
          'aria-label': '知变三维项目依赖图',
        }),
        h(
          'div',
          { className: 'dsh-ag-3d-hud' },
          h('span', null, '拖拽旋转 · 滚轮缩放 · 点击节点'),
          h('button', { type: 'button', className: 'dsh-ag-btn', onClick: resetView }, '复位'),
        ),
        h(
          'div',
          { className: 'dsh-ag-legend' },
          ['verified', 'unverified', 'stale', 'missing'].map((state) =>
            h('span', { key: state, className: 'dsh-ag-legend-item' },
              h('i', { style: { background: stateColor(state), display: 'inline-block', width: 8, height: 8, borderRadius: 4, marginRight: 4 } }),
              stateLabel(state)),
          ),
        ),
      )
    }

    /* ------------------------------------------------------------- hooks --- */

    function useOverview(sessionId) {
      const [state, setState] = useState({ loading: true, error: '', data: null })
      const [revision, setRevision] = useState(0)
      const reload = useCallback(() => setRevision((value) => value + 1), [])
      useEffect(() => {
        let cancelled = false
        setState((previous) => (previous.data ? { ...previous, loading: true, error: '' } : { loading: true, error: '', data: null }))
        let path = API + '/overview'
        if (sessionId) path += '?sessionId=' + encode(sessionId)
        requestJson(path).then(
          (payload) => {
            if (cancelled) return
            if (!payload || payload.ok !== true) {
              setState({ loading: false, error: '图谱接口返回 ok=false', data: null })
              return
            }
            setState({ loading: false, error: '', data: payload })
          },
          (error) => {
            if (cancelled) return
            setState({ loading: false, error: describeError(error), data: null })
          },
        )
        return () => {
          cancelled = true
        }
      }, [sessionId, revision])
      useEffect(() => {
        const timer = setInterval(reload, POLL_MS)
        return () => clearInterval(timer)
      }, [reload])
      return { state, reload }
    }

    function useHistory(sessionId) {
      const [snapshots, setSnapshots] = useState([])
      const [current, setCurrent] = useState(0)
      useEffect(() => {
        let cancelled = false
        requestJson(API + '/history' + (sessionId ? '?sessionId=' + encode(sessionId) : '')).then(
          (payload) => {
            if (cancelled || !payload || payload.ok !== true) return
            setSnapshots(Array.isArray(payload.snapshots) ? payload.snapshots : [])
            setCurrent(Number(payload.current) || 0)
          },
          () => {},
        )
        return () => { cancelled = true }
      }, [sessionId])
      return { snapshots, current }
    }

    function useSnapshot(sessionId, ts) {
      const [state, setState] = useState({ loading: false, error: '', data: null, diff: null })
      useEffect(() => {
        if (!ts) {
          setState({ loading: false, error: '', data: null, diff: null })
          return undefined
        }
        let cancelled = false
        setState({ loading: true, error: '', data: null, diff: null })
        const query = (sessionId ? '&sessionId=' + encode(sessionId) : '')
        requestJson(API + '/snapshot?ts=' + encode(ts) + query).then(
          (payload) => {
            if (cancelled || !payload || payload.ok !== true) return
            const from = payload.current ? ts : 0
            requestJson(API + '/diff?from=0&to=' + encode(ts) + query).then(
              (diff) => {
                if (cancelled) return
                setState({ loading: false, error: '', data: payload, diff: diff && diff.ok ? diff : null })
              },
              () => {
                if (cancelled) return
                setState({ loading: false, error: '', data: payload, diff: null })
              },
            )
          },
          (error) => {
            if (!cancelled) setState({ loading: false, error: describeError(error), data: null, diff: null })
          },
        )
        return () => { cancelled = true }
      }, [sessionId, ts])
      return state
    }

    /* ------------------------------------------------------------ panels --- */

    function chip(label, value, color) {
      return h(
        'span',
        { className: 'dsh-ag-chip', key: 'chip-' + label },
        h('span', { className: 'dsh-ag-chip-label' }, label),
        h('span', { className: 'dsh-ag-chip-value', style: color ? { color } : undefined }, value),
      )
    }

    function NodeChat(props) {
      const node = props.node
      const messages = props.messages || []
      const busy = props.busy
      const error = props.error
      const onSend = props.onSend
      const inputPair = useState('')
      const input = inputPair[0]
      const setInput = inputPair[1]
      if (!node) return null
      return h(
        'div',
        { className: 'dsh-ag-chat' },
        h('div', { className: 'dsh-ag-section-title' }, '节点对话（只读建议）'),
        messages.length
          ? h(
              'div',
              { className: 'dsh-ag-chat-log' },
              messages.map((message, index) =>
                h('div', { key: 'm' + index, className: message.role === 'user' ? 'dsh-ag-chat-user' : 'dsh-ag-chat-bot' },
                  message.text),
              ),
            )
          : h('div', { className: 'dsh-ag-muted' }, '问这个节点：为什么失效、谁依赖它、怎么改、需要重验什么。'),
        error ? h('div', { className: 'dsh-ag-chat-error' }, error) : null,
        h(
          'div',
          { className: 'dsh-ag-chat-input' },
          h('textarea', {
            rows: 2,
            value: input,
            placeholder: '例如：这个文件为什么是 stale？我应该改哪里、还要重验什么？',
            onChange: (event) => setInput(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault()
                if (input.trim() && !busy) {
                  onSend(input.trim())
                  setInput('')
                }
              }
            },
          }),
          h('button', {
            type: 'button',
            className: 'dsh-ag-btn',
            disabled: busy || !input.trim(),
            onClick: () => {
              onSend(input.trim())
              setInput('')
            },
          }, busy ? '思考中…' : '发送'),
        ),
      )
    }

    function Proposals(props) {
      const node = props.node
      const items = props.items || []
      const busy = props.busy
      const onCreate = props.onCreate
      const onApprove = props.onApprove
      const onApply = props.onApply
      const findPair = useState('')
      const find = findPair[0]
      const setFind = findPair[1]
      const replacePair = useState('')
      const replace = replacePair[0]
      const setReplace = replacePair[1]
      const notePair = useState('')
      const note = notePair[0]
      const setNote = notePair[1]
      const [autoBusy, setAutoBusy] = useState(false)
      const onAuto = props.onAuto
      if (!node) return null
      return h(
        'div',
        { className: 'dsh-ag-proposals' },
        h('div', { className: 'dsh-ag-section-title' }, '受控提案（find/replace，需批准后应用）'),
        items.length
          ? h('div', { className: 'dsh-ag-proposal-list' }, items.map((item) =>
              h('div', { key: item.id, className: 'dsh-ag-proposal' },
                h('div', { className: 'dsh-ag-proposal-head' },
                  h('span', { className: 'dsh-ag-proposal-status' }, item.status),
                  h('span', { className: 'dsh-ag-proposal-risk' }, `risk ${item.risk ?? 1}`)),
                h('div', { className: 'dsh-ag-proposal-note' }, item.instruction || '(no note)'),
                h('div', { className: 'dsh-ag-proposal-diff' },
                  h('span', { className: 'dsh-ag-proposal-old' }, item.find ? item.find.slice(0, 120) : ''),
                  h('span', null, ' → '),
                  h('span', { className: 'dsh-ag-proposal-new' }, item.replace ? item.replace.slice(0, 120) : '')),
                h('div', { className: 'dsh-ag-actions' },
                  item.status === 'pending'
                    ? h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: () => onApprove(item.id) }, '批准')
                    : null,
                  item.status === 'pending' || item.status === 'approved'
                    ? h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: () => onApply(item.id) }, '应用')
                    : null))))
          : h('div', { className: 'dsh-ag-muted' }, '暂无提案'),
        h('div', { className: 'dsh-ag-proposal-form' },
          h('input', { placeholder: '查找文本（必须唯一）', value: find, onChange: (e) => setFind(e.target.value) }),
          h('input', { placeholder: '替换为', value: replace, onChange: (e) => setReplace(e.target.value) }),
          h('input', { placeholder: '说明（可选）', value: note, onChange: (e) => setNote(e.target.value) }),
          h('button', {
            type: 'button',
            className: 'dsh-ag-btn',
            disabled: busy,
            onClick: () => {
              onCreate({ path: node.rel, find, replace, instruction: note, risk: 2 })
              setFind('')
              setReplace('')
              setNote('')
            },
          }, '提交提案'),
          h('button', {
            type: 'button',
            className: 'dsh-ag-btn',
            disabled: busy || !onAuto || autoBusy,
            onClick: () => {
              setAutoBusy(true)
              Promise.resolve(onAuto(node.rel, note)).then(
                () => setAutoBusy(false),
                () => setAutoBusy(false),
              )
            },
          }, autoBusy ? 'AI 生成中…' : 'AI 生成')),
      )
    }

    function NodeDetails(props) {
      const node = props.node
      const edges = props.edges || []
      const impact = props.impact
      const busy = props.busy
      const onImpact = props.onImpact
      const onVerify = props.onVerify
      const onReopen = props.onReopen
      const chat = props.chat || { messages: [], busy: false, error: '' }
      const onChat = props.onChat
      const onSelect = props.onSelect || (() => {})
      const label = props.label || null
      const proposals = props.proposals || []
      const onCreateProposal = props.onCreateProposal
      const onApproveProposal = props.onApproveProposal
      const onApplyProposal = props.onApplyProposal
      if (!node) {
        return h('div', { className: 'dsh-ag-details dsh-ag-details-empty' },
          h('div', { className: 'dsh-ag-section-title' }, '从这里开始'),
          h('ol', { className: 'dsh-ag-steps' },
            h('li', null, '左侧点一个目录簇，例如 agent-graph-plugin'),
            h('li', null, '中间点一张文件卡片'),
            h('li', null, '这里显示状态、依赖/被依赖，以及「影响分析 / 验证 / 重开 / 节点对话」')),
          h('div', { className: 'dsh-ag-muted' }, '不知道该看哪个？点上方「复核」只看待处理节点，或在左侧搜索文件名。'))
      }
      const dependencies = edges.filter((edge) => edge.from === node.rel).map((edge) => edge.to)
      const dependents = edges.filter((edge) => edge.to === node.rel).map((edge) => edge.from)
      const upstream = node.upstream && node.upstream.length
        ? node.upstream
        : dependencies.map((rel) => ({ path: rel, depth: 1 }))
      const downstream = node.downstream && node.downstream.length
        ? node.downstream
        : dependents.map((rel) => ({ path: rel, depth: 1 }))
      const flowChip = (item) => h('button', {
        type: 'button',
        key: 'flow-' + item.path,
        className: 'dsh-ag-flow-chip',
        title: item.purpose || item.path,
        onClick: () => onSelect(item.path),
      }, (item.path.split('/').pop() || item.path) + (item.depth > 1 ? ' +' + (item.depth - 1) : ''))
      return h(
        'div',
        { className: 'dsh-ag-details' },
        h('div', { className: 'dsh-ag-details-path', title: node.rel }, node.rel),
        h('div', { className: 'dsh-ag-details-meta' },
          h('span', { className: 'dsh-ag-state', style: { color: stateColor(node.state) } }, stateLabel(node.state)),
          h('span', null, ' · ' + (node.kind || 'file'))),
        h('div', { className: 'dsh-ag-purpose' },
          h('div', { className: 'dsh-ag-purpose-head' },
            h('span', { className: 'dsh-ag-role' }, node.role || '文件'),
            node.stage ? h('span', { className: 'dsh-ag-stage' }, node.stage) : null),
          label && label.task ? h('div', { className: 'dsh-ag-zh-label' }, label.task) : null,
          label && label.step ? h('div', { className: 'dsh-ag-muted' }, `阶段：${label.step}`) : null,
          h('div', { className: 'dsh-ag-purpose-text' }, node.purpose || '（没有可读摘要）')),
        node.staleReason ? h('div', { className: 'dsh-ag-stale-reason' }, node.staleReason) : null,
        node.validity && (node.validity.verifiedHash || node.validity.hashChanged)
          ? h('div', { className: 'dsh-ag-validity' },
              `验证快照 ${node.validity.verifiedHash ? node.validity.verifiedHash.slice(0, 8) : '—'} · 当前 ${node.validity.currentHash ? node.validity.currentHash.slice(0, 8) : '—'}`,
              node.validity.hashChanged ? ' · 已漂移' : ' · 一致',
              node.validity.invalidatedBy && node.validity.invalidatedBy !== 'self'
                ? ` · 被 ${node.validity.invalidatedBy} 失效`
                : '')
          : null,
        node.claimStatus
          ? h('div', { className: 'dsh-ag-validity' },
              node.claimStatus.supported
                ? `结论有证据支持（${node.claimStatus.evidencePaths.length} 条）`
                : `结论证据不足：缺 ${node.claimStatus.missing.length} 个已验证证据`)
          : null,
        node.evidence && node.evidence.length
          ? h('div', null,
              h('div', { className: 'dsh-ag-section-title' }, `验证证据（${node.evidence.length}）`),
              h('div', { className: 'dsh-ag-evidence-list' },
                node.evidence.slice(-5).map((item, index) => h('div', { className: 'dsh-ag-evidence-row', key: 'ev' + index },
                  h('span', { className: item.status === 'pass' ? 'dsh-ag-evidence-pass' : 'dsh-ag-evidence-fail' }, item.status || 'info'),
                  h('span', { className: 'dsh-ag-evidence-kind' }, item.kind || 'manual'),
                  h('span', { className: 'dsh-ag-evidence-source', title: item.source || '' }, item.source || ''),
                  h('span', { className: 'dsh-ag-evidence-time' }, item.ts ? new Date(item.ts).toLocaleTimeString() : '')))))
          : null,
        h('div', { className: 'dsh-ag-section-title' }, '前后工作流（可点击跳转）'),
        h('div', { className: 'dsh-ag-flow' },
          h('div', { className: 'dsh-ag-flow-label' }, `上游 · 它依赖什么${upstream.length ? '（' + upstream.length + '）' : ''}`),
          h('div', { className: 'dsh-ag-flow-chips' }, upstream.length ? upstream.slice(0, 12).map(flowChip) : h('span', { className: 'dsh-ag-muted' }, '无：可能是输入/源头')),
          h('div', { className: 'dsh-ag-flow-self' }, `本节点：${node.role || '文件'} · ${node.stage || '位置未知'}`),
          h('div', { className: 'dsh-ag-flow-label' }, `下游 · 谁依赖它${downstream.length ? '（' + downstream.length + '）' : ''}`),
          h('div', { className: 'dsh-ag-flow-chips' }, downstream.length ? downstream.slice(0, 12).map(flowChip) : h('span', { className: 'dsh-ag-muted' }, '无：可能是最终交付'))),
        h('div', { className: 'dsh-ag-actions' },
          h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: () => onImpact(node.rel) }, '影响分析'),
          h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: () => onVerify(node.rel) }, '验证'),
          h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: () => onReopen(node.rel) }, '重开')),
        h('div', { className: 'dsh-ag-section-title' }, `依赖（${dependencies.length}）`),
        h('div', { className: 'dsh-ag-list' }, dependencies.length
          ? dependencies.slice(0, 15).map((rel) => h('div', { className: 'dsh-ag-list-row', key: 'dep-' + rel, title: rel }, rel))
          : h('div', { className: 'dsh-ag-muted' }, '无')),
        h('div', { className: 'dsh-ag-section-title' }, `被依赖（${dependents.length}）`),
        h('div', { className: 'dsh-ag-list' }, dependents.length
          ? dependents.slice(0, 15).map((rel) => h('div', { className: 'dsh-ag-list-row', key: 'rev-' + rel, title: rel }, rel))
          : h('div', { className: 'dsh-ag-muted' }, '无')),
        impact
          ? h('div', { className: 'dsh-ag-impact' },
              h('div', { className: 'dsh-ag-section-title' }, '影响分析'),
              h('div', null, `直接：${(impact.direct || []).length} · 传递：${(impact.transitive || []).length} · 过期：${(impact.stale || []).length}`),
              (impact.stale || []).length
                ? h('div', { className: 'dsh-ag-list' }, impact.stale.slice(0, 15).map((rel) => h('div', { className: 'dsh-ag-list-row', key: 'imp-' + rel }, rel)))
                : null)
          : null,
        h(NodeChat, { node, messages: chat.messages, busy: chat.busy, error: chat.error, onSend: onChat }),
        h(Proposals, {
          node,
          items: proposals,
          busy,
          onCreate: onCreateProposal,
          onApprove: onApproveProposal,
          onApply: onApplyProposal,
        }),
      )
    }

    function AgentGraphPanel(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : ''
      const panelRef = useRef(null)
      const overview = useOverview(sessionId)
      const history = useHistory(sessionId)
      const data = overview.state.data
      const liveNodes = (data && Array.isArray(data.nodes) ? data.nodes : [])
      const liveEdges = (data && Array.isArray(data.edges) ? data.edges : [])
      const counts = (data && data.counts) || {}
      const gate = (data && data.gate) || { status: 'unknown', reasons: [] }

      const [viewMode, setViewMode] = useState('2d')
      const [selected, setSelected] = useState('')
      const [impact, setImpact] = useState(null)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [historyTs, setHistoryTs] = useState(0)
      const snapshotState = useSnapshot(sessionId, historyTs)
      const [chatByNode, setChatByNode] = useState({})
      const [proposals, setProposals] = useState([])
      const [coverage, setCoverage] = useState(null)
      const [review, setReview] = useState({ edges: [], nodes: [] })
      const [showReview, setShowReview] = useState(false)
      const loadCoverage = useCallback(() => {
        const query = sessionId ? '?sessionId=' + encode(sessionId) : ''
        requestJson(API + '/coverage' + query).then(
          (payload) => {
            if (payload && payload.ok === true) setCoverage(payload.coverage)
          },
          () => {},
        )
        requestJson(API + '/review' + query).then(
          (payload) => {
            if (payload && payload.ok === true && payload.review) setReview(payload.review)
          },
          () => {},
        )
      }, [sessionId])
      useEffect(() => {
        loadCoverage()
      }, [loadCoverage])
      const loadProposals = useCallback(() => {
        let path = API + '/proposals'
        if (sessionId) path += '?sessionId=' + encode(sessionId)
        requestJson(path).then(
          (payload) => {
            if (payload && payload.ok === true && Array.isArray(payload.proposals)) setProposals(payload.proposals)
          },
          () => {},
        )
      }, [sessionId])
      useEffect(() => {
        loadProposals()
      }, [loadProposals])

      const historyNodes = snapshotState.data
        ? Object.entries(snapshotState.data.nodes || {}).map(([rel, value]) => ({
            id: rel,
            rel,
            kind: value.kind || 'misc',
            state: value.state || 'unverified',
            dir: rel.includes('/') ? rel.split('/')[0] : '(root)',
          }))
        : []
      const historyEdges = snapshotState.data
        ? (snapshotState.data.edges || []).map((edge) => ({ from: edge[0], to: edge[1] }))
        : []
      const nodes = historyTs ? historyNodes : liveNodes
      const edges = historyTs ? historyEdges : liveEdges
      const node = selected ? nodes.find((item) => item.rel === selected) || null : null
      const [nodeDetail, setNodeDetail] = useState(null)
      useEffect(() => {
        if (!selected || historyTs) {
          setNodeDetail(null)
          return
        }
        let url = API + '/node?path=' + encodeURIComponent(selected)
        if (sessionId) url += '&sessionId=' + encodeURIComponent(sessionId)
        requestJson(url).then(
          (payload) => {
            if (payload && payload.ok === true && payload.node) setNodeDetail(payload.node)
          },
          () => setNodeDetail(null),
        )
      }, [selected, sessionId, historyTs])
      const [mode, setMode] = useState('review')
      const [activity, setActivity] = useState({ summary: { changedPaths: 0, affected: 0, handled: 0, pending: 0, failed: 0, attempts: 0, allHandled: true }, steps: [], changes: [], timeline: [] })
      const [labels, setLabels] = useState({})
      const [clusterLabels, setClusterLabels] = useState({})
      const requestLabels = useCallback((paths) => {
        const wanted = [...new Set((paths || []).filter((rel) => rel && !labels[rel]))].slice(0, 15)
        if (!wanted.length) return
        requestJson(API + '/labels', { method: 'POST', body: { sessionId, paths: wanted } }).then(
          (result) => {
            if (result && result.ok === true && result.labels) setLabels((previous) => ({ ...previous, ...result.labels }))
          },
          () => {},
        )
      }, [sessionId, labels])
      const describeClusters = useCallback((entries) => {
        const missing = (entries || []).filter((entry) => entry && entry.name && !clusterLabels[entry.name])
        if (!missing.length) return
        requestJson(API + '/labels/clusters', {
          method: 'POST',
          body: { sessionId, clusters: missing.map((entry) => ({ name: entry.name, count: entry.count, samples: entry.samples })) },
        }).then(
          (result) => {
            if (result && result.ok === true && result.clusters) setClusterLabels((previous) => ({ ...previous, ...result.clusters }))
          },
          () => {},
        )
      }, [sessionId, clusterLabels])
      const describeCluster = useCallback((name, paths) => {
        if (!name || clusterLabels[name]) return
        requestJson(API + '/labels/clusters', {
          method: 'POST',
          body: { sessionId, clusters: [{ name, count: (paths || []).length, samples: (paths || []).slice(0, 8) }] },
        }).then(
          (result) => {
            if (result && result.ok === true && result.clusters) setClusterLabels((previous) => ({ ...previous, ...result.clusters }))
          },
          () => {},
        )
      }, [sessionId, clusterLabels])
      const [reviewPath, setReviewPath] = useState('')
      const loadActivity = useCallback(() => {
        let url = API + '/activity'
        if (sessionId) url += '?sessionId=' + encodeURIComponent(sessionId)
        requestJson(url).then(
          (payload) => {
            if (payload && payload.ok === true) {
              setActivity({
                summary: payload.summary || { changedPaths: 0, affected: 0, handled: 0, pending: 0, failed: 0, attempts: 0, allHandled: true },
                steps: Array.isArray(payload.steps) ? payload.steps : [],
                changes: Array.isArray(payload.changes) ? payload.changes : [],
                timeline: Array.isArray(payload.timeline) ? payload.timeline : [],
              })
              const paths = new Set()
              for (const row of payload.changes || []) {
                paths.add(row.path)
                for (const item of (row.impact && row.impact.pendingPaths) || []) paths.add(item.path)
              }
              for (const step of payload.steps || []) for (const path of step.paths || []) paths.add(path)
              if (paths.size) {
                requestJson(API + '/labels', { method: 'POST', body: { sessionId, paths: [...paths] } }).then(
                  (result) => {
                    if (result && result.ok === true && result.labels) setLabels(result.labels)
                  },
                  () => {},
                )
              }
            }
          },
          () => {},
        )
      }, [sessionId])
      useEffect(() => {
        loadActivity()
      }, [loadActivity])
      useEffect(() => {
        if (panelRef.current) panelRef.current.scrollTop = 0
      }, [mode])
      const impactSet = useMemo(() => {
        if (!impact) return new Set()
        return new Set([impact.path, ...(impact.direct || []), ...(impact.transitive || [])])
      }, [impact])

      const chat = chatByNode[selected] || { messages: [], busy: false, error: '' }

      function updateChat(rel, patch) {
        setChatByNode((previous) => {
          const current = previous[rel] || { messages: [], busy: false, error: '' }
          return { ...previous, [rel]: { ...current, ...patch } }
        })
      }

      function reloadAll() {
        setImpact(null)
        overview.reload()
        loadActivity()
      }

      function runAutoVerify() {
        setBusy(true)
        setNotice('正在运行项目测试并记录结果…')
        requestJson(API + '/autoverify', { method: 'POST', body: { sessionId } }).then(
          (payload) => {
            setBusy(false)
            if (payload && payload.ok === true) {
              setNotice(`测试命令通过（${payload.command}），仍有 ${payload.remainingStale ?? 0} 个过期节点需要复核`)
              reloadAll()
            } else {
              setNotice('测试记录失败，' + ((payload && payload.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('测试记录失败，' + describeError(error)) },
        )
      }

      function createVersionLock() {        setBusy(true)
        setNotice('正在创建版本锁…')
        requestJson(API + '/version-lock', { method: 'POST', body: { sessionId } }).then(
          (payload) => {
            setBusy(false)
            if (payload && payload.ok === true) {
              setNotice(`版本锁已创建：${payload.files} 文件 / ${payload.edges} 边`)
            } else {
              setNotice('版本锁失败：' + ((payload && payload.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('版本锁失败：' + describeError(error)) },
        )
      }

      function auditVersionLock() {
        setBusy(true)
        setNotice('正在审计版本锁…')
        let url = API + '/version-lock/audit'
        if (sessionId) url += '?sessionId=' + encodeURIComponent(sessionId)
        requestJson(url).then(
          (payload) => {
            setBusy(false)
            if (payload && payload.ok === true) {
              const s = payload.summary || {}
              setNotice(`版本锁审计：漂移 ${s.drift ?? 0}（文件改 ${s.filesChanged ?? 0} / 增 ${s.filesAdded ?? 0} / 删 ${s.filesRemoved ?? 0} / 状态 ${s.stateChanged ?? 0} / 边 ±${s.edgesAdded ?? 0}/${s.edgesRemoved ?? 0}）`)
            } else {
              setNotice('审计失败：' + ((payload && payload.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('审计失败：' + describeError(error)) },
        )
      }

      function verifyMany(paths) {        if (!paths || !paths.length) return
        setBusy(true)
        setNotice(`正在验证 ${paths.length} 个节点…`)
        requestJson(API + '/verify', { method: 'POST', body: { sessionId, paths, revision: data?.revision } }).then(
          (payload) => {
            setBusy(false)
            if (payload && payload.ok === true) {
              setNotice(`已验证 ${payload.verified} 个节点`)
              overview.reload()
              loadActivity()
            } else {
              setNotice('批量验证失败：' + ((payload && payload.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('批量验证失败：' + describeError(error)) },
        )
      }

      function analyze(path) {
        setBusy(true)
        setNotice('影响分析中…')
        let url = API + '/impact?path=' + encode(path)
        if (sessionId) url += '&sessionId=' + encode(sessionId)
        requestJson(url).then(
          (payload) => {
            setBusy(false)
            if (payload && payload.ok === true) {
              setImpact(payload)
              setNotice('')
            } else {
              setNotice('影响分析失败：' + ((payload && payload.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('影响分析失败：' + describeError(error)) },
        )
      }

      function verify(path) {
        setBusy(true)
        setNotice('正在标记已验证…')
        requestJson(API + '/verify', { method: 'POST', body: { sessionId, paths: [path], revision: data?.revision } }).then(
          (payload) => {
            setBusy(false)
            if (payload && payload.ok === true) {
              setNotice(`已验证 ${path}（剩余过期 ${payload.remainingStale ?? 0}）`)
              reloadAll()
            } else {
              setNotice('标记失败：' + ((payload && payload.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('标记失败：' + describeError(error)) },
        )
      }

      function reopen(path) {
        setBusy(true)
        setNotice('正在标记重开…')
        requestJson(API + '/reopen', { method: 'POST', body: { sessionId, paths: [path] } }).then(
          (payload) => {
            setBusy(false)
            if (payload && payload.ok === true) {
              setNotice(`已重开 ${path}（剩余过期 ${payload.remainingStale ?? 0}）`)
              reloadAll()
            } else {
              setNotice('重开失败：' + ((payload && payload.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('重开失败：' + describeError(error)) },
        )
      }

      function reindex() {
        setBusy(true)
        setNotice('重建索引中…')
        requestJson(API + '/reindex', { method: 'POST', body: { sessionId } }).then(
          (payload) => {
            setBusy(false)
            if (payload && payload.ok === true) {
              setNotice(`索引完成：${payload.files ?? 0} 文件 / ${payload.edges ?? 0} 边，过期 ${payload.stale ?? 0}`)
              setHistoryTs(0)
              reloadAll()
            } else {
              setNotice('重建失败：' + ((payload && payload.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('重建失败：' + describeError(error)) },
        )
      }

      function createProposal(payload) {
        setBusy(true)
        requestJson(API + '/propose', { method: 'POST', body: { sessionId, ...payload } }).then(
          (result) => {
            setBusy(false)
            if (result && result.ok === true) {
              setNotice('提案已提交，待批准后应用')
              loadProposals()
            } else {
              setNotice('提案失败：' + ((result && result.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('提案失败：' + describeError(error)) },
        )
      }

      function autoProposal(path, instruction) {
        setBusy(true)
        setNotice('AI 生成提案中（可能要 30–60 秒）…')
        return requestJson(API + '/propose/auto', {
          method: 'POST',
          body: { sessionId, path, instruction },
        }).then(
          (result) => {
            setBusy(false)
            if (result && result.ok === true) {
              setNotice('AI 已生成提案，请批准后应用')
              loadProposals()
            } else {
              setNotice('AI 生成失败：' + ((result && result.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('AI 生成失败：' + describeError(error)) },
        )
      }

      function approveProposal(proposalId) {
        setBusy(true)
        requestJson(API + '/approve', { method: 'POST', body: { sessionId, proposalId, approver: 'human' } }).then(
          (result) => {
            setBusy(false)
            if (result && result.ok === true) {
              setNotice('提案已批准')
              loadProposals()
            } else {
              setNotice('批准失败：' + ((result && result.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('批准失败：' + describeError(error)) },
        )
      }

      function applyProposal(proposalId) {
        setBusy(true)
        setNotice('正在应用提案…')
        requestJson(API + '/apply', { method: 'POST', body: { sessionId, proposalId } }).then(
          (result) => {
            setBusy(false)
            if (result && result.ok === true) {
              const idx = result.index || {}
              setNotice(`提案已应用；索引 changed=${idx.changed ?? 0}，过期=${idx.stale ?? 0}`)
              loadProposals()
              reloadAll()
            } else {
              setNotice('应用失败：' + ((result && result.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('应用失败：' + describeError(error)) },
        )
      }

      function runBackfill() {
        setBusy(true)
        setNotice('回填中（git / tests / docs / manifest）…')
        requestJson(API + '/backfill', { method: 'POST', body: { sessionId } }).then(
          (result) => {
            setBusy(false)
            if (result && result.ok === true) {
              const cov = result.coverage || {}
              setNotice(`回填完成：${cov.totals ? cov.totals.files : 0} 文件，复核待办 ${cov.coverage ? cov.coverage.reviewBacklog : 0}`)
              setShowReview(true)
              loadCoverage()
              reloadAll()
            } else {
              setNotice('回填失败：' + ((result && result.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('回填失败：' + describeError(error)) },
        )
      }

      function confirmEdge(item) {
        setBusy(true)
        requestJson(API + '/review/confirm', {
          method: 'POST',
          body: { sessionId, kind: 'edge', from: item.from, to: item.to, type: item.type },
        }).then(
          (result) => {
            setBusy(false)
            if (result && result.ok === true) {
              setNotice(`已确认依赖 ${item.from} → ${item.to}`)
              loadCoverage()
            } else {
              setNotice('确认失败：' + ((result && result.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('确认失败：' + describeError(error)) },
        )
      }

      function confirmNode(item) {
        setBusy(true)
        requestJson(API + '/review/confirm', {
          method: 'POST',
          body: { sessionId, kind: 'node', path: item.path, revision: data?.revision },
        }).then(
          (result) => {
            setBusy(false)
            if (result && result.ok === true) {
              setNotice(`已复核节点 ${item.path}`)
              loadCoverage()
              reloadAll()
            } else {
              setNotice('复核失败：' + ((result && result.error) || '未知错误'))
            }
          },
          (error) => { setBusy(false); setNotice('复核失败：' + describeError(error)) },
        )
      }

      function sendChat(question) {        if (!selected) return
        const rel = selected
        const current = chatByNode[rel] || { messages: [], busy: false, error: '' }
        updateChat(rel, { messages: [...current.messages, { role: 'user', text: question }], busy: true, error: '' })
        requestJson(API + '/chat', {
          method: 'POST',
          body: { sessionId, path: rel, message: question },
        }).then(
          (payload) => {
            if (payload && payload.ok === true) {
              updateChat(rel, {
                messages: [...((chatByNode[rel] || {}).messages || []), { role: 'user', text: question }, { role: 'bot', text: payload.answer }],
                busy: false,
                error: '',
              })
            } else {
              updateChat(rel, { messages: current.messages, busy: false, error: (payload && payload.error) || '节点对话失败' })
            }
          },
          (error) => {
            updateChat(rel, { messages: current.messages, busy: false, error: describeError(error) })
          },
        )
      }

      const root = (data && data.root) || ''
      const project = (data && data.project) || ''
      const diff = snapshotState.diff
      return h(
        'div',
        { className: 'dsh-ag-panel', ref: panelRef },
        h('style', null, STYLE),        h('div', { className: 'dsh-ag-head' },
          h('div', { className: 'dsh-ag-title' },
            h('span', { className: 'dsh-ag-title-text' }, project || '当前项目'),
            h('span', { className: 'dsh-ag-root', title: root }, root)),
          h('div', { className: 'dsh-ag-tools' },
            h('div', { className: 'dsh-ag-mode-switch' },
              h('button', { type: 'button', className: 'dsh-ag-btn' + (mode === 'review' ? ' dsh-ag-btn-on' : ''), onClick: () => setMode('review') }, '变更审查'),
              h('button', { type: 'button', className: 'dsh-ag-btn' + (mode === 'graph' ? ' dsh-ag-btn-on' : ''), onClick: () => setMode('graph') }, '结构图')),
            mode === 'graph'
              ? h('button', { type: 'button', className: 'dsh-ag-btn', onClick: () => setViewMode(viewMode === '3d' ? '2d' : '3d') }, viewMode === '3d' ? '切回 2D' : '3D（实验）')
              : null,
            h('button', { type: 'button', className: 'dsh-ag-btn', onClick: () => setShowReview((value) => !value) },
              '复核' + ((review.edges.length + review.nodes.length) ? ` (${review.edges.length + review.nodes.length})` : '')),
            h('button', { type: 'button', className: 'dsh-ag-btn', onClick: reloadAll, disabled: busy }, '刷新'),
            h('button', { type: 'button', className: 'dsh-ag-btn', onClick: reindex, disabled: busy }, '重建索引'))),
        h('div', { className: 'dsh-ag-chips' },
          chip('文件', counts.files ?? 0),
          chip('边', counts.edges ?? 0),
          chip('过期', counts.stale ?? 0, stateColor('stale')),
          chip('未验证', counts.unverified ?? 0, stateColor('unverified')),
          chip('门禁', gate.status || 'unknown', gateColor(gate.status))),
        gate.status === 'block'
          ? h('div', { className: 'dsh-ag-banner dsh-ag-banner-block' }, '门禁阻断：' + ((gate.reasons || []).join('；') || '存在过期节点'))
          : gate.status === 'warn'
            ? h('div', { className: 'dsh-ag-banner dsh-ag-banner-warn' }, '提示：仍有未验证节点；完成前请调用 agent_graph_gate。')
            : null,
        overview.state.error ? h('div', { className: 'dsh-ag-banner dsh-ag-banner-block' }, overview.state.error) : null,
        notice ? h('div', { className: 'dsh-ag-notice' }, notice) : null,
        h('div', { className: 'dsh-ag-history' },
          h('span', { className: 'dsh-ag-history-label' }, '时间旅行'),
          h('input', {
            type: 'range',
            min: '0',
            max: String(Math.max(0, history.snapshots.length - 1)),
            value: String(history.snapshots.length ? Math.max(0, history.snapshots.indexOf(historyTs)) : 0),
            onChange: (event) => {
              const index = Number(event.target.value)
              setHistoryTs(history.snapshots[index] || 0)
              setSelected('')
              setImpact(null)
            },
          }),
          h('span', { className: 'dsh-ag-history-ts' }, historyTs ? new Date(historyTs).toLocaleString() : '当前'),
          h('button', {
            type: 'button',
            className: 'dsh-ag-btn',
            onClick: () => { setHistoryTs(0); setImpact(null) },
          }, historyTs ? '回到当前' : '快照'),
          diff
            ? h('span', { className: 'dsh-ag-history-diff' },
                `+${diff.counts.added} / -${diff.counts.removed} / ~${diff.counts.stateChanged}`)
            : null),
        historyTs
          ? h('div', { className: 'dsh-ag-banner dsh-ag-banner-warn' }, '正在查看历史快照；只读，不会改动当前图。')
          : null,
        showReview
          ? h('div', { className: 'dsh-ag-review' },
              h('div', { className: 'dsh-ag-review-head' },
                h('span', { className: 'dsh-ag-section-title' }, '覆盖报告 / 复核队列'),
                h('button', {
                  type: 'button',
                  className: 'dsh-ag-btn',
                  onClick: () => window.open(API + '/coverage?format=md' + (sessionId ? '&sessionId=' + encode(sessionId) : ''), '_blank'),
                }, '导出 Markdown'),
                h('button', { type: 'button', className: 'dsh-ag-btn dsh-ag-btn-on', disabled: busy, onClick: runAutoVerify }, '运行测试'),
                h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: createVersionLock }, '创建版本锁'),
                h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: auditVersionLock }, '审计'),
                h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: runBackfill }, '运行回填'),
                h('button', { type: 'button', className: 'dsh-ag-btn', onClick: () => setShowReview(false) }, '关闭')),
              h('div', { className: 'dsh-ag-chips' },
                chip('已验证率', coverage && coverage.coverage ? coverage.coverage.verifiedRatio : '—'),
                chip('平均置信', coverage && coverage.edges ? coverage.edges.averageConfidence : '—'),
                chip('复核待办', review.edges.length + review.nodes.length),
                chip('重复内容组', coverage ? coverage.duplicates.length : 0),
                chip('测试覆盖', coverage && coverage.traceability ? Math.round(coverage.traceability.testedRatio * 100) + '%' : '—'),
                chip('媒体产物', coverage && coverage.traceability ? coverage.traceability.mediaArtifacts : 0),
                chip('锁定', coverage && coverage.coverage ? coverage.coverage.lockedArtifacts ?? 0 : 0),
                chip('孤立节点', coverage && coverage.traceability ? coverage.traceability.orphans : 0)),
              h('div', { className: 'dsh-ag-review-cols' },
                h('div', { className: 'dsh-ag-review-col' },
                  h('div', { className: 'dsh-ag-section-title' }, '低置信依赖'),
                  review.edges.length
                    ? review.edges.slice(0, 10).map((item, index) =>
                        h('div', { className: 'dsh-ag-review-row', key: 're' + index, title: `${item.from} -> ${item.to}` },
                          h('span', { className: 'dsh-ag-review-label' }, `${item.from.split('/').pop()} → ${item.to.split('/').pop()} (${item.confidence})`),
                          h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: () => confirmEdge(item) }, '确认')))
                    : h('div', { className: 'dsh-ag-muted' }, '无')),
                h('div', { className: 'dsh-ag-review-col' },
                  h('div', { className: 'dsh-ag-section-title' }, 'legacy / 未复核节点'),
                  review.nodes.length
                    ? review.nodes.slice(0, 10).map((item, index) =>
                        h('div', { className: 'dsh-ag-review-row', key: 'rn' + index, title: item.path },
                          h('span', { className: 'dsh-ag-review-label' }, item.path),
                          h('button', { type: 'button', className: 'dsh-ag-btn', disabled: busy, onClick: () => confirmNode(item) }, '复核')))
                    : h('div', { className: 'dsh-ag-muted' }, '无'))))
          : null,
        mode === 'review'
          ? h(ChangeReview, {
              activity,
              selected: reviewPath || (activity.changes[0] && activity.changes[0].path) || '',
              onSelect: setReviewPath,
              labels,
              onOpenGraph: (rel) => {
                setMode('graph')
                if (rel) setSelected(rel)
              },
              onVerifyMany: verifyMany,
              busy,
            })
          : h('div', { className: 'dsh-ag-body' },
          h('div', { className: 'dsh-ag-main' },
            nodes.length
              ? (viewMode === '3d'
                  ? h(Graph3D, { nodes, edges, selected, impactSet, onSelect: (rel) => { setSelected(rel); setImpact(null) } })
                  : h(Graph2D, {
                      nodes,
                      edges,
                      selected,
                      impactSet,
                      labels,
                      clusterLabels,
                      onRequestLabels: requestLabels,
                      onDescribeCluster: describeCluster,
                      onDescribeClusters: describeClusters,
                      onSelect: (rel) => { setSelected(rel); setImpact(null) },
                    }))
              : h('div', { className: 'dsh-ag-empty' }, overview.state.loading ? '加载中…' : '暂无图谱：点击「重建索引」建立当前项目图。')),
          h(NodeDetails, {
            node: nodeDetail || node,
            label: selected ? labels[selected] : null,
            edges,
            impact,
            busy,
            chat,
            proposals: proposals.filter((item) => item.path === selected),
            onCreateProposal: createProposal,
            onAutoProposal: autoProposal,
            onApproveProposal: approveProposal,
            onApplyProposal: applyProposal,
            onImpact: analyze,
            onVerify: verify,
            onReopen: reopen,
            onChat: sendChat,
            onSelect: (rel) => { setSelected(rel); setImpact(null) },
          })),
        h('div', { className: 'dsh-ag-foot' },
          data && data.truncated ? '节点过多，仅显示前 360 个。' : '',
          data && data.lastIndexAt ? new Date(data.lastIndexAt).toLocaleTimeString() : ''),
      )
    }

    const STYLE = `
.dsh-ag-panel { padding: 16px 18px 24px; color: var(--dsw-alias-text-primary, #1f2328); font-size: 13px; line-height: 1.5; height: 100%; box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; overflow: auto; }
.dsh-ag-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.dsh-ag-title { display: flex; flex-direction: column; min-width: 0; }
.dsh-ag-title-text { font-size: 16px; font-weight: 600; }
.dsh-ag-root { font-size: 12px; opacity: .65; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 55vw; }
.dsh-ag-tools { display: flex; gap: 8px; flex: none; flex-wrap: wrap; }
.dsh-ag-mode-switch { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dsw-alias-bg-secondary, #eef2f6); }
.dsh-ag-mode-switch .dsh-ag-btn { border-color: transparent; background: transparent; }
.dsh-ag-review-mode { display: flex; flex-direction: column; gap: 10px; min-height: 420px; }
.dsh-ag-review-summary { display: grid; grid-template-columns: repeat(6, minmax(90px, 1fr)); gap: 8px; }
.dsh-ag-summary-card { border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 9px; padding: 8px 10px; background: var(--dsw-alias-bg-primary, #fff); }
.dsh-ag-summary-value { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; }
.dsh-ag-summary-label { font-size: 11px; opacity: .6; }
.dsh-ag-review-banner { font-size: 12px; padding: 7px 10px; border-radius: 8px; }
.dsh-ag-review-done { color: #1f7a4d; background: rgba(55,168,107,.12); border: 1px solid rgba(55,168,107,.35); }
.dsh-ag-review-open { color: #8a5a00; background: rgba(217,161,43,.12); border: 1px solid rgba(217,161,43,.35); }
.dsh-ag-review-grid { display: grid; grid-template-columns: 240px minmax(320px, 1fr) 260px; gap: 10px; align-items: start; }
.dsh-ag-changes { display: flex; flex-direction: column; gap: 4px; max-height: 54vh; overflow: auto; }
.dsh-ag-change-row { text-align: left; display: flex; flex-direction: column; gap: 2px; border: 1px solid transparent; border-radius: 8px; padding: 6px 8px; background: transparent; color: inherit; cursor: pointer; }
.dsh-ag-change-row:hover { background: var(--dsw-alias-bg-secondary, #f6f8fa); }
.dsh-ag-change-row-on { border-color: var(--dsw-alias-brand-primary, #2f81f7); background: var(--dsw-alias-bg-secondary, #eef2f6); }
.dsh-ag-change-top { display: flex; align-items: center; gap: 6px; }
.dsh-ag-change-name { flex: 1; font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-change-time { font-size: 10px; opacity: .55; }
.dsh-ag-change-meta { font-size: 10px; opacity: .7; }
.dsh-ag-change-attempts { font-size: 10px; color: #8f6fd8; }
.dsh-ag-impact-panel { display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 10px; padding: 8px; min-width: 0; }
.dsh-ag-impact-head { display: flex; align-items: center; gap: 8px; }
.dsh-ag-impact-title { flex: 1; font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-impact-legend { display: flex; gap: 12px; font-size: 10px; opacity: .6; }
.dsh-ag-impact-scroll { overflow: auto; max-height: 47vh; }
.dsh-ag-review-detail { display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 10px; padding: 9px; max-height: 54vh; overflow: auto; }
.dsh-ag-progress { display: flex; flex-direction: column; gap: 3px; }
.dsh-ag-progress-bar { height: 7px; border-radius: 999px; background: var(--dsw-alias-bg-secondary, #eef2f6); overflow: hidden; }
.dsh-ag-progress-bar i { display: block; height: 100%; background: #37a86b; }
.dsh-ag-progress-label { font-size: 10px; opacity: .7; }
.dsh-ag-pending-row { display: flex; align-items: center; gap: 5px; width: 100%; text-align: left; font-size: 11px; padding: 3px 5px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: inherit; cursor: pointer; }
.dsh-ag-pending-row:hover { background: var(--dsw-alias-bg-secondary, #f6f8fa); }
.dsh-ag-pending-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-pending-state { font-size: 10px; opacity: .7; }
.dsh-ag-failed { font-size: 11px; color: #e05a5a; }
.dsh-ag-timeline { border-top: 1px solid var(--dsw-alias-border-secondary, #d0d7de); padding-top: 6px; }
.dsh-ag-timeline-items { display: flex; gap: 12px; overflow: auto; padding: 2px 0; }
.dsh-ag-timeline-item { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; flex: none; }
.dsh-ag-timeline-type { font-weight: 600; opacity: .8; }
.dsh-ag-timeline-path { opacity: .7; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-timeline-time { opacity: .5; font-variant-numeric: tabular-nums; }
.dsh-ag-review-empty { border: 1px dashed var(--dsw-alias-border-secondary, #d0d7de); border-radius: 10px; padding: 18px; display: flex; flex-direction: column; gap: 8px; }
.dsh-ag-review-empty-title { font-size: 14px; font-weight: 600; }
.dsh-ag-steps-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dsh-ag-steps-label { font-size: 10px; opacity: .6; text-transform: uppercase; letter-spacing: .04em; }
.dsh-ag-step { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 999px; padding: 3px 8px; font-size: 10px; background: transparent; color: inherit; cursor: pointer; }
.dsh-ag-step-done { border-color: rgba(55,168,107,.5); background: rgba(55,168,107,.08); }
.dsh-ag-step-open { border-color: rgba(217,161,43,.55); background: rgba(217,161,43,.08); }
.dsh-ag-step-failed { border-color: rgba(224,90,90,.55); background: rgba(224,90,90,.08); }
.dsh-ag-step-no { font-weight: 600; }
.dsh-ag-step-meta { opacity: .65; }
.dsh-ag-change-path { font-size: 10px; opacity: .55; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-zh-label { font-size: 12px; font-weight: 600; color: #2f81f7; }
.dsh-ag-btn { border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); background: var(--dsw-alias-bg-secondary, #f6f8fa); color: inherit; border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
.dsh-ag-btn:disabled { opacity: .5; cursor: default; }
.dsh-ag-chips { display: flex; gap: 8px; flex-wrap: wrap; }
.dsh-ag-chip { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 999px; padding: 2px 10px; font-size: 12px; }
.dsh-ag-chip-label { opacity: .65; }
.dsh-ag-chip-value { font-weight: 600; }
.dsh-ag-banner { border-radius: 8px; padding: 6px 10px; font-size: 12px; }
.dsh-ag-banner-block { background: rgba(224, 90, 90, .12); border: 1px solid rgba(224, 90, 90, .5); }
.dsh-ag-banner-warn { background: rgba(217, 161, 43, .12); border: 1px solid rgba(217, 161, 43, .5); }
.dsh-ag-notice { font-size: 12px; opacity: .8; }
.dsh-ag-history { display: flex; align-items: center; gap: 10px; font-size: 12px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 8px; padding: 4px 10px; }
.dsh-ag-history input[type='range'] { flex: 1; min-width: 80px; }
.dsh-ag-history-label { opacity: .65; }
.dsh-ag-history-ts { font-family: ui-monospace, Consolas, monospace; opacity: .75; }
.dsh-ag-history-diff { color: #e08b3a; font-family: ui-monospace, Consolas, monospace; }
.dsh-ag-body { display: flex; gap: 14px; min-height: 380px; flex: 1; }
.dsh-ag-main { flex: 1; min-width: 0; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 10px; padding: 8px; background: var(--dsw-alias-bg-primary, transparent); }
.dsh-ag-3d { position: relative; }
.dsh-ag-3d-canvas { display: block; width: 100%; height: auto; max-height: 62vh; border-radius: 8px; background: radial-gradient(circle at 50% 45%, rgba(30, 44, 58, .55), rgba(10, 16, 22, .85)); cursor: grab; touch-action: none; }
.dsh-ag-3d-canvas:active { cursor: grabbing; }
.dsh-ag-3d-hud { display: flex; justify-content: space-between; align-items: center; font-size: 11px; opacity: .7; padding: 4px 2px; }
.dsh-ag-legend { display: flex; gap: 12px; font-size: 11px; opacity: .75; padding: 4px 2px; flex-wrap: wrap; }
.dsh-ag-legend-item { display: inline-flex; align-items: center; }
.dsh-ag-legend-item i { display: inline-block; width: 8px; height: 8px; border-radius: 4px; margin-right: 4px; }
.dsh-ag-explorer { display: flex; flex-direction: column; gap: 8px; flex: 1; min-height: 0; }
.dsh-ag-guide { font-size: 12px; opacity: .75; padding: 6px 10px; border: 1px dashed var(--dsw-alias-border-secondary, #d0d7de); border-radius: 8px; }
.dsh-ag-explorer-body { display: flex; gap: 12px; flex: 1; min-height: 460px; }
.dsh-ag-explorer-side { width: 200px; flex: none; display: flex; flex-direction: column; gap: 8px; max-height: 64vh; }
.dsh-ag-search { font-size: 12px; padding: 6px 8px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); background: var(--dsw-alias-bg-secondary, #f6f8fa); color: inherit; }
.dsh-ag-filter-row { display: flex; gap: 6px; }
.dsh-ag-btn-on { background: #2f81f7; border-color: #2f81f7; color: #fff; }
.dsh-ag-review-detail .dsh-ag-btn-on { width: auto; align-self: flex-start; margin-top: 6px; padding: 6px 10px; white-space: nowrap; font-weight: 600; }
.dsh-ag-side-title { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; opacity: .6; margin-top: 2px; }
.dsh-ag-cluster-list { display: flex; flex-direction: column; gap: 3px; overflow: auto; }
.dsh-ag-cluster-row, .dsh-ag-node-row { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left; font-size: 12px; padding: 5px 7px; border-radius: 7px; border: 1px solid transparent; background: transparent; color: inherit; cursor: pointer; }
.dsh-ag-cluster-row { flex-wrap: wrap; }
.dsh-ag-cluster-top { display: flex; align-items: center; gap: 6px; }
.dsh-ag-cluster-desc { flex-basis: 100%; font-size: 10px; opacity: .6; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.dsh-ag-cluster-row:hover, .dsh-ag-node-row:hover { background: var(--dsw-alias-bg-secondary, #f6f8fa); }
.dsh-ag-cluster-row-on, .dsh-ag-node-row-on { background: var(--dsw-alias-bg-secondary, #eef2f6); border-color: var(--dsw-alias-border-secondary, #d0d7de); }
.dsh-ag-dot { width: 8px; height: 8px; border-radius: 4px; flex: none; }
.dsh-ag-cluster-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-cluster-count { font-variant-numeric: tabular-nums; opacity: .65; }
.dsh-ag-cluster-warn { font-size: 10px; color: #e05a5a; font-weight: 600; }
.dsh-ag-node-row-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-node-row-state { font-size: 10px; opacity: .65; }
.dsh-ag-explorer-canvas { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.dsh-ag-crumb { display: flex; align-items: center; gap: 6px; font-size: 12px; }
.dsh-ag-crumb-sep { opacity: .4; }
.dsh-ag-crumb-current { font-weight: 600; }
.dsh-ag-crumb-desc { font-size: 11px; opacity: .65; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 46%; }
.dsh-ag-crumb-spacer { flex: 1; }
.dsh-ag-canvas-scroll { flex: 1; overflow: auto; max-height: 62vh; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 10px; background: var(--dsw-alias-bg-primary, #fff); }
.dsh-ag-svg { display: block; width: 100%; height: auto; }
.dsh-ag-pager { display: flex; align-items: center; gap: 8px; font-size: 11px; opacity: .8; }
.dsh-ag-hover { position: sticky; bottom: 0; font-size: 11px; padding: 4px 8px; border-radius: 6px; background: var(--dsw-alias-bg-secondary, #f6f8fa); font-family: ui-monospace, Consolas, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-legend-hint { opacity: .65; }
.dsh-ag-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px; padding: 10px; }
.dsh-ag-card { text-align: left; display: flex; flex-direction: column; gap: 3px; padding: 8px 9px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); background: var(--dsw-alias-bg-primary, #fff); color: inherit; cursor: pointer; min-width: 0; }
.dsh-ag-card:hover { border-color: var(--dsw-alias-brand-primary, #2f81f7); }
.dsh-ag-card-on { border-color: var(--dsw-alias-brand-primary, #2f81f7); box-shadow: 0 0 0 2px rgba(47,129,247,.18); }
.dsh-ag-card-impact { border-color: #e08b3a; box-shadow: 0 0 0 2px rgba(224,139,58,.18); }
.dsh-ag-card-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dsh-ag-card-name { font-weight: 600; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-card-meta { font-size: 10px; opacity: .65; }
.dsh-ag-card-path { font-size: 10px; opacity: .5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-card-purpose { font-size: 10px; opacity: .78; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-purpose { border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 8px; padding: 8px 9px; display: flex; flex-direction: column; gap: 5px; background: var(--dsw-alias-bg-secondary, #f6f8fa); }
.dsh-ag-purpose-head { display: flex; gap: 6px; align-items: center; }
.dsh-ag-role { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; background: var(--dsw-alias-brand-primary, #2f81f7); color: #fff; }
.dsh-ag-stage { font-size: 10px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); opacity: .8; }
.dsh-ag-purpose-text { font-size: 12px; line-height: 1.5; }
.dsh-ag-stale-reason { font-size: 11px; padding: 6px 8px; border-radius: 7px; background: rgba(224,90,90,.10); border: 1px solid rgba(224,90,90,.35); }
.dsh-ag-validity { font-size: 10px; font-family: ui-monospace, Consolas, monospace; opacity: .75; padding: 4px 6px; border-radius: 6px; background: var(--dsw-alias-bg-secondary, #f6f8fa); }
.dsh-ag-evidence-list { display: flex; flex-direction: column; gap: 2px; }
.dsh-ag-evidence-row { display: flex; align-items: center; gap: 6px; font-size: 10px; }
.dsh-ag-evidence-pass { color: #37a86b; font-weight: 600; }
.dsh-ag-evidence-fail { color: #e05a5a; font-weight: 600; }
.dsh-ag-evidence-kind { font-weight: 600; opacity: .8; }
.dsh-ag-evidence-source { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .65; }
.dsh-ag-evidence-time { opacity: .5; }
.dsh-ag-flow { display: flex; flex-direction: column; gap: 4px; }
.dsh-ag-flow-label { font-size: 10px; opacity: .6; }
.dsh-ag-flow-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.dsh-ag-flow-chip { font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); background: var(--dsw-alias-bg-primary, #fff); color: inherit; cursor: pointer; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-ag-flow-chip:hover { border-color: var(--dsw-alias-brand-primary, #2f81f7); }
.dsh-ag-flow-self { font-size: 11px; font-weight: 600; padding: 4px 7px; border-radius: 6px; background: rgba(120,170,255,.12); }
.dsh-ag-details-empty { gap: 8px; }
.dsh-ag-steps { margin: 4px 0 4px 18px; padding: 0; font-size: 12px; display: flex; flex-direction: column; gap: 5px; }
.dsh-ag-steps li { list-style: decimal; }
.dsh-ag-details { width: 290px; flex: none; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 10px; padding: 12px; overflow: auto; max-height: 64vh; }
.dsh-ag-details-path { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; word-break: break-all; }
.dsh-ag-details-meta { margin-top: 4px; font-size: 12px; opacity: .85; }
.dsh-ag-actions { display: flex; gap: 8px; margin: 10px 0; flex-wrap: wrap; }
.dsh-ag-section-title { margin-top: 10px; font-size: 12px; font-weight: 600; opacity: .8; }
.dsh-ag-list { margin-top: 4px; display: flex; flex-direction: column; gap: 2px; }
.dsh-ag-list-row { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .85; }
.dsh-ag-muted { opacity: .55; font-size: 12px; }
.dsh-ag-empty { padding: 30px; text-align: center; opacity: .6; }
.dsh-ag-chat { border-top: 1px solid var(--dsw-alias-border-secondary, #d0d7de); margin-top: 12px; padding-top: 8px; }
.dsh-ag-chat-log { display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow: auto; margin: 6px 0; }
.dsh-ag-chat-user { align-self: flex-end; background: rgba(90, 140, 200, .18); border-radius: 8px; padding: 5px 8px; font-size: 12px; max-width: 92%; white-space: pre-wrap; }
.dsh-ag-chat-bot { align-self: flex-start; background: rgba(120, 140, 160, .12); border-radius: 8px; padding: 5px 8px; font-size: 12px; max-width: 92%; white-space: pre-wrap; }
.dsh-ag-chat-error { color: #e05a5a; font-size: 12px; }
.dsh-ag-chat-input { display: flex; gap: 6px; align-items: flex-end; }
.dsh-ag-chat-input textarea { flex: 1; min-height: 44px; max-height: 120px; resize: vertical; font-size: 12px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); background: var(--dsw-alias-bg-secondary, #f6f8fa); color: inherit; padding: 6px; }
.dsh-ag-proposals { border-top: 1px solid var(--dsw-alias-border-secondary, #d0d7de); margin-top: 12px; padding-top: 8px; }
.dsh-ag-proposal-list { display: flex; flex-direction: column; gap: 6px; margin: 6px 0; }
.dsh-ag-proposal { border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 8px; padding: 6px 8px; }
.dsh-ag-proposal-head { display: flex; justify-content: space-between; font-size: 11px; opacity: .8; }
.dsh-ag-proposal-status { font-weight: 600; text-transform: uppercase; }
.dsh-ag-proposal-risk { font-family: ui-monospace, Consolas, monospace; }
.dsh-ag-proposal-note { font-size: 12px; margin: 4px 0; }
.dsh-ag-proposal-diff { font-family: ui-monospace, Consolas, monospace; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .85; }
.dsh-ag-proposal-old { color: #e05a5a; }
.dsh-ag-proposal-new { color: #37a86b; }
.dsh-ag-proposal-form { display: flex; flex-direction: column; gap: 6px; }
.dsh-ag-proposal-form input { font-size: 12px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); background: var(--dsw-alias-bg-secondary, #f6f8fa); color: inherit; padding: 5px 7px; }
.dsh-ag-review { border: 1px solid var(--dsw-alias-border-secondary, #d0d7de); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
.dsh-ag-review-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-ag-review-head .dsh-ag-section-title { margin: 0; flex: 1; }
.dsh-ag-review-cols { display: flex; gap: 14px; flex-wrap: wrap; }
.dsh-ag-review-col { flex: 1; min-width: 260px; }
.dsh-ag-review-row { display: flex; align-items: center; gap: 8px; justify-content: space-between; margin-top: 4px; }
.dsh-ag-review-label { font-family: ui-monospace, Consolas, monospace; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .85; }
.dsh-ag-foot { font-size: 11px; opacity: .55; display: flex; justify-content: space-between; gap: 12px; }
@media (max-width: 900px) { .dsh-ag-body { flex-direction: column; } .dsh-ag-details { width: auto; max-height: none; } }
`

    exports.name = 'dsh-agent-graph'
    exports.inject = ['slots']
    exports.apply = apply

    function apply(ctx) {
      try {
        ctx.slots.inject('conversation.view', () => {
          const off = ctx.slots.register(
            {
              name: 'conversation.view',
              id: VIEW_ID,
              order: 30,
              label: () => '知变',
            },
            AgentGraphPanel,
          )
          return typeof off === 'function' ? off : () => {}
        })
      } catch (error) {
        console.error('[dsh-agent-graph] conversation.view registration failed:', error)
      }
    }

    return module.exports
  },
})


