import {
  validateMemberPermissions, isForcedDeniedMemberTool,
  memberPermissionAllowList, memberPermissionDenyList,
} from '../lib/member-permissions.js'

export default function createSettingsDraft({ roles, strategies, seats, defaultAdmissionWaitMs, councilWaitMinutes = 99999 }) {
  const list = value => Array.isArray(value) ? value : []
  const copyJson = value => JSON.parse(JSON.stringify(value))
  const fresh = () => ({ enabled: true, model: 'inherit', effort: 'default', prompt: '', fallbacks: [], externalTools: 'all' })
  const cleanIds = ids => [...new Set(ids.map(id => id.trim()).filter(Boolean))]
  const stringIds = ids => Array.isArray(ids) && ids.every(id => typeof id === 'string')
  const validScope = value => value === 'all' || stringIds(value)
  const scoped = a => validScope(a.externalTools) ? a : { ...a, externalTools: 'all' }
  const cleanScope = a => Array.isArray(a?.externalTools) ? { ...a, externalTools: cleanIds(a.externalTools) } : a
  const allowedPermissionIds = ids => ids.filter(id => !isForcedDeniedMemberTool(id))

  const work = {
    specialistsFirst: true, delegationStrategy: 'balanced', mainEffort: 'dynamic', slimAutoRead: true,
    slimAutoReadMaxRequests: 4, slimAutoReadMaxReadLines: 80, slimAutoReadMaxOutputBytes: 8192,
    slimAutoReadAlignReadLimit: true, slimAutoReadSpill: false,
  }
  const autoDefaults = { trigger: 'adaptive', mode: 'local', judgeModel: 'model', timeoutMs: 5000, failure: 'local', taskCard: false }
  const councilDefaults = { enabled: true, admissionWaitMs: defaultAdmissionWaitMs, maxWaitMinutes: councilWaitMinutes, useMain: false, mainEffort: 'inherit' }
  const seatDefaults = { model: 'inherit', effort: 'inherit', prompt: '', externalTools: 'all' }
  const record = v => isContainer(v) && !Array.isArray(v)
  // The host parses value and base; only user preserves original overrides inside the volatile array.
  const storedSchemes = (raw, host) => Object.hasOwn(host?.user ?? {}, 'schemes') ? host.user.schemes
    : host?.base?.schemes ?? raw.schemes ?? []

  function permissionsOf(scheme) {
    if (scheme.memberPermissions === undefined) return {}
    return validateMemberPermissions(scheme.memberPermissions)
  }

  function setMemberPermissions(scheme, group, ids) {
    validateMemberPermissions({ [group]: ids === undefined ? [] : ids })
    const permissions = { ...permissionsOf(scheme) }
    for (const existing of Object.keys(permissions)) if (permissions[existing] === undefined) delete permissions[existing]
    if (ids === undefined) delete permissions[group]
    else {
      const allow = allowedPermissionIds([...new Set(ids)])
      const deny = memberPermissionDenyList(permissions[group]).filter(id => !allow.includes(id))
      permissions[group] = { allow, deny }
    }
    const next = { ...scheme }
    if (Object.keys(permissions).length) next.memberPermissions = permissions
    else delete next.memberPermissions
    return next
  }

  function completeScheme(source, raw = {}) {
    permissionsOf(source)
    const scheme = { ...source, specialists: { ...source.specialists } }
    for (const [key, fallback] of Object.entries(work)) scheme[key] = source[key] ?? raw[key] ?? fallback
    if (!strategies.includes(scheme.delegationStrategy)) scheme.delegationStrategy = work.delegationStrategy
    for (const role of roles) {
      const a = scheme.specialists[role] = scoped({ ...fresh(), ...scheme.specialists[role] })
      a.fallbacks = list(a.fallbacks).map(route => ({ effort: 'default', ...route }))
    }
    const auto = scheme.auto = { ...autoDefaults, ...raw.auto, ...source.auto }
    if (!['turn', 'step', 'adaptive'].includes(auto.trigger)) auto.trigger = autoDefaults.trigger
    if (!['model', 'local'].includes(auto.mode)) auto.mode = autoDefaults.mode
    if (!['local', 'default'].includes(auto.failure)) auto.failure = autoDefaults.failure
    const legacy = raw.council, own = source.council
    const council = scheme.council = { ...councilDefaults, ...legacy, ...own }
    council.seats = { ...legacy?.seats, ...own?.seats }
    for (const [i, id] of seats.entries()) {
      council.seats[id] = scoped({ enabled: i < 3, ...seatDefaults, ...legacy?.seats?.[id], ...own?.seats?.[id] })
    }
    if (council.synthesizer === undefined || record(council.synthesizer)) {
      council.synthesizer = scoped({ ...seatDefaults, ...(record(legacy?.synthesizer) && legacy.synthesizer), ...own?.synthesizer })
    }
    return copyJson(scheme)
  }

  function draftOf(raw, host) {
    const schemes = list(storedSchemes(raw, host)).filter(record).map(s => completeScheme(s, raw))
    if (!schemes.some(s => s.id === 'default')) schemes.unshift(completeScheme({ id: 'default', name: '' }, raw))
    return {
      enabled: raw.enabled !== false,
      activeScheme: schemes.some(s => s.id === raw.activeScheme) ? raw.activeScheme : 'default', schemes,
      externalToolPolicies: Object.keys(raw.externalToolPolicies || {}).filter(id => raw.externalToolPolicies[id] === 'read-only'),
    }
  }

  const backup = config => ({ format: 'dsh-auto-slim-settings', version: 1, config })

  function restore(value) {
    const check = ok => { if (!ok) throw new TypeError('Invalid settings backup') }
    const text = v => typeof v === 'string' && v.trim()
    const integer = (v, min, max) => v === undefined || Number.isInteger(v) && v >= min && v <= max
    function modelRef(route) {
      check(record(route) && text(route.provider) && text(route.model))
      const t = route.temperature
      check(t == null || Number.isFinite(t) && t >= 0 && t <= 2)
    }
    function assignment(a, specialist = false) {
      check(record(a))
      const { enabled = true, model = 'inherit', effort = 'default', prompt = '', externalTools = 'all', fallbacks = [] } = a
      check(typeof enabled === 'boolean' && text(effort) && typeof prompt === 'string' && prompt.length <= 8000 && validScope(externalTools))
      const seen = new Set()
      function route(ref, level) {
        modelRef(ref)
        const key = JSON.stringify([ref.provider, ref.model, level, ref.temperature])
        check(text(level) && !seen.has(key))
        seen.add(key)
      }
      if (model !== 'inherit') route(model, effort)
      if (!specialist) return
      check(Array.isArray(fallbacks) && fallbacks.length <= 3)
      for (const fallback of fallbacks) route(fallback, fallback?.effort === undefined ? 'default' : fallback.effort)
    }

    // Check the original fields before draftOf fills defaults or repairs legacy settings.
    assertJson(value, true)
    check(record(value) && value.format === 'dsh-auto-slim-settings' && value.version === 1 && record(value.config))
    const { enabled = true, activeScheme, schemes, externalToolPolicies = [] } = value.config
    check(typeof enabled === 'boolean' && stringIds(externalToolPolicies) && !cleanIds(externalToolPolicies).some(unsafeKey))
    check(Array.isArray(schemes) && !projectionIssue(value.config) && schemes.some(s => s.id === activeScheme))
    for (const s of schemes) {
      const { auto = {}, council = {} } = s
      check(!unsafeKey(s.id.trim()) && (s.mainEffort === undefined || text(s.mainEffort)) &&
        (council.mainEffort === undefined || text(council.mainEffort)))
      check([s.specialistsFirst, s.slimAutoRead, s.slimAutoReadAlignReadLimit, s.slimAutoReadSpill,
        auto.taskCard, council.enabled, council.useMain].every(v => v === undefined || typeof v === 'boolean'))
      check(integer(s.slimAutoReadMaxRequests, 1, 8) && integer(s.slimAutoReadMaxReadLines, 1, 500) &&
        integer(s.slimAutoReadMaxOutputBytes, 1024, 65536) && integer(auto.timeoutMs, 100, 60000) &&
        integer(council.admissionWaitMs, 1, 2147483647) && integer(council.maxWaitMinutes, 1, councilWaitMinutes))
      if (typeof auto.judgeModel === 'string') {
        const judge = auto.judgeModel.trim(), slash = judge.indexOf('/')
        check(slash < 0 || text(judge.slice(0, slash)) && text(judge.slice(slash + 1)))
      } else if (auto.judgeModel !== undefined) modelRef(auto.judgeModel)
      for (const a of Object.values(s.specialists ?? {})) assignment(a, true)
      for (const seat of Object.values(council.seats ?? {})) assignment(seat)
      if (council.synthesizer !== undefined && (!council.useMain || record(council.synthesizer))) assignment(council.synthesizer)
    }
    const draft = draftOf({ enabled, activeScheme, schemes })
    for (const { council } of draft.schemes) check(!council.enabled || seats.filter(id => council.seats[id].enabled).length >= 2)
    draft.externalToolPolicies = [...externalToolPolicies]
    return draft
  }

  function projectionIssue(raw, host) {
    const schemes = storedSchemes(raw, host)
    if (!Array.isArray(schemes) || (raw.schemes !== undefined && !Array.isArray(raw.schemes))) return 'unsafeSchemes'
    try {
      schemes.forEach(permissionsOf)
      if (raw.schemes !== schemes) raw.schemes?.forEach(permissionsOf)
    } catch { return 'unsafeSchemes' }
    const expression = v => isContainer(v) && (Object.hasOwn(v, '__jsExpr') || Object.values(v).some(expression))
    if (expression(schemes)) return 'unsafeSchemes'
    const seen = new Set()
    for (const s of schemes) {
      if (!record(s) || typeof s.id !== 'string' || !s.id.trim()) return 'unsafeSchemes'
      if (seen.has(s.id)) return 'duplicateScheme'
      seen.add(s.id)
      if (s.name !== undefined && typeof s.name !== 'string') return 'unsafeSchemes'
      if ([s.auto, s.specialists, s.council, s.council?.seats].some(v => v !== undefined && !record(v))) return 'unsafeSchemes'
      if (roles.some(id => {
        const a = s.specialists?.[id]
        return a !== undefined && (!record(a) || a.fallbacks !== undefined && (!Array.isArray(a.fallbacks) || !a.fallbacks.every(record)))
      })) return 'unsafeSchemes'
      if (seats.some(id => s.council?.seats?.[id] !== undefined && !record(s.council.seats[id]))) return 'unsafeSchemes'
    }
    if (raw.schemes && (raw.schemes.length !== seen.size || raw.schemes.some(s => !seen.has(s?.id)))) return 'unsafeSchemes'
    for (const s of [raw, ...schemes]) {
      if (s.delegationStrategy !== undefined && !strategies.includes(s.delegationStrategy) ||
        s.auto?.trigger !== undefined && !['turn', 'step', 'adaptive'].includes(s.auto.trigger) ||
        s.auto?.mode !== undefined && !['model', 'local'].includes(s.auto.mode) ||
        s.auto?.failure !== undefined && !['local', 'default'].includes(s.auto.failure)) return 'invalidPreference'
    }
  }

  const missing = (value, defaults) => Object.keys(defaults).some(key => value?.[key] === undefined)
  const incomplete = s => missing(s, work) || missing(s.auto, autoDefaults) || missing(s.council, councilDefaults) ||
    seats.some(id => missing(s.council?.seats?.[id], seatDefaults) || s.council?.seats?.[id]?.enabled === undefined) ||
    (record(s.council?.synthesizer) ? missing(s.council.synthesizer, seatDefaults) : s.council?.synthesizer === undefined)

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

  const unsafeKey = key => ['__proto__', 'prototype', 'constructor', '__jsExpr'].includes(key)

  function assertJson(value, restoring = false, ancestors = new Set()) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return
    const invalid = () => { throw new TypeError('Settings operation must be plain JSON') }
    if (!isContainer(value) || ancestors.has(value)) invalid()
    ancestors.add(value)
    const keys = Object.keys(value)
    if (Array.isArray(value) && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) invalid()
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!Object.hasOwn(field, 'value') || restoring && unsafeKey(key)) invalid()
      assertJson(field.value, restoring, ancestors)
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
        const prior = original?.[role]
        const next = prior && (prior.externalTools === undefined || validScope(prior.externalTools)) && sameValue(assignment, before?.[role])
          ? prior : cleanScope(assignment)
        if (assignment === next) continue
        if (specialists === scheme.specialists) specialists = { ...specialists }
        specialists[role] = next
      }
      const { council } = scheme
      const members = { ...council.seats }
      for (const id of seats) members[id] = cleanScope(members[id])
      let next = { ...scheme, specialists, council: { ...council, seats: members, synthesizer: cleanScope(council.synthesizer) } }
      if (Object.hasOwn(scheme, 'memberPermissions')) {
        const permissions = permissionsOf(scheme)
        let cleaned = permissions
        for (const [group, value] of Object.entries(permissions)) {
          if (value === undefined) {
            if (cleaned === permissions) cleaned = { ...permissions }
            delete cleaned[group]
            continue
          }
          const ids = memberPermissionAllowList(value)
          const filtered = allowedPermissionIds(ids)
          const allow = filtered.length === ids.length ? ids : filtered
          const deny = memberPermissionDenyList(value)
          const normalized = !Array.isArray(value) && Object.hasOwn(value, 'allow') && Object.hasOwn(value, 'deny')
          if (normalized && allow === ids) continue
          if (cleaned === permissions) cleaned = { ...permissions }
          cleaned[group] = { allow, deny }
        }
        if (scheme.memberPermissions === undefined) {
          next = { ...next }
          delete next.memberPermissions
        } else if (cleaned !== permissions) next = { ...next, memberPermissions: cleaned }
      }
      return next
    })
  }

  function operations(base, draft, dirty, stored, host) {
    if (!dirty.size) return []
    const issue = projectionIssue(stored, host)
    if (issue) throw new TypeError(issue)
    draft.schemes.forEach(permissionsOf)
    const schemes = storedSchemes(stored, host)
    const migrate = !schemes.some(s => s.id === 'default') || schemes.some(incomplete)
    const groupAllow = value => memberPermissionAllowList(value)
    const hasForcedDenied = values => Array.isArray(values) && values.some(scheme =>
      record(scheme?.memberPermissions) && Object.values(scheme.memberPermissions)
        .some(value => groupAllow(value).some(id => isForcedDeniedMemberTool(id))))
    const hasLegacy = values => Array.isArray(values) && values.some(scheme =>
      record(scheme?.memberPermissions) && Object.values(scheme.memberPermissions).some(Array.isArray))
    const cleanup = !dirty.has('schemes') && (
      hasForcedDenied(base.schemes) || hasForcedDenied(draft.schemes) ||
      hasLegacy(base.schemes) || hasLegacy(draft.schemes))
    const changes = []
    for (const field of Object.keys(base)) {
      if (!dirty.has(field) && !(field === 'schemes' && (migrate || cleanup))) continue
      let value = draft[field]
      if (field === 'externalToolPolicies') {
        const retained = Object.entries(stored.externalToolPolicies ?? {}).filter(([, policy]) => policy !== 'read-only')
        value = Object.fromEntries([...retained, ...cleanIds(value).map(id => [id, 'read-only'])])
      }
      if (field === 'schemes') {
        value = schemesForSave(base, value, { schemes })
        if (cleanup && !migrate && sameValue(value, base.schemes)) continue
      }
      assertJson(value)
      changes.push({ op: 'set', path: [field], value })
    }
    return changes
  }

  return { cleanIds, completeScheme, projectionIssue, draftOf, backup, restore, updateDraft, setMemberPermissions, operations }
}
