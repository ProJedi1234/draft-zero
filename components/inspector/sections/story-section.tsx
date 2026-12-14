"use client"

import * as React from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { toast } from "sonner"

import { AtmosphereRow } from "@/components/inspector/atmosphere-row"
import { LivingWorldControls } from "@/components/inspector/living-world-controls"
import { ModulesDialog } from "@/components/inspector/modules-dialog"
import {
  NpcDetails,
  WorldClock,
  type WorldPatcher,
} from "@/components/inspector/sections/world-section"
import { SummaryDialog } from "@/components/inspector/summary-dialog"
import { ModelCombobox } from "@/components/model-combobox"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  setTurnDisplay,
  turnDisplays,
  useTurnDisplay,
} from "@/hooks/use-turn-display"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { useServerSyncedValue } from "@/hooks/use-server-synced"
import { useStoryEngine } from "@/hooks/use-story-engine"
import { useWorld } from "@/hooks/use-world"
import { updateStoryMeta } from "@/lib/actions/stories"
import { storyChanges } from "@/lib/sync/story-changes"
import type { EngineValue } from "@/lib/services/engine.schema"
import type { NpcState } from "@/lib/services/world.schema"
import { valueRows } from "@/lib/story/turn-effects"
import type { LorebookEntry, OpenRouterModel, Story } from "@/lib/types"
import { cn } from "@/lib/utils"

/**
 * What the story is tracking, and the features that track it: the clock, each
 * module's values, the characters, and the switches for the passes that keep
 * them current. The Prompt tab keeps what the writer writes for the model.
 */
export function StorySection({
  story,
  lorebookEntries,
  models,
  zdr,
  cardsDefaultInstructions,
}: {
  story: Story
  lorebookEntries: LorebookEntry[]
  models: OpenRouterModel[]
  /** The story's effective retention policy, for the agent model picker. */
  zdr: boolean
  cardsDefaultInstructions?: string
}) {
  const worldOn = story.features?.world?.enabled ?? false
  const world = useWorld(story.id, worldOn)
  const { engine, error } = useStoryEngine()
  const [summaryOpen, setSummaryOpen] = React.useState(false)

  const values = engine?.values ?? []
  const storyValues = values.filter((value) => value.scope === "story")
  const characters = listCharacters(
    worldOn ? (world.state?.npcs ?? []) : [],
    values,
    lorebookEntries,
    story.activeLorebookEntryIds
  )
  const tracked =
    (worldOn && world.state !== null) ||
    storyValues.length > 0 ||
    characters.length > 0
  // Only claim nothing is tracked once both reads have answered.
  const read = engine !== null && (!worldOn || world.state !== null)
  const failed = (worldOn && world.error) || error

  return (
    <div className="space-y-6">
      {worldOn && world.state && (
        <WorldClock minutes={world.state.minutes} patch={world.patch} />
      )}
      {failed && (
        <div className="flex items-center justify-between gap-4">
          <p role="alert" className="text-xs text-muted-foreground">
            {failed}
          </p>
          <Button
            variant="outline"
            size="xs"
            onClick={() => storyChanges.publish(story.id)}
          >
            Retry
          </Button>
        </div>
      )}

      <ModuleValues
        values={storyValues}
        nameOf={(moduleId) =>
          engine?.modules.find((m) => m.moduleId === moduleId)?.name ?? moduleId
        }
      />

      {characters.length > 0 && (
        <Characters characters={characters} patch={world.patch} />
      )}

      {read && !tracked && (
        <p className="text-xs text-muted-foreground">
          Nothing is tracked yet. Living world keeps a clock and each
          character&apos;s memories, and the story engine runs this story&apos;s
          modules.
        </p>
      )}

      <Separator />

      <div className="space-y-4">
        <Button
          variant="ghost"
          size="xs"
          className="w-full justify-between text-muted-foreground"
          onClick={() => setSummaryOpen(true)}
        >
          Story so far
          <span className="flex items-center gap-1.5">
            <span className="font-mono text-[0.6875rem]">
              {summaryState(story)}
            </span>
            <ChevronRight className="size-3" />
          </span>
        </Button>
        <SummaryDialog
          storyId={story.id}
          summary={story.summary}
          summarize={story.summarize}
          open={summaryOpen}
          onOpenChange={setSummaryOpen}
        />

        <AtmosphereRow story={story} />
        <LivingWorldControls
          cardsDefaultInstructions={cardsDefaultInstructions}
          story={story}
        />
        <EngineControl story={story} models={models} zdr={zdr} />
      </div>
    </div>
  )
}

