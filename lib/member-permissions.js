export function validateMemberPermissions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('memberPermissions must be an object')
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== null) {
    const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value
    if (Object.getPrototypeOf(proto) !== null || ctor?.name !== 'Object' || ctor.prototype !== proto) {
      throw new TypeError('memberPermissions must be a plain object')
    }
  }

  const safePart = part => part && !/[\s:#\x00-\x1f\x7f]/.test(part)
    && part !== 'prototype' && !Object.hasOwn(Object.prototype, part)
  const isPlainObject = item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const itemProto = Object.getPrototypeOf(item)
    if (itemProto === null) return true
    const ctor = Object.getOwnPropertyDescriptor(itemProto, 'constructor')?.value
    return Object.getPrototypeOf(itemProto) === null && ctor?.name === 'Object' && ctor.prototype === itemProto
  }
  function validTool(id) {
    if (typeof id !== 'string') return false
    const plugin = /^plugin:([^:#]+)#([^:#]+)$/.exec(id)
    if (plugin && !safePart(plugin[1])) return false
    let name = plugin?.[2] ?? id
    if (!safePart(name)) return false
    // Forced-denied ids are accepted structurally so old configs can be loaded and safely stripped on normalize/save.
    if (isForcedDeniedMemberTool(id)) return true
    if (/^mcp__/i.test(name)) {
      const parts = name.split('__')
      if (parts.length !== 3 || name.includes('___') || !safePart(parts[1]) || !safePart(parts[2])) return false
      name = parts[2]
    }
    return !/^(run_code$|slim_auto)/i.test(name)
  }

  for (const group of Reflect.ownKeys(value)) {
    if (!['readOnly', 'librarian', 'designer', 'fixer'].includes(group)) {
      throw new TypeError('Unknown memberPermissions group')
    }
    const selection = value[group]
    if (selection === undefined) continue
    if (!Array.isArray(selection) && !isPlainObject(selection)) {
      throw new TypeError(`memberPermissions.${group} must be an array or an allow/deny object`)
    }
    if (Array.isArray(selection)) {
      for (const id of selection) {
        if (!validTool(id)) throw new TypeError(`Invalid tool identifier in memberPermissions.${group}`)
      }
      continue
    }
    for (const key of Reflect.ownKeys(selection)) {
      if (key !== 'allow' && key !== 'deny') {
        throw new TypeError(`Unknown key in memberPermissions.${group}`)
      }
      const ids = selection[key]
      if (!Array.isArray(ids)) throw new TypeError(`memberPermissions.${group}.${key} must be an array`)
      for (const id of ids) {
        if (!validTool(id)) throw new TypeError(`Invalid tool identifier in memberPermissions.${group}.${key}`)
      }
    }
  }
  return value
}

export function memberPermissionAllowList(value) {
  if (Array.isArray(value)) return value
  return value && typeof value === 'object' && Array.isArray(value.allow) ? value.allow : []
}

export function memberPermissionDenyList(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.deny) ? value.deny : []
}

export function isForcedDeniedMemberTool(id) {
  if (typeof id !== 'string' || !id) return false
  const name = id.slice(id.lastIndexOf('#') + 1).toLowerCase()
  if (name === 'slim_auto_read' || name === 'slim_auto_feedback') return false
  if (name.startsWith('slim_auto_')) return true
  return [
    'subagent_oar', 'list_subagent_models', 'list_agents', 'wait_agent', 'interrupt_agent',
    'send_message', 'session_send_message', 'orchestrator', 'slim_council',
    'ask_user_question', 'present', 'todo_write', 'create_goal', 'get_goal', 'update_goal',
  ].includes(name)
}
