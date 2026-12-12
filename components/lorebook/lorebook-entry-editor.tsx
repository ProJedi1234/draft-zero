"use client"

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  useSyncExternalStore,
} from "react"
import { Loader2, Trash2, X } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useAutosave } from "@/hooks/use-autosave"
import { useServerSyncedValue } from "@/hooks/use-server-synced"
import { useMarkdownShortcuts } from "@/hooks/use-markdown-shortcuts"
import {
  deleteLorebookEntryOptimistic,
  updateLorebookEntryOptimistic,
} from "@/lib/store/lorebook-mutations"
import {
  canRetryEdits,
  updateEdits,
  readEdits,
  subscribeEdits,
  discardEdits,
  type TextPatch,
} from "@/lib/lore/draft"
import { formatRelativeDate } from "@/lib/format"
import {
  LOREBOOK_CATEGORIES,
  type LorebookCategory,
  type LorebookEntry,
  type NewLorebookEntry,
} from "@/lib/types"

/** A blank draft — the shape the create dialog starts from. */
export const EMPTY_LOREBOOK_DRAFT: NewLorebookEntry = {
  npc: false,
  name: "",
  category: "character",
  keys: [],
  content: "",
  enabled: true,
  alwaysActive: false,
  priority: 50,
}

function draftFromEntry(entry?: LorebookEntry): NewLorebookEntry {
  if (!entry) return { ...EMPTY_LOREBOOK_DRAFT }
  return {
    npc: entry.npc,
    autoUpdate: entry.autoUpdate ?? false,
    wholeWord: entry.wholeWord ?? false,
    name: entry.name,
    category: entry.category,
    keys: [...entry.keys],
    content: entry.content,
    enabled: entry.enabled,
    alwaysActive: entry.alwaysActive,
    priority: entry.priority,
  }
}

function pickSliderValue(value: number | readonly number[]): number {
  return typeof value === "number" ? value : value[0]
}

/**
 * The lorebook entry form.
 *
 * - `layout="page"` (with an `entry`): every change autosaves — text fields and
 *   trigger keys debounce through `useAutosave`, discrete controls (category,
 *   switches, priority commit) write immediately. Footer shows the live updated
 *   time plus a confirmed delete.
 * - `layout="dialog"`: no persistence at all. The draft lives locally and is
 *   reported upward through `onChange` so the create dialog can submit it.
 *
 * The parent keys this component by entry id so switching cards starts a fresh draft.
 */
