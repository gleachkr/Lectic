import { spawn } from "node:child_process"
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { backendPrompt } from "./prompts"
import { serializeContext, type ContextEnvelope } from "./transcript"
import { extractResult } from "./result"
import { record } from "./validation"

export function resolveLectic(): string[] {
  // process.execPath can be Bun or Lectic's bundled runtime; neither is a
  // reliable indication of the CLI to invoke. Resolve the public command.
  const executable = Bun.which("lectic")
  if (!executable) throw new Error("Cannot find lectic on PATH")
  return [executable]
}

export type BackendFailureKind = "exit" | "timeout" | "size"
  | "start" | "input" | "cleanup" | "cancelled" | "record" | "seed"

// The message may include child stderr and is local archive material only.
// The kind and exit code are the only fields safe for public diagnostics.
export class BackendFailure extends Error {
  constructor(
    readonly kind: BackendFailureKind,
    message: string,
    readonly exitCode?: number | null,
  ) { super(message) }
}

export function describeBackendFailure(error: unknown): string {
  if (!(error instanceof BackendFailure)) return "unexpected backend failure"
  switch (error.kind) {
    case "exit": return error.exitCode === null
      ? `backend process ended without an exit code`
      : `backend process exited with code ${error.exitCode}`
    case "timeout": return `backend process timed out`
    case "size": return "backend output exceeded the size limit"
    case "start": return "backend executable could not start"
    case "input": return "backend input pipe failed"
    case "cleanup": return "backend process cleanup failed"
    case "cancelled": return "backend process was cancelled"
    case "record": return "backend result record was invalid"
    case "seed": return "backend seed changed during the run"
  }
}

export type ChildOptions = {
  command: string[]
  args: string[]
  input: string
  cwd: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
  graceMs?: number
  maxBytes?: number
}

export function runChild(options: ChildOptions): Promise<string> {
  if (process.platform === "win32") {
    return Promise.reject(
      new Error("Lectic Live requires POSIX process groups"),
    )
  }
  options.signal?.throwIfAborted()
  const [executable, ...prefix] = options.command
  if (!executable) throw new Error("Missing executable")
  const grace = options.graceMs ?? 200
  const limit = options.maxBytes ?? 1024 * 1024
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...prefix, ...options.args], {
      cwd: options.cwd, env: options.env ?? process.env,
      detached: true, stdio: ["pipe", "pipe", "pipe"],
    })
    let failure: BackendFailure | undefined
    let bytes = 0
    const output: Buffer[] = []
    // Keep a short stderr tail so a nonzero exit is diagnosable (for example
    // a stale lectic on PATH rejecting a newer option), without retaining
    // unbounded diagnostics in memory.
    let diagnostics = ""
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let lastTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const signalGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return
      try { process.kill(-child.pid, signal) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          failure ??= new BackendFailure("cleanup",
            "Unable to clean up backend process group")
        }
      }
    }
    const cleanup = () => {
      clearTimeout(timeout)
      clearTimeout(killTimer)
      clearTimeout(lastTimer)
      options.signal?.removeEventListener("abort", cancel)
      signalGroup("SIGKILL")
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      cleanup()
      if (failure) reject(failure)
      else if (code !== 0) {
        const detail = diagnostics.trim()
        reject(new BackendFailure("exit",
          `Backend child failed (exit ${code})`
            + (detail ? `:\n${detail}` : ""), code))
      }
      else resolve(Buffer.concat(output).toString("utf8"))
    }
    const stop = (reason?: BackendFailure) => {
      if (reason) failure ??= reason
      if (killTimer) return
      signalGroup("SIGTERM")
      killTimer = setTimeout(() => {
        signalGroup("SIGKILL")
        lastTimer = setTimeout(() => {
          failure ??= new BackendFailure("cleanup",
            "Backend cleanup exceeded deadline")
          finish(null)
        }, grace)
      }, grace)
    }
    const cancel = () => stop(new BackendFailure("cancelled",
      "Backend cancelled; remote outcome unknown"))
    const timeout = setTimeout(
      () => stop(new BackendFailure("timeout",
        "Backend timed out; remote outcome unknown")),
      options.timeoutMs ?? 30_000,
    )
    options.signal?.addEventListener("abort", cancel, { once: true })
    if (options.signal?.aborted) cancel()
    const consume = (chunk: Buffer, retain: boolean) => {
      bytes += chunk.length
      if (bytes > limit) stop(new BackendFailure("size",
        "Backend output exceeds size limit"))
      else if (retain) output.push(chunk)
      else diagnostics = (diagnostics + chunk.toString("utf8")).slice(-2048)
    }
    child.stdout.on("data", (chunk: Buffer) => consume(chunk, true))
    child.stderr.on("data", (chunk: Buffer) => consume(chunk, false))
    child.stdin.on("error", () => stop(new BackendFailure("input",
      "Backend input pipe failed")))
    child.on("error", () => {
      failure = new BackendFailure("start",
        "Could not start backend executable")
      finish(null)
    })
    // A leader exiting does not prove its tools/MCP/hook children exited.
    child.on("exit", () => stop())
    child.on("close", finish)
    child.stdin.end(options.input)
  })
}

