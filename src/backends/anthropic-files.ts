import { type Anthropic, toFile } from "@anthropic-ai/sdk"
import {
  cachedUpload, cacheUpload, requiredExpiry, uploadKey,
} from "./upload-cache"
import { type PendingFile } from "./pending-file"

export async function anthropicFile(
  client: Anthropic, part: PendingFile, customHeaders: string | undefined,
): Promise<string | undefined> {
  if (!client.apiKey && !client.authToken) return
  const key = uploadKey([
    "anthropic", client.baseURL, client.apiKey, client.authToken, customHeaders,
  ], part.mime, part.bytes)
  const needed = requiredExpiry()
  const id = cachedUpload(key, needed)
  const options = { maxRetries: 0, timeout: 5_000 }
  if (id && /^[\w-]+$/.test(id)) {
    const file = await client.files.retrieveMetadata(id, {}, options)
      .catch(() => undefined)
    if (file?.id === id && Date.parse(file.expires_at ?? "") > needed) {
      return id
    }
  }

  try {
    const file = await client.files.upload({
      file: await toFile(part.bytes, part.filename, { type: part.mime }),
      expires_in_seconds: 3_600,
    }, { maxRetries: 0 })
    const expires = Date.parse(file.expires_at ?? "")
    if (expires > needed && cacheUpload(key, file.id, expires)) {
      return file.id
    }
    // Without a confirmed expiry an upload could persist indefinitely.
    await client.files.delete(file.id, {}, options)
  } catch {
    // The Files API is unavailable on some accounts. Use inline input.
  }
}
