import { expect, test } from "bun:test"
import type Anthropic from "@anthropic-ai/sdk"
import { AnthropicBackend, AnthropicBedrockBackend } from "./anthropic"
import { parseLectic } from "../parsing/parse"
import { ToolCallResults } from "../types/tool"

test.each([
  { model: undefined, cap: undefined, expectedCap: 128_000 },
  {
    model: "global.anthropic.claude-opus-5-5",
    cap: undefined, expectedCap: 128_000,
  },
  {
    model: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/" +
      "us.anthropic.claude-opus-4-7-v1:0",
    cap: undefined, expectedCap: 64_000,
  },
  { model: "us.anthropic.claude-opus-4-7-v1:0", cap: 8, expectedCap: 8 },
  {
    model: "anthropic.claude-3-haiku-20240307-v1:0",
    cap: undefined, expectedCap: 4096,
  },
])("Bedrock Runtime stream uses API version and cap $expectedCap", async ({
  model: selectedModel, cap, expectedCap,
}) => {
  const backend = new AnthropicBedrockBackend()
  const model = selectedModel ?? "us.anthropic.claude-sonnet-5-5"
  const lectic = await parseLectic(`---
interlocutor:
  name: Assistant
  prompt: Be helpful.
${selectedModel ? `  model: ${selectedModel}\n` : ""}  temperature: 0
  nocache: true
${cap === undefined ? "" : `  max_tokens: ${cap}\n`}---

Hello`, [])
  const requests: Request[] = []
  backend.client = backend.client.withOptions({
    baseURL: "https://bedrock.example",
    skipAuth: true,
    maxRetries: 0,
    fetch: async (input, init) => {
      requests.push(new Request(input, init))
      const events = [
        {
          type: "message_start",
          message: {
            id: "msg_test", type: "message", role: "assistant", model,
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
        {
          type: "content_block_start", index: 0,
          content_block: { type: "text", text: "", citations: null },
        },
        {
          type: "content_block_delta", index: 0,
          delta: { type: "text_delta", text: "OK" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ]
      return new Response(events.map((event) => (
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
      )).join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })

  let assistantText = ""
  await Array.fromAsync(backend.evaluate(lectic, {
    onAssistantTextDelta: (delta) => { assistantText += delta },
  }))
  expect(assistantText).toBe("OK")

  expect(requests).toHaveLength(1)
  const [request] = requests
  expect(decodeURIComponent(new URL(request.url).pathname)).toBe(
    `/model/${model}/invoke-with-response-stream`,
  )
  const body = await request.json()
  expect(body).not.toHaveProperty("temperature")
  expect(body).toMatchObject({
    anthropic_version: "bedrock-2023-05-31",
    max_tokens: expectedCap,
    messages: [{
      role: "user",
      content: [{ type: "text", text: expect.stringMatching(/^\s*Hello$/) }],
    }],
  })
})

const opus = "claude-opus-5-5"

test.each([
  { model: opus, cap: undefined, expectedCap: 128_000, text: "The answer is 42." },
  { model: opus, cap: 2048, expectedCap: 2048, text: "" },
  { model: opus, cap: 2048, expectedCap: 2048, text: "The answer is" },
  ...[
    { model: "claude-sonnet-5-5", expectedCap: 128_000 },
    { model: "claude-haiku-5-5", expectedCap: 128_000 },
    { model: "claude-opus-4-6", expectedCap: 64_000 },
    { model: "claude-sonnet-4-6", expectedCap: 32_000 },
    { model: "claude-haiku-4-5-20251001", expectedCap: 32_000 },
    { model: "custom-test-model", expectedCap: 32_000 },
  ].map((example) => ({ ...example, cap: undefined, text: "The answer is 42." })),
])("Anthropic tool follow-up ($model, max_tokens=$cap, text=$text)", async ({
  model, cap, expectedCap, text,
}) => {
  const lectic = await parseLectic(`---
interlocutor:
  name: Assistant
  prompt: Be helpful.
  model: ${model}
  temperature: 0
${cap === undefined ? "" : `  max_tokens: ${cap}\n`}---

Look up the answer.`, [])
  lectic.header.interlocutor.registry = {
    lookup: {
      kind: "mock", name: "lookup", description: "Look up the answer",
      parameters: {}, required: [], hooks: [],
      call: async () => ToolCallResults("42"),
      validateArguments: () => null,
    },
  }

  const requests: Anthropic.Messages.MessageCreateParams[] = []
  const backend = new AnthropicBackend("test-key")
  backend.client = backend.client.withOptions({
    baseURL: "https://anthropic.example",
    maxRetries: 0,
    fetch: async (input, init) => {
      const request = new Request(input, init)
      expect(request.headers.get("anthropic-version")).toBe("2026-10-21")
      const body = await request.json()
      expect(body).not.toHaveProperty("temperature")
      requests.push(body)
      const first = requests.length === 1
      const events = [
        {
          type: "message_start",
          message: {
            id: `msg_${requests.length}`, type: "message", role: "assistant",
            model, content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
        ...(first ? [
          {
            type: "content_block_start", index: 0,
            content_block: {
              type: "tool_use", id: "toolu_lookup", name: "lookup", input: {},
            },
          },
          { type: "content_block_stop", index: 0 },
        ] : [
          {
            type: "content_block_start", index: 0,
            content_block: { type: "thinking", thinking: "", signature: "" },
          },
          {
            type: "content_block_delta", index: 0,
            delta: { type: "signature_delta", signature: "test_signature" },
          },
          { type: "content_block_stop", index: 0 },
          ...(text ? [
            {
              type: "content_block_start", index: 1,
              content_block: { type: "text", text: "" },
            },
            {
              type: "content_block_delta", index: 1,
              delta: { type: "text_delta", text },
            },
            { type: "content_block_stop", index: 1 },
          ] : []),
        ]),
        {
          type: "message_delta",
          delta: {
            stop_reason: first ? "tool_use" : cap ? "max_tokens" : "end_turn",
            stop_sequence: null,
          },
          usage: { output_tokens: !first && cap ? cap : 8 },
        },
        { type: "message_stop" },
      ]
      return new Response(events.map((event) => (
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
      )).join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })

  let transcript = ""
  let assistantText = ""
  const run = (async () => {
    for await (const chunk of backend.evaluate(lectic, {
      onAssistantTextDelta: (delta) => { assistantText += delta },
    })) transcript += chunk
  })()
  if (cap === undefined) {
    await run
  } else {
    const error = await run.catch((reason: unknown) => reason)
    expect(error).toMatchObject({
      message: expect.stringContaining(text
        ? "max_tokens limit. The response is incomplete."
        : "max_tokens limit before returning any text"),
    })
  }

  expect(assistantText).toBe(text)
  expect(transcript).toContain("<thought")
  expect(requests.map((request) => request.max_tokens)).toEqual([
    expectedCap, expectedCap,
  ])
  expect(requests[1].messages.at(-1)).toMatchObject({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_lookup" }],
  })
})
