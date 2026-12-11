import { program, type OptionValues } from 'commander'
import { parseLectic, getYaml } from './parsing/parse'
import { getIncludes, getLecticString, } from './utils/cli'
import { dirname } from 'path'

import { UserMessage, AssistantMessage } from './types/message'
import { parseAssistantMessage, type ParsedMessage }
    from './parsing/assistantContent'
import { remark } from 'remark'
import remarkDirective from 'remark-directive'
import * as YAML from 'yaml'
import type { RootContent, Root } from 'mdast'
import { Logger } from './logging/logger'
import { isObjectRecord } from './types/guards'

type ParsedLectic = {
    header: unknown
    messages: ParsedMessage[]
}

function isToolCallNode(node: unknown ): node is { type: 'tool-call'; value: string } {
    return isObjectRecord(node) && 
        node["type"] === 'tool-call' && 
        typeof node["value"] === 'string'
}

function isInlineAttachmentNode(node: unknown): node is { type: 'inline-attachment'; value: string } {
    return isObjectRecord(node) && 
        node["type"] === 'inline-attachment' && 
        typeof node["value"] === 'string'
}

function isThoughtBlockNode(node: unknown): node is { type: 'thought-block'; value: string } {
    return isObjectRecord(node) &&
        node["type"] === 'thought-block' &&
        typeof node["value"] === 'string'
}

type ParseOpts = OptionValues & {
    yaml?: boolean, reverse?: boolean, effectiveHeader?: boolean
}

type ParseCmdOpts = Partial<OptionValues> & {
    yaml?: boolean
    reverse?: boolean
    effectiveHeader?: boolean
}

export async function parseCmd(cmdOpts: ParseCmdOpts = {}) {
    const globalOpts = program.opts()
    // Merge options, prioritizing command options
    const opts = { ...globalOpts, ...cmdOpts } as ParseOpts

    if (opts.reverse && opts.effectiveHeader) {
        throw new Error("--effective-header cannot be used with --reverse")
    }
    if (opts.reverse) {
        await handleReverse(opts)
    } else {
        await handleParse(opts)
    }
}

async function handleParse(opts: ParseOpts) {
    
    const lecticString = await getLecticString(opts)
    const rawHeaderYaml = getYaml(lecticString)
    const header = rawHeaderYaml ? {raw : rawHeaderYaml, ...YAML.parse(rawHeaderYaml)} : {}
    
    // We use the standard parseLectic logic (including system configs) to get
    // the Lectic object, which ensures we have a valid header and can identify
    // interlocutors in the body. But for the output `header` field, we use the
    // raw YAML from the file.
    
    const docPath = opts["file"]
    const docDir = docPath ? dirname(docPath) : process.cwd()

    const includes = await getIncludes(rawHeaderYaml, docDir, docDir)
    const lectic = await parseLectic(lecticString, includes)
    
    const messages: ParsedMessage[] = []
    
    for (const msg of lectic.body.messages) {
        if (msg instanceof UserMessage) {
            const ast = remark().use(remarkDirective).parse(msg.raw)
            messages.push({ role: 'user', content: ast.children })
        } else if (msg instanceof AssistantMessage) {
            messages.push(parseAssistantMessage(msg))
        }
    }
    
    const output: ParsedLectic = {
        header: opts.effectiveHeader ? lectic.header.spec : header,
        messages: messages
    }
    
    if (opts.yaml) {
        await Logger.write(YAML.stringify(output, null, { blockQuote: "literal" }))
    } else {
        await Logger.write(JSON.stringify(output, null, 2))
    }
}

async function handleReverse(opts: ParseOpts) {

    const inputString = await getLecticString(opts)
    
    let input: ParsedLectic
    try {
        // Parse input as YAML (superset of JSON)
        input = YAML.parse(inputString) as ParsedLectic
    } catch (e) {
        throw new Error(`Failed to parse input: ${e instanceof Error ? e.message : String(e)}`)
    }
    
    if (!input || typeof input !== 'object') {
        throw new Error("Invalid input format")
    }
    
    // Reconstruct Header
    const headerYaml = input.header && Object.keys(input.header).length > 0 
        ? YAML.stringify(input.header).trim() 
        : ""
        
    let output = ""
    if (headerYaml) {
        output += `---\n${headerYaml}\n---\n\n`
    }
    
    // Reconstruct Body
    if (Array.isArray(input.messages)) {
        for (const msg of input.messages) {
            if (msg.role === 'user') {
                const root: Root = { type: 'root', children: msg.content as RootContent[] }
                const markdown = remark().use(remarkDirective).stringify(root)
                output += `${markdown.trim()}\n\n`
            } else if (msg.role === 'assistant') {
                output += `:::${msg.name}\n\n`
                
                const children = msg.content
                let currentMarkdownNodes: RootContent[] = []
                
                const flushMarkdown = () => {
                    if (currentMarkdownNodes.length > 0) {
                        const root: Root = { type: 'root', children: currentMarkdownNodes }
                        const markdown = remark().use(remarkDirective).stringify(root)
                        output += `${markdown.trim()}\n\n`
                        currentMarkdownNodes = []
                    }
                }
                
                for (const node of children) {
                    if (isToolCallNode(node)) {
                        flushMarkdown()
                        output += `${node.value.trim()}\n\n`
                    } else if (isInlineAttachmentNode(node)) {
                        flushMarkdown()
                        output += `${node.value.trim()}\n\n`
                    } else if (isThoughtBlockNode(node)) {
                        flushMarkdown()
                        output += `${node.value.trim()}\n\n`
                    } else {
                        // Cast to RootContent (mdast node)
                        currentMarkdownNodes.push(node)
                    }
                }
                flushMarkdown()
                
                output += `:::\n\n`
            }
        }
    }
    
    // Clean up extra newlines at end
    output = output.trim() + "\n"
    
    await Logger.write(output)
}
