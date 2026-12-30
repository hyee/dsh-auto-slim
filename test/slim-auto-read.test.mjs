import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createSlimAutoReadTool } from '../lib/slim-auto-read.js'

const PARTIAL_SEARCH_NOTE = '(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)'
const UNVERIFIED_WARNING = 'WARNING: the visible output could not be verified against host results; only visible text is shown. Narrow native read/grep to known locations; do not infer no matches.'

const fakeDefineTool = options => options

function utf8(text) {
  return Buffer.byteLength(text, 'utf8')
}

function assertPartialHeader(text, ...reasons) {
  const [header] = text.split('\n', 1)
  assert.match(header, /^slim_auto_read partial results/)
  for (const reason of ['native output unverified', 'native output partial', 'batch truncated', 'context gaps']) {
    assert.equal(header.includes(reason), reasons.includes(reason), `${reason}: ${header}`)
  }
  assert.equal(header.includes('cap'), reasons.includes('batch truncated'), header)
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

function hostReadDefinition(defaultLines) {
  return {
    name: 'read',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: `Maximum number of lines to return. Defaults to ${defaultLines}.`,
        },
      },
    },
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

function createFixture(handler, { getOptions, getSpillStore, hostTools, isEnabled } = {}) {
  const calls = []
  const tools = {
    async execute(input) {
      calls.push(input)
      return handler(input, calls.length - 1)
    },
    ...hostTools,
  }
  const tool = createSlimAutoReadTool({
    defineTool: fakeDefineTool,
    tools,
    isEnabled,
    getOptions,
    getSpillStore,
  })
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
    output(result, maxBytes = 8192) {
      const blocks = tool.output.render({}, result)
      assert.equal(blocks.length, 1)
      assert.equal(blocks[0].type, 'text')
      assert.ok(utf8(blocks[0].text) <= maxBytes, `result is ${utf8(blocks[0].text)} UTF-8 bytes`)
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
  assert.match(fixture.tool.description, /^Inside run_code, do not call this wrapper: it is unavailable.*tools[.]read.*tools[.]grep.*sequentially.*stop on denial/)
  assert.match(fixture.tool.description, /batch .*configured limits/)
  const { requests } = fixture.tool.parameters
  assert.equal(requests.type, 'array')
  assert.match(requests.description, /configured max.*default cap 4\b.*hard cap 8\b/)
  const read = requests.items.oneOf.find(item => item.properties.mode.const === 'read')
  assert.match(read.properties.limit.description, /configured max.*default cap 80\b.*hard cap 500\b/)
  assert.equal(typeof fixture.tool.isConcurrencySafe, 'function')
  assert.equal(fixture.tool.isConcurrencySafe({ requests: [{ mode: 'read', path: 'a.txt' }] }), true)
  assert.equal(fixture.tool.isConcurrencySafe({
    requests: Array.from({ length: 4 }, (_, index) => ({ mode: 'search', pattern: `needle-${index}` })),
  }), true)
})

test('a captured slim_auto_read step cannot start a batch or supplement hits while disabled', async () => {
  let enabled = false
  const matches = [{ path: 'a.txt', lineNumber: 4, line: 'needle' }]
  const fixture = createFixture(input => {
    enabled = false
    return resultMap(input, [ok(grepEnvelope(matches), { matches })])
  }, { isEnabled: agent => agent === fixture.agent && enabled })
  const search = () => fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'needle', context_lines: 1 }],
  }, fixture.exec())
  await assert.rejects(search, /disabled/)
  assert.equal(fixture.calls.length, 0)
  enabled = true
  await assert.rejects(search, /disabled/)
  assert.deepEqual(fixture.calls.flatMap(batch => batch.calls.map(call => call.name)), ['grep'])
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
function nativeRows(path, rows, options) {
  return ok(readEnvelope(path, rows, options), readValue(path, rows, options))
}

test('supplement proof rejects rewritten envelopes, absent proof, drift, missing hits and host errors', async () => {
  const path = 'change.txt'
  const matches = [{ path, lineNumber: 5, line: 'original hit' }]
  const rows = [{ number: 4, text: 'neighbor' }, { number: 5, text: 'original hit' }]
  const options = { offset: 4 }
  const text = readEnvelope(path, rows, options)
  for (const [supplement, diagnostic] of [
    [ok(text.replace('neighbor', 'rewritten'), readValue(path, rows, options)), /not verified/i],
    [ok(text), /not verified/i],
    [nativeRows(path, rows, { offset: 3 }), /not verified/i],
    [nativeRows(path, [...rows, { number: 6, text: 'extra' }, { number: 7, text: 'extra' }], options), /not verified/i],
    [nativeRows(path, [rows[0], { number: 5, text: 'drift' }], options), /changed/i],
    [nativeRows(path, [rows[0]], options), /changed/i],
    [fail('POLICY_DENIED', 'PolicyError', 'denied'), /POLICY_DENIED/],
    [undefined, /MISSING_RESULT/],
  ]) {
    const fixture = createFixture((input, batch) => resultMap(input, [batch ? supplement : ok(grepEnvelope(matches), { matches })]))
    const result = await fixture.tool.execute({ requests: [{ mode: 'search', pattern: 'hit', context_lines: 1 }] }, fixture.exec())
    const output = fixture.output(result)
    assertPartialHeader(output, 'context gaps')
    assert.match(output, /Line 5: original hit/)
    assert.match(output, diagnostic)
    assert.doesNotMatch(output, /neighbor|rewritten|drift|extra/)
    assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
  }
})

test('supplement proof compares only a proven public preview prefix and never expands the hit', async () => {
  const path = 'preview.txt'
  const matches = [{ path, lineNumber: 1, line: 'visible:HIDDEN' }]
  for (const [text, complete] of [['visible:OTHER', true], ['wrong:OTHER', false]]) {
    const fixture = createFixture((input, batch) => resultMap(input, [batch
      ? nativeRows(path, [{ number: 1, text }, { number: 2, text: 'next row' }])
      : ok(grepEnvelope(matches, () => 'visible: (line truncated)'), { matches })]))
    const result = await fixture.tool.execute({ requests: [{ mode: 'search', pattern: 'visible', context_lines: 1 }] }, fixture.exec())
    assert.ok(fixture.output(result).includes('Line 1: visible: (line truncated)'))
    assert.doesNotMatch(result.text, /HIDDEN|OTHER/)
    assert.equal(result.text.includes('next row'), complete)
    assert.equal(result.summary.complete, complete)
    assert.equal(result.summary.partial, !complete)
  }
})

test('centered context honors host readLimit without paging, including file start and EOF', async () => {
  for (const [hit, totalLines, offset, missing] of [[100, 120, 98, 92], [1, 40, 1, 6], [100, 100, 98, 92], [2, 3, 1, null]]) {
    const path = 'center.txt'
    const matches = [{ path, lineNumber: hit, line: 'needle' }]
    const fixture = createFixture((input, batch) => {
      if (!batch) return resultMap(input, [ok(grepEnvelope(matches), { matches })])
      assert.deepEqual(input.calls.map(decodeArgs), [{ file_path: path, offset, limit: 5 }])
      const rows = Array.from({ length: Math.min(5, totalLines - offset + 1) }, (_, i) => ({
        number: offset + i, text: offset + i === hit ? 'needle' : `around ${offset + i}`,
      }))
      return resultMap(input, [nativeRows(path, rows, { offset, totalLines })])
    }, { hostTools: { get: () => hostReadDefinition(5) } })
    const result = await fixture.tool.execute({ requests: [{ mode: 'search', pattern: 'needle', context_lines: 8 }] }, fixture.exec())
    assert.equal(fixture.calls.length, 2)
    const output = fixture.output(result)
    assert.ok(output.includes(`Line ${hit}: needle`))
    assert.ok(output.includes(`around ${hit === 1 ? 5 : offset}`))
    assert.equal(result.summary.partial, missing !== null)
    assert.equal(result.summary.complete, missing === null)
    if (missing !== null) {
      assertPartialHeader(output, 'context gaps')
      assert.match(output, new RegExp(`partial context.*offset=${missing}\\b`))
    }
  }
})

function searchHit(path, lineNumber, line = `source ${lineNumber}`) {
  return { path, lineNumber, line }
}

function grepResult(matches) {
  return ok(grepEnvelope(matches), { matches })
}

function sourceRead(call, text = number => `source ${number}`) {
  const { file_path, offset, limit } = decodeArgs(call)
  const rows = Array.from({ length: limit }, (_, i) => ({ number: offset + i, text: text(offset + i) }))
  return nativeRows(file_path, rows, { offset, totalLines: 200 })
}

