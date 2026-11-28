import { createCanvasView } from './canvas.js'
import { providerLabel, relTime, statusLabel } from './format.js'
import { icon, iconButton } from './icons.js'
import { renderSheet } from './sheet.js'

/** Panel shell: event-driven refreshes with a slow safety poll, header, session picker, empty states and the detail sheet. */

/**
 * The worker watches Orca's layout/record stores and the harness transcripts with file
 * notifications and pushes `canvas.invalidate`, so this poll is only a fallback for missed
 * events and for time-based state such as an agent going stale.
 */
const POLL_MS = 10000
const DETAIL_POLL_MS = 2200
// v2: the earlier key was set while testing the filter; start readers with finished cards shown.
const HIDE_KEY = 'subagent-canvas.hideFinished.v2'

const orcaApi = window.orca
const refs = {
  header: document.getElementById('header'),
  stage: document.getElementById('stage'),
  canvas: document.getElementById('canvas'),
  world: document.getElementById('world'),
  edges: document.getElementById('edges'),
  nodes: document.getElementById('nodes'),
  zoom: document.getElementById('zoom'),
  empty: document.getElementById('empty'),
  picker: document.getElementById('picker'),
  sheet: document.getElementById('sheet'),
  scrim: document.getElementById('sheet-scrim'),
  footer: document.getElementById('footer')
}

const state = {
  snapshot: null,
  pinned: null,
  selectedId: null,
  detail: null,
  detailLoading: false,
  detailError: null,
  sheetOpen: false,
  pickerOpen: false,
  /** Workflow run cards the person opened in place; members stay in the snapshot either way. */
  expandedWorkflows: new Set(),
  hideFinished: readHidePreference(),
  connected: true,
  connectionError: null,
  fetching: false,
  /** A refresh arrived while a request was in flight; run it when that one settles. */
  queuedFetch: false,
  /** The queued refresh bypasses the worker's host caches (workspace or tab layout changed). */
  queuedForce: false,
  requestSeq: 0,
  workspaceKey: null,
  detailToken: 0,
  detailTimer: null,
  pollTimer: null,
  lastUpdateTick: 0
}

let canvasView = null
let headerEls = null
let footerEls = null
let sheetRenderKey = ''

function readHidePreference() {
  try {
    return window.localStorage.getItem(HIDE_KEY) === '1'
  } catch {
    return false
  }
}

function writeHidePreference() {
  try {
    window.localStorage.setItem(HIDE_KEY, state.hideFinished ? '1' : '0')
  } catch {
    // A frame without storage keeps the choice for this run only.
  }
}

function el(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined && text !== null) element.textContent = text
  return element
}

function buildHeader() {
  refs.header.textContent = ''
  const top = el('div', 'header-top')
  const eyebrow = el('span', 'eyebrow', 'Subagents')
  const live = el('span', 'live-badge')
  live.id = 'live-badge'
  const liveDot = el('span', 'live-dot')
  const liveLabel = el('span', '', 'Connecting')
  liveLabel.id = 'live-label'
  live.append(liveDot, liveLabel)
  top.append(eyebrow, live)

  const spacer = el('span', 'header-spacer')
  top.appendChild(spacer)

  const filter = iconButton('filter', 'Hide finished subagents')
  filter.id = 'filter-button'
  filter.addEventListener('click', () => {
    state.hideFinished = !state.hideFinished
    writeHidePreference()
    renderHeader()
    renderCanvas()
  })
  const fit = iconButton('fit', 'Fit the canvas')
  fit.addEventListener('click', () => canvasView?.fit())
  const refresh = iconButton('refresh', 'Refresh now')
  refresh.addEventListener('click', () => fetchSnapshot({ force: true }))
  top.append(filter, fit, refresh)

  const sessionRow = el('div', 'session-row')
  const sessionButton = el('button', 'session-button')
  sessionButton.type = 'button'
  sessionButton.id = 'session-button'
  sessionButton.setAttribute('aria-haspopup', 'listbox')
  sessionButton.setAttribute('aria-expanded', 'false')
  sessionButton.addEventListener('click', () => {
    if (state.pickerOpen) closePicker()
    else openPicker()
  })
  const sessionDot = el('span', 'status-dot status-inactive')
  sessionDot.id = 'session-dot'
  const sessionText = el('span', 'session-text')
  const sessionTitle = el('span', 'session-title', 'Looking for a session…')
  sessionTitle.id = 'session-title'
  const sessionSub = el('span', 'session-sub', 'Reading the open workspace')
  sessionSub.id = 'session-sub'
  sessionText.append(sessionTitle, sessionSub)
  const chevron = el('span', 'session-chevron')
  chevron.appendChild(icon('chevron', 13))
  sessionButton.append(sessionDot, sessionText, chevron)

  const counts = el('div', 'counts')
  counts.id = 'counts'
  sessionRow.append(sessionButton, counts)
  refs.header.append(top, sessionRow)

  const banner = el('div', 'banner')
  banner.id = 'banner'
  banner.hidden = true
  refs.header.appendChild(banner)
  headerEls = {
    live,
    liveLabel,
    filter,
    sessionButton,
    sessionDot,
    sessionTitle,
    sessionSub,
    counts,
    banner
  }
}

