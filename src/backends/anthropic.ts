import Anthropic from "@anthropic-ai/sdk"
import { anthropicFile } from "./anthropic-files"
import {
  isFileMime, LARGE_FILE_BYTES, pendingFile, type PendingFile, prepareFiles,
} from "./pending-file"
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk"
import type { Message } from "../types/message"
import type { Lectic, HasModel } from "../types/lectic"
import type { BackendCompletion, BackendUsage, StreamChunk } from "../types/backend"
import { Backend } from "../types/backend"
import { LLMProvider } from "../types/provider"
import {
  toolCallArguments,
  toolParameters,
  type ToolCall,
  type ToolCallResult,
} from "../types/tool"
import { type MessageAttachmentPart } from "../types/attachment"
import { Logger } from "../logging/logger"
import {
  systemPrompt,
  wrapForeignAssistantMessage,
  collectAttachmentPartsFromCalls,
  gatherMessageAttachmentParts,
  isAttachmentMime,
  inlineAttachmentToPart,
} from "./common.ts"
import { inlineReset, type InlineAttachment } from "../types/inlineAttachment"
import type { MessageStream } from "@anthropic-ai/sdk/lib/MessageStream.mjs"
import type { ToolCallEntry, ToolRegistry } from "../types/backend"
import { transformJSONSchema } from "@anthropic-ai/sdk/lib/transform-json-schema.js"
import type { ThoughtBlock } from "../types/thought"
import type { OutputConfig } from "@anthropic-ai/sdk/resources"
import { Messages } from "../constants/messages"
import { anthropicServiceTier } from "./modelControls"

