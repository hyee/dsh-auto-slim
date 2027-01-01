// A host may accept a registration without returning a disposer. Keep the
// registration bit independent of the optional lift, and private to this slot.
export function createToolRegistration() {
  let registered = false
  let lift

  function register(tools, definition) {
    if (registered) return
    const handle = tools.register(definition)
    registered = true
    lift = typeof handle === 'function' ? handle : undefined
  }

  function remove() {
    if (!registered) return
    registered = false
    const previous = lift
    lift = undefined
    // A synchronous host notification can already install a new handle here.
    try {
      previous?.()
    } catch {
    }
  }

  return { get registered() { return registered }, register, remove }
}
