export function extractText(output) {
  if (!Array.isArray(output)) return undefined
  return output
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function tableCells(line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim())
}

function isToolList(value) {
  return value.split(/[,，、]/).every(part => {
    const item = part.trim()
    return /^[\w.:-]+$/.test(item) || item.split(/\s+/).every(name => /^`[\w.:-]+`$/.test(name))
  })
}

export function isEmptyCompletion(text) {
  const body = text.trim().replace(/^任务简报：[ \t]*\S.*\r?\n\s*/, '')
  if (!body) return true
  const headerEnd = body.indexOf('\n')
  if (headerEnd === -1) return false
  const header = tableCells(body.slice(0, headerEnd))
  if (header.length !== 2 || header[0] !== '分组' || header[1] !== '工具') return false
  const [divider, ...rows] = body.slice(headerEnd + 1).split('\n').map(tableCells)
  return divider.length === 2 && divider.every(cell => /^:?-{3,}:?$/.test(cell))
    && rows.some(([group]) => group === '内置工具')
    && rows.every(row => row.length === 2 && row[0] && isToolList(row[1]))
}

export function classifyDelivery(output) {
  const text = extractText(output)
  if (text === undefined) return { kind: 'unknown' }
  return { kind: isEmptyCompletion(text) ? 'empty' : 'present', text }
}