test('batch reuse shares an exact window once across searches and reports a shared denial', async () => {
  const path = 'shared.txt'
  for (const denied of [false, true]) {
    const fixture = createFixture((input, batch) => {
      if (!batch) {
        assert.deepEqual(input.calls.map(decodeArgs), [{ pattern: 'source' }, { pattern: '25' }])
        return resultMap(input, input.calls.map(() => grepResult([searchHit(path, 25)])))
      }
      assert.deepEqual(input.calls.map(decodeArgs), [{ file_path: path, offset: 24, limit: 3 }])
      return resultMap(input, [denied ? fail('POLICY_DENIED', 'PolicyError', 'blocked') : sourceRead(input.calls[0])])
    })
    const requests = ['source', '25'].map(pattern => ({ mode: 'search', pattern, context_lines: 1 }))
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    const output = fixture.output(result)
    assert.equal(fixture.calls.length, 2)
    assert.match(output, /searches 1, 2/)
    assert.match(output, /Line 25: source 25/)
    assert.ok(output.includes('[2/2] search pattern="25"'))
    assert.equal(output.split('24: source 24').length - 1, denied ? 0 : 1)
    assert.equal(output.includes('POLICY_DENIED'), denied)
    assert.deepEqual(result.summary, { requestCount: 2, errorCount: 0, unverifiedCount: 0, partial: denied, complete: !denied })
  }
})

test('batch reuse requires a complete visible primary range, exact identity and matching hit', async () => {
  const path = 'dir/sample.txt'
  for (const scenario of ['covered', 'eof', 'different', 'drift', 'unverified', 'capped', 'short']) {
    const request = { mode: 'read', path: scenario === 'different' ? 'other/sample.txt' : path, offset: 3, limit: scenario === 'short' ? 3 : 7 }
    const fixture = createFixture((input, batch) => {
      if (batch) return resultMap(input, [sourceRead(input.calls[0])])
      assert.deepEqual(input.calls.map(call => call.name), ['grep', 'read'])
      let read = sourceRead(input.calls[1], n => n === 5 && scenario === 'drift' ? 'other' : `source ${n}`)
      if (scenario === 'unverified') read = ok(read.content[0].text)
      if (scenario === 'eof' || scenario === 'capped') {
        const capped = scenario === 'capped'
        read = nativeRows(path, read.value.lines.slice(0, capped ? 5 : 3), { offset: 3, capped, totalLines: capped ? 50 : 5 })
      }
      return resultMap(input, [grepResult([searchHit(path, 5)]), read])
    })
    const requests = [{ mode: 'search', pattern: 'source', context_lines: 2 }, request]
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    const covered = scenario === 'covered' || scenario === 'eof'
    assert.equal(fixture.calls.length, covered ? 1 : 2, scenario)
    assert.ok(fixture.output(result).includes('4: source 4'))
    if (covered) {
      assert.equal(result.summary.complete, true)
      assert.equal(result.text.split('4: source 4').length - 1, 1)
    }
  }
})

test('a neighboring hit from another search has a visible target even when one window is omitted', async () => {
  const path = 'adjacent.txt'
  const matches = [searchHit(path, 6, 'six:HIDDEN')]
  const preview = ok(grepEnvelope(matches, () => 'six: (line truncated)'), { matches })
  for (const [context, omit] of [[0, false], [1, false], [1, true]]) {
    const fixture = createFixture((input, batch) => resultMap(input, batch ? input.calls.map(call =>
      sourceRead(call, n => n === 6 ? 'six:OTHER' : n === 7 && omit ? '长🙂'.repeat(500) : `source ${n}`))
      : [grepResult([searchHit(path, 5)]), preview]), { getOptions: () => ({ maxOutputBytes: 1400 }) })
    const requests = [{ mode: 'search', pattern: '5', context_lines: 1 }, { mode: 'search', pattern: 'six', context_lines: context }]
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    const output = fixture.output(result, 1400)
    assert.match(output, /4: source 4\n> Line 5: source 5\n6: \[see search 2\]/)
    assert.match(output, /\[2\/2\] search[^]*Line 6: six: \(line truncated\)/)
    assert.equal(output.split('six: (line truncated)').length - 1, 1)
    assert.doesNotMatch(output, /HIDDEN|OTHER|长/)
    if (omit) assert.match(output, /offset=7\b/)
    assert.equal(result.summary.complete, !omit)
  }
})

test('a reused primary window cannot expand its neighbor from a zero-context search', async () => {
  const path = 'neighbor.txt'
  const matches = [searchHit(path, 6, 'six:HIDDEN')]
  const fixture = createFixture(input => resultMap(input, [
    sourceRead(input.calls[0], n => n === 6 ? 'six:OTHER' : `source ${n}`),
    grepResult([searchHit(path, 5)]), ok(grepEnvelope(matches, () => 'six: (line truncated)'), { matches }),
  ]))
  const requests = [{ mode: 'read', path, offset: 4, limit: 3 },
    { mode: 'search', pattern: '5', context_lines: 1 }, { mode: 'search', pattern: 'six' }]
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  assert.equal(fixture.calls.length, 1)
  assert.doesNotMatch(fixture.output(result), /HIDDEN|OTHER/)
  assert.match(result.text, /> Line 5: source 5\n6: \[see search 3\]/)
  assert.equal(result.text.split('six: (line truncated)').length - 1, 1)
})

test('primary reuse keeps different public versions of a hit with their own searches in either order', async () => {
  const path = 'variants.txt'
  const matches = [searchHit(path, 5, 'prefix:extended:public')]
  const short = 'prefix: (line truncated)'
  const long = 'prefix:extended: (line truncated)'
  for (const variants of [[short, long, matches[0].line], [matches[0].line, long, short], [short, long]]) {
    const fixture = createFixture(input => resultMap(input, [
      sourceRead(input.calls[0], n => n === 5 ? matches[0].line : `source ${n}`),
      ...variants.map(text => ok(grepEnvelope(matches, () => text), { matches })),
    ]))
    const requests = [{ mode: 'read', path, offset: 4, limit: 3 },
      ...variants.map(() => ({ mode: 'search', pattern: 'prefix', context_lines: 1 }))]
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    const [, read, ...searches] = fixture.output(result).split(/\n\n(?=\[\d+\/)/)
    assert.equal(fixture.calls.length, 1)
    assert.match(read, /> Line 5: prefix: \(line truncated\)/)
    for (const [i, text] of variants.entries()) {
      assert.ok(searches[i].endsWith(text === short ? 'Line 5 [read 1]' : `Line 5: ${text}`))
    }
    assert.equal(result.summary.complete, true)
  }
})

test('sharing a supplement does not replace a distinct primary grep row with another preview', async () => {
  const path = 'variants.txt'
  const matches = [searchHit(path, 5, 'prefix:public')]
  const preview = ok(grepEnvelope(matches, () => 'prefix: (line truncated)'), { matches })
  const fixture = createFixture((input, batch) => resultMap(input, batch
    ? [sourceRead(input.calls[0], n => n === 5 ? matches[0].line : `source ${n}`)] : [preview, grepResult(matches)]))
  const requests = ['prefix', 'public'].map(pattern => ({ mode: 'search', pattern, context_lines: 1 }))
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  assert.equal(fixture.calls[1].calls.length, 1)
  assert.match(fixture.output(result), /> Line 5: prefix: \(line truncated\) \[search 1\][^]*\[2\/2\] search[^]*Line 5: prefix:public/)
})

test('an unrelated context request cannot rewrite an independent read for a zero-context preview', async () => {
  const path = 'independent.txt'
  const matches = [searchHit(path, 1, 'prefix:HIDDEN')]
  const read = nativeRows(path, [{ number: 1, text: 'prefix:independent' }])
  const fixture = createFixture(input => resultMap(input, [read,
    ok(grepEnvelope(matches, () => 'prefix: (line truncated)'), { matches }), grepResult([])]))
  const requests = [{ mode: 'read', path }, { mode: 'search', pattern: 'prefix' }, { mode: 'search', pattern: 'missing', context_lines: 1 }]
  const output = fixture.output(await fixture.tool.execute({ requests }, fixture.exec()))
  assert.ok(output.includes(read.content[0].text))
  assert.doesNotMatch(output, /HIDDEN/)
})

test('supplements reject conflicting file identities but allow canonical absolute paths and Windows spelling', async () => {
  for (const [path, actual, same] of [
    ['/a/name.txt', '/b/name.txt', false],
    ['C:\\a\\name.txt', 'D:/a/name.txt', false],
    ['C:\\a\\name.txt', 'c:/A/name.txt', true],
    ['src/name.txt', '/work/src/name.txt', true],
    ['src/name.txt', '/b/other.txt', false],
    ['src/name.txt', '/work/other-src/name.txt', false],
    ['src/name.txt', '/work/SRC/name.txt', false],
    ['./src/name.txt', '/work/src/name.txt', true],
    ['src\\Name.txt', 'C:/work/SRC/name.txt', true],
    ['src/name.txt', 'C:\\work\\other\\name.txt', false],
  ]) {
    const read = nativeRows(actual, [{ number: 1, text: 'neighbor' }, { number: 2, text: 'source 2' }])
    const fixture = createFixture((input, batch) => resultMap(input, [batch ? read : grepResult([searchHit(path, 2)])]))
    const result = await fixture.tool.execute({ requests: [{ mode: 'search', pattern: 'source', context_lines: 1 }] }, fixture.exec())
    const output = fixture.output(result)
    assert.equal(output.includes('neighbor'), same, path)
    assert.match(output, /Line 2: source 2/)
    if (!same) {
      assert.ok(!output.includes(actual))
      assert.match(output, /context omitted.*offset=1\b/)
    }
    assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: !same, complete: same })
  }
})

