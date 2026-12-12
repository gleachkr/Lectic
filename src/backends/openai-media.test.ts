import { describe, expect, test } from "bun:test"
import OpenAI from "openai"
import { astraMediaPart } from "./openai-media"
import { OpenAIResponsesBackend } from "./openai-responses"
import { parseLectic } from "../parsing/parse"
import { type Lectic } from "../types/lectic"
import { MessageAttachmentPart } from "../types/attachment"
import { AssistantMessage } from "../types/message"
import { serializeInlineAttachment } from "../types/inlineAttachment"
import { LLMProvider } from "../types/provider"

const audio = "[Audio](data:audio/mp3;base64,SUQzBA==)"
const video = "[Video](data:video/mp4;base64,AAAAFGZ0eXBpc29t)"
const hostedTool = { type: "video_read", execution: "server" } as const
const videoRef = {
  type: "input_video_reference", execution: "server", file_id: "file-video",
} as const

function fixture(
  { provider = LLMProvider.OpenAIResponses, followUp = false, fail = false,
    deadlineExpired = false } = {},
) {
  const requests: OpenAI.Responses.ResponseCreateParams[] = []
  const uploads: FormData[] = []
  const deleted: string[] = []
  const readCall = { type: "video_metadata_call", execution: "server",
    id: "vmc_1", call_id: "video_call", file_id: "file-video" } as const
  const toolCall = {
    type: "function_call", name: "unknown", call_id: "call_1", arguments: "{}",
  }
  const timingItems = [
    { type: "reasoning_deadline", id: "rd_1", deadline: "2026-12-12T22:00:00Z",
      reason: "activated" },
    { type: "current_time_reminder", id: "ctr_1", current_time: "2026-12-11T22:00:00Z" },
    { type: "clock_call", id: "cc_1", call_id: "clock_1" },
    { type: "clock_call_output", id: "cco_1", call_id: "clock_1", output: "2026-12-11T22:00:00Z" },
  ]
  const mock = new OpenAI({
    apiKey: "test-key",
    baseURL: "https://test.invalid/v1",
    maxRetries: 0,
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === "/v1/files" && init?.body instanceof FormData) {
        uploads.push(init.body)
        return Response.json({ id: "file-video" })
      }
      if (path.startsWith("/v1/files/") && init?.method === "DELETE") {
        deleted.push(path.split("/").pop() ?? "")
        return Response.json({ deleted: true })
      }
      if (path !== "/v1/responses" || typeof init?.body !== "string") {
        throw new Error(`Unexpected request to ${path}`)
      }
      requests.push(JSON.parse(init.body))
      if (fail) return Response.json({ error: { message: "Invalid recording" } },
        { status: 400 })
      const persistent = requests.at(-1)?.reasoning?.experimental?.persistent
      const output = followUp && requests.length === 1
        ? [...(persistent ? timingItems : []), readCall, toolCall]
        : []
      const response = deadlineExpired
        ? { status: "incomplete", output: [toolCall], incomplete_details: {
            reason: "reasoning_deadline_exceeded",
          } }
        : { status: "completed", output }
      const events = [
        { type: "response.created", response: { output: [] } },
        { type: `response.${response.status}`, response },
      ]
      return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } })
    },
  })
  const backend = new class extends OpenAIResponsesBackend {
    override get client() { return mock }
  }({ apiKeyEnv: "OPENAI_API_KEY", provider, defaultModel: "gpt-6.3-astra" })
  return { backend, requests, uploads, deleted, readCall, timingItems, toolCall }
}

async function lectic(body: string, model?: string, persistent = false) {
  return parseLectic(`---
interlocutor:
  name: Assistant
  prompt: Help.
  upload_cache: false
${model ? `  model: ${model}\n` : ""}${persistent ? "  thinking_effort: persistent\n" : ""}---

${body}
`, [])
}

async function run(backend: OpenAIResponsesBackend, doc: Lectic) {
  for await (const _chunk of backend.evaluate(doc)) { /* drain */ }
}

