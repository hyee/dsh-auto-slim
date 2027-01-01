// Host Entry also shares its callbacks with other consumers. Direct dispatchers
// need the same boundary, not a second wrapper around an already isolated sink.
const contained = new WeakSet()

export function containProgressObserver(observer) {
  if (typeof observer !== 'function') return undefined
  if (contained.has(observer)) return observer
  function notify(event) {
    try {
      const result = observer(event)
      if (result !== null && (typeof result === 'object' || typeof result === 'function')
        && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {})
      }
    } catch {
      // Only an observational callback may fail without affecting dispatch.
    }
  }
  contained.add(notify)
  return notify
}
