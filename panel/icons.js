/** Inline stroke icons, drawn like Lucide at a 24px grid and colored by currentColor. */

const NS = 'http://www.w3.org/2000/svg'

const PATHS = {
  filter: ['M3 5h18', 'M6 12h12', 'M10 19h4'],
  fit: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
  refresh: ['M20.5 12a8.5 8.5 0 1 1-2.5-6', 'M20.5 3.5V9H15'],
  chevron: ['m6 9 6 6 6-6'],
  close: ['M6 6l12 12', 'M18 6 6 18'],
  back: ['M19 12H5', 'm12 19-7-7 7-7'],
  bot: [
    'M12 8V5',
    'M8.5 5h7',
    'M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z',
    'M9 13h.01',
    'M15 13h.01',
    'M9.5 17h5'
  ],
  agent: [
    'M12 3v3',
    'M8 6h8a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4z',
    'M9 12h.01',
    'M15 12h.01'
  ],
  wrench: [
    'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.8 2.8-2.1-2.1 2.9-3.7z'
  ],
  alert: ['M12 9v4', 'M12 17h.01', 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z'],
  check: ['m4 12 5 5L20 6'],
  clock: ['M12 6v6l4 2', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z'],
  coins: ['M9 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12z', 'M15 22a6 6 0 1 0 0-12 6 6 0 0 0 0 12z'],
  user: ['M20 21a8 8 0 1 0-16 0', 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'],
  message: ['M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z'],
  thinking: [
    'M12 3a6 6 0 0 0-6 6c0 2 .8 3 1.3 4.5.3.9.2 1.8-.3 2.5h10c-.5-.7-.6-1.6-.3-2.5C17.2 12 18 11 18 9a6 6 0 0 0-6-6z',
    'M9 18h6',
    'M10 22h4'
  ],
  branch: [
    'M6 3v12a3 3 0 0 0 3 3h9',
    'M18 3v3a3 3 0 0 1-3 3H6',
    'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'
  ],
  copy: ['M8 8h10v12H8z', 'M6 16H4V4h12v2'],
  node: [
    'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M9 6h5a4 4 0 0 1 4 4v5'
  ],
  status: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 8v4', 'M12 16h.01'],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v5', 'M12 8h.01'],
  spark: ['M12 3v4', 'M12 17v4', 'M3 12h4', 'M17 12h4', 'm5.6 5.6 2.8 2.8', 'm15.6 15.6 2.8 2.8', 'm18.4 5.6-2.8 2.8', 'm8.4 15.6-2.8 2.8']
}

export function icon(name, size = 14) {
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of PATHS[name] ?? PATHS.node) {
    const path = document.createElementNS(NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}

export function iconButton(name, label, size = 14) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'icon-button'
  button.title = label
  button.setAttribute('aria-label', label)
  button.appendChild(icon(name, size))
  return button
}
