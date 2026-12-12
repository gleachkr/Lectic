import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Content } from "@google/genai"
import { PDFDocument } from "pdf-lib"
import { parseLectic } from "../parsing/parse"
import { LLMProvider } from "../types/provider"
import { AnthropicBackend } from "./anthropic"
import { ChatCompletionsBackend } from "./chat-completions"
import { GeminiBackend } from "./gemini"
import { GeminiClient } from "./gemini-media"
import { cacheUpload, cachedUpload, requiredExpiry } from "./upload-cache"
import { OpenAIBackend } from "./openai"

const prior = process.env["LECTIC_CACHE"]
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lectic-uploads-"))
  process.env["LECTIC_CACHE"] = root
})
afterEach(() => {
  if (prior === undefined) delete process.env["LECTIC_CACHE"]
  else process.env["LECTIC_CACHE"] = prior
  rmSync(root, { recursive: true, force: true })
})

const video = "[Video](data:video/mp4;base64,AAAAFGZ0eXBpc29t)"
const key = "secret-test-key"

async function run(
  backend: OpenAIBackend | ChatCompletionsBackend | GeminiBackend | AnthropicBackend,
  body = video, options = "",
) {
  const doc = await parseLectic(`---
interlocutor:
  name: Assistant
  prompt: Help.
  ${options}
---
${body}
`, [])
  for await (const _chunk of backend.evaluate(doc)) { /* drain */ }
}

function attachment(ext: string, size = 1024 ** 2) {
  const path = join(root, `sample.${ext}`)
  writeFileSync(path, "a".repeat(size))
  return `[Sample](${path})`
}

