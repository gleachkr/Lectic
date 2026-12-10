import { describe, it, expect, afterAll } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer, type Server, type ServerResponse } from 'http'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { version } from '../package.json'

type CliResult = {
    exitCode: number
    stdout: string
    stderr: string
}

async function runMain(
    argv: string[],
    env: Record<string, string> = {}
): Promise<CliResult> {
    const mainPath = resolve(import.meta.dir, 'main.ts')
    const proc = Bun.spawn({
        cmd: [process.execPath, mainPath, ...argv],
        cwd: process.cwd(),
        env: {
            ...process.env,
            LECTIC_CONFIG: "not-a-directory",
            ...env,
        },
        stdout: 'pipe',
        stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    const exitCode = await proc.exited

    return { exitCode, stdout, stderr }
}

async function waitForExists(path: string, timeoutMs = 1000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs

    while (Date.now() < deadline) {
        if (existsSync(path)) return true
        await Bun.sleep(25)
    }

    return existsSync(path)
}

function writeOpenAIStreamChunk(
    res: ServerResponse,
    chunk: object | '[DONE]'
): void {
    const payload = typeof chunk === 'string' ? chunk : JSON.stringify(chunk)
    res.write(`data: ${payload}\n\n`)
}

async function waitFor<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return Promise.race([
        promise,
        Bun.sleep(timeoutMs).then(() => {
            throw new Error(`timed out after ${timeoutMs} ms`)
        }),
    ])
}

async function listenForOpenAI(server: Server): Promise<string> {
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject)
            resolve()
        })
    })
    const address = server.address()
    if (!address || typeof address === 'string') {
        throw new Error('Expected a TCP server address')
    }
    return `http://127.0.0.1:${address.port}/v1`
}

async function closeServer(server: Server): Promise<void> {
    if (!server.listening) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
}

describe('main parse command CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lectic-main-parse-'))

    afterAll(() => {
        rmSync(dir, { recursive: true, force: true })
    })

    it('accepts "lectic parse -f <file>"', async () => {
        const file = join(dir, 'conversation.lec')
        writeFileSync(
            file,
            [
                '---',
                'interlocutor:',
                '  name: Assistant',
                '  prompt: hi',
                '---',
                '',
                'hello',
                '',
            ].join('\n')
        )

        const result = await runMain(['parse', '-f', file])

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toContain('"messages"')
    })
})

