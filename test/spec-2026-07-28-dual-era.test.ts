import { test, describe } from 'node:test'
import type { TestContext } from 'node:test'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { Type } from '@sinclair/typebox'
import mcpPlugin, { isStdioRequest } from '../src/index.ts'
import { once } from 'node:events'
import { MemoryTaskStore } from '../src/stores/memory-task-store.ts'
import { JSONRPC_VERSION, LATEST_PROTOCOL_VERSION, LATEST_LEGACY_PROTOCOL_VERSION, INVALID_PARAMS, HEADER_MISMATCH, INVALID_REQUEST, INTERNAL_ERROR } from '../src/schema.ts'
import { TASKS_EXTENSION } from '../src/schema-2026.ts'
import { InputRequired, elicitForm, elicitUrl } from '../src/modern/input-required.ts'
import { encodeHeaderValue } from '../src/modern/headers.ts'
import type { ClientCapabilities } from '../src/schema-2026.ts'
import { modernBody, modernHeaders, call, buildServer, until, stdioHarness } from './modern-test-utils.ts'

describe('dual-era: both protocols on one endpoint', () => {
  test('a legacy client still completes the handshake', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'legacy', version: '1.0.0' }
        }
      }
    })

    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.json().result.protocolVersion, LATEST_LEGACY_PROTOCOL_VERSION)
  })

  test('legacy and modern requests interleave on the same server', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'greet', inputSchema: Type.Object({}) }, async () => ({
        content: [{ type: 'text', text: 'hi' }]
      }))
    })

    const legacy = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: { jsonrpc: JSONRPC_VERSION, id: 1, method: 'tools/list', params: {} }
    })
    const modern = await call(app, 'tools/list', { id: 2 })

    // Same tool, two envelopes.
    t.assert.strictEqual(legacy.json().result.tools[0].name, 'greet')
    t.assert.strictEqual(legacy.json().result.resultType, undefined)
    t.assert.strictEqual(modern.json().result.tools[0].name, 'greet')
    t.assert.strictEqual(modern.json().result.resultType, 'complete')
  })

  test('a modern GET cannot open a legacy SSE session', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { enableSSE: true })

    const response = await app.inject({
      method: 'GET',
      url: '/mcp',
      headers: {
        accept: 'text/event-stream',
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION
      }
    })

    t.assert.strictEqual(response.statusCode, 405)
    t.assert.strictEqual(response.headers.allow, 'POST')
    t.assert.strictEqual(response.headers['mcp-session-id'], undefined)
  })

  test('a modern DELETE cannot terminate a legacy session', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { enableSSE: true })

    const initialized = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'legacy', version: '1.0.0' }
        }
      }
    })
    const sessionId = initialized.headers['mcp-session-id'] as string
    t.assert.ok(sessionId)

    const modernDelete = await app.inject({
      method: 'DELETE',
      url: '/mcp',
      headers: {
        'mcp-session-id': sessionId,
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION
      }
    })
    t.assert.strictEqual(modernDelete.statusCode, 405)
    t.assert.strictEqual(modernDelete.headers.allow, 'POST')

    // The legacy session is untouched and can still be terminated by its owner.
    const legacyDelete = await app.inject({
      method: 'DELETE',
      url: '/mcp',
      headers: { 'mcp-session-id': sessionId }
    })
    t.assert.strictEqual(legacyDelete.statusCode, 204)
  })

  test('a modern request ignores a stray Mcp-Session-Id', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { enableSSE: true })

    const response = await call(app, 'tools/list', {
      headers: { 'mcp-session-id': 'some-old-session' }
    })

    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.headers['mcp-session-id'], undefined)
    t.assert.strictEqual(response.json().result.resultType, 'complete')
  })
})

/** Poll until `check` passes, for up to a second. */

