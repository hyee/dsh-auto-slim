// The communication surface is agent-scoped; the progress hook lives on the plugin context.
const sources = new WeakMap()

export function bindRunningTaskReview(agent, readRoute, read) {
  const session = agent.session
  const source = () => {
    if (agent.session !== session) return
    const route = readRoute()
    if (route !== 'native' && route !== 'ptc') return
    try {
      const items = read()
      if (Array.isArray(items)) return items
    } catch {} // An unavailable review is not an empty review; activity can still be reported.
  }
  sources.set(agent, source)
  return () => {
    if (sources.get(agent) === source) sources.delete(agent)
  }
}

export function runningTaskSource(agent) {
  return sources.get(agent)
}

export function reviewLabel({ role, childId, attemptId }) {
  return `${role} (childId: ${childId}) ${attemptId}`
}