test('a different absolute read result cannot satisfy a primary context reuse request', async () => {
  const path = '/a/name.txt'
  const fixture = createFixture((input, batch) => resultMap(input, batch ? [sourceRead(input.calls[0])] : [
    nativeRows('/b/name.txt', [{ number: 1, text: 'other' }, { number: 2, text: 'source 2' }]), grepResult([searchHit(path, 2)]),
  ]))
  const requests = [{ mode: 'read', path }, { mode: 'search', pattern: 'source', context_lines: 1 }]
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  assert.equal(fixture.calls.length, 2)
  assert.match(fixture.output(result), /1: source 1\n> Line 2: source 2/)
  assert.doesNotMatch(result.text, /\[read 1\]/)
})

test('a relative primary with conflicting path segments is displayed but not reused for context', async () => {
  const path = 'src/name.txt'
  const read = nativeRows('/b/other.txt', [{ number: 1, text: 'other' }, { number: 2, text: 'source 2' }])
  const fixture = createFixture((input, batch) => resultMap(input, batch
    ? [sourceRead(input.calls[0])] : [read, grepResult([searchHit(path, 2)])]))
  const requests = [{ mode: 'read', path }, { mode: 'search', pattern: 'source', context_lines: 1 }]
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  assert.equal(fixture.calls.length, 2)
  assert.ok(fixture.output(result).includes(read.content[0].text))
  assert.match(result.text, /1: source 1\n> Line 2: source 2/)
  assert.doesNotMatch(result.text, /\[read 1\]/)
})

test('a changed neighboring search hit invalidates the window rather than producing a stale reference', async () => {
  const path = 'adjacent.txt'
  const fixture = createFixture((input, batch) => resultMap(input, batch
    ? [sourceRead(input.calls[0], n => n === 6 ? 'changed neighbor' : `source ${n}`)]
    : [5, 6].map(n => grepResult([searchHit(path, n)]))))
  const requests = [{ mode: 'search', pattern: '5', context_lines: 1 }, { mode: 'search', pattern: '6' }]
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  assert.match(fixture.output(result), /context omitted.*offset=4\b/)
  assert.match(result.text, /Line 5: source 5[^]*Line 6: source 6/)
  assert.doesNotMatch(result.text, /see search|changed neighbor|4: source 4/)
  assert.equal(result.summary.partial, true)
})

test('disjoint windows split a long merged range without re-reading any line', async () => {
  for (const numbers of [[10, 20, 30, 40], [10, 20, 30, 32, 33, 34]]) {
    const hits = numbers.map(n => searchHit('long.txt', n))
    const fixture = createFixture((input, batch) => resultMap(input, batch ? input.calls.map(call => sourceRead(call)) : [grepResult(hits)]))
    const result = await fixture.tool.execute({ requests: [{ mode: 'search', pattern: 'source', context_lines: 8 }] }, fixture.exec())
    const ranges = fixture.calls[1].calls.map(decodeArgs)
    assert.equal(ranges.length, 2)
    assert.ok(ranges.every(r => r.limit <= 40 && numbers.some(n => n >= r.offset && n < r.offset + r.limit)))
    const readLines = ranges.flatMap(r => Array.from({ length: r.limit }, (_, i) => r.offset + i))
    assert.deepEqual(readLines, Array.from({ length: numbers.at(-1) + 7 }, (_, i) => i + 2))
    const output = fixture.output(result)
    for (const n of readLines) assert.equal(output.split(`: source ${n}\n`).length - 1 + Number(output.endsWith(`: source ${n}`)), 1)
    assert.equal(result.summary.complete, true)
  }
})

test('rotation gives distinct searches and files a chance before any second file window', async () => {
  const groups = ['one', 'two'].map(name => [
    ...[5, 25, 45, 65].map(n => searchHit(`${name}.txt`, n)), searchHit(`${name}-other.txt`, 80),
  ])
  const fixture = createFixture((input, batch) => resultMap(input, batch ? input.calls.map(call => sourceRead(call)) : groups.map(grepResult)))
  const requests = ['one', 'two'].map(pattern => ({ mode: 'search', pattern, context_lines: 1 }))
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  assert.deepEqual(fixture.calls[1].calls.map(call => decodeArgs(call).file_path), ['one.txt', 'two.txt', 'one-other.txt', 'two-other.txt'])
  const output = fixture.output(result)
  assert.equal(output.split('omitted 3 planned windows').length - 1, 2)
  assert.equal(output.split('offset=24').length - 1, 2)
  assert.equal(output.split('Line 65: source 65').length - 1, 2)
  assert.equal(result.summary.partial, true)
})

test('small budget selects the largest safe number of windows, reserving Unicode errors and all hits', async () => {
  const path = '目录/🌱.txt'
  const hits = [5, 25, 45, 65].map(n => searchHit(path, n))
  let maxOutputBytes = 1024
  const fixture = createFixture(input => resultMap(input, input.calls.map(call => call.name === 'grep' ? grepResult(hits)
    : fail('POLICY_DENIED', 'PolicyError', '实测🙂'.repeat(200)))), { getOptions: () => ({ maxOutputBytes }) })
  const requests = [{ mode: 'search', pattern: '源🌱', context_lines: 1 }]
  for (const [bytes, count, offset] of [[1024, 1, 24], [1400, 2, 44], [1880, 3, 64], [2300, 4, null]]) {
    maxOutputBytes = bytes
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    const output = fixture.output(result, bytes)
    assert.equal(fixture.calls.at(-1).calls[0].name, 'read')
    assert.equal(fixture.calls.at(-1).calls.length, count)
    assert.equal(output.split('POLICY_DENIED').length - 1, count)
    assert.ok(output.includes(grepEnvelope(hits)))
    if (offset) assert.ok(output.includes(`offset=${offset}`))
    assert.ok(!output.includes('\uFFFD'))
    assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
  }
})

test('a 1 KiB budget keeps all primary hits when only the window omission warning overflows', async () => {
  const requests = [{ mode: 'search', pattern: 'source', context_lines: 1 }]
  const title = '[1/1] search pattern="source" context_lines=1'
  const header = 'slim_auto_read partial results: context gaps'
  for (const spare of [0, 50]) {
    const hits = [5, 25, 45, 65].map(n => searchHit('file.txt', n))
    const size = utf8(`${header}\n\n${title}\n${grepEnvelope(hits)}`)
    hits[0].line += 'x'.repeat(1024 - size - spare)
    const fixture = createFixture(input => resultMap(input, [grepResult(hits)]), { getOptions: () => ({ maxOutputBytes: 1024 }) })
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    assert.equal(fixture.calls.length, 1)
    const output = fixture.output(result, 1024)
    assert.equal(utf8(output), 1024 - spare)
    assertPartialHeader(output, 'context gaps')
    assert.ok(output.includes(grepEnvelope(hits)))
    assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
  }
})

test('source order interleaves verified context, original grep hits and omitted windows without duplicating rows', async () => {
  const hits = [5, 3, 20].map(n => searchHit('a.txt', n))
  const fixture = createFixture((input, batch) => resultMap(input, batch
    ? [sourceRead(input.calls[0]), fail('DENIED', 'PolicyError', 'blocked')] : [grepResult(hits)]))
  const result = await fixture.tool.execute({ requests: [{ mode: 'search', pattern: 'source', context_lines: 1 }] }, fixture.exec())
  const output = fixture.output(result)
  const rows = output.split('\n').filter(row => row.includes(': source '))
  assert.deepEqual(rows, ['2: source 2', '> Line 3: source 3', '4: source 4', '> Line 5: source 5', '6: source 6', 'Line 20: source 20'])
  assert.ok(output.includes('DENIED'))
  assert.equal(result.summary.partial, true)
})

