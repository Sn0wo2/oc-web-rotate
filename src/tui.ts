import { stripVTControlCharacters } from "node:util"

import { Plugin } from "@opencode/plugin/tui"
import { isPlainObject } from "es-toolkit"

export default Plugin.define({
	id: "oc-web-rotate",
	setup(ctx) {
		const { dialog, router } = ctx.ui
		const run = async () => {
			const route = router.current()
			if (route.type !== "session") return
			const { sessionID } = route
			const messages = ctx.data.session.message
			await messages.sync(sessionID)
			const current = router.current()
			if (current.type !== "session" || current.sessionID !== sessionID) return
			const options = messages
				.list(sessionID)
				.flatMap((message) => {
					if (message.type !== "assistant") return []
					return message.content.flatMap((part) => {
						if (part.type !== "tool") return []
						const { state } = part
						if (state.status !== "completed" && state.status !== "error") return []
						const info: unknown = state.metadata?.["oc-web-rotate"]
						if (!isPlainObject(info) || typeof info.details !== "string") return []
						const search = info.operation === "websearch"
						if (!search && info.operation !== "webfetch") return []
						const input: unknown = search ? state.input.query : state.input.url
						const subject = Array.isArray(input)
							? input.filter((item) => typeof item === "string").join(", ")
							: typeof input === "string"
								? input
								: ""
						const title = stripVTControlCharacters(`${part.name} ${subject}`).replaceAll(/\s+/g, " ").trim()
						return [
							{
								title,
								description:
									typeof info.summary === "string"
										? stripVTControlCharacters(info.summary)
										: state.status,
								value: { title, details: info.details, state },
							},
						]
					})
				})
				.reverse()
			const title = "Web rotation"
			if (!options.length) return dialog.alert({ title, message: "No completed web requests in this session." })
			const selected = await dialog.select({ title, options })
			if (!selected) return
			const { state, details } = selected
			const output = state.content
				?.map((item) =>
					item.type === "text"
						? item.text
						: item.name || (item.uri.startsWith("data:") ? `Attachment (${item.mime})` : item.uri),
				)
				.filter(Boolean)
				.join("\n\n")
			const result = output || (state.status === "error" ? state.error.message : "")
			await dialog.alert({
				title: selected.title,
				message: stripVTControlCharacters([details, result].filter(Boolean).join("\n\n")),
			})
		}
		ctx.keymap.layer(() => ({
			commands: [
				{
					id: "oc-web-rotate.history",
					title: "Show web rotation details",
					palette: true,
					slash: { name: "webrotate" },
					enabled: () => router.current().type === "session",
					run,
				},
			],
		}))
	},
})
