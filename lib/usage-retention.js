export const RETENTION_MS = 90 * 86_400_000

export function activity(row) {
  return row.lastAt ?? row.migratedAt
}

export function oldest(rows, canDrop = () => true) {
  let key, at
  for (const [id, row] of rows) {
    const time = activity(row)
    if (canDrop(id) && (key === undefined || time < at || (time === at && id < key))) {
      key = id
      at = time
    }
  }
  return key
}

export function expirySweep({ expire = false, now = Date.now }, owners, remove, save) {
  let next = 0
  return (force = false) => {
    if (expire !== true) return
    const time = now()
    if (!force && time < next) return
    next = time + 86_400_000
    const cutoff = time - RETENTION_MS
    for (const [key, owner] of owners) {
      if (owner.active) continue
      const size = owner.buckets.size
      for (const [id, row] of owner.buckets) {
        if (activity(row) <= cutoff) owner.buckets.delete(id)
      }
      if (owner.buckets.size === 0) remove(key)
      else if (size !== owner.buckets.size) save(key)
    }
  }
}
