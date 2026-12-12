import OpenAI from "openai"
import type { Message } from "../types/message"
import type { HasModel, Lectic } from "../types/lectic"
import type { BackendCompletion, BackendUsage, StreamChunk } from "../types/backend"
import { Backend } from "../types/backend"
import { LLMProvider } from "../types/provider"
import { type MessageAttachmentPart } from "../types/attachment"
import { Logger } from "../logging/logger"
import {
  attachmentBytes,
  systemPrompt,
  collectAttachmentPartsFromCalls,
  gatherMessageAttachmentParts,
  isAttachmentMime,
  inlineAttachmentToPart,
  destrictifyToolResults,
} from "./common.ts"
import { inlineReset, type InlineAttachment } from "../types/inlineAttachment"
import {
  toolCallArguments,
  toolParameters,
  type ToolCall,
  type ToolCallResult,
} from "../types/tool"
import type { ToolCallEntry, ToolRegistry } from "../types/backend"
import { openAIToolSchema, strictify } from "../types/openaiSchema.ts"
import { Messages } from "../constants/messages"
import { openAIServiceTier } from "./modelControls"

function getTools(lectic: Lectic): OpenAI.Chat.Completions.ChatCompletionTool[] {
  const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = []

  for (const tool of Object.values(lectic.header.interlocutor.registry ?? {})) {
    const parameters = openAIToolSchema({
      type: "object",
      properties: toolParameters(tool),
      required: tool.required,
    })

    tools.push({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        strict: parameters.strict,
        parameters: parameters.schema,
      },
    })
  }

  return tools
}

type ContentPart = OpenAI.Chat.Completions.ChatCompletionContentPart
type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam
type ChatProvider = LLMProvider.OpenRouter | LLMProvider.Ollama

async function partToContent(
  part: MessageAttachmentPart
): Promise<ContentPart | null> {
  const media_type = part.mimetype
  const bytes = part.bytes
  if (!(media_type && bytes)) return null

  switch (media_type) {
    case "image/gif":
    case "image/jpeg":
    case "image/webp":
    case "image/png":
      return {
        type: "image_url",
        image_url: {
          url: `data:${media_type};base64,${Buffer.from(bytes).toString("base64")}`,
        },
      } as const

    case "audio/mp3":
    case "audio/mpeg":
    case "audio/wav":
      return {
        type: "input_audio",
        input_audio: {
          data: Buffer.from(bytes).toString("base64"),
          format: media_type === "audio/wav" ? "wav" : "mp3",
        },
      }

    case "application/pdf": {
      const pdf = await attachmentBytes(part)
      return {
        type: "file",
        file: {
          filename: part.title,
          file_data: `data:application/pdf;base64,${pdf.toBase64()}`,
        },
      }
    }

    case "text/plain":
      return {
        type: "text",
        text: `<file title="${part.title}">${Buffer.from(bytes).toString()}</file>`,
      } as const

    default:
      return {
        type: "text",
        text: `<error>Media type ${media_type} is not supported.</error>`,
      }
  }
}

function systemMessage(lectic: Lectic) {
  return {
    // Ollama requires the system role.
    role: "system" as const,
    content: systemPrompt(lectic),
  }
}

export class ChatCompletionsBackend extends Backend<
  ChatMessage,
  OpenAI.Chat.Completions.ChatCompletion
