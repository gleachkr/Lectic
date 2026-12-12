import {
  anthropicMaxTokens, anthropicModelFamily, DEFAULT_MAX_TOOL_USE, DEFAULT_MODELS,
} from "../backends/defaults"
import { isOpenAIAstra } from "../backends/modelControls"
import { Messages } from "../constants/messages"
import { LLMProvider as P } from "../types/provider"
import { SERVICE_TIERS } from "../types/serviceTier"
import { THINKING_EFFORTS } from "../types/thinkingEffort"
import { VERBOSITIES } from "../types/verbosity"
import type { ModelContext } from "./utils/provider"
import type { InterlocutorSpec } from "../types/interlocutor"

const descriptions = {
  name: "Speaker name used in `:::Name` blocks, `:ask`, `:aside` and agent tools.",
  prompt: "System prompt. Accepts literal text or a `file:` or `exec:` source.",
  provider: "Backend for this interlocutor. By default, Lectic checks " +
    "API keys in order: anthropic, gemini, openai/chat, openrouter.",
  model: "Model identifier sent to the selected provider.",
  account: "API key or named Codex login. May use a `file:` or `exec:` source. Omit for the default credentials.",
  temperature: "Sampling temperature from 0 to 1. Omit for the provider default.",
  max_tokens: "Output token limit for each response. On Anthropic this includes thinking tokens.",
  max_tool_use: `Tool-use rounds allowed per turn. Default: ${DEFAULT_MAX_TOOL_USE}.`,
  thinking_effort: "Reasoning effort. Omit for the provider default.",
  thinking_budget: "Explicit thinking token budget for Anthropic. Selects budgeted rather than adaptive thinking.",
  verbosity: "Requested answer detail. Omit for the provider default.",
  service_tier: "Requested processing tier. Omit for the provider default.",
  tools: "Tools available to this speaker, including named kits. Defaults to no tools.",
  nocache: "Disable Anthropic prompt cache markers. Default: false. Does not control attachment uploads.",
  upload_cache: "Reuse supported expiring file uploads. Default: true. " +
    "Anthropic Files are workspace-visible and not eligible for zero data retention.",
  hooks: "Event handlers for this speaker, in addition to header hooks.",
  sandbox: "Sandbox for exec tools and local MCP servers. Overrides the header sandbox; individual tools can override it.",
  env: "Environment variables for this speaker’s sources and tools. Accepts a named `use:` reference.",
  output_schema: "Constrain the reply to a JSON schema, inline or from a `file:` or `exec:` source.",
} satisfies Record<keyof Omit<InterlocutorSpec, "registry" | "active_hooks">, string>

export type InterlocutorKey = keyof typeof descriptions
export const INTERLOCUTOR_KEYS = Object.keys(descriptions) as InterlocutorKey[]
export const INTERLOCUTOR_KEY_SET = new Set<string>(INTERLOCUTOR_KEYS)

export function isField(key: unknown): key is InterlocutorKey {
  return typeof key === 'string' && INTERLOCUTOR_KEY_SET.has(key)
}

export const FIELD_VALUES: Partial<Record<InterlocutorKey, readonly string[]>> = {
  provider: Object.values(P),
  thinking_effort: THINKING_EFFORTS,
  verbosity: VERBOSITIES,
  service_tier: SERVICE_TIERS,
  nocache: ['true', 'false'],
  upload_cache: ['true', 'false'],
}

// In addition to backend rules, flag known incompatibilities of the new
// defaults. Don't guess capabilities for other models or compatible APIs.
export function fieldProblem(
  { provider: p, model }: ModelContext, key: InterlocutorKey, value?: unknown,
): { severity: 'warning' | 'error', message: string } | undefined {
  if (!p) return
  const anthropic = p === P.Anthropic || p === P.AnthropicBedrock
  const sonnet55 = anthropic && model && anthropicModelFamily(model) === 'claude-sonnet-5-5'
  const sol62 = (p === P.OpenAIResponses || p === P.OpenAI || p === P.Codex) &&
    model === 'gpt-6.2-sol'
  const ignored = () => ({
    severity: 'warning' as const,
    message: `${key} has no effect with provider ${p}.`,
  })
  const error = (message: string) => ({ severity: 'error' as const, message })
  const msg = Messages.interlocutor
  switch (key) {
    case 'temperature':
      if (sol62) return error('GPT-6.2 Sol does not support temperature. Remove it.')
      return anthropic ? ignored() : undefined
    case 'thinking_budget':
      if (sonnet55) {
        return error('Sonnet 5.5 uses adaptive thinking. Replace thinking_budget with thinking_effort.')
      }
      return anthropic ? undefined : ignored()
    case 'nocache':
      return anthropic ? undefined : ignored()
    case 'account':
      if (p === P.AnthropicBedrock || p === P.Ollama) return ignored()
      break
    case 'upload_cache':
      if (![P.Anthropic, P.OpenAI, P.OpenAIResponses, P.Gemini].includes(p)) return ignored()
      break
    case 'verbosity':
      if (anthropic || p === P.Gemini || p === P.Ollama) return error(msg.verbosityUnsupported(p))
      break
    case 'service_tier':
      if (p === P.AnthropicBedrock || p === P.Ollama) return error(msg.serviceTierUnsupported(p))
      if (anthropic && value === 'flex') return error(msg.serviceTierUnsupported(p, value))
      break
    case 'thinking_effort':
      if ((sonnet55 || sol62) && value === 'none') {
        return error(`${model} does not support thinking_effort 'none'. Use 'low' or omit the field.`)
      }
      if (value === 'persistent' && (p !== P.OpenAIResponses ||
        (model !== undefined && !isOpenAIAstra(p, model)))) {
        return error(Messages.openai.persistentReasoningUnsupported())
      }
      if (p === P.Gemini && (value === 'xhigh' || value === 'max')) {
        return error(msg.thinkingEffortUnsupported(p, value))
      }
  }
}

export function fieldValues(ctx: ModelContext, key: InterlocutorKey) {
  return FIELD_VALUES[key]?.filter(value => !fieldProblem(ctx, key, value))
}

export function fieldDocs(key: InterlocutorKey, ctx: ModelContext, value?: unknown) {
  const parts = [descriptions[key]]
  const problem = fieldProblem(ctx, key, value)
  if (problem) parts.push(`**${problem.message}**`)
  if (ctx.provider && key === 'model') {
    parts.push(`Default for ${ctx.provider}: \`${DEFAULT_MODELS[ctx.provider]}\`.`)
  }
  if (key === 'max_tokens') {
    const anthropic = ctx.provider === P.Anthropic || ctx.provider === P.AnthropicBedrock
    parts.push(anthropic && ctx.model
      ? `Default for this model: ${anthropicMaxTokens(ctx.model).toLocaleString('en-US')}.`
      : 'Default: provider-specific.')
  }
  const options = fieldValues(ctx, key)
  if (options?.includes('persistent')) {
    parts.push('`persistent` requires `openai` with `gpt-6.3-astra` (24-hour deadline).')
  }
  if (options?.length) parts.push(`Values: ${options.map(v => '`' + v + '`').join(', ')}.`)
  return parts.join('\n\n')
}
