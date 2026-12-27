import {
  DEFAULT_FETCH_PROVIDER_CONFIG,
  DEFAULT_SEARCH_PROVIDER_CONFIG,
  LRUCache,
  RotateConfigError,
} from "web-rotate-core"
import { z } from "zod"

const KEY_SEPARATOR_PATTERN = /[\s,;]+/
const TOOL_NAMESPACE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,53}$/

const optionsSchema = z.looseObject({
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
  const merge = <T extends object>(defaults: T, overrides: unknown) => {
    const { providers, ...rest } = (overrides ?? {}) as { providers?: Record<string, { enabled?: boolean }> }
    return {
      ...defaults,
      ...rest,
      providers: Object.fromEntries(
        Object.entries(providers ?? {}).flatMap(([id, { enabled, ...entry }]) =>
          enabled === false ? [] : [[id, entry]],
        ),
      ),
      ...(cache ? { cache } : {}),
    } as T
  }
  const fetchConfig = merge(DEFAULT_FETCH_PROVIDER_CONFIG, fetch)
  const searchConfig = merge(DEFAULT_SEARCH_PROVIDER_CONFIG, search)
  const secrets = new Set<string>()
  for (const config of [fetchConfig, searchConfig]) {
    for (const entry of Object.values(config.providers ?? {})) {
      for (const item of Array.isArray(entry?.keys) ? entry.keys : [entry?.keys]) {
        if (typeof item === "string") {
          for (const token of item.split(KEY_SEPARATOR_PATTERN)) {
            const separator = token.indexOf("::")
            secrets.add(separator < 0 ? token : token.slice(separator + 2))
          }
        } else if (typeof item?.key === "string") secrets.add(item.key.trim())
      }
    }
  }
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
