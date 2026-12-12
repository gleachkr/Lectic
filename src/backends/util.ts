import { DEFAULT_MODELS } from "./defaults"
import { getDefaultProvider, LLMProvider } from "../types/provider"
import type { Backend } from "../types/backend"
import { AnthropicBackend, AnthropicBedrockBackend } from "./anthropic"
import { OpenAIBackend } from "./openai"
import { OpenAIResponsesBackend } from "./openai-responses"
import { CodexBackend } from "./codex"
import { GeminiBackend } from "./gemini"
import type { Interlocutor } from "../types/interlocutor"

export function getBackend(interlocutor: Interlocutor): Backend<unknown, unknown> {
    switch (interlocutor.provider || getDefaultProvider()) {
        case LLMProvider.OpenAI:  return new OpenAIBackend({
            defaultModel: DEFAULT_MODELS[LLMProvider.OpenAI],
            apiKeyEnv: 'OPENAI_API_KEY',
            apiKeyValue: interlocutor.account,
            provider: LLMProvider.OpenAI,
        })
        case LLMProvider.OpenRouter:  return new OpenAIBackend({
            defaultModel: DEFAULT_MODELS[LLMProvider.OpenRouter],
            apiKeyEnv: 'OPENROUTER_API_KEY',
            apiKeyValue: interlocutor.account,
            provider: LLMProvider.OpenRouter,
            url: 'https://openrouter.ai/api/v1'
        })
        case LLMProvider.OpenAIResponses: return new OpenAIResponsesBackend({
            defaultModel: DEFAULT_MODELS[LLMProvider.OpenAIResponses],
            apiKeyEnv: 'OPENAI_API_KEY',
            apiKeyValue: interlocutor.account,
            provider: LLMProvider.OpenAIResponses,
        })
        case LLMProvider.Ollama: return new OpenAIBackend({
            defaultModel: DEFAULT_MODELS[LLMProvider.Ollama],
            apiKeyEnv: 'NO_API_KEY',
            provider: LLMProvider.Ollama,
            url: 'http://localhost:11434/v1' 
            //XXX Make configurable
        })
        case LLMProvider.Anthropic: return new AnthropicBackend(interlocutor.account)
        case LLMProvider.AnthropicBedrock: return new AnthropicBedrockBackend()
        case LLMProvider.Gemini: return new GeminiBackend(interlocutor.account)
        case LLMProvider.Codex: return new CodexBackend(interlocutor.account)
    }
}
