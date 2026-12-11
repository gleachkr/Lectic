import { remark } from "remark"
import remarkDirective from "remark-directive"
import { type RootContent } from "mdast"
import { type PrivateBlockKind } from "../types/backend"
import { type AssistantMessage } from "../types/message"
import { isSerializedCall } from "../types/tool"
import { isSerializedInlineAttachment } from "../types/inlineAttachment"
import { isSerializedThoughtBlock } from "../types/thought"

type ToolCallNode = {
    type: 'tool-call'
    value: string
}

type InlineAttachmentNode = {
    type: 'inline-attachment'
    value: string
}

type ThoughtBlockNode = {
    type: 'thought-block'
    value: string
}

type ParsedContentNode =
    RootContent | ToolCallNode | InlineAttachmentNode | ThoughtBlockNode

export type ParsedMessage = {
    role: 'user' | 'assistant'
    name?: string
    content: ParsedContentNode[]
}

export type PrivateBlock = {
    offset: number; length: number; kind: PrivateBlockKind
}

function redactBlocks(raw: string, blocks: PrivateBlock[]): string {
    const pieces: string[] = []
    let cursor = 0
    for (const { offset, length, kind } of blocks) {
        pieces.push(raw.slice(cursor, offset), `<!-- lectic-omitted:${kind} -->`)
        cursor = offset + length
    }
    pieces.push(raw.slice(cursor))
    return pieces.join('')
}

export function parseAssistantMessage(
    message: AssistantMessage, privateBlocks?: PrivateBlock[],
): ParsedMessage {
    // Replace generated payloads before parsing: model Markdown (e.g. an
    // unclosed fence) can otherwise absorb arbitrary following blocks.
    const raw = privateBlocks ? redactBlocks(message.raw, privateBlocks)
        : message.raw
    const ast = remark().use(remarkDirective).parse(raw)
    const content = ast.children.map((node): ParsedContentNode => {
        if (node.type !== 'html') return node
        if (privateBlocks) {
            const marker = /^<!-- lectic-omitted:(tool-call|inline-attachment|thought-block) -->$/
                .exec(node.value)?.[1]
            if (marker === 'tool-call' || marker === 'inline-attachment'
                || marker === 'thought-block') return { type: marker, value: '' }
            if (node.value.trimStart().startsWith('<!--')) {
                return { type: 'html', value: '<!-- omitted -->' }
            }
        }
        const value = privateBlocks ? '' : node.value
        if (isSerializedCall(node.value)) return { type: 'tool-call', value }
        if (isSerializedInlineAttachment(node.value)) {
            return { type: 'inline-attachment', value }
        }
        if (isSerializedThoughtBlock(node.value)) {
            return { type: 'thought-block', value }
        }
        return node
    })
    return { role: 'assistant', name: message.name, content }
}
