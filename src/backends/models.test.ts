import { describe, test, expect } from "bun:test"
import { AnthropicBackend, AnthropicBedrockBackend } from "./anthropic"
import { GeminiBackend } from "./gemini"
import { ChatCompletionsBackend } from "./chat-completions"
import { OpenAIBackend } from "./openai"
import { LLMProvider } from "../types/provider"
import { getBackend } from "./util"

function asyncIterableFrom<T>(items: T[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const it of items) yield it
    }
  }
}

test.each([
  { provider: LLMProvider.Anthropic, model: "claude-sonnet-5-5" },
  { provider: LLMProvider.AnthropicBedrock, model: "us.anthropic.claude-sonnet-5-5" },
  { provider: LLMProvider.OpenAI, model: "gpt-6.2-sol" },
  { provider: LLMProvider.Codex, model: "gpt-6.2-sol" },
  { provider: LLMProvider.OpenRouter, model: "google/gemini-flash-latest" },
  { provider: LLMProvider.Ollama, model: "llama3.2" },
])("$provider defaults to $model", ({ provider, model }) => {
  const backend = getBackend({ provider, name: "Assistant", prompt: "Hi" })
  expect(backend.defaultModel).toBe(model)
})

describe("backend model listing", () => {
  test("Anthropic models.list supports async iteration", async () => {
    const anthropic = new AnthropicBackend()
    const orig = anthropic.client
    try {
      (anthropic as any).client = {
        models: {
          list: async () => asyncIterableFrom([ { id: "claude-3-haiku-20240307" }, { id: "claude-3-5-sonnet" } ])
        }
      }
      const ids = await anthropic.listModels()
      expect(ids).toEqual(["claude-3-haiku-20240307", "claude-3-5-sonnet"])
    } finally {
      anthropic.client = orig
    }
  })

  test("Gemini models.list supports async iteration", async () => {
    const backend = new GeminiBackend()
    const orig = backend.client
    try {
      ;(backend as any).client = {
        models: {
          list: async () =>
            asyncIterableFrom([
              {
                name: "gemini-2.5-flash",
                supportedActions: ["generateContent"],
              },
              {
                name: "gemini-1.5-pro",
                supportedActions: ["generateContent"],
              },
            ]),
        },
      }
      const ids = await backend.listModels()
      expect(ids).toEqual(["gemini-2.5-flash", "gemini-1.5-pro"])
    } finally {
      backend.client = orig
    }
  })

  test("OpenRouter backend uses async iterable page", async () => {
    const backend = getBackend({
      name: "Assistant", prompt: "Hi", provider: LLMProvider.OpenRouter,
    })
    expect(backend).toBeInstanceOf(ChatCompletionsBackend)
    const fakeClient = {
      models: {
        list: async () => asyncIterableFrom([ { id: "gpt-4o-mini" }, { id: "gpt-4o" } ])
      }
    }
    try {
      Object.defineProperty(backend as any, "client", { get: () => fakeClient, configurable: true })
      const ids = await backend.listModels()
      expect(ids).toEqual(["gpt-4o-mini", "gpt-4o"])
    } finally {
      // Remove instance override to fall back to prototype getter
      delete (backend as any).client
    }
  })

  test("OpenAI Responses backend uses async iterable page", async () => {
    const backend = new OpenAIBackend({
      apiKeyEnv: "OPENAI_API_KEY",
      provider: LLMProvider.OpenAI,
      defaultModel: "gpt-4o-mini"
    })
    const fakeClient = {
      models: {
        list: async () => asyncIterableFrom([ { id: "gpt-4o-mini" } ])
      }
    }
    try {
      Object.defineProperty(backend as any, "client", { get: () => fakeClient, configurable: true })
      const ids = await backend.listModels()
      expect(ids).toEqual(["gpt-4o-mini"])
    } finally {
      delete (backend as any).client
    }
  })

  test("Anthropic Bedrock returns empty list", async () => {
    const anthropic = new AnthropicBedrockBackend
    const ids = await anthropic.listModels()
    expect(ids).toEqual([])
  })
})
