import { respond } from "@/lib/api/respond"
import { listModuleExamples } from "@/lib/services/modules"
import { listModuleExamplesOutput } from "@/lib/services/modules.schema"

export const runtime = "nodejs"

export async function GET() {
  return respond(listModuleExamplesOutput, await listModuleExamples())
}