describe('main generate CLI flags', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lectic-main-generate-'))

    afterAll(() => {
        rmSync(dir, { recursive: true, force: true })
    })

    it('accepts "lectic -i -f <file>"', async () => {
        const file = join(dir, 'conversation.lec')
        writeFileSync(file, 'hello\n')

        const result = await runMain(['-i', '-f', file, '--version'])

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toBe(`${version}\n`)
    })

    it('accepts "lectic -if <file>"', async () => {
        const file = join(dir, 'conversation-short.lec')
        writeFileSync(file, 'hello\n')

        const result = await runMain(['-if', file, '--version'])

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toBe(`${version}\n`)
    })

    it('rejects "lectic -i" without "-f"', async () => {
        const result = await runMain(['-i', '--version'])

        expect(result.exitCode).toBe(1)
        expect(result.stderr).toBe('')
        expect(result.stdout).toContain(
            "You can't use --inplace without --file"
        )
    })

    it('prints an Anthropic token-limit error without saving the turn', async () => {
        const file = join(dir, 'truncated.lec')
        const original = `---
interlocutor:
    name: Assistant
    prompt: Be helpful.
    provider: anthropic
    model: claude-opus-5-5
    max_tokens: 8
---

Hello
`
        writeFileSync(file, original)

        const server = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: () => {
                const events = [
                    {
                        type: 'message_start',
                        message: {
                            id: 'msg_partial', type: 'message', role: 'assistant',
                            model: 'claude-opus-5-5', content: [],
                            stop_reason: null, stop_sequence: null,
                            usage: { input_tokens: 1, output_tokens: 0 },
                        },
                    },
                    {
                        type: 'content_block_start', index: 0,
                        content_block: { type: 'text', text: '' },
                    },
                    {
                        type: 'content_block_delta', index: 0,
                        delta: { type: 'text_delta', text: 'The answer is' },
                    },
                    { type: 'content_block_stop', index: 0 },
                    {
                        type: 'message_delta',
                        delta: { stop_reason: 'max_tokens', stop_sequence: null },
                        usage: { output_tokens: 8 },
                    },
                    { type: 'message_stop' },
                ]
                const body = events.map(event => (
                    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
                )).join('')
                return new Response(body, {
                    headers: { 'content-type': 'text/event-stream' },
                })
            },
        })
        try {
            const result = await runMain(['--format', 'block', '-if', file], {
                ANTHROPIC_API_KEY: 'test-key',
                ANTHROPIC_BASE_URL: server.url.origin,
            })
            expect(result.exitCode).toBe(1)
            expect(result.stdout).toBe([
                ':::Assistant', '',
                'The answer is', '',
                '<error>',
                'Anthropic reached the max_tokens limit. The response is incomplete.',
                'Raise max_tokens or lower thinking_effort if your model supports it.',
                '</error>', '', ':::',
            ].join('\n'))
            expect(readFileSync(file, 'utf8')).toBe(original)
        } finally {
            await server.stop(true)
        }
    })

    it('waits for background run_end hooks before exit', async () => {
        const hookOut = join(dir, 'run-end-hook.txt')
        const file = join(dir, 'run-end.lec')
        const cacheDir = join(dir, 'cache')
        const stateDir = join(dir, 'state')

        writeFileSync(
            file,
            [
                '---',
                'hooks:',
                '  - on: run_end',
                '    mode: background',
                '    allow_failure: true',
                '    env:',
                `      OUT: ${hookOut}`,
                '    do: |',
                '      #!/usr/bin/env bash',
                '      sleep 0.1',
                '      printf end > "$OUT"',
                'interlocutor:',
                '  name: Assistant',
                '  prompt: hi',
                '  provider: ollama',
                '  model: llama3.2',
                '---',
                '',
                'hello',
                '',
            ].join('\n')
        )

        const result = await runMain([
            '--format',
            'none',
            '-f',
            file,
        ], {
            LECTIC_CACHE: cacheDir,
            LECTIC_STATE: stateDir,
        })

        expect(result.exitCode).toBe(1)
        expect(await waitForExists(hookOut)).toBe(true)
        expect(await Bun.file(hookOut).text()).toBe('end')
    })

    it('stops writing streamed output after SIGINT closes block', async () => {
        const hookOut = join(dir, 'sigint-output-hook.txt')
        const preOut = join(dir, 'sigint-output-pre.txt')
        const file = join(dir, 'sigint-output.lec')
        const cacheDir = join(dir, 'sigint-output-cache')
        const stateDir = join(dir, 'sigint-output-state')

        const server = createServer((_req, res) => {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
            })
            writeOpenAIStreamChunk(res, {
                id: 'chatcmpl-test',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'llama3.2',
                choices: [{
                    index: 0,
                    delta: { role: 'assistant', content: 'before tool' },
                    finish_reason: null,
                }],
            })
            writeOpenAIStreamChunk(res, {
                id: 'chatcmpl-test',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'llama3.2',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{
                            index: 0,
                            id: 'call_slow',
                            type: 'function',
                            function: {
                                name: 'slow_tool',
                                arguments: '{"argv":[]}',
                            },
                        }],
                    },
                    finish_reason: null,
                }],
            })
            writeOpenAIStreamChunk(res, {
                id: 'chatcmpl-test',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'llama3.2',
                choices: [{
                    index: 0,
                    delta: {},
                    finish_reason: 'tool_calls',
                }],
                usage: {
                    prompt_tokens: 1,
                    completion_tokens: 1,
                    total_tokens: 2,
                },
            })
            writeOpenAIStreamChunk(res, '[DONE]')
            res.end()
        })
        const baseURL = await listenForOpenAI(server)

        try {
            writeFileSync(
                file,
                [
                    '---',
                    'hooks:',
                    '  - on: run_end',
                    '    env:',
                    `      OUT: ${hookOut}`,
                    '    do: |',
                    '      #!/usr/bin/env bash',
                    '      sleep 0.3',
                    '      printf end > "$OUT"',
                    '  - on: tool_use_pre',
                    '    env:',
                    `      OUT: ${preOut}`,
                    '    do: |',
                    '      #!/usr/bin/env bash',
                    '      printf started > "$OUT"',
                    'interlocutor:',
                    '  name: Assistant',
                    '  prompt: hi',
                    '  provider: openai/chat',
                    '  model: gpt-test',
                    '  tools:',
                    '    - name: slow_tool',
                    '      exec: bash -lc "sleep 0.05; echo TOOL_DONE"',
                    '---',
                    '',
                    'hello',
                    '',
                ].join('\n')
            )

            const mainPath = resolve(import.meta.dir, 'main.ts')
            const proc = Bun.spawn({
                cmd: [process.execPath, mainPath, '--format', 'block', '-f', file],
                cwd: process.cwd(),
                env: {
                    ...process.env,
                    LECTIC_CONFIG: 'not-a-directory',
                    OPENAI_API_KEY: 'test-key',
                    OPENAI_BASE_URL: baseURL,
                    LECTIC_CACHE: cacheDir,
                    LECTIC_STATE: stateDir,
                },
                stdout: 'pipe',
                stderr: 'pipe',
            })

            expect(await waitForExists(preOut, 3000)).toBe(true)
            proc.kill('SIGINT')

            const stdout = await new Response(proc.stdout).text()
            const stderr = await new Response(proc.stderr).text()
            const exitCode = await waitFor(proc.exited, 3000)

            expect(exitCode).toBe(130)
            expect(stderr).toBe('')
            expect(stdout).toContain(':::Assistant')
            expect(stdout).toContain('before tool')
            expect(stdout).toContain(':::')
            expect(stdout).not.toContain('TOOL_DONE')
            expect(stdout).not.toContain('<tool-call')
        } finally {
            await closeServer(server)
        }
    })

    it('runs run_end hooks before exiting on SIGINT', async () => {
        const hookOut = join(dir, 'run-end-sigint-hook.txt')
        const file = join(dir, 'run-end-sigint.lec')
        const cacheDir = join(dir, 'sigint-cache')
        const stateDir = join(dir, 'sigint-state')

        let sawRequest!: () => void
        const requestSeen = new Promise<void>((resolve) => {
            sawRequest = resolve
        })
        const server = createServer((req) => {
            if (req.url?.includes('/v1/chat/completions')) sawRequest()
        })
        const baseURL = await listenForOpenAI(server)

        try {
            writeFileSync(
                file,
                [
                    '---',
                    'hooks:',
                    '  - on: run_end',
                    '    env:',
                    `      OUT: ${hookOut}`,
                    '    do: |',
                    '      #!/usr/bin/env bash',
                    '      printf "status=%s\\n" "$RUN_STATUS" > "$OUT"',
                    '      printf "error=%s\\n" "${RUN_ERROR_MESSAGE:-}" >> "$OUT"',
                    'interlocutor:',
                    '  name: Assistant',
                    '  prompt: hi',
                    '  provider: openai/chat',
                    '  model: gpt-test',
                    '---',
                    '',
                    'hello',
                    '',
                ].join('\n')
            )

            const mainPath = resolve(import.meta.dir, 'main.ts')
            const proc = Bun.spawn({
                cmd: [process.execPath, mainPath, '--format', 'none', '-f', file],
                cwd: process.cwd(),
                env: {
                    ...process.env,
                    LECTIC_CONFIG: 'not-a-directory',
                    OPENAI_API_KEY: 'test-key',
                    OPENAI_BASE_URL: baseURL,
                    LECTIC_CACHE: cacheDir,
                    LECTIC_STATE: stateDir,
                },
                stdout: 'pipe',
                stderr: 'pipe',
            })

            await waitFor(requestSeen, 3000)
            proc.kill('SIGINT')

            const stdout = await new Response(proc.stdout).text()
            const stderr = await new Response(proc.stderr).text()
            const exitCode = await waitFor(proc.exited, 3000)

            expect(exitCode).toBe(130)
            expect(stdout).toBe('')
            expect(stderr).toBe('')
            expect(await waitForExists(hookOut)).toBe(true)

            const hookText = await Bun.file(hookOut).text()
            expect(hookText).toContain('status=error\n')
            expect(hookText).toContain('error=Interrupted by SIGINT\n')
        } finally {
            await closeServer(server)
        }
    })
})
