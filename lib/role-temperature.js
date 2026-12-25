import { temperatureOf } from './runtime-contract.js'

/** rc.4 permits sampling overrides at this pre-prepare hook, but not model selection changes. */
export function mountRoleTemperature(ctx, registry) {
  return ctx.on('agent/request', async ({ agent }, next) => {
    const config = await next()
    const session = agent?.session
    if (session?.header?.origin !== 'subagent' || !config) return config
    const claim = registry.lookup(session.id)
    if (!claim || claim.parentId !== session.header.parentSession
      || registry.activeTaskIdOf(session.id) !== claim.taskId
      || config.provider !== claim.selection.provider || config.model !== claim.selection.model) return config
    const temperature = temperatureOf(claim.temperature)
    return temperature === undefined ? config : { ...config, temperature }
  }, { global: true })
}