function buildFooter() {
  refs.footer.textContent = ''
  const legend = el('div', 'legend')
  for (const [status, label] of [
    ['working', 'Working'],
    ['blocked', 'Needs you'],
    ['done', 'Done'],
    ['failed', 'Failed'],
    ['inactive', 'Inactive']
  ]) {
    const item = el('span', 'legend-item')
    item.appendChild(el('span', `legend-dot status-${status}`))
    item.appendChild(el('span', '', label))
    legend.appendChild(item)
  }
  const right = el('div', 'footer-right')
  const updated = el('span', 'updated', 'Waiting for Orca')
  updated.id = 'updated'
  right.appendChild(updated)
  refs.footer.append(legend, right)
  footerEls = { updated }
}

function buildStageChrome() {
  refs.zoom.textContent = ''
  const zoomOut = el('button', 'zoom-button', '−')
  zoomOut.type = 'button'
  zoomOut.title = 'Zoom out'
  zoomOut.setAttribute('aria-label', 'Zoom out')
  zoomOut.addEventListener('click', () => canvasView?.zoomBy(0.88))
  const level = el('span', 'zoom-level', '100%')
  level.id = 'zoom-level'
  const zoomIn = el('button', 'zoom-button', '+')
  zoomIn.type = 'button'
  zoomIn.title = 'Zoom in'
  zoomIn.setAttribute('aria-label', 'Zoom in')
  zoomIn.addEventListener('click', () => canvasView?.zoomBy(1.14))
  const fit = el('button', 'zoom-button zoom-fit')
  fit.type = 'button'
  fit.title = 'Fit'
  fit.setAttribute('aria-label', 'Fit the canvas')
  fit.appendChild(icon('fit', 12))
  fit.addEventListener('click', () => canvasView?.fit())
  refs.zoom.append(zoomOut, level, zoomIn, fit)

  canvasView = createCanvasView({
    canvas: refs.canvas,
    world: refs.world,
    edgeLayer: refs.edges,
    nodeLayer: refs.nodes,
    onSelect: (id) => {
      if (id) openSheet(id)
    },
    onToggleWorkflow: (id) => toggleWorkflow(id)
  })

  refs.scrim.addEventListener('click', closeSheet)
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    if (state.pickerOpen) {
      closePicker()
      event.preventDefault()
      return
    }
    if (state.sheetOpen) {
      closeSheet()
      event.preventDefault()
    }
  })
  document.addEventListener('pointerdown', (event) => {
    if (!state.pickerOpen) return
    if (refs.picker.contains(event.target)) return
    if (headerEls?.sessionButton.contains(event.target)) return
    closePicker()
  })
  document.addEventListener('visibilitychange', () => {
    renderHeader()
    if (document.visibilityState === 'visible') {
      fetchSnapshot()
      if (state.sheetOpen) scheduleDetail(300)
    } else {
      clearTimeout(state.pollTimer)
      clearTimeout(state.detailTimer)
      state.detailTimer = null
    }
  })
  window.addEventListener('resize', () => {
    if (state.pickerOpen) positionPicker()
    updateZoomLevel()
  })
}

function updateZoomLevel() {
  const level = document.getElementById('zoom-level')
  if (!level) return
  const scale = Number(refs.canvas.dataset.scale ?? '1')
  level.textContent = `${Math.round(scale * 100)}%`
}

