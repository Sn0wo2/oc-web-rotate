import { stripVTControlCharacters } from "node:util"

import { Plugin } from "@opencode/plugin/tui"
import type { BoxRenderable, Renderable, TextNodeRenderable, TextRenderable } from "@opentui/core"
import { isPlainObject, once } from "es-toolkit"

const OPERATION_PATTERN = /^(?:[A-Za-z0-9_-]+_)?(webfetch|websearch)$/

type Entry = { header: Renderable; visible: boolean; container: Renderable; caption: Renderable; result: Renderable }

const isText = (node: Renderable): node is TextRenderable => "getTextChildren" in node

const readText = (node: string | TextNodeRenderable): string =>
  typeof node === "string" ? node : node.children.map(readText).join("")

export default Plugin.define({
  id: "oc-web-rotate",
  setup: (ctx) => {
    const own = new WeakSet<Renderable>()
    const claimed = new WeakSet<Renderable>()
    const expanded = new Set<string>()
    const entries = new Map<string, Entry>()
    let sessionID: string | undefined
    let timer: ReturnType<typeof setInterval> | undefined

    const release = ({ header, visible, caption, result }: Entry, id: string) => {
      entries.delete(id)
      claimed.delete(header)
      if (!header.isDestroyed) header.visible = visible
      if (!caption.isDestroyed) caption.destroyRecursively()
      if (!result.isDestroyed) result.destroyRecursively()
    }

    const scan = () => {
      if (!sessionID) return
      for (const [id, entry] of entries)
        if (
          entry.header.isDestroyed ||
          entry.caption.isDestroyed ||
          entry.result.isDestroyed ||
          !entry.header.parent ||
          !entry.container.parent
        )
          release(entry, id)
      const pending = ctx.data.session.message
        .list(sessionID)
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .flatMap((part) => {
          if (part.type !== "tool" || entries.has(part.id)) return []
          const operation = OPERATION_PATTERN.exec(part.name)?.[1]
          if (!operation) return []
          const { state } = part
          if (state.status !== "completed" && state.status !== "error") return []
          const diagnostics: unknown = state.metadata?.["oc-web-rotate"]
          if (!isPlainObject(diagnostics) || diagnostics.operation !== operation) return []
          const search = operation === "websearch"
          const namespaced = part.name !== operation
          const value = search ? state.input.query : state.input.url
          const plain = typeof value === "string" ? stripVTControlCharacters(value) : ""
          const needle = search && plain ? `"${plain}"` : plain
          const display =
            !search && Array.isArray(value)
              ? value
                  .map((item) =>
                    stripVTControlCharacters(typeof item === "string" ? item : (JSON.stringify(item) ?? "")),
                  )
                  .join(", ")
              : needle
          const provider =
            typeof diagnostics.provider === "string" ? stripVTControlCharacters(diagnostics.provider) : ""
          return [
            {
              id: part.id,
              label: namespaced ? part.name : search ? "Web Sear" : "WebFetch",
              needle: namespaced ? plain : needle,
              icon: search ? "◈" : "%",
              fg: state.status === "error" ? ctx.theme.text.feedback.error.base : ctx.theme.text.base,
              title: `${search ? "WebSearch" : "WebFetch"} via web-rotate-core${provider && ` (${provider})`}${display && ` ${display}`}`,
              details: typeof diagnostics.details === "string" ? stripVTControlCharacters(diagnostics.details) : "",
              output: once(() =>
                stripVTControlCharacters(
                  state.content
                    ?.map((item) =>
                      item.type === "text"
                        ? item.text
                        : item.name || (item.uri.startsWith("data:") ? `Attachment (${item.mime})` : item.uri),
                    )
                    .filter(Boolean)
                    .join("\n\n") ?? (state.status === "error" ? state.error.message : ""),
                ),
              ),
            },
          ]
        })
        .toSorted((a, b) => Number(!a.needle) - Number(!b.needle))

      const visit = (node: Renderable) => {
        if (!pending.length || node.isDestroyed || own.has(node)) return
        if (!isText(node)) {
          for (const child of node.getChildren()) visit(child)
          return
        }
        const header = node.parent
        if (!header?.parent || claimed.has(header)) return
        const children = node.getTextChildren() as TextNodeRenderable[]
        const text = children.length ? children.map(readText).join("") : node.chunks.map((chunk) => chunk.text).join("")
        const candidate = pending.find(({ label, needle }) => text.includes(label) && text.includes(needle))
        if (!candidate) return
        pending.splice(pending.indexOf(candidate), 1)
        const container = header.parent
        const Box = container.constructor as typeof BoxRenderable
        const Text = node.constructor as typeof TextRenderable
        const caption = new Box(node.ctx, { flexDirection: "row" })
        const title = new Text(node.ctx, { flexGrow: 1, fg: candidate.fg, wrapMode: "word" })
        const result = new Box(node.ctx, { paddingLeft: 2 })
        const output = new Text(node.ctx, { fg: ctx.theme.text.base, wrapMode: "word" })
        const sync = (open: boolean) => {
          title.content = `${candidate.title} ${open ? "▾" : "▸"}`
          result.visible = open
          output.content = open ? candidate.output() : ""
        }
        sync(expanded.has(candidate.id))
        caption.add(new Text(node.ctx, { width: 2, flexShrink: 0, fg: ctx.theme.text.muted, content: candidate.icon }))
        caption.add(title)
        if (candidate.details)
          result.add(
            new Text(node.ctx, {
              fg: ctx.theme.text.muted,
              wrapMode: "word",
              marginBottom: 1,
              content: candidate.details,
            }),
          )
        result.add(output)
        caption.onMouseUp = (event) => {
          if (event.button !== 0 || ctx.renderer.getSelection()?.getSelectedText()) return
          event.stopPropagation()
          if (header.isDestroyed || result.isDestroyed) return
          const open = !expanded.delete(candidate.id)
          if (open) expanded.add(candidate.id)
          sync(open)
        }
        own.add(caption)
        own.add(result)
        claimed.add(header)
        entries.set(candidate.id, { header, visible: header.visible, container, caption, result })
        container.insertBefore(caption, header)
        container.add(result)
        header.visible = false
      }
      visit(ctx.renderer.root)
    }

    const disposeSlot = ctx.ui.slot({
      append: "session.composer.top",
      render: (input) => {
        if (sessionID !== input.sessionID) {
          entries.forEach(release)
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
      clearInterval(timer)
      disposeSlot()
      entries.forEach(release)
    }
  },
})