function openai({ allowUploads = true, expirySeconds = 0 } = {}) {
  const purposes: FormDataEntryValue[] = []
  const uploads: number[] = []
  const checks: string[] = []
  const deletes: string[] = []
  const inputs: string[] = []
  const files = new Map<string, number>()
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/files") {
        if (!allowUploads) return Response.json({}, { status: 403 })
        const form = await req.formData()
        const seconds = Number(form.get("expires_after[seconds]"))
        purposes.push(form.get("purpose") ?? "")
        uploads.push(seconds)
        const id = `file-${uploads.length}`
        const expires_at = Math.floor(Date.now() / 1000) + (expirySeconds || seconds)
        files.set(id, expires_at)
        return Response.json({ id, expires_at })
      }
      if (path.startsWith("/files/")) {
        const id = path.slice(7)
        if (req.method === "DELETE") {
          deletes.push(id)
          return Response.json({ deleted: files.delete(id) })
        }
        checks.push(id)
        if (!files.has(id)) return Response.json({}, { status: 404 })
        return Response.json({ id, expires_at: files.get(id) })
      }
      if (path === "/chat/completions") {
        inputs.push(await req.text())
        const chunk = { id: "chat-1", choices: [{
          index: 0, delta: { role: "assistant", content: "OK" },
          finish_reason: "stop",
        }] }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      }
      if (path !== "/responses") return new Response(null, { status: 400 })
      inputs.push(await req.text())
      const events = [
        { type: "response.created", response: { output: [] } },
        { type: "response.completed", response: {
          status: "completed", output: [],
        } },
      ]
      return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`)
        .join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })
  const backend = (apiKeyValue = key) => new OpenAIBackend({
    provider: LLMProvider.OpenAI, defaultModel: "gpt-6.3-astra",
    url: server.url.href, apiKeyEnv: "OPENAI_API_KEY", apiKeyValue,
  })
  const chat = (provider: LLMProvider.OpenRouter | LLMProvider.Ollama) =>
    new ChatCompletionsBackend({
      provider, defaultModel: "test-model", url: server.url.href,
      apiKeyEnv: "TEST_API_KEY", apiKeyValue: key,
    })
  return { backend, chat, purposes, uploads, checks, deletes, files, inputs,
    [Symbol.dispose]() { void server.stop(true) } }
}

test("Astra matches uploads by content and account", async () => {
  using api = openai()
  const path = join(root, "video.mp4")
  writeFileSync(path, "a private video")
  await run(api.backend(), `[First](${path})`)
  await run(api.backend(), `[Renamed](${path})`)
  expect(api.checks).toEqual(["file-1"])
  expect(api.inputs[1]).toContain('"file_id":"file-1"')
  expect(api.uploads).toEqual([3600])
  const db = readFileSync(join(root, "uploads", "files.sqlite"))
  for (const secret of [key, path, "a private video"]) {
    expect(db.includes(secret)).toBeFalse()
  }
  writeFileSync(path, "changed")
  await run(api.backend(), `[First](${path})`)
  await run(api.backend("other-account"), `[First](${path})`)
  expect(api.uploads).toHaveLength(3)
  expect(api.deletes).toEqual([])
  await run(api.backend(), `[First](${path})`, "upload_cache: false")
  expect(api.deletes).toEqual(["file-4"])
  expect(api.checks).toEqual(["file-1"])
})

test("custom OpenAI project headers isolate file IDs", async () => {
  using api = openai()
  const priorHeaders = process.env["OPENAI_CUSTOM_HEADERS"]
  try {
    for (const project of ["a", "b", "a"]) {
      process.env["OPENAI_CUSTOM_HEADERS"] = `OpenAI-Project: ${project}`
      await run(api.backend())
    }
  } finally {
    if (priorHeaders === undefined) delete process.env["OPENAI_CUSTOM_HEADERS"]
    else process.env["OPENAI_CUSTOM_HEADERS"] = priorHeaders
  }
  expect(api.uploads).toHaveLength(2)
  expect(api.checks).toEqual(["file-1"])
})

test("Astra replaces missing or short-lived files", async () => {
  using api = openai()
  await run(api.backend())
  api.files.clear()
  await run(api.backend())
  expect(api.inputs[1]).toContain('"file_id":"file-2"')
  const persistent = "upload_cache: true\n  thinking_effort: persistent"
  await run(api.backend(), video, persistent)
  await run(api.backend(), video, persistent)
  api.files.set("file-3", Math.floor(Date.now() / 1000) + 23 * 3600)
  await run(api.backend(), video, persistent)
  expect(api.uploads).toEqual([3600, 3600, 90000, 90000])
  expect(api.checks).toEqual(["file-1", "file-3", "file-3"])
  expect(api.deletes).toEqual([])
})

test("a new short-lived upload cannot back a persistent document", async () => {
  using api = openai({ expirySeconds: 3600 })
  await run(api.backend(), attachment("pdf"), "thinking_effort: persistent")
  expect(api.uploads).toEqual([90000])
  expect(api.deletes).toEqual(["file-1"])
  expect(api.inputs[0]).toContain('"file_data"')
})

test("skip near-expiry entries before contacting the provider", () => {
  expect(cacheUpload("video", "file-1", Date.now() + 60_000)).toBeTrue()
  expect(cachedUpload("video", requiredExpiry())).toBeUndefined()
  expect(cacheUpload("video", "file-2", NaN)).toBeFalse()
})

test("an unavailable cache preserves OpenAI cleanup", async () => {
  using api = openai()
  writeFileSync(join(root, "uploads"), "not a directory")
  await run(api.backend())
  expect(api.deletes).toEqual(["file-1"])
})

test("Gemini uses active files only when caching is on", async () => {
  const requests: Content[][] = []
  const uploads: string[] = []
  let checks = 0
  const file = {
    name: "files/demo", uri: "https://example.org/files/demo",
    state: "ACTIVE",
    expirationTime: new Date(Date.now() + 3_600_000).toISOString(),
  }
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.endsWith("/upload/v1beta/files")) {
        return new Response(null, { headers: {
          "x-goog-upload-url": `${url.origin}/upload-bytes`,
        } })
      }
      if (url.pathname.startsWith("/upload-bytes")) {
        uploads.push(Buffer.from(await req.arrayBuffer()).toString("base64"))
        return Response.json({ file: { ...file, state: "ACTIVE" } }, {
          headers: { "x-goog-upload-status": "final" },
        })
      }
      if (url.pathname.endsWith("/files/demo")) {
        checks++
        return Response.json(file)
      }
      if (!url.pathname.endsWith(":streamGenerateContent")) {
        return new Response(null, { status: 400 })
      }
      const body = await req.json() as { contents: Content[] }
      requests.push(body.contents)
      return new Response('data: {"candidates":[]}\n\n', {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  function backend(baseUrl = server.url.href) {
    const backend = new GeminiBackend(key)
    backend.client = new GeminiClient({
      apiKey: key, httpOptions: { baseUrl },
    })
    return backend
  }
  await run(backend(), video, "upload_cache: false")
  expect(requests[0][0].parts?.[1]?.inlineData?.data).toBe("AAAAFGZ0eXBpc29t")
  expect(uploads).toEqual([])
  await run(backend())
  await run(backend())
  expect(uploads).toEqual(["AAAAFGZ0eXBpc29t"])
  expect(checks).toBe(1)
  expect(requests[2][0].parts?.[1]).toEqual({
    fileData: { mimeType: "video/mp4", fileUri: file.uri },
  })
  await run(backend(`${server.url.href}other/`))
  expect(checks).toBe(1)
  expect(uploads).toHaveLength(2)
  file.state = "FAILED"
  await run(backend())
  expect(uploads).toHaveLength(3)
  file.state = "ACTIVE"
  const links = [attachment("txt"), attachment("pdf"), attachment("png"),
    attachment("jpg", 100)].join("\n")
  await run(backend(), links)
  await run(backend(), links)
  expect(uploads).toHaveLength(6)
  expect(requests.at(-1)?.[0].parts?.slice(1).map(part =>
    part.fileData?.mimeType)).toEqual([
    "text/plain", "application/pdf", "image/png", undefined,
  ])
})

test("Responses uses IDs for large files, inline below 1 MiB or opted out", async () => {
  using api = openai()
  const links = [attachment("pdf"), attachment("txt"), attachment("png"),
    attachment("wav"), attachment("jpg", 1024 ** 2 - 1)].join("\n")
  await run(api.backend(), links)
  await run(api.backend(), links)
  expect(api.purposes).toEqual(["user_data", "user_data", "vision", "user_data"])
  expect(api.checks).toHaveLength(4)
  const parts = JSON.parse(api.inputs[1]).input[0].content
  expect(parts.slice(1, 5)).toEqual([
    { type: "input_file", file_id: "file-1" },
    { type: "input_file", file_id: "file-2" },
    { type: "input_image", file_id: "file-3", detail: "auto" },
    { type: "input_audio", file_id: "file-4" },
  ])
  expect(parts[5].image_url.startsWith("data:image/jpeg;")).toBeTrue()
  await run(api.backend(), links, "upload_cache: false")
  expect(api.inputs[2].includes("file_id")).toBeFalse()
  expect(api.uploads).toHaveLength(4)
})

test("Only OpenAI reuses PDF IDs; OpenRouter and Ollama inline PDFs", async () => {
  using api = openai()
  const pdf = attachment("pdf")
  await run(api.backend(), pdf)
  await run(api.backend(), pdf, "model: gpt-5.4")
  await run(api.chat(LLMProvider.OpenRouter), pdf)
  await run(api.chat(LLMProvider.Ollama), pdf)
  await run(api.backend(), pdf, "upload_cache: false")
  expect(api.uploads).toEqual([3600])
  expect(api.checks).toEqual(["file-1"])
  expect(api.inputs[0]).toContain('"file_id":"file-1"')
  expect(api.inputs[1]).toContain('"file_id":"file-1"')
  expect(api.inputs.slice(2).every(s => s.includes('"file_data"'))).toBeTrue()
})

test("Anthropic reuses expiring files independently of prompt caching", async () => {
  const uploads: FormData[] = []
  const checks: string[] = []
  const requests: string[] = []
  const expires_at = new Date(Date.now() + 3_600_000).toISOString()
  function backend() {
    const backend = new AnthropicBackend(key)
    backend.client = backend.client.withOptions({
      baseURL: "https://test.invalid", maxRetries: 0,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname
        if (path === "/v1/files" && init?.body instanceof FormData) {
          uploads.push(init.body)
          return Response.json({ id: `file_${uploads.length}`, expires_at })
        }
        if (path.startsWith("/v1/files/")) {
          const id = path.split("/").pop()!
          checks.push(id)
          return Response.json({ id, expires_at })
        }
        if (path !== "/v1/messages") throw Error(`Unexpected path ${path}`)
        requests.push(String(init?.body))
        const events = [
          { type: "message_start", message: { id: "msg_1", type: "message",
            role: "assistant", content: [], usage: { input_tokens: 1 } } },
          { type: "message_delta", delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 } },
          { type: "message_stop" },
        ]
        return new Response(events.map(event =>
          `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } })
      },
    })
    return backend
  }
  const links = [attachment("txt"), attachment("png"), attachment("pdf")].join("\n")
  await run(backend(), links, "nocache: true")
  await run(backend(), links)
  expect(uploads.map(form => form.get("expires_in_seconds"))).toEqual([
    "3600", "3600", "3600",
  ])
  expect(checks).toEqual(["file_1", "file_2", "file_3"])
  expect(JSON.parse(requests[1]).messages[0].content.slice(1)).toEqual([
    { type: "document", title: "Sample", source: { type: "file", file_id: "file_1" } },
    { type: "image", source: { type: "file", file_id: "file_2" } },
    { type: "document", title: "Sample", source: { type: "file", file_id: "file_3" },
      cache_control: { type: "ephemeral" } },
  ])
  await run(backend(), links, "upload_cache: false")
  expect(requests[2].includes('"file_id"')).toBeFalse()
  expect(uploads).toHaveLength(3)
  expect(checks).toHaveLength(3)

  const priorHeaders = process.env["ANTHROPIC_CUSTOM_HEADERS"]
  let otherWorkspace: AnthropicBackend
  try {
    process.env["ANTHROPIC_CUSTOM_HEADERS"] = "anthropic-workspace-id: other"
    otherWorkspace = backend()
  } finally {
    if (priorHeaders === undefined) delete process.env["ANTHROPIC_CUSTOM_HEADERS"]
    else process.env["ANTHROPIC_CUSTOM_HEADERS"] = priorHeaders
  }
  await run(otherWorkspace, attachment("pdf"))
  expect(uploads).toHaveLength(4)
  expect(checks).toHaveLength(3)
})

test("selected PDF pages determine upload content and size", async () => {
  using api = openai()
  const pdf = await PDFDocument.create()
  pdf.addPage()
  const page = pdf.addPage()
  const stream = pdf.context.stream(" ".repeat(1024 ** 2))
  page.node.addContentStream(pdf.context.register(stream))
  const path = join(root, "pages.pdf")
  writeFileSync(path, await pdf.save())
  const link = (page: number) => `[Page](file://${path}#page=${page})`
  await run(api.backend(), link(1))
  expect(api.uploads).toHaveLength(0)
  await run(api.backend(), link(2))
  await run(api.backend(), link(2))
  expect(api.uploads).toHaveLength(1)
  expect(api.checks).toEqual(["file-1"])
})

test("restricted OpenAI keys can still use inline inputs", async () => {
  using api = openai({ allowUploads: false })
  await run(api.backend(), `${attachment("pdf")}\n${attachment("wav")}`)
  const parts = JSON.parse(api.inputs[0]).input[0].content
  expect(parts[1].file_data.startsWith("data:application/pdf;")).toBeTrue()
  expect(parts[2].audio_url.startsWith("data:audio/wav;")).toBeTrue()
})
