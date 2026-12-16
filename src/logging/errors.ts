import { STATUS_CODES } from "node:http"
import { isObjectRecord } from "../types/guards"

export type ModelContext = { provider: string; model: string }

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined
}

// SDK errors can carry request headers, credentials and whole responses.
// Only surface known diagnostic fields, never serialize the exception.
function describe(error: unknown): string {
  if (!isObjectRecord(error)) return String(error)

  // OpenAI exposes the error object; Anthropic retains its outer envelope.
  const body = isObjectRecord(error["error"]) ? error["error"] : error
  const detail = isObjectRecord(body["error"]) ? body["error"] : body
  const message = text(detail["message"]) ?? text(error["message"])
    ?? text(error["name"]) ?? "Unknown error"
  const status = error["status"] ?? detail["status"]
  const code = text(detail["code"]) ?? text(error["code"])
  const type = text(detail["type"]) ?? text(error["type"])
  const param = text(detail["param"]) ?? text(error["param"])
  const id = text(error["requestID"]) ?? text(body["request_id"])
    ?? text(error["request_id"])

  const fields: string[] = []
  if (typeof status === "number") {
    fields.push(`HTTP ${status} ${STATUS_CODES[status] ?? ""}`.trim())
  }
  if (type && type !== "error") fields.push(`type: ${type}`)
  if (code && code !== type) fields.push(`code: ${code}`)
  if (param) fields.push(`parameter: ${param}`)
  if (id) fields.push(`request ID: ${id}`)
  return fields.length ? `${message}\n${fields.join("; ")}` : message
}

export function errorMessage(error: unknown, context?: ModelContext): string {
  const lines = [describe(error)]
  if (context) {
    lines.push(`Provider: ${context.provider}; model: ${context.model}`)
  }
  const cause = isObjectRecord(error) ? error["cause"] : undefined
  if (cause instanceof Error) {
    const reason = describe(cause)
    if (reason !== lines[0]) lines.push(`Caused by: ${reason}`)
  }
  if (context && /^(?:\d{3} )?request blocked[.!]?$/im.test(lines[0])) {
    lines.push(
      "Check model access and any provider or network policy restrictions."
    )
  }
  return lines.join("\n")
}
