import { LLMProvider } from "../types/provider"

// Shared by generation and static inspection. Never construct SDK clients
// just to determine a default.
export const DEFAULT_MODELS: Record<LLMProvider, string> = {
  [LLMProvider.Anthropic]: "claude-sonnet-5-5",
  [LLMProvider.AnthropicBedrock]: "us.anthropic.claude-sonnet-5-5",
  // GPT-6.2 Sol requires Responses for tool calling. Keep Chat tool-capable.
  [LLMProvider.OpenAI]: "gpt-5.4",
  [LLMProvider.OpenAIResponses]: "gpt-6.2-sol",
  [LLMProvider.Codex]: "gpt-6.2-sol",
  [LLMProvider.OpenRouter]: "google/gemini-flash-latest",
  [LLMProvider.Ollama]: "llama3.2",
  [LLMProvider.Gemini]: "gemini-flash-latest",
}

export const DEFAULT_MAX_TOOL_USE = 10

// Normalize Bedrock model/profile IDs without changing the ID sent to AWS.
export function anthropicModelFamily(model: string): string {
  return model
    .replace(/^arn:[^:]+:bedrock:[^:]*:[^:]*:(?:foundation-model|inference-profile)\//, "")
    .replace(/^(?:[a-z0-9-]+\.)?anthropic\./, "")
    .replace(/-v\d+:\d+$/, "")
    .replace(/-(?:\d{8}|latest)$/, "")
}

// Claude Code's request defaults, not the models' maximum output sizes.
export function anthropicMaxTokens(model: string): number {
  switch (anthropicModelFamily(model)) {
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
