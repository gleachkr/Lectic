import { describe, test, expect } from "bun:test"
import { buildDiagnostics } from "./diagnostics"
import { remark } from "remark"
import remarkDirective from "remark-directive"

function lines(text: string): string[] { return text.split(/\r?\n/) }
function findDiag(diags: any[], substr: string) {
  return diags.find(d => typeof d?.message === 'string' && d.message.includes(substr))
}

describe("header field diagnostics", () => {
  test("missing prompt points to interlocutor mapping when absent", async () => {
    const text = `---\ninterlocutor:\n  name: A\n# no prompt\n---\nBody\n`
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const d = findDiag(diags, "needs a prompt")
    expect(d).toBeDefined()
    const ls = lines(text)
    const idx = ls.findIndex(l => l.includes("interlocutor:")) + 1 // mapping starts next line
    // name line is where mapping starts effectively; allow either
    expect(d!.range.start.line === idx || d!.range.start.line === idx + 1).toBeTrue()
  })

  test("tools wrong type points to tools value", async () => {
    const text = `---\ninterlocutor:\n  name: A\n  prompt: p\n  tools: nope\n---\nBody\n`
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const d = findDiag(diags, "tools for A need to be given in an array")
    expect(d).toBeDefined()
    const ls = lines(text)
    const idx = ls.findIndex(l => l.includes("tools: nope"))
    expect(d!.range.start.line).toBe(idx)
  })

  test("top-level id wrong type points to its scalar value", async () => {
    const text = `---\nid: 123\ninterlocutor:\n  name: A\n  prompt: p\n---\nBody\n`
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const d = findDiag(diags, "'id' must be a string.")
    expect(d).toBeDefined()
    const ls = lines(text)
    const idx = ls.findIndex(l => l.includes("id: 123"))
    expect(idx).toBeGreaterThanOrEqual(0)
    expect(d!.range.start.line).toBe(idx)
  })

  test("max_tokens wrong type points to its scalar value in list entry", async () => {
    const text = `---\ninterlocutors:\n  - name: Baba\n    prompt: p\n    max_tokens: "abc"\n---\nBody\n`
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const d = findDiag(diags, "max_tokens for Baba wasn't well-formed")
    expect(d).toBeDefined()
    const ls = lines(text)
    const idx = ls.findIndex(l => l.includes("max_tokens: \"abc\""))
    expect(idx).toBeGreaterThan(0)
    expect(d!.range.start.line).toBe(idx)
  })

  test("upload_cache requires an explicit boolean", async () => {
    const text = `---
interlocutors:
  - name: A
    prompt: p
    upload_cache: true
  - name: B
    prompt: p
    upload_cache: "false"
---
Body
`
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const issues = diags.filter(d =>
      typeof d.message === "string" && d.message.includes("upload_cache"))
    expect(issues).toHaveLength(1)
    expect(issues[0].message).toContain("B needs to be a boolean")
    expect(issues[0].range.start.line).toBe(7)
  })

  test("accepts xhigh, max, and persistent thinking efforts", async () => {
    const text = [
      "---",
      "interlocutors:",
      "  - name: A",
      "    prompt: p",
      "    thinking_effort: xhigh",
      "  - name: B",
      "    prompt: p",
      "    thinking_effort: max",
      "  - name: C",
      "    prompt: p",
      "    provider: openai",
      "    model: gpt-6.3-astra",
      "    thinking_effort: persistent",
      "---",
      "Body",
      "",
    ].join("\n")
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    expect(findDiag(diags, "thinking effort")).toBeUndefined()
  })

  test("reports an unknown thinking effort", async () => {
    const text = [
      "---",
      "interlocutor:",
      "  name: A",
      "  prompt: p",
      "  thinking_effort: extreme",
      "---",
      "Body",
      "",
    ].join("\n")
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const diag = findDiag(diags, "thinking effort for A")
    expect(diag).toBeDefined()
    expect(diag!.message).toContain("'xhigh', 'max' or 'persistent'")
  })

  test("accepts verbosity and service tier values", async () => {
    const text = [
      "---",
      "interlocutors:",
      "  - name: A",
      "    prompt: p",
      "    verbosity: low",
      "    service_tier: flex",
      "  - name: B",
      "    prompt: p",
      "    verbosity: high",
      "    service_tier: standard",
      "---",
      "Body",
      "",
    ].join("\n")
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    expect(findDiag(diags, "verbosity for")).toBeUndefined()
    expect(findDiag(diags, "service tier for")).toBeUndefined()
  })

  test("reports unknown verbosity and service tier values", async () => {
    const text = [
      "---",
      "interlocutor:",
      "  name: A",
      "  prompt: p",
      "  verbosity: extreme",
      "  service_tier: turbo",
      "---",
      "Body",
      "",
    ].join("\n")
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const verbosity = findDiag(diags, "verbosity for A")
    const serviceTier = findDiag(diags, "service tier for A")
    expect(verbosity?.message).toContain("'low', 'medium' or 'high'")
    expect(serviceTier?.message).toContain("'flex' or 'priority'")
  })

  test("unknown interlocutor property warns on its value", async () => {
    const text = `---\ninterlocutor:\n  name: A\n  prompt: p\n  mood: cheerful\n---\nBody\n`
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const d = findDiag(diags, "Unknown property \"mood\"")
    expect(d).toBeDefined()
    const ls = lines(text)
    const idx = ls.findIndex(l => l.includes("mood: cheerful"))
    expect(idx).toBeGreaterThan(0)
    expect(d!.range.start.line).toBe(idx)
  })

  test("output_schema invalid points to its value", async () => {
    const text = `---\ninterlocutor:\n  name: A\n  prompt: p\n  output_schema: 123\n---\nBody\n`
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const d = findDiag(diags, "output_schema for A wasn't well-formed")
    expect(d).toBeDefined()
    const ls = lines(text)
    const idx = ls.findIndex(l => l.includes("output_schema: 123"))
    expect(idx).toBeGreaterThan(0)
    expect(d!.range.start.line).toBe(idx)
  })


  test("account invalid points to its value", async () => {
    const text = `---\ninterlocutor:\n  name: A\n  prompt: p\n  account: 123\n---\nBody\n`
    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const d = findDiag(diags, "account for A wasn't well-formed")
    expect(d).toBeDefined()
    const ls = lines(text)
    const idx = ls.findIndex(l => l.includes("account: 123"))
    expect(idx).toBeGreaterThan(0)
    expect(d!.range.start.line).toBe(idx)
  })

  test("output_schema accepts file: and exec: source strings", async () => {
    const text = [
      "---",
      "interlocutor:",
      "  name: A",
      "  prompt: p",
      "  output_schema: file:./schema.json",
      "interlocutors:",
      "  - name: B",
      "    prompt: p",
      "    output_schema: exec:echo '{\"type\":\"object\",\"properties\":{},\"required\":[]}'",
      "---",
      "Body",
      "",
    ].join("\n")

    const ast = remark().use(remarkDirective).parse(text)
    const diags = await buildDiagnostics(ast, text, undefined)
    const d = findDiag(diags, "output_schema for")
    expect(d).toBeUndefined()
  })
})
