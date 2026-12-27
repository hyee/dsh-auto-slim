export default function createSettingsDraft({ roles, strategies, seats, defaultAdmissionWaitMs, councilWaitMinutes = 99999 }) {
  const list = value => Array.isArray(value) ? value : []
  const copyJson = value => JSON.parse(JSON.stringify(value))
  const fresh = () => ({ enabled: true, model: 'inherit', effort: 'default', prompt: '', fallbacks: [], externalTools: 'all' })
  const cleanIds = ids => [...new Set(ids.map(id => id.trim()).filter(Boolean))]

  function draftOf(raw) {
    const schemes = copyJson(list(raw.schemes))
    if (!schemes.some(s => s.id === 'default')) schemes.unshift({ id: 'default', name: '', specialists: {} })
    for (const s of schemes) {
      s.specialists ??= {}
      for (const role of roles) s.specialists[role] = { ...fresh(), ...s.specialists[role] }
    }
    const auto = { mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local', taskCard: false, ...copyJson(raw.auto ?? {}) }
    const council = { enabled: true, admissionWaitMs: defaultAdmissionWaitMs, maxWaitMinutes: councilWaitMinutes, useMain: false, mainEffort: 'inherit', ...copyJson(raw.council ?? {}) }
    council.seats ??= {}
    for (const [i, id] of seats.entries()) {
      council.seats[id] = { enabled: i < 3, model: 'inherit', effort: 'inherit', prompt: '', ...council.seats[id] }
    }
    council.synthesizer = { model: 'inherit', effort: 'inherit', prompt: '', ...council.synthesizer }
    return {
      enabled: raw.enabled !== false, specialistsFirst: raw.specialistsFirst !== false,
      slimAutoRead: raw.slimAutoRead !== false,
      slimAutoReadMaxRequests: raw.slimAutoReadMaxRequests ?? 4,
      slimAutoReadMaxReadLines: raw.slimAutoReadMaxReadLines ?? 80,
      slimAutoReadMaxOutputBytes: raw.slimAutoReadMaxOutputBytes ?? 8192,
      slimAutoReadAlignReadLimit: raw.slimAutoReadAlignReadLimit !== false,
      slimAutoReadSpill: raw.slimAutoReadSpill === true,
      delegationStrategy: strategies.includes(raw.delegationStrategy) ? raw.delegationStrategy : 'balanced',
      activeScheme: schemes.some(s => s.id === raw.activeScheme) ? raw.activeScheme : 'default', schemes,
      externalToolPolicies: Object.keys(raw.externalToolPolicies || {}).filter(id => raw.externalToolPolicies[id] === 'read-only'),
      mainEffort: raw.mainEffort ?? 'dynamic', auto, council,
    }
  }

  function isContainer(value) {
    if (value === null || typeof value !== 'object') return false
    const proto = Object.getPrototypeOf(value)
    if (Array.isArray(value)) return Array.isArray(proto)
    return proto === null || (Object.getPrototypeOf(proto) === null &&
      Object.getOwnPropertyDescriptor(proto, 'constructor')?.value?.name === 'Object')
  }

  function sameValue(a, b) {
    if (a === b) return true
    if (!isContainer(a) || !isContainer(b) || Array.isArray(a) !== Array.isArray(b)) return false
    if (Array.isArray(a) && a.length !== b.length) return false
    const keys = Object.keys(a), others = Object.keys(b)
    return keys.length === others.length && keys.every((key, i) => key === others[i] && sameValue(a[key], b[key]))
  }

  function replaceAt(current, base, path, offset, update) {
    if (offset === path.length) {
      const next = typeof update === 'function' ? update(current) : update
      if (current === next || sameValue(current, next)) return current
      return sameValue(base, next) ? base : next
    }
    const key = path[offset]
    if (!isContainer(current)) return current
    const array = Array.isArray(current), owns = Object.hasOwn(current, key)
    if (!owns && (array || offset + 1 !== path.length)) return current
    const previous = owns ? current[key] : undefined
    const original = isContainer(base) && Object.hasOwn(base, key) ? base[key] : undefined
    const child = replaceAt(previous, original, path, offset + 1, update)
    if (child === previous) return current
    const next = array ? current.slice() : { ...current, [key]: child }
    if (array) next[key] = child
    return child === original && sameValue(base, next) ? base : next
  }

  function updateDraft(base, current, dirty, changes) {
    let value = current
    const fields = new Set(dirty)
    for (const [path, update] of changes) {
      const [field] = path
      if (!Object.hasOwn(base, field)) continue
      const next = replaceAt(value[field], base[field], path, 1, update)
      if (next === value[field]) continue
      if (value === current) value = { ...current }
      value[field] = next
      if (next === base[field]) fields.delete(field)
      else fields.add(field)
    }
    return { value: fields.size ? value : base, dirty: fields }
  }

  function assertJson(value, ancestors = new Set()) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return
    const invalid = () => { throw new TypeError('Settings operation must be plain JSON') }
    if (!isContainer(value) || ancestors.has(value)) invalid()
    ancestors.add(value)
    const keys = Object.keys(value)
    if (Array.isArray(value) && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) invalid()
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!Object.hasOwn(field, 'value')) invalid()
      assertJson(field.value, ancestors)
    }
    ancestors.delete(value)
  }

  function schemesForSave(base, schemes, stored) {
    const byId = values => {
      const index = new Map()
      for (const scheme of values) if (!index.has(scheme.id)) index.set(scheme.id, scheme)
      return index
    }
    const baseline = byId(base.schemes), originals = byId(list(stored.schemes))
    return schemes.map(scheme => {
      const original = originals.get(scheme.id)?.specialists
      const before = baseline.get(scheme.id)?.specialists
      let { specialists } = scheme
      for (const role of roles) {
        const assignment = specialists[role]
        const next = original?.[role] && sameValue(assignment, before?.[role]) ? original[role] :
          assignment.externalTools === 'all' ? assignment : { ...assignment, externalTools: cleanIds(assignment.externalTools) }
        if (assignment === next) continue
        if (specialists === scheme.specialists) specialists = { ...specialists }
        specialists[role] = next
      }
      return specialists === scheme.specialists ? scheme : { ...scheme, specialists }
    })
  }

  function operations(base, draft, dirty, stored) {
    const changes = []
    for (const field of Object.keys(base)) {
      if (!dirty.has(field)) continue
      let value = draft[field]
      if (field === 'auto' && stored.auto?.taskCard === undefined && value.taskCard === false) {
        const { taskCard, ...withoutTaskCard } = value
        value = withoutTaskCard
      }
      if (field === 'externalToolPolicies') value = Object.fromEntries(cleanIds(value).map(id => [id, 'read-only']))
      if (field === 'schemes') value = schemesForSave(base, value, stored)
      assertJson(value)
      changes.push({ op: 'set', path: [field], value })
    }
    return changes
  }

  return { fresh, cleanIds, draftOf, updateDraft, operations }
}
