import { storyFeatures, type StoryFeatures } from "@/lib/services/world.schema"

const storedFeatures = storyFeatures.extend({
  engine: storyFeatures.shape.engine.catch(undefined),
})

/** Missing flags are off. An invalid engine block leaves other flags readable. */
export function parseStoryFeatures(json: string | null): StoryFeatures {
  if (!json) return {}
  try {
    const parsed = storedFeatures.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}
