import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import {
  EditorBridgeManager,
  editorBridgeRegistryDir,
  editorBridgeSocketPath,
} from "../../../src/lsp/editorBridge"

import {
  maybeChecktimeParentNvim,
  parentNvimChecktimeCommand,
} from "./lib"

type BridgeRequest = {
  id?: string
  type?: string
  params?: Record<string, unknown>
}

const repoRoot = resolve(import.meta.dir, "..", "..", "..")
const editorScriptPath = resolve(import.meta.dir, "./lectic-editor.ts")
const toolProgressStartPath = resolve(
  import.meta.dir,
  "./scripts/tool-progress-start.ts"
)
const toolApprovePath = resolve(import.meta.dir, "./scripts/tool-approve.ts")

async function withFakeBridge(
  socketPath: string,
  handler: (request: BridgeRequest) => unknown | Promise<unknown>,
  fn: () => Promise<void>
): Promise<void> {
  let requests = 0
  const server = createServer((socket) => {
    socket.setEncoding("utf8")
    let buffer = ""

    socket.on("data", async (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf("\n")
      if (newline === -1) return
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const request = JSON.parse(line) as BridgeRequest
      requests++
      const result = await handler(request)
      if (request.id !== undefined) {
        socket.write(JSON.stringify({
          id: request.id,
          ok: true,
          result,
        }) + "\n")
      }
    })
  })

  if (process.platform !== "win32") {
    mkdirSync(dirname(socketPath), { recursive: true })
    rmSync(socketPath, { force: true })
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => {
      server.off("error", reject)
      resolve()
    })
  })

  try {
    await fn()
    expect(requests).toBe(1)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    if (process.platform !== "win32") {
      rmSync(socketPath, { force: true })
    }
  }
}

// An inherited socket takes precedence over the fixture's LECTIC_STATE.
// Only let the test itself select an editor or an open document.
function scriptEnv(
  parent: Record<string, string | undefined>,
  overrides: Record<string, string | undefined> = {},
) {
  const env: Record<string, string | undefined> = { ...parent }
  delete env["LECTIC_EDITOR_SOCKET"]
  delete env["LECTIC_FILE"]
  delete env["NVIM"]
  Object.assign(env, overrides)
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key]
  }
  return env
}

async function runTsScript(
  scriptPath: string,
  args: string[],
  options?: {
    cwd?: string
    env?: Record<string, string | undefined>
  }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, scriptPath, ...args],
    cwd: options?.cwd ?? repoRoot,
    env: scriptEnv(process.env, options?.env),
    stdout: "pipe",
    stderr: "pipe",
  })

  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited
  return { exitCode, stdout, stderr }
}

