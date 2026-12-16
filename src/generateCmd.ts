import { createWriteStream } from "fs"
import { writeFile } from "node:fs/promises"

import { program, type OptionValues } from "commander"

import { version } from "../package.json"
import { getBackend } from "./backends/util"
import { errorMessage, type ModelContext } from "./logging/errors"
import { serializeErrorComment } from "./types/inlineAttachment"
import { Logger } from "./logging/logger"
import { parseAssistantMessage, type ParsedMessage, type PrivateBlock }
  from "./parsing/assistantContent"
import { type Lectic } from "./types/lectic"
import { AssistantMessage } from "./types/message"
import {
  getScopedHooks,
  HookExecutionTracker,
  runHooksNoInline,
  type BackendUsage,
  type ToolLifecycleEvent,
} from "./types/backend"
import { inputOptionError, parseDocument, readCliInput } from "./utils/cli"

const OUTPUT_FORMATS = [
  "full", "block", "raw", "clean", "none", "jsonl",
] as const

type OutputFormat = (typeof OUTPUT_FORMATS)[number]

type RunEvent = ToolLifecycleEvent
  | { type: "run_start"; version: 1; run_id: string }
  | { type: "text_delta"; text: string }
  | { type: "run_end"; status: "ok"; message: ParsedMessage;
      usage?: BackendUsage; transcript?: string }
  | { type: "run_end"; status: "error" | "interrupted"; error: string;
      usage?: BackendUsage }

function writeEvent(event: RunEvent): Promise<void> {
  return Logger.write(JSON.stringify(event) + "\n")
}

function isOutputFormat(value: string): value is OutputFormat {
  return OUTPUT_FORMATS.includes(value as OutputFormat)
}

function signalExitCode(signal: string): number {
  if (signal === "SIGINT") return 128 + 2
  if (signal === "SIGTERM") return 128 + 15
  return 1
}

async function failAndExit(message: string): Promise<never> {
  await Logger.write(serializeErrorComment(message))
  process.exit(1)
}

async function resolveOutputFormat(opts: OptionValues): Promise<OutputFormat> {
  if (opts["format"] === undefined) return "full"

  const normalized = String(opts["format"]).toLowerCase()
  if (!isOutputFormat(normalized)) {
    await failAndExit(
      `Unsupported --format value: ${normalized}. ` +
      `Use one of: ${OUTPUT_FORMATS.join(", ")}`
    )
  }
  return normalized as OutputFormat
}

async function validateOptions(
  opts: OptionValues, inputError: string | undefined,
): Promise<OutputFormat> {

  if (inputError && (
    opts["version"] || String(opts["format"]).toLowerCase() !== "jsonl"
  )) {
    await failAndExit(inputError)
  }
  if (opts["version"]) {
    await Logger.write(`${version}\n`)
    process.exit(0)
  }

  const format = await resolveOutputFormat(opts)
  if (format !== "jsonl" && opts["jsonlTranscript"]) {
    await failAndExit("--jsonl-transcript requires --format jsonl")
  }
  return format
}

function addUsage(
  totals: BackendUsage | undefined,
  usage: BackendUsage | undefined
): BackendUsage | undefined {
  if (!usage) return totals

  const next = totals ?? {
    input: 0,
    cached: 0,
    output: 0,
    total: 0,
  }

  next.input += usage.input
  next.cached += usage.cached
  next.output += usage.output
  next.total += usage.total
  return next
}

async function parseAndInitializeLectic(
  lecticString: string, macros: boolean,
): Promise<Lectic> {
  const lectic = await parseDocument(lecticString)

  if (macros) await lectic.processMessages()
  await lectic.header.initialize()

  return lectic
}

