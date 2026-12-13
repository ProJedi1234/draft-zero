"use client"
import * as React from "react"

const key = "draft-zero:turn-details"
export const turnDisplays = ["Summary", "Expanded", "Failures only"] as const
export type TurnDisplay = (typeof turnDisplays)[number]

function read(): TurnDisplay {
  try {
    const stored = localStorage.getItem(key)
    return turnDisplays.find((mode) => mode === stored) ?? "Summary"
  } catch {
    return "Summary"
  }
}

function subscribe(change: () => void) {
  window.addEventListener("storage", change)
  window.addEventListener(key, change)
  return () => {
    window.removeEventListener("storage", change)
    window.removeEventListener(key, change)
  }
}

export function useTurnDisplay() {
  return React.useSyncExternalStore(subscribe, read, () => "Summary" as const)
}

export function setTurnDisplay(mode: TurnDisplay | null) {
  if (!mode) return
  try {
    localStorage.setItem(key, mode)
    window.dispatchEvent(new Event(key))
  } catch {
    return
  }
}