async function fetchSnapshot({ force = false, queue = false } = {}) {
  if (!orcaApi?.plugin?.request) {
    state.connected = false
    state.connectionError = 'This page must run inside Orca. Open the panel from the Subagents sidebar icon.'
    render()
    return
  }
  if (state.fetching) {
    // Never drop a user action (pin, unpin, retry) or a push notification just because a poll
    // is in flight: run it as soon as the current request settles, and skip applying that older
    // answer below.
    if (force || queue) {
      state.queuedFetch = true
      state.queuedForce = state.queuedForce || force
    }
    return
  }
  state.fetching = true
  const request = {
    seq: ++state.requestSeq,
    pinned: state.pinned ? { ...state.pinned } : null
  }
  try {
    const snapshot = await orcaApi.plugin.request('canvas.snapshot', {
      session: request.pinned,
      force
    })
    if (request.seq !== state.requestSeq) return
    if (!samePin(request.pinned, state.pinned)) {
      state.queuedFetch = true
      state.queuedForce = true
      return
    }
    state.connected = true
    state.connectionError = null
    applySnapshot(snapshot, request)
  } catch (error) {
    if (request.seq !== state.requestSeq) return
    state.connected = false
    state.connectionError = error?.message ?? 'The plugin worker did not answer.'
    render()
  } finally {
    state.fetching = false
    if (state.queuedFetch) {
      const nextForce = state.queuedForce
      state.queuedFetch = false
      state.queuedForce = false
      fetchSnapshot({ force: nextForce })
    } else {
      schedulePoll()
    }
    updateZoomLevel()
  }
}

function samePin(a, b) {
  return (a?.provider ?? null) === (b?.provider ?? null) && (a?.id ?? null) === (b?.id ?? null)
}

function schedulePoll() {
  clearTimeout(state.pollTimer)
  if (document.visibilityState === 'hidden') return
  state.pollTimer = window.setTimeout(
    () => fetchSnapshot(),
    state.connected ? POLL_MS : 3000
  )
}

function applySnapshot(snapshot, request = null) {
  const nextWorkspace = snapshot?.workspace?.id ?? null
  if (state.workspaceKey !== null && nextWorkspace !== state.workspaceKey) {
    closeSheet()
    closePicker()
    state.pinned = null
    state.selectedId = null
    state.expandedWorkflows.clear()
    // This answer was fetched for the previous workspace (and possibly its pin). Showing it
    // under the new workspace would draw the wrong tree, so fetch again instead.
    if (request?.pinned) {
      state.queuedFetch = true
      state.queuedForce = true
      return
    }
  }
  state.workspaceKey = nextWorkspace
  state.snapshot = snapshot
  pruneExpandedWorkflows(snapshot)
  if (!snapshot) {
    render()
    return
  }
  if (state.pinned && snapshot.selection?.mode !== 'pinned') {
    // The pinned session is gone; follow the on-screen chats again.
    state.pinned = null
  }
  if (state.selectedId && !findNode(state.selectedId)) {
    closeSheet()
  }
  render()
  if (state.sheetOpen) {
    renderSheetNow()
    scheduleDetail()
  }
}

function findNode(id) {
  return state.snapshot?.nodes?.find((node) => node.id === id) ?? null
}

/** The Workflow run card a hidden member belongs to, for opening it on the canvas. */
function workflowAncestorOf(node) {
  let cursor = node
  const guard = new Set()
  while (cursor?.parentId && !guard.has(cursor.id)) {
    guard.add(cursor.id)
    const parent = findNode(cursor.parentId)
    if (!parent) return null
    if (parent.agentType === 'workflow') return parent
    cursor = parent
  }
  return null
}

/** Expansion lasts while the run exists, but a run that left the snapshot must not linger. */
function pruneExpandedWorkflows(snapshot) {
  const workflows = new Set(
    (snapshot?.nodes ?? [])
      .filter((node) => node.agentType === 'workflow')
      .map((node) => node.id)
  )
  for (const id of state.expandedWorkflows) {
    if (!workflows.has(id)) state.expandedWorkflows.delete(id)
  }
}

function toggleWorkflow(id) {
  const node = findNode(id)
  if (!node || node.agentType !== 'workflow') return
  if (state.expandedWorkflows.has(id)) state.expandedWorkflows.delete(id)
  else state.expandedWorkflows.add(id)
  renderCanvas()
}