/**
 * The one-line state of a story's recap: off, not needed yet, or how many
 * words of context it is spending.
 */
function summaryState(story: Story): string {
  if (!story.summarize) return "Paused"
  if (story.summary.trim() === "") return "Not needed yet"
  const words = story.summary.trim().split(/\s+/).length
  return `${words} words`
}

function ValueRows({ values }: { values: EngineValue[] }) {
  return (
    <dl className="flex flex-col gap-1 text-sm">
      {values.flatMap((value) =>
        valueRows(value.key, value.preview ?? value.value).map((row) => (
          <div
            key={`${value.moduleId}:${value.key}:${row.label}`}
            className="flex items-baseline justify-between gap-4"
          >
            <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
            <dd className="min-w-0 text-right wrap-break-word tabular-nums">
              {row.text}
            </dd>
          </div>
        ))
      )}
    </dl>
  )
}

/** One block per module that holds story-wide values. */
function ModuleValues({
  values,
  nameOf,
}: {
  values: EngineValue[]
  nameOf: (moduleId: string) => string
}) {
  const moduleIds = [...new Set(values.map((value) => value.moduleId))]
  return moduleIds.map((moduleId) => (
    <section key={moduleId} className="space-y-2">
      <Label>{nameOf(moduleId)}</Label>
      <ValueRows values={values.filter((v) => v.moduleId === moduleId)} />
    </section>
  ))
}

interface Character {
  id: string
  name: string
  /** Whether recent prose pulled their card into context. */
  here: boolean
  /** Present when they are a living NPC. */
  npc: NpcState | null
  values: EngineValue[]
}

function listCharacters(
  npcs: readonly NpcState[],
  values: readonly EngineValue[],
  lorebookEntries: readonly LorebookEntry[],
  activeIds: readonly string[]
): Character[] {
  const names = new Map(lorebookEntries.map((entry) => [entry.id, entry.name]))
  const active = new Set(activeIds)
  const byId = new Map<string, Character>()
  const at = (id: string, name: string) => {
    const known = byId.get(id)
    if (known) return known
    const made = { id, name, here: active.has(id), npc: null, values: [] }
    byId.set(id, made)
    return made
  }
  for (const npc of npcs) at(npc.loreEntryId, npc.name).npc = npc
  for (const value of values) {
    if (value.scope !== "entity" || value.entityId === undefined) continue
    const name = names.get(value.entityId)
    if (name !== undefined) at(value.entityId, name).values.push(value)
  }
  return [...byId.values()].sort(
    (a, b) =>
      Number(b.here) - Number(a.here) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id)
  )
}

function Characters({
  characters,
  patch,
}: {
  characters: Character[]
  patch: WorldPatcher
}) {
  const [showAll, setShowAll] = React.useState(false)
  const here = characters.filter((character) => character.here)
  // With nobody in the scene there is no short list to prefer.
  const folded = here.length > 0 && here.length < characters.length
  const shown = folded && !showAll ? here : characters

  return (
    <section className="space-y-2">
      <Label>
        Characters
        {folded && !showAll && (
          <span className="font-normal tracking-normal text-muted-foreground normal-case">
            {here.length} of {characters.length}
          </span>
        )}
      </Label>
      <ul className="divide-y">
        {shown.map((character) => (
          <CharacterRow
            key={character.id}
            character={character}
            patch={patch}
          />
        ))}
      </ul>
      {folded && (
        <Button
          variant="ghost"
          size="xs"
          className="w-full justify-start text-muted-foreground"
          onClick={() => setShowAll(!showAll)}
        >
          {showAll
            ? "Show only this scene"
            : `Show ${characters.length - here.length} more`}
        </Button>
      )}
    </section>
  )
}

