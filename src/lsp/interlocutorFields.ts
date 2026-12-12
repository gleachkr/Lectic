export const INTERLOCUTOR_KEYS = [
  "name",
  "prompt",
  "provider",
  "model",
  "account",
  "temperature",
  "max_tokens",
  "max_tool_use",
  "thinking_effort",
  "thinking_budget",
  "verbosity",
  "service_tier",
  "tools",
  "nocache",
  "upload_cache",
  "hooks",
  "sandbox",
  "env",
  "output_schema",
] as const

export type InterlocutorKey = typeof INTERLOCUTOR_KEYS[number]

export const INTERLOCUTOR_KEY_SET = new Set<string>(INTERLOCUTOR_KEYS)