export type RunOptions = {
  seed: string
  cwd: string
  command?: string[]
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
  historyDir?: string
}

function readRunEnd(output: string): Record<string, unknown> {
  // JSONL is LF-framed, not split on Unicode line separators. The terminal
  // record must itself have been fully written before the child exited.
  const lines = output.split("\n")
  if (lines.pop() !== "" || lines.length < 2) {
    throw new Error("Incomplete backend event stream")
  }
  const start = record(JSON.parse(lines.shift()!))
  if (start["type"] !== "run_start" || start["version"] !== 1
    || typeof start["run_id"] !== "string" || !start["run_id"]) {
    throw new Error("Expected a version 1 backend event stream")
  }
  const end = record(JSON.parse(lines.pop()!))
  for (const line of lines) {
    const { type } = record(JSON.parse(line))
    if (typeof type !== "string" || type === "run_start" || type === "run_end") {
      throw new Error("Unexpected backend event")
    }
  }
  if (end["type"] !== "run_end" || end["status"] !== "ok") {
    throw new Error("Backend did not finish successfully")
  }
  return end
}

export async function runLectic(
  context: ContextEnvelope,
  options: RunOptions,
) {
  const seed = resolve(options.cwd, options.seed)
  const original = await readFile(seed, "utf8")
  if (Buffer.byteLength(original) > 512 * 1024) {
    throw new Error("Seed exceeds size limit")
  }
  const input = `\n\n${backendPrompt}\n${serializeContext(context)}`
  const command = options.command ?? resolveLectic()
  let dir: string | undefined
  if (options.historyDir) {
    await mkdir(options.historyDir, { recursive: true, mode: 0o700 })
    dir = await mkdtemp(join(options.historyDir, "lectic-live-"))
  }
  try {
    if (dir) {
      await writeFile(join(dir, "request.json"), JSON.stringify(context), {
        mode: 0o600,
      })
    }
    // No --inplace. Keep both config discovery and LECTIC_FILE tied to seed.
    const args = ["-f", seed, "--no-macros", "--format", "jsonl"]
    if (dir) args.push("--jsonl-transcript")
    const output = await runChild({
      command, args, input, cwd: options.cwd, env: options.env,
      signal: options.signal, timeoutMs: options.timeoutMs,
      maxBytes: 4 * 1024 * 1024,
    })
    let end: Record<string, unknown>
    try {
      end = readRunEnd(output)
    } catch (error) {
      throw new BackendFailure("record", `Invalid backend stream: ${error}`)
    }
    if (dir) {
      const transcript = end["transcript"]
      if (typeof transcript !== "string") {
        throw new BackendFailure("record", "Missing requested transcript")
      }
      await writeFile(join(dir, "run.lec"), transcript, { mode: 0o600 })
    }
    if (await readFile(seed, "utf8") !== original) {
      throw new BackendFailure("seed", "Seed changed during backend run; result withheld")
    }
    options.signal?.throwIfAborted()
    try {
      return extractResult(end["message"])
    } catch (error) {
      throw new BackendFailure("record", `Invalid backend record: ${error}`)
    }
  } catch (error) {
    if (dir) {
      await writeFile(join(dir, "error.txt"), String(error) + "\n", { mode: 0o600 })
    }
    throw error
  }
}
