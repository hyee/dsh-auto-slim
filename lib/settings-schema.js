// Volatile configuration schema for dsh-auto-slim.
//
// The six upstream settings fields are adapted from dsh-opencode-slim 1.1.5
// index.js (MIT, Copyright (c) 2026 the dsh-opencode-slim authors); see
// LICENSE and NOTICE. mainEffort, auto and council are dsh-auto-slim
// additions. This module declares shapes and defaults; model-catalog validity
// and the 2-5 active-seat rule belong to the business layer. The council union
// keeps a stale independent synthesizer value storable without shape
// validation while useMain is true, and validates its shape again once
// useMain is turned off.

import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_ADMISSION_WAIT_MS,
  DEFAULT_COUNCIL_WAIT_MINUTES,
  DELEGATION_STRATEGIES,
  FACTORY_SCHEME_ID,
  MAX_ADMISSION_WAIT_MS,
  MAX_FALLBACKS,
  defaultConfig,
} from './normalize-config.js'

const MAX_PROMPT_LENGTH = 8000
const TemperatureSchema = z.union([z.number().min(0).max(2), z.const(null)])

const ModelRefSchema = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  temperature: TemperatureSchema,
})

const InheritOrModelSchema = z.union([z.const('inherit'), ModelRefSchema])

const AssignmentSchema = z.object({
  enabled: z.boolean().default(true),
  model: InheritOrModelSchema.default('inherit'),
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
  externalTools: z.union([z.const('all'), z.array(z.string())]).default('all'),
})

const SchemeSchema = z.object({
  id: z.string().required(),
  name: z.string().default(''),
  specialists: z.dict(AssignmentSchema).default({}),
})

const DEFAULT_AUTO = {
  mode: 'local',
  judgeModel: 'model',
  timeoutMs: 5000,
  failure: 'local',
  taskCard: false,
}

const AutoSchema = z.object({
  mode: z.union([z.const('local'), z.const('model')]).default('local'),
  judgeModel: z.union([z.const('model'), ModelRefSchema, z.string()]).default('model'),
  timeoutMs: z.number().step(1).min(100).max(60000).default(5000),
  failure: z.union([z.const('local'), z.const('default')]).default('local'),
  taskCard: z.boolean().default(false),
}).default(DEFAULT_AUTO)

function seatSchema(enabledByDefault) {
  return z.object({
    enabled: z.boolean().default(enabledByDefault),
    model: InheritOrModelSchema.default('inherit'),
    effort: z.string().default('inherit'),
    prompt: z.string().max(MAX_PROMPT_LENGTH).default(''),
  })
}

const DEFAULT_SEATS = {
  alpha: { enabled: true, model: 'inherit', effort: 'inherit', prompt: '' },
  beta: { enabled: true, model: 'inherit', effort: 'inherit', prompt: '' },
  gamma: { enabled: true, model: 'inherit', effort: 'inherit', prompt: '' },
  delta: { enabled: false, model: 'inherit', effort: 'inherit', prompt: '' },
  epsilon: { enabled: false, model: 'inherit', effort: 'inherit', prompt: '' },
}

const SeatsSchema = z.object({
  alpha: seatSchema(true),
  beta: seatSchema(true),
  gamma: seatSchema(true),
  delta: seatSchema(false),
  epsilon: seatSchema(false),
}).default(DEFAULT_SEATS)

const DEFAULT_SYNTHESIZER = { model: 'inherit', effort: 'inherit', prompt: '' }

const SynthesizerSchema = z.object({
  model: InheritOrModelSchema.default('inherit'),
  effort: z.string().default('inherit'),
  prompt: z.string().max(MAX_PROMPT_LENGTH).default(''),
}).default(DEFAULT_SYNTHESIZER)

const DEFAULT_COUNCIL = {
  enabled: true,
  admissionWaitMs: DEFAULT_ADMISSION_WAIT_MS,
  maxWaitMinutes: DEFAULT_COUNCIL_WAIT_MINUTES,
  useMain: false,
  mainEffort: 'inherit',
  seats: DEFAULT_SEATS,
  synthesizer: DEFAULT_SYNTHESIZER,
}

// Independent branch: useMain is off, so the independent synthesizer must have
// a valid shape. The useMain branch is tried second and accepts any stored
// synthesizer value without validating it; useMain must be explicitly true so
// an omitted useMain cannot fall through to that branch.
const CouncilIndependentSchema = z.object({
  enabled: z.boolean().default(true),
  // Positive integer ms bounded by the 32-bit timer range.
  admissionWaitMs: z.number().step(1).min(1).max(MAX_ADMISSION_WAIT_MS).default(DEFAULT_ADMISSION_WAIT_MS),
  maxWaitMinutes: z.number().step(1).min(1).max(DEFAULT_COUNCIL_WAIT_MINUTES).default(DEFAULT_COUNCIL_WAIT_MINUTES),
  useMain: z.boolean().default(false),
  mainEffort: z.string().default('inherit'),
  seats: SeatsSchema,
  synthesizer: SynthesizerSchema,
})

const CouncilWithMainSchema = z.object({
  enabled: z.boolean().default(true),
  admissionWaitMs: z.number().step(1).min(1).max(MAX_ADMISSION_WAIT_MS).default(DEFAULT_ADMISSION_WAIT_MS),
  maxWaitMinutes: z.number().step(1).min(1).max(DEFAULT_COUNCIL_WAIT_MINUTES).default(DEFAULT_COUNCIL_WAIT_MINUTES),
  useMain: z.const(true).required(),
  mainEffort: z.string().default('inherit'),
  seats: SeatsSchema,
  synthesizer: z.any(),
})

const CouncilSchema = z.union([CouncilIndependentSchema, CouncilWithMainSchema]).default(DEFAULT_COUNCIL)

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  specialistsFirst: z.boolean().default(true).volatile(),
  delegationStrategy: z.union(DELEGATION_STRATEGIES.map(value => z.const(value))).default('balanced').volatile(),
  activeScheme: z.string().default(FACTORY_SCHEME_ID).volatile(),
  schemes: z.array(SchemeSchema).default(defaultConfig().schemes).volatile(),
  externalToolPolicies: z.dict(z.string()).default({}).volatile(),
  mainEffort: z.string().default('dynamic').volatile(),
  auto: AutoSchema.volatile(),
  council: CouncilSchema.volatile(),
})
