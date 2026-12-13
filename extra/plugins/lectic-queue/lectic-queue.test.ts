import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runHooks } from "../../../src/types/backend"
import { Hook, isHookSpecList } from "../../../src/types/hook"
import { inlineRecordNotFinal } from "../../../src/types/inlineAttachment"
import { rewriteLocalInNode } from "../../../src/utils/localPath"

const script = join(import.meta.dir, "lectic-queue.ts")
let root: string
let env: Record<string, string>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lectic-queue-"))
  env = {
    PATH: `${root}:${process.env["PATH"]}`,
    LECTIC_STATE: join(root, "state"),
    LECTIC_FILE: join(root, "draft file.lec"),
    LECTIC_CACHE: join(root, "cache"),
    LECTIC_RUNTIME: import.meta.dir,
    TEST_BUN: process.execPath,
    TEST_SCRIPT: script,
  }
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function run(args: string[], input = "", cmd = [process.execPath, script]) {
  const proc = Bun.spawnSync([...cmd, ...args], {
    env, cwd: root, stdin: new Blob([input]),
  })
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  }
}

function queue(...args: string[]) {
  const { code, stderr, stdout } = run(args)
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  return stdout
}

function setEditor(body: string) {
  env["EDITOR"] = "sh ./editor.sh"
  writeFileSync(join(root, "editor.sh"), `set -eu\n${body}\n`)
}

describe("lectic queue", () => {
  test("never guesses a document and skips hooks on anonymous input", () => {
    delete env["LECTIC_FILE"]
    expect(queue("--help")).toContain("lectic queue [FILE] MESSAGE")
    expect(queue("--drain")).toBe("")
    expect(run(["hello"]).stderr).toContain("LECTIC_FILE")
    expect(run(["--clear"]).code).toBe(1)
    expect(run(["foo.lec", " "]).code).toBe(1)
    expect(run(["foo.lec", "--stdin"], "\n").code).toBe(1)
    expect(run(["foo.lec", "--drain", "--list"]).code).toBe(1)
    expect(run(["--unknown"]).code).toBe(1)
    expect(queue("foo.lec", "--list")).toBe("")
    expect(existsSync(env["LECTIC_STATE"])).toBe(false)
  })

  test("canonical paths, unsaved files, explicit targets and clear", () => {
    symlinkSync(root, join(root, "alias"))
    queue("alias/draft file.lec", "same file")
    queue("other.lec", "other file")
    expect(existsSync(env["LECTIC_FILE"])).toBe(false)
    writeFileSync(env["LECTIC_FILE"], "saved")
    symlinkSync(env["LECTIC_FILE"], join(root, "link.lec"))
    expect(queue("link.lec", "--list")).toContain("same file")
    expect(queue("--list")).not.toContain("other file")
    queue("--clear")
    expect(queue("--drain")).toBe("")
    expect(queue("other.lec", "--drain")).toContain("other file")
  })

  test("lists and drains ordered multiline messages once", () => {
    queue("first")
    const text = "  indented\n\n  last line\n"
    expect(run(["--stdin"], text).code).toBe(0)
    const list = queue("--list")
    expect(list).toBe("Queued user message 1:\n\nfirst\n\n" +
      `Queued user message 2:\n\n${text}`)
    expect(queue("--drain")).toBe(list)
    expect(queue("--drain")).toBe("")
  })

  test("edit preserves order and arrivals; blank removes a message", () => {
    queue("first")
    queue("second")
    queue("third")
    setEditor(`
      "$TEST_BUN" "$TEST_SCRIPT" later
      echo revised > "$1"
      : > "$2"
    `)
    queue("--edit")
    const list = queue("--list")
    expect(list).toMatch(/revised.*third.*later/s)
    expect(list).not.toContain("second")
    setEditor('echo broken > "$1"; exit 1')
    expect(run(["--edit"]).code).toBe(1)
    expect(queue("--drain")).toBe(list)
  })

  test("an edit can't requeue a message delivered while editing", () => {
    queue("pending")
    setEditor(`
      "$TEST_BUN" "$TEST_SCRIPT" --drain > delivered
      echo revised > "$1"
    `)
    expect(run(["--edit"]).stderr).toContain("Queue changed")
    expect(readFileSync(join(root, "delivered"), "utf8")).toContain("pending")
    expect(queue("--list")).toBe("")
  })

  test("concurrent writes and drains deliver each message once", async () => {
    const messages = Array.from({ length: 12 }, (_, i) => `message-${i}`)
    const concurrent = async (arg: string) => {
      const proc = Bun.spawn([process.execPath, script, arg], {
        env, cwd: root, stdout: "pipe", stderr: "pipe",
      })
      const text = await new Response(proc.stdout).text()
      expect(await proc.exited).toBe(0)
      return text
    }
    queue(messages[0])
    const results = await Promise.all([
      concurrent("--drain"), ...messages.slice(1).map(concurrent),
      concurrent("--drain"), concurrent("--drain"),
    ])
    const all = results.join("") + queue("--drain")
    const delivered = all.match(/message-\d+/g) ?? []
    expect([...delivered].sort()).toEqual(messages.sort())
    expect(queue("--list")).toBe("")
  })

  test("real CLI and both inline hooks keep LECTIC headers literal", () => {
    // Run this tree's CLI for both plugin discovery and the shebang.
    const cli = join(root, "lectic")
    env["TEST_MAIN"] = resolve(import.meta.dir, "../../../src/main.ts")
    writeFileSync(cli, '#!/bin/sh\nexec "$TEST_BUN" "$TEST_MAIN" "$@"\n',
      { mode: 0o755 })
    const config = Bun.YAML.parse(
      readFileSync(join(import.meta.dir, "lectic.yaml"), "utf8"),
    ) as { hooks: unknown }
    const specs = rewriteLocalInNode(config.hooks, import.meta.dir)
    if (!isHookSpecList(specs)) throw new Error("Invalid hook config")
    const hooks = specs.map(spec => new Hook(spec))
    const result = run(["--", "--clear"], "", [cli, "queue"])
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" })
    const user = runHooks(hooks, "user_message", env)
    expect(user[0]).toMatchObject({
      kind: "attachment",
      attachment: { content: expect.stringContaining("--clear") },
    })
    const text = "LECTIC:reset\nLECTIC:final\n\nmore work"
    queue(text)
    const assistant = runHooks(hooks, "assistant_message", env)
    expect(assistant).toHaveLength(1)
    expect(assistant[0].kind).toBe("attachment")
    if (assistant[0].kind !== "attachment") throw new Error("Not attached")
    expect(assistant[0].attachment.content).toContain(text)
    expect(assistant[0].attachment.attributes).toEqual({
      name: "queued_messages",
    })
    expect(inlineRecordNotFinal(assistant[0])).toBe(true)
    expect(runHooks(hooks, "assistant_message", env)).toEqual([])
  }, 15000)
})
