import { formatThinkingEfforts } from "../types/thinkingEffort"
import { formatVerbosities } from "../types/verbosity"
import { formatServiceTiers } from "../types/serviceTier"

// Centralized diagnostic and validation messages used by runtime
// validators and the LSP diagnostics pass. Keep text identical so
// tests and UX remain consistent.

export const Messages = {
  // Interlocutor
  interlocutor: {
    nameMissing: () =>
      "An interlocutor is missing a name. The name needs to be a string.",
    promptMissing: (name: string) =>
      `Interlocutor ${name} needs a prompt. The prompt needs to be a string.`,
    modelType: (name: string) =>
      `The model type for ${name} needs to be a string`,
    providerEnum: (name: string) =>
      `The provider for ${name} wasn't recognized.`,
    maxTokensType: (name: string) =>
      `The max_tokens for ${name} wasn't well-formed, it needs to be a number.`,
    maxToolUseType: (name: string) =>
      `The max_tool_use for ${name} wasn't well-formed, it needs to be a number.`,
    nocacheType: (name: string) =>
      `The nocache option for ${name} wasn't well-formed, it needs to be a boolean.`,
    uploadCacheType: (name: string) =>
      `The upload_cache option for ${name} needs to be a boolean.`,
    temperatureType: (name: string) =>
      `The temperature for ${name} wasn't well-formed, it needs to be a number.`,
    temperatureRange: (name: string) =>
      `The temperature for ${name} wasn't well-formed, it needs to between 1 and 0.`,
    thinkingBudgetType: (name: string) =>
      `The thinking budget for ${name} wasn't well-formed, it needs to be a whole number.`,
    thinkingEffortType: (name: string) =>
      `The thinking effort for ${name} wasn't well-formed, it needs to be ` +
      `one of ${formatThinkingEfforts()}.`,
    thinkingEffortUnsupported: (provider: string, effort: string) =>
      `The ${provider} provider does not support thinking_effort '${effort}'.`,
    verbosityType: (name: string) =>
      `The verbosity for ${name} wasn't well-formed, it needs to be ` +
      `one of ${formatVerbosities()}.`,
    verbosityUnsupported: (provider: string) =>
      `The ${provider} provider does not support verbosity.`,
    serviceTierType: (name: string) =>
      `The service tier for ${name} wasn't well-formed, it needs to be ` +
      `one of ${formatServiceTiers()}.`,
    serviceTierUnsupported: (provider: string, tier?: string) =>
      tier === undefined
        ? `The ${provider} provider does not support service_tier.`
        : `The ${provider} provider does not support service_tier '${tier}'.`,
    accountType: (name: string) =>
      `The account for ${name} wasn't well-formed, it needs to be a string.`,
    sandboxType: (name: string) =>
      `The sandbox for ${name} wasn't well-formed, it needs to be a string.`,
    envType: (name: string) =>
      `The env for ${name} wasn't well-formed, it needs to be an object ` +
      `whose values are strings.`,
    outputSchemaInvalid: (name: string, msg: string) =>
      `The output_schema for ${name} wasn't well-formed: ${msg}`,
    outputSchemaSourceType: () =>
      `String output_schema values must start with "file:" or "exec:".`,
    toolsType: (name: string) =>
      `The tools for ${name} need to be given in an array.`,
    toolsItems: (name: string) =>
      `One or more tools for ${name} weren't properly specified`,
    hooksType: (name: string) =>
      `The hooks for ${name} need to be given in an array.`,
    hooksItems: (name: string) =>
      `One or more hooks for ${name} weren't properly specified`,
    unknownField: (name: string, field: string) =>
      `Unknown property "${field}" on interlocutor ${name}.`,
    // Broader constructor guard messages (runtime-only)
    baseNeedsNamePrompt: (raw: unknown) =>
      `Interlocutor needs to be given with at least name and prompt fields. Got ${raw} instead.`,
    baseNull: () => `Something went wrong, got null for interlocutor`,
  },

  openai: {
    persistentReasoningUnsupported: () =>
      "thinking_effort 'persistent' requires provider: openai and model: gpt-6.3-astra.",
    reasoningDeadlineExceeded: () =>
      "OpenAI's persistent reasoning deadline expired. The response is incomplete.",
  },

  anthropic: {
    maxTokensReached: (hasText: boolean) =>
      (hasText
        ? "Anthropic reached the max_tokens limit. The response is incomplete."
        : "Anthropic reached the max_tokens limit before returning any text.") +
      "\nRaise max_tokens or lower thinking_effort if your model supports it.",
  },

  // Macro
  macro: {
    nameMissing: () => `Macro needs to be given with a "name" field.`,
    expansionMissing: () =>
      `Macro needs to be given with an "expansion", "pre", or "post" field.`,
    envType: () => `The "env" field of a macro must be an object.`,
    descriptionType: () =>
      `The "description" field of a macro must be a string.`,
    completionsType: () =>
      `The "completions" field of a macro must be a string or array.`,
    completionItemType: () =>
      `Each macro completion item must be an object with a string "completion" field.`,
    completionItemDetailType: () =>
      `The "detail" field of a macro completion item must be a string.`,
    completionItemDocumentationType: () =>
      `The "documentation" field of a macro completion item must be a string.`,
    completionItemLabelDescriptionType: () =>
      `The "label_description" field of a macro completion item must be a string.`,
    completionTriggerType: () =>
      `The "completion_trigger" field of a macro must be "auto" or "manual".`,
    completionSourceType: () =>
      `String macro completions must start with "file:" or "exec:".`,
    baseNeedsNameExpansion: (raw: unknown) =>
      `Macro needs to be given with "name" and at least one of "expansion", "pre", or "post". Got ${raw} instead.`,
    baseNull: () => `Something went wrong, got null for macro`,
  },

  // Hook
  hook: {
    onMissing: () => `Hook needs to be given with an "on" field.`,
    onType: () =>
      `The "on" field of a hook must be a string or array of strings.`,
    onValue: (allowed: string[]) =>
      `Hook "on" needs to be one of ${allowed.join(", ")}.`,
    doMissing: () => `Hook needs to be given with a "do" field.`,
    envType: () => `The "env" field of a hook must be an object.`,
    nameType: () => `The "name" field of a hook must be a string.`,
    iconType: () => `The "icon" field of a hook must be a string.`,
    inlineAsType: () =>
      `The "inline_as" field of a hook must be "attachment" or ` +
      `"comment".`,
    allowFailureType: () =>
      `The "allow_failure" field of a hook must be a boolean.`,
    modeType: () =>
      `The "mode" field of a hook must be "sync", ` +
      `"background", or "detached".`,
    modeInline: () =>
      `Only hooks with "mode: sync" can set "inline: true".`,
    baseNeedsOnDo: (raw: unknown) =>
      `Hook needs to be given with at least "on" and "do" fields. Got ${raw} instead.`,
    baseNull: () => `Something went wrong, got null for hook`,
  },

  // Bundle
  kit: {
    nameMissing: () => `Kit needs to be given with a "name" field.`,
    toolsMissing: (name: string) =>
      `The kit ${name} needs a tools field.`,
    toolsType: (name: string) =>
      `The tools field of kit ${name} needs to be an array.`,
    toolsItems: (name: string) =>
      `One or more tools in kit ${name} weren't properly specified`,
    descriptionType: () =>
      `The "description" field of a kit must be a string.`,
    baseNeedsNameTools: (raw: unknown) =>
      `Kit needs to be given with at least "name" and "tools" fields. Got ${raw} instead.`,
    baseNull: () => `Something went wrong, got null for kit`,
    unknownReference: (kit: string) =>
      `Unknown kit reference: ${kit}`,
    cycle: (kit: string) =>
      `Kit expansion cycle detected at ${kit}`
  },

  // Header
  header: {
    baseNull: () => `Header cannot be null.`,
    baseType: () => `Header must be an object.`,
    missingInterlocutor: () =>
      `Header must have either an 'interlocutor' or ` +
      `'interlocutors' field.`,
    idType: () => `'id' must be a string.`,
    interlocutorsType: () => `'interlocutors' must be an array.`,
    interlocutorsEmpty: () => `'interlocutors' array cannot be empty.`,
    macrosType: () => `'macros' must be an array.`,
    sandboxType: () => `'sandbox' must be a string.`,
    hooksType: () => `'hooks' must be an array.`,
    kitsType: () => `'kits' must be an array.`
  }
} as const
