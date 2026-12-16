import { describe, it, expect, afterAll } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer, type Server, type ServerResponse } from 'http'
import { tmpdir } from 'os'
import { join, relative, resolve } from 'path'

import { version } from '../package.json'

type CliResult = {
    exitCode: number
    stdout: string
    stderr: string
}

async function runMain(
    argv: string[],
    env: Record<string, string> = {},
    stdin?: string,
): Promise<CliResult> {
    const mainPath = resolve(import.meta.dir, 'main.ts')
    // Auto-selection must never pick up the invoking user's provider keys.
    const inherited = { ...process.env }
    delete inherited['ANTHROPIC_API_KEY']
    delete inherited['GEMINI_API_KEY']
    delete inherited['OPENAI_API_KEY']
    delete inherited['OPENROUTER_API_KEY']
    const proc = Bun.spawn({
        cmd: [process.execPath, mainPath, ...argv],
        cwd: process.cwd(),
        env: {
            ...inherited,
            LECTIC_CONFIG: "not-a-directory",
            ...env,
        },
        stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
        stdout: 'pipe',
        stderr: 'pipe',
    })

    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    const exitCode = await proc.exited

    return { exitCode, stdout, stderr }
}

function readEvents(stdout: string) {
    expect(stdout.endsWith('\n')).toBe(true)
    return stdout.slice(0, -1).split('\n').map(line => JSON.parse(line))
}

async function waitForExists(path: string, timeoutMs = 1000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs

    while (Date.now() < deadline) {
        if (existsSync(path)) return true
        await Bun.sleep(25)
    }

    return existsSync(path)
}

function startOpenAIResponse(res: ServerResponse, text: string) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const emit = (event: object) => res.write(`data: ${JSON.stringify(event)}\n\n`)
    const part = { type: 'output_text', text, annotations: [] }
    const message = {
        id: 'msg_1', type: 'message', role: 'assistant',
        status: 'completed', content: [part],
    }
    emit({ type: 'response.created', response: { output: [] } })
    emit({ type: 'response.output_item.added', output_index: 0,
        item: { ...message, status: 'in_progress', content: [] } })
    emit({ type: 'response.content_part.added', output_index: 0,
        item_id: message.id, content_index: 0, part: { ...part, text: '' } })
    emit({ type: 'response.output_text.delta', output_index: 0,
        item_id: message.id, content_index: 0, delta: text })
    return { emit, message }
}

