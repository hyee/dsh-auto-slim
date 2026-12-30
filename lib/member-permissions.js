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
  function validTool(id) {
    if (typeof id !== 'string') return false
    const plugin = /^plugin:([^:#]+)#([^:#]+)$/.exec(id)
    if (plugin && !safePart(plugin[1])) return false
    let name = plugin?.[2] ?? id
    if (!safePart(name)) return false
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
    const ids = value[group]
    if (!Array.isArray(ids)) throw new TypeError(`memberPermissions.${group} must be an array`)
    for (const id of ids) {
      if (!validTool(id)) throw new TypeError(`Invalid tool identifier in memberPermissions.${group}`)
    }
  }
  return value
}
