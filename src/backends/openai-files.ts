import { type OpenAI, toFile } from "openai"
import {
  cachedUpload, cacheUpload, requiredExpiry, uploadKey,
} from "./upload-cache"

type Upload = { mime: string; filename: string; bytes: Uint8Array }

// Responses and Chat share the public Files API. Only Astra's mandatory
// uploads may be used without caching; their caller handles cleanup.
export async function openAIFile(
  client: OpenAI,
  part: Upload,
  persistent: boolean,
  cache: boolean,
) {
  const turnSeconds = persistent ? 24 * 3_600 : 0
  const seconds = turnSeconds + 3_600
  const key = cache && client.apiKey ? uploadKey([
    "openai", client.baseURL, client.organization, client.project,
    // The SDK allows these headers to override auth, project and organization.
    client.apiKey, process.env["OPENAI_CUSTOM_HEADERS"], String(seconds),
  ], part.mime, part.bytes) : undefined
  const needed = requiredExpiry(turnSeconds * 1000)
  if (key) {
    const id = cachedUpload(key, needed)
    if (id && /^[\w-]+$/.test(id)) {
      const file = await client.files.retrieve(id, {
        maxRetries: 0, timeout: 5_000,
      }).catch(() => undefined)
      if (file?.id === id && file.status !== "error" &&
          (file.expires_at ?? 0) * 1000 > needed) {
        return { id, shared: true }
      }
    }
  }

  const file = await client.files.create({
    file: await toFile(part.bytes, part.filename, { type: part.mime }),
    purpose: part.mime.startsWith("image/") ? "vision" : "user_data",
    expires_after: { anchor: "created_at", seconds },
  })
  const expires = (file.expires_at ?? 0) * 1000
  const shared = !!key && file.status !== "error" && expires > needed &&
    cacheUpload(key, file.id, expires)
  return { id: file.id, shared }
}

// Optional uploads should not break otherwise valid inline input, e.g.
// with a restricted API key or an endpoint without Files API support.
export async function optionalOpenAIFile(
  client: OpenAI,
  part: Upload,
  persistent = false,
): Promise<string | undefined> {
  if (!client.apiKey) return
  try {
    const file = await openAIFile(client, part, persistent, true)
    if (file.shared) return file.id
    await client.files.delete(file.id, { maxRetries: 0, timeout: 5_000 })
  } catch {
    // Fall back to the original representation.
  }
}
