import { isPlainObject } from "es-toolkit"
import {
	DEFAULT_FETCH_PROVIDER_CONFIG,
	DEFAULT_SEARCH_PROVIDER_CONFIG,
	LRUCache,
	RotateConfigError,
} from "web-rotate-core"
import { z } from "zod"

const KEY_TOKEN = /(?:[^\s,;{}]+::)?\{keyring:[^{}]*\}(?=$|[\s,;])|[^\s,;]+/g
const TOOL_NAMESPACE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,53}$/

const providerConfig = z.looseObject({ providers: z.record(z.string(), z.unknown()).optional() }).nullish()
const optionsSchema = z.object({
	fetch: providerConfig,
	search: providerConfig,
	maxOperationMs: z.coerce.number().int().min(1000).max(2_147_483_647).default(100_000),
	maxUrlsPerRequest: z.coerce.number().int().min(1).default(20),
	toolNamespace: z
		.string()
		.regex(TOOL_NAMESPACE_PATTERN, "must be 1-54 characters: a letter followed by letters, digits, '_' or '-'")
		.optional(),
	cache: z
		.union([z.literal(false), z.object({ enabled: z.boolean(), cap: z.coerce.number().int().min(0) }).partial()])
		.default({})
		.transform((value) =>
			value === false || value.enabled === false || value.cap === 0
				? undefined
				: new LRUCache<string, NonNullable<unknown>>({ max: value.cap ?? 256 }),
		),
})

export const parseOptions = (options: unknown) => {
	const parsed = optionsSchema.safeParse(options ?? {})
	if (!parsed.success)
		throw new RotateConfigError(
			parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
		)
	const { maxOperationMs, maxUrlsPerRequest, toolNamespace, cache, fetch, search } = parsed.data
	const secrets = new Set<string>()
	const merge = <T extends object>(defaults: T, overrides: z.output<typeof providerConfig>) => {
		const { providers, ...rest } = overrides ?? {}
		const active = new Map<string, unknown>()
		for (const [id, slot] of Object.entries(providers ?? {})) {
			let keys: unknown
			if (typeof slot === "string" || typeof slot === "function") {
				active.set(id, slot)
				if (typeof slot === "function") continue
				keys = slot
			} else {
				if (!isPlainObject(slot)) throw new RotateConfigError(`Invalid provider configuration for ${id}`)
				const { enabled, ...entry } = slot
				if (enabled === false) continue
				active.set(id, entry)
				keys = entry.keys
			}
			const items: unknown[] = Array.isArray(keys) ? keys : [keys]
			for (const item of items) {
				if (typeof item === "string") {
					for (const token of item.match(KEY_TOKEN) ?? []) {
						const separator = token.startsWith("{keyring:") ? -1 : token.indexOf("::")
						secrets.add(separator > 0 ? token.slice(separator + 2) : token)
					}
				} else if (isPlainObject(item) && typeof item.key === "string") secrets.add(item.key.trim())
			}
		}
		return { ...defaults, ...rest, providers: Object.fromEntries(active), ...(cache ? { cache } : {}) }
	}
	const fetchConfig = merge(DEFAULT_FETCH_PROVIDER_CONFIG, fetch)
	const searchConfig = merge(DEFAULT_SEARCH_PROVIDER_CONFIG, search)
	secrets.delete("")
	secrets.delete("keyless")
	return {
		maxOperationMs,
		maxUrlsPerRequest,
		toolNamespace,
		cache,
		fetchConfig,
		searchConfig,
		secrets: [...secrets].sort((a, b) => b.length - a.length),
	}
}
