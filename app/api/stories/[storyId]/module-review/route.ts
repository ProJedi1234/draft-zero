import { contextOf, readJson, refuse, respond } from "@/lib/api/respond"
import { reviewModuleChange } from "@/lib/services/modules"
import {
  reviewModuleOutput,
  type ReviewModuleInput,
} from "@/lib/services/modules.schema"

export const runtime = "nodejs"

type Params = { params: Promise<{ storyId: string }> }

/** What a module install, update or uninstall would do. Writes nothing. */
export async function POST(request: Request, { params }: Params) {
  const { storyId } = await params
  const body = await readJson(request)
  if (!body.ok) return refuse(body)
  const input = body.data as Omit<ReviewModuleInput, "storyId">
  return respond(
    reviewModuleOutput,
    await reviewModuleChange({ ...input, storyId }, contextOf(request))
  )
}
