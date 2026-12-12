import { LLMProvider } from "../types/provider"

// Shared by generation and static inspection. Never construct SDK clients
// just to determine a default.
export const DEFAULT_MODELS: Record<LLMProvider, string> = {
  [LLMProvider.Anthropic]: "claude-sonnet-4-6",
  [LLMProvider.AnthropicBedrock]: "us.anthropic.claude-sonnet-4-20250514-v1:0",
  [LLMProvider.OpenAI]: "gpt-5.4",
  [LLMProvider.OpenAIResponses]: "gpt-5.4",
  [LLMProvider.Codex]: "gpt-5.4",
  [LLMProvider.OpenRouter]: "google/gemini-flash-latest",
  [LLMProvider.Ollama]: "llama3.2",
  [LLMProvider.Gemini]: "gemini-flash-latest",
}

export const DEFAULT_MAX_TOOL_USE = 10

// Claude Code's request defaults, not the models' maximum output sizes.
// Normalize Bedrock model/profile IDs without changing the ID sent to AWS.
export function anthropicMaxTokens(model: string): number {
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