describe("lectic editor plugin", () => {
  test("test subprocesses never inherit the invoking editor", () => {
    const parent = {
      LECTIC_EDITOR_SOCKET: "real-editor",
      LECTIC_FILE: "real-file",
      NVIM: "real-nvim",
    }
    expect(scriptEnv(parent)).toEqual({})
    const fixture = { LECTIC_EDITOR_SOCKET: "fake-editor" }
    expect(scriptEnv(parent, fixture)).toEqual(fixture)
  })

  test("builds a parent nvim checktime command from NVIM", () => {
    expect(parentNvimChecktimeCommand({ NVIM: "/tmp/nvim.sock" })).toEqual([
      "nvim",
      "--server",
      "/tmp/nvim.sock",
      "--remote-expr",
      "luaeval('vim.schedule(function() pcall(vim.cmd, [[checktime]]) end)')",
    ])
  })

  test("skips parent nvim checktime when NVIM is not set", async () => {
    const calls: string[][] = []
    const changed = await maybeChecktimeParentNvim({}, async (argv) => {
      calls.push(argv)
    })

    expect(changed).toBe(false)
    expect(calls).toEqual([])
  })

  test("runs parent nvim checktime when NVIM is set", async () => {
    const calls: string[][] = []
    const changed = await maybeChecktimeParentNvim(
      { NVIM: "/tmp/nvim.sock" },
      async (argv) => {
        calls.push(argv)
      }
    )

    expect(changed).toBe(true)
    expect(calls).toEqual([
      [
        "nvim",
        "--server",
        "/tmp/nvim.sock",
        "--remote-expr",
        "luaeval('vim.schedule(function() pcall(vim.cmd, [[checktime]]) end)')",
      ],
    ])
  })

  test("pick discovers the bridge by walking upward from cwd", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-state-"))
    const workspaceRoot = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-root-"))
    const nestedDir = join(workspaceRoot, "a", "b")
    mkdirSync(nestedDir, { recursive: true })

    const socketPath = editorBridgeSocketPath(workspaceRoot, stateDir)

    try {
      await withFakeBridge(socketPath, async (request) => {
        expect(request.type).toBe("query.pick")
        expect(request.params?.title).toBe("Choose target")
        expect(request.params?.options).toEqual(["staging", "prod"])
        return { choice: "prod" }
      }, async () => {
        const result = await runTsScript(editorScriptPath, [
          "pick",
          "--title",
          "Choose target",
          "--option",
          "staging",
          "--option",
          "prod",
        ], {
          cwd: nestedDir,
          env: {
            LECTIC_STATE: stateDir,
          },
        })

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe("")
        expect(result.stdout.trim()).toBe("prod")
      })
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  test("truncates progress messages when requested", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-state-"))
    const workspaceRoot = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-root-"))
    const socketPath = editorBridgeSocketPath(workspaceRoot, stateDir)

    try {
      await withFakeBridge(socketPath, async (request) => {
        expect(request.type).toBe("progress.begin")
        expect(request.params).toEqual({
          token: "tok-1",
          title: "Running shell",
          message: "123456789…",
          percentage: undefined,
        })
        return undefined
      }, async () => {
        const result = await runTsScript(editorScriptPath, [
          "progress",
          "begin",
          "--token",
          "tok-1",
          "--title",
          "Running shell",
          "--message",
          "1234567890abcdef",
          "--message-max-length",
          "10",
        ], {
          cwd: workspaceRoot,
          env: {
            LECTIC_STATE: stateDir,
          },
        })

        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("")
        expect(result.stderr).toBe("")
      })
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  test("tool progress hook script formats argv for progress", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-state-"))
    const workspaceRoot = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-root-"))
    const socketPath = editorBridgeSocketPath(workspaceRoot, stateDir)

    try {
      await withFakeBridge(socketPath, async (request) => {
        expect(request.type).toBe("progress.begin")
        expect(request.params).toEqual({
          token: "call-1",
          title: "Running shell",
          message: "git diff --cached --stat",
        })
        return undefined
      }, async () => {
        const result = await runTsScript(toolProgressStartPath, [], {
          cwd: workspaceRoot,
          env: {
            LECTIC_STATE: stateDir,
            TOOL_CALL_ID: "call-1",
            TOOL_NAME: "shell",
            TOOL_ARGS: JSON.stringify({
              argv: ["git", "diff", "--cached", "--stat"],
            }),
          },
        })

        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("")
        expect(result.stderr).toBe("")
      })
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  test("tool approval hook script sends a formatted approval prompt", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-state-"))
    const workspaceRoot = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-root-"))
    const socketPath = editorBridgeSocketPath(workspaceRoot, stateDir)

    try {
      await withFakeBridge(socketPath, async (request) => {
        expect(request.type).toBe("query.confirm")
        expect(request.params).toEqual({
          title: "Allow shell?",
          message: "Tool: shell\n\nArguments:\ngit diff --cached",
          allow: "Allow",
          deny: "Deny",
          severity: "warning",
        })
        return { approved: false }
      }, async () => {
        const result = await runTsScript(toolApprovePath, [], {
          cwd: workspaceRoot,
          env: {
            LECTIC_STATE: stateDir,
            TOOL_NAME: "shell",
            TOOL_ARGS: JSON.stringify({
              argv: ["git", "diff", "--cached"],
            }),
          },
        })

        expect(result.exitCode).toBe(1)
        expect(result.stdout).toBe("")
        expect(result.stderr).toBe("")
      })
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  test("approve exits non-zero when the editor denies the request", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-state-"))
    const workspaceRoot = mkdtempSync(join(tmpdir(), "lectic-editor-plugin-root-"))
    const socketPath = editorBridgeSocketPath(workspaceRoot, stateDir)

    try {
      await withFakeBridge(socketPath, async (request) => {
        expect(request.type).toBe("query.confirm")
        return { approved: false }
      }, async () => {
        const result = await runTsScript(editorScriptPath, [
          "approve",
          "--title",
          "Allow tool use?",
          "--message",
          "Tool: shell",
        ], {
          cwd: workspaceRoot,
          env: {
            LECTIC_STATE: stateDir,
          },
        })

        expect(result.exitCode).toBe(1)
        expect(result.stdout).toBe("")
        expect(result.stderr).toBe("")
      })
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})


describe("editor bridge ownership", () => {
  test("isolates editors and discovers the survivor after shutdown", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "lectic-owner-state-"))
    const root = mkdtempSync(join(tmpdir(), "lectic-owner-root-"))
    const calls: string[] = []
    const manager = (name: string) => new EditorBridgeManager({
      sendRequest: async () => {
        calls.push(name)
        return { title: name }
      },
      sendNotification: () => {},
    }, { stateDir })
    const a = manager("A")
    const b = manager("B")
    const run = (socket?: string, args: string[] = []) => runTsScript(
      editorScriptPath,
      ["pick", "--title", "Editor?", "--option", "A", "--option", "B",
        ...args],
      { cwd: root, env: {
        LECTIC_STATE: stateDir,
        LECTIC_FILE: undefined,
        LECTIC_EDITOR_SOCKET: socket,
      } }
    )
    try {
      // Concurrent registration must not create duplicate listeners/markers.
      await Promise.all([a.ensureRoot(root), a.ensureRoot(root),
        b.ensureRoot(root)])
      expect(a.socketPath).toBeDefined()
      expect(b.socketPath).toBeDefined()
      expect(a.socketPath).not.toBe(b.socketPath)

      const ambiguous = await run()
      expect(ambiguous.exitCode).toBe(1)
      expect(ambiguous.stderr).toContain("multiple active")
      expect(calls).toEqual([])

      const selectedA = await run(a.socketPath)
      expect(selectedA.exitCode).toBe(0)
      expect(selectedA.stdout.trim()).toBe("A")
      const selectedB = await run(b.socketPath)
      expect(selectedB.exitCode).toBe(0)
      expect(selectedB.stdout.trim()).toBe("B")
      const explicit = await run(a.socketPath,
        ["--socket", b.socketPath!])
      expect(explicit.stdout.trim()).toBe("B")

      const deadSocket = a.socketPath
      await a.dispose()
      // Stale registrations (e.g. SIGKILL) do not hide a live bridge.
      writeFileSync(join(editorBridgeRegistryDir(root, stateDir),
        randomUUID()), "")
      const survivor = await run()
      expect(survivor.exitCode).toBe(0)
      expect(survivor.stdout.trim()).toBe("B")
      const pinned = await run(deadSocket)
      expect(pinned.exitCode).toBe(1)
      expect(calls).toEqual(["A", "B", "B", "B"])
      const stillB = await run(b.socketPath)
      expect(stillB.stdout.trim()).toBe("B")
    } finally {
      await Promise.all([a.dispose(), b.dispose()])
      rmSync(root, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
