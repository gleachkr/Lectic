import { dirname, resolve } from "path"

import { type OptionValues } from "commander"

import { lecticFromSpec, mergedHeaderSpecForDocDetailed }
  from "../parsing/parse"
import { formatConfigResolutionIssue } from "./configDiscovery"

export function inputOptionError(opts: OptionValues): string | undefined {
  if (opts["stdinFile"] !== undefined && opts["file"] !== undefined) {
    return "--stdin-file cannot be used with --file"
  }
  if (opts["stdinFile"] === "") return "--stdin-file requires a path"
  if (opts["inplace"] && !opts["file"]) {
    return "You can't use --inplace without --file"
  }
}

// Only a new document input sets (or clears) identity. Custom subcommands
// inherit LECTIC_FILE unchanged, even when invoked from a different cwd.
export async function readCliInput(opts: OptionValues): Promise<string> {
  const file = opts["file"]
  const path = opts["stdinFile"] ?? file
  if (path) process.env["LECTIC_FILE"] = resolve(path)
  else delete process.env["LECTIC_FILE"]

  if (!file) return Bun.stdin.text()

  const fileText = await Bun.file(file).text()
  const pipeText = process.stdin.isTTY
    ? ""
    : `\n\n${await Bun.stdin.text()}`

  return fileText + pipeText
}

export async function parseDocument(text: string) {
  const file = process.env["LECTIC_FILE"]
  const dir = file ? dirname(file) : process.cwd()
  const { spec, errors } = await mergedHeaderSpecForDocDetailed(text, dir)
  if (errors.length > 0) {
    throw new Error(errors.map(formatConfigResolutionIssue).join("\n"))
  }
  return lecticFromSpec(text, spec)
}