> {
  provider: ChatProvider
  defaultModel: string
  apiKeyEnv: string
  apiKeyValue?: string
  url: string

  constructor(opt: {
    apiKeyEnv: string
    apiKeyValue?: string
    provider: ChatProvider
    url: string
    defaultModel: string
  }) {
    super()
    this.provider = opt.provider
    this.apiKeyEnv = opt.apiKeyEnv
    this.apiKeyValue = opt.apiKeyValue
    this.defaultModel = opt.defaultModel
    this.url = opt.url
  }

  async listModels(): Promise<string[]> {
    try {
      const ids: string[] = []
      const page = await this.client.models.list()
      for await (const m of page) ids.push(m.id)
      return ids
    } catch {
      return []
    }
  }

  protected async handleMessage(
    msg: Message,
    _lectic: Lectic,
    opt?: { inlineAttachments?: InlineAttachment[] }
  ) {
    if (msg.role === "assistant") {
      let results: ChatMessage[] = []
      let reset = false

      const { interactions } = msg.parseAssistantContent()
      for (const interaction of interactions) {
        const resetsContext = interaction.attachments.some(inlineReset)
        if (resetsContext) {
          results = []
          reset = true
        }

        if (interaction.attachments.length > 0) {
          const attContent: ContentPart[] = []
          for (const a of interaction.attachments) {
            if (isAttachmentMime(a.mimetype)) {
              const block = await partToContent(inlineAttachmentToPart(a))
              if (block) attContent.push(block)
            } else {
              attContent.push({ type: "text" as const, text: a.content })
            }
          }
          if (attContent.length > 0) {
            results.push({ role: "user", content: attContent })
          }
        }

        if (resetsContext) continue

        const modelParts: OpenAI.Chat.Completions.ChatCompletionContentPartText[] = []
        const toolCalls: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] = []

        if (interaction.text.length > 0) {
          modelParts.push({ type: "text", text: interaction.text })
        }

        for (const call of interaction.calls) {
          toolCalls.push({
            type: "function",
            id: call.id ?? "undefined",
            function: {
              name: call.name,
              arguments: JSON.stringify(toolCallArguments(call)),
            },
          })
        }

        results.push({
          name: msg.name,
          role: "assistant",
          content: modelParts,
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
        })

        if (interaction.calls.length > 0) {
          const attach = await collectAttachmentPartsFromCalls(
            interaction.calls,
            partToContent
          )
          if (attach.length > 0) {
            results.push({ role: "user", content: attach })
          }
        }

        for (const call of interaction.calls) {
          results.push({
            role: "tool",
            tool_call_id: call.id ?? "undefined",
            content: call.results
              .filter((r: ToolCallResult) => !isAttachmentMime(r.mimetype))
              .map((r: ToolCallResult) => ({
                type: "text" as const,
                text: r.toBlock().text,
              })),
          })
        }
      }

      return { messages: results, reset }
    }

    const parts: MessageAttachmentPart[] = await gatherMessageAttachmentParts(msg)

    const content: ContentPart[] = [
      { type: "text", text: msg.content },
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
    messages: ChatMessage[]
    lectic: Lectic & HasModel
  }): Promise<BackendCompletion<OpenAI.Chat.Completions.ChatCompletion>> {
    const { messages, lectic } = opt

    const model = lectic.header.interlocutor.model ?? this.defaultModel

    const output_schema = lectic.header.interlocutor.output_schema
    const response_format =
      output_schema
      ? {
          type: "json_schema" as const,
          json_schema: {
            name: "output",
            strict: true,
            schema: strictify(output_schema),
          },
        }
      : undefined

    const verbosity = lectic.header.interlocutor.verbosity
    const serviceTier = lectic.header.interlocutor.service_tier
    const effort = lectic.header.interlocutor.thinking_effort

    if (effort === "persistent") {
      throw Error(Messages.interlocutor.thinkingEffortUnsupported(this.provider, effort))
    }

    if (verbosity && this.provider === LLMProvider.Ollama) {
      throw Error(Messages.interlocutor.verbosityUnsupported(this.provider))
    }
    if (serviceTier && this.provider === LLMProvider.Ollama) {
      throw Error(Messages.interlocutor.serviceTierUnsupported(this.provider))
    }

    Logger.debug(`${this.provider} - messages`, messages)
    const stream = this.client.chat.completions.stream({
      messages: [systemMessage(lectic), ...messages],
      model,
      temperature: lectic.header.interlocutor.temperature,
      max_completion_tokens: lectic.header.interlocutor.max_tokens,
      reasoning_effort: effort,
      verbosity,
      service_tier: openAIServiceTier(serviceTier),
      prompt_cache_key: lectic.header.id,
      stream: true,
      tools: getTools(lectic),
      response_format,
    })

    async function* chunks(): AsyncGenerator<StreamChunk> {
      for await (const event of stream) {
        yield {
          kind: "text",
          text: event.choices[0].delta.content || "",
        }
      }
    }

    return {
      chunks: chunks(),
      final: stream.finalChatCompletion(),
    }
  }

  protected finalHasToolCalls(final: OpenAI.Chat.Completions.ChatCompletion) {
    const msg = final.choices[0]?.message
    // we assume only function calls, since that's all that getTools supports at the moment
    const calls = msg?.tool_calls?.filter(call => call.type === "function")
    return (calls?.length ?? 0) > 0
  }

  protected finalUsage(
    final: OpenAI.Chat.Completions.ChatCompletion
  ): BackendUsage | undefined {
    const usageData = final.usage
    if (!usageData) return undefined

    return {
      input: usageData.prompt_tokens,
      cached: usageData.prompt_tokens_details?.cached_tokens ?? 0,
      output: usageData.completion_tokens,
      total: usageData.total_tokens,
    }
  }

  protected applyReset(
    messages: ChatMessage[],
    resetAttachments: InlineAttachment[],
  ) {
    messages.length = 0
    messages.push({
      role: "user",
      content: resetAttachments.map((h) => ({ type: "text", text: h.content })),
    })
  }

  protected appendAssistantMessage(
    messages: ChatMessage[],
    final: OpenAI.Chat.Completions.ChatCompletion,
    lectic: Lectic
  ) {
    const msg = final.choices[0]?.message
    messages.push({
      name: lectic.header.interlocutor.name,
      role: "assistant",
      tool_calls: msg?.tool_calls,
      content: msg?.content,
    })
  }

  protected getToolCallEntries(
    final: OpenAI.Chat.Completions.ChatCompletion,
    registry: ToolRegistry
  ): ToolCallEntry[] {
    const msg = final.choices[0]?.message

    return (msg?.tool_calls ?? [])
      .filter((call) => call.type === "function")
      .map((call) => {
        const tool = registry[call.function.name] ?? null
        const args = destrictifyToolResults(tool, call.function.arguments)
        return { id: call.id, name: call.function.name, args }
      })
  }

  protected async appendToolResults(opt: {
    messages: ChatMessage[]
    final: OpenAI.Chat.Completions.ChatCompletion
    realized: ToolCall[]
    hookAttachments: InlineAttachment[]
    lectic: Lectic
  }): Promise<void> {
    const { messages, realized, hookAttachments } = opt

    const parts = await collectAttachmentPartsFromCalls(realized, partToContent)

    for (const h of hookAttachments) {
      if (isAttachmentMime(h.mimetype)) {
        const block = await partToContent(inlineAttachmentToPart(h))
        if (block) parts.push(block)
      } else {
        parts.push({ type: "text", text: h.content })
      }
    }

    if (parts.length > 0) {
      messages.push({ role: "user", content: parts })
    }

    for (const call of realized) {
      const callId = call.id ?? "undefined"
      messages.push({
        role: "tool",
        tool_call_id: callId,
        content: call.results
          .filter((r: ToolCallResult) => !isAttachmentMime(r.mimetype))
          .map((r: ToolCallResult) => ({
            type: "text" as const,
            text: r.toBlock().text,
          })),
      })
    }
  }

  get client() {
    return new OpenAI({
      apiKey: this.apiKeyValue ?? (process.env[this.apiKeyEnv] || ""),
      baseURL: this.url,
    })
  }
}