test('context fallback keeps shared grep previews inline and in spill without dangling references or hidden tails', async () => {
  const path = '文件/长🙂.txt'
  const hits = [searchHit(path, 2, 'preview:HIDDEN')]
  const preview = grepEnvelope(hits, () => 'preview: (line truncated)')
  const saved = []
  const fixture = createFixture((input, batch) => resultMap(input, batch
    ? [sourceRead(input.calls[0], n => n === 2 ? 'preview:OTHER' : `row ${n} ${'长🙂'.repeat(500)}`)]
    : input.calls.map(() => ok(preview, { matches: hits }))), {
    getOptions: () => ({ maxOutputBytes: 1100, spill: true }),
    getSpillStore: () => ({ saveText({ content }) {
      saved.push(content)
      return { locator: 'spill://s/结果', retrievalHint: '提示🙂'.repeat(100) }
    } }),
  })
  fixture.agent.session = { header: { id: 'test' } }
  const requests = ['one', 'two'].map(pattern => ({ mode: 'search', pattern, context_lines: 1 }))
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  const output = fixture.output(result, 1100)
  assert.equal(fixture.calls[1].calls.length, 1)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].split('row 1 ').length - 1, 1)
  assert.equal(saved[0].split('Line 2: preview: (line truncated)').length - 1, 1)
  assert.equal(output.split('Line 2: preview: (line truncated)').length - 1, 2)
  assert.ok(output.includes('offset=1'))
  assert.ok(output.includes('spill://s/结果'))
  assert.doesNotMatch(output, /row 1 |Context "|see request/i)
  assert.doesNotMatch(output + saved[0], /HIDDEN|OTHER|\uFFFD/)
  assert.equal(result.summary.complete, false)
  assert.equal(result.summary.partial, true)
})

test('context fallback tries later small windows and points at the first missing source row', async () => {
  const path = '文件🙂.txt'
  const hits = [10, 35].map(n => searchHit(path, n))
  const fixture = createFixture((input, batch) => resultMap(input, batch ? input.calls.map(call =>
    sourceRead(call, n => n === 9 ? '过长'.repeat(600) : `source ${n}`)) : [grepResult(hits)]), {
    getOptions: () => ({ maxOutputBytes: 1450 }),
  })
  const result = await fixture.tool.execute({ requests: [{ mode: 'search', pattern: 'source', context_lines: 1 }] }, fixture.exec())
  const output = fixture.output(result, 1450)
  assert.match(output, /offset=9\b/)
  assert.doesNotMatch(output, /过长/)
  assert.match(output, /Line 10: source 10/)
  assert.match(output, /34: source 34\n> Line 35: source 35\n36: source 36/)
  assert.equal(result.summary.partial, true)
})

test('batch reuse marks the hit inside a covered primary read without expanding the public preview', async () => {
  const path = 'primary.txt'
  const hits = [searchHit(path, 5, 'prefix:HIDDEN')]
  const preview = grepEnvelope(hits, () => 'prefix: (line truncated)')
  const fixture = createFixture(input => resultMap(input, [
    sourceRead(input.calls[0], n => n === 5 ? 'prefix:OTHER' : `source ${n}`), ok(preview, { matches: hits }),
  ]))
  const requests = [{ mode: 'read', path, offset: 3, limit: 5 }, { mode: 'search', pattern: 'prefix', context_lines: 2 }]
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 1)
  assert.doesNotMatch(output, /HIDDEN|OTHER/)
  assert.equal(output.split('Line 5: prefix: (line truncated)').length - 1, 1)
  assert.match(output, /4: source 4\n> Line 5: prefix: \(line truncated\)\n6: source 6/)
  assert.equal(result.summary.complete, true)
})

test('context fallback preserves covered primary hits when spill space is tight', async () => {
  const hits = [searchHit('primary.txt', 5), searchHit('large.txt', 8)]
  const fixture = createFixture((input, batch) => resultMap(input, batch
    ? [sourceRead(input.calls[0], n => n === 8 ? 'source 8' : '长🙂'.repeat(500))]
    : [sourceRead(input.calls[0], n => n === 5 ? 'source 5' : 'a'.repeat(80)), grepResult(hits)]), {
    getOptions: () => ({ maxOutputBytes: 1150, spill: true }),
    getSpillStore: () => ({ saveText: () => ({ locator: 'spill://file', retrievalHint: '提示🙂'.repeat(100) }) }),
  })
  fixture.agent.session = { header: { id: 'tight' } }
  const requests = [{ mode: 'read', path: 'primary.txt', offset: 3, limit: 5 }, { mode: 'search', pattern: 'source', context_lines: 1 }]
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  const output = fixture.output(result, 1150)
  assert.deepEqual(fixture.calls[1].calls.map(decodeArgs), [{ file_path: 'large.txt', offset: 7, limit: 3 }])
  assert.ok(output.includes('4: ' + 'a'.repeat(80)))
  assert.match(output, /Line 5: source 5/)
  assert.match(output, /Line 8: source 8/)
  assert.match(output, /offset=7\b/)
  assert.match(output, /spill:\/\/file/)
  assert.equal(result.summary.partial, true)
})

test('centered context rejects EOF that contradicts a later hit outside the clamped read', async () => {
  const path = 'shortened.txt'
  const hits = [searchHit(path, 1), searchHit(path, 7)]
  const fixture = createFixture((input, batch) => {
    if (!batch) return resultMap(input, [grepResult(hits)])
    assert.deepEqual(input.calls.map(decodeArgs), [{ file_path: path, offset: 1, limit: 5 }])
    return resultMap(input, [nativeRows(path, [{ number: 1, text: 'source 1' }, { number: 2, text: 'new neighbor' }])])
  }, { hostTools: { get: () => hostReadDefinition(5) } })
  const result = await fixture.tool.execute({ requests: [{ mode: 'search', pattern: 'source', context_lines: 8 }] }, fixture.exec())
  const output = fixture.output(result)
  assert.ok(output.includes(grepEnvelope(hits)))
  assert.doesNotMatch(output, /new neighbor/)
  assert.match(output, /changed/)
  assert.equal(result.summary.partial, true)
  assert.equal(result.summary.complete, false)
})

test('batch reuse excludes a capped primary read without exposing a preview tail', async () => {
  const path = 'capped.txt'
  const hits = [searchHit(path, 1, 'prefix:HIDDEN')]
  const fixture = createFixture((input, batch) => resultMap(input, batch
    ? [sourceRead(input.calls[0], n => n === 1 ? 'prefix:OTHER' : 'next line')]
    : [nativeRows(path, [{ number: 1, text: 'prefix:OTHER' }], { capped: true, totalLines: 10 }),
      ok(grepEnvelope(hits, () => 'prefix: (line truncated)'), { matches: hits })]))
  const requests = [{ mode: 'read', path, limit: 5 }, { mode: 'search', pattern: 'prefix', context_lines: 1 }]
  const result = await fixture.tool.execute({ requests }, fixture.exec())
  const output = fixture.output(result)
  assert.equal(fixture.calls.length, 2)
  assert.doesNotMatch(output, /HIDDEN|OTHER/)
  assert.match(output, /next line/)
  assert.match(output, /Output capped/)
  assert.equal(result.summary.partial, true)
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
          readValue('C:/abs/src/a.js', contextRows, { offset: 1, totalLines: 20 }),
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
    ['a.txt', 4, 6],
    ['b.txt', 19, 21],
    ['c.txt', 6, 8],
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
        if (args.file_path === 'a.txt') {
          return { callId: call.id, result: fail('POLICY_DENIED', 'PolicyError', 'Error: context blocked by policy') }
        }
        const rows = []
        for (let line = args.offset; line < args.offset + args.limit; line += 1) {
          const hit = hitsByPath.get(args.file_path).get(line)
          rows.push({ number: line, text: hit ?? `CTX ${args.file_path} ${line}` })
        }
        return {
          callId: call.id,
          result: nativeRows(`C:/work/${args.file_path}`, rows, { offset: args.offset, totalLines: 100 }),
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
    'Context "b.txt" lines 19-21',
    'Context "c.txt" lines 6-8',
  ]
  let previous = -1
  for (const label of labels) {
    const position = output.indexOf(label)
    assert.ok(position > previous, `${label} is ordered`)
    previous = position
  }
  assert.equal(output.includes('Context "a.txt"'), false)
  assert.equal(output.includes('Context "z.txt" lines 29-31'), false)
  assert.ok(output.includes('HIT z 30'))
  assert.ok(output.includes('offset=29'))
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
    assertPartialHeader(output, 'native output unverified', 'context gaps')
    assert.equal(output.split('the visible output could not be verified against host results').length - 1, 1, `${item.name}: one unverified warning`)
    assert.equal(output.split('WARNING:').length - 1, 1, `${item.name}: one combined warning`)
    const warning = output.split('\n').find(line => line.startsWith('WARNING: '))
    assert.ok(warning?.endsWith(UNVERIFIED_WARNING.slice('WARNING: '.length)), warning)
    assert.ok(utf8(warning) <= 380)
    assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 1, partial: true, complete: false })
  }
})

