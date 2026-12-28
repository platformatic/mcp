import { PassThrough } from 'node:stream'
import type { TestContext } from 'node:test'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import mcpPlugin from '../src/index.ts'
import { createStdioTransport } from '../src/stdio.ts'
import { JSONRPC_VERSION, LATEST_PROTOCOL_VERSION } from '../src/schema.ts'
import { META_PROTOCOL_VERSION, META_CLIENT_INFO, META_CLIENT_CAPABILITIES } from '../src/schema-2026.ts'
import { encodeHeaderValue } from '../src/modern/headers.ts'
import type { ClientCapabilities } from '../src/schema-2026.ts'

export interface CallOptions {
  id?: string | number
  params?: Record<string, unknown>
  capabilities?: ClientCapabilities
  protocolVersion?: string
  /** Override or drop headers, to exercise the validation rules. */
  headers?: Record<string, string | undefined>
}

export function modernBody (method: string, options: CallOptions = {}) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id: options.id ?? 1,
    method,
    params: {
      ...(options.params ?? {}),
      _meta: {
        [META_PROTOCOL_VERSION]: options.protocolVersion ?? LATEST_PROTOCOL_VERSION,
        [META_CLIENT_INFO]: { name: 'test-client', version: '1.0.0' },
        [META_CLIENT_CAPABILITIES]: options.capabilities ?? {}
      }
    }
  }
}

/** Build the headers a conforming 2026-07-28 client would send. */
export function modernHeaders (method: string, options: CallOptions = {}): Record<string, string> {
  const params = options.params ?? {}
  const name = method === 'resources/read' ? params.uri : params.name

  const headers: Record<string, string | undefined> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': options.protocolVersion ?? LATEST_PROTOCOL_VERSION,
    'mcp-method': method,
    ...(typeof name === 'string' ? { 'mcp-name': encodeHeaderValue(name) } : {}),
    ...(options.headers ?? {})
  }

  return Object.fromEntries(
    Object.entries(headers).filter(([, v]) => v !== undefined)
  ) as Record<string, string>
}

export async function call (app: FastifyInstance, method: string, options: CallOptions = {}) {
  return await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: modernHeaders(method, options),
    payload: modernBody(method, options)
  })
}

export async function buildServer (
  t: TestContext,
  configure?: (app: FastifyInstance) => void | Promise<void>,
  pluginOptions: Record<string, unknown> = {}
): Promise<FastifyInstance> {
  const app = Fastify()
  t.after(() => app.close())
  await app.register(mcpPlugin, {
    serverInfo: { name: 'test-server', version: '9.9.9' },
    capabilities: { tools: {}, resources: {}, prompts: {} },
    instructions: 'Be helpful.',
    ...pluginOptions
  })
  await configure?.(app)
  await app.ready()
  return app
}

export async function until (check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
}

export function stdioHarness (t: TestContext, app: FastifyInstance, options: Record<string, unknown> = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const transport = createStdioTransport(app, { input, output, error: new PassThrough(), ...options })
  transport.start()
  t.after(() => transport.stop())
  const lines: any[] = []
  let buffered = ''
  output.on('data', (chunk: Buffer) => {
    buffered += chunk.toString()
    const parts = buffered.split('\n')
    buffered = parts.pop() ?? ''
    for (const line of parts) if (line.trim()) lines.push(JSON.parse(line))
  })
  const waitFor = async (match: (line: any) => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const found = lines.find(match)
      if (found) return found
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return undefined
  }
  return { input, lines, waitFor }
}

export function stdioPipe (t: TestContext, app: FastifyInstance) {
  const input = new PassThrough()
  const output = new PassThrough()
  const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
  transport.start()
  t.after(() => transport.stop())
  const lines: any[] = []
  let buffered = ''
  output.on('data', (chunk: Buffer) => {
    buffered += chunk.toString()
    const parts = buffered.split('\n')
    buffered = parts.pop() ?? ''
    for (const line of parts) if (line.trim()) lines.push(JSON.parse(line))
  })
  const send = (body: unknown) => input.write(JSON.stringify(body) + '\n')
  return { transport, lines, send }
}
