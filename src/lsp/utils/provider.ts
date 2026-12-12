import { DEFAULT_MODELS } from "../../backends/defaults"
import { getDefaultProvider, isLLMProvider, type LLMProvider } from "../../types/provider"
import { isObjectRecord } from "../../types/guards"
import {
  mergedHeaderSpecForDocDetailed, type HeaderMergeResult,
} from "../../parsing/parse"

type Mapping = Record<string, unknown>

export type ModelContext = {
  provider?: LLMProvider
  model?: string
}

export function modelContext(fields: Mapping): ModelContext {
  const configured = fields['provider']
  let provider: LLMProvider | undefined
  if (isLLMProvider(configured)) provider = configured
  else if (configured === undefined) {
    try { provider = getDefaultProvider() } catch { /* no key in LSP env */ }
  }
  const model = fields['model']
  return {
    provider,
    model: typeof model === 'string' ? model
      : provider && model === undefined ? DEFAULT_MODELS[provider] : undefined,
  }
}

// Normalization has already merged the matching list entry into the
// singular speaker. LecticHeader uses that speaker even for agent targets.
export function speakerNamed(spec: unknown, name: string): Mapping | undefined {
  if (!isObjectRecord(spec)) return
  const single = spec['interlocutor']
  if (isObjectRecord(single) && single['name'] === name) return single
  const list = spec['interlocutors']
  if (Array.isArray(list)) {
    return list.find((item: unknown) => isObjectRecord(item) && item['name'] === name)
  }
}

// A local list index is not necessarily the merged list index.
export function speakerAtPath(merge: HeaderMergeResult, path: (string | number)[]) {
  const doc = merge.sources.find(s => s.source === 'document')?.parsed
  if (!isObjectRecord(doc)) return
  const list = doc['interlocutors']
  const local: unknown = path[0] === 'interlocutor' ? doc['interlocutor']
    : Array.isArray(list) && typeof path[1] === 'number' ? list[path[1]] : undefined
  if (!isObjectRecord(local)) return
  const name = local['name']
  const fields = typeof name === 'string' ? speakerNamed(merge.spec, name)
    : path[0] === 'interlocutor' && isObjectRecord(merge.spec)
      ? merge.spec['interlocutor'] : undefined
  return { local, fields: isObjectRecord(fields) ? fields : local }
}

// Incomplete use: references can prevent normalization while typing.
export async function inspectHeader(text: string, dir?: string) {
  try { return await mergedHeaderSpecForDocDetailed(text, dir) }
  catch { return undefined }
}