function CharacterRow({
  character,
  patch,
}: {
  character: Character
  patch: WorldPatcher
}) {
  const uid = React.useId()
  const [open, setOpen] = React.useState(false)
  const { npc, values } = character
  const memories = npc?.memories.length ?? 0

  return (
    <li className="flex flex-col gap-2 py-2.5">
      <button
        type="button"
        // Only a living NPC has anything behind the row to edit.
        disabled={!npc}
        aria-expanded={npc ? open : undefined}
        aria-controls={npc ? uid : undefined}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {npc &&
          (open ? (
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
          ))}
        <span className="min-w-0 flex-1 truncate">{character.name}</span>
        {npc && (
          <span className="shrink-0 text-xs font-normal text-muted-foreground">
            {memories} {memories === 1 ? "memory" : "memories"}
          </span>
        )}
      </button>
      <div className={cn("flex flex-col gap-2", npc && "pl-[1.125rem]")}>
        {!open && npc?.mind && (
          <p className="line-clamp-2 font-serif text-sm text-muted-foreground italic">
            {npc.mind}
          </p>
        )}
        {values.length > 0 && <ValueRows values={values} />}
        {open && npc && (
          <div id={uid}>
            <NpcDetails npc={npc} patch={patch} />
          </div>
        )}
      </div>
    </li>
  )
}

function EngineControl({
  story,
  models,
  zdr,
}: {
  story: Story
  models: OpenRouterModel[]
  zdr: boolean
}) {
  const uid = React.useId()
  const { engine } = useStoryEngine()
  const display = useTurnDisplay()
  const [modulesOpen, setModulesOpen] = React.useState(false)
  const [pending, startTransition] = React.useTransition()
  const enabled = useServerSyncedValue(
    story.features?.engine?.enabled ?? false,
    { version: story.updatedAt }
  )
  const agentModelId = useServerSyncedValue(
    story.features?.engine?.agentModelId ?? null,
    { version: story.updatedAt }
  )

  function save<T>(
    field: { value: T; write(v: T): void; settle(): void; reset(v: T): void },
    next: T,
    patch: { enabled: boolean } | { agentModelId: string | null }
  ) {
    const previous = field.value
    field.write(next)
    startTransition(async () => {
      try {
        const result = await updateStoryMeta(story.id, {
          features: { engine: patch },
        })
        if (result.ok) field.settle()
        else {
          field.reset(previous)
          toast.error(result.error)
        }
      } catch {
        field.reset(previous)
        toast.error("Couldn't save your changes.")
      }
    })
  }

  const modules = engine?.modules ?? []
  const issues =
    modules.reduce((count, module) => count + module.issues.length, 0) +
    (engine?.issues.length ?? 0) +
    (engine?.turnBlocked ? 1 : 0)
  const scriptsOff = modules.some((module) => module.skipped > 0)

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <Label htmlFor={uid}>Story engine</Label>
        <Switch
          id={uid}
          checked={enabled.value}
          onCheckedChange={(next) => save(enabled, next, { enabled: next })}
          disabled={pending}
        />
      </div>
      <p className="-mt-2 text-xs text-muted-foreground">
        An agent directs each turn and runs this story&apos;s modules. Uses
        extra model calls.
      </p>
      {enabled.value && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${uid}-agent`}>Agent model</Label>
            {agentModelId.value !== null && (
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={pending}
                onClick={() => save(agentModelId, null, { agentModelId: null })}
              >
                Follow narrator
              </Button>
            )}
          </div>
          <ModelCombobox
            id={`${uid}-agent`}
            models={models}
            zdr={zdr}
            value={agentModelId.value ?? ""}
            placeholder="Follows narrator"
            disabled={pending}
            onValueChange={(next) =>
              save(agentModelId, next, { agentModelId: next })
            }
          />
        </div>
      )}
      {enabled.value && (
        <div className="flex items-center justify-between gap-4">
          <Label htmlFor={uid + "-details"}>Turn details</Label>
          <Select value={display} onValueChange={setTurnDisplay}>
            <SelectTrigger size="sm" id={uid + "-details"}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {turnDisplays.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {mode}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {(enabled.value || modules.length > 0) && (
        <Button
          variant="ghost"
          size="xs"
          className="w-full justify-between text-muted-foreground"
          onClick={() => setModulesOpen(true)}
        >
          Modules
          <span className="flex items-center gap-1.5">
            <span className="font-mono text-[0.6875rem]">
              {modules.length === 0 ? "none" : modules.length}
              {issues > 0 ? (
                <span className="text-warning">
                  {" "}
                  · {issues} {issues === 1 ? "issue" : "issues"}
                </span>
              ) : (
                scriptsOff && (
                  <span className="text-warning"> · scripts off</span>
                )
              )}
            </span>
            <ChevronRight className="size-3" />
          </span>
        </Button>
      )}
      <ModulesDialog open={modulesOpen} onOpenChange={setModulesOpen} />
    </div>
  )
}