function rootNodes() {
  const snapshot = state.snapshot
  if (!snapshot) return []
  const nodes = snapshot.nodes ?? []
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const roots = []
  const add = (id) => {
    const node = id ? byId.get(id) : null
    if (node && !roots.includes(node)) roots.push(node)
  }
  for (const id of snapshot.rootIds ?? []) add(id)
  add(snapshot.rootId)
  for (const node of nodes) {
    if (node.kind === 'session' && !roots.includes(node)) roots.push(node)
  }
  return roots
}

function rootNode() {
  return rootNodes()[0] ?? null
}

/** The session root a card belongs to, for detail requests on a multi-root canvas. */
function treeRootId(node) {
  let cursor = node
  const guard = new Set()
  while (cursor?.parentId && !guard.has(cursor.id)) {
    guard.add(cursor.id)
    const parent = findNode(cursor.parentId)
    if (!parent) break
    cursor = parent
  }
  return cursor?.id ?? state.snapshot?.rootId ?? null
}

function render() {
  renderHeader()
  renderCanvas()
  renderEmpty()
  renderBanner()
  if (state.pickerOpen) renderPicker()
  if (state.sheetOpen) renderSheetNow()
}

function renderCanvas() {
  canvasView.update(state.snapshot ?? { nodes: [], edges: [] }, {
    hideFinished: state.hideFinished,
    selectedId: state.selectedId,
    expandedWorkflows: state.expandedWorkflows
  })
}

function renderHeader() {
  if (!headerEls) return
  const snapshot = state.snapshot
  const roots = rootNodes()
  const root = roots[0] ?? null
  const liveVisible = !document.hidden && state.connected
  headerEls.live.classList.toggle('is-live', liveVisible)
  headerEls.live.classList.toggle('is-offline', !state.connected)
  headerEls.liveLabel.textContent = document.hidden
    ? 'Paused'
    : state.connected
      ? 'Live'
      : 'Offline'
  headerEls.filter.classList.toggle('is-active', state.hideFinished)
  headerEls.filter.title = state.hideFinished
    ? 'Show finished subagents'
    : 'Hide finished subagents'
  headerEls.filter.setAttribute('aria-label', headerEls.filter.title)

  const onScreen = snapshot?.selection?.scope === 'visible'
  const title =
    roots.length > 1
      ? `${roots.length} ${onScreen ? 'sessions on screen' : 'open sessions'}`
      : root?.label ?? snapshot?.workspace?.name ?? 'No session'
  headerEls.sessionTitle.textContent = title
  headerEls.sessionTitle.title = roots.length > 1
    ? roots.map((node) => node.label).join('\n')
    : title
  let sub = 'No agent session open'
  if (roots.length > 0) {
    const active = snapshot.activeCount ?? 0
    const total = snapshot.totalCount ?? 0
    const providers = [...new Set(roots.map((node) => node.provider))]
    const parts = [
      providers.length > 1 ? providers.map(providerLabel).join(' + ') : providerLabel(providers[0])
    ]
    if (roots.length > 1) parts.push(`${roots.length} sessions`)
    parts.push(`${active} active`)
    parts.push(`${total} ${total === 1 ? 'subagent' : 'subagents'}`)
    sub = parts.join(' · ')
  } else if (snapshot?.workspace) {
    sub = snapshot.workspace.branch
      ? `${snapshot.workspace.name} · ${snapshot.workspace.branch}`
      : snapshot.workspace.name
  } else if (!state.connected) {
    sub = 'Worker offline'
  }
  headerEls.sessionSub.textContent = sub
  headerEls.sessionSub.title = snapshot?.selection?.reason
    ? `Selection: ${snapshot.selection.reason}`
    : ''
  headerEls.sessionDot.className = `status-dot status-${root?.status ?? 'inactive'}`
  headerEls.sessionButton.classList.toggle('pinned', snapshot?.selection?.mode === 'pinned')

  headerEls.counts.textContent = ''
  if (roots.length > 0) {
    const total = snapshot.totalCount ?? 0
    const active = snapshot.activeCount ?? 0
    headerEls.counts.append(
      countChip(String(active), 'active', active > 0 ? 'working' : 'inactive'),
      countChip(String(total), 'total', 'muted')
    )
  }
}

