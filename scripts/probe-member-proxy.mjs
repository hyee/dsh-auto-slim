import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const UNKNOWN = Object.freeze({ status: 'unknown', effectiveRoute: 'host', reason: 'Set DSH_HOST_ROOT to run the isolated host probe.' })
function firstExisting(...paths) { return paths.find(path => existsSync(path)) }
function sourceLines(path) { return path === undefined ? [] : readFileSync(path, 'utf8').split(/\r?\n/) }
function evidence(path, needles) {
  const lines = sourceLines(path)
  return Object.fromEntries(needles.map(needle => [needle, lines.findIndex(line => line.includes(needle)) + 1]))
}
function packageRoot(host, name) { return dirname(host.resolve(`${name}/package.json`)) }
function packageSource(root, candidates) { return root === undefined ? undefined : firstExisting(...candidates.map(path => join(root, path))) }
function versionOf(host, name) { return host(`${name}/package.json`).version }

export async function probeMemberProxy(root = process.env.DSH_HOST_ROOT) {
  if (!root?.trim()) return { ...UNKNOWN }
  const host = createRequire(resolve(root, 'package.json'))
  const agentPackage = '@deepseek-ai/dsh-agent-loop'
  const llmPackage = '@deepseek-ai/dsh-llm'
  const dshVersion = versionOf(host, '@deepseek-ai/dsh')
  const agentVersion = versionOf(host, agentPackage)
  const llmVersion = versionOf(host, llmPackage)
  assert.equal(dshVersion, agentVersion, 'CLI and AgentLoop versions differ')
  assert.equal(dshVersion, llmVersion, 'CLI and dsh-llm versions differ')
  const llm = await import(pathToFileURL(host.resolve(llmPackage)).href)
  const markerRequest = Object.freeze({ provider: 'probe-local', model: 'fake-model', messages: [] })
  const marked = typeof llm.markAgentLoopRequest === 'function' ? llm.markAgentLoopRequest(markerRequest) : markerRequest
  const marker = {
    api: typeof llm.isAgentLoopRequest === 'function',
    exactRequest: typeof llm.isAgentLoopRequest === 'function' && llm.isAgentLoopRequest(marked),
    copiedRequest: typeof llm.isAgentLoopRequest === 'function' && llm.isAgentLoopRequest({ ...marked }),
  }
  assert.equal(marker.api, true, 'dsh-llm does not expose isAgentLoopRequest')
  assert.equal(marker.exactRequest, true, 'agent-loop request marker is not observable')
  assert.equal(marker.copiedRequest, false, 'agent-loop marker is not identity scoped')
  const agentRoot = packageRoot(host, agentPackage)
  const llmRoot = packageRoot(host, llmPackage)
  const agentSource = packageSource(agentRoot, ['src/agent.ts', 'lib/agent.js', 'lib/types/agent.d.ts'])
  const llmSource = packageSource(llmRoot, ['src/index.ts', 'lib/index.js', 'lib/types/index.d.ts'])
  const llmTypes = packageSource(llmRoot, ['src/types.ts', 'lib/types/types.d.ts'])
  const deepseekRoot = (() => { try { return packageRoot(host, '@deepseek-ai/dsh-llm-deepseek') } catch { return undefined } })()
  const deepseekSource = packageSource(deepseekRoot, ['src/adapter.ts', 'lib/adapter.js', 'lib/index.js'])
  const piRoot = (() => { try { return packageRoot(host, '@deepseek-ai/dsh-llm-pi-ai') } catch { return undefined } })()
  const piSource = packageSource(piRoot, ['src/adapter.ts', 'lib/adapter.js', 'lib/index.js'])
  const proxyRoot = (() => { try { return packageRoot(host, '@deepseek-ai/dsh-http-proxy') } catch { return undefined } })()
  const proxySource = packageSource(proxyRoot, ['src/install.ts', 'lib/types/install.d.ts', 'lib/index.js'])
  const agentEvidence = evidence(agentSource, ['buildRequest', 'markAgentLoopRequest'])
  const llmEvidence = evidence(llmSource, ['prepareCall(', 'adapter.prepareCall', 'llm/stream', 'streamWithRegistration'])
  const typeLines = sourceLines(llmTypes)
  const optionsStart = typeLines.findIndex(line => line.includes('GenerateOptions'))
  const optionsBlock = optionsStart < 0 ? '' : typeLines.slice(optionsStart, optionsStart + 70).join('\n')
  const typeEvidence = {
    generateOptions: optionsStart < 0 ? 0 : optionsStart + 1,
    dispatcherField: /\bdispatcher\b/i.test(optionsBlock),
    proxyField: /\bproxy(?:Id|Url|Dispatcher)?\b/i.test(optionsBlock),
  }
  const deepseekText = sourceLines(deepseekSource).join('\n')
  const piText = sourceLines(piSource).join('\n')
  const adapterEvidence = {
    deepseek: { path: deepseekSource, fetch: evidence(deepseekSource, ['fetch(']).fetch, dispatcherField: /\bdispatcher\b/i.test(deepseekText) },
    piAi: { path: piSource, streamSimple: evidence(piSource, ['streamSimple']).streamSimple, dispatcherField: /\bdispatcher\b/i.test(piText) },
    httpProxy: { path: proxySource, createRouteDispatcher: evidence(proxySource, ['createRouteDispatcher']).createRouteDispatcher },
  }
  const requestLevel = typeEvidence.dispatcherField || typeEvidence.proxyField
  const adapterLevel = adapterEvidence.deepseek.dispatcherField || adapterEvidence.piAi.dispatcherField
  return {
    status: 'unsupported',
    effectiveRoute: 'host',
    version: dshVersion,
    marker,
    hostPaths: { agentLoop: agentSource, llm: llmSource, llmTypes },
    evidence: { agent: agentEvidence, llm: llmEvidence, types: typeEvidence, adapters: adapterEvidence },
    capability: {
      requestLevelDispatcher: requestLevel ? 'unknown' : 'not-exposed',
      adapterTransportInput: adapterLevel ? 'unknown' : 'not-exposed',
      conclusion: 'unsupported',
      reason: 'prepareCall resolves the adapter before llm/stream; the model adapters expose no request-level dispatcher or proxy input, so a member proxy cannot be proven to apply without changing shared runtime code.',
    },
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await probeMemberProxy()))
  } catch (error) {
    console.log(JSON.stringify({ ...UNKNOWN, status: 'error', reason: error instanceof Error ? error.message : String(error) }))
    process.exitCode = 1
  }
}
