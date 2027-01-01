import { characterEnd } from './text-boundary.js'

export function renderStatus(value, limit, fallback, truncationNotice) {
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = fallback
  }
  if (typeof text !== 'string') text = fallback
  const end = characterEnd(text, limit)
  if (end < text.length) text = text.slice(0, end) + truncationNotice
  return [{ type: 'text', text }]
}
