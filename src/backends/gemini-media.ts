import {
  FileState, type Content, GoogleGenAI, type Part,
} from "@google/genai"
import {
  cachedUpload, cacheUpload, requiredExpiry, uploadKey,
} from "./upload-cache"
import { LARGE_FILE_BYTES } from "./pending-file"

// The SDK resolves endpoint overrides and credentials at construction.
// Keep access to its protected configuration here, next to the Files API.
export class GeminiClient extends GoogleGenAI {
  keyForUpload({ mimeType, bytes }: Media) {
    if (this.vertexai) return
    const key = this.apiClient.getApiKey()
    if (key) return uploadKey([
      "gemini", this.apiClient.getBaseUrl(), key,
    ], mimeType, bytes)
  }
}

// Don't upload (or base64-encode) media discarded by a context reset.
type Media = { bytes: Uint8Array; mimeType: string }
export type GeminiPart = Part | { media: Media }
export type GeminiMessage = { role?: string; parts?: GeminiPart[] }

async function hostedMedia(
  client: GoogleGenAI, key: string, { bytes, mimeType }: Media,
): Promise<Part> {
  const needed = requiredExpiry()
  const name = cachedUpload(key, needed)
  if (name && /^files\/[a-z0-9-]+$/.test(name)) {
    const file = await client.files.get({
      name, config: { httpOptions: { timeout: 5_000 } },
    }).catch(() => undefined)
    if (file?.name === name && file.state === FileState.ACTIVE && file.uri &&
        Date.parse(file.expirationTime ?? "") > needed) {
      return { fileData: { fileUri: file.uri, mimeType } }
    }
  }

  // Blob requires a non-shared buffer. Avoid an extra copy for large videos.
  const data = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : bytes.slice()
  let file = await client.files.upload({
    file: new Blob([data], { type: mimeType }),
  })
  // Videos can take a while to process. Only publish ACTIVE files.
  const deadline = Date.now() + 10 * 60_000
  while (file.name && file.state === FileState.PROCESSING) {
    if (Date.now() >= deadline) {
      throw Error("Timed out waiting for Gemini to process the upload.")
    }
    await Bun.sleep(2_000)
    file = await client.files.get({ name: file.name })
  }
  if (!file.uri || file.state !== FileState.ACTIVE) {
    throw Error(file.error?.message ?? "Gemini could not process the upload.")
  }
  if (file.name) {
    cacheUpload(key, file.name, Date.parse(file.expirationTime ?? ""))
  }
  return { fileData: { fileUri: file.uri, mimeType } }
}

async function prepareMedia(
  client: GeminiClient, media: Media, cache: boolean,
): Promise<Part> {
  const { mimeType, bytes } = media
  const eligible = bytes.byteLength >= LARGE_FILE_BYTES ||
    mimeType.startsWith("audio/") || mimeType.startsWith("video/")
  if (cache && eligible) {
    try {
      const key = client.keyForUpload(media)
      if (key) return await hostedMedia(client, key, media)
    } catch (error) {
      // Some endpoints support inline input but not the Files API.
      // Don't inflate a large video that cannot fit the inline limit.
      const limit = mimeType === "application/pdf" ? 50e6 : 100e6
      if (4 * Math.ceil(bytes.byteLength / 3) >= limit) throw error
    }
  }
  return { inlineData: { mimeType, data: bytes.toBase64() } }
}

export async function prepareGeminiMessages(
  messages: GeminiMessage[], client: GeminiClient, cache: boolean,
): Promise<Content[]> {
  const contents: Content[] = []
  for (const message of messages) {
    const parts: Part[] = []
    for (const part of message.parts ?? []) {
      parts.push("media" in part
        ? await prepareMedia(client, part.media, cache) : part)
    }
    // Keep the prepared references across tool continuations.
    message.parts = parts
    contents.push({ role: message.role, parts })
  }
  return contents
}
