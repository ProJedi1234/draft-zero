"use client"

import * as React from "react"
import { toast } from "sonner"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { useServerSyncedValue } from "@/hooks/use-server-synced"
import { WorldProseField } from "./world-prose-field"
import { updateStoryMeta } from "@/lib/actions/stories"
import { PACING_MAX_CHARS } from "@/lib/services/world.schema"
import { CARD_INSTRUCTIONS_MAX_CHARS } from "@/lib/services/cards.schema"
import type { Story } from "@/lib/types"
import { WorldSection } from "./sections/world-section"

export function LivingWorldControls({
  story,
  cardsDefaultInstructions,
}: {
  story: Story
  cardsDefaultInstructions?: string
}) {
  return (
    <>
      <FeatureControl story={story} feature="world" />
      <FeatureControl
        story={story}
        feature="cards"
        placeholder={cardsDefaultInstructions}
      />
    </>
  )
}

function FeatureControl({
  story,
  feature,
  placeholder,
}: {
  story: Story
  feature: "world" | "cards"
  placeholder?: string
}) {
  const uid = React.useId()
  const cards = feature === "cards"
  const enabled = useServerSyncedValue(
    story.features?.[feature]?.enabled ?? false,
    { version: story.updatedAt }
  )
  const [pending, startTransition] = React.useTransition()
  const [saving, setSaving] = React.useState(false)
  const text = cards
    ? story.features?.cards?.instructions
    : story.features?.world?.pacing

  function toggle(next: boolean) {
    const previous = enabled.value
    enabled.write(next)
    startTransition(async () => {
      try {
        const result = await updateStoryMeta(story.id, {
          features: { [feature]: { enabled: next } },
        })
        if (result.ok) enabled.settle()
        else {
          enabled.reset(previous)
          toast.error(result.error)
        }
      } catch {
        enabled.reset(previous)
        toast.error("Couldn't save your changes.")
      }
    })
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <Label htmlFor={uid}>{cards ? "Auto-cards" : "Living world"}</Label>
        <Switch
          id={uid}
          checked={enabled.value}
          onCheckedChange={toggle}
          disabled={pending || saving}
        />
      </div>
      {cards && (
        <p className="-mt-2 text-xs text-muted-foreground">
          Create lorebook entries from new passages and update cards you allow.
          Uses extra model calls.
        </p>
      )}
      {enabled.value && (
        <WorldProseField
          title={cards ? "Card instructions" : "Pacing rules"}
          value={text ?? ""}
          placeholder={
            cards
              ? placeholder || "Track recurring characters and places…"
              : "How time passes in this story…"
          }
          maxLength={cards ? CARD_INSTRUCTIONS_MAX_CHARS : PACING_MAX_CHARS}
          onSavingChange={setSaving}
          disabled={pending}
          save={(value) =>
            updateStoryMeta(story.id, {
              features: cards
                ? { cards: { instructions: value } }
                : { world: { pacing: value } },
            })
          }
        />
      )}
      {!cards && (
        <div hidden={!enabled.value}>
          <WorldSection storyId={story.id} enabled={enabled.value} />
        </div>
      )}
    </div>
  )
}
