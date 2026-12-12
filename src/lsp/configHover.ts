import type { Hover, Position, Range } from "vscode-languageserver"
import { MarkupKind } from "vscode-languageserver/node"
import { anthropicMaxTokens, DEFAULT_MAX_TOOL_USE } from "../backends/defaults"
import type { HeaderMergeResult } from "../parsing/parse"
import { isObjectRecord } from "../types/guards"
import { LecticHeader, type ToolKitSpec } from "../types/lectic"
import { LLMProvider } from "../types/provider"
import type { ResolvedConfigSource } from "../utils/configDiscovery"
import { code } from "./docs"
import { fieldDocs, fieldProblem, isField } from "./interlocutorFields"
import { inspectHeader, modelContext, speakerAtPath, speakerNamed } from "./utils/provider"
import { inRange } from "./utils/range"
import { getValue, itemsOf, nodeAbsRange, parseYaml } from "./utils/yamlAst"
import type { HeaderRangeIndex } from "./yamlRanges"

// Value resolution belongs to LecticHeader. Here we only locate the
// contributing mappings, in merge order: named list, then singular overrides.
function sourcesFor(merge: HeaderMergeResult, name: string) {
  type Layer = { source: ResolvedConfigSource, fields: string[], index?: number }
  const list: Layer[] = []
  const single: Layer[] = []
  for (const source of merge.sources) {
    const root = source.parsed
    if (!isObjectRecord(root)) continue
    const entries = root['interlocutors']
    if (Array.isArray(entries)) {
      entries.forEach((entry: unknown, index) => {
        if (isObjectRecord(entry) && entry['name'] === name) {
          list.push({ source, index, fields: Object.keys(entry).filter(isField) })
        }
      })
    }
    const entry = root['interlocutor']
    if (!isObjectRecord(entry)) continue
    // A change of name replaces rather than extends the previous mapping.
    if ('name' in entry && entry['name'] !== name) single.length = 0
    else if (entry['name'] === name || single.length) {
      single.push({ source, fields: Object.keys(entry).filter(isField) })
    }
  }
  return [...list, ...single].map(({ source, index, fields }, i) => {
    const text = source.originalText ?? source.text
    const root = parseYaml(text).contents
    const mapping = index === undefined ? getValue(root, 'interlocutor')
      : itemsOf(getValue(root, 'interlocutors'))[index]
    const range = nodeAbsRange(text, getValue(mapping, 'name') ?? mapping, 0)
    const line = range ? range.start.line + (source.path ? 1 : 2) : undefined
    const location = (source.path ?? 'this document') + (line ? `:${line}` : '')
    const keys = fields.filter(k => k !== 'name').map(code)
    const label = i === 0 ? 'Defined in' : keys.length ? 'Updated in' : 'Selected in'
    return `- ${label} ${code(location)}` + (keys.length ? ` — ${keys.join(', ')}` : '')
  })
}

function isKit(raw: unknown): raw is ToolKitSpec {
  return isObjectRecord(raw) && typeof raw['name'] === 'string' && Array.isArray(raw['tools'])
}

function countTools(tools: unknown, kits: unknown) {
  if (tools === undefined) return '0'
  if (!Array.isArray(tools)) return 'invalid tools'
  try {
    const definitions = Array.isArray(kits) ? kits.filter(isKit) : []
    return String(LecticHeader.expandTools(tools, definitions).length)
  } catch { return 'unresolved kit' }
}

export function speakerHover(merge: HeaderMergeResult, name: string, range: Range): Hover | null {
  const fields = speakerNamed(merge.spec, name)
  if (!fields || !isObjectRecord(merge.spec)) return null
  const root = merge.spec
  const ctx = modelContext(fields)
  const { provider, model } = ctx
  const anthropic = provider === LLMProvider.Anthropic || provider === LLMProvider.AnthropicBedrock
  const tokens = fields['max_tokens']
  const limit = typeof tokens === 'number' ? tokens
    : anthropic && model ? anthropicMaxTokens(model) : undefined
  const displayedLimit = limit === undefined ? 'provider default'
    : limit.toLocaleString('en-US') + (tokens === undefined ? ' (default)' : '')
  const rounds = fields['max_tool_use']
  const lines = [
    `- Provider: ${provider ? code(provider) : 'unresolved'}${provider && !fields['provider'] ? ' (environment)' : ''}`,
    `- Model: ${model ? code(model) : 'unresolved'}${model && !fields['model'] ? ' (default)' : ''}`,
    `- Max output tokens: ${displayedLimit}`,
  ]
  // Whitelist displayable scalars. Don't dump prompts, environments,
  // schemas, account values, tool arguments, or commands into Markdown.
  for (const key of ['thinking_effort', 'thinking_budget', 'temperature',
    'verbosity', 'service_tier', 'nocache', 'upload_cache'] as const) {
    const value = fields[key]
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue
    const problem = fieldProblem(ctx, key, value)
    const label = key.replace('_', ' ')
    lines.push(`- ${label[0].toUpperCase() + label.slice(1)}: ${code(String(value))}` +
      (problem ? ` (${problem.severity === 'error' ? 'unsupported' : 'ignored'})` : ''))
  }
  const hooks = fields['hooks']
  const global = root['hooks']
  lines.push(`- Tool specs: ${countTools(fields['tools'], root['kits'])}` +
    ` · Max rounds: ${typeof rounds === 'number' ? rounds : `${DEFAULT_MAX_TOOL_USE} (default)`}`)
  lines.push(`- Hooks: ${Array.isArray(hooks) ? hooks.length : 0} speaker, ` +
    `${Array.isArray(global) ? global.length : 0} global`)
  const parts = [`**${code(name)}**`, lines.join('\n'), sourcesFor(merge, name).join('\n')]
  if (merge.errors.length) parts.push('Configuration incomplete. See diagnostics.')
  return { range, contents: { kind: MarkupKind.Markdown, value: parts.join('\n\n') } }
}

export async function configHover(
  text: string, pos: Position, dir: string | undefined, idx: HeaderRangeIndex,
): Promise<Hover | null> {
  const agent = idx.agentTargetRanges.find(a => inRange(pos, a.range))
  const field = idx.fieldRanges.find(f => f.keyRange && (inRange(pos, f.keyRange) ||
    (f.keyRange.start.line === pos.line && inRange(pos, f.range))))
  if (!agent && !field) return null
  const merge = await inspectHeader(text, dir)
  if (agent && merge) return speakerHover(merge, agent.target, agent.range)
  const key = field?.path.at(-1)
  if (!field?.keyRange || !isField(key)) return null
  const onKey = inRange(pos, field.keyRange)
  const speaker = merge && speakerAtPath(merge, field.path)
  const name = speaker?.local['name']
  if (key === 'name' && !onKey && merge && typeof name === 'string') {
    return speakerHover(merge, name, field.range)
  }
  const ctx = speaker ? modelContext(speaker.fields) : {}
  const value = `${code(key)}\n\n${fieldDocs(key, ctx, speaker?.fields[key])}`
  return {
    range: onKey ? field.keyRange : field.range,
    contents: { kind: MarkupKind.Markdown, value },
  }
}
