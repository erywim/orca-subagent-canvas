import {
  clock,
  duration,
  modelShort,
  providerLabel,
  relTime,
  roleOf,
  statusLabel,
  tokens
} from './format.js'
import { icon } from './icons.js'

/** The full detail sheet behind one card. Rebuilt on each detail poll, keeping scroll + expansions. */

const expanded = new Set()

function el(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined && text !== null) element.textContent = text
  return element
}

function statusPill(node) {
  const pill = el('span', `pill status-${node.status}`, statusLabel(node.status, node.kind))
  return pill
}

function stat(label, value, options = {}) {
  const box = el('div', 'stat')
  box.appendChild(el('span', 'stat-label', label))
  const text = el('span', `stat-value${options.mono ? ' mono' : ''}`, value)
  if (options.title) text.title = options.title
  box.appendChild(text)
  return box
}

function copyButton(value, focusKey) {
  const button = el('button', 'copy-button')
  button.type = 'button'
  button.title = 'Copy'
  button.setAttribute('aria-label', 'Copy')
  if (focusKey) button.dataset.focus = focusKey
  button.appendChild(icon('copy', 11))
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(value)
      button.classList.add('copied')
      window.setTimeout(() => button.classList.remove('copied'), 900)
    } catch {
      // Clipboard access can be refused in a frame; the text stays selectable.
    }
  })
  return button
}

function activityGlyph(item) {
  if (item.kind === 'user') return 'user'
  if (item.kind === 'assistant') return 'message'
  if (item.kind === 'reasoning') return 'thinking'
  if (item.kind === 'tool') return 'wrench'
  if (item.kind === 'result') return item.status === 'error' ? 'alert' : 'check'
  if (item.kind === 'error' || item.kind === 'approval') return 'alert'
  return 'spark'
}

function activityKey(item, index) {
  return `${item.at ?? 0}|${item.kind}|${item.title}|${index}`
}

function renderActivityItem(item, index) {
  const key = activityKey(item, index)
  const row = el('div', `act act-${item.kind}${item.status === 'error' ? ' act-error' : ''}`)
  const time = el('span', 'act-time', clock(item.at))
  const glyph = el('span', 'act-glyph')
  glyph.appendChild(icon(activityGlyph(item), 12))
  const body = el('div', 'act-body')
  const title = el('div', 'act-title', item.title)
  body.appendChild(title)
  if (item.detail) {
    const detail = el('div', 'act-detail', item.detail)
    if (expanded.has(key)) detail.classList.add('open')
    body.appendChild(detail)
    if (item.detail.length > 160) {
      const more = el('button', 'act-more', expanded.has(key) ? 'Show less' : 'Show more')
      more.type = 'button'
      more.dataset.focus = `act:${index}`
      more.addEventListener('click', () => {
        const open = detail.classList.toggle('open')
        if (open) expanded.add(key)
        else expanded.delete(key)
        more.textContent = open ? 'Show less' : 'Show more'
      })
      body.appendChild(more)
    }
  }
  row.append(time, glyph, body)
  return row
}

function childrenOf(snapshot, id) {
  return (snapshot?.nodes ?? [])
    .filter((node) => node.parentId === id)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
}