describe('round 4: transport, input validation and stdio', () => {
  /** Send a raw HTTP request, so headers can repeat and the socket can drop. */
  async function listen (app: FastifyInstance): Promise<number> {
    await app.listen({ port: 0, host: '127.0.0.1' })
    return (app.server.address() as { port: number }).port
  }

  async function rawPost (port: number, headers: Record<string, string | string[]>, body: unknown) {
    const { request } = await import('node:http')
    return await new Promise<{ status: number, body: any }>((resolve, reject) => {
      const req = request({ port, host: '127.0.0.1', method: 'POST', path: '/mcp', headers }, (res) => {
        let data = ''
        res.on('data', chunk => { data += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : undefined }))
      })
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
  }

  test('a mirrored header sent twice is rejected, not joined', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'tenant-tool',
        inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'Tenant' } } }
      }, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
    })
    const port = await listen(app)
    const params = { name: 'tenant-tool', arguments: { tenant: 'acme, evil' } }
    const response = await rawPost(port, {
      ...modernHeaders('tools/call', { params }),
      'mcp-param-tenant': ['acme', 'evil']
    }, modernBody('tools/call', { params }))
    t.assert.strictEqual(response.status, 400)
    t.assert.strictEqual(response.body.error.code, HEADER_MISMATCH)
  })

  test('Mcp-Param headers only mirror primitive values', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'region-tool',
        inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } }
      }, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
    })
    for (const [region, header] of [[['us-west1'], 'us-west1'], [{ a: 1 }, '[object Object]']] as const) {
      const params = { name: 'region-tool', arguments: { region } }
      const response = await call(app, 'tools/call', { params, headers: { 'mcp-param-region': header } })
      t.assert.strictEqual(response.statusCode, 400)
      t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
    }
  })

  test('an omitted argument named like an Object.prototype member needs no header', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'ctor-tool',
        inputSchema: { type: 'object', properties: { constructor: { type: 'string', 'x-mcp-header': 'Ctor' } } }
      }, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
    })
    const response = await call(app, 'tools/call', { params: { name: 'ctor-tool', arguments: {} } })
    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.json().result.content[0].text, 'ran')
  })

  test('a result that cannot be serialized is answered with -32603, with or without a stream', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      // Asks for no input, so its progress may stream before the result.
      app.mcpAddTool({ name: 'bigint', inputSchema: Type.Object({}), inputCapabilities: {} }, async (_args: any, context: any) => {
        context.sendProgress(1)
        await new Promise(resolve => setTimeout(resolve, 300))
        return { content: [{ type: 'text', text: 'x' }], structuredContent: { n: 10n } } as any
      })
    })

    // Progress was asked for and the handler ran long enough to open the stream.
    const params = { name: 'bigint', arguments: {} }
    const body = modernBody('tools/call', { id: 's', params })
    ;(body.params._meta as Record<string, unknown>).progressToken = 'p'
    const streamed = await app.inject({ method: 'POST', url: '/mcp', headers: modernHeaders('tools/call', { params }), payload: body })
    t.assert.strictEqual(streamed.headers['content-type'], 'text/event-stream')
    const frames = streamed.body.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.slice('data: '.length)))
    const last = frames.at(-1)
    t.assert.strictEqual(last.id, 's')
    t.assert.strictEqual(last.error.code, INTERNAL_ERROR)

    const plain = await call(app, 'tools/call', { id: 'p', params: { name: 'bigint', arguments: {} } })
    t.assert.strictEqual(plain.json().id, 'p')
    t.assert.strictEqual(plain.json().error.code, INTERNAL_ERROR)
  })

  test('a client that disconnects while hooks run cancels the request', async (t: TestContext) => {
    let ran = false
    let answered = false
    let hookStarted!: () => void
    const started = new Promise<void>(resolve => { hookStarted = resolve })
    const app = Fastify()
    t.after(() => app.close())
    // A hook that outlasts the client stands in for token validation (a JWKS fetch, say).
    app.addHook('preHandler', async (request) => {
      hookStarted()
      if (!request.raw.socket.destroyed) await once(request.raw.socket, 'close')
    })
    app.addHook('onSend', async () => { answered = true })
    await app.register(mcpPlugin, { serverInfo: { name: 'test-server', version: '1.0.0' } })
    app.mcpAddTool({ name: 'watch', inputSchema: Type.Object({}) }, async () => {
      ran = true
      return { content: [{ type: 'text', text: 'ran' }] }
    })
    const port = await listen(app)

    const { request } = await import('node:http')
    const params = { name: 'watch', arguments: {} }
    const req = request({ port, host: '127.0.0.1', method: 'POST', path: '/mcp', headers: modernHeaders('tools/call', { params }) })
    req.on('error', () => {})
    req.end(JSON.stringify(modernBody('tools/call', { params })))
    await started
    req.destroy()
    await until(() => answered)
    // Nobody is waiting for it, so the tool never starts.
    t.assert.strictEqual(ran, false)
  })

  test('with telemetry, a malformed modern body is still a 400 -32600', async (t: TestContext) => {
    const tracer = { startActiveSpan: (_name: string, ...args: any[]) => args.at(-1)({ setAttribute () {}, setStatus () {}, end () {} }) }
    const app = await buildServer(t, undefined, { telemetry: { tracer } })
    for (const payload of ['null', '5', '"x"']) {
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { 'content-type': 'application/json', 'mcp-protocol-version': LATEST_PROTOCOL_VERSION },
        payload
      })
      t.assert.strictEqual(response.statusCode, 400)
      t.assert.strictEqual(response.json().error.code, INVALID_REQUEST)
    }
  })

  test('without SSE, GET answers 405 naming the methods the caller may use', async (t: TestContext) => {
    const app = await buildServer(t)
    // A legacy client can still end its session with DELETE.
    const response = await app.inject({ method: 'GET', url: '/mcp' })
    t.assert.strictEqual(response.statusCode, 405)
    t.assert.strictEqual(response.headers.allow, 'POST, DELETE')

    // A modern client has no session, so only POST applies.
    const modern = await app.inject({ method: 'GET', url: '/mcp', headers: { 'mcp-protocol-version': '2026-07-28' } })
    t.assert.strictEqual(modern.statusCode, 405)
    t.assert.strictEqual(modern.headers.allow, 'POST')
  })

  test('body-parser errors are JSON-RPC errors with their HTTP status', async (t: TestContext) => {
    const app = Fastify({ bodyLimit: 256 })
    t.after(() => app.close())
    await app.register(mcpPlugin)
    await app.ready()

    const malformed = await app.inject({
      method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: '{"jsonrpc":'
    })
    t.assert.strictEqual(malformed.statusCode, 400)
    t.assert.deepStrictEqual(malformed.json(), {
      jsonrpc: JSONRPC_VERSION, id: null, error: { code: -32700, message: 'Parse error' }
    })

    const tooLarge = await app.inject({
      method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ x: 'y'.repeat(1000) })
    })
    t.assert.strictEqual(tooLarge.statusCode, 413)
    t.assert.strictEqual(tooLarge.json().error.code, INVALID_REQUEST)

    const wrongType = await app.inject({
      method: 'POST', url: '/mcp', headers: { 'content-type': 'text/xml' }, payload: '<x/>'
    })
    t.assert.strictEqual(wrongType.statusCode, 415)
    t.assert.strictEqual(wrongType.json().error.code, INVALID_REQUEST)
  })

  function askingTool (app: FastifyInstance, inputRequests: Record<string, unknown>, seen: unknown[] = [], state: unknown = { step: 1 }) {
    app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
      if (!context.requestState) throw new InputRequired({ inputRequests: inputRequests as any, state })
      seen.push(context.inputResponses)
      return { content: [{ type: 'text', text: 'done' }] }
    })
  }

  test('a multi-select enum elicitation is forwarded', async (t: TestContext) => {
    const app = await buildServer(t, (app) => askingTool(app, {
      colours: elicitForm('Pick colours', {
        type: 'object',
        properties: {
          listed: { type: 'array', items: { type: 'string', enum: ['Red', 'Green'] } },
          titled: { type: 'array', items: { anyOf: [{ const: 'r', title: 'Red' }, { const: 'g', title: 'Green' }] } }
        }
      } as any)
    }))
    const response = await call(app, 'tools/call', {
      params: { name: 'ask', arguments: {} },
      capabilities: { elicitation: { form: {} } }
    })
    t.assert.strictEqual(response.json().result.resultType, 'input_required')
  })

  test('answers must be results of the method they answer', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => askingTool(app, {
      q: elicitForm('Name?', { type: 'object', properties: { name: { type: 'string' } } })
    }, seen))
    const capabilities = { elicitation: { form: {} } }
    const params = { name: 'ask', arguments: {} }
    const first = (await call(app, 'tools/call', { params, capabilities })).json().result

    for (const answer of [
      { role: 'assistant', content: { type: 'text', text: 'hi' }, model: 'm' },
      { action: 'accept', content: 'nope' },
      { action: 'accept', content: { name: { deep: true } } }
    ]) {
      const retry = await call(app, 'tools/call', {
        id: 2,
        capabilities,
        params: { ...params, requestState: first.requestState, inputResponses: { q: answer } }
      })
      t.assert.strictEqual(retry.json().error?.code, INVALID_PARAMS, JSON.stringify(answer))
    }
    t.assert.deepStrictEqual(seen, [])

    const valid = await call(app, 'tools/call', {
      id: 3,
      capabilities,
      params: { ...params, requestState: first.requestState, inputResponses: { q: { action: 'accept', content: { name: 'a' } } } }
    })
    t.assert.strictEqual(valid.json().result.content[0].text, 'done')
  })

  test('state the server cannot seal is an internal error, not an authentication one', async (t: TestContext) => {
    const app = await buildServer(t, (app) => askingTool(app, {
      q: elicitForm('Name?', { type: 'object', properties: { name: { type: 'string' } } })
    }, [], { n: 10n }))
    const response = await call(app, 'tools/call', {
      params: { name: 'ask', arguments: {} },
      capabilities: { elicitation: { form: {} } }
    })
    t.assert.strictEqual(response.json().error.code, INTERNAL_ERROR)
    t.assert.strictEqual(response.json().error.message, 'Internal server error')
  })

  test('elicitationId is not sent to 2026-07-28 clients', async (t: TestContext) => {
    const app = await buildServer(t, (app) => askingTool(app, {
      go: { method: 'elicitation/create', params: { mode: 'url', message: 'Verify', url: 'https://example.com/v', elicitationId: 'e1' } }
    }))
    const response = await call(app, 'tools/call', {
      params: { name: 'ask', arguments: {} },
      capabilities: { elicitation: { url: {} } }
    })
    const request = response.json().result.inputRequests.go
    t.assert.strictEqual(request.params.url, 'https://example.com/v')
    t.assert.strictEqual('elicitationId' in request.params, false)
  })

  test('handlers see the protocol version and client capabilities of the request', async (t: TestContext) => {
    let seen: any
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'who', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        seen = { protocolVersion: context.protocolVersion, clientCapabilities: context.clientCapabilities }
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    })
    await call(app, 'tools/call', { params: { name: 'who', arguments: {} }, capabilities: { elicitation: { url: {} } } })
    t.assert.deepStrictEqual(seen, { protocolVersion: LATEST_PROTOCOL_VERSION, clientCapabilities: { elicitation: { url: {} } } })
  })

  test('prompts/get failures are JSON-RPC errors that do not leak handler messages', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddPrompt({
        name: 'leaky',
        arguments: [{ name: 'topic', required: true }]
      }, async () => { throw new Error('connect ECONNREFUSED password=hunter2') })
      app.mcpAddPrompt({
        name: 'typed',
        argumentSchema: Type.Object({ topic: Type.String() })
      }, async () => ({ messages: [] }))
    })

    const missing = await call(app, 'prompts/get', { params: { name: 'leaky', arguments: {} } })
    t.assert.strictEqual(missing.json().error.code, INVALID_PARAMS)
    t.assert.match(missing.json().error.message, /topic/)

    const invalid = await call(app, 'prompts/get', { params: { name: 'typed', arguments: {} } })
    t.assert.strictEqual(invalid.json().error.code, INVALID_PARAMS)

    const failed = await call(app, 'prompts/get', { params: { name: 'leaky', arguments: { topic: 'x' } } })
    t.assert.strictEqual(failed.json().error.code, INTERNAL_ERROR)
    t.assert.doesNotMatch(failed.payload, /hunter2/)
  })

  test('tasks/update rejects a malformed answer and stores nothing', async (t: TestContext) => {
    let received: unknown
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'confirm',
        inputSchema: Type.Object({}),
        execution: { taskSupport: 'required' }
      } as any, async (_args: any, context: any) => {
        if (!context.inputResponses?.ok) {
          throw new InputRequired({ inputRequests: { ok: elicitForm('Confirm?', { type: 'object', properties: {} }) } })
        }
        received = context.inputResponses.ok
        return { content: [{ type: 'text', text: 'done' }] }
      })
    }, { enableTasks: true })
    const capabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
    const created = (await call(app, 'tools/call', { params: { name: 'confirm', arguments: {} }, capabilities })).json().result

    let task: any
    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities })).json().result
      if (task.status === 'input_required') break
    }
    t.assert.strictEqual(task.status, 'input_required')

    const bogus = await call(app, 'tasks/update', {
      params: { taskId: created.taskId, inputResponses: { ok: { action: 'bogus' } } },
      capabilities
    })
    t.assert.strictEqual(bogus.json().error.code, INVALID_PARAMS)
    await new Promise(resolve => setTimeout(resolve, 50))
    t.assert.strictEqual(received, undefined)

    await call(app, 'tasks/update', {
      params: { taskId: created.taskId, inputResponses: { ok: { action: 'accept', content: {} } } },
      capabilities
    })
    await until(() => received !== undefined)
    t.assert.deepStrictEqual(received, { action: 'accept', content: {} })
  })

  test('listen asks the subscribe handler about each URI and unsubscribes when it ends', async (t: TestContext) => {
    const subscribed: string[] = []
    const unsubscribed: string[] = []
    const app = await buildServer(t, (app) => {
      app.mcpSetResourceSubscribeHandler(async ({ uri }) => {
        if (uri.startsWith('tenant://bob/')) throw new Error('Forbidden')
        subscribed.push(uri)
        return {}
      })
      app.mcpSetResourceUnsubscribeHandler(async ({ uri }) => {
        unsubscribed.push(uri)
        return {}
      })
    }, { capabilities: { resources: { subscribe: true } } })

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', {
        params: { notifications: { resourceSubscriptions: ['tenant://alice/inbox', 'tenant://bob/inbox'] } }
      })
    })
    const stream = response.stream()
    let received = ''
    stream.on('data', (chunk: Buffer) => { received += chunk.toString() })
    await until(() => received.includes('acknowledged'))
    const ack = JSON.parse(received.split('\n\n')[0].slice('data: '.length))
    t.assert.deepStrictEqual(ack.params.notifications, { resourceSubscriptions: ['tenant://alice/inbox'] })
    t.assert.deepStrictEqual(subscribed, ['tenant://alice/inbox'])

    await app.mcpBroadcastNotification({ jsonrpc: JSONRPC_VERSION, method: 'notifications/resources/updated', params: { uri: 'tenant://bob/inbox' } })
    await app.mcpBroadcastNotification({ jsonrpc: JSONRPC_VERSION, method: 'notifications/resources/updated', params: { uri: 'tenant://alice/inbox' } })
    await until(() => received.includes('alice/inbox"}'))
    t.assert.doesNotMatch(received, /"uri":"tenant:\/\/bob/)

    // However the stream ends (here, the server shutting down), the accepted
    // URIs are unsubscribed.
    stream.destroy()
    await app.close()
    await until(() => unsubscribed.length > 0)
    t.assert.deepStrictEqual(unsubscribed, ['tenant://alice/inbox'])
  })

  test('stdio cancellation aborts legacy handlers too', async (t: TestContext) => {
    let aborted: boolean | undefined
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'wait', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 2000)
          context.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        aborted = context.signal.aborted
        return { content: [{ type: 'text', text: 'done' }] }
      })
    })
    const { input } = stdioHarness(t, app)
    input.write(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: 'w', method: 'tools/call', params: { name: 'wait', arguments: {} } }) + '\n')
    await new Promise(resolve => setTimeout(resolve, 50))
    input.write(JSON.stringify({ jsonrpc: JSONRPC_VERSION, method: 'notifications/cancelled', params: { requestId: 'w' } }) + '\n')
    await until(() => aborted !== undefined)
    t.assert.strictEqual(aborted, true)
  })

  test('a stdio token seen by an earlier hook cannot be replayed over HTTP', async (t: TestContext) => {
    // Everything the transport marks its requests with, as a logger or an
    // earlier hook would see it.
    const seen: Record<string, string>[] = []
    const app = Fastify()
    t.after(() => app.close())
    app.addHook('onRequest', async (request) => {
      const marks = Object.fromEntries(Object.entries(request.headers)
        .filter(([name, value]) => name.startsWith('x-platformatic-mcp-stdio') && typeof value === 'string')) as Record<string, string>
      if (Object.keys(marks).length > 0) seen.push(marks)
    })
    await app.register(mcpPlugin, { serverInfo: { name: 'test-server', version: '1.0.0' } })
    await app.ready()

    const { input, waitFor } = stdioHarness(t, app)
    input.write(JSON.stringify(modernBody('server/discover', { id: 'd' })) + '\n')
    t.assert.ok((await waitFor(line => line.id === 'd'))?.result)
    t.assert.strictEqual(seen.length, 1)

    // Without the header layer's checks this would succeed; with them, a
    // request missing the mirrored headers is refused.
    const replay = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json', ...seen[0] },
      payload: modernBody('server/discover')
    })
    t.assert.strictEqual(replay.statusCode, 400)
    t.assert.strictEqual(replay.json().error.code, HEADER_MISMATCH)
  })

  test('stdio acts as the identity it was given, so multi round-trip requests work with authorization on', async (t: TestContext) => {
    let who: unknown
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin, {
      serverInfo: { name: 'test-server', version: '1.0.0' },
      authorization: {
        enabled: true,
        authorizationServers: ['https://auth.example.com'],
        resourceUri: 'https://mcp.example.com',
        tokenValidation: { jwksUri: 'https://auth.example.com/.well-known/jwks.json' }
      }
    })
    app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
      who = context.authContext?.userId
      if (!context.requestState) {
        throw new InputRequired({ inputRequests: { q: elicitForm('Name?', { type: 'object', properties: {} }) } })
      }
      return { content: [{ type: 'text', text: 'done' }] }
    })
    await app.ready()

    const { input, waitFor } = stdioHarness(t, app, { authContext: { userId: 'local-user' } })
    input.write(JSON.stringify(modernBody('tools/call', {
      id: 'a',
      params: { name: 'ask', arguments: {} },
      capabilities: { elicitation: { form: {} } }
    })) + '\n')
    const answer = await waitFor(line => line.id === 'a')
    t.assert.strictEqual(answer?.result?.resultType, 'input_required')
    t.assert.strictEqual(who, 'local-user')
  })
})

