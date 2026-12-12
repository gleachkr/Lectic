import { describe, expect, test } from 'bun:test'
import { join } from 'path'
import { remark } from 'remark'
import { DiagnosticSeverity } from 'vscode-languageserver/node'
import { buildBundle } from './analysis'
import { computeCompletions } from './completions'
import { buildDiagnostics } from './diagnostics'
import { computeHover } from './hovers'
import { offsetToPosition } from './positions'
import { withTemporaryLecticConfig } from './utils/testHelpers'

const uri = 'file:///test.lec'
const doc = (fields: string) => `---\ninterlocutor:\n  name: A\n  prompt: hi\n  ${fields}\n---\n`

async function complete(input: string, dir?: string) {
  const text = input.replace('|', '')
  const pos = offsetToPosition(text, input.indexOf('|'))
  return (await computeCompletions(uri, text, pos, dir)) ?? []
}

async function hover(text: string, target: string, dir?: string) {
  const offset = text.indexOf(target)
  expect(offset).toBeGreaterThanOrEqual(0)
  const pos = offsetToPosition(text, offset + target.length - 1)
  const result = await computeHover(text, pos, dir, buildBundle(text))
  if (result && typeof result.contents === 'object' && 'value' in result.contents) {
    return result.contents.value
  }
  return ''
}