export function LorebookEntryEditor({
  entry,
  layout = "page",
  onChange,
}: {
  entry?: LorebookEntry
  layout?: "page" | "dialog"
  /** Called with the current draft whenever it changes (dialog layout). */
  onChange?: (draft: NewLorebookEntry) => void
}) {
  const uid = useId()
  const markdownShortcuts = useMarkdownShortcuts()
  const entryId = entry?.id
  const persists = layout === "page" && entryId !== undefined

  const [local, setDraft] = useState<NewLorebookEntry>(() =>
    draftFromEntry(entry)
  )
  const edits = useSyncExternalStore(
    subscribeEdits,
    () => readEdits(entryId),
    () => readEdits()
  )
  const draft =
    persists && entry
      ? {
          ...local,
          name: edits.name?.name ?? entry.name,
          keys: edits.keys?.keys ?? entry.keys,
          content: edits.content?.content ?? entry.content,
        }
      : local
  const category = useServerSyncedValue(entry?.category ?? draft.category, {
    version: entry?.updatedAt,
  })
  const npc = useServerSyncedValue(entry?.npc ?? draft.npc, {
    version: entry?.updatedAt,
  })
  const autoUpdate = useServerSyncedValue(
    entry?.autoUpdate ?? draft.autoUpdate ?? false,
    { version: entry?.updatedAt }
  )
  const wholeWord = useServerSyncedValue(
    entry?.wholeWord ?? draft.wholeWord ?? false,
    { version: entry?.updatedAt }
  )
  const [keyInput, setKeyInput] = useState("")
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [, startSave] = useTransition()
  const [deletePending, startDelete] = useTransition()

  // Report the draft upward (create dialog). Ref-held so a fresh callback
  // identity every render doesn't refire the effect.
  const onChangeRef = useRef(onChange)
  useEffect(() => {
    onChangeRef.current = onChange
  })
  useEffect(() => {
    onChangeRef.current?.(local)
  }, [local])

  // Debounced writes accumulate into one patch so a name edit isn't lost when a
  // content edit supersedes the pending save.
  const pendingPatch = useRef<TextPatch>({})

  const { schedule, flush } = useAutosave<TextPatch>(
    useCallback(
      async (patch: TextPatch) => {
        pendingPatch.current = {}
        if (!entryId) return { ok: true as const, data: null }
        const next = { ...patch }
        // Never persist a blank name — the field shows an inline hint instead of
        // toasting on every character the user clears.
        if (next.name !== undefined && next.name.trim() === "") delete next.name
        if (Object.keys(next).length === 0)
          return { ok: true as const, data: null }
        const result = await updateLorebookEntryOptimistic(entryId, next)
        if (result.ok) updateEdits(entryId, patch, "saved", next)
        return result
      },
      [entryId]
    )
  )

  const scheduleSave = useCallback(
    (patch: TextPatch) => {
      if (!persists) {
        setDraft((prev) => ({ ...prev, ...patch }))
        return
      }
      const next = { ...pendingPatch.current, ...patch }
      pendingPatch.current = next
      updateEdits(entryId, next, "pending")
      schedule(next)
    },
    [persists, schedule, entryId]
  )

  const saveNow = useCallback(
    (patch: Partial<NewLorebookEntry>, settled?: (ok: boolean) => void) => {
      if (!persists || !entryId) return
      startSave(async () => {
        let ok = false
        try {
          const res = await updateLorebookEntryOptimistic(entryId, patch)
          ok = res.ok
          if (!res.ok) toast.error(res.error)
        } catch {
          toast.error("Couldn't save your changes.")
        } finally {
          settled?.(ok)
        }
      })
    },
    [entryId, persists]
  )

  const flushIfPersisting = useCallback(() => {
    if (persists) flush()
  }, [flush, persists])

  function addKey(raw: string) {
    const key = raw.trim()
    setKeyInput("")
    if (key === "" || draft.keys.includes(key)) return
    const keys = [...draft.keys, key]
    scheduleSave({ keys })
  }

  function removeKey(key: string) {
    const keys = draft.keys.filter((k) => k !== key)
    scheduleSave({ keys })
  }

  function handleDelete() {
    if (!entryId) return
    // Closed first: the row is out of the store the moment the queue takes the
    // mutation, so leaving the dialog up until the server answers would hold a
    // confirmation over an entry that is already gone from the list behind it.
    setConfirmOpen(false)
    startDelete(async () => {
      const res = await deleteLorebookEntryOptimistic(entryId)
      // A rollback puts the entry back; this says why it reappeared.
      if (!res.ok) toast.error(res.error)
      else discardEdits(entryId)
    })
  }

  const nameMissing = persists && draft.name.trim() === ""

  return (
    <div className="space-y-5">
      {entry?.origin === "auto" && (
        <div className="space-y-1 text-xs text-muted-foreground">
          <Badge variant="outline">
            Auto
            {entry.anchorPosition != null &&
              ` · from passage ${entry.anchorPosition}`}
          </Badge>
          <p>
            Editing the name, category, keys or content makes this card yours.
            It will stay if you undo the passage.
          </p>
        </div>
      )}
      <div className="space-y-2">
        <Label htmlFor={`${uid}-name`}>Name</Label>
        <Input
          id={`${uid}-name`}
          value={draft.name}
          placeholder="Name this entry..."
          onChange={(e) => {
            const name = e.target.value
            scheduleSave({ name })
          }}
          onBlur={flushIfPersisting}
        />
        {nameMissing && (
          <p className="text-xs text-destructive">
            Name is required — changes to it aren&apos;t saved while it&apos;s
            blank.
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label>Category</Label>
        <Select
          value={category.value}
          onValueChange={(value) => {
            const next = value as LorebookCategory
            setDraft((prev) => ({ ...prev, category: next }))
            if (persists) {
              const previous = category.value
              category.write(next)
              saveNow({ category: next }, (ok) =>
                ok ? category.settle() : category.reset(previous)
              )
            }
          }}
          items={LOREBOOK_CATEGORIES.map((c) => ({
            value: c.value,
            label: c.label,
          }))}
        >
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {LOREBOOK_CATEGORIES.map((c) => (
              <SelectItem key={c.value} value={c.value}>
                {c.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {(
        [
          ["autoUpdate", "Let auto-cards maintain this", autoUpdate],
          ["wholeWord", "Match whole words", wholeWord],
        ] as const
      ).map(([key, label, control]) => (
        <div key={key} className="flex items-center justify-between gap-4">
          <Label htmlFor={uid + key}>{label}</Label>
          <Switch
            id={uid + key}
            checked={control.value}
            onCheckedChange={(next) => {
              setDraft((prev) => ({ ...prev, [key]: next }))
              if (!persists) return
              const previous = control.value
              control.write(next)
              saveNow({ [key]: next }, (ok) =>
                ok ? control.settle() : control.reset(previous)
              )
            }}
          />
        </div>
      ))}
      {category.value === "character" && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor={`${uid}-npc`}>Living NPC</Label>
            <Switch
              id={`${uid}-npc`}
              checked={npc.value}
              onCheckedChange={(next) => {
                setDraft((prev) => ({ ...prev, npc: next }))
                if (persists) {
                  const previous = npc.value
                  npc.write(next)
                  saveNow({ npc: next }, (ok) =>
                    ok ? npc.settle() : npc.reset(previous)
                  )
                }
              }}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Remembers what it witnesses and keeps a line of what is on its mind.
          </p>
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor={`${uid}-key`}>Trigger keys</Label>
        <div className="flex flex-wrap items-center gap-1.5">
          {draft.keys.map((k) => (
            <Badge key={k} variant="secondary" className="gap-1">
              {k}
              <button
                type="button"
                onClick={() => removeKey(k)}
                aria-label={`Remove key ${k}`}
                className="-mr-0.5 cursor-pointer text-muted-foreground transition-colors hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </Badge>
          ))}
          <Input
            id={`${uid}-key`}
            value={keyInput}
            placeholder="Add key..."
            className="h-8 w-28"
            aria-label="Add trigger key"
            // A key is matched against the story text literally, so a keyboard
            // that fixes spelling or capitalises the first word breaks the
            // match. `done` because Enter here commits the key, not the form.
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="done"
            onChange={(e) => setKeyInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === ",") {
                e.preventDefault()
                addKey(keyInput)
                return
              }
              if (
                e.key === "Backspace" &&
                keyInput === "" &&
                draft.keys.length > 0
              ) {
                e.preventDefault()
                removeKey(draft.keys[draft.keys.length - 1])
              }
            }}
            onBlur={() => {
              addKey(keyInput)
              flushIfPersisting()
            }}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          Entry activates when a key appears in recent story text.
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${uid}-content`}>Content</Label>
        <Textarea
          id={`${uid}-content`}
          value={draft.content}
          className="min-h-40"
          placeholder="What should the model know?"
          onKeyDown={markdownShortcuts}
          onChange={(e) => {
            const content = e.target.value
            scheduleSave({ content })
          }}
          onBlur={flushIfPersisting}
        />
        <p className="text-xs text-muted-foreground">
          Injected into context when triggered. Supports **bold** and *italic*.
        </p>
      </div>

      <div className="flex items-center justify-between gap-4">
        <div>
          <Label>Enabled</Label>
          <p className="text-xs text-muted-foreground">
            Disabled entries never enter context.
          </p>
        </div>
        <Switch
          checked={draft.enabled}
          onCheckedChange={(enabled) => {
            setDraft((prev) => ({ ...prev, enabled }))
            saveNow({ enabled })
          }}
          aria-label="Enabled"
        />
      </div>

      <div className="flex items-center justify-between gap-4">
        <div>
          <Label>Always active</Label>
          <p className="text-xs text-muted-foreground">
            Stay in context even without a key match.
          </p>
        </div>
        <Switch
          checked={draft.alwaysActive}
          onCheckedChange={(alwaysActive) => {
            setDraft((prev) => ({ ...prev, alwaysActive }))
            saveNow({ alwaysActive })
          }}
          aria-label="Always active"
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-4">
          <Label>Priority</Label>
          <span className="font-mono text-xs text-muted-foreground">
            {draft.priority}
          </span>
        </div>
        <Slider
          value={[draft.priority]}
          min={0}
          max={100}
          step={5}
          onValueChange={(value) => {
            const priority = pickSliderValue(value)
            setDraft((prev) => ({ ...prev, priority }))
          }}
          onValueCommitted={(value) => {
            const priority = pickSliderValue(value)
            setDraft((prev) => ({ ...prev, priority }))
            saveNow({ priority })
          }}
          aria-label="Priority"
        />
        <p className="text-xs text-muted-foreground">
          Higher priority survives context trimming longer.
        </p>
      </div>

      {layout === "page" && entry && (
        <div className="flex items-center justify-between border-t pt-4">
          <span className="text-xs text-muted-foreground">
            {Object.keys(edits).length ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canRetryEdits(edits)}
                onClick={() => {
                  scheduleSave({
                    ...(edits.name && { name: draft.name }),
                    ...(edits.content && { content: draft.content }),
                    ...(edits.keys && { keys: draft.keys }),
                  })
                  flush()
                }}
              >
                Save unsaved changes
              </Button>
            ) : (
              <>Updated {formatRelativeDate(entry.updatedAt)}</>
            )}
          </span>
          <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
            <DialogTrigger render={<Button variant="destructive" size="sm" />}>
              <Trash2 data-icon="inline-start" />
              Delete
            </DialogTrigger>
            <DialogContent className="sm:max-w-sm">
              <DialogHeader>
                <DialogTitle>Delete “{entry.name}”?</DialogTitle>
                <DialogDescription>
                  The entry is removed from the lorebook and from every story
                  context it feeds. This can&apos;t be undone.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose
                  render={
                    <Button variant="outline" size="sm">
                      Cancel
                    </Button>
                  }
                />
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={deletePending}
                  onClick={handleDelete}
                >
                  {deletePending ? (
                    <Loader2
                      data-icon="inline-start"
                      className="animate-spin"
                    />
                  ) : (
                    <Trash2 data-icon="inline-start" />
                  )}
                  Delete entry
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      )}
    </div>
  )
}