export function renderSheet(container, options) {
  const { node, snapshot, detail, loading, error, onClose, onNavigate } = options
  if (!node) {
    container.textContent = ''
    return
  }
  const focused = container.contains(document.activeElement)
    ? document.activeElement?.dataset?.focus ?? null
    : null
  const body = container.querySelector('.sheet-body')
  const scroll = body ? body.scrollTop : 0
  container.textContent = ''

  const head = el('div', 'sheet-head')
  const top = el('div', 'sheet-top')
  const back = el('button', 'icon-button sheet-close')
  back.type = 'button'
  back.title = 'Close'
  back.setAttribute('aria-label', 'Close details')
  back.dataset.focus = 'close'
  back.appendChild(icon('close', 15))
  back.addEventListener('click', onClose)
  top.appendChild(back)
  const heading = el('div', 'sheet-heading')
  const titleRow = el('div', 'sheet-title-row')
  const dot = el('span', `status-dot status-${node.status}`)
  titleRow.append(dot, el('h2', 'sheet-title', node.label))
  heading.appendChild(titleRow)
  const sub = el('div', 'sheet-sub')
  sub.appendChild(el('span', '', roleOf(node)))
  if (node.model) {
    sub.appendChild(el('span', 'dot-sep', '·'))
    sub.appendChild(el('span', 'mono-soft', modelShort(node.model)))
  }
  if (node.mode) {
    sub.appendChild(el('span', 'dot-sep', '·'))
    sub.appendChild(el('span', '', node.mode))
  }
  heading.appendChild(sub)
  top.appendChild(heading)
  top.appendChild(statusPill(node))
  head.appendChild(top)
  if (detail?.path?.length > 1) {
    const path = el('nav', 'sheet-path')
    path.setAttribute('aria-label', 'Subagent path')
    detail.path.forEach((entry, index) => {
      if (index > 0) path.appendChild(el('span', 'path-sep', '›'))
      const current = index === detail.path.length - 1
      const button = el('button', `path-item${current ? ' current' : ''}`, entry.label)
      button.type = 'button'
      button.title = entry.label
      if (!current) button.dataset.focus = `path:${entry.id}`
      if (!current) {
        button.addEventListener('click', () => onNavigate(entry.id))
      } else {
        button.disabled = true
      }
      path.appendChild(button)
    })
    head.appendChild(path)
  }
  container.appendChild(head)

  const newBody = el('div', 'sheet-body')
  container.appendChild(newBody)

  if (error) {
    const callout = el('div', 'callout callout-error')
    callout.appendChild(icon('alert', 14))
    callout.appendChild(el('span', '', error))
    newBody.appendChild(callout)
  }

  const stats = el('div', 'stat-grid')
  stats.appendChild(stat('Status', statusLabel(node.status, node.kind)))
  stats.appendChild(stat('Duration', duration(node.durationMs)))
  if (node.agentType === 'workflow') {
    // A run's members keep their own token split; the card carries the run's total.
    stats.appendChild(stat('Agents', String(node.childCount ?? 0)))
    stats.appendChild(stat('Tokens', tokens(node.tokens?.total ?? 0)))
  } else {
    stats.appendChild(stat('Tokens in', tokens(node.tokens?.input ?? 0)))
    stats.appendChild(stat('Tokens out', tokens(node.tokens?.output ?? 0)))
    stats.appendChild(stat('Steps', String(node.steps ?? 0)))
  }
  stats.appendChild(stat('Tool calls', String(node.toolCalls ?? 0)))
  stats.appendChild(
    stat('Started', node.createdAt ? relTime(node.createdAt) : '—', {
      title: node.createdAt ? new Date(node.createdAt).toLocaleString() : undefined
    })
  )
  stats.appendChild(stat('Updated', node.updatedAt ? relTime(node.updatedAt) : '—'))
  newBody.appendChild(stats)

  if (node.error) {
    const callout = el('div', 'callout callout-error')
    callout.appendChild(icon('alert', 14))
    callout.appendChild(el('span', '', node.error))
    newBody.appendChild(callout)
  }

  const message = node.lastMessage ?? detail?.node?.lastMessage ?? null
  const messageSection = el('section', 'sheet-section')
  messageSection.appendChild(
    el('h3', 'section-title', node.agentType === 'workflow' ? 'Summary' : 'Latest message')
  )
  const messageBox = el('div', 'message-box')
  messageBox.textContent = message || (loading ? 'Loading…' : 'No assistant text yet.')
  if (!message) messageBox.classList.add('muted')
  messageSection.appendChild(messageBox)
  newBody.appendChild(messageSection)

  if (node.agentType !== 'workflow') {
    const activitySection = el('section', 'sheet-section')
    const activityHead = el('div', 'section-head')
    activityHead.appendChild(el('h3', 'section-title', 'Activity'))
    if (detail?.activity?.length) {
      activityHead.appendChild(el('span', 'section-count', String(detail.activity.length)))
    }
    activitySection.appendChild(activityHead)
    if (loading && !detail) {
      const skeleton = el('div', 'skeleton-list')
      for (let index = 0; index < 4; index += 1) {
        const row = el('div', 'skeleton-row')
        row.appendChild(el('span', 'skeleton-dot'))
        const lines = el('div', 'skeleton-lines')
        lines.appendChild(el('span', 'skeleton-line w70'))
        lines.appendChild(el('span', 'skeleton-line w40'))
        row.appendChild(lines)
        skeleton.appendChild(row)
      }
      activitySection.appendChild(skeleton)
    } else if (detail?.activity?.length) {
      const list = el('div', 'activity')
      const ordered = [...detail.activity].reverse()
      ordered.forEach((item, index) => list.appendChild(renderActivityItem(item, index)))
      activitySection.appendChild(list)
    } else {
      activitySection.appendChild(
        el('div', 'muted small pad', loading ? 'Loading activity…' : 'No activity recorded yet.')
      )
    }
    newBody.appendChild(activitySection)
  }

  const children = childrenOf(snapshot, node.id)
  if (children.length > 0) {
    const section = el('section', 'sheet-section')
    section.appendChild(
      el(
        'h3',
        'section-title',
        `${node.agentType === 'workflow' ? 'Agents' : 'Subagents'} (${children.length})`
      )
    )
    const memberRow = (child) => {
      const row = el('button', 'child-row')
      row.type = 'button'
      row.dataset.focus = `child:${child.id}`
      row.appendChild(el('span', `status-dot status-${child.status}`))
      const text = el('span', 'child-text')
      text.appendChild(el('span', 'child-label', child.label))
      text.appendChild(
        el('span', 'child-sub', `${roleOf(child)} · ${statusLabel(child.status, child.kind)}`)
      )
      row.appendChild(text)
      row.appendChild(icon('chevron', 12))
      row.addEventListener('click', () => onNavigate(child.id))
      return row
    }
    const list = el('div', 'child-list')
    if (node.agentType === 'workflow') {
      // Mirror a Workflow run's own shape: phase groups with their members. A member without
      // a phase falls under a neutral heading.
      const groups = new Map()
      for (const child of children) {
        const phase = typeof child.phase === 'string' ? child.phase.trim() : ''
        const key = phase || ''
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(child)
      }
      if (groups.size > 1 || (groups.size === 1 && !groups.has(''))) {
        for (const [phase, members] of groups) {
          const block = el('div', 'phase-block')
          const head = el('div', 'phase-head')
          head.appendChild(el('span', 'phase-title', phase || 'Agents'))
          head.appendChild(el('span', 'phase-count', String(members.length)))
          block.appendChild(head)
          const rows = el('div', 'phase-members')
          for (const child of members) rows.appendChild(memberRow(child))
          block.appendChild(rows)
          list.appendChild(block)
        }
      } else {
        for (const child of children) list.appendChild(memberRow(child))
      }
    } else {
      for (const child of children) list.appendChild(memberRow(child))
    }
    section.appendChild(list)
    newBody.appendChild(section)
  }

  const meta = el('section', 'sheet-section sheet-meta')
  const metaHead = el('div', 'section-head')
  metaHead.appendChild(el('h3', 'section-title', node.agentType === 'workflow' ? 'Workflow' : 'Session'))
  meta.appendChild(metaHead)
  const sessionRow = el('div', 'meta-row')
  sessionRow.appendChild(
    el('span', 'meta-key', node.agentType === 'workflow' ? 'Run ID' : 'Session ID')
  )
  sessionRow.appendChild(el('code', 'meta-value', node.sessionId))
  sessionRow.appendChild(copyButton(node.sessionId, 'copy:session'))
  meta.appendChild(sessionRow)
  const providerRow = el('div', 'meta-row')
  providerRow.appendChild(el('span', 'meta-key', 'Harness'))
  providerRow.appendChild(
    el(
      'span',
      'meta-value',
      node.agentProvider ? `${providerLabel(node.provider)} · ${node.agentProvider}` : providerLabel(node.provider)
    )
  )
  meta.appendChild(providerRow)
  if (node.effort) {
    const effortRow = el('div', 'meta-row')
    effortRow.appendChild(el('span', 'meta-key', 'Reasoning'))
    effortRow.appendChild(el('span', 'meta-value', node.effort))
    meta.appendChild(effortRow)
  }
  if (detail?.transcriptPath) {
    const transcriptRow = el('div', 'meta-row')
    transcriptRow.appendChild(el('span', 'meta-key', 'Transcript'))
    const path = el('code', 'meta-value path-value', detail.transcriptPath)
    path.title = detail.transcriptPath
    transcriptRow.appendChild(path)
    transcriptRow.appendChild(copyButton(detail.transcriptPath, 'copy:transcript'))
    meta.appendChild(transcriptRow)
  }
  if (detail?.turnCount !== undefined && node.agentType !== 'workflow') {
    const turnsRow = el('div', 'meta-row')
    turnsRow.appendChild(el('span', 'meta-key', 'Turns'))
    turnsRow.appendChild(el('span', 'meta-value', String(detail.turnCount)))
    meta.appendChild(turnsRow)
  }
  newBody.appendChild(meta)

  if (loading && detail) {
    const refreshing = el('div', 'sheet-refreshing', 'Refreshing…')
    newBody.appendChild(refreshing)
  }

  newBody.scrollTop = scroll
  if (focused) {
    const target = container.querySelector(`[data-focus="${cssEscape(focused)}"]`)
    target?.focus({ preventScroll: true })
  }
}

function cssEscape(value) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return String(value).replace(/["\\]/g, '\\$&')
}