describe('provider-aware configuration', () => {
  test('filters properties and prefixes while editing a mapping', async () => {
    const input = doc('provider: anthropic\n  |')
    const items = await complete(input)
    const labels = items.map(i => i.label)
    expect(labels).not.toContain('temperature')
    expect(labels).not.toContain('verbosity')
    expect(labels).not.toContain('thinking_budget')
    expect(items.find(i => i.label === 'max_tokens')?.documentation).toMatchObject({
      value: expect.stringContaining('128,000'),
    })
    expect(await complete(input.replace('|', 'ver|'))).toHaveLength(0)
    expect((await complete(doc('provider: openai\n  ver|'))).map(i => i.label))
      .toEqual(['verbosity'])
  })

  test('filters enum values and inserts valid YAML at the colon', async () => {
    const choices = async (provider: string, key: string) =>
      (await complete(doc(`provider: ${provider}\n  ${key}: |`))).map(i => i.label)
    expect(await choices('gemini', 'thinking_effort')).toEqual(['none', 'low', 'medium', 'high'])
    expect(await choices('openai', 'thinking_effort')).not.toContain('persistent')
    expect(await choices('codex\n  model: gpt-6.3-astra', 'thinking_effort')).not.toContain('persistent')
    expect(await choices('anthropic', 'service_tier')).not.toContain('flex')
    expect(await choices('anthropic/bedrock', 'service_tier')).toEqual([])
    expect(await choices('ollama', 'verbosity')).toEqual([])
    expect(await choices('openrouter', 'verbosity')).toEqual(['low', 'medium', 'high'])
    const items = await complete(doc('provider: gemini\n  upload_cache:|'))
    expect(items.map(i => i.textEdit?.newText)).toEqual([' true', ' false'])
  })

  test('checks thinking controls against defaults but respects model pins', async () => {
    for (const provider of ['anthropic', 'anthropic/bedrock', 'openai', 'codex']) {
      const other = provider.startsWith('anthropic') ? 'thinking_budget: 1024' : 'temperature: 0'
      const input = doc(`provider: ${provider}\n  thinking_effort: |`)
      const options = (await complete(input)).map(i => i.label)
      expect(options).not.toContain('none')
      expect(options).toContain('low')
      const text = input.replace('|', `none\n  ${other}`)
      const issues = await buildDiagnostics(remark().parse(text), text)
      expect(issues.map(d => d.range.start.line).sort((a, b) => a - b)).toEqual([5, 6])
      expect(issues.every(d => d.severity === DiagnosticSeverity.Error)).toBeTrue()
    }
    const pinned = doc('provider: anthropic\n  model: claude-sonnet-4-6\n  |')
    expect((await complete(pinned)).map(i => i.label)).toContain('thinking_budget')
    expect(await hover(pinned.replace('|', 'max_tokens: 100'), 'max_tokens')).toContain('32,000')
    const sol = doc('provider: openai')
    expect(await hover(sol, 'name: A')).toContain('gpt-6.2-sol` (default)')
  })

  test('offers only Responses for OpenAI and rejects the old provider', async () => {
    const items = await complete(doc('provider: openai|'))
    expect(items.map(i => i.label)).toEqual(['openai'])
    const text = doc('provider: openai/chat')
    const issues = await buildDiagnostics(remark().parse(text), text)
    expect(issues).toContainEqual(expect.objectContaining({
      severity: DiagnosticSeverity.Error,
      message: expect.stringContaining('provider'),
    }))
  })

  test('uses inherited models by name rather than local array index', async () => {
    await withTemporaryLecticConfig(async dir => {
      await Bun.write(join(dir, 'lectic.yaml'), `interlocutors:
  - {name: Other, prompt: hi, provider: gemini}
  - {name: A, prompt: hi, provider: openai, model: gpt-6.3-astra}`)
      const input = `---\ninterlocutors:\n  - name: A\n    thinking_effort: p|\n---\n`
      expect((await complete(input)).map(i => i.label)).toEqual(['persistent'])
      const text = input.replace('p|', 'persistent')
      expect(await buildDiagnostics(remark().parse(text), text)).toEqual([])
    })
  })

  test('distinguishes rejected and ignored settings at their scalar values', async () => {
    const text = doc(`provider: anthropic
  temperature: 0.5 # keep for other providers
  verbosity: low
  service_tier: flex
  thinking_effort: persistent
  env:
    verbosity: low`)
    const diags = await buildDiagnostics(remark().parse(text), text)
    diags.sort((a, b) => a.range.start.line - b.range.start.line)
    expect(diags.map(d => [d.range.start.line, d.severity])).toEqual([
      [5, DiagnosticSeverity.Warning], [6, DiagnosticSeverity.Error],
      [7, DiagnosticSeverity.Error], [8, DiagnosticSeverity.Error],
    ])
    expect(diags[0].range.end).toEqual({ line: 5, character: 18 })
    expect(diags[0].message).toContain('no effect')
    expect(diags[3].message).toContain('gpt-6.3-astra')
    expect(await hover(text, 'temperature')).toContain('no effect')
    expect(await hover(text, 'service_tier')).not.toContain('`flex`')
  })

  test('reports conflicts inherited across provider changes on the override', async () => {
    await withTemporaryLecticConfig(async dir => {
      await Bun.write(join(dir, 'lectic.yaml'), `interlocutor:
  name: A
  prompt: hi
  provider: openai
  verbosity: high`)
      const text = `---\ninterlocutor:\n  provider: gemini\n---\n`
      const issues = await buildDiagnostics(remark().parse(text), text)
      expect(issues).toHaveLength(1)
      expect(issues[0].range.start.line).toBe(2)
      expect(issues[0].message).toContain('Inherited verbosity')
    })
  })

  test('does not stack compatibility errors on invalid fields or guess a bad provider', async () => {
    for (const fields of ['provider: anthropic\n  verbosity: invalid',
      'provider: typo\n  verbosity: low']) {
      const text = doc(fields)
      expect(await buildDiagnostics(remark().parse(text), text)).toHaveLength(1)
    }
  })
})

