import { duration, metaLine, modelShort, statusLabel, tokens } from './format.js'
import { icon } from './icons.js'

/**
 * The canvas: a left-to-right tree of session and subagent cards, with pan/zoom.
 * The rest of the panel owns polling and detail; this module only draws a snapshot.
 */

const NODE_W = 188
const NODE_H = 82
const ROOT_W = 216
const ROOT_H = 90
const LEVEL_GAP = 54
const ROW_GAP = 14
const TREE_GAP = 34
const MARGIN = 22
const MIN_SCALE = 0.28
const MAX_SCALE = 1.6
const GHOST_ID = '__ghost__'
const VERTICAL_INDENT = 24
const VERTICAL_GAP = 12
const VERTICAL_MAX_WIDTH = 430

const STATUS_ORDER = new Set(['working', 'blocked', 'waiting'])

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

function rootIdsOf(snapshot) {
  const listed = Array.isArray(snapshot.rootIds) ? snapshot.rootIds.filter(Boolean) : []
  if (listed.length > 0) return listed
  return snapshot.rootId ? [snapshot.rootId] : []
}

function structureOf(snapshot, hideFinished, selectedId, expandedWorkflows) {
  const visible = visibleNodes(snapshot, hideFinished, selectedId, expandedWorkflows)
  return `${snapshot.provider ?? ''}|${rootIdsOf(snapshot).join(',')}|${snapshot.totalCount ?? 0}|${
    snapshot.error ? 1 : 0
  }|${snapshot.notice ? 1 : 0}|${hideFinished ? 1 : 0}|${
    hideFinished ? selectedId ?? '' : ''
  }|${[...expandedWorkflows].sort().join(',')}|${visible
    .map((node) => node.id)
    .sort()
    .join(',')}`
}

/** True when a Workflow run keeps member cards behind its collapsed card. */
function hasHiddenMembers(snapshot, id) {
  return (snapshot?.nodes ?? []).some((node) => node.parentId === id && node.hidden === true)
}

/** Hide settled cards, but never their ancestors, the root or the open card. */
function visibleNodes(snapshot, hideFinished, selectedId, expandedWorkflows = new Set()) {
  const all = snapshot.nodes ?? []
  const byId = new Map(all.map((node) => [node.id, node]))
  // A Workflow member is drawn only while its run card is expanded. The run card represents
  // the whole run otherwise, exactly as DeepSeek Harness collapses a workflow.
  const underExpandedRun = (node) => {
    let cursor = node
    let guard = 0
    while (cursor?.parentId && guard < 64) {
      const parent = byId.get(cursor.parentId)
      if (!parent) return false
      if (parent.agentType === 'workflow' && expandedWorkflows.has(parent.id)) return true
      cursor = parent
      guard += 1
    }
    return false
  }
  const nodes = all.filter((node) => node.hidden !== true || underExpandedRun(node))
  if (!hideFinished) return nodes
  const keep = new Set()
  for (const node of nodes) {
    // A run the person expanded shows its whole subtree even when the filter hides finished
    // cards; otherwise expanding a finished run would look like it did nothing.
    if (
      node.kind === 'session' ||
      underExpandedRun(node) ||
      STATUS_ORDER.has(node.status) ||
      node.id === selectedId
    ) {
      keep.add(node.id)
    }
  }
  // Pull in every ancestor of a kept card.
  for (const id of [...keep]) {
    let cursor = byId.get(id)
    let guard = 0
    while (cursor?.parentId && guard < 64) {
      if (keep.has(cursor.parentId)) break
      keep.add(cursor.parentId)
      cursor = byId.get(cursor.parentId)
      guard += 1
    }
  }
  return nodes.filter((node) => keep.has(node.id))
}

