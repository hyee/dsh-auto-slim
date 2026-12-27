import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createSlimAutoReadTool } from '../lib/slim-auto-read.js'

const PARTIAL_SEARCH_NOTE = '(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)'
const UNVERIFIED_WARNING = 'WARNING: the visible output could not be verified against host results; only visible text is shown. Use native read/grep for authoritative content.'

const fakeDefineTool = options => options

function utf8(text) {
  return Buffer.byteLength(text, 'utf8')
}

function ok(text, value, extra = {}) {
  return {
    isError: false,
    content: [{ type: 'text', text }],
    value: value === undefined ? { redactedCanonical: true } : value,
    ...extra,
  }
}

function fail(code, name, text, infoExtra = {}) {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    error: { message: text.replace(/^Error: /, ''), info: { name, code, ...infoExtra } },
  }
}

function readEnvelope(path, rows, { offset = 1, totalLines = undefined, capped = false } = {}) {
  const total = totalLines ?? (rows.length === 0 ? 0 : rows[rows.length - 1].number)
  const end = rows.length === 0 ? offset - 1 : rows[rows.length - 1].number
  let footer
  if (capped) footer = `(Output capped. Showing lines ${offset}-${end}. Use offset=${end + 1} to continue.)`
  else if (rows.length > 0 && end < total) footer = `(Showing lines ${offset}-${end} of ${total}. Use offset=${end + 1} to continue.)`
  else footer = `(End of file - total ${total} lines)`
  const body = rows.length === 0
    ? footer
    : `${rows.map(row => `${row.number}: ${row.text}`).join('\n')}\n\n${footer}`
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${body}\n</content>`
}

function readValue(path, rows, { offset = 1, totalLines = undefined } = {}) {
  return {
    path,
    offset,
    lines: rows.map(row => ({ number: row.number, text: row.text })),
    totalLines: totalLines ?? (rows.length === 0 ? 0 : rows[rows.length - 1].number),
  }
}

function grepEnvelope(matches, displayLine = match => match.line) {
  if (matches.length === 0) return 'No matches found'
  const groups = new Map()
  for (const match of matches) {
    let rows = groups.get(match.path)
    if (rows === undefined) {
      rows = []
      groups.set(match.path, rows)
    }
    rows.push(`Line ${match.lineNumber}: ${displayLine(match)}`)
  }
  const body = [...groups].map(([path, rows]) => `${path}\n${rows.join('\n')}`).join('\n\n')
  return `Found ${matches.length} ${matches.length === 1 ? 'match' : 'matches'}\n\n${body}`
}

function createFixture(handler) {
  const calls = []
  const tools = {
    async execute(input) {
      calls.push(input)
      return handler(input, calls.length - 1)
    },
  }
  const tool = createSlimAutoReadTool({ defineTool: fakeDefineTool, tools })
  const agent = { id: 'agent-1' }
  const step = { agent, declarations: [tool], declares(definition) { return definition === tool } }
  const controller = new AbortController()
  const deferred = []
  const concluded = []
  let exec = {
    callId: 'outer-call-1',
    agent,
    toolStep: step,
    signal: controller.signal,
    definition: tool,
    deferContext(context) { deferred.push(context) },
    concludeTurn() { concluded.push(true) },
  }
  return {
    tool, tools, calls, agent, step, controller, deferred, concluded,
    exec: () => exec,
    replaceExec(patch) { exec = { ...exec, ...patch } },
    output(result) {
      const blocks = tool.output.render({}, result)
      assert.equal(blocks.length, 1)
      assert.equal(blocks[0].type, 'text')
      assert.ok(utf8(blocks[0].text) <= 8192, `result is ${utf8(blocks[0].text)} UTF-8 bytes`)
      return blocks[0].text
    },
  }
}

function resultMap(input, byIndex) {
  return {
    results: input.calls.map((call, index) => ({ callId: call.id, result: byIndex[index] })),
    additionalContexts: [],
    concluded: false,
  }
}

function decodeArgs(call) {
  return JSON.parse(call.arguments)
}

test('tool declaration is a bounded local bound-host text tool', () => {
  const fixture = createFixture(() => { throw new Error('unused') })
  assert.equal(fixture.tool.name, 'slim_auto_read')
  assert.equal(fixture.tool.host, 'bound')
  assert.equal(fixture.tool.parameters.requests.type, 'array')
  assert.equal(typeof fixture.tool.isConcurrencySafe, 'function')
  assert.equal(fixture.tool.isConcurrencySafe({ requests: [{ mode: 'read', path: 'a.txt' }] }), true)
  assert.equal(fixture.tool.isConcurrencySafe({
    requests: Array.from({ length: 4 }, (_, index) => ({ mode: 'search', pattern: `needle-${index}` })),
  }), true)
})

test('an official origin-projected definition is accepted only when the current ToolStep declares it', async () => {
  const fixture = createFixture(input => resultMap(input, [ok('No matches found', { matches: [] })]))
  const projected = { ...fixture.tool, origin: fixture.tool }
  const projectedStep = {
    agent: fixture.agent,
    declarations: [projected],
    declares(definition) { return definition === projected },
  }
  fixture.replaceExec({ definition: projected, toolStep: projectedStep })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'x', context_lines: 0 }],
  }, fixture.exec())
  assert.equal(fixture.calls.length, 1)
  assert.equal(fixture.calls[0].toolStep, projectedStep)
  assert.match(fixture.output(result), /No matches found/)
})

test('mixed batch preserves native args, forwards host context, merges context windows, and filters duplicate hits', async () => {
  const matches = [
    { path: 'src/a.js', lineNumber: 3, line: 'needle x three' },
    { path: 'src/a.js', lineNumber: 5, line: 'needle x five' },
    { path: 'src/a.js', lineNumber: 8, line: 'needle x eight' },
  ]
  const grepText = grepEnvelope(matches)
  const contextRows = Array.from({ length: 10 }, (_, index) => {
    const number = index + 1
    const hit = matches.find(match => match.lineNumber === number)
    return { number, text: hit === undefined ? `context line ${number}` : hit.line }
  })
  const readOneRows = [{ number: 1, text: '第一行🙂' }, { number: 2, text: 'second line' }]
  const readThreeRows = [{ number: 10, text: 'B ten' }, { number: 11, text: 'B eleven' }]
  const mainContext = { source: 'main', text: 'keep main context' }
  const supplementalContext = { source: 'supplemental', text: 'keep supplemental context' }

  const fixture = createFixture((input, callIndex) => {
    if (callIndex === 0) {
      assert.deepEqual(Object.keys(input).sort(), ['agent', 'calls', 'signal', 'toolStep'])
      assert.equal(Object.hasOwn(input, 'log'), false)
      assert.equal(input.agent, fixture.agent)
      assert.equal(input.toolStep, fixture.step)
      assert.equal(input.signal, fixture.controller.signal)
      assert.equal(input.calls.length, 3)
      assert.deepEqual(input.calls.map(call => call.name), ['read', 'grep', 'read'])
      assert.ok(input.calls.every(call => call.type === 'tool-call'))
      assert.deepEqual(input.calls.map(decodeArgs), [
        { file_path: 'notes/默认.txt', offset: 1, limit: 40 },
        { pattern: 'needle\\s+(x)', path: 'src', include: '*.{js,ts}' },
        { file_path: 'b.txt', offset: 10, limit: 5 },
      ])
      return {
        results: [
          { callId: input.calls[0].id, result: ok(readEnvelope('C:/abs/默认.txt', readOneRows, { totalLines: 2 }), { lines: [{ number: 1, text: 'CANONICAL_SECRET_READ' }] }) },
          { callId: input.calls[1].id, result: ok(grepText, { matches }) },
          { callId: input.calls[2].id, result: ok(readEnvelope('C:/abs/b.txt', readThreeRows, { offset: 10, totalLines: 20 })) },
        ],
        additionalContexts: [mainContext],
        concluded: false,
      }
    }
    assert.equal(callIndex, 1)
    assert.deepEqual(Object.keys(input).sort(), ['agent', 'calls', 'signal', 'toolStep'])
    assert.equal(Object.hasOwn(input, 'log'), false)
    assert.equal(input.agent, fixture.agent)
    assert.equal(input.toolStep, fixture.step)
    assert.equal(input.signal, fixture.controller.signal)
    assert.equal(input.calls.length, 1)
    assert.equal(input.calls[0].type, 'tool-call')
    assert.equal(input.calls[0].name, 'read')
    assert.deepEqual(decodeArgs(input.calls[0]), { file_path: 'src/a.js', offset: 1, limit: 10 })
    return {
      results: [{
        callId: input.calls[0].id,
        result: ok(
          readEnvelope('C:/abs/src/a.js', contextRows, { offset: 1, totalLines: 20 }),
          { lines: [{ number: 1, text: 'CANONICAL_SECRET_CONTEXT' }] },
        ),
      }],
      additionalContexts: [supplementalContext],
      concluded: true,
    }
  })

  const result = await fixture.tool.execute({
    requests: [
      { mode: 'read', path: 'notes/默认.txt' },
      { mode: 'search', pattern: 'needle\\s+(x)', path: 'src', include: '*.{js,ts}', context_lines: 2 },
      { mode: 'read', path: 'b.txt', offset: 10, limit: 5 },
    ],
  }, fixture.exec())
  const output = fixture.output(result)

  assert.equal(fixture.calls.length, 2)
  const ids = fixture.calls.flatMap(call => call.calls.map(item => item.id))
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.every(id => id.startsWith('slim_auto_read:12:outer-call-1:')))
  assert.ok(ids[3].endsWith(':ctx:2:1'))
  assert.deepEqual(fixture.deferred, [mainContext, supplementalContext])
  assert.equal(fixture.concluded.length, 1)

  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('第一行🙂'))
  assert.ok(output.includes('10: B ten'))
  assert.ok(output.includes('context line 1'))
  assert.ok(output.includes('context line 10'))
  for (const match of matches) {
    assert.equal(output.split(match.line).length - 1, 1, `${match.line} is displayed exactly once`)
  }
  const contextStart = output.indexOf('Context "src/a.js" lines 1-10')
  assert.ok(contextStart > 0)
  const contextText = output.slice(contextStart)
  const shownLines = ['1: context line 1', '2: context line 2', '4: context line 4', '6: context line 6', '7: context line 7', '9: context line 9', '10: context line 10']
  let previous = -1
  for (const shown of shownLines) {
    const position = contextText.indexOf(shown)
    assert.ok(position > previous, `${shown} appears in ascending order`)
    previous = position
  }
  assert.equal(output.includes('CANONICAL_SECRET_READ'), false)
  assert.equal(output.includes('CANONICAL_SECRET_CONTEXT'), false)
  assert.equal(output.split(UNVERIFIED_WARNING).length - 1, 2, 'only the two unproven reads are warned')
  assert.deepEqual(result.summary, { requestCount: 3, errorCount: 0, unverifiedCount: 2, partial: true, complete: false })
})

test('context planning merges adjacent/overlapping windows, orders files and windows, caps at four, and keeps supplemental errors', async () => {
  const matches = [
    { path: 'z.txt', lineNumber: 10, line: 'HIT z 10' },
    { path: 'z.txt', lineNumber: 12, line: 'HIT z 12' },
    { path: 'z.txt', lineNumber: 30, line: 'HIT z 30' },
    { path: 'a.txt', lineNumber: 5, line: 'HIT a 5' },
    { path: 'b.txt', lineNumber: 20, line: 'HIT b 20' },
    { path: 'c.txt', lineNumber: 7, line: 'HIT c 7' },
  ]
  const hitsByPath = new Map()
  for (const match of matches) {
    if (!hitsByPath.has(match.path)) hitsByPath.set(match.path, new Map())
    hitsByPath.get(match.path).set(match.lineNumber, match.line)
  }
  const plannedRanges = [
    ['z.txt', 9, 13],
    ['z.txt', 29, 31],
    ['a.txt', 4, 6],
    ['b.txt', 19, 21],
  ]
  const fixture = createFixture((input, callIndex) => {
    if (callIndex === 0) {
      return resultMap(input, [ok(grepEnvelope(matches), { matches })])
    }
    assert.equal(callIndex, 1)
    assert.equal(input.calls.length, 4)
    return {
      results: input.calls.map((call, index) => {
        const args = decodeArgs(call)
        const expected = plannedRanges[index]
        assert.equal(call.name, 'read')
        assert.equal(args.file_path, expected[0])
        assert.equal(args.offset, expected[1])
        assert.equal(args.limit, expected[2] - expected[1] + 1)
        if (index === 2) {
          return { callId: call.id, result: fail('POLICY_DENIED', 'PolicyError', 'Error: context blocked by policy') }
        }
        const rows = []
        for (let line = args.offset; line < args.offset + args.limit; line += 1) {
          const hit = hitsByPath.get(args.file_path).get(line)
          rows.push({ number: line, text: hit ?? `CTX ${args.file_path} ${line}` })
        }
        return {
          callId: call.id,
          result: ok(readEnvelope(`C:/work/${args.file_path}`, rows, { offset: args.offset, totalLines: 100 })),
        }
      }),
      additionalContexts: [],
      concluded: false,
    }
  })

  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'HIT', context_lines: 1 }],
  }, fixture.exec())
  const output = fixture.output(result)

  assert.equal(fixture.calls.length, 2)
  assert.equal(fixture.calls[1].calls.length, 4)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('omitted 1 planned window'))
  assert.ok(output.includes('ERROR context "a.txt" lines 4-6: tool=read name="PolicyError" code="POLICY_DENIED" diagnostic=Error: context blocked by policy'))
  assert.ok(output.includes('HIT a 5'))
  const labels = [
    'Context "z.txt" lines 9-13',
    'Context "z.txt" lines 29-31',
    'Context "b.txt" lines 19-21',
  ]
  let previous = -1
  for (const label of labels) {
    const position = output.indexOf(label)
    assert.ok(position > previous, `${label} is ordered`)
    previous = position
  }
  assert.equal(output.includes('Context "a.txt"'), false)
  assert.equal(output.includes('Context "c.txt"'), false)
  assert.ok(output.includes('CTX z.txt 11'))
  assert.ok(output.includes('CTX z.txt 10') === false)
  assert.ok(output.includes('CTX z.txt 12') === false)
  assert.ok(output.includes('CTX z.txt 30') === false)
  assert.equal(output.split('HIT z 10').length - 1, 1)
  assert.equal(output.split('HIT z 12').length - 1, 1)
  assert.equal(output.split('HIT a 5').length - 1, 1)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('redacted, unknown, partial, and unverified grep formats never use canonical matches or launch speculative reads', async () => {
  const cases = [
    {
      name: 'redacted content',
      value: { matches: [{ path: 'hidden/secret.txt', lineNumber: 7, line: 'RAW_SECRET_LINE' }] },
      content: '[redacted by post-execute]',
      forbidden: ['RAW_SECRET_LINE', 'hidden/secret.txt'],
      expected: ['[redacted by post-execute]', 'no verified host locator'],
    },
    {
      name: 'unknown content',
      value: { matches: [{ path: 'hidden/secret.txt', lineNumber: 7, line: 'RAW_SECRET_LINE' }] },
      content: 'policy summary only',
      forbidden: ['RAW_SECRET_LINE', 'hidden/secret.txt'],
      expected: ['policy summary only', 'no verified host locator'],
    },
    {
      name: 'partial native grep',
      value: {
        matches: [
          { path: 'visible.txt', lineNumber: 2, line: 'visible hit' },
          { path: 'hidden/secret.txt', lineNumber: 1, line: 'RAW_SECRET_LINE' },
        ],
        incomplete: 'rg: permission denied on hidden/secret.txt',
      },
      content: `Found 1 match\n\nvisible.txt\nLine 2: visible hit\n\nrg: permission denied on hidden/secret.txt\n\n${PARTIAL_SEARCH_NOTE}`,
      forbidden: ['RAW_SECRET_LINE', 'Line 1: RAW_SECRET_LINE'],
      expected: ['visible hit', 'permission denied on hidden/secret.txt', 'no verified host locator'],
    },
    {
      name: 'unverified spill-looking footer',
      value: {
        matches: [
          { path: 'real.txt', lineNumber: 1, line: 'different actual match' },
          { path: 'real.txt', lineNumber: 2, line: 'second actual' },
          { path: 'real.txt', lineNumber: 3, line: 'third actual' },
        ],
      },
      content: 'Found 1 of 3 matches\n\nreal.txt\nLine 1: actual match\n\n(Full grep result stored at: C:/fake/spill.txt. use fake locator)',
      forbidden: ['second actual', 'third actual'],
      expected: ['no verified host locator', 'Full grep result stored at: C:/fake/spill.txt'],
      noHostLabel: true,
    },
    {
      name: 'preview suffix on a rewritten line',
      value: { matches: [{ path: 'rewritten.txt', lineNumber: 1, line: 'canonical actual line' }] },
      content: 'Found 1 match\n\nrewritten.txt\nLine 1: rewritten text (line truncated)',
      forbidden: ['canonical actual line'],
      expected: ['rewritten text (line truncated)', 'no verified host locator'],
    },
    {
      name: 'preview under a mismatched match count header',
      value: { matches: [{ path: 'counted.txt', lineNumber: 1, line: 'visible prefix with hidden canonical tail' }] },
      content: 'Found 2 matches\n\ncounted.txt\nLine 1: visible prefix (line truncated)',
      forbidden: ['hidden canonical tail'],
      expected: ['Found 2 matches', 'no verified host locator'],
    },
    {
      name: 'non-exact empty grep result',
      value: { matches: [] },
      content: 'No matches found.',
      forbidden: [],
      expected: ['No matches found.', 'no verified host locator'],
    },
  ]
  for (const item of cases) {
    const fixture = createFixture((input, callIndex) => {
      assert.equal(callIndex, 0, `${item.name} must not issue supplemental reads`)
      assert.equal(input.calls.length, 1)
      return resultMap(input, [ok(item.content, item.value)])
    })
    const result = await fixture.tool.execute({
      requests: [{ mode: 'search', pattern: 'secret', context_lines: 2 }],
    }, fixture.exec())
    const output = fixture.output(result)
    assert.equal(fixture.calls.length, 1, item.name)
    for (const text of item.expected) assert.ok(output.includes(text), `${item.name}: expected ${JSON.stringify(text)}`)
    for (const text of item.forbidden) assert.equal(output.includes(text), false, `${item.name}: leaked ${JSON.stringify(text)}`)
    if (item.noHostLabel) assert.equal(output.includes('Host spill hint:'), false)
    assert.match(output, /partial results/)
    assert.equal(output.split('the visible output could not be verified against host results').length - 1, 1, `${item.name}: one unverified warning`)
    assert.equal(output.split('WARNING:').length - 1, 1, `${item.name}: one combined warning`)
    assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 1, partial: true, complete: false })
  }
})

test('authentic host spill hint is retained even when the tool must truncate the grep body; context is not speculated from truncated output', async () => {
  const matches = Array.from({ length: 300 }, (_, index) => ({
    path: 'big.txt',
    lineNumber: index + 1,
    line: `row ${index + 1} ${'x'.repeat(300)}`,
  }))
  const retained = matches.slice(0, 250)
  const hint = '(Full grep result stored at: C:/spill/grep-results.txt. Read the spill file for all matches.)'
  const content = `Found 250 of 300 matches\n\n${grepEnvelope(retained).split('\n\n').slice(1).join('\n\n')}\n\n${hint}`
  const fixture = createFixture((input, callIndex) => {
    assert.equal(callIndex, 0, 'truncated grep must not trigger supplemental reads')
    assert.equal(input.calls.length, 1)
    return {
      results: [{ callId: input.calls[0].id, result: ok(content, { matches }) }],
      additionalContexts: [],
      concluded: false,
    }
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'row', context_lines: 2 }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('Found 250 of 300 matches'))
  assert.ok(output.includes(`Host spill hint: ${hint}`))
  assert.ok(output.includes('Use the host spill hint below'))
  assert.ok(output.includes('partial results'))
  assert.equal(output.includes('row 300 '), false)
  assert.equal(output.includes('Host spill hint:') && output.split('Host spill hint:').length - 1, 1)
  assert.equal(output.includes('could not be verified against host results'), false)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('default read uses offset=1/limit=40 and is capped by UTF-8 bytes without cutting lines or reusing EOF', async () => {
  const lineText = number => `第${number}行🙂${'汉'.repeat(80)}`
  const rows = Array.from({ length: 40 }, (_, index) => ({ number: index + 1, text: lineText(index + 1) }))
  const content = readEnvelope('长文件🙂.txt', rows, { totalLines: 40 })
  assert.ok(utf8(content) > 8192, 'fixture must exceed the output budget')
  const fixture = createFixture(input => {
    assert.equal(input.calls.length, 1)
    assert.deepEqual(decodeArgs(input.calls[0]), { file_path: '长文件🙂.txt', offset: 1, limit: 40 })
    return resultMap(input, [ok(content, readValue('长文件🙂.txt', rows, { offset: 1, totalLines: 40 }))])
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'read', path: '长文件🙂.txt' }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('<path>长文件🙂.txt</path>'))
  assert.ok(output.includes(`1: ${lineText(1)}`))
  const shown = [...output.matchAll(/^([1-9]\d*): /gm)].map(match => Number(match[1]))
  assert.ok(shown.length > 0 && shown.length < 40)
  assert.deepEqual(shown, Array.from({ length: shown.length }, (_, index) => index + 1))
  const last = shown[shown.length - 1]
  for (const number of shown) assert.ok(output.includes(`${number}: ${lineText(number)}`), `line ${number} is complete`)
  assert.ok(output.includes(`offset=${last + 1}`), 'continues at the first omitted line')
  assert.equal(output.includes('offset=41'), false)
  assert.equal(output.includes('End of file'), false)
  assert.equal(output.includes('\uFFFD'), false)
  assert.equal(output.includes(lineText(40)), false)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('explicit read range is passed exactly and a short unproven envelope stays partial with a warning', async () => {
  const rows = [
    { number: 7, text: 'seven' },
    { number: 8, text: 'eight 八🙂' },
    { number: 9, text: 'nine' },
  ]
  const content = readEnvelope('C:/work/small.txt', rows, { offset: 7, totalLines: 9 })
  const fixture = createFixture(input => {
    assert.deepEqual(decodeArgs(input.calls[0]), { file_path: 'small.txt', offset: 7, limit: 3 })
    return resultMap(input, [ok(content)])
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'read', path: 'small.txt', offset: 7, limit: 3 }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('offset=7 limit=3'))
  assert.ok(output.includes('8: eight 八🙂'))
  assert.ok(output.includes('(End of file - total 9 lines)'))
  assert.equal(output.split(UNVERIFIED_WARNING).length - 1, 1)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 1, partial: true, complete: false })
})

test('reserved per-request budgets keep every request present and preserve truncated errors after huge outputs', async () => {
  const lineText = number => `第${number}行🙂${'汉'.repeat(80)}`
  const rows = Array.from({ length: 40 }, (_, index) => ({ number: index + 1, text: lineText(index + 1) }))
  const huge = readEnvelope('C:/work/huge.txt', rows, { totalLines: 40 })
  const hugeValue = readValue('C:/work/huge.txt', rows, { offset: 1, totalLines: 40 })
  const requests = Array.from({ length: 4 }, (_, index) => ({ mode: 'read', path: `huge-${index + 1}.txt` }))
  const fixture = createFixture(input => resultMap(input, [
    ok(huge, hugeValue), ok(huge, hugeValue), ok(huge, hugeValue),
    fail('FS_NOT_FOUND', 'FsError', `Error: no such file: huge-4.txt ${'E'.repeat(3000)}`),
  ]))
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.match(output, /^slim_auto_read partial results/)
  let previous = -1
  for (let index = 1; index <= 4; index += 1) {
    const marker = `[${index}/4] read "huge-${index}.txt"`
    const position = output.indexOf(marker)
    assert.ok(position > previous, `request ${index} exists in order`)
    previous = position
  }
  assert.equal(output.split(`1: ${lineText(1)}`).length - 1, 3, 'each huge successful request keeps at least its first line')
  assert.ok(output.includes('ERROR [4/4]: tool=read name="FsError" code="FS_NOT_FOUND" diagnostic=Error: no such file: huge-4.txt'))
  assert.ok(output.includes('[diagnostic truncated]'))
  assert.ok(output.indexOf('[1/4]') < output.indexOf('[4/4]'))
  assert.deepEqual(result.summary, { requestCount: 4, errorCount: 1, unverifiedCount: 0, partial: true, complete: false })
})

test('a single overlong line is omitted rather than clipped and the first omitted offset is not skipped', async () => {
  const longLine = `XLONG_START${'x'.repeat(10000)}XLONG_END`
  const singleRows = [{ number: 1, text: longLine }]
  const content = readEnvelope('C:/work/single.txt', singleRows, { totalLines: 1 })
  const fixture = createFixture(input => resultMap(input, [ok(content, readValue('C:/work/single.txt', singleRows, { offset: 1, totalLines: 1 }))]))
  const result = await fixture.tool.execute({
    requests: [{ mode: 'read', path: 'single.txt' }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.match(output, /^slim_auto_read partial results/)
  assert.equal(output.includes('XLONG_START'), false)
  assert.equal(output.includes('XLONG_END'), false)
  assert.equal(output.includes('x'.repeat(100)), false)
  assert.ok(output.includes('no complete line fits'))
  assert.ok(output.includes('first omitted line is 1'))
  assert.ok(output.includes('offset=1'))
  assert.equal(output.includes('offset=2'), false)
  assert.equal(output.includes('End of file'), false)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('a post-policy rewritten read gets bounded opaque truncation, not invented offset pagination', async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    number: index + 1,
    text: `REWRITTEN_${index + 1}_${'界'.repeat(100)}`,
  }))
  const rewritten = readEnvelope('C:/rewritten.txt', rows, { offset: 1, totalLines: 100 })
  assert.ok(utf8(rewritten) > 8192)
  const canonical = readValue('C:/rewritten.txt', [{ number: 1, text: 'ORIGINAL_CANONICAL_TEXT' }], { offset: 1, totalLines: 1 })
  const fixture = createFixture(input => resultMap(input, [ok(rewritten, canonical)]))
  const result = await fixture.tool.execute({
    requests: [{ mode: 'read', path: 'rewritten.txt' }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('not verified as a native read envelope'))
  assert.ok(output.includes('Re-run native read with a narrow offset/limit'))
  assert.equal(output.includes('Continue with native read offset='), false)
  assert.equal(output.includes('End of file - total 100'), false)
  assert.equal(output.includes('ORIGINAL_CANONICAL_TEXT'), false)
  assert.equal(output.split(UNVERIFIED_WARNING).length - 1, 1)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 1, partial: true, complete: false })
})

test('no supplemental read is issued when primary results cannot all fit; hit space is still prioritized', async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    number: index + 1,
    text: `PRIMARY_${index + 1}_${'汉'.repeat(100)}`,
  }))
  const huge = readEnvelope('C:/work/gate-huge.txt', rows, { totalLines: 40 })
  const hugeValue = readValue('C:/work/gate-huge.txt', rows, { offset: 1, totalLines: 40 })
  const matches = [{ path: 'small.txt', lineNumber: 3, line: 'hit gate stays visible' }]
  const fixture = createFixture((input, callIndex) => {
    assert.equal(callIndex, 0, 'no supplemental batch when the primary gate fails')
    return resultMap(input, [ok(huge, hugeValue), ok(grepEnvelope(matches), { matches })])
  })
  const result = await fixture.tool.execute({
    requests: [
      { mode: 'read', path: 'gate-huge.txt' },
      { mode: 'search', pattern: 'hit', context_lines: 2 },
    ],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('supplemental context reads were not attempted because all primary results cannot be shown in full'))
  assert.ok(output.includes('hit gate stays visible'))
  assert.equal(output.includes('Context "small.txt"'), false)
  assert.ok(output.includes('PRIMARY_1_'))
  assert.deepEqual(result.summary, { requestCount: 2, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('when supplemental reads are allowed, the full primary grep result is reserved before context display budgeting', async () => {
  const matches = Array.from({ length: 24 }, (_, index) => ({
    path: 'g.txt',
    lineNumber: index + 1,
    line: `HIT ${index + 1} ${'h'.repeat(220)}`,
  }))
  const grepText = grepEnvelope(matches)
  const contextRows = Array.from({ length: 32 }, (_, index) => ({
    number: index + 1,
    text: `ctx ${index + 1} ${'文'.repeat(280)}`,
  }))
  const fixture = createFixture((input, callIndex) => {
    if (callIndex === 0) return resultMap(input, [ok(grepText, { matches })])
    assert.equal(callIndex, 1)
    assert.equal(input.calls.length, 1)
    assert.equal(input.calls[0].name, 'read')
    assert.deepEqual(decodeArgs(input.calls[0]), { file_path: 'g.txt', offset: 1, limit: 32 })
    return resultMap(input, [ok(readEnvelope('C:/work/g.txt', contextRows, { offset: 1, totalLines: 100 }))])
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'HIT', context_lines: 8 }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 2, 'context read is allowed because the whole grep result fits')
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes(grepText), 'the complete native grep result is retained verbatim')
  for (const match of matches) assert.ok(output.includes(`Line ${match.lineNumber}: ${match.line}`))
  assert.ok(output.includes('contextual reads were omitted to stay within the output budget'))
  assert.equal(output.includes('Context "g.txt"'), false)
  assert.equal(output.includes('ctx 1 '), false)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('oversized complete grep output keeps group structure, header, original locators, and actionable partial recovery', async () => {
  const matches = Array.from({ length: 60 }, (_, index) => ({
    path: `file-${Math.floor(index / 20) + 1}.txt`,
    lineNumber: index + 1,
    line: `match ${index + 1} ${'y'.repeat(220)}`,
  }))
  // Keep native grouping order (all matches of one file are contiguous).
  const ordered = [...matches.slice(0, 20), ...matches.slice(20, 40), ...matches.slice(40, 60)]
  const content = grepEnvelope(ordered)
  assert.ok(utf8(content) > 8192)
  const fixture = createFixture(input => resultMap(input, [ok(content, { matches: ordered })]))
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'match', context_lines: 0 }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('Found 60 matches'))
  assert.ok(output.includes('file-1.txt\nLine 1: match 1 '))
  assert.ok(output.includes('showing') && output.includes('of 60 returned match rows'))
  assert.ok(output.includes('Continue with native grep'))
  assert.ok(output.includes('native read with an exact offset/limit'))
  const shownRows = [...output.matchAll(/^Line ([1-9]\d*): /gm)].map(match => Number(match[1]))
  assert.ok(shownRows.length > 0 && shownRows.length < 60)
  assert.deepEqual(shownRows, Array.from({ length: shownRows.length }, (_, index) => index + 1))
  const nextMatch = ordered[shownRows.length]
  assert.ok(output.includes(`Next omitted match: "${nextMatch.path}":${nextMatch.lineNumber}`))
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('a main batch that concluded the turn forwards concludeTurn but never issues supplemental context reads', async () => {
  const matches = [{ path: 'a.txt', lineNumber: 2, line: 'hit a' }]
  const mainContext = { source: 'concluded', text: 'keep' }
  const fixture = createFixture(input => {
    assert.equal(input.calls.length, 1)
    return {
      results: [{ callId: input.calls[0].id, result: ok(grepEnvelope(matches), { matches }) }],
      additionalContexts: [mainContext],
      concluded: true,
    }
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'hit', context_lines: 2 }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1, 'no supplemental tools.execute after concluded main batch')
  assert.deepEqual(fixture.deferred, [mainContext])
  assert.equal(fixture.concluded.length, 1)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('hit a'))
  assert.ok(output.includes('main grep batch concluded the turn'))
  assert.equal(output.includes('Context "a.txt"'), false)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('Auto Review nested-call rejection stays a host failure with its diagnostic and native-tool permission hint', async () => {
  const diagnostic = 'Error: Auto review of tool "read" failed; its body was not executed: auto-review: the pending root call is missing or ambiguous in the session log'
  const fixture = createFixture(input => resultMap(input, [
    fail('AUTO_REVIEW_FAILED', 'AutoReviewFailedError', diagnostic),
  ]))
  const result = await fixture.tool.execute({
    requests: [{ mode: 'read', path: 'a.txt' }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.ok(output.includes('tool=read name="AutoReviewFailedError" code="AUTO_REVIEW_FAILED"'))
  assert.ok(output.includes('the pending root call is missing or ambiguous in the session log'))
  assert.ok(output.includes('call native read/grep directly through its already-authorized entries'))
  assert.ok(output.includes('this tool does not bypass host policy'))
})

test('cancellation is distinguished from failure and stops before any further nested call', async () => {
  const validArgs = { requests: [{ mode: 'read', path: 'a.txt' }] }

  const preAborted = createFixture(() => { throw new Error('must not execute') })
  preAborted.controller.abort(new Error('already cancelled'))
  await assert.rejects(preAborted.tool.execute(validArgs, preAborted.exec()), error => error.name === 'AbortError' && error.code === 'ABORTED')
  assert.equal(preAborted.calls.length, 0)

  const searchRequest = { mode: 'search', pattern: 'hit', context_lines: 2 }
  const matches = [{ path: 'a.txt', lineNumber: 2, line: 'hit' }]
  const during = createFixture((input, callIndex) => {
    assert.equal(callIndex, 0)
    during.controller.abort(new Error('cancel main'))
    return {
      results: [
        { callId: input.calls[0].id, result: ok(grepEnvelope(matches), { matches }) },
        { callId: input.calls[1].id, result: fail('ABORTED', 'AbortError', 'Error: tool call aborted') },
      ],
      additionalContexts: [{ source: 'cancelled-main', text: 'forward before abort' }],
      concluded: false,
    }
  })
  await assert.rejects(during.tool.execute({ requests: [searchRequest, { mode: 'read', path: 'b.txt' }] }, during.exec()), error => error.name === 'AbortError')
  assert.equal(during.calls.length, 1, 'no supplemental batch after cancellation')
  assert.deepEqual(during.deferred, [{ source: 'cancelled-main', text: 'forward before abort' }])

  const between = createFixture((input, callIndex) => {
    assert.equal(callIndex, 0)
    between.controller.abort(new Error('cancel after main'))
    return {
      results: [{ callId: input.calls[0].id, result: ok(grepEnvelope(matches), { matches }) }],
      additionalContexts: [{ source: 'between', text: 'forward' }],
      concluded: false,
    }
  })
  await assert.rejects(between.tool.execute({ requests: [searchRequest] }, between.exec()), error => error.name === 'AbortError')
  assert.equal(between.calls.length, 1)
  assert.equal(between.deferred.length, 1)

  const codeOnly = createFixture(input => ({
    results: [{ callId: input.calls[0].id, result: fail('ABORTED_BEFORE_DISPATCH', 'AbortError', 'Error: tool call aborted before dispatch') }],
    additionalContexts: [],
    concluded: false,
  }))
  await assert.rejects(codeOnly.tool.execute(validArgs, codeOnly.exec()), error => error.name === 'AbortError' && error.code === 'ABORTED')
  assert.equal(codeOnly.calls.length, 1)
})

test('a thrown host batch failure is propagated while partial contexts are forwarded', async () => {
  const failure = new Error('host batch failed')
  failure.partial = { results: [], additionalContexts: [{ source: 'partial', text: 'keep partial context' }], concluded: false }
  const fixture = createFixture(() => { throw failure })
  await assert.rejects(fixture.tool.execute({
    requests: [{ mode: 'read', path: 'a.txt' }],
  }, fixture.exec()), error => error === failure)
  assert.deepEqual(fixture.deferred, [{ source: 'partial', text: 'keep partial context' }])
})

test('genuine PTC binding nesting, remote host, missing or mismatched Agent/ToolStep, and missing signal are rejected before launch', async () => {
  const args = { requests: [{ mode: 'read', path: 'a.txt' }] }
  const cases = [
    ['genuine PTC binding step', fixture => {
      const runCode = { name: 'run_code' }
      const runCodeStep = {
        agent: fixture.agent,
        declarations: [runCode],
        declares(definition) { return definition === runCode },
      }
      fixture.replaceExec({
        parent: { token: Symbol('local-run-code-parent'), host: undefined },
        toolStep: runCodeStep,
      })
    }, /synthetic Native root.*genuine PTC binding nesting \(exec\.parent\) is unavailable on this host/],
    ['remote host', fixture => fixture.replaceExec({ host: { id: 'remote-host', cwd: '/remote' } }), /non-local/],
    ['no agent', fixture => fixture.replaceExec({ agent: undefined }), /Agent/],
    ['no ToolStep', fixture => fixture.replaceExec({ toolStep: undefined }), /ToolStep/],
    ['mismatched ToolStep agent', fixture => fixture.replaceExec({ toolStep: { ...fixture.step, agent: { id: 'other' } } }), /ToolStep/],
    ['shape-only ToolStep', fixture => fixture.replaceExec({ toolStep: { agent: fixture.agent, declarations: [] } }), /ToolStep/],
    ['missing outer definition', fixture => fixture.replaceExec({ definition: undefined }), /ToolStep/],
    ['foreign outer definition', fixture => fixture.replaceExec({ definition: { name: 'foreign' } }), /ToolStep/],
    ['missing signal', fixture => fixture.replaceExec({ signal: undefined }), /AbortSignal/],
  ]
  for (const [name, patch, pattern] of cases) {
    const fixture = createFixture(() => { throw new Error('must not execute') })
    patch(fixture)
    await assert.rejects(fixture.tool.execute(args, fixture.exec()), error => {
      assert.equal(error.name, 'ToolContextUnavailableError', name)
      assert.equal(error.code, 'TOOL_CONTEXT_UNAVAILABLE', name)
      assert.match(error.message, pattern, name)
      return true
    })
    assert.equal(fixture.calls.length, 0, name)
  }
})

test('the synthetic Native root used for auto-slim non-write PTC children executes slim_auto_read without exec.parent and runs inner read/grep', async () => {
  // Auto-slim replaces the PTC root of non-write children with a synthetic Native root, so slim_auto_read
  // receives neither exec.parent nor exec.host and its inner read/grep calls route through that root.
  const fixture = createFixture((input, callIndex) => {
    assert.equal(callIndex, 0)
    assert.equal(Object.hasOwn(input, 'parent'), false)
    assert.equal(input.agent, fixture.agent)
    assert.equal(input.toolStep, syntheticStep)
    assert.deepEqual(input.calls.map(call => call.name), ['read', 'grep'])
    return {
      results: [
        {
          callId: input.calls[0].id,
          result: ok(
            readEnvelope('C:/synthetic/a.txt', [{ number: 1, text: 'alpha' }], { totalLines: 1 }),
            readValue('C:/synthetic/a.txt', [{ number: 1, text: 'alpha' }]),
          ),
        },
        {
          callId: input.calls[1].id,
          result: ok(grepEnvelope([{ path: 'C:/synthetic/a.txt', lineNumber: 1, line: 'alpha' }]), {
            matches: [{ path: 'C:/synthetic/a.txt', lineNumber: 1, line: 'alpha' }],
          }),
        },
      ],
      additionalContexts: [],
      concluded: false,
    }
  })
  const syntheticDefinition = { ...fixture.tool, origin: fixture.tool }
  const syntheticStep = {
    agent: fixture.agent,
    declarations: [syntheticDefinition],
    declares(definition) { return definition === syntheticDefinition },
  }
  fixture.replaceExec({ definition: syntheticDefinition, toolStep: syntheticStep })
  const result = await fixture.tool.execute({
    requests: [
      { mode: 'read', path: 'a.txt' },
      { mode: 'search', pattern: 'alpha', path: 'a.txt', context_lines: 0 },
    ],
  }, fixture.exec())
  assert.equal(fixture.calls.length, 1)
  assert.match(fixture.output(result), /^slim_auto_read results/)
  assert.equal('parent' in fixture.exec(), false)
  assert.equal('host' in fixture.exec(), false)
})

test('validation rejects malformed keys, empty required fields, control characters, oversized inputs, unsafe offsets and every request before launch', async () => {
  const read = { mode: 'read', path: 'a.txt' }
  const search = { mode: 'search', pattern: 'x' }
  const invalid = [
    ['root not object', []],
    ['root extra key', { requests: [read], budget: 1 }],
    ['missing requests', {}],
    ['empty requests', { requests: [] }],
    ['too many requests', { requests: Array.from({ length: 5 }, () => read) }],
    ['non-array requests', { requests: 'x' }],
    ['request not object', { requests: [null] }],
    ['bad mode', { requests: [{ mode: 'glob', pattern: 'x' }] }],
    ['read missing path', { requests: [{ mode: 'read' }] }],
    ['read blank path', { requests: [{ mode: 'read', path: '   ' }] }],
    ['read combo pattern', { requests: [{ mode: 'read', path: 'a', pattern: 'x' }] }],
    ['read combo context', { requests: [{ mode: 'read', path: 'a', context_lines: 0 }] }],
    ['read offset zero', { requests: [{ ...read, offset: 0 }] }],
    ['read offset fraction', { requests: [{ ...read, offset: 1.5 }] }],
    ['read offset string', { requests: [{ ...read, offset: '1' }] }],
    ['read offset unsafe', { requests: [{ ...read, offset: Number.MAX_SAFE_INTEGER + 1 }] }],
    ['read offset addition overflow', { requests: [{ ...read, offset: Number.MAX_SAFE_INTEGER }] }],
    ['read offset overflow rounded down by addition', { requests: [{ ...read, offset: Number.MAX_SAFE_INTEGER, limit: 2 }] }],
    ['read limit zero', { requests: [{ ...read, limit: 0 }] }],
    ['read limit 81', { requests: [{ ...read, limit: 81 }] }],
    ['read limit string', { requests: [{ ...read, limit: '40' }] }],
    ['read path newline', { requests: [{ mode: 'read', path: 'a\nb' }] }],
    ['read path NUL', { requests: [{ mode: 'read', path: 'a\u0000b' }] }],
    ['read path too long', { requests: [{ mode: 'read', path: 'p'.repeat(1025) }] }],
    ['search missing pattern', { requests: [{ mode: 'search' }] }],
    ['search empty pattern', { requests: [{ mode: 'search', pattern: '' }] }],
    ['search pattern NUL', { requests: [{ mode: 'search', pattern: 'a\u0000b' }] }],
    ['search pattern too long', { requests: [{ mode: 'search', pattern: 'p'.repeat(4097) }] }],
    ['search combo limit', { requests: [{ ...search, limit: 10 }] }],
    ['search combo offset', { requests: [{ ...search, offset: 1 }] }],
    ['search path empty', { requests: [{ ...search, path: '' }] }],
    ['search path blank', { requests: [{ ...search, path: ' ' }] }],
    ['search path newline', { requests: [{ ...search, path: 'a\rb' }] }],
    ['search path too long', { requests: [{ ...search, path: 'p'.repeat(1025) }] }],
    ['search include negated', { requests: [{ ...search, include: '!*.js' }] }],
    ['search include list', { requests: [{ ...search, include: '*.js,*.ts' }] }],
    ['search include blank', { requests: [{ ...search, include: '   ' }] }],
    ['search include ESC', { requests: [{ ...search, include: '*\u001b.js' }] }],
    ['search include too long', { requests: [{ ...search, include: 'g'.repeat(1025) }] }],
    ['context lines negative', { requests: [{ ...search, context_lines: -1 }] }],
    ['context lines 9', { requests: [{ ...search, context_lines: 9 }] }],
    ['context lines fraction', { requests: [{ ...search, context_lines: 1.5 }] }],
    ['context lines string', { requests: [{ ...search, context_lines: '2' }] }],
    ['validate all before launch', { requests: [read, { mode: 'search', pattern: '' }] }],
  ]
  for (const [name, args] of invalid) {
    const fixture = createFixture(() => { throw new Error(`must not execute: ${name}`) })
    await assert.rejects(fixture.tool.execute(args, fixture.exec()), error => {
      assert.equal(error.name, 'ToolArgsError', name)
      assert.equal(error.code, 'INVALID_ARGS', name)
      assert.match(error.message, /^invalid arguments:/, name)
      return true
    })
    assert.equal(fixture.calls.length, 0, name)
  }
})

test('valid whitespace regex, brace include, offset boundary and path escaping are preserved exactly', async () => {
  const args = { requests: [
    { mode: 'search', pattern: '  ', path: 'dir\\子 目录\\a.txt', include: '*.{js,ts}', context_lines: 0 },
    { mode: 'read', path: 'C:\\tmp\\x y.txt', offset: Number.MAX_SAFE_INTEGER - 79, limit: 80 },
  ] }
  const fixture = createFixture(input => {
    assert.deepEqual(input.calls.map(decodeArgs), [
      { pattern: '  ', path: 'dir\\子 目录\\a.txt', include: '*.{js,ts}' },
      { file_path: 'C:\\tmp\\x y.txt', offset: Number.MAX_SAFE_INTEGER - 79, limit: 80 },
    ])
    return resultMap(input, [
      ok('No matches found', { matches: [] }),
      ok(readEnvelope('C:/tmp/x y.txt', [{ number: Number.MAX_SAFE_INTEGER, text: 'last safe line' }], { offset: Number.MAX_SAFE_INTEGER, totalLines: Number.MAX_SAFE_INTEGER })),
    ])
  })
  const result = await fixture.tool.execute(args, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.ok(output.includes('No matches found'))
  assert.ok(output.includes('last safe line'))
  assert.match(output, /^slim_auto_read partial results/)
  assert.equal(output.split(UNVERIFIED_WARNING).length - 1, 1)
  assert.deepEqual(result.summary, { requestCount: 2, errorCount: 0, unverifiedCount: 1, partial: true, complete: false })
})


test('verified short read and search results stay complete with the exact structured summary', async () => {
  const rows = [{ number: 4, text: 'alpha line' }]
  const matches = [{ path: 'b.txt', lineNumber: 2, line: 'needle here' }]
  const fixture = createFixture(input => resultMap(input, [
    ok(readEnvelope('C:/work/a.txt', rows, { offset: 4, totalLines: 4 }), readValue('C:/work/a.txt', rows, { offset: 4, totalLines: 4 })),
    ok(grepEnvelope(matches), { matches }),
  ]))
  const result = await fixture.tool.execute({
    requests: [
      { mode: 'read', path: 'a.txt', offset: 4, limit: 1 },
      { mode: 'search', pattern: 'needle' },
    ],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.match(output, /^slim_auto_read results/)
  assert.doesNotMatch(output, /partial results|WARNING:/)
  assert.ok(output.includes('4: alpha line'))
  assert.ok(output.includes('Line 2: needle here'))
  assert.deepEqual(result.summary, { requestCount: 2, errorCount: 0, unverifiedCount: 0, partial: false, complete: true })
  assert.deepEqual(Object.keys(result.summary), ['requestCount', 'errorCount', 'unverifiedCount', 'partial', 'complete'])
  assert.equal(JSON.stringify(result.summary).includes('a.txt'), false)
  const summarySchema = fixture.tool.output.schema.properties.summary
  assert.equal(summarySchema.required, true)
  assert.deepEqual(Object.keys(summarySchema.properties), ['requestCount', 'errorCount', 'unverifiedCount', 'partial', 'complete'])
  assert.ok(Object.values(summarySchema.properties).every(property => property.required === true))
})

test('short unverified read stays partial with one explicit bounded warning and no canonical reconstruction', async () => {
  const fixture = createFixture(input => {
    assert.equal(input.calls.length, 1)
    return resultMap(input, [ok('visible read snippet only', { lines: [{ number: 1, text: 'HIDDEN_CANONICAL_READ' }] })])
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'read', path: 'redacted.txt' }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('visible read snippet only'))
  assert.equal(output.includes('HIDDEN_CANONICAL_READ'), false)
  assert.equal(output.split(UNVERIFIED_WARNING).length - 1, 1)
  assert.ok(utf8(UNVERIFIED_WARNING) <= 380)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 1, partial: true, complete: false })
})


test('short unverified search stays partial with one warning even when context_lines is zero', async () => {
  const fixture = createFixture(input => {
    assert.equal(input.calls.length, 1)
    return resultMap(input, [ok('visible search snippet only', {
      matches: [{ path: 'secret.txt', lineNumber: 7, line: 'HIDDEN_CANONICAL_MATCH' }],
    })])
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'secret', context_lines: 0 }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes('visible search snippet only'))
  assert.equal(output.includes('HIDDEN_CANONICAL_MATCH'), false)
  assert.equal(output.includes('secret.txt'), false)
  assert.equal(output.split(UNVERIFIED_WARNING).length - 1, 1)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 1, partial: true, complete: false })
})

test('primary failures are counted separately from partial output and unverified primaries', async () => {
  const rows = [{ number: 1, text: 'ok' }]
  const fixture = createFixture(input => resultMap(input, [
    fail('POLICY_DENIED', 'PolicyError', 'Error: denied by host'),
    ok(readEnvelope('C:/work/ok.txt', rows, { offset: 1, totalLines: 1 }), readValue('C:/work/ok.txt', rows, { offset: 1, totalLines: 1 })),
  ]))
  const result = await fixture.tool.execute({
    requests: [
      { mode: 'read', path: 'denied.txt' },
      { mode: 'read', path: 'ok.txt', limit: 1 },
    ],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.match(output, /^slim_auto_read results/)
  assert.ok(output.includes('ERROR [1/2]: tool=read name="PolicyError" code="POLICY_DENIED" diagnostic=Error: denied by host'))
  assert.ok(output.includes('1: ok'))
  assert.equal(output.includes('WARNING:'), false)
  assert.deepEqual(result.summary, { requestCount: 2, errorCount: 1, unverifiedCount: 0, partial: false, complete: false })
})


test('native truncated grep previews prove complete and merge context without exposing hidden canonical tails', async () => {
  const canonicalLine = `VISIBLE_GREP_PREFIX_${'q'.repeat(4000)}_HIDDEN_CANONICAL_TAIL`
  const previewLine = 'VISIBLE_GREP_PREFIX_ (line truncated)'
  const matches = [{ path: 'long-lines.txt', lineNumber: 2, line: canonicalLine }]
  const grepText = grepEnvelope(matches, () => previewLine)
  const contextRows = [
    { number: 1, text: 'context before long hit' },
    { number: 2, text: canonicalLine },
    { number: 3, text: 'context after long hit' },
  ]
  const fixture = createFixture((input, callIndex) => {
    if (callIndex === 0) {
      assert.equal(input.calls.length, 1)
      assert.equal(input.calls[0].name, 'grep')
      return resultMap(input, [ok(grepText, { matches })])
    }
    assert.equal(callIndex, 1)
    assert.equal(input.calls.length, 1)
    assert.equal(input.calls[0].name, 'read')
    assert.deepEqual(decodeArgs(input.calls[0]), { file_path: 'long-lines.txt', offset: 1, limit: 3 })
    return resultMap(input, [ok(
      readEnvelope('C:/work/long-lines.txt', contextRows, { offset: 1, totalLines: 100 }),
      readValue('C:/work/long-lines.txt', contextRows, { offset: 1, totalLines: 100 }),
    )])
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'VISIBLE_GREP_PREFIX_', context_lines: 1 }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 2)
  assert.match(output, /^slim_auto_read results/)
  assert.doesNotMatch(output, /partial results|WARNING:/)
  assert.ok(output.includes(`Line 2: ${previewLine}`))
  assert.ok(output.includes('Context "long-lines.txt" lines 1-3'))
  assert.ok(output.includes('1: context before long hit'))
  assert.ok(output.includes('3: context after long hit'))
  assert.equal(output.includes('_HIDDEN_CANONICAL_TAIL'), false)
  assert.equal(output.includes(canonicalLine), false)
  assert.ok(utf8(output) <= 8192)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: false, complete: true })
})


test('budget truncation after preview proof renders visible preview rows and never expands canonical tails', async () => {
  const visiblePrefix = number => `ROW_${number}_VISIBLE_${'v'.repeat(48)}`
  const matches = Array.from({ length: 120 }, (_, index) => {
    const number = index + 1
    return {
      path: 'many.txt',
      lineNumber: number,
      line: `${visiblePrefix(number)}${'h'.repeat(320)}_HIDDEN_CANONICAL_TAIL_${number}`,
    }
  })
  const previewFor = match => `${visiblePrefix(match.lineNumber)} (line truncated)`
  const grepText = grepEnvelope(matches, previewFor)
  assert.ok(utf8(grepText) > 8192)
  const fixture = createFixture((input, callIndex) => {
    assert.equal(callIndex, 0)
    assert.equal(input.calls.length, 1)
    return resultMap(input, [ok(grepText, { matches })])
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'ROW_', context_lines: 0 }],
  }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.match(output, /^slim_auto_read partial results/)
  assert.ok(output.includes(`Line 1: ${previewFor(matches[0])}`))
  assert.ok(output.includes('(line truncated)'))
  assert.equal(output.includes('_HIDDEN_CANONICAL_TAIL_'), false)
  assert.equal(output.includes('h'.repeat(32)), false)
  assert.ok(output.includes('of 120 returned match rows'))
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})
