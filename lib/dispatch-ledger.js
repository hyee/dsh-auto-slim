const LEDGER_FACT_ATTEMPTS = 3

export async function ledgerObserve(ledger, input) {
  if (ledger === undefined) return true
  try {
    return await ledger.observe(input) === true
  } catch {
    return false
  }
}

function matchesTerminalFact(snapshot, input) {
  const last = snapshot?.task?.attempts.at(-1)
  if (!snapshot.ok || !snapshot.found || snapshot.task.taskId !== input.taskId || last?.attemptId !== input.attemptId
    || last.childId !== input.childId || last.state !== input.state || last.noSend) return false
  if (input.state === 'succeeded') return true
  return snapshot.evidenceMatches === true
    && (input.state === 'failed' ? last.verifiedFailure === true
      : last.verifiedCancellation === true || last.recoverableCancellation === true)
}

export async function persistLedgerFact(ledger, input) {
  for (let index = 0; index < LEDGER_FACT_ATTEMPTS; index += 1) {
    if (await ledgerObserve(ledger, input)) return true
  }
  // A committed terminal write can lose its acknowledgement. Check the physical
  // last attempt, never an earlier logical attempt behind a noSend marker.
  if (!input.childId || input.noSend || !['succeeded', 'failed', 'cancelled'].includes(input.state)) return false
  try {
    return matchesTerminalFact(await ledger.inspectTask(input.taskId, input), input)
  } catch {
    return false
  }
}

// One admitted continuation. The receipt can arrive after its start, so read
// the binding only when the dispatched fact is actually written.
export function createContinuationLedger(ledger, identity, readBinding) {
  let unreconciled = false
  let ledgerChain = Promise.resolve()
  let ledgerChainOk = true

  function enqueue(job) {
    if (ledger === undefined) return Promise.resolve(true)
    const run = ledgerChain.then(async () => {
      if (!ledgerChainOk) return false
      let ok = false
      try {
        ok = await job() === true
      } catch {
        ok = false
      }
      if (!ok) ledgerChainOk = false
      return ok
    }, () => false)
    ledgerChain = run.then(() => undefined, () => undefined)
    return run
  }

  const dispatched = () => ledgerObserve(ledger, { ...identity, state: 'dispatched', ...readBinding() })
  const running = () => ledgerObserve(ledger, { ...identity, state: 'running' })

  function start() {
    return enqueue(async () => {
      if (!await dispatched()) return false
      return running()
    })
  }

  async function repairContinuationStartup() {
    await ledgerChain
    for (let index = 0; index < LEDGER_FACT_ATTEMPTS; index += 1) {
      // A running attempt can refuse the earlier transition; still prove running.
      await dispatched()
      if (await running()) return true
    }
    return false
  }

  async function terminal(state, reason, failureClass) {
    if (ledger === undefined) return true
    const write = () => persistLedgerFact(ledger, {
      ...identity, state,
      ...(reason === undefined ? {} : { reason }),
      ...(failureClass === undefined ? {} : { failureClass }),
    })
    await ledgerChain
    if (ledgerChainOk) return await enqueue(write)
    if (!await repairContinuationStartup()) return false
    return await write()
  }

  async function markUnreconciled(reason) {
    if (unreconciled) return true
    if (ledger === undefined) return false
    const ok = await ledgerObserve(ledger, { ...identity, state: 'unreconciled', reason })
    if (ok) unreconciled = true
    return ok
  }

  return { start, terminal, markUnreconciled, drain: () => ledgerChain, get unreconciled() { return unreconciled } }
}