test('native grep recovery keeps the whole locator or gives a real narrower search instead', async () => {
  const matches = [searchHit('big.txt', 1, 'x'.repeat(4000)), searchHit('big.txt', 2)]
  for (const [length, fits] of [[70, true], [200, false]]) {
    const locator = `spill://native/${'目录🙂'.repeat(length)}/end.txt`
    const hint = `(Full grep result stored at: ${locator}. Read the spill file.)`
    const text = `Found 1 of 2 matches\n\nbig.txt\nLine 1: ${matches[0].line}\n\n${hint}`
    const fixture = createFixture(input => resultMap(input, [ok(text, { matches })]), { getOptions: () => ({ maxOutputBytes: 1500 }) })
    const requests = [{ mode: 'search', pattern: 'x', context_lines: 1 }]
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    const output = fixture.output(result, 1500)
    assert.equal(output.includes(hint), fits)
    assert.ok(!output.replace(hint, '').includes('spill://native'))
    assert.match(output, /native grep with a narrower|native grep using a narrower/)
    assert.equal(fixture.calls.length, 1)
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

test('a tight request budget keeps every section and error code before diagnostic detail, including with spill', async () => {
  const limit = 1024
  const locator = 'spill://s/many-diagnostics.txt'
  const longText = '很长🙂'.repeat(300)
  for (const requestCount of [4, 8]) {
    const spill = requestCount === 8
    const errors = Array.from({ length: requestCount }, (_, index) => index === requestCount - 1
      ? fail('FS_NOT_FOUND', 'FsError', 'Missing file')
      : fail(`FS_READ_FAILED_${index + 1}`, 'FsError', longText))
    const fixture = createFixture(input => resultMap(input, errors), {
      getOptions: () => ({ maxRequests: requestCount, maxOutputBytes: limit, spill }),
      getSpillStore: () => ({ saveText: () => ({ locator, retrievalHint: `Read ${locator} ${longText}` }) }),
    })
    fixture.agent.session = { header: { id: 'session-batch' } }
    const requests = errors.map((_, index) => ({ mode: 'read', path: spill ? `file-${index + 1}-${'汉'.repeat(70)}.txt` : `${index + 1}.txt` }))
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    const output = fixture.output(result, limit)
    const sections = output.split('\n\n')
    assert.match(sections[0], /^slim_auto_read partial results/)
    for (const [index, error] of errors.entries()) {
      assert.ok(sections[index + 1]?.startsWith(`[${index + 1}/${requestCount}] read`))
      assert.ok(sections[index + 1].includes(error.error.info.code))
    }
    assert.equal(output.includes(locator), spill)
  }
})

test('compact output keeps a short verified section that still fits, with or without spill', async () => {
  const rows = [{ number: 1, text: 'short result 八🙂' }]
  const short = readEnvelope('C:/work/short.txt', rows, { totalLines: 1 })
  const longRows = Array.from({ length: 40 }, (_, i) => ({ number: i + 1, text: '长行🙂'.repeat(12) }))
  const locator = 'spill://s/mixed-reads.txt'
  for (const spill of [true, false]) {
    const siblings = spill ? [ok(readEnvelope('C:/work/long.txt', longRows), readValue('C:/work/long.txt', longRows))]
      : Array.from({ length: 3 }, () => fail('FS_READ_FAILED', 'FsError', '错误'.repeat(300)))
    const fixture = createFixture(input => resultMap(input, [
      ok(short, readValue('C:/work/short.txt', rows, { totalLines: 1 })), ...siblings,
    ]), {
      getOptions: () => ({ maxOutputBytes: 1024, spill }),
      getSpillStore: () => ({ saveText: () => ({ locator, retrievalHint: `Read ${locator} ${'提示'.repeat(100)}` }) }),
    })
    fixture.agent.session = { header: { id: 'session-batch' } }
    const output = fixture.output(await fixture.tool.execute({ requests: [
      { mode: 'read', path: 'short.txt' }, ...siblings.map((_, i) => ({ mode: 'read', path: `long-${i}.txt` })),
    ] }, fixture.exec()), 1024)
    assert.ok(output.includes(short), `spill=${spill}`)
    assert.ok(output.includes(`[2/${1 + siblings.length}] read`))
    assert.equal(output.includes(locator), spill)
  }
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
    text: matches[index]?.line ?? `ctx ${index + 1} ${'文'.repeat(280)}`,
  }))
  const fixture = createFixture((input, callIndex) => {
    if (callIndex === 0) return resultMap(input, [ok(grepText, { matches })])
    assert.equal(callIndex, 1)
    assert.equal(input.calls.length, 1)
    assert.equal(input.calls[0].name, 'read')
    assert.deepEqual(decodeArgs(input.calls[0]), { file_path: 'g.txt', offset: 1, limit: 32 })
    return resultMap(input, [nativeRows('C:/work/g.txt', contextRows, { offset: 1, totalLines: 100 })])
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
  assert.match(output, /offset=25\b/)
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

test('incremental search budgeting keeps Unicode rows and notes within the exact byte cap', async () => {
  const matches = Array.from({ length: 8 }, (_, index) => ({
    path: index === 0 ? '目录/甲.txt' : '目录/乙.txt',
    lineNumber: index + 1,
    line: `匹配🌱${'界'.repeat(61)}-${index + 1}`,
  }))
  const fixture = createFixture(input => resultMap(input, [ok(grepEnvelope(matches), { matches })]), {
    getOptions: () => ({ maxOutputBytes: 1024 }),
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: '匹配', context_lines: 0 }],
  }, fixture.exec())
  const output = fixture.output(result)
  const shownRows = [...output.matchAll(/^Line ([1-9]\d*): /gm)].map(match => Number(match[1]))
  assert.ok(utf8(output) <= 1024)
  assert.ok(shownRows.length >= 2 && shownRows.length < matches.length)
  assert.deepEqual(shownRows, Array.from({ length: shownRows.length }, (_, index) => index + 1))
  assert.ok(output.includes('目录/乙.txt\nLine 2: 匹配🌱'))
  assert.ok(output.includes(`Next omitted match: "目录/乙.txt":${shownRows.length + 1}.`))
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

test('a parent token cannot authorize reads even if the step declares the wrapper and live tools exist', async () => {
  const fixture = createFixture(assert.fail)
  const lookups = []
  fixture.tools.getRegistration = name => { lookups.push(name); return { name } }
  fixture.replaceExec({ parent: { token: Symbol('program') } })
  for (const requests of [[], [{ mode: 'read', path: 'a.txt' }]]) {
    await assert.rejects(fixture.tool.execute({ requests }, fixture.exec()), {
      code: 'TOOL_CONTEXT_UNAVAILABLE', message: /unavailable.*before starting.*stop on denial.*only completed call counts/,
    })
  }
  assert.deepEqual(lookups, [])
  assert.equal(fixture.calls.length, 0)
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
    }, /TOOL_CONTEXT_UNAVAILABLE: .*cannot verify the read[/]grep bindings for this PTC step/],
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

test('verified native byte caps are partial without triggering spill; a requested range stays complete', async () => {
  const path = 'C:/work/a.txt'
  const firstLine = { number: 1, text: 'alpha line' }
  const cases = [
    { limit: 2, rows: [firstLine], capped: true },
    { limit: 2, rows: [], capped: true },
    { limit: 1, rows: [firstLine], capped: false },
  ]
  let saves = 0
  const fixture = createFixture((input, index) => {
    const { rows, capped } = cases[index]
    const options = { totalLines: 2, capped }
    return resultMap(input, [ok(readEnvelope(path, rows, options), readValue(path, rows, options))])
  }, {
    getOptions: () => ({ spill: true }),
    getSpillStore: () => ({ saveText() { saves += 1 } }),
  })
  fixture.agent.session = { header: { id: 'session-read-cap' } }

  for (const { limit, rows, capped } of cases) {
    const result = await fixture.tool.execute({ requests: [{ mode: 'read', path, limit }] }, fixture.exec())
    const output = fixture.output(result)
    assert.ok(output.includes(readEnvelope(path, rows, { totalLines: 2, capped })))
    if (capped) assertPartialHeader(output, 'native output partial')
    else assert.match(output, /^slim_auto_read results/)
    assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: capped, complete: !capped })
  }
  assert.equal(saves, 0)
})

test('a verified zero-row native cap stays verified when the inline envelope cannot fit', async () => {
  const path = `C:/work/${'路径/'.repeat(180)}file.txt`
  const options = { totalLines: 2, capped: true }
  const fixture = createFixture(input => resultMap(input, [ok(readEnvelope(path, [], options), readValue(path, [], options))]), {
    getOptions: () => ({ maxOutputBytes: 1024 }),
  })
  const result = await fixture.tool.execute({ requests: [{ mode: 'read', path: 'file.txt' }] }, fixture.exec())
  const output = fixture.output(result, 1024)
  assert.match(output, /native read output was omitted to fit the output budget/)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})

test('short unverified read stays partial with one explicit bounded warning and no canonical reconstruction', async () => {
  const path = 'C:/work/redacted.txt'
  const rows = [
    { number: 1, text: 'visible read snippet only' },
    { number: 2, text: 'HIDDEN_CANONICAL_READ'.repeat(12) },
    { number: 3, text: 'visible read tail' },
  ]
  const text = readEnvelope(path, rows)
  const [first, last] = text.split(`2: ${rows[1].text}`)
  const visible = `${first}[output ${text.length} chars; showing first ${first.length} and last ${last.length}]${last}`
  const fixture = createFixture(input => {
    assert.equal(input.calls.length, 1)
    return resultMap(input, [ok(visible, readValue(path, rows))])
  })
  const result = await fixture.tool.execute({
    requests: [{ mode: 'read', path: 'redacted.txt' }],
  }, fixture.exec())
  const output = fixture.output(result)
  assertPartialHeader(output, 'native output unverified')
  assert.ok(output.includes(visible))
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
  assert.equal(fixture.calls.length, 1)
  assertPartialHeader(output, 'native output unverified')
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

test('budget options are read live per execute, defaulted when invalid, and clamped to hard bounds', async () => {
  const rows = Array.from({ length: 6 }, (_, index) => ({ number: index + 1, text: `line ${index + 1}` }))
  let options = { maxRequests: 1, maxReadLines: 2, alignReadLimit: false }
  let optionsAgent
  let throwOptions = false
  const fixture = createFixture(input => ({
    results: input.calls.map(call => {
      assert.equal(call.name, 'read')
      const args = decodeArgs(call)
      const shown = rows.slice(0, args.limit)
      return {
        callId: call.id,
        result: ok(
          readEnvelope('C:/work/a.txt', shown, { offset: 1, totalLines: rows.length }),
          readValue('C:/work/a.txt', shown, { offset: 1, totalLines: rows.length }),
        ),
      }
    }),
    additionalContexts: [],
    concluded: false,
  }), {
    getOptions: agent => {
      optionsAgent = agent
      if (throwOptions) throw new Error('settings unavailable')
      return options
    },
  })
  const read = { mode: 'read', path: 'a.txt' }
  const invalid = async (args, pattern) => {
    const before = fixture.calls.length
    await assert.rejects(fixture.tool.execute(args, fixture.exec()), error => {
      assert.equal(error.name, 'ToolArgsError')
      assert.equal(error.code, 'INVALID_ARGS')
      assert.match(error.message, pattern)
      return true
    })
    assert.equal(fixture.calls.length, before, 'invalid arguments must not launch child calls')
  }

  await invalid({ requests: [read, read] }, /requests must contain 1 to 1 items/)
  assert.equal(optionsAgent, fixture.agent)
  await invalid({ requests: [{ ...read, limit: 3 }] }, /requests\[0\]\.limit must be between 1 and 2/)
  let result = await fixture.tool.execute({ requests: [read] }, fixture.exec())
  let output = fixture.output(result)
  assert.deepEqual(decodeArgs(fixture.calls[0].calls[0]), { file_path: 'a.txt', offset: 1, limit: 2 })
  assert.ok(output.includes('offset=1 limit=2'))
  assert.match(output, /^slim_auto_read results/)
  assert.equal(result.summary.complete, true)

  options = { maxRequests: 2, maxReadLines: 5, alignReadLimit: false }
  result = await fixture.tool.execute({ requests: [read, { ...read, offset: 1, limit: 3 }] }, fixture.exec())
  output = fixture.output(result)
  assert.deepEqual(fixture.calls[1].calls.map(decodeArgs), [
    { file_path: 'a.txt', offset: 1, limit: 5 },
    { file_path: 'a.txt', offset: 1, limit: 3 },
  ])
  assert.ok(output.includes('offset=1 limit=5'))
  assert.ok(output.includes('offset=1 limit=3'))
  await invalid({ requests: [read, read, read] }, /requests must contain 1 to 2 items/)
  await invalid({ requests: [{ ...read, limit: 6 }] }, /requests\[0\]\.limit must be between 1 and 5/)

  throwOptions = true
  result = await fixture.tool.execute({ requests: [read, read, read, read] }, fixture.exec())
  output = fixture.output(result)
  assert.deepEqual(fixture.calls.at(-1).calls.map(decodeArgs), Array.from({ length: 4 }, () => ({
    file_path: 'a.txt', offset: 1, limit: 40,
  })))
  await invalid({ requests: [read, read, read, read, read] }, /requests must contain 1 to 4 items/)

  throwOptions = false
  options = { maxRequests: 99, maxReadLines: 0, maxOutputBytes: 1, alignReadLimit: 'yes', spill: 'yes' }
  await invalid({ requests: Array.from({ length: 9 }, () => read) }, /requests must contain 1 to 8 items/)
  await invalid({ requests: [{ ...read, limit: 2 }] }, /requests\[0\]\.limit must be between 1 and 1/)
  result = await fixture.tool.execute({ requests: [read] }, fixture.exec())
  assert.deepEqual(decodeArgs(fixture.calls.at(-1).calls[0]), { file_path: 'a.txt', offset: 1, limit: 1 })

  options = { maxRequests: '2', maxReadLines: 12, alignReadLimit: 0, spill: 1 }
  await invalid({ requests: Array.from({ length: 5 }, () => read) }, /requests must contain 1 to 4 items/)
  result = await fixture.tool.execute({ requests: [read] }, fixture.exec())
  assert.deepEqual(decodeArgs(fixture.calls.at(-1).calls[0]), { file_path: 'a.txt', offset: 1, limit: 12 })
})

test('configured output budget drives headers, truncation and clamping without exceeding the cap', async () => {
  const longRows = Array.from({ length: 300 }, (_, index) => ({
    number: index + 1,
    text: `ROW_${index + 1}_${'文'.repeat(90)}`,
  }))
  let options = { maxOutputBytes: 1500, maxReadLines: 500 }
  const fixture = createFixture(input => {
    assert.equal(input.calls.length, 1)
    return resultMap(input, [ok(
      readEnvelope('C:/work/long.txt', longRows, { offset: 1, totalLines: longRows.length }),
      readValue('C:/work/long.txt', longRows, { offset: 1, totalLines: longRows.length }),
    )])
  }, { getOptions: () => options })
  const args = { requests: [{ mode: 'read', path: 'long.txt', limit: 300 }] }

  let result = await fixture.tool.execute(args, fixture.exec())
  let output = fixture.output(result, 1500)
  assert.match(output, /^slim_auto_read partial results \(1500-byte UTF-8 cap\)/)
  assertPartialHeader(output, 'batch truncated')
  assert.equal(result.summary.partial, true)
  assert.equal(result.summary.complete, false)
  assert.equal(output.includes('\uFFFD'), false)

  options = { maxOutputBytes: 4096, maxReadLines: 500 }
  result = await fixture.tool.execute(args, fixture.exec())
  output = fixture.output(result, 4096)
  assert.match(output, /^slim_auto_read partial results \(4 KiB UTF-8 cap\)/)

  options = { maxOutputBytes: 1, maxReadLines: 500 }
  result = await fixture.tool.execute(args, fixture.exec())
  output = fixture.output(result, 1024)
  assert.match(output, /^slim_auto_read partial results \(1 KiB UTF-8 cap\)/)

  options = { maxOutputBytes: 1000000, maxReadLines: 500 }
  result = await fixture.tool.execute(args, fixture.exec())
  output = fixture.output(result, 65536)
  assert.ok(utf8(readEnvelope('C:/work/long.txt', longRows, { offset: 1, totalLines: longRows.length })) > 65536)
  assert.match(output, /^slim_auto_read partial results \(64 KiB UTF-8 cap\)/)
})

test('host read limit alignment clamps native read requests and headers using the visible read definition', async () => {
  const rows = Array.from({ length: 60 }, (_, index) => ({ number: index + 1, text: `line ${index + 1}` }))
  const lookups = []
  const fixture = createFixture(input => ({
    results: input.calls.map(call => {
      if (call.name === 'grep') return { callId: call.id, result: ok('No matches found', { matches: [] }) }
      const args = decodeArgs(call)
      const shown = rows.slice(args.offset - 1, args.offset - 1 + args.limit)
      return {
        callId: call.id,
        result: ok(
          readEnvelope('C:/work/a.txt', shown, { offset: args.offset, totalLines: rows.length }),
          readValue('C:/work/a.txt', shown, { offset: args.offset, totalLines: rows.length }),
        ),
      }
    }),
    additionalContexts: [],
    concluded: false,
  }), {
    getOptions: () => ({ alignReadLimit: true }),
    hostTools: {
      get(name, scope) {
        lookups.push({ name, scope })
        return name === 'read' ? hostReadDefinition(12) : undefined
      },
    },
  })
  const result = await fixture.tool.execute({
    requests: [
      { mode: 'read', path: 'a.txt' },
      { mode: 'read', path: 'a.txt', limit: 30 },
      { mode: 'read', path: 'a.txt', limit: 5 },
      { mode: 'search', pattern: 'x' },
    ],
  }, fixture.exec())
  assert.deepEqual(fixture.calls[0].calls.map(call => call.name), ['read', 'read', 'read', 'grep'])
  assert.deepEqual(decodeArgs(fixture.calls[0].calls[0]), { file_path: 'a.txt', offset: 1, limit: 12 })
  assert.deepEqual(decodeArgs(fixture.calls[0].calls[1]), { file_path: 'a.txt', offset: 1, limit: 12 })
  assert.deepEqual(decodeArgs(fixture.calls[0].calls[2]), { file_path: 'a.txt', offset: 1, limit: 5 })
  assert.deepEqual(decodeArgs(fixture.calls[0].calls[3]), { pattern: 'x' })
  const output = fixture.output(result)
  assert.ok(output.includes('read "a.txt" offset=1 limit=12'))
  assert.ok(output.includes('read "a.txt" offset=1 limit=5'))
  assert.equal(output.includes('limit=30'), false)
  assert.equal(output.includes('limit=40'), false)
  assert.equal(output.split(UNVERIFIED_WARNING).length - 1, 0)
  assert.deepEqual(lookups, [{ name: 'read', scope: fixture.agent }])
  assert.match(output, /^slim_auto_read results/)
  assert.equal(result.summary.complete, true)
})

test('host read limit alignment is disabled explicitly and never changes limits when discovery is unavailable or unparsable', async () => {
  async function runDefaultRead({ options, hostTools }) {
    const rows = Array.from({ length: 60 }, (_, index) => ({ number: index + 1, text: `line ${index + 1}` }))
    const fixture = createFixture(input => {
      assert.equal(input.calls.length, 1)
      const args = decodeArgs(input.calls[0])
      const shown = rows.slice(args.offset - 1, args.offset - 1 + args.limit)
      return resultMap(input, [ok(
        readEnvelope('C:/work/a.txt', shown, { offset: args.offset, totalLines: rows.length }),
        readValue('C:/work/a.txt', shown, { offset: args.offset, totalLines: rows.length }),
      )])
    }, { getOptions: () => options, ...hostTools === undefined ? {} : { hostTools } })
    const result = await fixture.tool.execute({ requests: [{ mode: 'read', path: 'a.txt' }] }, fixture.exec())
    return { args: decodeArgs(fixture.calls[0].calls[0]), output: fixture.output(result), result }
  }

  let lookups = 0
  let run = await runDefaultRead({
    options: { alignReadLimit: false },
    hostTools: { get() { lookups += 1; return hostReadDefinition(12) } },
  })
  assert.equal(run.args.limit, 40)
  assert.equal(lookups, 0, 'disabled alignment does not inspect the host read definition')

  run = await runDefaultRead({
    options: { alignReadLimit: true },
    hostTools: { get() { throw new Error('tools service unavailable') } },
  })
  assert.equal(run.args.limit, 40)
  assert.equal(run.result.summary.complete, true)

  run = await runDefaultRead({
    options: { alignReadLimit: true },
    hostTools: {
      get() { return undefined },
      getAll(scope) {
        assert.equal(scope !== undefined, true)
        return [{ name: 'grep', parameters: {} }, hostReadDefinition(16)]
      },
    },
  })
  assert.equal(run.args.limit, 16)
  assert.ok(run.output.includes('offset=1 limit=16'))

  run = await runDefaultRead({
    options: { alignReadLimit: true },
    hostTools: {
      get() {
        return { name: 'read', parameters: { properties: { limit: { description: 'Maximum number of lines to return.' } } } }
      },
    },
  })
  assert.equal(run.args.limit, 40)

  run = await runDefaultRead({
    options: { alignReadLimit: true },
    hostTools: { get() { return hostReadDefinition(0) } },
  })
  assert.equal(run.args.limit, 40)

  run = await runDefaultRead({
    options: { alignReadLimit: true },
    hostTools: { get() { return hostReadDefinition(100) } },
  })
  assert.equal(run.args.limit, 40, 'a larger host limit does not raise the requested limit')
})

test('optional spill saves the full visible report before budget truncation and appends a bounded locator hint', async () => {
  const matches = Array.from({ length: 80 }, (_, index) => ({
    path: 'big.txt',
    lineNumber: index + 1,
    line: `VISIBLE_ROW_${index + 1}_${'v'.repeat(60)}`,
  }))
  const visible = grepEnvelope(matches)
  const hidden = matches.map((match, index) => index === 40
    ? { ...match, line: 'HIDDEN_CANONICAL_SECRET_LINE' }
    : match)
  const locator = 'spill://session/slim_auto_read.txt'
  const retrievalHint = 'Read spill://session/slim_auto_read.txt to recover the complete report.'
  const saved = []
  const store = {
    async saveText(request) {
      saved.push(request)
      return { locator, retrievalHint }
    },
  }
  const fixture = createFixture(input => {
    assert.equal(input.calls.length, 1)
    return resultMap(input, [ok(visible, { matches: hidden })])
  }, {
    getOptions: () => ({ maxOutputBytes: 2048, spill: true }),
    getSpillStore: () => store,
  })
  fixture.agent.session = { header: { id: 'session-42' } }
  const result = await fixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'VISIBLE_ROW_', context_lines: 0 }],
  }, fixture.exec())
  const output = fixture.output(result, 2048)
  assert.equal(saved.length, 1)
  const request = saved[0]
  assert.deepEqual(request.owner, { sessionId: 'session-42' })
  assert.deepEqual(request.source, {
    kind: 'tool',
    toolName: 'slim_auto_read',
    callId: 'outer-call-1',
    label: 'result',
  })
  assert.equal(request.suggestedName, 'slim_auto_read.txt')
  assert.ok(utf8(request.content) > 2048)
  assert.ok(request.content.includes('Line 1: VISIBLE_ROW_1_'))
  assert.ok(request.content.includes('Line 80: VISIBLE_ROW_80_'))
  assert.ok(request.content.includes(UNVERIFIED_WARNING))
  assert.equal(request.content.includes('HIDDEN_CANONICAL_SECRET_LINE'), false)
  assertPartialHeader(request.content, 'native output unverified')
  assert.match(output, /^slim_auto_read partial results \(2 KiB UTF-8 cap\)/)
  assertPartialHeader(output, 'native output unverified', 'batch truncated')
  assert.ok(output.includes(locator))
  assert.ok(output.includes(retrievalHint))
  assert.equal(output.includes('Line 80: VISIBLE_ROW_80_'), false)
  assert.equal(output.includes('HIDDEN_CANONICAL_SECRET_LINE'), false)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 1, partial: true, complete: false })
})

