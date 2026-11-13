import { stripVTControlCharacters } from "node:util"
import { Plugin } from "@opencode/plugin/tui"
import type { BoxOptions, BoxRenderable, Renderable, TextOptions, TextRenderable } from "@opentui/core"

type NodeConstructor<Node, Options> = new (renderer: unknown, options: Options) => Node
type Candidate = {
  id: string
  name: "websearch" | "webfetch"
  provider: string
  needle: string
  display: string
  label: string
  details: string
  content: unknown
}
type Entry = {
  id: string
  header: BoxRenderable
  headerVisible: boolean
  container: BoxRenderable
  caption: BoxRenderable
  disclosure: TextRenderable
  result: BoxRenderable
  output: TextRenderable
  content: unknown
  text?: string
}

const isText = (node: Renderable | null | undefined): node is TextRenderable =>
  !!node && typeof (node as TextRenderable).getTextChildren === "function"
const isBox = (node: Renderable | null | undefined): node is BoxRenderable =>
  !!node &&
  typeof (node as BoxRenderable).add === "function" &&
  typeof (node as BoxRenderable).getChildren === "function"

const readText = (node: unknown, cache?: Map<object, string>): string => {
  if (typeof node === "string") return node
  if (!node || typeof node !== "object") return ""
  const value = node as Renderable & { children?: unknown; content?: unknown }
  const cached = cache?.get(value)
  if (cached !== undefined) return cached
  let text = ""
  if (isText(value)) {
    const content = value.content as { chunks?: { text?: unknown }[] } | string | undefined
    text =
      typeof content === "string"
        ? content
        : Array.isArray(content?.chunks)
          ? content.chunks.map((chunk) => (typeof chunk?.text === "string" ? chunk.text : "")).join("")
          : (value.getTextChildren() as unknown[]).map((child) => readText(child, cache)).join("")
  } else if (Array.isArray(value.children))
    text = (value.children as unknown[]).map((child) => readText(child, cache)).join("")
  else if (typeof value.getChildren === "function")
    text = (value.getChildren() as unknown[]).map((child) => readText(child, cache)).join("")
  cache?.set(value, text)
  return text
}

const firstText = (node: Renderable, seen = new Set<Renderable>()): TextRenderable | undefined => {
  if (seen.has(node) || node.isDestroyed) return undefined
  seen.add(node)
  if (isText(node)) return node
  for (const child of node.getChildren()) {
    const found = firstText(child, seen)
    if (found) return found
  }
  return undefined
}

const outputText = (content: unknown) =>
  stripVTControlCharacters(
    (Array.isArray(content) ? content : [])
      .map((item) => {
        if (!item || typeof item !== "object") return ""
        const part = item as { type?: string; text?: string; name?: string; uri?: string; mime?: string }
        if (part.type === "text") return part.text ?? ""
        if (part.name) return part.name
        if (typeof part.uri === "string")
          return part.uri.startsWith("data:") ? `Attachment (${part.mime ?? "unknown"})` : part.uri
        return ""
      })
      .filter(Boolean)
      .join("\n\n"),
  )

