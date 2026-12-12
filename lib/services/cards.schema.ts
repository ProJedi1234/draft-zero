import { z } from "zod"

import { entityId } from "@/lib/services/schema"
import { LOREBOOK_CATEGORIES } from "@/lib/types"

export const CARD_INSTRUCTIONS_MAX_CHARS = 2000
export const CARD_NAME_MAX_CHARS = 80
export const CARD_CONTENT_MAX_CHARS = 1200
export const CARD_KEY_MIN_CHARS = 2
export const CARD_SUBSTRING_KEY_MIN_CHARS = 3
export const CARD_KEY_MAX_CHARS = 40
export const CARD_KEYS_MAX = 6
export const CARD_OPS_MAX = 8
export const CARD_UPDATABLE_MAX_CHARS = 4000

export const cardsFeature = z.object({
  enabled: z.boolean().default(false),
  instructions: z.string().max(CARD_INSTRUCTIONS_MAX_CHARS).default(""),
})

const name = z.string().trim().min(1)
const keys = z.array(z.string().trim())
const content = z.string().trim().min(1)
const passage = z.number().int().optional()

export const cardOp = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("create"),
    passage,
    name,
    category: z.enum(LOREBOOK_CATEGORIES.map((entry) => entry.value)),
    keys,
    content,
  }),
  z.object({
    type: z.literal("update"),
    loreEntryId: entityId("Invalid lorebook entry id."),
    passage,
    name: name.optional(),
    keys: keys.optional(),
    content,
  }),
])

export const cardPassOutput = z.object({ ops: z.array(z.unknown()) })

export type CardOp = z.infer<typeof cardOp>
