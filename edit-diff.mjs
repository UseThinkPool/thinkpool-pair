// Bridge-local diff primitives. Keep this module self-contained: the npm
// package cannot import the web app's ../src tree.
export const normalizeEditKind = (value) => {
  const kind = typeof value === 'object' ? value?.type : value
  if (kind === 'add' || kind === 'delete' || kind === 'rename') return kind
  return 'update'
}

const splitLines = (value) => {
  if (!value) return []
  const lines = String(value).replace(/\r\n?/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

const fallbackDiff = (before, after) => {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let oldEnd = before.length
  let newEnd = after.length
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  return [
    ...before.slice(0, start).map((text) => ({ type: 'context', text })),
    ...before.slice(start, oldEnd).map((text) => ({ type: 'remove', text })),
    ...after.slice(start, newEnd).map((text) => ({ type: 'add', text })),
    ...before.slice(oldEnd).map((text) => ({ type: 'context', text })),
  ]
}

function lineDiff(before, after, maxDistance = 600) {
  if (!before.length) return after.map((text) => ({ type: 'add', text }))
  if (!after.length) return before.map((text) => ({ type: 'remove', text }))
  const max = Math.min(before.length + after.length, maxDistance)
  const frontier = new Map([[1, 0]])
  const trace = []
  for (let distance = 0; distance <= max; distance++) {
    trace.push(new Map(frontier))
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const down = frontier.get(diagonal + 1) ?? -1
      const right = frontier.get(diagonal - 1) ?? -1
      let oldIndex = diagonal === -distance || (diagonal !== distance && right < down)
        ? Math.max(0, down)
        : Math.max(0, right + 1)
      let newIndex = oldIndex - diagonal
      while (oldIndex < before.length && newIndex < after.length && before[oldIndex] === after[newIndex]) {
        oldIndex++
        newIndex++
      }
      frontier.set(diagonal, oldIndex)
      if (oldIndex < before.length || newIndex < after.length) continue

      const operations = []
      let x = before.length
      let y = after.length
      for (let d = distance; d >= 0; d--) {
        const snapshot = trace[d]
        const k = x - y
        const snapshotDown = snapshot.get(k + 1) ?? -1
        const snapshotRight = snapshot.get(k - 1) ?? -1
        const previousK = k === -d || (k !== d && snapshotRight < snapshotDown) ? k + 1 : k - 1
        const previousX = Math.max(0, snapshot.get(previousK) ?? 0)
        const previousY = previousX - previousK
        while (x > previousX && y > previousY) {
          operations.push({ type: 'context', text: before[x - 1] })
          x--
          y--
        }
        if (d === 0) break
        if (x === previousX) {
          operations.push({ type: 'add', text: after[y - 1] })
          y--
        } else {
          operations.push({ type: 'remove', text: before[x - 1] })
          x--
        }
      }
      return operations.reverse()
    }
  }
  return fallbackDiff(before, after)
}

const previewLine = (type, text = '') => {
  if (type === 'add') return `+${text}`
  if (type === 'remove') return `-${text}`
  if (type === 'context') return ` ${text}`
  return `…${text}`
}

function compactOperations(operations, context = 2, maxLines = 80) {
  const changed = []
  operations.forEach((operation, index) => {
    if (operation.type !== 'context') changed.push(index)
  })
  if (!changed.length) return []

  const ranges = []
  for (const index of changed) {
    const start = Math.max(0, index - context)
    const end = Math.min(operations.length, index + context + 1)
    const previous = ranges.at(-1)
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end)
    else ranges.push({ start, end })
  }

  const compacted = []
  ranges.forEach((range, index) => {
    if (index > 0) compacted.push({ type: 'omit', text: `${range.start - ranges[index - 1].end} unchanged lines` })
    compacted.push(...operations.slice(range.start, range.end))
  })
  if (compacted.length <= maxLines) return compacted

  const head = Math.floor((maxLines - 1) / 2)
  const tail = maxLines - head - 1
  return [
    ...compacted.slice(0, head),
    { type: 'omit', text: `${compacted.length - head - tail} preview lines hidden` },
    ...compacted.slice(-tail),
  ]
}

export function summarizeTextDiff(oldText, newText, options = {}) {
  const operations = lineDiff(splitLines(oldText), splitLines(newText), options.maxDistance)
  const added = operations.reduce((total, operation) => total + (operation.type === 'add' ? 1 : 0), 0)
  const removed = operations.reduce((total, operation) => total + (operation.type === 'remove' ? 1 : 0), 0)
  const lines = compactOperations(operations, options.context ?? 2, options.maxLines ?? 80)
  return {
    added,
    removed,
    lines,
    preview: lines.map((line) => previewLine(line.type, line.text)).join('\n'),
  }
}

// App Server fileChange items carry the authoritative per-file unified diff.
// Prefer it over filesystem snapshots because item/started can arrive after
// Codex has already applied the patch, making both snapshots identical.
export function summarizeUnifiedDiff(value, options = {}) {
  const source = String(value || '')
  if (!source.trim()) return null
  const operations = []
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    if (!line || line.startsWith('diff --git ') || line.startsWith('index ')
      || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@')
      || line === '\\ No newline at end of file') continue
    if (line[0] === '+') operations.push({ type: 'add', text: line.slice(1) })
    else if (line[0] === '-') operations.push({ type: 'remove', text: line.slice(1) })
    else if (line[0] === ' ') operations.push({ type: 'context', text: line.slice(1) })
  }
  const added = operations.reduce((total, operation) => total + (operation.type === 'add' ? 1 : 0), 0)
  const removed = operations.reduce((total, operation) => total + (operation.type === 'remove' ? 1 : 0), 0)
  const lines = compactOperations(operations, options.context ?? 2, options.maxLines ?? 80)
  return {
    added,
    removed,
    lines,
    preview: lines.map((line) => previewLine(line.type, line.text)).join('\n'),
  }
}
