// Offsets are UTF-16 code units. Back up only if the cut would split a pair.
export function textBoundary(text, end) {
  return text.codePointAt(end - 1) > 0xffff ? end - 1 : end
}

// Budgets count Unicode code points; start and the returned end are UTF-16 offsets.
export function characterEnd(text, limit, start = 0) {
  if (limit <= 0) return start
  if (text.length - start <= limit) return text.length
  let end = start
  for (const character of text.slice(start)) {
    end += character.length
    if (--limit === 0) break
  }
  return end
}

export function characterCount(text, start = 0) {
  let count = 0
  for (const _ of text.slice(start)) count++
  return count
}