test('spill does not save when disabled, when output fits, or when only intrinsic host partial output exists', async () => {
  const saved = []
  const store = {
    async saveText(request) {
      saved.push(request)
      return { locator: 'spill://unexpected', retrievalHint: 'Read spill://unexpected.' }
    },
  }
  const rows = Array.from({ length: 40 }, (_, index) => ({
    number: index + 1,
    text: `ROW_${index + 1}_${'x'.repeat(50)}`,
  }))
  function readFixture(options) {
    const fixture = createFixture(input => {
      assert.equal(input.calls.length, 1)
      const args = decodeArgs(input.calls[0])
      const shown = rows.slice(0, args.limit)
      return resultMap(input, [ok(
        readEnvelope('C:/work/long.txt', shown, { offset: 1, totalLines: rows.length }),
        readValue('C:/work/long.txt', shown, { offset: 1, totalLines: rows.length }),
      )])
    }, { getOptions: () => options, getSpillStore: () => store })
    fixture.agent.session = { header: { id: 'session-1' } }
    return fixture
  }

  let fixture = readFixture({ maxOutputBytes: 2048, spill: false })
  let result = await fixture.tool.execute({ requests: [{ mode: 'read', path: 'long.txt' }] }, fixture.exec())
  let output = fixture.output(result, 2048)
  assert.match(output, /^slim_auto_read partial results/)
  assert.equal(output.includes('spill://unexpected'), false)
  assert.equal(saved.length, 0, 'disabled spill must not save')
  assert.equal(result.summary.partial, true)

  fixture = readFixture({ maxOutputBytes: 65536, spill: true })
  result = await fixture.tool.execute({ requests: [{ mode: 'read', path: 'long.txt' }] }, fixture.exec())
  output = fixture.output(result, 65536)
  assert.match(output, /^slim_auto_read results/)
  assert.equal(output.includes('spill://unexpected'), false)
  assert.equal(saved.length, 0, 'untruncated output must not be saved')
  assert.equal(result.summary.complete, true)

  const matches = [
    { path: 'real.txt', lineNumber: 1, line: 'actual match' },
    { path: 'real.txt', lineNumber: 2, line: 'second actual' },
    { path: 'real.txt', lineNumber: 3, line: 'third actual' },
  ]
  const hostSpilled = 'Found 1 of 3 matches\n\nreal.txt\nLine 1: actual match\n\n(Full grep result stored at: C:/spill/grep.txt. Read spill://host/grep.txt for all matches.)'
  const searchFixture = createFixture(input => resultMap(input, [ok(hostSpilled, { matches })]), {
    getOptions: () => ({ maxOutputBytes: 8192, spill: true }),
    getSpillStore: () => store,
  })
  searchFixture.agent.session = { header: { id: 'session-1' } }
  result = await searchFixture.tool.execute({
    requests: [{ mode: 'search', pattern: 'actual', context_lines: 0 }],
  }, searchFixture.exec())
  output = searchFixture.output(result, 8192)
  assertPartialHeader(output, 'native output partial')
  assert.ok(output.includes('Full grep result stored at: C:/spill/grep.txt'))
  assert.equal(output.includes('spill://unexpected'), false)
  assert.equal(saved.length, 0, 'intrinsic host partial output that fits must not be saved')
  assert.equal(result.summary.partial, true)
  assert.equal(result.summary.complete, false)
})

