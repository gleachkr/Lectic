import { type LLMProvider, isLLMProvider } from "./provider"
import { type Tool } from "./tool"
import { type HookSpec, type Hook, isHookSpecList } from "./hook"
import { type JSONSchema, validateJSONSchema } from "./schema"
import { Messages } from "../constants/messages"
import { isLoadableSource, loadFrom } from "../utils/loader"
import {
    isThinkingEffort,
    type ThinkingEffort,
} from "./thinkingEffort"
import { isVerbosity, type Verbosity } from "./verbosity"
import { isServiceTier, type ServiceTier } from "./serviceTier"
import * as YAML from "yaml"

// TODO Possibly this should be a union type over per-backend interfaces.
export type Interlocutor = {
    prompt : string
    name : string
    provider? : LLMProvider
    tools? : object[]
    registry?: Record<string, Tool>
    model? : string
    account? : string
    temperature? : number
    max_tokens? : number
    max_tool_use? : number
    nocache? : boolean
    upload_cache?: boolean
    hooks? : HookSpec[]
    active_hooks?: Hook[]
    thinking_budget?: number
    thinking_effort?: ThinkingEffort
    verbosity?: Verbosity
    service_tier?: ServiceTier
    sandbox?: string
    env?: Record<string, string>

    // Constrain the assistant's output to a structured JSON response.
    output_schema?: JSONSchema
}

export type InterlocutorSpec = Omit<Interlocutor, "output_schema"> & {
    output_schema?: JSONSchema | string
}

export function validateInterlocutor(raw : unknown) : raw is InterlocutorSpec {
    if (typeof raw !== "object") {
        throw Error(Messages.interlocutor.baseNeedsNamePrompt(raw))
    } 
    if (raw === null) {
        throw Error(Messages.interlocutor.baseNull())
    } 
    if (!("name" in raw) || typeof raw.name !== "string") {
        throw Error(Messages.interlocutor.nameMissing())
    } 
    if (!("prompt" in raw) || typeof raw.prompt !== "string") {
        const name = typeof raw?.name === "string" ? raw.name : "<unknown>"
        throw Error(Messages.interlocutor.promptMissing(name))
    } 
    if (("model" in raw) && typeof raw.model !== "string") {
        throw Error(Messages.interlocutor.modelType(raw.name))
    } 
    if (("provider" in raw) && !isLLMProvider(raw.provider)) {
        throw Error(Messages.interlocutor.providerEnum(raw.name))
    } 
    if (("max_tokens" in raw) && typeof raw.max_tokens !== "number") {
        throw Error(Messages.interlocutor.maxTokensType(raw.name))
    } 
    if (("max_tool_use" in raw) && typeof raw.max_tool_use !== "number") {
        throw Error(Messages.interlocutor.maxToolUseType(raw.name))
    } 
    if (("nocache" in raw) && typeof raw.nocache!== "boolean") {
        throw Error(Messages.interlocutor.nocacheType(raw.name))
    } 
    if ("upload_cache" in raw && typeof raw.upload_cache !== "boolean") {
        throw Error(Messages.interlocutor.uploadCacheType(raw.name))
    }
    if (("thinking_budget" in raw) && !Number.isInteger(raw.thinking_budget)) {
        throw Error(Messages.interlocutor.thinkingBudgetType(raw.name))
    } 
    if (("thinking_effort" in raw) &&
        !isThinkingEffort(raw.thinking_effort)) {
        throw Error(Messages.interlocutor.thinkingEffortType(raw.name))
    }
    if (("verbosity" in raw) && !isVerbosity(raw.verbosity)) {
        throw Error(Messages.interlocutor.verbosityType(raw.name))
    }
    if (("service_tier" in raw) && !isServiceTier(raw.service_tier)) {
        throw Error(Messages.interlocutor.serviceTierType(raw.name))
    }
    if (("account" in raw) && typeof raw.account !== "string") {
        throw Error(Messages.interlocutor.accountType(raw.name))
    }
    if (("sandbox" in raw) && typeof raw.sandbox !== "string") {
        throw Error(Messages.interlocutor.sandboxType(raw.name))
    }
    if (("env" in raw) && (
        typeof raw.env !== "object" || raw.env === null ||
        !Object.values(raw.env).every(value => typeof value === "string")
    )) {
        throw Error(Messages.interlocutor.envType(raw.name))
    }
    if (("output_schema" in raw)) {
        if (typeof raw.output_schema === "string") {
            if (!isLoadableSource(raw.output_schema)) {
                throw Error(Messages.interlocutor.outputSchemaInvalid(
                    raw.name,
                    Messages.interlocutor.outputSchemaSourceType(),
                ))
            }
        } else {
            try {
                validateJSONSchema(raw.output_schema)
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e)
                throw Error(Messages.interlocutor.outputSchemaInvalid(raw.name, msg))
            }
        }
    }
    if (("temperature" in raw)) {
        if (typeof raw.temperature !== "number") {
            throw Error(Messages.interlocutor.temperatureType(raw.name))
        } else if (raw.temperature > 1 || raw.temperature < 0) {
            throw Error(Messages.interlocutor.temperatureRange(raw.name))
        }
    } 
    if (("tools" in raw)) {
        if (!(typeof raw.tools === "object" && raw.tools instanceof Array)) {
            throw Error(Messages.interlocutor.toolsType(raw.name))
        } else if (!(raw.tools.every(t => typeof t === "object"))) {
            throw Error(Messages.interlocutor.toolsItems(raw.name))
        }
    }
    if (("hooks" in raw)) {
        if (!Array.isArray(raw.hooks)) {
            throw Error(Messages.interlocutor.hooksType(raw.name))
        } else if (!isHookSpecList(raw.hooks)) {
            throw Error(Messages.interlocutor.hooksItems(raw.name))
        }
    }
    return true
}

export async function loadInterlocutorAccount(
    raw: InterlocutorSpec,
    env: Record<string, string> = {},
): Promise<string | undefined> {
    if (raw.account === undefined) return undefined

    const loaded = await loadFrom(raw.account, env)
    if (typeof loaded !== "string") {
        throw Error(Messages.interlocutor.accountType(raw.name))
    }

    return isLoadableSource(raw.account) ? loaded.trim() : loaded
}

export async function validateAndLoadOutputSchema(
    raw: InterlocutorSpec,
    env: Record<string, string> = {},
): Promise<JSONSchema | undefined> {
    if (raw.output_schema === undefined) return undefined

    if (typeof raw.output_schema !== "string") {
        validateJSONSchema(raw.output_schema)
        return raw.output_schema
    }

    try {
        if (!isLoadableSource(raw.output_schema)) {
            throw Messages.interlocutor.outputSchemaSourceType()
        }
        const loaded = await loadFrom(raw.output_schema, env)
        if (typeof loaded !== "string") {
            throw "schema source didn't produce text"
        }
        const parsed = YAML.parse(loaded)
        if (validateJSONSchema(parsed)) return parsed
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        throw Error(Messages.interlocutor.outputSchemaInvalid(raw.name, msg))
    }
}
