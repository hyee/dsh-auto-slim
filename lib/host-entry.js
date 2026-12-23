// Host-facing configuration facade for dsh-auto-slim.
//
// The host loads this module through package.json (main / exports ".") and
// reads `Config`, `name` and `apply`. `name`, `apply`, `getConfigStore` and
// `selectRoute` are re-exported from index.js. `@deepseek-ai/schemastery` is
// provided by the host and declared as a peer dependency.
//
// Derived from dsh-opencode-slim 1.1.5 index.js (MIT); see NOTICE. Only the
// six volatile settings fields that normalizeConfig owns are declared here;
// the unwired role features contribute no settings UI.

import z from '@deepseek-ai/schemastery'
import { DELEGATION_STRATEGIES, FACTORY_SCHEME_ID, MAX_FALLBACKS, defaultConfig } from './normalize-config.js'

export { name, apply, getConfigStore, selectRoute } from '../index.js'

const AssignmentSchema = z.object({
  enabled: z.boolean().default(true),
  model: z
    .union([
      z.const('inherit'),
      z.object({ provider: z.string().required(), model: z.string().required() }),
    ])
    .default('inherit'),
  effort: z.string().default('default'),
  fallbacks: z
    .array(
      z.object({
        provider: z.string().default(''),
        model: z.string().default(''),
        effort: z.string().default('default'),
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

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  specialistsFirst: z.boolean().default(true).volatile(),
  delegationStrategy: z.union(DELEGATION_STRATEGIES.map(value => z.const(value))).default('balanced').volatile(),
  activeScheme: z.string().default(FACTORY_SCHEME_ID).volatile(),
  schemes: z.array(SchemeSchema).default(defaultConfig().schemes).volatile(),
  externalToolPolicies: z.dict(z.string()).default({}).volatile(),
})
