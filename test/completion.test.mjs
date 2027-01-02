import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyDelivery } from '../lib/completion.js'

test('missing output is unknown, unlike an explicit array with no visible answer', () => {
  for (const output of [undefined, null, 'not blocks']) {
    assert.deepEqual(classifyDelivery(output), { kind: 'unknown' })
  }
  for (const output of [[], [{ type: 'thinking', text: 'private' }]]) {
    assert.deepEqual(classifyDelivery(output), { kind: 'empty', text: '' })
  }
  const text = ' \n\t '
  assert.deepEqual(classifyDelivery([{ type: 'text', text }]), { kind: 'empty', text })
})

test('only a standalone startup table is empty, not a report table or a table followed by an answer', () => {
  const header = '| 分组 | 工具 |\r\n|:---|---:|\r\n'
  const startup = header + '| 内置工具 | `read`、`grep` |'
  const report = header + '| 文档 | `search` |'
  for (const [text, kind] of [[startup, 'empty'], [report, 'present'], [`${startup}\n\nDone.`, 'present']]) {
    assert.deepEqual(classifyDelivery([{ type: 'text', text }]), { kind, text })
  }
})

test('a standalone startup table may omit outer pipes and keeps its original text', () => {
  const text = '分组 | 工具\r\n:--- | ---:\r\n内置工具 | read，grep、glob\r\nMCP · github | `mcp__github__load_tools`\r\n'
  assert.deepEqual(classifyDelivery([{ type: 'text', text }]), { kind: 'empty', text })
})

test('a one-line task brief and startup table alone are empty without changing the text', () => {
  for (const newline of ['\n', '\r\n']) {
    const startup = ['| 分组 | 工具 |', '|---|---|', '| 内置工具 | `read`、`grep` |'].join(newline)
    for (const gap of [newline, newline + newline]) {
      const text = `任务简报：核对测试结果。${gap}${startup}${newline}`
      assert.deepEqual(classifyDelivery([{ type: 'text', text }]), { kind: 'empty', text })
    }
  }
})

test('only the fixed brief line may precede a strict startup table without counting as an answer', () => {
  const brief = '任务简报：核对测试结果。'
  const header = '分组 | 工具\n--- | ---\n'
  const startup = header + '内置工具 | read'
  for (const text of [
    brief,
    `测试通过。\n${startup}`,
    `任务简报：\n${startup}`,
    `${brief}\n测试通过。\n${startup}`,
    `${brief}\n${header}文档 | search`,
    `${brief}\n${startup}\n\n测试通过。`,
  ]) {
    assert.deepEqual(classifyDelivery([{ type: 'text', text }]), { kind: 'present', text })
  }
})

test('whitespace may separate individually backticked tool names in a startup table', () => {
  const text = '| 分组 | 工具 |\n|---|---|\n| 内置工具 | `read` `grep`\t`glob`, edit |'
  assert.deepEqual(classifyDelivery([{ type: 'text', text }]), { kind: 'empty', text })
})

test('prose, extra columns and separate paragraphs are not a standalone startup table', () => {
  const header = '分组 | 工具\n--- | ---\n'
  const startup = header + '内置工具 | `read` `grep`'
  for (const text of [
    header + '内置工具 | All tests passed',
    header + '内置工具 | `read` and `grep`',
    header + '内置工具 | `read` grep',
    header + '内置工具 | read | grep',
    `${startup}\n\n文档 | search`,
    `${startup}\nDone.`,
  ]) {
    assert.deepEqual(classifyDelivery([{ type: 'text', text }]), { kind: 'present', text })
  }
})

test('only string text blocks contribute to the original newline-joined text', () => {
  const output = [
    { type: 'text', text: '  first\r\n' }, { type: 'thinking', text: 'private' },
    { type: 'text', text: '' }, null, { type: 'text', text: 42 },
    { type: 'tool-call', text: 'arguments' }, { type: 'text', text: 'last  ' },
  ]
  assert.deepEqual(classifyDelivery(output), { kind: 'present', text: '  first\r\n\n\nlast  ' })
})
