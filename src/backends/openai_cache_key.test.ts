import { describe, expect, test } from "bun:test"
import { ChatCompletionsBackend } from "./chat-completions"
import { OpenAIBackend } from "./openai"
import { LLMProvider } from "../types/provider"

type FakeChatStream = AsyncIterable<never> & {
  finalChatCompletion(): Promise<unknown>
}

type FakeResponsesStream = AsyncIterable<never> & {
  finalResponse(): Promise<unknown>
}

class TestChatCompletionsBackend extends ChatCompletionsBackend {
  constructor(private readonly fakeClientValue: unknown) {
    super({
      apiKeyEnv: "OPENROUTER_API_KEY",
      provider: LLMProvider.OpenRouter,
      url: "https://test.invalid",
      defaultModel: "gpt-5",
    })
  }

  override get client() {
    return this.fakeClientValue as any
  }

  createForTest(messages: unknown[], lectic: unknown) {
    return this.createCompletion({
      messages: messages as any,
      lectic: lectic as any,
    })
  }
}

class TestOpenAIBackend extends OpenAIBackend {
  constructor(private readonly fakeClientValue: unknown) {
    super({
      apiKeyEnv: "OPENAI_API_KEY",
      provider: LLMProvider.OpenAI,
      defaultModel: "gpt-5",
    })
  }

  override get client() {
    return this.fakeClientValue as any
  }

  createForTest(messages: unknown[], lectic: unknown) {
    return this.createCompletion({
      messages: messages as any,
      lectic: lectic as any,
    })
  }
}

function makeLectic(id?: string, thinking_effort?: "xhigh" | "max") {
  return {
    header: {
      id,
      interlocutor: {
        name: "Assistant",
        prompt: "Be helpful.",
        model: "gpt-5",
        registry: {},
        tools: [] as { native: "search" | "code" }[],
        thinking_effort,
      },
    },
  }
}

function emptyChatStream(): FakeChatStream {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: async () => ({ done: true, value: undefined as never }),
        [Symbol.asyncIterator]() {
          return this
        },
      } as unknown as AsyncGenerator<never>
    },
    finalChatCompletion() {
      return Promise.resolve({ choices: [{ message: {} }] })
    },
  }
}

function emptyResponsesStream(): FakeResponsesStream {
  return {
    [Symbol.asyncIterator]() {
      return {
        next: async () => ({ done: true, value: undefined as never }),
        [Symbol.asyncIterator]() {
          return this
        },
      } as unknown as AsyncGenerator<never>
    },
    finalResponse() {
      return Promise.resolve({ output: [] })
    },
  }
}

describe("OpenAI and OpenRouter prompt_cache_key", () => {
  test("passes top-level id to OpenRouter requests", async () => {
    let seen: Record<string, unknown> | undefined

    const backend = new TestChatCompletionsBackend({
      chat: {
        completions: {
          stream(args: Record<string, unknown>) {
            seen = args
            return emptyChatStream()
          },
        },
      },
    })

    await backend.createForTest([], makeLectic("project-cache-key"))

    expect(seen?.["prompt_cache_key"]).toBe("project-cache-key")
  })

  test("passes top-level id to responses requests", async () => {
    let seen: Record<string, unknown> | undefined

    const backend = new TestOpenAIBackend({
      responses: {
        stream(args: Record<string, unknown>) {
          seen = args
          return emptyResponsesStream()
        },
      },
    })

    await backend.createForTest([], makeLectic("project-cache-key"))

    expect(seen?.["prompt_cache_key"]).toBe("project-cache-key")
  })

  test("leaves prompt_cache_key undefined when config id is absent", async () => {
    let seen: Record<string, unknown> | undefined

    const backend = new TestChatCompletionsBackend({
      chat: {
        completions: {
          stream(args: Record<string, unknown>) {
            seen = args
            return emptyChatStream()
          },
        },
      },
    })

    await backend.createForTest([], makeLectic())

    expect(seen?.["prompt_cache_key"]).toBeUndefined()
  })
})

describe("OpenAI and OpenRouter reasoning effort", () => {
  test.each(["xhigh", "max"] as const)(
    "passes %s to OpenRouter requests",
    async (effort) => {
      let seen: Record<string, unknown> | undefined
      const backend = new TestChatCompletionsBackend({
        chat: {
          completions: {
            stream(args: Record<string, unknown>) {
              seen = args
              return emptyChatStream()
            },
          },
        },
      })

      await backend.createForTest([], makeLectic(undefined, effort))

      expect(seen?.["reasoning_effort"]).toBe(effort)
    },
  )

  test.each(["xhigh", "max"] as const)(
    "passes %s to Responses requests",
    async (effort) => {
      let seen: Record<string, unknown> | undefined
      const backend = new TestOpenAIBackend({
        responses: {
          stream(args: Record<string, unknown>) {
            seen = args
            return emptyResponsesStream()
          },
        },
      })

      await backend.createForTest([], makeLectic(undefined, effort))

      expect(seen?.["reasoning"]).toEqual({ effort })
    },
  )
})

describe("OpenAI Responses native tools", () => {
  test("uses the current OpenAI web search tool type", async () => {
    let seen: Record<string, unknown> | undefined

    const backend = new TestOpenAIBackend({
      responses: {
        stream(args: Record<string, unknown>) {
          seen = args
          return emptyResponsesStream()
        },
      },
    })

    const lectic = makeLectic()
    lectic.header.interlocutor.tools = [{ native: "search" }]

    await backend.createForTest([], lectic)

    expect(seen?.["tools"]).toContainEqual({ type: "web_search" })
  })
})
