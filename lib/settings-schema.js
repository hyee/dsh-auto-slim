// Derived from dsh-opencode-slim 1.1.5 index.js (MIT, Copyright (c) 2026 the dsh-opencode-slim authors); see NOTICE.

import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_COUNCIL_WAIT_MINUTES,
  DELEGATION_STRATEGIES,
  FACTORY_SCHEME_ID,
  MAX_ADMISSION_WAIT_MS,
  MAX_FALLBACKS,
  MAX_PROMPT_LENGTH,
  defaultConfig,
} from './normalize-config.js'

const TemperatureSchema = z.union([z.number().min(0).max(2), z.const(null)])

const ModelRefSchema = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  temperature: TemperatureSchema,
})

const inheritOrModel = () => z.union([z.const('inherit'), ModelRefSchema])
const externalTools = () => z.union([z.const('all'), z.array(z.string())])

const AssignmentSchema = z.object({
  enabled: z.boolean().default(true),
  model: inheritOrModel().default('inherit'),
  effort: z.string().default('default'),
  prompt: z.string().max(MAX_PROMPT_LENGTH).default(''),
  fallbacks: z
    .array(
      z.object({
        provider: z.string().default(''),
        model: z.string().default(''),
        effort: z.string().default('default'),
        temperature: TemperatureSchema,
      }),
    )
    .max(MAX_FALLBACKS)
    .default([]),
  externalTools: externalTools().default('all'),
})

const defaults = defaultConfig()
const { id, name, specialists } = defaults.schemes[0]

// Schemastery supplies {} for missing objects. Clear that default inside a scheme
// so an omitted member inherits its legacy value rather than a factory value.
function councilSchema(base) {
  const member = value => ({
    model: inheritOrModel().default(value?.model),
    effort: z.string().default(value?.effort),
    prompt: z.string().max(MAX_PROMPT_LENGTH).default(value?.prompt),
    externalTools: externalTools().default(value?.externalTools),
  })
  const seats = {}
  for (const id of Object.keys(defaults.council.seats)) {
    const seat = base?.seats[id]
    seats[id] = z.object({ enabled: z.boolean().default(seat?.enabled), ...member(seat) }).default(seat)
  }
  const shared = {
    enabled: z.boolean().default(base?.enabled),
    admissionWaitMs: z.number().step(1).min(1).max(MAX_ADMISSION_WAIT_MS).default(base?.admissionWaitMs),
    maxWaitMinutes: z.number().step(1).min(1).max(DEFAULT_COUNCIL_WAIT_MINUTES).default(base?.maxWaitMinutes),
    mainEffort: z.string().default(base?.mainEffort),
    seats: z.object(seats).default(base?.seats),
  }
  return z.union([
    z.object({
      ...shared,
      useMain: z.boolean().default(base?.useMain),
      synthesizer: z.object(member(base?.synthesizer)).default(base?.synthesizer),
    }),
    z.object({ ...shared, useMain: base ? z.const(true).required() : z.const(true), synthesizer: z.any() }),
  ]).default(base)
}

function workFields(base) {
  // Preserve unknown scheme enum strings for editor diagnostics. Runtime resolves them safely.
  const choice = values => base ? z.union(values.map(value => z.const(value))) : z.string()
  return {
    slimAutoRead: z.boolean().default(base?.slimAutoRead),
    slimAutoReadMaxRequests: z.number().step(1).min(1).max(8).default(base?.slimAutoReadMaxRequests),
    slimAutoReadMaxReadLines: z.number().step(1).min(1).max(500).default(base?.slimAutoReadMaxReadLines),
    slimAutoReadMaxOutputBytes: z.number().step(1).min(1024).max(65536).default(base?.slimAutoReadMaxOutputBytes),
    slimAutoReadAlignReadLimit: z.boolean().default(base?.slimAutoReadAlignReadLimit),
    slimAutoReadSpill: z.boolean().default(base?.slimAutoReadSpill),
    specialistsFirst: z.boolean().default(base?.specialistsFirst),
    delegationStrategy: choice(DELEGATION_STRATEGIES).default(base?.delegationStrategy),
    mainEffort: z.string().default(base?.mainEffort),
    auto: z.object({
      trigger: z.string().default(base?.auto.trigger),
      mode: choice(['local', 'model']).default(base?.auto.mode),
      judgeModel: z.union([z.const('model'), ModelRefSchema, z.string()]).default(base?.auto.judgeModel),
      timeoutMs: z.number().step(1).min(100).max(60000).default(base?.auto.timeoutMs),
      failure: choice(['local', 'default']).default(base?.auto.failure),
      taskCard: z.boolean().default(base?.auto.taskCard),
    }).default(base?.auto),
    council: councilSchema(base?.council),
  }
}

const SchemeSchema = z.object({
  id: z.string().required(),
  name: z.string().default(''),
  specialists: z.dict(AssignmentSchema).default({}),
  memberPermissions: z.any(),
  ...workFields(),
})

// No z.transform here: schemastery only attaches toJSON() to transform nodes it
// defines itself, so the host's plainSchema() re-serialization drops the restored
// callback and the settings form cannot decode. memberPermissions is validated
// at runtime by normalizeConfig/sessionSchemeWork and before save by the client.
const SchemesSchema = z.array(SchemeSchema)

const legacy = workFields(defaults)
for (const key of Object.keys(legacy)) legacy[key] = legacy[key].volatile()

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  activeScheme: z.string().default(FACTORY_SCHEME_ID).volatile(),
  schemes: SchemesSchema.default([{ id, name, specialists }]).volatile(),
  externalToolPolicies: z.dict(z.string()).default({}).volatile(),
  ...legacy,
})
