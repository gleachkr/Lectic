import type { Range } from "vscode-languageserver"
import { Range as LspRange } from "vscode-languageserver/node"
import { offsetToPosition } from "./positions"
import { parseYaml, itemsOf, nodeAbsRange, getPair, getValue, stringOf } from "./utils/yamlAst"
import { isObjectRecord } from "../types/guards"

function findHeaderMatch(text: string): RegExpExecArray | null {
  const re = /^---\n([\s\S]*?)\n(?:---|\.\.\.)/m
  return re.exec(text)
}


export type YamlPathRange = {
  path: (string | number)[]
  range: Range
  // Only direct interlocutor properties carry a key range.
  keyRange?: Range
}

type UseTargetRange = {
  kind: "hook" | "env" | "sandbox"
  target: string
  range: Range
}

export type HeaderRangeIndex = {
  headerFullRange: Range,
  headerContentStartOffset: number,
  interlocutorNameRanges: Array<{ name: string, range: Range }>,
  macroNameRanges: Array<{ name: string, range: Range }>,
  kitNameRanges: Array<{ name: string, range: Range }>,
  agentTargetRanges: Array<{ target: string, range: Range }>,
  kitTargetRanges: Array<{ target: string, range: Range }>,
  nativeTypeRanges: Array<{ type: string, range: Range }>,
  useTargetRanges: UseTargetRange[],
  toolItemRanges: Array<{ range: Range }>,
  fieldRanges: YamlPathRange[],
  findRangesByPath: (path: (string | number)[]) => Range[]
}

