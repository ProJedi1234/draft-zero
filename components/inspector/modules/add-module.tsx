"use client"

import * as React from "react"

import {
  fetchExamples,
  parseManifestText,
} from "@/components/inspector/modules/api"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import type { ModuleExample } from "@/lib/services/modules.schema"
import { cn } from "@/lib/utils"

/**
 * Where a new module comes from: a bundled example, a pasted manifest, or a
 * .json file. Every source goes on to the review.
 */
export function AddModule({
  installed,
  review,
}: {
  /** Installed module ids and versions, to mark examples already there. */
  installed: Map<string, string>
  review: (manifest: unknown, source: string) => void
}) {
  const [text, setText] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [dragging, setDragging] = React.useState(false)
  const [examples, setExamples] = React.useState<ModuleExample[] | null>(null)
  const [examplesError, setExamplesError] = React.useState<string | null>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    let live = true
    void fetchExamples().then((result) => {
      if (!live) return
      if (result.ok) setExamples(result.data.examples)
      else setExamplesError(result.error)
    })
    return () => {
      live = false
    }
  }, [])

  function submit(source: string, raw: string) {
    const parsed = parseManifestText(raw)
    if (parsed.ok) review(parsed.data, source)
    else setError(parsed.error)
  }

  async function fromFile(file: File | undefined) {
    if (!file) return
    let raw: string
    try {
      raw = await file.text()
    } catch {
      setError("That file couldn't be read. Try picking it again.")
      return
    }
    submit(file.name, raw)
  }

  return (
    <div className="flex flex-col gap-5">
      <div
        className={cn(
          "flex flex-col gap-2 border border-dashed p-3",
          dragging && "border-foreground bg-muted"
        )}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          void fromFile(event.dataTransfer.files[0])
        }}
      >
        <Textarea
          aria-label="Module manifest"
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setError(null)
          }}
          placeholder="Drop a module .json here, or paste its manifest."
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          className="[field-sizing:fixed] h-28 min-h-0 border-0 py-0 font-mono text-xs placeholder:font-sans placeholder:text-sm md:text-xs"
        />
        <div className="flex items-center justify-between gap-2">
          <Button
            variant="outline"
            size="xs"
            onClick={() => fileRef.current?.click()}
          >
            Choose file
          </Button>
          <Button
            size="xs"
            disabled={text.trim() === ""}
            onClick={() => submit("pasted", text)}
          >
            Review
          </Button>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ""
            void fromFile(file)
          }}
        />
      </div>
      {error && (
        <p role="alert" className="-mt-3 text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-col gap-2">
        <Label className="text-muted-foreground">Examples</Label>
        {examplesError ? (
          <p className="text-xs text-muted-foreground">{examplesError}</p>
        ) : examples === null ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : examples.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            This server has no example modules.
          </p>
        ) : (
          <ul className="divide-y border">
            {examples.map((example) => {
              const version = installed.get(example.id)
              return (
                <li
                  key={example.id}
                  className="flex items-center justify-between gap-4 p-3"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span
                      className={cn(
                        "text-sm font-medium",
                        version && "text-muted-foreground"
                      )}
                    >
                      {example.name}
                      {version && (
                        <span className="ml-1.5 text-xs font-normal">
                          installed {version}
                        </span>
                      )}
                    </span>
                    {!version && (
                      <span className="line-clamp-2 text-xs text-muted-foreground">
                        {firstLine(example.description)}
                      </span>
                    )}
                  </div>
                  <Button
                    variant={version ? "ghost" : "outline"}
                    size="xs"
                    onClick={() => review(example.manifest, "example")}
                  >
                    {version ? "Compare" : "Review"}
                  </Button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

function firstLine(text: string): string {
  return text.split("\n")[0] ?? ""
}
