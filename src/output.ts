import type { WebSearch } from "@opencode/plugin"
import { uniq } from "es-toolkit"
import type { SearchOutcome } from "web-rotate-core"

export const searchResults = (outcome: SearchOutcome) => {
  const results = new Map<string, WebSearch.Result>()
  const add = (url: string, title?: string, content?: string, published?: number) => {
    const sourceUrl = url.trim()
    const protocol = URL.parse(sourceUrl)?.protocol
    if (protocol !== "http:" && protocol !== "https:") return
    const existing = results.get(sourceUrl)
    results.set(
      sourceUrl,
      Object.assign({}, { url: sourceUrl, ...(title ? { title } : {}), ...(content ? { content } : {}) }, existing, {
        time:
          existing?.time.published === undefined && published !== undefined ? { published } : (existing?.time ?? {}),
      }),
    )
  }
  for (const item of outcome.results)
    add(
      item.url,
      item.title?.trim(),
      item.content?.trim() || uniq(item.snippets?.map((snippet) => snippet.trim()).filter(Boolean) ?? []).join("\n"),
      item.published,
    )
  for (const response of outcome.responses)
    for (const citation of response.citations ?? []) add(citation.url, citation.title?.trim())
  return [...results.values()]
}
