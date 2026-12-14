import { contextOf, readJson, refuse, respond } from "@/lib/api/respond"
import { setModuleEnabled } from "@/lib/services/engine"
import {
  setModuleEnabledOutput,
  type SetModuleEnabledInput,
} from "@/lib/services/engine.schema"
import {
  getModuleManifest,
  uninstallStoryModule,
  updateStoryModule,
} from "@/lib/services/modules"
import {
  getModuleManifestOutput,
  moduleWriteOutput,
  uninstallStoryModuleOutput,
  type UpdateStoryModuleInput,
} from "@/lib/services/modules.schema"

export const runtime = "nodejs"

type Params = { params: Promise<{ storyId: string; moduleId: string }> }

export async function GET(request: Request, { params }: Params) {
  const { storyId, moduleId } = await params
  return respond(
    getModuleManifestOutput,
    await getModuleManifest({ storyId, moduleId }, contextOf(request))
  )
}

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

/** Replaces the module's manifest. */
export async function PUT(request: Request, { params }: Params) {
  const { storyId, moduleId } = await params
  const body = await readJson(request)
  if (!body.ok) return refuse(body)
  const result = await updateStoryModule(
    {
      storyId,
      moduleId,
      manifest: body.data.manifest as UpdateStoryModuleInput["manifest"],
    },
    contextOf(request)
  )
  return respond(moduleWriteOutput, result)
}

export async function DELETE(request: Request, { params }: Params) {
  const { storyId, moduleId } = await params
  return respond(
    uninstallStoryModuleOutput,
    await uninstallStoryModule({ storyId, moduleId }, contextOf(request))
  )
}