export async function generate() {
  const opts = program.opts()
  const inputError = inputOptionError(opts)
  const format = await validateOptions(opts, inputError)

  const showBlock = format === "full" || format === "block"
  const showRaw = showBlock || format === "raw"
  const showClean = format === "clean"
  const jsonl = format === "jsonl"

  if (opts["log"]) Logger.logfile = opts["log"]

  if (format === "none") Logger.outfile = createWriteStream("/dev/null")

  let lectic: Lectic | undefined
  let exitCode = 0
  let headerPrinted = false
  let blockClosed = false
  let diagnosticWritten = false
  let assistantRaw = ""
  let finalizePromise: Promise<void> | undefined
  let terminalPromise: Promise<void> | undefined
  let result: ParsedMessage | undefined
  let transcript: string | undefined
  let removeSignalHandlers = () => {}
  let shutdownRequested = false

  const runId = Bun.randomUUIDv7()
  const runStartedMs = Date.now()
  let runErrorMessage: string | undefined
  let modelContext: ModelContext | undefined
  let tokenTotals: BackendUsage | undefined
  const hookRunner = new HookExecutionTracker()

  const footer = ":::"
  const closeOutputBlock = async (): Promise<void> => {
    if (!headerPrinted || blockClosed) return
    blockClosed = true
    // An error or signal can interrupt prose before the backend emits its gap.
    const midLine = assistantRaw !== "" && !assistantRaw.endsWith("\n")
    await Logger.write(midLine ? `\n\n${footer}` : footer)
  }

  const writeDiagnostic = async (message: string) => {
    if (jsonl) return
    await closeOutputBlock()
    const gap = blockClosed || assistantRaw || diagnosticWritten ? "\n\n" : ""
    diagnosticWritten = true
    await Logger.write(gap + serializeErrorComment(message))
  }

  const finalizeRun = (): Promise<void> => {
    if (finalizePromise) return finalizePromise

    finalizePromise = (async () => {
      if (!lectic) return

      const runEndEnv: Record<string, string> = {
        RUN_ID: runId,
        RUN_STATUS: exitCode === 0 ? "success" : "error",
        RUN_DURATION_MS: String(Math.max(0, Date.now() - runStartedMs)),
      }

      if (runErrorMessage) {
        runEndEnv["RUN_ERROR_MESSAGE"] = runErrorMessage
        runEndEnv["ERROR_MESSAGE"] = runErrorMessage
      }

      if (tokenTotals) {
        runEndEnv["TOKEN_USAGE_INPUT"] = String(tokenTotals.input)
        runEndEnv["TOKEN_USAGE_CACHED"] = String(tokenTotals.cached)
        runEndEnv["TOKEN_USAGE_OUTPUT"] = String(tokenTotals.output)
        runEndEnv["TOKEN_USAGE_TOTAL"] = String(tokenTotals.total)
      }

      const reportHookError = async (error: unknown) => {
        if (exitCode === 0) exitCode = 1
        const message = errorMessage(error)
        runErrorMessage ??= message
        await writeDiagnostic(message)
      }

      try {
        runHooksNoInline(
          getScopedHooks(lectic),
          "run_end",
          runEndEnv,
          undefined,
          hookRunner,
        )
      } catch (error) {
        await reportHookError(error)
      }
      try {
        await hookRunner.drain()
      } catch (error) {
        await reportHookError(error)
      }
    })()

    return finalizePromise
  }

  const finishRun = async () => {
    await finalizeRun()
    if (!jsonl) return
    terminalPromise ??= writeEvent(exitCode === 0 && result
      ? { type: "run_end", status: "ok", message: result,
          usage: tokenTotals, transcript }
      : { type: "run_end", status: shutdownRequested ? "interrupted" : "error",
          error: runErrorMessage ?? "No run result", usage: tokenTotals })
    await terminalPromise
  }

  const emit = async (event: RunEvent) => {
    if (!shutdownRequested && !terminalPromise) await writeEvent(event)
  }

  const installSignalHandlers = () => {
    let shutdownStarted = false
    const handleSignal = (signal: string) => {
      if (shutdownStarted) process.exit(signalExitCode(signal))
      shutdownStarted = true
      shutdownRequested = true
      exitCode = signalExitCode(signal)
      runErrorMessage = `Interrupted by ${signal}`

      void (async () => {
        await closeOutputBlock()
        try {
          hookRunner.emitInterruptedToolUsePost(signal)
        } catch (error) {
          await writeDiagnostic(errorMessage(error))
        }
        await finishRun()
        process.exit(exitCode)
      })().catch((error: unknown) => {
        const message = errorMessage(error)
        if (jsonl) {
          console.error(message)
          process.exit(exitCode)
        }
        void writeDiagnostic(message)
          .finally(() => process.exit(exitCode))
      })
    }

    process.on("SIGTERM", handleSignal)
    process.on("SIGINT", handleSignal)
    removeSignalHandlers = () => {
      process.off("SIGTERM", handleSignal)
      process.off("SIGINT", handleSignal)
    }
  }

  try {
    if (jsonl) {
      installSignalHandlers()
      await emit({ type: "run_start", version: 1, run_id: runId })
      if (inputError) throw new Error(inputError)
    }
    const lecticString = await readCliInput(opts)
    if (shutdownRequested) return
    if (format === "full") await Logger.write(`${lecticString.trim()}\n\n`)
    lectic = await parseAndInitializeLectic(
      lecticString, opts["macros"] !== false,
    )

    if (shutdownRequested) return
    const backend = getBackend(lectic.header.interlocutor)
    const header = `:::${lectic.header.interlocutor.name}\n\n`

    if (!jsonl) installSignalHandlers()

    runHooksNoInline(getScopedHooks(lectic), "run_start", {
      RUN_ID: runId,
      RUN_STARTED_AT: new Date(runStartedMs).toISOString(),
      RUN_CWD: process.cwd(),
    }, undefined, hookRunner)

    lectic.body.raw = `${lectic.body.raw.trim()}\n\n${header}`

    // Don't leave an empty assistant turn when the request fails up front.
    const writeChunk = async (chunk: string) => {
      if (showBlock && !headerPrinted) {
        headerPrinted = true
        await Logger.write(header + chunk)
      } else {
        await Logger.write(chunk)
      }
    }

    let cleanNeedsSeparator = false
    const privateBlocks: PrivateBlock[] = []

    modelContext = {
      provider: backend.provider,
      model: lectic.header.interlocutor.model ?? backend.defaultModel,
    }
    for await (const chunk of backend.evaluate(lectic, {
      hookRunner,
      onTool: jsonl ? emit : undefined,
      onPrivateBlock: jsonl ? (offset, length, kind) => {
        privateBlocks.push({ offset, length, kind })
      } : undefined,
      onAssistantPassText: (text, info) => {
        tokenTotals = addUsage(tokenTotals, info.usage)

        if (showClean && info.hasToolCalls && text.trim().length > 0) {
          cleanNeedsSeparator = true
        }
      },
      onAssistantTextDelta: async (text) => {
        if (jsonl) {
          if (text) await emit({ type: "text_delta", text })
          return
        }
        if (!showClean) return

        if (cleanNeedsSeparator) {
          await Logger.write("\n\n")
          cleanNeedsSeparator = false
        }

        await Logger.write(text)
      },
    })) {
      if (shutdownRequested) break

      lectic.body.raw += chunk
      assistantRaw += chunk

      if (showRaw && chunk) await writeChunk(chunk)
    }

    if (shutdownRequested) return
    modelContext = undefined
    if (showBlock && !headerPrinted) await writeChunk("")

    const message = new AssistantMessage({
      content: assistantRaw,
      interlocutor: lectic.header.interlocutor,
    })
    lectic.body.messages.push(message)
    if (jsonl) result = parseAssistantMessage(message, privateBlocks)

    await closeOutputBlock()
    lectic.body.raw += footer
    if (shutdownRequested) return

    if (opts["inplace"] || opts["jsonlTranscript"]) {
      const updated = `${lecticString.trim()}\n\n${header}${assistantRaw}${footer}`
      if (opts["inplace"]) {
        if (jsonl) {
          await writeFile(opts["file"], updated)
        } else {
          Logger.outfile = createWriteStream(opts["file"])
          await Logger.write(updated)
          blockClosed = true
        }
      }
      if (opts["jsonlTranscript"]) transcript = updated
    }
  } catch (error) {
    if (shutdownRequested) return
    exitCode = 1
    runErrorMessage = errorMessage(error, modelContext)
    await writeDiagnostic(runErrorMessage)
  } finally {
    // The signal handler owns teardown on interruption.
    if (!shutdownRequested) {
      try {
        await finishRun()
      } finally {
        if (!shutdownRequested) removeSignalHandlers()
      }
    }
  }

  if (!shutdownRequested) process.exit(exitCode)
}
