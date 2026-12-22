import { Plugin } from "@opencode/plugin"
import { type ToolContext, Error as ToolError } from "@opencode/plugin/promise/tool"
import { uniq } from "es-toolkit"
import type { FetchOutcome, SearchOutcome, URLList } from "web-rotate-core"
import { fetchWeb, searchWeb } from "web-rotate-core"

import { parseOptions } from "./config"
import { failureReason, rotationMetadata, SEARCH_PROVIDER_ID } from "./diagnostics"
import { searchResults } from "./output"

const URL_WRAPPER_PATTERN = /^[\s"'<]+|[\s"'>]+$/g
const URL_SEPARATOR_PATTERN = /[\r\n,;]+/
const URL_PROTOCOL_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//

type OperationContext = { signal: AbortSignal; progress?: ToolContext["progress"] }

export default Plugin.define({
  id: "oc-web-rotate",
  setup: async (ctx) => {
    const { maxOperationMs, maxUrlsPerRequest, toolNamespace, cache, fetchConfig, searchConfig, secrets } =
      parseOptions(ctx.options)
    const lifetime = new AbortController()

    const toolOptions = (name: "webfetch" | "websearch") => {
      return {
        ...(toolNamespace ? { namespace: toolNamespace } : {}),
        permission: toolNamespace ? `${toolNamespace}_${name}` : name,
        codemode: false,
      }
    }
    const webfetchOptions = toolOptions("webfetch")
    const websearchOptions = toolOptions("websearch")

    const assertPermission = (action: string, resources: string[], context: ToolContext) =>
      ctx.permission.assert({
        action,
        resources,
        save: ["*"],
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
      })

    const runOperation = async <T extends FetchOutcome | SearchOutcome>(
      operation: "webfetch" | "websearch",
      timeoutMs: number,
      context: OperationContext,
      run: (signal: AbortSignal) => Promise<T>,
      extra?: Record<string, unknown>,
    ) => {
      const signal = AbortSignal.any([context.signal, lifetime.signal, AbortSignal.timeout(timeoutMs)])
      try {
        signal.throwIfAborted()
        const outcome = await run(signal)
        signal.throwIfAborted()
        const metadata = { ...rotationMetadata(operation, outcome, secrets), ...extra }
        await context.progress?.(metadata).catch(() => {})
        return { outcome, metadata }
      } catch (error) {
        const metadata = rotationMetadata(operation, error instanceof Error ? error : new Error(String(error)), secrets)
        await context.progress?.(metadata).catch(() => {})
        throw Object.assign(
          new ToolError({ message: `${operation}-rotate: ${failureReason(error, signal)}`, metadata }),
          { cause: error },
        )
      }
    }

    const search = (query: string, context: OperationContext) =>
      runOperation("websearch", maxOperationMs, context, (signal) =>
        searchWeb({ queries: [query.trim()], signal, config: searchConfig }),
      )

    await Promise.all([
      ctx.tool.transform((tools) => {
        tools.add({
          name: "webfetch",
          description: "Read HTTP(S) URLs as Markdown, text, HTML, or image attachments.",
          input: {
            type: "object",
            properties: {
              url: {
                type: ["string", "array"],
                items: { type: "string", minLength: 1 },
                minLength: 1,
                minItems: 1,
                maxItems: maxUrlsPerRequest,
                description: "URL(s): string, array, or comma-separated list.",
              },
              format: {
                type: "string",
                enum: ["markdown", "text", "html"],
                description: "Default: markdown.",
              },
              timeout: {
                type: "number",
                minimum: 1,
                maximum: Math.floor(maxOperationMs / 1000),
                description: `Seconds (default: ${Math.min(30, Math.floor(maxOperationMs / 1000))}).`,
              },
            },
            required: ["url"],
            additionalProperties: false,
          } as const,
          options: webfetchOptions,
          execute: async (input, context) => {
            const raw = input as { url?: unknown; format?: unknown; timeout?: unknown }
            const urlList = (Array.isArray(raw.url) ? raw.url.flat(Infinity) : [raw.url ?? ""])
              .flatMap((value) => {
                const text = String(value).replace(URL_WRAPPER_PATTERN, "")
                if (text.startsWith("[")) {
                  try {
                    const parsed: unknown = JSON.parse(text)
                    if (Array.isArray(parsed)) return parsed.map(String)
                  } catch {}
                }
                return text.split(URL_SEPARATOR_PATTERN)
              })
              .map((value) => value.replace(URL_WRAPPER_PATTERN, ""))
              .filter(Boolean)
            if (!urlList.length) throw new Error("webfetch-rotate: url is required")
            if (urlList.length > maxUrlsPerRequest)
              throw new Error(`webfetch-rotate: no more than ${maxUrlsPerRequest} URLs are allowed`)
            const urls = uniq(
              urlList.map((value) => {
                const parsed = URL.parse(
                  value.startsWith("//")
                    ? `https:${value}`
                    : URL_PROTOCOL_PATTERN.test(value)
                      ? value
                      : `https://${value}`,
                )
                if (!parsed) throw new Error(`webfetch-rotate: invalid URL: ${value}`)
                if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
                  throw new Error("webfetch-rotate: only HTTP(S) URLs are supported")
                return parsed.toString()
              }),
            ) as URLList
            await assertPermission(webfetchOptions.permission, urls, context)
            const requested = (typeof raw.format === "string" ? raw.format : "").trim().toLowerCase()
            const format =
              requested === "text" || requested === "txt" || requested === "plain"
                ? "text"
                : requested === "html" || requested === "htm"
                  ? "html"
                  : "markdown"
            const timeoutMs = raw.timeout === undefined ? 30_000 : Number(raw.timeout) * 1000
            if (!Number.isFinite(timeoutMs) || timeoutMs < 1000)
              throw new Error("webfetch-rotate: timeout must be at least one second")
            const { outcome, metadata } = await runOperation(
              "webfetch",
              Math.min(Math.floor(timeoutMs), maxOperationMs),
              context,
              (signal) => fetchWeb({ urls, format, signal, config: fetchConfig }),
              { url: urls.length === 1 ? urls[0] : urls, format },
            )
            if (outcome.type === "image")
              return {
                content: [{ type: "file", uri: `data:${outcome.mime};base64,${outcome.base64}`, mime: outcome.mime }],
                metadata: { ...metadata, url: outcome.url, contentType: outcome.mime },
              }
            return {
              content: outcome.pages.map((item) => {
                return {
                  type: "text" as const,
                  text: item.error
                    ? `${item.url}: ${failureReason(item.error)}`
                    : `${item.finalURL ?? item.url}\n\n${item.content?.trim() ?? ""}`,
                }
              }),
              metadata,
            }
          },
        })

        tools.add({
          name: "websearch",
          description: "Search the web with a natural-language question or research request. Cite source URLs.",
          input: {
            type: "object",
            properties: {
              query: { type: "string", description: "Include relevant dates or versions." },
            },
            required: ["query"],
            additionalProperties: true,
          } as const,
          options: websearchOptions,
          execute: async (input, context) => {
            const { query } = input as { query: string }
            await assertPermission(websearchOptions.permission, [query], context)
            const { outcome, metadata } = await search(query, context)
            const answers = new Set(outcome.responses.map((response) => response.answer?.trim()).filter(Boolean))
            const sources = searchResults(outcome)
              .map((result, index) =>
                [
                  `[${index + 1}] ${result.title ? `${result.title}\n${result.url}` : result.url}`,
                  answers.has(result.content) ? undefined : result.content,
                ]
                  .filter(Boolean)
                  .join("\n"),
              )
              .join("\n\n")
            const texts = [[...answers].join("\n\n"), sources && `Sources:\n${sources}`].filter(Boolean)
            return {
              content: (texts.length ? texts : ["No search results found."]).map((text) => {
                return { type: "text" as const, text }
              }),
              metadata,
            }
          },
        })
      }),
      ctx.websearch.transform((draft) => {
        draft.add({
          id: SEARCH_PROVIDER_ID,
          name: "Multi-Key Rotating Web Search",
          execute: async (input, context) => searchResults((await search(input.query, context)).outcome),
        })
        draft.default.set(SEARCH_PROVIDER_ID)
      }),
    ])
    return () => {
      lifetime.abort(new DOMException("oc-web-rotate disposed", "AbortError"))
      cache?.clear()
    }
  },
})