// Claude Code's request defaults, not the models' maximum output sizes.
// Normalize Bedrock model/profile IDs without changing the ID sent to AWS.
function defaultMaxTokens(model: string): number {
  const family = model
    .replace(/^arn:[^:]+:bedrock:[^:]*:[^:]*:(?:foundation-model|inference-profile)\//, "")
    .replace(/^(?:[a-z0-9-]+\.)?anthropic\./, "")
    .replace(/-v\d+:\d+$/, "")
    .replace(/-(?:\d{8}|latest)$/, "")

  switch (family) {
    case "claude-opus-5-5":
    case "claude-sonnet-5-5":
    case "claude-haiku-5-5":
    case "claude-fable-5-2":
    case "claude-mythos-5-2":
      return 128_000
    case "claude-opus-5":
    case "claude-sonnet-5":
    case "claude-fable-5":
    case "claude-fable-5-1":
    case "claude-mythos-5":
    case "claude-mythos-5-1":
    case "claude-opus-4-6":
    case "claude-opus-4-7":
    case "claude-opus-4-8":
      return 64_000
    case "claude-3-sonnet":
    case "claude-3-5-haiku":
    case "claude-3-5-sonnet":
      return 8192
    case "claude-3-haiku":
    case "claude-3-opus":
      return 4096
    default:
      return 32_000
  }
}

// Yield text deltas and complete thought blocks from an
// Anthropic stream, preserving provider ordering.
export async function* anthropicStreamChunks(
  stream: MessageStream
): AsyncGenerator<StreamChunk> {
  let thinkingText = ""
  let thinkingSignature = ""
  let insideThinking = false
  let thoughtOrder = 0

  for await (const event of stream) {
    if (event.type === "content_block_start") {
      const block = event.content_block
      if (block?.type === "thinking") {
        insideThinking = true
        thinkingText = ""
        thinkingSignature = ""
      } else if (block?.type === "redacted_thinking") {
        yield {
          kind: "thought",
          block: {
            provider: "anthropic",
            providerKind: "redacted_thinking",
            order: thoughtOrder++,
            opaque: { redacted_data: block.data },
          },
        }
      } else if (block?.type === "server_tool_use") {
        yield { kind: "text", text: "\n\n" }
      }
    }

    if (event.type === "content_block_delta") {
      const delta = event.delta
      if (delta.type === "thinking_delta") {
        thinkingText += delta.thinking
      } else if (delta.type === "signature_delta") {
        thinkingSignature = delta.signature
      } else if (delta.type === "text_delta") {
        yield { kind: "text", text: delta.text }
      }
    }

    if (event.type === "content_block_stop" && insideThinking) {
      insideThinking = false
      yield {
        kind: "thought",
        block: {
          provider: "anthropic",
          providerKind: "thinking",
          status: "completed",
          order: thoughtOrder++,
          ...(thinkingText.length > 0
            ? { content: [thinkingText] }
            : {}),
          ...(thinkingSignature.length > 0
            ? { opaque: { signature: thinkingSignature } }
            : {}),
        },
      }
    }
  }
}

type Block = Anthropic.Messages.ContentBlockParam
type UserBlock = Block | PendingFile
type MessageParam = Anthropic.Messages.MessageParam |
  { role: "user"; content: UserBlock[] }

function fileBlock({ mime, bytes, title }: PendingFile, id?: string): Block {
  switch (mime) {
    case "image/gif":
    case "image/jpeg":
    case "image/webp":
    case "image/png":
      return {
        type: "image",
        source: id ? { type: "file", file_id: id } : {
          type: "base64", media_type: mime, data: bytes.toBase64(),
        },
      }
    case "application/pdf":
    case "text/plain":
      return {
        type: "document", title,
        source: id ? { type: "file", file_id: id } : mime === "text/plain"
          ? { type: "text", media_type: mime, data: Buffer.from(bytes).toString() }
          : { type: "base64", media_type: mime, data: bytes.toBase64() },
      }
  }
}

async function partToContent(
  part: MessageAttachmentPart,
): Promise<UserBlock | null> {
  const mime = part.mimetype
  if (!mime) return null
  if (!isFileMime(mime)) {
    return {
      type: "text",
      text: `<error>Media type ${mime} is not supported.</error>`,
    }
  }
  const file = await pendingFile(part, mime)
  if (file.bytes.byteLength >= LARGE_FILE_BYTES) return file
  return fileBlock(file)
}

function updateCache(messages: Anthropic.Messages.MessageParam[]) {
  let idx = 0
  for (const message of messages) {
    if (message.content.length > 0) {
      const last = message.content[message.content.length - 1]
      if (
        typeof last !== "string" &&
        last.type !== "redacted_thinking" &&
        last.type !== "thinking"
      ) {
        if (idx === messages.length - 1) {
          last.cache_control = { type: "ephemeral" }
        } else {
          delete last.cache_control
        }
      }
    }
    idx++
  }
}

function thoughtBlocksToAnthropicParts(
  thoughts: ThoughtBlock[]
): Anthropic.Messages.ContentBlockParam[] {
  const parts: Anthropic.Messages.ContentBlockParam[] = []

  for (const thought of thoughts) {
    if (thought.provider && thought.provider !== "anthropic") continue

    if (thought.providerKind === "redacted_thinking") {
      const data = thought.opaque?.["redacted_data"]
      if (data) {
        parts.push({ type: "redacted_thinking", data })
      }
      continue
    }

    const thinking = (thought.content ?? []).join("\n")
    const signature = thought.opaque?.["signature"]

    if (thinking.length > 0 && signature) {
      parts.push({ type: "thinking", thinking, signature })
    }
  }

  return parts
}

function getTools(lectic: Lectic): Anthropic.Messages.ToolUnion[] {
  const nativeTools = (lectic.header.interlocutor.tools || [])
    .filter((tool) => "native" in tool)
    .map((tool) => tool.native)

  const tools: Anthropic.Messages.ToolUnion[] = []
  for (const tool of Object.values(lectic.header.interlocutor.registry ?? {})) {
    tools.push({
      name: tool.name,
      description: tool.description,
      input_schema: {
        type: "object",
        properties: toolParameters(tool),
        required: tool.required,
      },
    })
  }

  if (nativeTools.find((tool) => tool === "search")) {
    tools.push({
      name: "web_search",
      type: "web_search_20250305",
    })
  }

  return tools
}

export class AnthropicBackend extends Backend<
  MessageParam,
  Anthropic.Messages.Message
> {
  provider = LLMProvider.Anthropic
  defaultModel = "claude-sonnet-4-6"
  // The SDK snapshots custom auth and workspace headers when constructed.
  private readonly customHeaders = process.env["ANTHROPIC_CUSTOM_HEADERS"]
  client: Anthropic | AnthropicBedrock
  apiKeyValue?: string

  constructor(apiKeyValue?: string) {
    super()
    this.apiKeyValue = apiKeyValue
    this.client = new Anthropic({
      apiKey: apiKeyValue ?? process.env["ANTHROPIC_API_KEY"],
      maxRetries: 5,
    })
  }

  async listModels(): Promise<string[]> {
    // Bedrock model enumeration via Anthropic SDK is not supported here.
    if (!("models" in this.client)) return []

    try {
      const page = await this.client.models.list()
      const ids: string[] = []
      for await (const m of page) ids.push(m.id)
      return ids
    } catch (_e) {
      return []
    }
  }

  protected async handleMessage(
    msg: Message,
    lectic: Lectic,
    opt?: { inlineAttachments?: InlineAttachment[] }
  ) {
    if (msg.role === "assistant" && msg.name === lectic.header.interlocutor.name) {
      const results: MessageParam[] = []
      let reset = false

      const { interactions } = msg.parseAssistantContent()
      for (const interaction of interactions) {
        const resetsContext = interaction.attachments.some(inlineReset)
        if (resetsContext) {
          results.length = 0
          reset = true
        }

        if (interaction.attachments.length > 0) {
          const attContent: UserBlock[] = []
          for (const a of interaction.attachments) {
            if (isAttachmentMime(a.mimetype)) {
              const block = await partToContent(inlineAttachmentToPart(a))
              if (block) attContent.push(block)
            } else {
              attContent.push({ type: "text", text: a.content })
            }
          }
          if (attContent.length > 0) {
            results.push({ role: "user", content: attContent })
          }
        }

        if (resetsContext) continue

        const modelParts: Block[] = []
        const userParts: UserBlock[] = []

        modelParts.push(...thoughtBlocksToAnthropicParts(interaction.thoughts))

        if (interaction.text.length > 0) {
          modelParts.push({ type: "text" as const, text: interaction.text })
        }

        if (interaction.calls.length > 0) {
          for (const call of interaction.calls) {
            const call_id = call.id ?? Bun.randomUUIDv7()
            modelParts.push({
              type: "tool_use",
              name: call.name,
              id: call_id,
              input: toolCallArguments(call),
            })

            userParts.push({
              type: "tool_result",
              tool_use_id: call_id,
              content: call.results
                .filter((r) => !isAttachmentMime(r.mimetype))
                .map((r) => ({ type: "text" as const, text: r.toBlock().text })),
              is_error: call.isError,
            })
          }

          userParts.push(
            ...await collectAttachmentPartsFromCalls(interaction.calls, partToContent)
          )
        }

        if (modelParts.length > 0) {
          results.push({ role: "assistant", content: modelParts })
        }
        if (userParts.length > 0) {
          results.push({ role: "user", content: userParts })
        }
      }

      return { messages: results, reset }
    }

    if (msg.role === "assistant") {
      return {
        messages: [
          {
            role: "user" as const,
            content: [
              {
                type: "text" as const,
                text: wrapForeignAssistantMessage(msg),
              },
            ],
          },
        ],
        reset: false,
      }
    }

    const parts: MessageAttachmentPart[] = await gatherMessageAttachmentParts(msg)

    const content: UserBlock[] = [
      {
        type: "text",
        text: msg.content || "…",
      },
    ]

    for (const part of parts) {
      try {
        const source = await partToContent(part)
        if (source) content.push(source)
      } catch (e) {
        const err = e instanceof Error ? e.message : String(e)
        content.push({
          type: "text",
          text:
            `<error>Something went wrong while retrieving ${part.title} ` +
            `from ${part.URI}:${err}</error>`,
        })
      }
    }

    if (opt?.inlineAttachments !== undefined) {
      for (const t of opt.inlineAttachments) {
        if (isAttachmentMime(t.mimetype)) {
          const block = await partToContent(inlineAttachmentToPart(t))
          if (block) content.push(block)
        } else {
          content.push({ type: "text", text: t.content })
        }
      }
    }

    return { messages: [{ role: msg.role, content }], reset: false }
  }

  protected async createCompletion(opt: {
    messages: MessageParam[]
    lectic: Lectic & HasModel
  }): Promise<BackendCompletion<Anthropic.Messages.Message>> {
    const { messages, lectic } = opt
    const verbosity = lectic.header.interlocutor.verbosity
    const requestedTier = lectic.header.interlocutor.service_tier
    const effort = lectic.header.interlocutor.thinking_effort

    if (effort === "persistent") {
      throw Error(Messages.interlocutor.thinkingEffortUnsupported(this.provider, effort))
    }

    if (verbosity) {
      throw Error(Messages.interlocutor.verbosityUnsupported(this.provider))
    }
    if (requestedTier && this.provider === LLMProvider.AnthropicBedrock) {
      throw Error(Messages.interlocutor.serviceTierUnsupported(this.provider))
    }
    if (requestedTier === "flex") {
      throw Error(Messages.interlocutor.serviceTierUnsupported(
        this.provider,
        requestedTier,
      ))
    }

    const serviceTier = anthropicServiceTier(requestedTier)

    const client = this.provider === LLMProvider.Anthropic &&
      lectic.header.interlocutor.upload_cache !== false &&
      this.client instanceof Anthropic ? this.client : undefined
    const resolve = async (file: PendingFile) => {
      const id = client && await anthropicFile(client, file, this.customHeaders)
      return fileBlock(file, id)
    }
    const input: Anthropic.Messages.MessageParam[] = []
    for (const message of messages) {
      input.push(message.role === "user"
        ? await prepareFiles(message, resolve) : message)
    }
    if (!lectic.header.interlocutor.nocache) updateCache(input)

    const model = lectic.header.interlocutor.model

    const output_schema = lectic.header.interlocutor.output_schema
    const output_config : OutputConfig = {}

    if (output_schema) {
      output_config.format = {
            type: "json_schema" as const,
            schema: transformJSONSchema(output_schema),
      }
    }

    if (effort && effort !== "none") {
      output_config.effort = effort
    }

    Logger.debug("anthropic - messages", input)

    const stream = this.client.messages.stream({
      // The Messages API requires a cap, and thinking counts toward it.
      max_tokens: lectic.header.interlocutor.max_tokens ?? defaultMaxTokens(model),
      system: systemPrompt(lectic),
      messages: input,
      model,
      tools: getTools(lectic),
      output_config,
      service_tier: serviceTier,
      thinking:
        lectic.header.interlocutor.thinking_budget !== undefined ? {
          type: "enabled",
          budget_tokens: lectic.header.interlocutor.thinking_budget,
        } : output_config.effort ? {
          type: "adaptive",
        } : effort === "none" ? {
          type: "disabled",
        } : undefined
    })

    return {
      chunks: anthropicStreamChunks(stream),
      final: stream.finalMessage(),
    }
  }

  protected finalHasToolCalls(final: Anthropic.Messages.Message): boolean {
    return final.stop_reason === "tool_use"
  }

  protected override validateFinal(final: Anthropic.Messages.Message): void {
    if (final.stop_reason !== "max_tokens") return

    const hasText = final.content.some(
      (block) => block.type === "text" && block.text.trim(),
    )
    throw new Error(Messages.anthropic.maxTokensReached(hasText))
  }

  protected finalUsage(final: Anthropic.Messages.Message): BackendUsage {
    const input =
      final.usage.input_tokens +
      (final.usage.cache_read_input_tokens ?? 0) +
      (final.usage.cache_creation_input_tokens ?? 0)

    return {
      input,
      cached: final.usage.cache_read_input_tokens ?? 0,
      output: final.usage.output_tokens,
      total: input + final.usage.output_tokens,
    }
  }

  protected applyReset(
    messages: MessageParam[],
    resetAttachments: InlineAttachment[],
  ): void {
    messages.length = 0
    messages.push({
      role: "user",
      content: resetAttachments.map((h) => ({
        type: "text" as const,
        text: h.content,
      })),
    })
  }

  protected appendAssistantMessage(
    messages: MessageParam[],
    final: Anthropic.Messages.Message,
    _lectic: Lectic
  ): void {
    messages.push({ role: "assistant", content: final.content })
  }

  protected getToolCallEntries(
    final: Anthropic.Messages.Message,
    _registry: ToolRegistry
  ): ToolCallEntry[] {
    return final.content
      .filter((blk): blk is Anthropic.Messages.ToolUseBlock => blk.type === "tool_use")
      .map((blk) => ({ id: blk.id, name: blk.name, args: blk.input }))
  }

  protected async appendToolResults(opt: {
    messages: MessageParam[]
    final: Anthropic.Messages.Message
    realized: ToolCall[]
    hookAttachments: InlineAttachment[]
    lectic: Lectic
  }): Promise<void> {
    const { messages, realized, hookAttachments } = opt

    const content: UserBlock[] = realized.map(
      (call: ToolCall) => {
        if (!call.id) {
          throw new Error("Missing tool call id for Anthropic tool_result")
        }
        return {
          type: "tool_result" as const,
          tool_use_id: call.id,
          is_error: call.isError,
          content: call.results
            .filter((r: ToolCallResult) => !isAttachmentMime(r.mimetype))
            .map((r: ToolCallResult) => ({
              type: "text" as const,
              text: r.toBlock().text,
            })),
        }
      }
    )

    content.push(...await collectAttachmentPartsFromCalls(realized, partToContent))

    for (const h of hookAttachments) {
      if (isAttachmentMime(h.mimetype)) {
        const block = await partToContent(inlineAttachmentToPart(h))
        if (block) content.push(block)
      } else {
        content.push({ type: "text", text: h.content })
      }
    }

    if (content.length > 0) messages.push({ role: "user", content })
  }

}

export class AnthropicBedrockBackend extends AnthropicBackend {
  client: AnthropicBedrock

  constructor() {
    super()
    this.provider = LLMProvider.AnthropicBedrock
    this.defaultModel = "us.anthropic.claude-sonnet-4-20250514-v1:0"
    this.client = new AnthropicBedrock({
      maxRetries: 5,
      // The SDK copies this header into the Bedrock Runtime request body.
      defaultHeaders: { "anthropic-version": "bedrock-2023-05-31" },
    })
  }
}