export default Plugin.define({
  id: "oc-web-rotate",
  setup: (ctx) => {
    const own = new WeakSet<Renderable>()
    const entries = new Map<string, Entry>()
    const expanded = new Set<string>()
    const claimed = new WeakSet<Renderable>()
    let sessionID: string | undefined
    let timer: ReturnType<typeof setInterval> | undefined

    const cleanupEntry = (entry: Entry) => {
      entries.delete(entry.id)
      claimed.delete(entry.header)
      if (!entry.header.isDestroyed) entry.header.visible = entry.headerVisible
      if (!entry.caption.isDestroyed) entry.caption.destroyRecursively()
      if (!entry.result.isDestroyed) entry.result.destroyRecursively()
    }

    const reset = () => {
      for (const entry of [...entries.values()]) cleanupEntry(entry)
    }

    const collect = (): Candidate[] => {
      if (!sessionID) return []
      const candidates: Candidate[] = []
      const deferred: Candidate[] = []
      for (const message of ctx.data.session.message.list(sessionID)) {
        if (message.type !== "assistant") continue
        for (const part of message.content) {
          if (part.type !== "tool" || (part.name !== "websearch" && part.name !== "webfetch")) continue
          if (part.state.status !== "completed") continue
          const diagnostics = part.state.metadata?.["oc-web-rotate"]
          if (
            !diagnostics ||
            typeof diagnostics !== "object" ||
            Array.isArray(diagnostics) ||
            diagnostics.operation !== part.name
          )
            continue
          const provider =
            typeof diagnostics.provider === "string" ? stripVTControlCharacters(diagnostics.provider) : ""
          const input = part.state.input as { query?: unknown; url?: unknown }
          let needle = ""
          let display = ""
          let label: string
          if (part.name === "websearch") {
            label = "Web Sear"
            const query = typeof input.query === "string" ? stripVTControlCharacters(input.query) : ""
            needle = display = query ? `"${query}"` : ""
          } else {
            label = "WebFetch"
            display = Array.isArray(input.url)
              ? input.url.map((item) => stripVTControlCharacters(String(item))).join(", ")
              : typeof input.url === "string"
                ? stripVTControlCharacters(input.url)
                : ""
            needle = typeof input.url === "string" ? display : ""
          }
          const candidate: Candidate = {
            id: part.id,
            name: part.name,
            provider,
            needle,
            display,
            label,
            details: typeof diagnostics.details === "string" ? stripVTControlCharacters(diagnostics.details) : "",
            content: part.state.content,
          }
          ;(needle ? candidates : deferred).push(candidate)
        }
      }
      return [...candidates, ...deferred]
    }

    const findRows = (root: Renderable, pending: Candidate[]) => {
      const rows = new Map<Candidate, BoxRenderable>()
      const cache = new Map<object, string>()
      const seen = new Set<Renderable>()
      const assigned = new Set<Renderable>()
      const stack: Renderable[] = [root]
      while (stack.length && rows.size < pending.length) {
        const node = stack.pop()
        if (!node || seen.has(node) || node.isDestroyed || own.has(node)) continue
        seen.add(node)
        if (isText(node)) {
          const text = readText(node, cache)
          for (const candidate of pending) {
            if (rows.has(candidate) || !text.includes(candidate.label)) continue
            if (candidate.needle && !text.includes(candidate.needle)) continue
            let parent = node.parent
            while (parent && isBox(parent)) {
              if (own.has(parent) || claimed.has(parent)) break
              const parentText = readText(parent, cache)
              if (
                parentText.includes(candidate.label) &&
                (!candidate.needle || parentText.includes(candidate.needle))
              ) {
                if (!assigned.has(parent)) {
                  rows.set(candidate, parent)
                  assigned.add(parent)
                }
                break
              }
              parent = parent.parent
            }
          }
        }
        for (const child of node.getChildren()) stack.push(child)
      }
      return rows
    }

    const captionFor = (candidate: Candidate) =>
      `${candidate.name === "websearch" ? "WebSearch" : "WebFetch"} via web-rotate-core${candidate.provider ? ` (${candidate.provider})` : ""}${candidate.display ? ` ${candidate.display}` : ""}`

    const attach = (candidate: Candidate, header: BoxRenderable) => {
      const container = header.parent
      if (!isBox(container)) return
      const text = firstText(header)
      if (!text) return
      const BoxCtor = container.constructor as NodeConstructor<BoxRenderable, BoxOptions>
      const TextCtor = text.constructor as NodeConstructor<TextRenderable, TextOptions>
      const isExpanded = expanded.has(candidate.id)
      const outputValue = isExpanded ? outputText(candidate.content) : ""
      const caption = new BoxCtor(ctx.renderer, { flexDirection: "row" })
      const icon = new TextCtor(ctx.renderer, {
        width: 2,
        flexShrink: 0,
        fg: ctx.theme.text.muted,
        content: candidate.name === "websearch" ? "◈" : "%",
      })
      const label = new TextCtor(ctx.renderer, {
        flexGrow: 1,
        fg: ctx.theme.text.base,
        wrapMode: "word",
        content: captionFor(candidate),
      })
      const disclosure = new TextCtor(ctx.renderer, {
        width: 2,
        flexShrink: 0,
        fg: ctx.theme.text.muted,
        content: isExpanded ? "▾" : "▸",
      })
      const result = new BoxCtor(ctx.renderer, { paddingLeft: 2, visible: isExpanded })
      const detail = candidate.details
        ? new TextCtor(ctx.renderer, {
            fg: ctx.theme.text.muted,
            wrapMode: "word",
            marginBottom: 1,
            content: candidate.details,
          })
        : undefined
      const output = new TextCtor(ctx.renderer, {
        fg: ctx.theme.text.base,
        wrapMode: "word",
        content: outputValue,
      })
      for (const node of [caption, icon, label, disclosure, result, detail, output]) if (node) own.add(node)
      caption.add(icon)
      caption.add(label)
      caption.add(disclosure)
      if (detail) result.add(detail)
      result.add(output)

      const entry: Entry = {
        id: candidate.id,
        header,
        headerVisible: header.visible,
        container,
        caption,
        disclosure,
        result,
        output,
        content: candidate.content,
        ...(isExpanded ? { text: outputValue } : {}),
      }
      claimed.add(header)
      const toggle = () => {
        if (entry.header.isDestroyed || entry.result.isDestroyed) return
        const open = !expanded.has(entry.id)
        if (open) expanded.add(entry.id)
        else expanded.delete(entry.id)
        entry.disclosure.content = open ? "▾" : "▸"
        entry.result.visible = open
        if (open) {
          entry.text ??= outputText(entry.content)
          entry.output.content = entry.text
        } else entry.output.content = ""
      }
      caption.onMouseUp = (event) => {
        if (event.button !== 0) return
        if (ctx.renderer.getSelection()?.getSelectedText()) return
        event.stopPropagation()
        toggle()
      }
      caption.onMouseOver = () => {
        disclosure.fg = ctx.theme.text.base
      }
      caption.onMouseOut = () => {
        disclosure.fg = ctx.theme.text.muted
      }
      container.insertBefore(caption, header)
      container.add(result)
      header.visible = false
      entries.set(candidate.id, entry)
    }

    const scan = () => {
      if (!sessionID) return
      for (const entry of [...entries.values()])
        if (
          entry.header.isDestroyed ||
          entry.caption.isDestroyed ||
          entry.result.isDestroyed ||
          !entry.header.parent ||
          !entry.container.parent
        )
          cleanupEntry(entry)
      const pending = collect().filter((candidate) => !entries.has(candidate.id))
      if (pending.length === 0) return
      const root = ctx.renderer.root
      if (!root) return
      for (const [candidate, row] of findRows(root, pending)) attach(candidate, row)
    }

    const disposeSlot = ctx.ui.slot({
      append: "session.composer.top",
      render: (input) => {
        if (sessionID !== input.sessionID) {
          reset()
          sessionID = input.sessionID
          expanded.clear()
        }
        if (!timer) {
          timer = setInterval(scan, 500)
          setTimeout(scan, 0)
        }
        return null
      },
    })

    return () => {
      if (timer) clearInterval(timer)
      timer = undefined
      disposeSlot()
      reset()
    }
  },
})