describe('round 5: arguments, subscriptions, input rounds and stdio', () => {
  /** A tool whose `tenant` argument is mirrored into `Mcp-Param-Tenant`. */
  function tenantTool (app: FastifyInstance, seen: unknown[], schema: Record<string, unknown> = { type: 'string', 'x-mcp-header': 'Tenant' }) {
    app.mcpAddTool({
      name: 'tenant-tool',
      inputSchema: { type: 'object', properties: { tenant: schema } }
    }, async (args: any) => {
      seen.push(args.tenant)
      return { content: [{ type: 'text', text: 'ran' }] }
    })
  }

  test('arguments with control characters are refused, never rewritten past the header check', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => tenantTool(app, seen))

    // Two keys that would collapse into one once the control character went.
    const collide = { name: 'tenant-tool', arguments: { tenant: 'allowed', 'ten\u0001ant': 'victim' } }
    const collided = await call(app, 'tools/call', { params: collide, headers: { 'mcp-param-tenant': 'allowed' } })
    t.assert.strictEqual(collided.json().result?.isError, true, collided.body)

    // A value the header only matches once a NUL is stripped.
    const nul = { name: 'tenant-tool', arguments: { tenant: 'acme\u0000' } }
    const stripped = await call(app, 'tools/call', { params: nul, headers: { 'mcp-param-tenant': encodeHeaderValue('acme\u0000') } })
    t.assert.strictEqual(stripped.json().result?.isError, true, stripped.body)

    t.assert.deepStrictEqual(seen, [])
  })

  test('JSON Schema validation never coerces arguments, whatever the AJV options', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => tenantTool(app, seen, { type: 'integer', 'x-mcp-header': 'Tenant' }), {
      validateJsonSchemaInputs: { coerceTypes: true, useDefaults: true, removeAdditional: true }
    })
    const params = { name: 'tenant-tool', arguments: { tenant: '0x2A' } }
    const response = await call(app, 'tools/call', { params, headers: { 'mcp-param-tenant': '0x2A' } })
    t.assert.strictEqual(response.json().result?.isError, true, response.body)
    t.assert.deepStrictEqual(seen, [])
  })

  async function openListen (app: FastifyInstance, notifications: Record<string, unknown>, id: string | number = 1) {
    return await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', { id, params: { notifications } })
    })
  }

  test('without a subscribe handler, listen accepts no resource URIs', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: { resources: { subscribe: true } } })
    const response = await openListen(app, { resourceSubscriptions: ['tenant://alice/payroll'] })
    const stream = response.stream()
    let received = ''
    stream.on('data', (chunk: Buffer) => { received += chunk.toString() })
    await until(() => received.includes('acknowledged'))
    const ack = JSON.parse(received.split('\n\n')[0].slice('data: '.length))
    t.assert.deepStrictEqual(ack.params.notifications, {})

    await app.mcpBroadcastNotification({ jsonrpc: JSONRPC_VERSION, method: 'notifications/resources/updated', params: { uri: 'tenant://alice/payroll' } })
    await new Promise(resolve => setTimeout(resolve, 50))
    t.assert.doesNotMatch(received, /payroll/)
    stream.destroy()
  })

  test('listen limits hold while subscribe handlers run', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpSetResourceSubscribeHandler(async () => {
        await new Promise(resolve => setTimeout(resolve, 50))
        return {}
      })
    }, {
      capabilities: { resources: { subscribe: true } },
      resolveAuthorizationContext: async () => ({ userId: 'same-user' }),
      subscriptionMaxStreamsPerPrincipal: 1
    })

    const responses = await Promise.all([1, 2, 3].map(id => openListen(app, { resourceSubscriptions: ['a:1'] }, id)))
    t.assert.deepStrictEqual(responses.map(response => response.statusCode).sort(), [200, 429, 429])
    for (const response of responses) response.stream().destroy()
  })

  test('a stdio listen cancelled while its subscribe handler runs is torn down', async (t: TestContext) => {
    const unsubscribed: string[] = []
    const app = await buildServer(t, (app) => {
      app.mcpSetResourceSubscribeHandler(async () => {
        await new Promise(resolve => setTimeout(resolve, 100))
        return {}
      })
      app.mcpSetResourceUnsubscribeHandler(async ({ uri }) => {
        unsubscribed.push(uri)
        return {}
      })
    }, { capabilities: { resources: { subscribe: true } }, subscriptionMaxStreams: 1 })
    const { input, waitFor } = stdioHarness(t, app)

    input.write(JSON.stringify(modernBody('subscriptions/listen', { id: 'a', params: { notifications: { resourceSubscriptions: ['a:1'] } } })) + '\n')
    await new Promise(resolve => setTimeout(resolve, 30))
    input.write(JSON.stringify({ jsonrpc: JSONRPC_VERSION, method: 'notifications/cancelled', params: { requestId: 'a' } }) + '\n')
    await until(() => unsubscribed.length > 0)
    t.assert.deepStrictEqual(unsubscribed, ['a:1'])

    // Its slot is free again.
    input.write(JSON.stringify(modernBody('subscriptions/listen', { id: 'b', params: { notifications: {} } })) + '\n')
    const ack = await waitFor(line => line.method === 'notifications/subscriptions/acknowledged')
    t.assert.strictEqual(ack?.params._meta['io.modelcontextprotocol/subscriptionId'], 'b')
  })

  test('a null client capability is a -32602, not a crash', async (t: TestContext) => {
    const app = await buildServer(t, (app) => askingTool(app))
    for (const capabilities of [{ elicitation: null }, { sampling: 5 }, { elicitation: { url: null } }]) {
      const response = await call(app, 'tools/call', { params: { name: 'ask', arguments: {} }, capabilities: capabilities as any })
      t.assert.strictEqual(response.statusCode, 400, JSON.stringify(capabilities))
      t.assert.strictEqual(response.json().error.code, INVALID_PARAMS)
    }
  })

  function askingTool (app: FastifyInstance, states: unknown[] = []) {
    app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
      states.push(context.requestState)
      if (!context.inputResponses?.q) {
        throw new InputRequired({ inputRequests: { q: elicitForm('Name?', { type: 'object', properties: {} }) } })
      }
      return { content: [{ type: 'text', text: 'done' }] }
    })
  }

  test('a retry may send empty arguments where the first call sent none, and sees no state it never saved', async (t: TestContext) => {
    const states: unknown[] = []
    const app = await buildServer(t, (app) => askingTool(app, states))
    const capabilities = { elicitation: { form: {} } }
    const first = (await call(app, 'tools/call', { params: { name: 'ask' }, capabilities })).json().result
    t.assert.strictEqual(first.resultType, 'input_required')

    const retry = await call(app, 'tools/call', {
      id: 2,
      capabilities,
      params: { name: 'ask', arguments: {}, requestState: first.requestState, inputResponses: { q: { action: 'accept', content: {} } } }
    })
    t.assert.strictEqual(retry.json().result?.content?.[0]?.text, 'done', retry.body)
    t.assert.deepStrictEqual(states, [undefined, undefined])
  })

  test('mcpCallTool and onToolCallComplete report a tool asking for input as an outcome', async (t: TestContext) => {
    const events: any[] = []
    const app = await buildServer(t, (app) => {
      askingTool(app)
      app.post('/run', async (request, reply) => await app.mcpCallTool('ask', {}, { request, reply }))
    }, {
      onToolCallComplete: (event: any) => { events.push(event) }
    })
    const outcome = (await app.inject({ method: 'POST', url: '/run', payload: {} })).json()
    t.assert.strictEqual(outcome.ok, false)
    t.assert.strictEqual(outcome.reason, 'input-required')
    t.assert.strictEqual(outcome.inputRequests.q.method, 'elicitation/create')

    const response = await call(app, 'tools/call', { params: { name: 'ask', arguments: {} }, capabilities: { elicitation: { form: {} } } })
    t.assert.strictEqual(response.json().result.resultType, 'input_required')
    t.assert.deepStrictEqual(events.map(event => [event.source, event.outcome.reason]), [['in-process', 'input-required'], ['json-rpc', 'input-required']])
  })

  test('requestStateTtlMs must be a positive integer', async (t: TestContext) => {
    for (const requestStateTtlMs of [Number.NaN, -1, 0, '300000']) {
      const app = Fastify()
      t.after(() => app.close())
      app.register(mcpPlugin, { requestStateTtlMs } as any)
      await t.assert.rejects(async () => { await app.ready() }, /requestStateTtlMs/)
    }
  })

  test('telemetry records the outcome of a response sent on the stream', async (t: TestContext) => {
    const attributes: Record<string, unknown> = {}
    const span = { setAttribute (key: string, value: unknown) { attributes[key] = value }, setStatus () {}, end () {}, recordException () {} }
    const tracer = { startActiveSpan: (_name: string, ...args: any[]) => args.at(-1)(span) }
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow-fail', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        context.sendProgress(1)
        await new Promise(resolve => setTimeout(resolve, 300))
        throw new Error('boom')
      })
    }, { telemetry: { tracer } })
    const params = { name: 'slow-fail', arguments: {} }
    const body = modernBody('tools/call', { params })
    ;(body.params._meta as Record<string, unknown>).progressToken = 'p'
    const response = await app.inject({ method: 'POST', url: '/mcp', headers: modernHeaders('tools/call', { params }), payload: body })
    t.assert.strictEqual(response.headers['content-type'], 'text/event-stream')
    t.assert.strictEqual(attributes['error.type'], 'tool_error')
  })

  test('a task still being created when the server closes never starts', async (t: TestContext) => {
    let started = false
    const original = MemoryTaskStore.prototype.create
    t.mock.method(MemoryTaskStore.prototype, 'create', async function (this: MemoryTaskStore, ...args: Parameters<MemoryTaskStore['create']>) {
      await new Promise(resolve => setTimeout(resolve, 200))
      return await original.apply(this, args)
    })
    const app = Fastify()
    await app.register(mcpPlugin, { serverInfo: { name: 'test-server', version: '1.0.0' }, enableTasks: true, taskShutdownTimeoutMs: 50 })
    app.mcpAddTool({ name: 'work', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
      started = true
      return { content: [{ type: 'text', text: 'done' }] }
    })
    await app.ready()

    const pending = call(app, 'tools/call', {
      params: { name: 'work', arguments: {} },
      capabilities: { extensions: { [TASKS_EXTENSION]: {} } }
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    await app.close()
    await pending.catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 100))
    t.assert.strictEqual(started, false)
  })

  test('a task ttl beyond the timer range does not cut input rounds short', async (t: TestContext) => {
    const thirtyDays = 30 * 24 * 60 * 60 * 1000
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'confirm', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async (_args: any, context: any) => {
        if (!context.inputResponses?.ok) {
          throw new InputRequired({ inputRequests: { ok: elicitForm('Confirm?', { type: 'object', properties: {} }) } })
        }
        return { content: [{ type: 'text', text: 'done' }] }
      })
    }, { enableTasks: true, taskDefaultTtlMs: thirtyDays, taskMaxTtlMs: thirtyDays })
    const capabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
    const created = (await call(app, 'tools/call', { params: { name: 'confirm', arguments: {} }, capabilities })).json().result

    const status = async () => (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities })).json().result.status
    let current = await status()
    for (let attempt = 0; attempt < 20 && current === 'working'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      current = await status()
    }
    await new Promise(resolve => setTimeout(resolve, 100))
    t.assert.strictEqual(await status(), 'input_required')
    await call(app, 'tasks/cancel', { params: { taskId: created.taskId }, capabilities })
  })

  test('tasks/update ignores responses for keys nobody asked about', async (t: TestContext) => {
    let received: unknown
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'confirm', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async (_args: any, context: any) => {
        if (!context.inputResponses?.ok) {
          throw new InputRequired({ inputRequests: { ok: elicitForm('Confirm?', { type: 'object', properties: {} }) } })
        }
        received = context.inputResponses.ok
        return { content: [{ type: 'text', text: 'done' }] }
      })
    }, { enableTasks: true })
    const capabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
    const created = (await call(app, 'tools/call', { params: { name: 'confirm', arguments: {} }, capabilities })).json().result
    let task: any
    for (let attempt = 0; attempt < 20 && task?.status !== 'input_required'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25))
      task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities })).json().result
    }

    const update = await call(app, 'tasks/update', {
      params: { taskId: created.taskId, inputResponses: { ok: { action: 'accept', content: {} }, junk: 'x' } },
      capabilities
    })
    t.assert.strictEqual(update.json().error, undefined, update.body)
    await until(() => received !== undefined)
    t.assert.deepStrictEqual(received, { action: 'accept', content: {} })
  })

  test('the client mirrors only arguments that are its own properties', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'ctor-tool',
        inputSchema: { type: 'object', properties: { constructor: { type: 'string', 'x-mcp-header': 'Ctor' } } }
      }, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
    })
    const client = app.mcpClient({ protocolVersion: LATEST_PROTOCOL_VERSION })
    // Listing tells the client which arguments the headers mirror.
    await client.listTools()
    const response = await client.callTool('ctor-tool', {})
    t.assert.strictEqual((response as any).body?.result?.content?.[0]?.text, 'ran', JSON.stringify(response))
  })

  test('stdio requests skip resolveAuthorizationContext, and hooks can tell them apart', async (t: TestContext) => {
    const marked: boolean[] = []
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin, {
      serverInfo: { name: 'test-server', version: '1.0.0' },
      // The README pattern: it reads what an authentication hook set.
      resolveAuthorizationContext: async (request: any) => ({ userId: request.user.id })
    })
    app.addHook('preHandler', async (request) => { marked.push(isStdioRequest(request)) })
    await app.ready()

    const { input, waitFor } = stdioHarness(t, app)
    input.write(JSON.stringify(modernBody('server/discover', { id: 'd' })) + '\n')
    const answer = await waitFor(line => line.id === 'd')
    t.assert.ok(answer?.result, JSON.stringify(answer))
    t.assert.deepStrictEqual(marked, [true])
  })
})

