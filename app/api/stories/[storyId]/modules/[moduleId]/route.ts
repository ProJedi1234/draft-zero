import { contextOf, readJson, refuse, respond } from "@/lib/api/respond"
import { setModuleEnabled } from "@/lib/services/engine"
import {
  setModuleEnabledOutput,
  type SetModuleEnabledInput,
} from "@/lib/services/engine.schema"

export const runtime = "nodejs"

type Params = { params: Promise<{ storyId: string; moduleId: string }> }

export async function PATCH(request: Request, { params }: Params) {
  const { storyId, moduleId } = await params
  const body = await readJson(request)
  if (!body.ok) return refuse(body)
  const result = await setModuleEnabled(
    {
      storyId,
      moduleId,
      enabled: body.data.enabled as SetModuleEnabledInput["enabled"],
    },
    contextOf(request)
  )
  return respond(setModuleEnabledOutput, result)
}
