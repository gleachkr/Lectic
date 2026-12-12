import { LARGE_FILE_BYTES, type PendingFile } from "./pending-file"
import { type OpenAI } from "openai"
import { type MessageAttachmentPart } from "../types/attachment"

// A pending upload stays in memory until the message actually reaches a
// request. A reset can discard parsed history without uploading its media.
export type MediaUpload = {
  type: "media_upload"
  mime: string
  filename: string
  bytes: Uint8Array
} & (
  | { kind: "audio"; canInline: boolean }
  | { kind: "video"; canInline: false }
)

export type ResponsesUserPart =
  OpenAI.Responses.ResponseUserInputContent | MediaUpload | PendingFile

export type ResponsesInputItem = OpenAI.Responses.ResponseInputItem | {
  type: "user_message_with_uploads"
  content: ResponsesUserPart[]
}

export function responsesUserMessage(
  content: ResponsesUserPart[],
): ResponsesInputItem {
  if (content.every((part) => part.type !== "media_upload" &&
      part.type !== "pending_file")) {
    return { role: "user", content }
  }
  return { type: "user_message_with_uploads", content }
}

const MIB = 1024 ** 2
const audioFormats = new Map<string, readonly [string, string]>([
  ["audio/mp3", ["audio/mpeg", "mp3"]],
  ["audio/mpeg", ["audio/mpeg", "mp3"]],
  ["audio/wav", ["audio/wav", "wav"]],
  ["audio/wave", ["audio/wav", "wav"]],
  ["audio/x-wav", ["audio/wav", "wav"]],
  ["audio/mp4", ["audio/mp4", "m4a"]],
  ["audio/m4a", ["audio/mp4", "m4a"]],
  ["audio/x-m4a", ["audio/mp4", "m4a"]],
  ["audio/webm", ["audio/webm", "webm"]],
  ["audio/ogg", ["audio/ogg", "ogg"]],
])
const videoExtensions = new Map<string, string>([
  ["video/quicktime", "mov"],
  ["video/x-m4v", "m4v"],
  ["video/x-msvideo", "avi"],
  ["video/x-matroska", "mkv"],
  ["video/x-ms-wmv", "wmv"],
  ["video/x-flv", "flv"],
])

export function astraMediaPart(
  part: MessageAttachmentPart,
): ResponsesUserPart | null {
  const mime = part.mimetype?.split(";", 1)[0].trim().toLowerCase() ?? ""
  const { bytes } = part
  // Look up only known container formats. Raw PCM needs a sample rate, which
  // isn't available from an ordinary attachment.
  const audio = audioFormats.get(mime)
  if (audio) {
    const [mediaType, extension] = audio
    const prefix = `data:${mediaType};base64,`
    const canInline = prefix.length + 4 * Math.ceil(bytes.byteLength / 3)
      <= 50 * MIB
    if (canInline && bytes.byteLength < LARGE_FILE_BYTES) {
      return {
        type: "input_audio",
        audio_url: prefix + bytes.toBase64(),
      }
    }
    if (bytes.byteLength > 100 * MIB) {
      return {
        type: "input_text",
        text: "<error>Astra audio attachments cannot exceed 100 MiB.</error>",
      }
    }
    return {
      type: "media_upload", kind: "audio", bytes, mime: mediaType,
      filename: `audio.${extension}`, canInline,
    }
  }
  if (mime.startsWith("video/")) {
    const subtype = mime.slice("video/".length)
    const extension = videoExtensions.get(mime) ??
      (/^[a-z0-9]+$/.test(subtype) ? subtype : "video")
    return {
      type: "media_upload", kind: "video", bytes, mime,
      filename: `video.${extension}`, canInline: false,
    }
  }
  return null
}