test('spill save failures, invalid refs, and missing prerequisites degrade to the normal partial result', async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    number: index + 1,
    text: `ROW_${index + 1}_${'x'.repeat(50)}`,
  }))
  const attempts = []
  let shouldReject = false
  let response = { locator: 'spill://ok', retrievalHint: 'Read spill://ok.' }
  const store = {
    async saveText(request) {
      attempts.push(request)
      if (shouldReject) throw new Error('disk full')
      return response
    },
  }
  function build({ getSpillStore = () => store, includeSession = true, sessionId = 'session-1', includeCallId = true } = {}) {
    const fixture = createFixture(input => {
      assert.equal(input.calls.length, 1)
      const args = decodeArgs(input.calls[0])
      const shown = rows.slice(0, args.limit)
      return resultMap(input, [ok(
        readEnvelope('C:/work/long.txt', shown, { offset: 1, totalLines: rows.length }),
        readValue('C:/work/long.txt', shown, { offset: 1, totalLines: rows.length }),
      )])
    }, {
      getOptions: () => ({ maxOutputBytes: 2048, spill: true }),
      ...getSpillStore === undefined || getSpillStore === null ? {} : { getSpillStore },
    })
    if (includeSession) fixture.agent.session = { header: sessionId === null ? {} : { id: sessionId } }
    if (!includeCallId) fixture.replaceExec({ callId: undefined })
    return fixture
  }
  async function run(fixture) {
    const result = await fixture.tool.execute({ requests: [{ mode: 'read', path: 'long.txt' }] }, fixture.exec())
    const output = fixture.output(result, 2048)
    assert.match(output, /^slim_auto_read partial results \(2 KiB UTF-8 cap\)/)
    assert.equal(result.summary.partial, true)
    assert.equal(result.summary.complete, false)
    return output
  }

  shouldReject = true
  let output = await run(build())
  assert.equal(attempts.length, 1)
  assert.equal(output.includes('spill://ok'), false)
  assert.equal(output.includes('slim_auto_read full result saved'), false)

  shouldReject = false
  for (const invalid of [null, {}, { locator: 'spill://ok', retrievalHint: '' }, { locator: '', retrievalHint: 'Read spill://ok.' }, { locator: '   ', retrievalHint: 'Read spill://ok.' }, { locator: 'spill://ok' }]) {
    attempts.length = 0
    response = invalid
    output = await run(build())
    assert.equal(attempts.length, 1)
    assert.equal(output.includes('slim_auto_read full result saved'), false)
  }
  response = { locator: 'spill://ok', retrievalHint: 'Read spill://ok.' }

  attempts.length = 0
  output = await run(build({ getSpillStore: () => { throw new Error('spill service unavailable') } }))
  assert.equal(attempts.length, 0)
  assert.equal(output.includes('slim_auto_read full result saved'), false)

  attempts.length = 0
  output = await run(build({ getSpillStore: null }))
  assert.equal(attempts.length, 0)
  assert.equal(output.includes('slim_auto_read full result saved'), false)

  attempts.length = 0
  output = await run(build({ includeSession: false }))
  assert.equal(attempts.length, 0)
  assert.equal(output.includes('slim_auto_read full result saved'), false)

  attempts.length = 0
  output = await run(build({ sessionId: null }))
  assert.equal(attempts.length, 0)
  assert.equal(output.includes('slim_auto_read full result saved'), false)

  attempts.length = 0
  output = await run(build({ includeCallId: false }))
  assert.equal(attempts.length, 0)
  assert.equal(output.includes('slim_auto_read full result saved'), false)
})

