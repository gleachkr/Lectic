#!/usr/bin/env -S lectic script

import { createHash } from "node:crypto"
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"

const usage = `Usage: lectic queue [FILE] MESSAGE
       lectic queue [FILE] --stdin
       lectic queue [FILE] --list | --edit | --clear | --drain

FILE defaults to LECTIC_FILE. Use -- before a message starting with '-'.

  --stdin   Queue one message from standard input
  --list    Show pending messages without removing them
  --edit    Edit pending messages in $EDITOR (one file per message)
  --clear   Discard pending messages
  --drain   Deliver pending messages as an inline hook attachment`

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

// Named buffers need not exist yet. Resolve symlinks in the longest
// existing prefix so that saving a new file doesn't change its queue.
function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    if (!missing(error) || dirname(path) === path) throw error
    return join(canonical(dirname(path)), basename(path))
  }
}

function enqueue(dir: string, text: string, original?: string) {
  if (!text.trim()) throw new Error("Message must not be empty")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Edits keep the original sort key but get a fresh, immutable version.
  const prefix = original ? original.split(".")[0] + "." : ""
  const path = join(dir, `${prefix}${Bun.randomUUIDv7()}.md`)
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

type Message = { name: string; text: string }

function snapshot(dir: string): Message[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
  const messages: Message[] = []
  for (const name of names.sort()) {
    if (!/^[a-f0-9-]{36}(?:\.[a-f0-9-]{36})?\.md$/.test(name)) continue
    try {
      messages.push({ name, text: readFileSync(join(dir, name), "utf8") })
    } catch (error) {
      if (!missing(error)) throw error // another consumer got there first
    }
  }
  return messages
}

// Published names are immutable. Only the process that successfully
// renames a file may consume that version. Roll back on failed output.
async function consume(
  dir: string,
  messages: Message[],
  apply: (claimed: Message[]) => Promise<void> | void,
) {
  const tmp = mkdtempSync(join(dir, ".claim-"))
  const claimed: Message[] = []
  try {
    for (const message of messages) {
      try {
        renameSync(join(dir, message.name), join(tmp, message.name))
        claimed.push(message)
      } catch (error) {
        if (!missing(error)) throw error
      }
    }
    await apply(claimed)
  } catch (error) {
    for (const { name } of claimed) {
      renameSync(join(tmp, name), join(dir, name))
    }
    rmSync(tmp, { recursive: true })
    throw error
  }
  rmSync(tmp, { recursive: true })
}

async function edit(dir: string, messages: Message[]) {
  const tmp = mkdtempSync(join(dir, ".edit-"))
  const paths = messages.map(({ name }) => join(tmp, name))
  try {
    messages.forEach(({ text }, i) => writeFileSync(paths[i], text))
    const editor = process.env["EDITOR"] || process.env["VISUAL"] || "vi"
    const proc = Bun.spawnSync(["sh", "-c", `exec ${editor} "$@"`,
      "editor", ...paths], { stdio: ["inherit", "inherit", "inherit"] })
    if (!proc.success) throw new Error("Editor failed; no edits applied")

    const edits = messages.flatMap((message, i) => {
      const text = readFileSync(paths[i], "utf8")
      return text === message.text ? [] : [{ ...message, text }]
    })
    if (!edits.length) return
    await consume(dir, edits, claimed => {
      if (claimed.length !== edits.length) {
        throw new Error("Queue changed while editing; no edits applied")
      }
      // Only restore versions we haven't already replaced on I/O error.
      while (claimed.length) {
        const { name, text } = claimed[0]
        if (text.trim()) enqueue(dir, text, name)
        claimed.shift()
      }
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function print(messages: Message[]) {
  if (!messages.length) return
  const text = messages.map(({ text }, i) =>
    `Queued user message ${i + 1}:\n\n${text}`
  ).join("\n\n")
  // Never let user text occupy the hook header position (LECTIC:reset etc.).
  await Bun.write(Bun.stdout, text.endsWith("\n") ? text : text + "\n")
}

async function main() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      stdin: { type: "boolean" }, list: { type: "boolean" },
      edit: { type: "boolean" }, clear: { type: "boolean" },
      drain: { type: "boolean" },
    },
  })
  if (values.help) return console.log(usage)
  const actions = Object.keys(values)
  const message = actions.length ? undefined : positionals.pop()
  if (actions.length > 1 || positionals.length > 1 ||
      (!actions.length && message === undefined)) throw new Error(usage)

  const file = positionals[0] ?? process.env["LECTIC_FILE"]
  if (!file) {
    if (values.drain && !positionals.length) return // anonymous stdin
    throw new Error("Specify FILE or set LECTIC_FILE")
  }
  const state = process.env["LECTIC_STATE"]
  if (!state) throw new Error("Missing LECTIC_STATE; use lectic queue")
  const path = canonical(resolve(file))
  const key = createHash("sha256").update(path).digest("hex")
  const dir = resolve(state, "queue", key)
  if (message !== undefined) return enqueue(dir, message)
  if (values.stdin) return enqueue(dir, await Bun.stdin.text())

  const messages = snapshot(dir)
  if (!messages.length) return
  if (values.list) return print(messages)
  if (values.edit) return edit(dir, messages)
  if (values.drain) return consume(dir, messages, print)
  if (values.clear) {
    for (const { name } of messages) rmSync(join(dir, name), { force: true })
  }
}

try {
  await main()
} catch (error) {
  const message = error instanceof Error ? error.message : error
  console.error("lectic queue:", message)
  process.exit(1)
}
