import { isAttemptId } from './runtime-contract.js'
import { characterEnd, textBoundary } from './text-boundary.js'

const PAGE_SIZE = 8192
// Zero opens the latest result; every other cursor reserves 32 bits for its UTF-16 index.
const ATTEMPT_STRIDE = 2 ** 32
const MAX_RESULTS_PER_PARENT = 16

// One mount owns the text. The dispatcher decides which completions are eligible to save.
export function createBackgroundResults(registry) {
  let parents = new WeakMap()

  function owns(parent, taskId, claim) {
    try {
      return parent.session.id === claim.parentId && registry.lookup(claim.childId) === claim
        && registry.identityOf?.(claim.childId)?.taskId === taskId
    } catch {
      return false
    }
  }

  function save(parent, taskId, claim, attemptId, text) {
    if (!parents || !text || !owns(parent, taskId, claim)) return false
    const results = parents.get(parent) ?? new Map()
    results.delete(taskId)
    results.set(taskId, { claim, attemptId, text })
    if (results.size > MAX_RESULTS_PER_PARENT) results.delete(results.keys().next().value)
    parents.set(parent, results)
    return true
  }

  function read(parent, taskId, offset = 0) {
    const saved = parents?.get(parent)?.get(taskId)
    if (!saved || !Number.isSafeInteger(offset) || offset < 0) return
    const { claim, attemptId, text } = saved
    const { childId } = claim
    const totalLength = text.length
    if (attemptId !== undefined && !isAttemptId(attemptId)) return
    const base = attemptId === undefined ? 0 : (Number(attemptId.slice(1)) - 1) * ATTEMPT_STRIDE
    const start = offset === 0 ? 0 : offset - base
    if (!Number.isSafeInteger(base + totalLength) || (offset !== 0 && start <= 0)
      || start >= totalLength || textBoundary(text, start) !== start) return
    if (!owns(parent, taskId, claim)) return
    const end = characterEnd(text, PAGE_SIZE, start)
    return {
      taskId, childId, ...(attemptId === undefined ? {} : { attemptId }), offset, totalLength,
      ...(end < totalLength ? { nextOffset: base + end } : {}),
      text: text.slice(start, end),
    }
  }

  function dispose() {
    parents = undefined
  }

  return { save, read, dispose }
}
