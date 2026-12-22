import { uniq } from "es-toolkit"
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
  return {
    maxOperationMs,
    maxUrlsPerRequest,
    toolNamespace,
    cache,
    fetchConfig,
    searchConfig,
    secrets: uniq(
      [fetchConfig, searchConfig].flatMap((config) =>
        Object.values(config.providers ?? {}).flatMap((entry) =>
          (Array.isArray(entry?.keys) ? entry.keys : [entry?.keys]).flatMap((item) =>
            typeof item === "string"
              ? item
                  .split(KEY_SEPARATOR_PATTERN)
                  .map((token) => (token.includes("::") ? token.slice(token.indexOf("::") + 2) : token))
              : item && typeof item.key === "string"
                ? [item.key.trim()]
                : [],
          ),
        ),
      ),
    )
      .filter((key) => key && key !== "keyless")
      .sort((a, b) => b.length - a.length),
  }
}