function writeOpenAIResponse(
    res: ServerResponse,
    text: string,
    tool?: { name: string; argv: string[] }
): void {
    const { emit, message } = startOpenAIResponse(res, text)
    emit({ type: 'response.output_item.done', output_index: 0, item: message })
    const output: object[] = [message]
    if (tool) {
        const call = {
            id: 'fc_1', type: 'function_call', call_id: 'a-call',
            name: tool.name, status: 'completed',
            arguments: JSON.stringify({ argv: tool.argv }),
        }
        output.push(call)
        emit({ type: 'response.output_item.added', output_index: 1,
            item: { ...call, status: 'in_progress', arguments: '' } })
        emit({ type: 'response.output_item.done', output_index: 1, item: call })
    }
    emit({ type: 'response.completed', response: {
        status: 'completed', output,
        usage: { input_tokens: 2, input_tokens_details: { cached_tokens: 0 },
            output_tokens: 1, total_tokens: 3 },
    } })
    res.end()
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

describe('CLI document identity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lectic-identity-'))
    const file = join(dir, 'my chat.lec')
    const path = relative(process.cwd(), file)
    const inherited = { LECTIC_FILE: join(dir, 'other.lec') }

    afterAll(() => rmSync(dir, { recursive: true, force: true }))

    it('resolves config paths for a new buffer', async () => {
        const draft = join(dir, 'draft.lec')
        const input = [
            '---', 'imports: [./settings.yaml]', 'interlocutor:',
            '  prompt: file:local:./prompt.md', '---', 'Unsaved',
        ].join('\n')
        writeFileSync(join(dir, 'lectic.yaml'), 'interlocutor:\n  name: Bot')
        writeFileSync(join(dir, 'settings.yaml'),
            'interlocutor:\n  model: test')
        const result = await runMain([
            'parse', '--effective-header', '--stdin-file', draft,
        ], inherited, input)
        expect(result.exitCode).toBe(0)
        const parsed = JSON.parse(result.stdout)
        expect(parsed.header.interlocutor).toMatchObject({
            name: 'Bot', model: 'test',
            prompt: `file:${join(dir, 'prompt.md')}`,
        })
        expect(parsed.messages[0].content[0].children[0].value)
            .toBe('Unsaved')
        expect(existsSync(draft)).toBe(false)
    })

    it('keeps identity through hook → subcommand, not anonymous stdin',
        async () => {
            const log = join(dir, 'identity')
            writeFileSync(join(dir, 'lectic-identify'), [
                '#!/bin/sh', 'printf "%s" "$LECTIC_FILE" > "$IDENTITY_LOG"',
            ].join('\n'), { mode: 0o755 })
            const input = [
                '---', 'interlocutor:', '  name: Bot', '  prompt: hello',
                'hooks:', '  - on: run_start', '    do: |', '      #!/bin/sh',
                '      cd "$LECTIC_RUNTIME"',
                '      "$TEST_BUN" "$TEST_MAIN" identify',
                '---', 'Buffer :env[LECTIC_FILE]!',
            ].join('\n')
            const requests: string[] = []
            const server = createServer((req, res) => {
                let body = ''
                req.setEncoding('utf8')
                req.on('data', data => { body += data })
                req.on('end', () => {
                    requests.push(body)
                    writeOpenAIResponse(res, 'OK')
                })
            })
            const env = {
                ...inherited, LECTIC_RUNTIME: dir, IDENTITY_LOG: log,
                TEST_BUN: process.execPath,
                TEST_MAIN: join(import.meta.dir, 'main.ts'),
                OPENAI_API_KEY: 'test-key',
                OPENAI_BASE_URL: await listenForOpenAI(server),
            }
            try {
                writeFileSync(file, 'Stale')
                const named = await runMain(
                    ['--stdin-file', path], env, input,
                )
                expect(named.exitCode).toBe(0)
                expect(named.stdout).not.toContain('Stale')
                expect(readFileSync(file, 'utf8')).toBe('Stale')
                expect(requests[0]).toContain(`Buffer ${file}!`)
                expect(readFileSync(log, 'utf8')).toBe(file)

                writeFileSync(file, input)
                const disk = await runMain(['-f', path], env, 'Appended')
                expect(disk.exitCode).toBe(0)
                expect(requests[1]).toContain(`Buffer ${file}!`)
                expect(requests[1]).toContain('Appended')
                expect(readFileSync(log, 'utf8')).toBe(file)

                const anonymous = await runMain([], env, input)
                expect(anonymous.exitCode).toBe(0)
                expect(requests[2]).toContain('Buffer !')
                expect(readFileSync(log, 'utf8')).toBe('')
            } finally {
                await closeServer(server)
            }
        })

    it('rejects competing sources and in-place writes', async () => {
        for (const args of [['-f', path], ['--inplace']]) {
            const result = await runMain([
                '--format', 'jsonl', '--stdin-file', path, ...args,
            ])
            expect(result.exitCode).toBe(1)
            expect(readEvents(result.stdout).at(-1)).toMatchObject({
                status: 'error', error: expect.stringContaining('--file'),
            })
        }
        const parse = await runMain([
            '-f', path, 'parse', '--stdin-file', path,
        ])
        expect(parse.exitCode).toBe(1)
        expect(parse.stderr.trim())
            .toBe('--stdin-file cannot be used with --file')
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

    it('rejects openai/chat instead of using the default provider', async () => {
        const file = join(dir, 'removed-provider.lec')
        writeFileSync(file, [
            '---', 'interlocutor:', '  name: Assistant', '  prompt: hi',
            '  provider: openai/chat', '---', '', 'Hello', '',
        ].join('\n'))
        const result = await runMain(['--format', 'jsonl', '-f', file], {
            OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: 'http://127.0.0.1:1',
        })
        expect(result.exitCode).toBe(1)
        expect(readEvents(result.stdout).at(-1)).toMatchObject({
            status: 'error', error: expect.stringContaining('provider'),
        })
    })

    it('frames generation setup errors as JSONL', async () => {
        const result = await runMain(['--format', 'jsonl', '-f',
            join(dir, 'missing.lec')])
        expect(result.exitCode).toBe(1)
        const events = readEvents(result.stdout)
        expect(events).toHaveLength(2)
        expect(events[0]).toMatchObject({ type: 'run_start', version: 1 })
        expect(events[1]).toMatchObject({ type: 'run_end', status: 'error' })
        expect(events[1]).not.toHaveProperty('message')
    })

    it('streams tool lifecycle and a final parsed message without payloads',
        async () => {
            const original = [
                '---', 'interlocutor:', '  name: Assistant', '  prompt: hi',
                '  tools:',
                '    - name: echo_result',
                '      exec: echo',
                '---', '', 'PRIVATE INPUT', '',
            ].join('\n')
            const file = join(dir, 'jsonl.lec')
            let openFence = false
            const final = '```result\nAn answer with 雪 and \u2028.\n```'
            // Omit provider and model to exercise OpenAI auto-selection.
            const requests: { path?: string; model: string }[] = []
            const server = createServer((req, res) => {
                let body = ''
                req.setEncoding('utf8')
                req.on('data', chunk => { body += chunk })
                req.on('end', () => {
                    requests.push({ path: req.url, model: JSON.parse(body).model })
                    if (requests.length % 2 === 1) {
                        writeOpenAIResponse(res, openFence ? '~~~' : 'Checking.', {
                            name: 'echo_result', argv: ['PRIVATE TOOL DATA'],
                        })
                    } else {
                        writeOpenAIResponse(res, openFence
                            ? `~~~\n\n${final}` : final)
                    }
                })
            })
            const baseURL = await listenForOpenAI(server)
            const env = { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: baseURL }
            try {
                writeFileSync(file, original)
                const result = await runMain(['--format', 'jsonl', '-if', file], env)
                expect(result.exitCode).toBe(0)
                const route = { path: '/v1/responses', model: 'gpt-6.2-sol' }
                expect(requests).toEqual([route, route])
                expect(result.stderr).toBe('')
                const events = readEvents(result.stdout)
                expect(events.map(event => event.type)).toEqual([
                    'run_start', 'text_delta', 'tool_start', 'tool_end',
                    'text_delta', 'run_end',
                ])
                expect(events[1]).toEqual({ type: 'text_delta', text: 'Checking.' })
                expect(events[2]).toMatchObject({ name: 'echo_result' })
                expect(events[3]).toMatchObject({ id: events[2].id, status: 'ok' })
                expect(events[3].duration_ms).toBeGreaterThanOrEqual(0)
                expect(events[4]).toMatchObject({ text: final })
                expect(events[5]).toMatchObject({
                    status: 'ok', usage: { input: 4, output: 2, total: 6 },
                    message: { role: 'assistant', name: 'Assistant' },
                })
                expect(events[5].message.content).toContainEqual({
                    type: 'tool-call', value: '',
                })
                expect(events[5].message.content.at(-1)).toMatchObject({
                    type: 'code', lang: 'result', value: 'An answer with 雪 and \u2028.',
                })
                expect(events[5]).not.toHaveProperty('transcript')
                expect(result.stdout).not.toContain('PRIVATE')
                expect(readFileSync(file, 'utf8')).toContain('PRIVATE TOOL DATA')

                // In the middle of an open fence, the same serialized tool
                // block would parse as literal code if not removed first.
                openFence = true
                writeFileSync(file, original)
                const archive = await runMain([
                    '--format', 'jsonl', '--jsonl-transcript', '-f', file,
                ], env)
                expect(archive.exitCode).toBe(0)
                const end = readEvents(archive.stdout).at(-1)!
                expect(JSON.stringify(end.message)).not.toContain('PRIVATE')
                expect(end.transcript).toContain('PRIVATE INPUT')
                expect(end.transcript).toContain('PRIVATE TOOL DATA')
                expect(readFileSync(file, 'utf8')).toBe(original)

                const withHook = original.replace('interlocutor:', [
                    'hooks:', '  - on: run_end', '    mode: background',
                    '    do: bash -c "exit 42"', 'interlocutor:',
                ].join('\n'))
                writeFileSync(file, withHook)
                const failed = await runMain(['--format', 'jsonl', '-f', file], env)
                expect(failed.exitCode).toBe(1)
                const error = readEvents(failed.stdout).at(-1)!
                expect(error).toMatchObject({ type: 'run_end', status: 'error' })
                expect(error.error).toContain('failed for run_end with exit code 42')
                expect(error).not.toHaveProperty('message')
            } finally {
                await closeServer(server)
            }
        })

    it('reports a blocked request without adding a turn or exposing headers', async () => {
        const input = [
            '---', 'interlocutor:', '  name: Assistant', '  prompt: hi',
            '  provider: openai', '  model: gpt-test', '---', '', 'Hello',
        ].join('\n')
        const server = Bun.serve({
            hostname: '127.0.0.1', port: 0,
            fetch: () => Response.json({ error: {
                message: 'Request Blocked', type: 'permission_denied',
                code: 'model_access', internal: 'PRIVATE',
            } }, {
                status: 403,
                headers: { 'x-request-id': 'req_test', 'set-cookie': 'PRIVATE' },
            }),
        })
        const env = { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: server.url.origin }
        try {
            const full = await runMain([], env, input)
            expect(full.exitCode).toBe(1)
            expect(full.stdout).toStartWith(`${input}\n\n<!-- lectic-error\nRequest Blocked`)
            expect(full.stdout).toContain('HTTP 403 Forbidden')
            expect(full.stdout).toContain('type: permission_denied; code: model_access')
            expect(full.stdout).toContain('request ID: req_test')
            expect(full.stdout).toContain('Provider: openai; model: gpt-test')
            expect(full.stdout).not.toContain('PRIVATE')
            expect(full.stdout).toEndWith('-->')

            const replay = await runMain(['parse'], {}, full.stdout)
            expect(replay.exitCode).toBe(0)
            expect(JSON.parse(replay.stdout).messages).toHaveLength(1)
            expect(replay.stdout).not.toContain('Request Blocked')

            const jsonl = await runMain(['--format', 'jsonl'], env, input)
            const end = readEvents(jsonl.stdout).at(-1)!
            expect(end.status).toBe('error')
            expect(end.error).toContain('request ID: req_test')
            expect(end.error).not.toContain('<!--')
        } finally {
            await server.stop(true)
        }
    })

    it('keeps a failed stream and a failing hook out of partial prose', async () => {
        const input = [
            '---', 'interlocutor:', '  name: Assistant', '  prompt: hi',
            '  provider: openai', 'hooks:', '  - on: run_end',
            '    do: bash -c "exit 42"', '---', '', 'Hello', '',
        ].join('\n')
        const server = createServer((_req, res) => {
            const { emit } = startOpenAIResponse(res, 'Partial')
            emit({ type: 'response.failed', response: {
                status: 'failed', output: [], error: {
                    code: 'server_error', message: 'Oops -->\n\n:::Unknown\n\n:::',
                },
            } })
            res.end()
        })
        const baseURL = await listenForOpenAI(server)
        try {
            const result = await runMain(['--format', 'block'], {
                OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: baseURL,
            }, input)
            expect(result.exitCode).toBe(1)
            expect(result.stdout).toStartWith(
                ':::Assistant\n\nPartial\n\n:::\n\n<!-- lectic-error\nOops -- >'
            )
            expect(result.stdout).toContain('code: server_error')
            expect(result.stdout).toContain('-->\n\n<!-- lectic-error\nHook')
            expect(result.stdout).toContain('failed for run_end with exit code 42')
            const replay = await runMain(['parse'], {}, `${input}\n${result.stdout}`)
            expect(replay.exitCode).toBe(0)
            expect(JSON.parse(replay.stdout).messages).toHaveLength(2)
            expect(replay.stdout).toContain('Partial')
            expect(replay.stdout).not.toContain('Oops')
            expect(replay.stdout).not.toContain('exit code')
        } finally {
            await closeServer(server)
        }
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
                ':::', '', '<!-- lectic-error',
                'Anthropic reached the max_tokens limit. The response is incomplete.',
                'Raise max_tokens or lower thinking_effort if your model supports it.',
                'Provider: anthropic; model: claude-opus-5-5',
                '-->',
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

    it('closes the block on a new line on mid-text SIGTERM', async () => {
        const server = createServer((_req, res) => {
            startOpenAIResponse(res, 'partial') // Leave the stream open.
        })
        const baseURL = await listenForOpenAI(server)
        const main = resolve(import.meta.dir, 'main.ts')
        const proc = Bun.spawn({
            cmd: [process.execPath, main, '--format', 'block'],
            env: {
                ...process.env,
                LECTIC_CONFIG: 'not-a-directory',
                LECTIC_CACHE: join(dir, 'sigterm-cache'),
                LECTIC_STATE: join(dir, 'sigterm-state'),
                OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: baseURL,
            },
            stdin: new Blob([[
                '---', 'interlocutor:', '  name: Assistant', '  prompt: hi',
                '  provider: openai', '---', '', 'Hello', '',
            ].join('\n')]),
            stdout: 'pipe',
        })
        try {
            const reader = proc.stdout.getReader()
            const decoder = new TextDecoder()
            let output = ''
            while (true) {
                const { done, value } = await waitFor(reader.read(), 3000)
                if (done) break
                output += decoder.decode(value)
                if (output.endsWith('partial')) proc.kill('SIGTERM')
            }
            expect(await waitFor(proc.exited, 3000)).toBe(143)
            expect(output).toBe(':::Assistant\n\npartial\n\n:::')
        } finally {
            if (proc.exitCode == null) proc.kill('SIGKILL')
            await closeServer(server)
        }
    })

    it.each(['block', 'jsonl'])('stops writing %s output after SIGINT', async (format) => {
        const hookOut = join(dir, `${format}-sigint-output-hook.txt`)
        const preOut = join(dir, `${format}-sigint-output-pre.txt`)
        const file = join(dir, `${format}-sigint-output.lec`)
        const cacheDir = join(dir, `${format}-sigint-output-cache`)
        const stateDir = join(dir, `${format}-sigint-output-state`)

        const server = createServer((_req, res) => {
            writeOpenAIResponse(res, 'before tool', {
                name: 'slow_tool', argv: [],
            })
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
                    '  provider: openai',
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
                cmd: [process.execPath, mainPath, '--format', format, '-f', file],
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
            if (format === 'jsonl') {
                const events = readEvents(stdout)
                expect(events.map(event => event.type)).toEqual([
                    'run_start', 'text_delta', 'tool_start', 'run_end',
                ])
                expect(events.at(-1)).toMatchObject({ status: 'interrupted' })
            } else {
                expect(stdout).toContain(':::Assistant')
                expect(stdout).toContain(':::')
            }
            expect(stdout).toContain('before tool')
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
            if (req.url?.includes('/v1/responses')) sawRequest()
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
                    '  provider: openai',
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