function countChip(value, label, tone) {
  const chip = el('span', `count-chip tone-${tone}`)
  chip.appendChild(el('b', '', value))
  chip.appendChild(el('span', '', label))
  return chip
}

function renderBanner() {
  if (!headerEls) return
  const snapshot = state.snapshot
  const nodes = snapshot?.nodes ?? []
  const message =
    state.connectionError ??
    snapshot?.error ??
    (nodes.length > 0 ? snapshot?.notice : null)
  if (!message) {
    headerEls.banner.hidden = true
    headerEls.banner.textContent = ''
    return
  }
  headerEls.banner.textContent = ''
  headerEls.banner.hidden = false
  headerEls.banner.classList.toggle('is-error', Boolean(state.connectionError || snapshot?.error))
  const glyph = el('span', 'banner-icon')
  glyph.appendChild(icon(state.connectionError || snapshot?.error ? 'alert' : 'info', 12))
  headerEls.banner.append(glyph, el('span', 'banner-text', message))
  if (state.connectionError) {
    const retry = el('button', 'banner-retry', 'Retry')
    retry.type = 'button'
    retry.addEventListener('click', () => fetchSnapshot({ force: true }))
    headerEls.banner.appendChild(retry)
  }
}

function renderEmpty() {
  const snapshot = state.snapshot
  const nodes = snapshot?.nodes ?? []
  if (nodes.length > 0) {
    refs.empty.hidden = true
    refs.empty.textContent = ''
    refs.canvas.classList.add('has-content')
    return
  }
  refs.canvas.classList.remove('has-content')
  refs.empty.hidden = false
  refs.empty.textContent = ''

  const card = el('div', 'empty-card')
  const art = el('div', 'empty-art')
  art.appendChild(icon(state.connectionError ? 'alert' : 'node', 26))
  card.appendChild(art)

  let title = 'No agent session open'
  let description =
    snapshot?.notice ??
    'Open a DeepSeek Harness or Claude Code session in this workspace, then come back.'
  let actionLabel = null
  let action = null

  if (!snapshot) {
    title = 'Waiting for Orca'
    description = state.connectionError ?? 'The canvas reads the session you have open.'
    if (state.connectionError) {
      actionLabel = 'Retry'
      action = () => fetchSnapshot({ force: true })
    }
  } else if (!snapshot.workspace) {
    title = 'No workspace open'
    description = 'Open a project or worktree to see the subagents of its sessions.'
    actionLabel = 'Refresh'
    action = () => fetchSnapshot({ force: true })
  } else if (snapshot.error) {
    title = 'Canvas unavailable'
    description = snapshot.error
    actionLabel = 'Retry'
    action = () => fetchSnapshot({ force: true })
  } else if (snapshot.workspace.hostId && snapshot.workspace.hostId !== 'local') {
    title = 'This workspace is on another machine'
    description =
      snapshot.notice ??
      'Subagent Canvas reads the session transcripts saved on this machine.'
  } else if (snapshot.notice) {
    title = snapshot.notice.startsWith('No ~/.dsh')
      ? 'No session store found'
      : snapshot.notice.startsWith('No agent chat is on screen')
        ? 'Nothing on screen'
        : snapshot.notice.startsWith('The agent chat on screen is not a')
          ? 'Unsupported chat'
          : snapshot.notice.startsWith('The chat on screen')
            ? 'No readable transcript'
            : 'No session found'
    description = snapshot.notice
    if (snapshot.sessions?.length > 0) {
      actionLabel = 'Choose a session'
      action = openPicker
    } else {
      actionLabel = 'Refresh'
      action = () => fetchSnapshot({ force: true })
    }
  } else {
    title = 'No session found'
  }

  card.appendChild(el('h2', 'empty-title', title))
  card.appendChild(el('p', 'empty-desc', description))
  if (actionLabel && action) {
    const button = el('button', 'empty-action', actionLabel)
    button.type = 'button'
    button.addEventListener('click', action)
    card.appendChild(button)
  }
  refs.empty.appendChild(card)
}

function openPicker() {
  if (!state.snapshot) return
  state.pickerOpen = true
  refs.picker.hidden = false
  headerEls?.sessionButton.setAttribute('aria-expanded', 'true')
  renderPicker()
  positionPicker()
}

