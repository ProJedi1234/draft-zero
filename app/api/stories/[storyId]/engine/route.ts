import { contextOf, respond } from "@/lib/api/respond"
import { getStoryEngine } from "@/lib/services/engine"
import { getStoryEngineOutput } from "@/lib/services/engine.schema"

export const runtime = "nodejs"

type Params = { params: Promise<{ storyId: string }> }

export async function GET(request: Request, { params }: Params) {
  const { storyId } = await params
  return respond(
    getStoryEngineOutput,
    await getStoryEngine({ storyId }, contextOf(request))
  )
}