describe("GPT-6.3 Astra on OpenAI Responses", () => {
  test("sends MP3 as native inline audio, not an input_file", async () => {
    const { backend, requests, uploads } = fixture()
    await run(backend, await lectic(audio))
    expect(requests[0].model).toBe("gpt-6.3-astra")
    expect(requests[0].input).toEqual([{ role: "user", content: [
      { type: "input_text", text: expect.stringContaining("[Audio]") },
      { type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQzBA==" },
    ] }])
    expect(requests[0].tools).toEqual([])
    expect(uploads).toHaveLength(0)
  })

  test("uploads video once, adds the hosted tool, and cleans up", async () => {
    const f = fixture({ followUp: true })
    await run(f.backend, await lectic(`${video}\n\n${audio}`))
    expect(f.uploads).toHaveLength(1)
    expect(f.uploads[0].get("purpose")).toBe("user_data")
    expect(f.uploads[0].get("expires_after[seconds]")).toBe("3600")
    const file = f.uploads[0].get("file")
    expect(file).toBeInstanceOf(File)
    if (!(file instanceof File)) throw new Error("Missing uploaded file")
    expect(file.name).toBe("video.mp4")
    expect(file.type).toBe("video/mp4")
    expect(Buffer.from(await file.arrayBuffer()).toString("base64"))
      .toBe("AAAAFGZ0eXBpc29t")
    expect(f.requests).toHaveLength(2)
    for (const request of f.requests) {
      expect(request.tools).toEqual([hostedTool])
      expect(request.input).toContainEqual({ role: "user", content: [
        { type: "input_text", text: expect.any(String) }, videoRef,
        { type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQzBA==" },
      ] })
    }
    expect(f.requests[1].input).toContainEqual(f.readCall)
    expect(f.deleted).toEqual(["file-video"])
  })

  test("replays persistent timing items and keeps video alive for the turn",
    async () => {
      const f = fixture({ followUp: true })
      await run(f.backend, await lectic(video, undefined, true))
      expect(f.requests).toHaveLength(2)
      for (const request of f.requests) {
        expect(request.reasoning).toEqual({
          experimental: { persistent: { deadline: "24h" } },
        })
        expect(request.tools).toEqual([{ type: "clock" }, hostedTool])
        expect(request.store).toBeFalse()
        expect(request.include).toContain("reasoning.encrypted_content")
      }
      expect((f.requests[1].input as unknown[])?.slice(1, 7)).toEqual([
        ...f.timingItems, f.readCall, f.toolCall,
      ])
      expect(f.requests[1].input).toContainEqual({
        type: "function_call_output", call_id: "call_1", output: expect.any(String),
      })
      expect(f.uploads).toHaveLength(1)
      expect(f.uploads[0].get("expires_after[seconds]")).toBe("90000")
      expect(f.deleted).toEqual(["file-video"])
    })

  test("reports an expired deadline without running late tool calls", async () => {
    const f = fixture({ deadlineExpired: true })
    const error = await run(f.backend, await lectic("Plan", undefined, true))
      .catch((error: unknown) => error)
    expect(String(error)).toContain("persistent reasoning deadline expired")
    expect(f.requests).toHaveLength(1)
  })

  test.each([
    [LLMProvider.OpenAIResponses, "gpt-6.2-astra"],
    [LLMProvider.Codex, "gpt-6.3-astra"],
  ] as const)("rejects persistent mode before requests for %s / %s",
    async (provider, model) => {
      const f = fixture({ provider })
      const error = await run(f.backend, await lectic(video, model, true))
        .catch((error: unknown) => error)
      expect(String(error)).toContain("requires provider: openai and model: gpt-6.3-astra")
      expect(f.requests).toHaveLength(0)
      expect(f.uploads).toHaveLength(0)
    })

  test("cleans up even when Responses rejects the video request", async () => {
    const f = fixture({ fail: true })
    const error = await run(f.backend, await lectic(video))
      .catch((error: unknown) => error)
    expect(error).toBeInstanceOf(OpenAI.BadRequestError)
    expect(String(error)).toContain("Invalid recording")
    expect(f.deleted).toEqual(["file-video"])
  })

  test("uses native media for cached inline attachments", async () => {
    const f = fixture()
    const doc = await lectic("Next question")
    const attachment = serializeInlineAttachment({
      kind: "attach", command: "cat recording.wav", mimetype: "audio/wav",
      content: "UklGRgAAAABXQVZF",
    })
    doc.body.messages.unshift(new AssistantMessage({
      content: attachment, interlocutor: doc.header.interlocutor,
    }))
    await run(f.backend, doc)
    expect(f.requests[0].input).toContainEqual({ role: "user", content: [
      { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRgAAAABXQVZF" },
    ] })
  })

  test("does not upload media from history discarded by a reset", async () => {
    const f = fixture()
    const doc = await lectic(video)
    doc.body.messages.push(new AssistantMessage({
      content: serializeInlineAttachment({
        kind: "hook", command: "reset-context", content: "New context.",
        mimetype: "text/plain", attributes: { reset: "true" },
      }),
      interlocutor: doc.header.interlocutor,
    }))
    await run(f.backend, doc)
    expect(f.uploads).toHaveLength(0)
    expect(f.requests[0].tools).toEqual([])
    expect(JSON.stringify(f.requests[0].input)).not.toContain("input_video")
  })

  test.each([
    [LLMProvider.OpenAIResponses, "gpt-6.2-astra"],
    [LLMProvider.Codex, "gpt-6.3-astra"],
  ] as const)("leaves existing media behavior unchanged for %s / %s",
    async (provider, model) => {
      const f = fixture({ provider })
      await run(f.backend, await lectic(`${audio}\n\n${video}`, model))
      expect(f.uploads).toHaveLength(0)
      expect(f.requests[0].tools).toEqual([])
      const input = JSON.stringify(f.requests[0].input)
      expect(input).toContain('"type":"input_file"')
      expect(input).toContain("Media type video/mp4 is not supported")
    })
})

test("uses a Files API part when base64 audio exceeds 50 MiB", () => {
  const bytes = new Uint8Array(38 * 1024 ** 2)
  const part = new MessageAttachmentPart({
    bytes, mimetype: "audio/x-m4a", title: "Recording", URI: "audio.m4a",
    fragmentParams: undefined,
  })
  const pending = astraMediaPart(part)
  expect(pending).toMatchObject({
    type: "media_upload", kind: "audio", mime: "audio/mp4", filename: "audio.m4a",
  })
})
