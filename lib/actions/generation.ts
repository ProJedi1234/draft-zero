"use server"

import { revalidatePath } from "next/cache"

/**
 * Refreshes the story tree without writing anything.
 *
 * The client needs this because startGeneration deliberately doesn't
 * revalidate: on the paths where the turn ends without a generated passage
 * (stopped before the first token, provider error, context composition failure)
 * the writer's row is on disk and nothing else would ever fetch it, so the
 * optimistic echo would be all that's holding the passage on screen.
 *
 * Deliberately no bus touch: every caller is reacting to something the other
 * devices were already told about (finishRun's touchStory, or a write whose
 * action broadcast for itself), so this refreshes the CALLER's tree and says
 * nothing. Broadcasting here made every mirroring device's settle refresh fan
 * out to all the others — N devices, N² refreshes per run end, all delivering
 * a tree nobody's copy of had changed.
 */
export async function syncStoryTree(): Promise<void> {
  revalidatePath("/", "layout")
}
