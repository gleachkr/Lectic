import { type MessageAttachmentPart } from "../types/attachment"
import { attachmentBytes } from "./common"

// Keep small attachments inline: a separate Files API request can cost
// more than including them in the prompt.
export const LARGE_FILE_BYTES = 1024 ** 2

// Shared document/image formats. Audio and video require provider-specific
// limits and filenames, and Gemini accepts additional image formats.
const filenames = {
  "application/pdf": "document.pdf",
  "text/plain": "document.txt",
  "image/gif": "image.gif",
  "image/jpeg": "image.jpeg",
  "image/webp": "image.webp",
  "image/png": "image.png",
}

type FileMime = keyof typeof filenames

export type PendingFile = {
  type: "pending_file"
  mime: FileMime
  bytes: Uint8Array
  title: string
  filename: string
}

export function isFileMime(mime: string): mime is FileMime {
  return Object.hasOwn(filenames, mime)
}

// Select pages before deciding whether to upload, hashing or encoding.
// Never send the local path or title as the upload filename.
export async function pendingFile(
  part: MessageAttachmentPart, mime: FileMime,
): Promise<PendingFile> {
  return {
    type: "pending_file", mime, title: part.title, filename: filenames[mime],
    bytes: await attachmentBytes(part),
  }
}

// Only resolve files after context resets have discarded old messages.
// Replace pending parts so tool continuations don't repeat lookups.
export async function prepareFiles<T extends { type: string }>(
  message: { role: "user"; content: string | (T | PendingFile)[] },
  resolve: (file: PendingFile) => Promise<T>,
): Promise<{ role: "user"; content: string | T[] }> {
  const { content } = message
  if (typeof content === "string") return { ...message, content }
  const parts: T[] = []
  for (const part of content) {
    parts.push(isPendingFile(part) ? await resolve(part) : part)
  }
  message.content = parts
  return { ...message, content: parts }
}

function isPendingFile(part: { type: string }): part is PendingFile {
  return part.type === "pending_file"
}
