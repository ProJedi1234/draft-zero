/** Some chat models wrap a valid response in a single Markdown code block. */
export function parseJsonResponse(text: string): unknown {
  const block = text.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i)
  return JSON.parse(block?.[1] ?? text)
}