export function buildHeaderRangeIndex(docText: string): HeaderRangeIndex | null {
  const m = findHeaderMatch(docText)
  if (!m) return null
  const yamlText = m[1] ?? ""
  const headerStart = m.index
  const contentStart = headerStart + 4 /* ---\n */
  const headerEnd = headerStart + (m[0]?.length ?? 0)
  const headerFullRange = LspRange.create(
    offsetToPosition(docText, headerStart),
    offsetToPosition(docText, headerEnd)
  )

  const doc = parseYaml(yamlText)

  const interlocutorNameRanges: Array<{ name: string, range: Range }> = []
  const macroNameRanges: Array<{ name: string, range: Range }> = []
  const kitNameRanges: Array<{ name: string, range: Range }> = []
  const agentTargetRanges: Array<{ target: string, range: Range }> = []
  const kitTargetRanges: Array<{ target: string, range: Range }> = []
  const nativeTypeRanges: Array<{ type: string, range: Range }> = []
  const useTargetRanges: UseTargetRange[] = []
  const toolItemRanges: Array<{ range: Range }> = []
  const fieldRanges: YamlPathRange[] = []

  const root = doc.contents

  function pushField(path: (string | number)[], node: unknown, key?: unknown) {
    const r = nodeAbsRange(docText, node, contentStart, !key)
    if (!r) return
    const keyRange = key ? nodeAbsRange(docText, key, contentStart) : null
    fieldRanges.push({ path, range: r, ...(keyRange ? { keyRange } : {}) })
  }

  const pushIf = (map: unknown, key: string, path: (string | number)[]) => {
    const v = getValue(map, key)
    if (v) pushField(path, v)
  }

  function indexUseRef(
    value: unknown,
    kind: "hook" | "env" | "sandbox",
    path: (string | number)[]
  ) {
    if (!isObjectRecord(value)) return

    const useVal = getValue(value, "use")
    if (!useVal) return

    pushField([...path, "use"], useVal)

    const r = nodeAbsRange(docText, useVal, contentStart)
    if (!r) return

    useTargetRanges.push({
      kind,
      target: stringOf(useVal) ?? "",
      range: r,
    })
  }

  function indexHookUses(hooksVal: unknown, basePath: (string | number)[]) {
    const hooks = itemsOf(hooksVal)
    hooks.forEach((entry, i) => {
      if (!isObjectRecord(entry)) return
      pushField([...basePath, i], entry)
      indexUseRef(entry, "hook", [...basePath, i])
    })
  }

  function indexTools(toolsVal: unknown, basePath: (string | number)[]) {
    if (toolsVal) pushField([...basePath, 'tools'], toolsVal)
    const tools = itemsOf(toolsVal)
    tools.forEach((t, i) => {
      const itemRange = nodeAbsRange(docText, t, contentStart)
      if (itemRange) toolItemRanges.push({ range: itemRange })
      pushField([...basePath, 'tools', i], t)

      // agent: always record field range if present; record target when scalar
      const aval = getValue(t, 'agent')
      if (aval) pushField([...basePath, 'tools', i, 'agent'], aval)
      const agent = stringOf(aval)
      if (agent) {
        const r = nodeAbsRange(docText, aval, contentStart)
        if (r) agentTargetRanges.push({ target: agent, range: r })
      }

      // kit: always record field range; record target when scalar
      const bval = getValue(t, 'kit')
      if (bval) pushField([...basePath, 'tools', i, 'kit'], bval)
      const kit = stringOf(bval)
      if (kit) {
        const r = nodeAbsRange(docText, bval, contentStart)
        if (r) kitTargetRanges.push({ target: kit, range: r })
      }

      // native: always record field range; record type when scalar
      const nval = getValue(t, 'native')
      if (nval) pushField([...basePath, 'tools', i, 'native'], nval)
      const ntype = stringOf(nval)
      if (ntype) {
        const r = nodeAbsRange(docText, nval, contentStart)
        if (r) nativeTypeRanges.push({ type: ntype, range: r })
      }

      const hooksVal = getValue(t, 'hooks')
      if (hooksVal) {
        pushField([...basePath, 'tools', i, 'hooks'], hooksVal)
        indexHookUses(hooksVal, [...basePath, 'tools', i, 'hooks'])
      }

      const envVal = getValue(t, 'env')
      if (envVal) {
        pushField([...basePath, 'tools', i, 'env'], envVal)
        indexUseRef(envVal, 'env', [...basePath, 'tools', i, 'env'])
      }

      const sandboxVal = getValue(t, 'sandbox')
      if (sandboxVal) {
        pushField([...basePath, 'tools', i, 'sandbox'], sandboxVal)
        indexUseRef(
          sandboxVal,
          'sandbox',
          [...basePath, 'tools', i, 'sandbox']
        )
      }
    })
  }

  function indexInterlocutor(map: unknown, basePath: (string | number)[]) {
    if (!isObjectRecord(map)) return
    pushField(basePath, map)

    let toolsVal: unknown = undefined

    const items = itemsOf(map)
    items.forEach((pair) => {
      if (!isObjectRecord(pair)) return
      const keyNode = (pair as { [k: string]: unknown })['key']
      const valueNode = (pair as { [k: string]: unknown })['value']
      const key = stringOf(keyNode)
      if (!key) return

      if (key === 'name') {
        const name = stringOf(valueNode)
        if (name) {
          const r = nodeAbsRange(docText, valueNode, contentStart)
          if (r) interlocutorNameRanges.push({ name, range: r })
        }
      } else if (key === 'tools') {
        toolsVal = valueNode
      } else if (key === 'sandbox') {
        indexUseRef(valueNode, 'sandbox', [...basePath, key])
      } else if (key === 'hooks') {
        indexHookUses(valueNode, [...basePath, key])
      } else if (key === 'env') {
        indexUseRef(valueNode, 'env', [...basePath, key])
      }

      pushField([...basePath, key], valueNode, keyNode)
    })

    if (toolsVal !== undefined) {
      indexTools(toolsVal, basePath)
    }
  }

  // single interlocutor
  const single = getPair(root, 'interlocutor')?.value
  if (isObjectRecord(single)) {
    indexInterlocutor(single, ['interlocutor'])
  }

  // interlocutors list
  const listVal = getPair(root, 'interlocutors')?.value
  if (listVal) pushField(['interlocutors'], listVal)
  const listItems = itemsOf(listVal)
  listItems.forEach((itMap, idx) => {
    indexInterlocutor(itMap, ['interlocutors', idx])
  })

  // macros list
  const macrosVal = getPair(root, 'macros')?.value
  if (macrosVal) pushField(['macros'], macrosVal)
  const macroItems = itemsOf(macrosVal)
  macroItems.forEach((mMap, i) => {
    if (isObjectRecord(mMap)) {
      pushField(['macros', i], mMap)
      const val = getValue(mMap, 'name')
      const name = stringOf(val)
      if (name) {
        const r = nodeAbsRange(docText, val, contentStart)
        if (r) macroNameRanges.push({ name, range: r })
        pushField(['macros', i, 'name'], val)
      }
      pushIf(mMap, 'expansion', ['macros', i, 'expansion'])
      pushIf(mMap, 'pre', ['macros', i, 'pre'])
      pushIf(mMap, 'post', ['macros', i, 'post'])
      pushIf(mMap, 'env', ['macros', i, 'env'])
      const macroEnvVal = getValue(mMap, 'env')
      if (macroEnvVal) {
        indexUseRef(macroEnvVal, 'env', ['macros', i, 'env'])
      }
      pushIf(mMap, 'description', ['macros', i, 'description'])
      pushIf(mMap, 'completions', ['macros', i, 'completions'])
      pushIf(
        mMap,
        'completion_trigger',
        ['macros', i, 'completion_trigger']
      )

      const completionsVal = getValue(mMap, 'completions')
      const completionItems = itemsOf(completionsVal)
      completionItems.forEach((entry, j) => {
        if (!isObjectRecord(entry)) return
        pushIf(entry, 'completion', ['macros', i, 'completions', j, 'completion'])
        pushIf(entry, 'detail', ['macros', i, 'completions', j, 'detail'])
        pushIf(
          entry,
          'documentation',
          ['macros', i, 'completions', j, 'documentation']
        )
        pushIf(
          entry,
          'label_description',
          ['macros', i, 'completions', j, 'label_description']
        )
      })
    }
  })

  // kits list
  const kitsVal = getPair(root, 'kits')?.value
  if (kitsVal) pushField(['kits'], kitsVal)
  const kitItems = itemsOf(kitsVal)
  kitItems.forEach((kMap, i) => {
    if (isObjectRecord(kMap)) {
      pushField(['kits', i], kMap)
      const val = getValue(kMap, 'name')
      const name = stringOf(val)
      if (name) {
        const r = nodeAbsRange(docText, val, contentStart)
        if (r) kitNameRanges.push({ name, range: r })
        pushField(['kits', i, 'name'], val)
      }
      pushIf(kMap, 'description', ['kits', i, 'description'])

      const kt = getValue(kMap, 'tools')
      if (kt) indexTools(kt, ['kits', i])
    }
  })

  const rootIdVal = getPair(root, 'id')?.value
  if (rootIdVal) {
    pushField(['id'], rootIdVal)
  }

  // top-level sandbox
  const rootSandboxVal = getPair(root, 'sandbox')?.value
  if (rootSandboxVal) {
    pushField(['sandbox'], rootSandboxVal)
    indexUseRef(rootSandboxVal, 'sandbox', ['sandbox'])
  }

  // hooks list
  const hooksVal = getPair(root, 'hooks')?.value
  if (hooksVal) {
    pushField(['hooks'], hooksVal)
  }
  const hookItems = itemsOf(hooksVal)
  hookItems.forEach((hMap, i) => {
    if (isObjectRecord(hMap)) {
      pushField(['hooks', i], hMap)
      indexUseRef(hMap, 'hook', ['hooks', i])
      pushIf(hMap, 'on', ['hooks', i, 'on'])
      pushIf(hMap, 'do', ['hooks', i, 'do'])

      const hookEnv = getValue(hMap, 'env')
      if (hookEnv) {
        pushField(['hooks', i, 'env'], hookEnv)
        indexUseRef(hookEnv, 'env', ['hooks', i, 'env'])
      }
    }
  })

  const findRangesByPath = (path: (string | number)[]): Range[] =>
    fieldRanges.filter(fr => samePath(fr.path, path)).map(fr => fr.range)

  return {
    headerFullRange,
    headerContentStartOffset: contentStart,
    interlocutorNameRanges,
    macroNameRanges,
    kitNameRanges,
    agentTargetRanges,
    kitTargetRanges,
    nativeTypeRanges,
    useTargetRanges,
    toolItemRanges,
    fieldRanges,
    findRangesByPath
  }
}

function samePath(a: (string|number)[], b: (string|number)[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