test('a spill locator must not displace required diagnostic codes in a compact batch', async () => {
  const code = 'FS_FAILED_' + 'X'.repeat(18)
  const errors = Array.from({ length: 8 }, () => fail(code, 'FsError', '长'.repeat(500)))
  const locator = `spill://result/${'x'.repeat(590)}/end.txt`
  const fixture = createFixture(input => resultMap(input, errors), {
    getOptions: () => ({ maxRequests: 8, maxOutputBytes: 1024, spill: true }),
    getSpillStore: () => ({ saveText: () => ({ locator, retrievalHint: 'Read this result.' }) }),
  })
  fixture.agent.session = { header: { id: 'errors' } }
  const requests = errors.map(() => ({ mode: 'read', path: 'long'.repeat(40) }))
  const output = fixture.output(await fixture.tool.execute({ requests }, fixture.exec()), 1024)
  assert.equal(output.split(code).length - 1, 8)
  assert.doesNotMatch(output, /spill:\/\/result/)
})

test('a long spill locator is exact or absent without losing the first omitted line', async () => {
  const path = 'large.txt'
  const rows = [{ number: 1, text: 'first' }, { number: 2, text: '长🙂'.repeat(500) }]
  const requests = [{ mode: 'read', path }]
  for (const [length, fits] of [[90, true], [260, false]]) {
    const locator = `spill://result/${'目录🙂'.repeat(length)}/end.txt`
    const fixture = createFixture(input => resultMap(input, [nativeRows(path, rows)]), {
      getOptions: () => ({ maxOutputBytes: 1500, spill: true }),
      getSpillStore: () => ({ saveText: () => ({ locator, retrievalHint: `Read ${locator} ${'说明'.repeat(100)}` }) }),
    })
    fixture.agent.session = { header: { id: 'long' } }
    const result = await fixture.tool.execute({ requests }, fixture.exec())
    const output = fixture.output(result, 1500)
    assert.equal(output.includes(locator), fits)
    assert.doesNotMatch(output.replaceAll(locator, ''), /spill:\/\/result|\uFFFD/)
    assert.match(output, /1: first[^]*native read offset=2\b/)
    assert.equal(output.includes('full result saved'), fits)
    assert.equal(result.summary.partial, true)
  }
})

test('spill locator notice stays intact and output remains within non-KiB budgets at Unicode boundaries', async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    number: index + 1,
    text: `第${index + 1}行🙂${'汉'.repeat(80)}`,
  }))
  const locator = 'spill://s/结果🙂.txt'
  const retrievalHint = `请读取 ${locator} 获取完整结果 ${'说明'.repeat(300)}`
  const saved = []
  const fixture = createFixture(input => resultMap(input, [ok(
    readEnvelope('长文件🙂.txt', rows, { offset: 1, totalLines: 40 }),
    readValue('长文件🙂.txt', rows, { offset: 1, totalLines: 40 }),
  )]), {
    getOptions: () => ({ maxOutputBytes: 1500, maxReadLines: 40, spill: true }),
    getSpillStore: () => ({
      async saveText(request) {
        saved.push(request)
        return { locator, retrievalHint }
      },
    }),
  })
  fixture.agent.session = { header: { id: 'session-🙂' } }
  const result = await fixture.tool.execute({
    requests: [{ mode: 'read', path: '长文件🙂.txt' }],
  }, fixture.exec())
  const output = fixture.output(result, 1500)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].owner.sessionId, 'session-🙂')
  assert.ok(saved[0].content.includes('第40行🙂'))
  assert.match(output, /^slim_auto_read partial results \(1500-byte UTF-8 cap\)/)
  assert.ok(output.includes(locator), 'locator notice stays intact inside the bounded hint')
  assert.ok(output.includes('说明'), 'retrieval hint is included as far as the notice budget allows')
  const shown = [...output.matchAll(/^(\d+): (.*)$/gm)]
  for (const [, number, text] of shown) assert.equal(text, rows[Number(number) - 1].text)
  assert.ok(output.includes(`native read offset=${shown.length + 1}`))
  assert.equal(output.includes('\uFFFD'), false)
  assert.deepEqual(result.summary, { requestCount: 1, errorCount: 0, unverifiedCount: 0, partial: true, complete: false })
})