describe('round 6: input rounds, hooks, client retries and stdio', () => {
  const formCapabilities: ClientCapabilities = { elicitation: { form: {} } }
  const taskCapabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
  const accept = (value: string) => ({ action: 'accept', content: { value } })

  /** Asks for `a`, then once that is answered for `b`, then joins both. */
  function twoStepTool (app: FastifyInstance, taskSupport?: 'optional' | 'required') {
    app.mcpAddTool({
      name: 'two',
      inputSchema: Type.Object({}),
      ...(taskSupport ? { execution: { taskSupport } } : {})
    } as any, async (_args: any, context: any) => {
      const answers = context.inputResponses ?? {}
      if (!answers.a) throw new InputRequired({ inputRequests: { a: elicitForm('A?', { type: 'object', properties: {} }) }, state: 1 })
      if (!answers.b) throw new InputRequired({ inputRequests: { b: elicitForm('B?', { type: 'object', properties: {} }) }, state: 2 })
      return { content: [{ type: 'text', text: `${answers.a.content.value}+${answers.b.content.value}` }] }
    })
  }

  async function awaitStatus (app: FastifyInstance, taskId: string, status: string) {
    let task: any
    for (let attempt = 0; attempt < 100 && task?.status !== status; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      task = (await call(app, 'tasks/get', { params: { taskId }, capabilities: taskCapabilities })).json().result
    }
    return task
  }

  test('a sync retry sees the answers of every earlier round', async (t: TestContext) => {
    const app = await buildServer(t, (app) => twoStepTool(app))
    const first = (await call(app, 'tools/call', { params: { name: 'two', arguments: {} }, capabilities: formCapabilities })).json().result
    t.assert.deepStrictEqual(Object.keys(first.inputRequests), ['a'])

    const second = (await call(app, 'tools/call', {
      id: 2,
      capabilities: formCapabilities,
      params: { name: 'two', arguments: {}, requestState: first.requestState, inputResponses: { a: accept('x') } }
    })).json().result
    t.assert.deepStrictEqual(Object.keys(second.inputRequests), ['b'])

    // Only the latest round's answer is sent, as the spec's client would.
    const third = await call(app, 'tools/call', {
      id: 3,
      capabilities: formCapabilities,
      params: { name: 'two', arguments: {}, requestState: second.requestState, inputResponses: { b: accept('y') } }
    })
    t.assert.strictEqual(third.json().result?.content?.[0]?.text, 'x+y', third.body)
  })

  test('a key asked again takes its new answer', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'again', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        const answer = context.inputResponses?.a
        seen.push(answer?.content?.value)
        if (answer?.content?.value !== 'good') {
          throw new InputRequired({ inputRequests: { a: elicitForm('A?', { type: 'object', properties: {} }) } })
        }
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    })
    const first = (await call(app, 'tools/call', { params: { name: 'again', arguments: {} }, capabilities: formCapabilities })).json().result
    const second = (await call(app, 'tools/call', {
      id: 2,
      capabilities: formCapabilities,
      params: { name: 'again', arguments: {}, requestState: first.requestState, inputResponses: { a: accept('bad') } }
    })).json().result
    t.assert.strictEqual(second.resultType, 'input_required')
    // The retry answers nothing: the rejected answer must not come back.
    const third = (await call(app, 'tools/call', {
      id: 3,
      capabilities: formCapabilities,
      params: { name: 'again', arguments: {}, requestState: second.requestState, inputResponses: {} }
    })).json().result
    t.assert.strictEqual(third.resultType, 'input_required')
    t.assert.deepStrictEqual(seen, [undefined, 'bad', undefined])
  })

  test('a sync retry that becomes a task keeps the answers it brought', async (t: TestContext) => {
    const app = await buildServer(t, (app) => twoStepTool(app, 'optional'), { enableTasks: true })
    // Without the extension the call runs synchronously and asks for `a`.
    const first = (await call(app, 'tools/call', { params: { name: 'two', arguments: {} }, capabilities: formCapabilities })).json().result
    t.assert.strictEqual(first.resultType, 'input_required')

    const created = (await call(app, 'tools/call', {
      id: 2,
      capabilities: taskCapabilities,
      params: { name: 'two', arguments: {}, requestState: first.requestState, inputResponses: { a: accept('x') } }
    })).json().result
    t.assert.strictEqual(created.resultType, 'task')

    const waiting = await awaitStatus(app, created.taskId, 'input_required')
    t.assert.deepStrictEqual(Object.keys(waiting.inputRequests), ['b'])
    await call(app, 'tasks/update', { params: { taskId: created.taskId, inputResponses: { b: accept('y') } }, capabilities: taskCapabilities })
    const done = await awaitStatus(app, created.taskId, 'completed')
    t.assert.strictEqual(done?.result?.content?.[0]?.text, 'x+y', JSON.stringify(done))
  })

  test('task input requests drop the fields 2026-07-28 removed', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'go', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
        const request = elicitUrl('Go', 'https://example.com/x')
        throw new InputRequired({ inputRequests: { u: { ...request, params: { ...request.params, elicitationId: 'legacy-id' } } as any } })
      })
    }, { enableTasks: true })
    const capabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { url: {} } }
    const created = (await call(app, 'tools/call', { params: { name: 'go', arguments: {} }, capabilities })).json().result
    let task: any
    for (let attempt = 0; attempt < 100 && task?.status !== 'input_required'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities })).json().result
    }
    t.assert.strictEqual(task.inputRequests.u.params.url, 'https://example.com/x')
    t.assert.strictEqual('elicitationId' in task.inputRequests.u.params, false)
    await call(app, 'tasks/cancel', { params: { taskId: created.taskId }, capabilities })
  })

  test('onToolCallComplete fires once for a task that asked for input, timed from its start', async (t: TestContext) => {
    const events: any[] = []
    const app = await buildServer(t, (app) => twoStepTool(app, 'required'), {
      enableTasks: true,
      onToolCallComplete: (event: any) => { events.push(event) }
    })
    const created = (await call(app, 'tools/call', { params: { name: 'two', arguments: {} }, capabilities: taskCapabilities })).json().result
    await awaitStatus(app, created.taskId, 'input_required')
    await new Promise(resolve => setTimeout(resolve, 50))
    await call(app, 'tasks/update', { params: { taskId: created.taskId, inputResponses: { a: accept('x') } }, capabilities: taskCapabilities })
    await awaitStatus(app, created.taskId, 'input_required')
    await call(app, 'tasks/update', { params: { taskId: created.taskId, inputResponses: { b: accept('y') } }, capabilities: taskCapabilities })
    await awaitStatus(app, created.taskId, 'completed')
    await until(() => events.length > 0)

    t.assert.deepStrictEqual(events.map(event => [event.source, event.outcome.ok]), [['task', true]])
    t.assert.ok(events[0].durationMs >= 50, `durationMs ${events[0].durationMs}`)
  })

  test('onToolCallComplete reports a task cancelled while waiting as task-ended', async (t: TestContext) => {
    const events: any[] = []
    const app = await buildServer(t, (app) => twoStepTool(app, 'required'), {
      enableTasks: true,
      onToolCallComplete: (event: any) => { events.push(event) }
    })
    const created = (await call(app, 'tools/call', { params: { name: 'two', arguments: {} }, capabilities: taskCapabilities })).json().result
    await awaitStatus(app, created.taskId, 'input_required')
    t.assert.strictEqual(events.length, 0)
    await call(app, 'tasks/cancel', { params: { taskId: created.taskId }, capabilities: taskCapabilities })
    await until(() => events.length > 0)
    t.assert.deepStrictEqual(events.map(event => [event.source, event.outcome.reason, event.outcome.status]), [['task', 'task-ended', 'cancelled']])
  })

  test('a header value that only looks like the Base64 sentinel is a mismatch', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'tenant-tool',
        inputSchema: { type: 'object', properties: { tenant: { type: 'string', 'x-mcp-header': 'Tenant' } } }
      }, async (args: any) => {
        seen.push(args.tenant)
        return { content: [{ type: 'text', text: 'ran' }] }
      })
    })
    const response = await call(app, 'tools/call', {
      params: { name: 'tenant-tool', arguments: { tenant: '' } },
      headers: { 'mcp-param-tenant': '=?base64?=' }
    })
    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
    t.assert.deepStrictEqual(seen, [])
  })

  test('the client refreshes tools/list and retries once after a header mismatch', async (t: TestContext) => {
    const methods: string[] = []
    const app = await buildServer(t, (app) => {
      app.addHook('preHandler', async (request) => { methods.push((request.body as any)?.method) })
      app.mcpAddTool({
        name: 'geo',
        inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } }
      }, async (args: any) => ({ content: [{ type: 'text', text: `in ${args.region}` }] }))
    })
    const client = app.mcpClient({ protocolVersion: LATEST_PROTOCOL_VERSION })
    // No listTools() first: the client cannot know the header yet.
    const response = await client.callTool('geo', { region: 'eu' })
    t.assert.strictEqual((response as any).body?.result?.content?.[0]?.text, 'in eu', JSON.stringify(response.body))
    t.assert.deepStrictEqual(methods, ['tools/call', 'tools/list', 'tools/call'])

    // A mismatch the refresh cannot fix is returned, not retried.
    methods.length = 0
    const forced = await client.callTool('geo', { region: 'eu' }, { headers: { 'mcp-param-region': 'us' } })
    t.assert.strictEqual((forced as any).body?.error?.code, HEADER_MISMATCH)
    t.assert.deepStrictEqual(methods, ['tools/call', 'tools/list'])
  })

  test('stdio initialize does not advertise notifications it cannot deliver', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      enableSSE: true,
      capabilities: { tools: { listChanged: true }, resources: { subscribe: true, listChanged: true } }
    })
    const { input, waitFor } = stdioHarness(t, app)
    input.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } }
    }) + '\n')
    const answer = await waitFor(line => line.id === 'init')
    t.assert.deepStrictEqual(answer?.result?.capabilities, { tools: {}, resources: {} }, JSON.stringify(answer))
  })
})
