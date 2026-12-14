import { contextOf, readJson, refuse, respond } from "@/lib/api/respond"
import { installStoryModule } from "@/lib/services/modules"
import {
  moduleWriteOutput,
  type InstallStoryModuleInput,
} from "@/lib/services/modules.schema"

export const runtime = "nodejs"

type Params = { params: Promise<{ storyId: string }> }

export async function POST(request: Request, { params }: Params) {
  const { storyId } = await params
  const body = await readJson(request)
  if (!body.ok) return refuse(body)
  const result = await installStoryModule(
    {
      storyId,
      manifest: body.data.manifest as InstallStoryModuleInput["manifest"],
    },
    contextOf(request)
  )
  return respond(moduleWriteOutput, result)
}