function closePicker() {
  if (!state.pickerOpen) return
  state.pickerOpen = false
  refs.picker.hidden = true
  refs.picker.textContent = ''
  headerEls?.sessionButton.setAttribute('aria-expanded', 'false')
}

function positionPicker() {
  const headerHeight = refs.header.getBoundingClientRect().height
  refs.picker.style.top = `${Math.max(4, headerHeight - 4)}px`
}

function renderPicker() {
  refs.picker.textContent = ''
  const snapshot = state.snapshot
  const head = el('div', 'picker-head')
  head.appendChild(el('span', 'picker-title', 'Sessions in this workspace'))
  const close = el('button', 'icon-button')
  close.type = 'button'
  close.title = 'Close'
  close.setAttribute('aria-label', 'Close session picker')
  close.appendChild(icon('close', 12))
  close.addEventListener('click', closePicker)
  head.appendChild(close)
  refs.picker.appendChild(head)

  const onScreen = snapshot?.selection?.scope === 'visible'
  const auto = el('button', `picker-item${state.pinned ? '' : ' current'}`)
  auto.type = 'button'
  const autoGlyph = el('span', 'picker-glyph')
  autoGlyph.appendChild(icon('spark', 14))
  const autoText = el('span', 'picker-text')
  autoText.appendChild(
    el('span', 'picker-label', onScreen ? 'Sessions on screen' : 'All open sessions')
  )
  autoText.appendChild(
    el(
      'span',
      'picker-sub',
      onScreen
        ? 'One root per visible chat tab, split panes included'
        : 'One root per session Orca reports in this workspace'
    )
  )
  auto.append(autoGlyph, autoText)
  if (!state.pinned) auto.appendChild(checkMark())
  auto.addEventListener('click', () => {
    state.pinned = null
    closePicker()
    fetchSnapshot({ force: true })
  })
  refs.picker.appendChild(auto)

  const choices = snapshot?.sessions ?? []
  if (choices.length === 0) {
    refs.picker.appendChild(
      el('div', 'picker-empty', 'No sessions found for this workspace yet.')
    )
    return
  }
  const divider = el('div', 'picker-divider')
  divider.appendChild(el('span', '', 'Recent sessions'))
  refs.picker.appendChild(divider)
  const list = el('div', 'picker-list')
  for (const choice of choices) {
    const current =
      state.pinned?.provider === choice.provider &&
      state.pinned?.id === choice.id
    const item = el('button', `picker-item${current ? ' current' : ''}`)
    item.type = 'button'
    item.appendChild(el('span', `status-dot status-${choice.status}`))
    const text = el('span', 'picker-text')
    const label = el('span', 'picker-label', choice.title || 'Untitled session')
    label.title = choice.title || ''
    text.appendChild(label)
    const meta = el('span', 'picker-sub')
    const parts = []
    if (choice.visible) parts.push('On screen')
    parts.push(providerLabel(choice.provider))
    if (choice.subagents > 0) {
      parts.push(`${choice.subagents} ${choice.subagents === 1 ? 'subagent' : 'subagents'}`)
    }
    if (choice.updatedAt) parts.push(relTime(choice.updatedAt))
    meta.textContent = parts.join(' · ')
    text.appendChild(meta)
    item.appendChild(text)
    if (choice.running) {
      const running = el('span', 'picker-running', statusLabel(choice.status, 'subagent'))
      item.appendChild(running)
    }
    if (current) item.appendChild(checkMark())
    item.addEventListener('click', () => {
      state.pinned = { provider: choice.provider, id: choice.id }
      state.selectedId = null
      closeSheet()
      closePicker()
      fetchSnapshot({ force: true })
    })
    list.appendChild(item)
  }
  refs.picker.appendChild(list)
}

function checkMark() {
  const check = el('span', 'picker-check')
  check.appendChild(icon('check', 12))
  return check
}