describe('effective configuration hover', () => {
  test('shows real source lines, defaults, expanded kits and hooks without loading values', async () => {
    await withTemporaryLecticConfig(async dir => {
      const marker = join(dir, 'unexpected')
      await Bun.write(join(dir, 'base.yaml'), `# original line numbers

interlocutors:
  - name: Dixie
    prompt: file:local:./private.txt
    provider: anthropic
    model: claude-sonnet-4-6
    account: exec:touch ${marker}
    env: {KEY: secret}
    tools: [{kit: outer}, {kit: inner}]
    hooks: [{on: run_start, do: hidden}]
kits:
  - name: outer
    tools: [{kit: inner}, {exec: hidden}]
  - name: inner
    tools: [{exec: hidden}]
`)
      await Bun.write(join(dir, 'lectic.yaml'), `imports: [./base.yaml]
interlocutors:
  - name: Dixie
    model: claude-opus-5-5
hooks: [{on: run_end, do: hidden}]
`)
      const text = `---
interlocutor:
  name: Dixie
  thinking_effort: high
  tools: [{agent: Dixie}]
---

:ask[Dixie] :aside[Dixie]

:::Dixie

Good morning.

:::
`
      const summary = await hover(text, 'name: Dixie', dir)
      expect(summary).toContain('claude-opus-5-5')
      expect(summary).toContain('128,000 (default)')
      expect(summary).toContain('Thinking effort: `high`')
      expect(summary).toContain('Tools (3): `exec`, `exec`, `agent: Dixie`')
      expect(summary).toContain('Speaker hooks (1): `on run_start`')
      expect(summary).toContain('Global hooks (1): `on run_end`')
      expect(summary).toContain('Sandbox default: none')
      expect(summary).toContain('base.yaml:4')
      expect(summary).toContain('lectic.yaml:3')
      expect(summary).toContain('this document:3')
      expect(summary).not.toMatch(/private|unexpected|secret|hidden/)
      for (const target of ['agent: Dixie', ':ask[Dixie', ':aside[Dixie', ':::Dixie']) {
        expect(await hover(text, target, dir)).toBe(summary)
      }
      expect(await hover(text, 'Good morning', dir)).toBe('')
      expect(await Bun.file(marker).exists()).toBeFalse()
    })
  })

  test('lists names, kit overrides and the exact inherited sandbox reference', async () => {
    await withTemporaryLecticConfig(async dir => {
      await Bun.write(join(dir, 'lectic.yaml'), `sandbox_defs:
  - {name: first, sandbox: private-wrapper}
  - {name: second, sandbox: private-wrapper}
  - {name: off, sandbox: ""}
sandbox: {use: first}
hook_defs:
  - {name: audit, on: tool_use_pre, do: private-command}
hooks: [{use: audit}]
kits:
  - name: dev
    tools:
      - {name: files, mcp_command: private-server, sandbox: ""}
      - {name: build, exec: private-exec, sandbox: {use: first}}
interlocutors:
  - name: A
    prompt: hi
    sandbox: {use: second}
    tools: [{kit: dev}, {native: search}]
`)
      const text = doc(`hooks: [{name: verify, on: run_end, do: private-command}]
  tools: [{name: run, exec: private-exec, sandbox: {use: off}}]`)
      const summary = await hover(text, 'name: A', dir)
      expect(summary).toContain('Sandbox default: `second` (speaker)')
      expect(summary).toContain('Sandbox overrides (3): `files (MCP) → disabled`, `build → first`, `run → off (disabled)`')
      expect(summary).toContain('Tools (4): `files (MCP)`, `build`, `native: search`, `run`')
      expect(summary).toContain('Speaker hooks (1): `verify`')
      expect(summary).toContain('Global hooks (1): `audit`')
      expect(summary).not.toContain('private')
      expect(await hover(doc('sandbox: ""'), 'name: A', dir))
        .toContain('Sandbox default: `disabled` (speaker)')
      const other = doc('provider: gemini').replace('name: A', 'name: B')
      expect(await hover(other, 'name: B', dir)).toContain('Sandbox default: `first` (header)')
    })
  })

  test('bounds long lists and hides commands, arguments and credentials', async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      `{name: t${i}, exec: private, env: {TOKEN: private}}`)
    const text = doc(`sandbox: lectic bwrap --private
  tools: [${many.join(', ')}]
  hooks: [{on: [tool_use_pre, tool_use_post], do: private}]`)
    const summary = await hover(text, 'name: A')
    expect(summary).toContain('Sandbox default: `inline: lectic bwrap` (speaker)')
    expect(summary).toContain('Tools (12): `t0`')
    expect(summary).toContain('`t9`, … (+2 more)')
    expect(summary).toContain('on tool_use_pre/tool_use_post')
    expect(summary).not.toMatch(/private|TOKEN|t10/)
  })

  test('honors explicit overrides, provider defaults and invalid kits', async () => {
    const text = doc(`provider: anthropic/bedrock
  max_tokens: 1234
  tools: [{kit: missing}]`)
    const summary = await hover(text, 'name: A')
    expect(summary).toContain('us.anthropic.claude-sonnet-5-5` (default)')
    expect(summary).toContain('Max output tokens: 1,234\n')
    expect(summary).toContain('unresolved kit')
    expect(await hover(text, 'max_tokens')).toContain('128,000')
  })
})
