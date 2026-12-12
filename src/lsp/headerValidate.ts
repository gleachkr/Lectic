// Non-throwing validators that mirror runtime checks and return
// structured issues with YAML-like paths for precise diagnostics.
import { isLLMProvider } from "../types/provider"
import { validateJSONSchema } from "../types/schema"
import { Messages } from "../constants/messages"
import { isObjectRecord } from "../types/guards"
import { HOOK_EVENT_TYPES, type HookEvents } from "../types/hook"
import { INTERLOCUTOR_KEY_SET } from "./interlocutorFields"
import { isLoadableSource } from "../utils/loader"
import { isThinkingEffort } from "../types/thinkingEffort"
import { isVerbosity } from "../types/verbosity"
import { isServiceTier } from "../types/serviceTier"

function isUseRefObject(v: unknown): v is { use: string } {
  return isObjectRecord(v) &&
    Object.keys(v).length === 1 &&
    typeof v["use"] === "string"
}

export type Issue = {
  code: string
  message: string
  path: (string | number)[]
  severity: "error" | "warning"
}

function isValidHookOnValue(value: unknown): boolean {
  return typeof value === "string"
    ? HOOK_EVENT_TYPES.includes(value as keyof HookEvents)
    : Array.isArray(value)
      && value.every(
        (item) => typeof item === "string"
          && HOOK_EVENT_TYPES.includes(item as keyof HookEvents)
      )
}

function validateHookObject(
  hook: Record<string, unknown>,
  pathBase: (string | number)[],
  issues: Issue[]
): void {
  if (!("on" in hook)) {
    issues.push({
      code: "hook.on.missing",
      message: Messages.hook.onMissing(),
      path: [...pathBase, "on"],
      severity: "error",
    })
  } else if (typeof hook["on"] !== "string" && !Array.isArray(hook["on"])) {
    issues.push({
      code: "hook.on.type",
      message: Messages.hook.onType(),
      path: [...pathBase, "on"],
      severity: "error",
    })
  } else if (!isValidHookOnValue(hook["on"])) {
    issues.push({
      code: "hook.on.value",
      message: Messages.hook.onValue(HOOK_EVENT_TYPES),
      path: [...pathBase, "on"],
      severity: "error",
    })
  }

  if (!("do" in hook) || typeof hook["do"] !== "string") {
    issues.push({
      code: "hook.do.missing",
      message: Messages.hook.doMissing(),
      path: [...pathBase, "do"],
      severity: "error",
    })
  }

  if ("name" in hook && typeof hook["name"] !== "string") {
    issues.push({
      code: "hook.name.type",
      message: Messages.hook.nameType(),
      path: [...pathBase, "name"],
      severity: "error",
    })
  }

  if ("icon" in hook && typeof hook["icon"] !== "string") {
    issues.push({
      code: "hook.icon.type",
      message: Messages.hook.iconType(),
      path: [...pathBase, "icon"],
      severity: "error",
    })
  }

  if (
    "inline_as" in hook
    && hook["inline_as"] !== "attachment"
    && hook["inline_as"] !== "comment"
  ) {
    issues.push({
      code: "hook.inline_as.type",
      message: Messages.hook.inlineAsType(),
      path: [...pathBase, "inline_as"],
      severity: "error",
    })
  }

  if (
    "allow_failure" in hook
    && typeof hook["allow_failure"] !== "boolean"
  ) {
    issues.push({
      code: "hook.allow_failure.type",
      message: Messages.hook.allowFailureType(),
      path: [...pathBase, "allow_failure"],
      severity: "error",
    })
  }

  if (
    "mode" in hook
    && hook["mode"] !== "sync"
    && hook["mode"] !== "background"
    && hook["mode"] !== "detached"
  ) {
    issues.push({
      code: "hook.mode.type",
      message: Messages.hook.modeType(),
      path: [...pathBase, "mode"],
      severity: "error",
    })
  }

  if ((hook["mode"] ?? "sync") !== "sync" && hook["inline"] === true) {
    issues.push({
      code: "hook.mode.inline",
      message: Messages.hook.modeInline(),
      path: [...pathBase, "mode"],
      severity: "error",
    })
  }

  if (
    "env" in hook
    && (typeof hook["env"] !== "object" || hook["env"] === null)
  ) {
    issues.push({
      code: "hook.env.type",
      message: Messages.hook.envType(),
      path: [...pathBase, "env"],
      severity: "error",
    })
  }
}