function openSheet(id) {
  const node = findNode(id)
  if (!node) return
  state.selectedId = id
  // A member chosen from the run's sheet lives behind a collapsed run card; open the card so
  // the selected member is visible on the canvas too.
  const run = node.hidden === true ? workflowAncestorOf(node) : null
  if (run) {
    state.expandedWorkflows.add(run.id)
    renderCanvas()
  }
  state.sheetOpen = true
  state.detail = null
  state.detailError = null
  state.detailLoading = true
  sheetRenderKey = ''
  canvasView?.select(id)
  closePicker()
  refs.sheet.hidden = false
  refs.scrim.hidden = false
  refs.sheet.classList.remove('open')
  window.requestAnimationFrame(() => refs.sheet.classList.add('open'))
  renderSheetNow()
  refs.sheet.focus({ preventScroll: true })
  loadDetail()
}

function closeSheet() {
  if (!state.sheetOpen) return
  const previousId = state.selectedId
  state.sheetOpen = false
  state.selectedId = null
  state.detail = null
  state.detailError = null
  state.detailLoading = false
  clearTimeout(state.detailTimer)
  state.detailTimer = null
  sheetRenderKey = ''
  canvasView?.select(null)
  refs.sheet.classList.remove('open')
  refs.scrim.hidden = true
  window.setTimeout(() => {
    if (state.sheetOpen) return
    refs.sheet.hidden = true
    refs.sheet.textContent = ''
  }, 170)
  if (previousId) {
    canvasView?.nodeElement(previousId)?.focus({ preventScroll: true })
  }
}

function renderSheetNow() {
  const node = state.selectedId ? findNode(state.selectedId) : null
  if (!node) return
  const lastActivity = state.detail?.activity?.[state.detail.activity.length - 1] ?? null
  const key = JSON.stringify([
    node,
    state.detailLoading,
    state.detailError,
    state.detail?.activity?.length,
    lastActivity,
    state.detail?.node?.lastMessage,
    state.detail?.path?.length
  ])
  if (key === sheetRenderKey) return
  sheetRenderKey = key
  renderSheet(refs.sheet, {
    node,
    snapshot: state.snapshot,
    detail: state.detail,
    loading: state.detailLoading,
    error: state.detailError,
    onClose: closeSheet,
    onNavigate: (nextId) => {
      if (findNode(nextId)) openSheet(nextId)
    }
  })
}

async function loadDetail({ silent = false } = {}) {
  if (!state.sheetOpen || !state.selectedId) return
  const node = findNode(state.selectedId)
  if (!node?.provider) return
  const token = ++state.detailToken
  if (!silent) {
    state.detailLoading = true
    renderSheetNow()
  }
  try {
    if (!orcaApi?.plugin?.request) throw new Error('Orca is not available in this frame.')
    const detail = await orcaApi.plugin.request('canvas.detail', {
      provider: node.provider,
      sessionId: node.id,
      rootId: treeRootId(node)
    })
    if (token !== state.detailToken) return
    state.detail = detail
    state.detailError = null
  } catch (error) {
    if (token !== state.detailToken) return
    state.detailError = error?.message ?? 'The details could not be read.'
  } finally {
    if (token === state.detailToken) {
      state.detailLoading = false
      renderSheetNow()
      scheduleDetail()
    }
  }
}

function scheduleDetail(delay = DETAIL_POLL_MS) {
  // Snapshots arrive on their own schedule; do not let each one push the detail refresh out.
  if (state.detailTimer !== null) return
  if (!state.sheetOpen || document.visibilityState === 'hidden') return
  state.detailTimer = window.setTimeout(() => {
    state.detailTimer = null
    loadDetail({ silent: true })
  }, delay)
}

function tick() {
  if (footerEls?.updated) {
    footerEls.updated.textContent = state.snapshot
      ? `Updated ${relTime(state.snapshot.at)}`
      : state.connected
        ? 'Waiting for Orca'
        : 'Offline'
  }
  updateZoomLevel()
}

function installInvalidateListener() {
  if (!orcaApi?.plugin?.on) return
  orcaApi.plugin.on('canvas.invalidate', (event) => {
    // Workspace and tab-layout changes also need the worker's host caches bypassed; transcript
    // activity only needs a fresh snapshot. The worker already coalesces its posts, so do not
    // throttle here — and always queue behind an in-flight request so the last event of a
    // burst is not lost.
    const force = event?.workspaceChanged === true || event?.layoutChanged === true
    fetchSnapshot({ force, queue: true })
  })
}

buildHeader()
buildFooter()
buildStageChrome()
installInvalidateListener()
render()
fetchSnapshot()
window.setInterval(tick, 1000)
