#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { Script } from 'node:vm'
import createSettingsDraft from '../client-src/settings-draft.js'
import {
  isForcedDeniedMemberTool, validateMemberPermissions,
  memberPermissionAllowList, memberPermissionDenyList,
} from '../lib/member-permissions.js'

const output = new URL('../client.js', import.meta.url)
const begin = '    // BEGIN GENERATED settings-draft (node scripts/build-client.mjs)'
const end = '    // END GENERATED settings-draft'

function main(args) {
  const check = args.length === 1 && args[0] === '--check'
  if (args.length && !check) throw new Error('Usage: node scripts/build-client.mjs [--check]')
  const client = readFileSync(output, 'utf8')
  const embedded = [
    validateMemberPermissions, isForcedDeniedMemberTool,
    memberPermissionAllowList, memberPermissionDenyList, createSettingsDraft,
  ]
    .map(fn => fn.toString().replace(/\r\n/g, '\n')).join('\n\n')
  if (!/^function createSettingsDraft\(/m.test(embedded)) throw new Error('Expected a self-contained createSettingsDraft default export')

  const start = client.indexOf(begin), finish = client.indexOf(end)
  if (start < 0 || finish <= start || client.lastIndexOf(begin) !== start || client.lastIndexOf(end) !== finish) {
    throw new Error('Expected one pair of settings-draft markers in client.js')
  }
  const eol = client.startsWith('\r\n', start + begin.length) ? '\r\n' : '\n'
  const block = [
    begin,
    ...embedded.split('\n').map(line => line ? `    ${line}` : ''),
    '    const { cleanIds, completeScheme, projectionIssue, draftOf, updateDraft, setMemberPermissions, operations, backup, restore } = createSettingsDraft({ roles, strategies, seats, defaultAdmissionWaitMs, councilWaitMinutes })',
    end,
  ].join(eol)
  const next = client.slice(0, start) + block + client.slice(finish + end.length)
  new Script(next, { filename: 'client.js' })
  if (next === client) return
  if (check) throw new Error('Generated settings-draft block is stale; run node scripts/build-client.mjs')
  writeFileSync(output, next, 'utf8')
}

try {
  main(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`build-client: ${error.message}\n`)
  process.exitCode = 1
}
