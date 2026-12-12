"use client"

import { useId, useTransition } from "react"
import { toast } from "sonner"
import { ModelPicker } from "@/components/inspector/model-picker"
import { WorldProseField } from "@/components/inspector/world-prose-field"
import { SliderField } from "@/components/slider-field"
import { levelForModel } from "@/components/thinking-select"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { useAccountZdrForModel } from "@/hooks/use-account-zdr"
import { useModelEndpoints } from "@/hooks/use-model-endpoints"
import { useServerSyncedValue } from "@/hooks/use-server-synced"
import { updateAppSettings } from "@/lib/actions/settings"
import { DEFAULT_SUMMARIZER_MODEL_ID } from "@/lib/generation/summary-prompt"
import { CARD_INSTRUCTIONS_MAX_CHARS } from "@/lib/services/cards.schema"
import {
  LOREBOOK_CATEGORIES,
  type AppSettings,
  type CardsSettings,
  type OpenRouterModel,
} from "@/lib/types"

export function AutoCardsSettings({
  settings,
  models,
  requireZdr,
}: {
  settings: AppSettings
  models: OpenRouterModel[]
  requireZdr: boolean
}) {
  const uid = useId()
  const synced = useServerSyncedValue(settings.cards)
  const draft = synced.value
  const [, startTransition] = useTransition()
  const fallback = settings.summarizer.modelId ?? DEFAULT_SUMMARIZER_MODEL_ID
  const modelId = draft.modelId ?? fallback
  const { endpoints } = useModelEndpoints(modelId)
  const account = useAccountZdrForModel(modelId)

  async function persist(patch: Partial<CardsSettings>) {
    const cards = { ...draft, ...patch }
    synced.write(cards)
    try {
      const result = await updateAppSettings({ cards })
      if (result.ok) synced.settle()
      else synced.reset(synced.server)
      return result
    } catch {
      synced.reset(synced.server)
      return { ok: false as const, error: "Couldn't save Auto-cards settings." }
    }
  }

  function save(patch: Partial<CardsSettings>) {
    startTransition(async () => {
      const result = await persist(patch)
      if (!result.ok) toast.error(result.error)
    })
  }

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Auto-cards</CardTitle>
        <CardDescription>
          Turn on Auto-cards in a story’s inspector to build its lorebook as you
          write. Each check uses a separate model call.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <SliderField
          label="Passages between updates"
          value={draft.passagesBetweenUpdates}
          min={1}
          max={20}
          step={1}
          onValueChange={(passagesBetweenUpdates) =>
            synced.setLocal({ ...draft, passagesBetweenUpdates })
          }
          onValueCommitted={(passagesBetweenUpdates) =>
            save({ passagesBetweenUpdates })
          }
          hint="A new name can trigger an earlier check."
        />
        <div className="flex items-center justify-between">
          <Label htmlFor={uid}>Same model as summarizer</Label>
          <Switch
            id={uid}
            checked={draft.modelId === null}
            onCheckedChange={(same) =>
              save({
                modelId: same ? null : fallback,
                thinking: settings.summarizer.thinking,
                providerTag: settings.summarizer.providerTag,
                zdr: settings.summarizer.zdr,
              })
            }
          />
        </div>
        {draft.modelId !== null && (
          <ModelPicker
            models={models}
            value={modelId}
            onValueChange={(id) =>
              save({
                modelId: id,
                providerTag: null,
                thinking: levelForModel(
                  models.find((m) => m.id === id)?.reasoning,
                  draft.thinking
                ),
              })
            }
            endpoints={endpoints}
            providerTag={draft.providerTag}
            onProviderTagChange={(providerTag) => save({ providerTag })}
            thinking={draft.thinking}
            onThinkingChange={(thinking) => save({ thinking })}
            zdr={draft.zdr || requireZdr}
            onZdrChange={(zdr) => save({ zdr })}
            zdrLock={
              account === "enforced" ? "account" : requireZdr ? "app" : null
            }
            accountEnforced={account === "enforced"}
          />
        )}
        <WorldProseField
          title="Default instructions"
          value={draft.defaultInstructions}
          maxLength={CARD_INSTRUCTIONS_MAX_CHARS}
          placeholder="For example, track named characters and the places they return to."
          save={(defaultInstructions) => persist({ defaultInstructions })}
        />
        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">Create cards for</legend>
          <div className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
            {LOREBOOK_CATEGORIES.map(({ value, pluralLabel }) => (
              <div
                key={value}
                className="flex items-center justify-between gap-2"
              >
                <Label htmlFor={uid + value}>{pluralLabel}</Label>
                <Switch
                  id={uid + value}
                  checked={!draft.disabledCategories.includes(value)}
                  onCheckedChange={(on) =>
                    save({
                      disabledCategories: on
                        ? draft.disabledCategories.filter((c) => c !== value)
                        : [...draft.disabledCategories, value],
                    })
                  }
                />
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            Existing cards keep their own update settings.
          </p>
        </fieldset>
      </CardContent>
    </Card>
  )
}