export function createCanvasView({ canvas, world, edgeLayer, nodeLayer, onSelect, onToggleWorkflow }) {
  let snapshot = null
  let hideFinished = false
  let selectedId = null
  let expandedWorkflows = new Set()
  let signature = ''
  let layout = emptyLayout()
  let mode = 'horizontal'
  let lastOptions = {}
  let nodeEls = new Map()
  let edgeEls = new Map()
  let ghostEl = null
  let transform = { x: 0, y: 0, scale: 1 }
  let userAdjusted = false
  let drag = null
  let suppressClick = false

  function emptyLayout() {
    return { positions: new Map(), edges: [], ghost: null, width: 0, height: 0 }
  }

  function update(next, options = {}) {
    snapshot = next
    hideFinished = options.hideFinished === true
    selectedId = options.selectedId ?? null
    expandedWorkflows =
      options.expandedWorkflows instanceof Set
        ? new Set(options.expandedWorkflows)
        : new Set(options.expandedWorkflows ?? [])
    lastOptions = { hideFinished, selectedId, expandedWorkflows }
    const nextMode = canvas.getBoundingClientRect().width < VERTICAL_MAX_WIDTH ? 'vertical' : 'horizontal'
    const modeChanged = nextMode !== mode
    mode = nextMode
    const signatureNext = `${mode}|${structureOf(snapshot, hideFinished, selectedId, expandedWorkflows)}`
    if (modeChanged || signatureNext !== signature) {
      signature = signatureNext
      layout = computeLayout(snapshot, hideFinished, selectedId, mode, expandedWorkflows)
      world.style.width = `${layout.width}px`
      world.style.height = `${layout.height}px`
      edgeLayer.setAttribute('width', String(layout.width))
      edgeLayer.setAttribute('height', String(layout.height))
      edgeLayer.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`)
      renderAll()
      if (userAdjusted) {
        clampTransform()
        applyTransform()
      } else {
        fit()
      }
    } else {
      updateAll()
    }
  }

  function hasLayout() {
    return layout.positions.size > 0
  }

  function select(id) {
    selectedId = id
    for (const [nodeId, entry] of nodeEls) {
      entry.root.classList.toggle('selected', nodeId === id)
    }
  }

  function nodeElement(id) {
    return nodeEls.get(id)?.button ?? null
  }

  /** One tree per open session: every session root keeps its own children. */
  function forestParts(current, hide, selected, expanded) {
    const nodes = visibleNodes(current, hide, selected, expanded)
    if (nodes.length === 0) return null
    const byId = new Map(nodes.map((node) => [node.id, node]))
    const roots = []
    const addRoot = (node) => {
      if (node && !roots.includes(node)) roots.push(node)
    }
    for (const id of rootIdsOf(current)) {
      addRoot(byId.get(id))
    }
    // A session card the snapshot did not list still deserves a root.
    for (const node of nodes) {
      if (node.kind === 'session') addRoot(node)
    }
    if (roots.length === 0) {
      addRoot(nodes.find((node) => !node.parentId) ?? nodes[0])
    }
    if (roots.length === 0) return null
    const rootSet = new Set(roots.map((root) => root.id))
    const children = new Map()
    const attach = (parentId, node) => {
      let list = children.get(parentId)
      if (!list) {
        list = []
        children.set(parentId, list)
      }
      list.push(node)
    }
    for (const node of nodes) {
      if (rootSet.has(node.id)) continue
      const parentId = node.parentId && byId.has(node.parentId) ? node.parentId : roots[0].id
      attach(parentId, node)
    }
    for (const list of children.values()) {
      list.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.label.localeCompare(b.label))
    }
    const showGhost =
      current.totalCount === 0 &&
      roots.length === 1 &&
      nodes.length === 1 &&
      !current.error &&
      !current.notice
    return { nodes, byId, roots, rootSet, children, showGhost }
  }

  function edgesFor(nodes, byId, rootSet, positions, ghost, ghostRootId) {
    const edges = []
    for (const node of nodes) {
      if (rootSet.has(node.id)) continue
      const parentId = node.parentId && byId.has(node.parentId) ? node.parentId : null
      if (!parentId) continue
      const from = positions.get(parentId)
      const to = positions.get(node.id)
      if (from && to) edges.push({ from: parentId, to: node.id, status: node.status })
    }
    if (ghost) edges.push({ from: ghostRootId, to: GHOST_ID, status: 'ghost' })
    return edges
  }

  function computeLayout(current, hide, selected, layoutMode, expanded) {
    const parts = forestParts(current, hide, selected, expanded)
    if (!parts) return emptyLayout()
    const { nodes, byId, roots, rootSet, children, showGhost } = parts
    const positions = new Map()
    let ghost = null
    let contentWidth = 0
    let contentHeight = 0
    if (layoutMode === 'vertical') {
      const panelWidth = canvas.getBoundingClientRect().width || 360
      const rootWidth = Math.min(300, Math.max(NODE_W, panelWidth - MARGIN * 2))
      let y = MARGIN
      roots.forEach((root, index) => {
        const order = []
        const guard = new Set()
        const walk = (id, depth) => {
          if (guard.has(id)) return
          guard.add(id)
          order.push({ id, depth })
          for (const kid of children.get(id) ?? []) walk(kid.id, depth + 1)
        }
        walk(root.id, 0)
        for (const entry of order) {
          const isRoot = entry.id === root.id
          const w = isRoot ? rootWidth : NODE_W
          const h = isRoot ? ROOT_H : NODE_H
          const x = MARGIN + entry.depth * VERTICAL_INDENT
          positions.set(entry.id, { x, y, w, h, centerY: y + h / 2, depth: entry.depth })
          contentWidth = Math.max(contentWidth, x + w)
          contentHeight = Math.max(contentHeight, y + h)
          y += h + VERTICAL_GAP
        }
        if (showGhost && index === roots.length - 1) {
          const x = MARGIN + VERTICAL_INDENT
          ghost = { id: GHOST_ID, x, y, w: NODE_W, h: NODE_H, centerY: y + NODE_H / 2 }
          contentWidth = Math.max(contentWidth, x + NODE_W)
          contentHeight = Math.max(contentHeight, y + NODE_H)
          y += NODE_H + VERTICAL_GAP
        }
        if (index < roots.length - 1) y += TREE_GAP
      })
      return {
        positions,
        edges: edgesFor(nodes, byId, rootSet, positions, ghost, roots[0].id),
        ghost,
        width: contentWidth + MARGIN,
        height: contentHeight + MARGIN
      }
    }
    // Horizontal: each session tree lays out left-to-right on its own band, stacked top-down.
    let offsetY = MARGIN
    for (const root of roots) {
      const local = new Map()
      const cursor = { y: 0 }
      const guard = new Set()
      const place = (id, depth) => {
        if (guard.has(id)) return cursor.y
        guard.add(id)
        const node = byId.get(id)
        if (!node) return cursor.y
        const isRoot = rootSet.has(id)
        const w = isRoot ? ROOT_W : NODE_W
        const h = isRoot ? ROOT_H : NODE_H
        const kids = children.get(id) ?? []
        let center
        if (kids.length === 0) {
          center = cursor.y + h / 2
          cursor.y += h + ROW_GAP
        } else {
          const centers = kids.map((kid) => place(kid.id, depth + 1))
          center = (centers[0] + centers[centers.length - 1]) / 2
        }
        const x = depth === 0 ? 0 : ROOT_W + LEVEL_GAP + (depth - 1) * (NODE_W + LEVEL_GAP)
        local.set(id, { x, y: center - h / 2, w, h, depth })
        return center
      }
      place(root.id, 0)
      let minY = Infinity
      for (const position of local.values()) minY = Math.min(minY, position.y)
      if (!Number.isFinite(minY)) minY = 0
      let treeHeight = 0
      for (const [id, position] of local) {
        const y = position.y - minY + offsetY
        positions.set(id, {
          x: position.x + MARGIN,
          y,
          w: position.w,
          h: position.h,
          centerY: y + position.h / 2,
          depth: position.depth
        })
        contentWidth = Math.max(contentWidth, position.x + position.w)
        treeHeight = Math.max(treeHeight, y - offsetY + position.h)
      }
      if (showGhost) {
        const rootPosition = positions.get(root.id)
        const gx = MARGIN + ROOT_W + LEVEL_GAP
        const gy = rootPosition.y + ROOT_H / 2 - NODE_H / 2
        ghost = { id: GHOST_ID, x: gx, y: gy, w: NODE_W, h: NODE_H, centerY: gy + NODE_H / 2 }
        contentWidth = Math.max(contentWidth, gx + NODE_W)
        treeHeight = Math.max(treeHeight, gy - offsetY + NODE_H)
      }
      offsetY += treeHeight + TREE_GAP
    }
    return {
      positions,
      edges: edgesFor(nodes, byId, rootSet, positions, ghost, roots[0].id),
      ghost,
      width: contentWidth + MARGIN,
      height: offsetY - TREE_GAP + MARGIN
    }
  }

  function renderAll() {
    renderNodes()
    renderEdges()
  }

  function updateAll() {
    for (const id of layout.positions.keys()) {
      if (id === GHOST_ID) continue
      const entry = nodeEls.get(id)
      if (entry) updateNodeElement(entry, id)
    }
    updateEdges()
  }

  function renderNodes() {
    const needed = new Set([...layout.positions.keys()])
    for (const [id, entry] of nodeEls) {
      if (!needed.has(id)) {
        entry.root.remove()
        nodeEls.delete(id)
      }
    }
    if (ghostEl) {
      ghostEl.remove()
      ghostEl = null
    }
    for (const id of layout.positions.keys()) {
      if (id === GHOST_ID) continue
      let entry = nodeEls.get(id)
      if (!entry) {
        entry = createNodeElement()
        nodeLayer.appendChild(entry.root)
        nodeEls.set(id, entry)
      }
      updateNodeElement(entry, id)
    }
    if (layout.ghost) {
      ghostEl = document.createElement('div')
      ghostEl.className = 'node ghost-node'
      ghostEl.setAttribute('aria-hidden', 'true')
      ghostEl.style.left = `${layout.ghost.x}px`
      ghostEl.style.top = `${layout.ghost.y}px`
      ghostEl.style.width = `${layout.ghost.w}px`
      ghostEl.style.height = `${layout.ghost.h}px`
      const head = document.createElement('span')
      head.className = 'node-head'
      const label = document.createElement('span')
      label.className = 'node-label'
      label.textContent = 'Waiting for subagents'
      head.appendChild(label)
      const sub = document.createElement('span')
      sub.className = 'node-role'
      sub.textContent = 'Delegated work appears here'
      ghostEl.append(head, sub)
      nodeLayer.appendChild(ghostEl)
    }
  }

  function nodeById(id) {
    return snapshot?.nodes?.find((node) => node.id === id) ?? null
  }

  /** A Workflow card toggles in place; every other card opens its detail sheet. */
  function isExpandable(node) {
    return (
      node.agentType === 'workflow' &&
      typeof onToggleWorkflow === 'function' &&
      hasHiddenMembers(snapshot, node.id)
    )
  }

  function createNodeElement() {
    const root = document.createElement('div')
    root.className = 'node-wrap'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'node'
    const head = document.createElement('span')
    head.className = 'node-head'
    const dot = document.createElement('span')
    dot.className = 'status-dot'
    const label = document.createElement('span')
    label.className = 'node-label'
    head.append(dot, label)
    const role = document.createElement('span')
    role.className = 'node-role'
    const meta = document.createElement('span')
    meta.className = 'node-meta'
    const count = document.createElement('span')
    count.className = 'node-count'
    button.append(head, role, meta, count)
    const detail = document.createElement('button')
    detail.type = 'button'
    detail.className = 'node-detail'
    detail.hidden = true
    detail.appendChild(icon('info', 12))
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      if (suppressClick) {
        suppressClick = false
        return
      }
      const id = root.dataset.id ?? null
      const node = id ? nodeById(id) : null
      if (node && isExpandable(node)) {
        onToggleWorkflow(id)
        return
      }
      onSelect(id)
    })
    button.addEventListener('pointerdown', (event) => {
      event.stopPropagation()
    })
    detail.addEventListener('click', (event) => {
      event.stopPropagation()
      if (suppressClick) {
        suppressClick = false
        return
      }
      onSelect(root.dataset.id ?? null)
    })
    detail.addEventListener('pointerdown', (event) => {
      event.stopPropagation()
    })
    root.append(button, detail)
    return { root, button, detail }
  }

  function updateNodeElement(entry, id) {
    const { root, button, detail } = entry
    const node = nodeById(id)
    const position = layout.positions.get(id)
    if (!node || !position) return
    const expandable = isExpandable(node)
    const expanded = expandable && expandedWorkflows.has(id)
    root.dataset.id = id
    root.className = ['node-wrap', selectedId === id ? 'selected' : ''].filter(Boolean).join(' ')
    root.style.left = `${position.x}px`
    root.style.top = `${position.y}px`
    root.style.width = `${position.w}px`
    root.style.height = `${position.h}px`
    button.dataset.id = id
    button.className = [
      'node',
      node.kind === 'session' ? 'kind-session' : 'kind-subagent',
      `status-${node.status}`,
      expandable ? 'expandable' : '',
      expanded ? 'expanded' : ''
    ]
      .filter(Boolean)
      .join(' ')
    const action = expandable ? (expanded ? 'Click to collapse' : 'Click to expand') : null
    button.title = `${node.label}\n${statusLabel(node.status, node.kind)}${node.model ? ` · ${node.model}` : ''}${
      action ? `\n${action} its subagents` : ''
    }`
    button.setAttribute(
      'aria-label',
      `${node.label}, ${statusLabel(node.status, node.kind)}${node.kind === 'session' ? ', session' : ''}${
        expandable ? `, ${expanded ? 'expanded' : 'collapsed'}` : ''
      }`
    )
    if (expandable) button.setAttribute('aria-expanded', String(expanded))
    else button.removeAttribute('aria-expanded')
    detail.hidden = !expandable
    detail.title = 'Run details'
    detail.setAttribute('aria-label', `Open details for ${node.label}`)
    const label = button.querySelector('.node-label')
    if (label) label.textContent = node.label
    const role = button.querySelector('.node-role')
    if (role) {
      role.textContent = ''
      const glyph = document.createElement('span')
      glyph.className = 'role-glyph'
      glyph.appendChild(icon(node.kind === 'session' ? (node.provider === 'dsh' ? 'bot' : 'agent') : 'node', 11))
      const text = document.createElement('span')
      text.className = 'role-text'
      text.textContent =
        node.hidden === true && node.phase
          ? [node.phase, modelShort(node.model)].filter(Boolean).join(' · ')
          : metaLine(node)
      role.append(glyph, text)
    }
    const dot = button.querySelector('.status-dot')
    if (dot) {
      dot.className = `status-dot status-${node.status}`
      dot.title = statusLabel(node.status, node.kind)
    }
    const meta = button.querySelector('.node-meta')
    if (meta) renderMeta(meta, node)
    const count = button.querySelector('.node-count')
    if (count) {
      if (expandable) {
        count.textContent = ''
        count.appendChild(icon('chevron', 10))
        const value = document.createElement('span')
        value.textContent = String(node.childCount ?? 0)
        count.appendChild(value)
        count.hidden = false
      } else if (node.childCount > 0 && node.kind === 'subagent') {
        count.textContent = ''
        count.appendChild(icon('branch', 10))
        const value = document.createElement('span')
        value.textContent = String(node.childCount)
        count.appendChild(value)
        count.hidden = false
      } else {
        count.hidden = true
      }
    }
  }

  function renderMeta(container, node) {
    container.textContent = ''
    const chips = []
    if (node.status === 'blocked') {
      chips.push({ icon: 'alert', text: 'Needs you', tone: 'blocked' })
    }
    if (node.currentTool) {
      chips.push({ icon: 'wrench', text: node.currentTool, tone: 'tool' })
    }
    if (node.kind === 'session' && node.childCount > 0) {
      chips.push({ icon: 'branch', text: `${node.childCount} subagent${node.childCount === 1 ? '' : 's'}` })
    }
    if (node.durationMs !== null && node.durationMs !== undefined) {
      chips.push({ icon: 'clock', text: duration(node.durationMs) })
    }
    if (node.tokens?.total > 0) {
      chips.push({ icon: 'coins', text: tokens(node.tokens.total) })
    }
    for (const chip of chips.slice(0, 2)) {
      const element = document.createElement('span')
      element.className = `chip${chip.tone ? ` chip-${chip.tone}` : ''}`
      element.appendChild(icon(chip.icon, 10))
      const text = document.createElement('span')
      text.textContent = chip.text
      element.appendChild(text)
      container.appendChild(element)
    }
    if (chips.length === 0) {
      const element = document.createElement('span')
      element.className = 'chip chip-quiet'
      element.textContent = node.kind === 'session' ? 'No subagents yet' : 'No activity yet'
      container.appendChild(element)
    }
  }

  function renderEdges() {
    const needed = new Set(layout.edges.map((edge) => `${edge.from}->${edge.to}`))
    for (const [key, element] of edgeEls) {
      if (!needed.has(key)) {
        element.remove()
        edgeEls.delete(key)
      }
    }
    for (const edge of layout.edges) {
      const key = `${edge.from}->${edge.to}`
      let path = edgeEls.get(key)
      if (!path) {
        path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
        edgeLayer.appendChild(path)
        edgeEls.set(key, path)
      }
      updateEdge(path, edge)
    }
  }

  function updateEdges() {
    for (const edge of layout.edges) {
      const path = edgeEls.get(`${edge.from}->${edge.to}`)
      if (path) updateEdge(path, edge)
    }
  }

  function updateEdge(path, edge) {
    const from = layout.positions.get(edge.from)
    const to = edge.to === GHOST_ID ? layout.ghost : layout.positions.get(edge.to)
    if (!from || !to) return
    path.setAttribute('d', edgePath(from, to))
    const status = edge.to === GHOST_ID ? 'ghost' : nodeById(edge.to)?.status ?? 'inactive'
    path.setAttribute('class', `edge status-${status}`)
  }

  function edgePath(from, to) {
    if (mode === 'vertical') {
      const x1 = from.x + 24
      const y1 = from.y + from.h
      const x2 = to.x
      const y2 = to.y + Math.min(12, to.h / 2)
      const midY = y1 + Math.max(4, (to.y - y1) / 2)
      const r = 4
      const dir = x2 >= x1 ? 1 : -1
      return `M ${x1} ${y1} V ${midY - r} Q ${x1} ${midY} ${x1 + r * dir} ${midY} H ${x2 - r * dir} Q ${x2} ${midY} ${x2} ${midY + r} V ${y2}`
    }
    const x1 = from.x + from.w
    const y1 = from.y + from.h / 2
    const x2 = to.x
    const y2 = to.y + to.h / 2
    const dx = Math.max(26, (x2 - x1) * 0.48)
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
  }

  function applyTransform() {
    world.style.transform = `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`
    canvas.style.backgroundPosition = `${transform.x}px ${transform.y}px`
    canvas.dataset.scale = transform.scale.toFixed(2)
  }

  function clampTransform() {
    const rect = canvas.getBoundingClientRect()
    const scaledW = layout.width * transform.scale
    const scaledH = layout.height * transform.scale
    const margin = 64
    if (scaledW > rect.width) {
      transform.x = clamp(transform.x, rect.width - scaledW - margin, margin)
    } else {
      transform.x = clamp(transform.x, -margin, rect.width - scaledW + margin)
    }
    if (scaledH > rect.height) {
      transform.y = clamp(transform.y, rect.height - scaledH - margin, margin)
    } else {
      transform.y = clamp(transform.y, -margin, rect.height - scaledH + margin)
    }
  }

  function fit() {
    if (!hasLayout()) return
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return
    const padding = 20
    const scale =
      mode === 'vertical'
        ? clamp((rect.width - padding * 2) / layout.width, 0.5, 1.08)
        : clamp(
            Math.min(
              (rect.width - padding * 2) / layout.width,
              (rect.height - padding * 2) / layout.height
            ),
            MIN_SCALE,
            1.08
          )
    transform = {
      scale,
      x: (rect.width - layout.width * scale) / 2,
      y: padding
    }
    userAdjusted = false
    applyTransform()
  }

  function zoomBy(factor) {
    if (!hasLayout()) return
    const rect = canvas.getBoundingClientRect()
    zoomAt(rect.width / 2, rect.height / 2, factor)
  }

  function zoomAt(px, py, factor) {
    const next = clamp(transform.scale * factor, MIN_SCALE, MAX_SCALE)
    const k = next / transform.scale
    transform = {
      scale: next,
      x: px - (px - transform.x) * k,
      y: py - (py - transform.y) * k
    }
    userAdjusted = true
    clampTransform()
    applyTransform()
  }

  canvas.addEventListener(
    'wheel',
    (event) => {
      if (!hasLayout()) return
      event.preventDefault()
      const rect = canvas.getBoundingClientRect()
      if (event.ctrlKey || event.metaKey) {
        zoomAt(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * 0.0022))
      } else {
        transform.x -= event.deltaX
        transform.y -= event.deltaY
        userAdjusted = true
        clampTransform()
        applyTransform()
      }
    },
    { passive: false }
  )

  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    if (event.target.closest('.node') || event.target.closest('.node-detail') || event.target.closest('.zoom'))
      return
    drag = { x: event.clientX, y: event.clientY, tx: transform.x, ty: transform.y, moved: false }
    canvas.setPointerCapture?.(event.pointerId)
    canvas.classList.add('dragging')
  })

  canvas.addEventListener('pointermove', (event) => {
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) > 3) {
      drag.moved = true
    }
    if (!drag.moved) return
    transform.x = drag.tx + dx
    transform.y = drag.ty + dy
    userAdjusted = true
    clampTransform()
    applyTransform()
  })

  function endDrag(event) {
    if (!drag) return
    suppressClick = drag.moved
    drag = null
    canvas.classList.remove('dragging')
    try {
      canvas.releasePointerCapture?.(event.pointerId)
    } catch {
      // The pointer may already be released by the host.
    }
    window.setTimeout(() => {
      suppressClick = false
    }, 0)
  }

  canvas.addEventListener('pointerup', endDrag)
  canvas.addEventListener('pointercancel', endDrag)
  canvas.addEventListener('dblclick', (event) => {
    if (event.target.closest('.node') || event.target.closest('.node-detail')) return
    fit()
  })

  const resizeObserver = new ResizeObserver(() => {
    if (!hasLayout()) return
    const nextMode =
      canvas.getBoundingClientRect().width < VERTICAL_MAX_WIDTH ? 'vertical' : 'horizontal'
    if (nextMode !== mode) {
      update(snapshot ?? { nodes: [], edges: [] }, lastOptions)
      return
    }
    if (userAdjusted) {
      clampTransform()
      applyTransform()
    } else {
      fit()
    }
  })
  resizeObserver.observe(canvas)

  return { update, fit, zoomBy, select, nodeElement, hasLayout }
}