export function validateHeaderShape(spec: unknown): Issue[] {
  const issues: Issue[] = []
  if (spec === null || typeof spec !== "object") {
    // Let existing top-level diagnostic handle this case.
    return issues
  }

  const root = spec as Record<string, unknown>

  const validateInter = (raw: Record<string, unknown>, pathBase: (string | number)[]) => {
    // name
    if (!("name" in raw) || typeof raw["name"] !== "string") {
      issues.push({
        code: "interlocutor.name.missing",
        message: Messages.interlocutor.nameMissing(),
        path: [...pathBase, "name"],
        severity: "error"
      })
    }
    const nameVal = typeof raw?.["name"] === "string" ? raw["name"] : "<unknown>"

    // prompt
    if (!("prompt" in raw) || typeof raw["prompt"] !== "string") {
      issues.push({
        code: "interlocutor.prompt.missing",
        message: Messages.interlocutor.promptMissing(nameVal),
        path: [...pathBase, "prompt"],
        severity: "error"
      })
    }

    // model
    if ("model" in raw && typeof raw["model"] !== "string") {
      issues.push({
        code: "interlocutor.model.type",
        message: Messages.interlocutor.modelType(nameVal),
        path: [...pathBase, "model"],
        severity: "error"
      })
    }

    // provider
    if ("provider" in raw && !isLLMProvider(raw["provider"])) {
      issues.push({
        code: "interlocutor.provider.enum",
        message: Messages.interlocutor.providerEnum(nameVal),
        path: [...pathBase, "provider"],
        severity: "error"
      })
    }

    // max_tokens
    if ("max_tokens" in raw && typeof raw["max_tokens"] !== "number") {
      issues.push({
        code: "interlocutor.max_tokens.type",
        message: Messages.interlocutor.maxTokensType(nameVal),
        path: [...pathBase, "max_tokens"],
        severity: "error"
      })
    }

    // max_tool_use
    if ("max_tool_use" in raw && typeof raw["max_tool_use"] !== "number") {
      issues.push({
        code: "interlocutor.max_tool_use.type",
        message: Messages.interlocutor.maxToolUseType(nameVal),
        path: [...pathBase, "max_tool_use"],
        severity: "error"
      })
    }

    // nocache
    if ("nocache" in raw && typeof raw["nocache"] !== "boolean") {
      issues.push({
        code: "interlocutor.nocache.type",
        message: Messages.interlocutor.nocacheType(nameVal),
        path: [...pathBase, "nocache"],
        severity: "error"
      })
    }

    if ("upload_cache" in raw && typeof raw["upload_cache"] !== "boolean") {
      issues.push({
        code: "interlocutor.upload_cache.type",
        message: Messages.interlocutor.uploadCacheType(nameVal),
        path: [...pathBase, "upload_cache"],
        severity: "error"
      })
    }

    // thinking_budget
    if ("thinking_budget" in raw && !Number.isInteger(raw["thinking_budget"])) {
      issues.push({
        code: "interlocutor.thinking_budget.type",
        message: Messages.interlocutor.thinkingBudgetType(nameVal),
        path: [...pathBase, "thinking_budget"],
        severity: "error"
      })
    }

    // thinking_effort
    if ("thinking_effort" in raw) {
      const eff = raw["thinking_effort"]
      if (!isThinkingEffort(eff)) {
        issues.push({
          code: "interlocutor.thinking_effort.type",
          message: Messages.interlocutor.thinkingEffortType(nameVal),
          path: [...pathBase, "thinking_effort"],
          severity: "error"
        })
      }
    }

    // verbosity
    if ("verbosity" in raw && !isVerbosity(raw["verbosity"])) {
      issues.push({
        code: "interlocutor.verbosity.type",
        message: Messages.interlocutor.verbosityType(nameVal),
        path: [...pathBase, "verbosity"],
        severity: "error"
      })
    }

    // service_tier
    if ("service_tier" in raw && !isServiceTier(raw["service_tier"])) {
      issues.push({
        code: "interlocutor.service_tier.type",
        message: Messages.interlocutor.serviceTierType(nameVal),
        path: [...pathBase, "service_tier"],
        severity: "error"
      })
    }

    // temperature
    if ("temperature" in raw) {
      if (typeof raw["temperature"] !== "number") {
        issues.push({
          code: "interlocutor.temperature.type",
          message: Messages.interlocutor.temperatureType(nameVal),
          path: [...pathBase, "temperature"],
          severity: "error"
        })
      } else if (raw["temperature"] > 1 || raw["temperature"] < 0) {
        issues.push({
          code: "interlocutor.temperature.range",
          message: Messages.interlocutor.temperatureRange(nameVal),
          path: [...pathBase, "temperature"],
          severity: "error"
        })
      }
    }

    // account
    if ("account" in raw && typeof raw["account"] !== "string") {
      issues.push({
        code: "interlocutor.account.type",
        message: Messages.interlocutor.accountType(nameVal),
        path: [...pathBase, "account"],
        severity: "error",
      })
    }

    // environment
    if ("env" in raw) {
      const env = raw["env"]
      const ok = isUseRefObject(env) || (
        isObjectRecord(env)
        && Object.values(env).every(value => typeof value === "string")
      )
      if (!ok) {
        issues.push({
          code: "interlocutor.env.type",
          message: Messages.interlocutor.envType(nameVal),
          path: [...pathBase, "env"],
          severity: "error",
        })
      }
    }

    // tools
    if ("tools" in raw) {
      const tools = raw["tools"]
      if (!(Array.isArray(tools))) {
        issues.push({
          code: "interlocutor.tools.type",
          message: Messages.interlocutor.toolsType(nameVal),
          path: [...pathBase, "tools"],
          severity: "error"
        })
      } else if (!tools.every((t) => isObjectRecord(t))) {
        issues.push({
          code: "interlocutor.tools.items",
          message: Messages.interlocutor.toolsItems(nameVal),
          path: [...pathBase, "tools"],
          severity: "error"
        })
      } else {
        tools.forEach((tool, i) => {
          if (!isObjectRecord(tool)) return

          const hasSandboxCap =
            "exec" in tool ||
            "mcp_command" in tool

          if (!hasSandboxCap || !("sandbox" in tool)) return

          const sandbox = tool["sandbox"]
          const ok = typeof sandbox === "string" || isUseRefObject(sandbox)
          if (ok) return

          issues.push({
            code: "tool.sandbox.type",
            message: Messages.header.sandboxType(),
            path: [...pathBase, "tools", i, "sandbox"],
            severity: "error",
          })
        })
      }
    }

    // interlocutor sandbox
    if ("sandbox" in raw) {
      const sandbox = raw["sandbox"]
      const ok = typeof sandbox === "string" || isUseRefObject(sandbox)
      if (!ok) {
        issues.push({
          code: "interlocutor.sandbox.type",
          message: Messages.interlocutor.sandboxType(nameVal),
          path: [...pathBase, "sandbox"],
          severity: "error",
        })
      }
    }

    // hooks
    if ("hooks" in raw) {
      const hooks = raw["hooks"]
      if (!(Array.isArray(hooks))) {
        issues.push({
          code: "interlocutor.hooks.type",
          message: Messages.interlocutor.hooksType(nameVal),
          path: [...pathBase, "hooks"],
          severity: "error"
        })
      } else {
        hooks.forEach((h, i: number) => {
          if (!isObjectRecord(h)) {
            issues.push({
              code: "interlocutor.hooks.items",
              message: Messages.interlocutor.hooksItems(nameVal),
              path: [...pathBase, "hooks", i],
              severity: "error"
            })
            return
          }
          if (isUseRefObject(h)) return

          validateHookObject(h, [...pathBase, "hooks", i], issues)
        })
      }
    }

    // output_schema
    if ("output_schema" in raw) {
      if (typeof raw["output_schema"] === "string") {
        if (!isLoadableSource(raw["output_schema"])) {
          issues.push({
            code: "interlocutor.output_schema.invalid",
            message: Messages.interlocutor.outputSchemaInvalid(
              nameVal,
              Messages.interlocutor.outputSchemaSourceType(),
            ),
            path: [...pathBase, "output_schema"],
            severity: "error",
          })
        }
      } else {
        try {
          validateJSONSchema(raw["output_schema"])
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          issues.push({
            code: "interlocutor.output_schema.invalid",
            message: Messages.interlocutor.outputSchemaInvalid(nameVal, msg),
            path: [...pathBase, "output_schema"],
            severity: "error",
          })
        }
      }
    }

    // unknown fields
    for (const key of Object.keys(raw)) {
      if (!INTERLOCUTOR_KEY_SET.has(key)) {
        issues.push({
          code: "interlocutor.field.unknown",
          message: Messages.interlocutor.unknownField(nameVal, key),
          path: [...pathBase, key],
          severity: "warning",
        })
      }
    }
  }

  if ("interlocutor" in root && root["interlocutor"]) {
    validateInter(root["interlocutor"] as Record<string, unknown>, ["interlocutor"])
  }
  if ("interlocutors" in root) {
    const inters = root["interlocutors"]
    if (!Array.isArray(inters)) {
      issues.push({
        code: "header.interlocutors.type",
        message: Messages.header.interlocutorsType(),
        path: ["interlocutors"],
        severity: "error"
      })
    } else {
      // Empty check logic:
      // If there is no single interlocutor, then the list cannot be empty.
      // But validateHeaderShape is usually checking local spec.
      // The validation rule in validateLecticHeaderSpec is:
      // if (!hasInterlocutor && (r['interlocutors'] as any[]).length === 0)
      // We can apply that here to the local spec: if local has both fields, and list is empty,
      // and single is missing... well, single might be in merged spec.
      // But if single is missing locally and list is empty locally, that's suspicious locally.
      // Let's stick to type checking the items.
      if (inters.length === 0 && !("interlocutor" in root)) {
         issues.push({
            code: "header.interlocutors.empty",
            message: Messages.header.interlocutorsEmpty(),
            path: ["interlocutors"],
            severity: "error"
         })
      }

      inters.forEach((it, i: number) => {
        if (isObjectRecord(it)) validateInter(it, ["interlocutors", i])
      })
    }
  }

  if ("id" in root && typeof root["id"] !== "string") {
    issues.push({
      code: "header.id.type",
      message: Messages.header.idType(),
      path: ["id"],
      severity: "error",
    })
  }

  // macros
  if ("macros" in root) {
    const macros = root["macros"]
    if (!Array.isArray(macros)) {
      issues.push({
        code: "header.macros.type",
        message: Messages.header.macrosType(),
        path: ["macros"],
        severity: "error"
      })
    } else {
      macros.forEach((m, i: number) => {
        if (!isObjectRecord(m)) return

        if (!("name" in m) || typeof m["name"] !== "string") {
          issues.push({
            code: "macro.name.missing",
            message: Messages.macro.nameMissing(),
            path: ["macros", i, "name"],
            severity: "error"
          })
        }

        const hasExpansion = "expansion" in m && typeof m["expansion"] === "string"
        const hasPre = "pre" in m && typeof m["pre"] === "string"
        const hasPost = "post" in m && typeof m["post"] === "string"

        if (!hasExpansion && !hasPre && !hasPost) {
          issues.push({
            code: "macro.expansion.missing",
            message: Messages.macro.expansionMissing(),
            path: ["macros", i],
            severity: "error"
          })
        }

        if ("completions" in m) {
          const completions = m["completions"]
          if (typeof completions === "string") {
            const trimmed = completions.trimStart()
            const isFileSource = trimmed.startsWith("file:")
            const isExecSource = trimmed.startsWith("exec:")
            if (!isFileSource && !isExecSource) {
              issues.push({
                code: "macro.completions.source",
                message: Messages.macro.completionSourceType(),
                path: ["macros", i, "completions"],
                severity: "error",
              })
            }
          } else if (Array.isArray(completions)) {
            completions.forEach((entry, j: number) => {
              if (!isObjectRecord(entry) || typeof entry["completion"] !== "string") {
                issues.push({
                  code: "macro.completions.item.type",
                  message: Messages.macro.completionItemType(),
                  path: ["macros", i, "completions", j],
                  severity: "error",
                })
                return
              }

              if ("detail" in entry && typeof entry["detail"] !== "string") {
                issues.push({
                  code: "macro.completions.item.detail",
                  message: Messages.macro.completionItemDetailType(),
                  path: ["macros", i, "completions", j, "detail"],
                  severity: "error",
                })
              }

              if (
                "documentation" in entry
                && typeof entry["documentation"] !== "string"
              ) {
                issues.push({
                  code: "macro.completions.item.documentation",
                  message: Messages.macro.completionItemDocumentationType(),
                  path: ["macros", i, "completions", j, "documentation"],
                  severity: "error",
                })
              }

              if (
                "label_description" in entry
                && typeof entry["label_description"] !== "string"
              ) {
                issues.push({
                  code: "macro.completions.item.label_description",
                  message: Messages.macro.completionItemLabelDescriptionType(),
                  path: [
                    "macros",
                    i,
                    "completions",
                    j,
                    "label_description",
                  ],
                  severity: "error",
                })
              }

            })
          } else {
            issues.push({
              code: "macro.completions.type",
              message: Messages.macro.completionsType(),
              path: ["macros", i, "completions"],
              severity: "error",
            })
          }
        }

        if ("completion_trigger" in m) {
          const trigger = m["completion_trigger"]
          if (trigger !== "auto" && trigger !== "manual") {
            issues.push({
              code: "macro.completion_trigger.type",
              message: Messages.macro.completionTriggerType(),
              path: ["macros", i, "completion_trigger"],
              severity: "error",
            })
          }
        }
      })
    }
  }

  // sandbox
  if ("sandbox" in root) {
    const sandbox = root["sandbox"]
    const ok = typeof sandbox === "string" || isUseRefObject(sandbox)

    if (!ok) {
      issues.push({
        code: "header.sandbox.type",
        message: Messages.header.sandboxType(),
        path: ["sandbox"],
        severity: "error"
      })
    }
  }

  // kits
  if ("kits" in root) {
    const kits = root["kits"]
    if (!Array.isArray(kits)) {
      issues.push({
        code: "header.kits.type",
        message: Messages.header.kitsType(),
        path: ["kits"],
        severity: "error"
      })
    } else {
      kits.forEach((b, i: number) => {
        if (!isObjectRecord(b)) return
        if (!("name" in b) || typeof b["name"] !== "string") {
          issues.push({
            code: "kit.name.missing",
            message: Messages.kit.nameMissing(),
            path: ["kits", i, "name"],
            severity: "error"
          })
        }
        const nameVal = typeof b?.["name"] === "string" ? b["name"] : "<unknown>"
        if (!("tools" in b)) {
          issues.push({
            code: "kit.tools.missing",
            message: Messages.kit.toolsMissing(nameVal),
            path: ["kits", i, "tools"],
            severity: "error"
          })
        } else if (!Array.isArray(b["tools"])) {
          issues.push({
            code: "kit.tools.type",
            message: Messages.kit.toolsType(nameVal),
            path: ["kits", i, "tools"],
            severity: "error"
          })
        } else if (!(b["tools"].every((t) => isObjectRecord(t)))) {
          issues.push({
            code: "kit.tools.items",
            message: Messages.kit.toolsItems(nameVal),
            path: ["kits", i, "tools"],
            severity: "error"
          })
        }

        if ("description" in b && typeof b["description"] !== "string") {
          issues.push({
            code: "kit.description.type",
            message: Messages.kit.descriptionType(),
            path: ["kits", i, "description"],
            severity: "error"
          })
        }
      })
    }
  }

  // hooks
  if ("hooks" in root) {
    const hooks = root["hooks"]
    if (!Array.isArray(hooks)) {
      issues.push({
        code: "header.hooks.type",
        message: Messages.header.hooksType(),
        path: ["hooks"],
        severity: "error"
      })
    } else {
      hooks.forEach((h, i: number) => {
        if (!isObjectRecord(h)) return

        if (isUseRefObject(h)) return

        validateHookObject(h, ["hooks", i], issues)
      })
    }
  }

  return issues
}
