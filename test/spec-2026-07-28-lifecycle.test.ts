import { test, describe } from 'node:test'
import { PassThrough, Writable } from 'node:stream'
import type { TestContext } from 'node:test'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { Type } from '@sinclair/typebox'
import mcpPlugin from '../src/index.ts'
import { connect, createServer } from 'node:net'
import { once } from 'node:events'
import { createStdioTransport, runStdioServer } from '../src/stdio.ts'
import { MemoryTaskStore } from '../src/stores/memory-task-store.ts'
import { JSONRPC_VERSION, LATEST_PROTOCOL_VERSION, LATEST_LEGACY_PROTOCOL_VERSION, METHOD_NOT_FOUND, INVALID_PARAMS, HEADER_MISMATCH, MISSING_REQUIRED_CLIENT_CAPABILITY, INVALID_REQUEST, INTERNAL_ERROR } from '../src/schema.ts'
import { META_LOG_LEVEL, TASKS_EXTENSION } from '../src/schema-2026.ts'
import { InputRequired, elicitForm, requestSampling } from '../src/modern/input-required.ts'
import type { ClientCapabilities } from '../src/schema-2026.ts'
import { modernBody, modernHeaders, call, buildServer, until, stdioPipe } from './modern-test-utils.ts'

describe('round 11: stdio errors, listen holders, task rounds and shutdown', () => {
  const taskCapabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }

  test('over stdio a missing capability is still -32021 after progress streamed', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        context.sendProgress(1, 2)
        await new Promise(resolve => setTimeout(resolve, 300))
        throw new InputRequired({ inputRequests: { ok: elicitForm('Sure?', { type: 'object', properties: {} }) } })
      })
    })
    const { lines, send } = stdioPipe(t, app)
    const body = modernBody('tools/call', { params: { name: 'ask', arguments: {} } }) as any
    body.params._meta.progressToken = 'p'
    send(body)
    await until(() => lines.some(line => line.id === 1))
    const response = lines.find(line => line.id === 1)
    t.assert.strictEqual(response?.error?.code, MISSING_REQUIRED_CLIENT_CAPABILITY, JSON.stringify(response))
    t.assert.deepStrictEqual(response.error.data.requiredCapabilities, { elicitation: {} })
  })

  test('stdio answers an invalid id with a null id', async (t: TestContext) => {
    const app = await buildServer(t)
    const { lines, send } = stdioPipe(t, app)
    send({ ...modernBody('tools/list'), id: false })
    await until(() => lines.length > 0)
    t.assert.strictEqual(lines[0].id, null)
    t.assert.strictEqual(lines[0].error.code, INVALID_REQUEST)
  })

  test('stdio refuses a request whose id is still in flight', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: { tools: { listChanged: true } } })
    const { lines, send } = stdioPipe(t, app)
    send(modernBody('subscriptions/listen', { id: 5, params: { notifications: { toolsListChanged: true } } }))
    await until(() => lines.some(line => line.method === 'notifications/subscriptions/acknowledged'))
    send(modernBody('subscriptions/listen', { id: 5, params: { notifications: { toolsListChanged: true } } }))
    await until(() => lines.some(line => line.id === 5 && line.error))
    t.assert.strictEqual(lines.find(line => line.id === 5 && line.error)?.error.code, INVALID_REQUEST)
  })

  test('request ids longer than 256 characters are refused', async (t: TestContext) => {
    const app = await buildServer(t)
    const response = await call(app, 'tools/list', { id: 'x'.repeat(257) })
    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, INVALID_REQUEST)
    t.assert.strictEqual(response.json().id, null)
    t.assert.strictEqual((await call(app, 'tools/list', { id: 'x'.repeat(256) })).statusCode, 200)
  })

  test('a stream ending while another\'s subscribe handler runs leaves the watcher running', async (t: TestContext) => {
    const events: string[] = []
    let slow = false
    const app = await buildServer(t, (app) => {
      app.mcpSetResourceSubscribeHandler(async ({ uri }: any) => {
        events.push(`sub ${uri}`)
        if (slow) await new Promise(resolve => setTimeout(resolve, 200))
        return {}
      })
      app.mcpSetResourceUnsubscribeHandler(async ({ uri }: any) => {
        events.push(`unsub ${uri}`)
        return {}
      })
    }, { capabilities: { resources: { subscribe: true } } })
    const { lines, send } = stdioPipe(t, app)
    const listen = (id: string) => modernBody('subscriptions/listen', { id, params: { notifications: { resourceSubscriptions: ['file:///x'] } } })
    const acked = (id: string) => lines.some(line => line.method === 'notifications/subscriptions/acknowledged' && line.params._meta['io.modelcontextprotocol/subscriptionId'] === id)

    send(listen('A'))
    await until(() => acked('A'))
    slow = true
    send(listen('B'))
    await until(() => events.length === 2)
    // A ends while B's subscribe handler is still running.
    send({ jsonrpc: JSONRPC_VERSION, method: 'notifications/cancelled', params: { requestId: 'A' } })
    await until(() => acked('B'))
    await new Promise(resolve => setTimeout(resolve, 50))
    t.assert.deepStrictEqual(events, ['sub file:///x', 'sub file:///x'])
  })

  test('a task handler sees the answers it carries and its state as JSON, like a sync retry', async (t: TestContext) => {
    const seen: any[] = []
    const ask = (key: string) => elicitForm(key, { type: 'object', properties: { v: { type: 'string' } } })
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'steps', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async (_args: any, context: any) => {
        const answers = context.inputResponses ?? {}
        seen.push({ keys: Object.keys(answers).sort(), state: context.requestState })
        if (answers.second) return { content: [{ type: 'text', text: 'done' }] }
        if (answers.first) throw new InputRequired({ inputRequests: { second: ask('second') }, state: { at: new Date(0), skip: undefined }, carry: [] })
        throw new InputRequired({ inputRequests: { first: ask('first') } })
      })
    }, { enableTasks: true })
    const created = (await call(app, 'tools/call', { params: { name: 'steps', arguments: {} }, capabilities: taskCapabilities })).json().result
    const answer = async (key: string) => {
      let task: any
      for (let i = 0; i < 100; i++) {
        task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities: taskCapabilities })).json().result
        if (task.status === 'input_required' && task.inputRequests?.[key]) break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await call(app, 'tasks/update', { params: { taskId: created.taskId, inputResponses: { [key]: { action: 'accept', content: { v: key } } } }, capabilities: taskCapabilities })
    }
    await answer('first')
    await answer('second')
    await until(() => seen.length === 3)
    t.assert.deepStrictEqual(seen[2], { keys: ['second'], state: { at: '1970-01-01T00:00:00.000Z' } })
  })

  test('a sampling request with a non-finite number is the handler\'s error', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'draft', inputSchema: Type.Object({}) }, async () => {
        throw new InputRequired({
          inputRequests: { draft: requestSampling({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], maxTokens: Infinity } as any) }
        })
      })
    })
    const json = (await call(app, 'tools/call', { params: { name: 'draft', arguments: {} }, capabilities: { sampling: {} } })).json()
    t.assert.strictEqual(json.result?.resultType, undefined, JSON.stringify(json))
    t.assert.ok(json.error, JSON.stringify(json))
  })

  test('a task parked for input does not hold close() for the whole drain', async (t: TestContext) => {
    const app = Fastify()
    await app.register(mcpPlugin, { serverInfo: { name: 's', version: '1' }, enableTasks: true, taskShutdownTimeoutMs: 5000 })
    app.mcpAddTool({ name: 'blocked', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
      throw new InputRequired({ inputRequests: { ok: elicitForm('Sure?', { type: 'object', properties: {} }) } })
    })
    await app.ready()
    const created = (await call(app, 'tools/call', { params: { name: 'blocked', arguments: {} }, capabilities: taskCapabilities })).json().result
    for (let i = 0; i < 100; i++) {
      const task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities: taskCapabilities })).json().result
      if (task.status === 'input_required') break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const started = Date.now()
    await app.close()
    t.assert.ok(Date.now() - started < 2000, `close took ${Date.now() - started}ms`)
  })

  test('listen streams still get what changes while tasks drain, before their graceful end', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'publish', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
        await new Promise(resolve => setTimeout(resolve, 200))
        await app.mcpBroadcastNotification({ jsonrpc: JSONRPC_VERSION, method: 'notifications/tools/list_changed' })
        return { content: [{ type: 'text', text: 'published' }] }
      })
    }, { enableTasks: true, capabilities: { tools: { listChanged: true } } })
    const { lines, send } = stdioPipe(t, app)
    send(modernBody('subscriptions/listen', { id: 'L', params: { notifications: { toolsListChanged: true } } }))
    await until(() => lines.some(line => line.method === 'notifications/subscriptions/acknowledged'))
    t.assert.strictEqual((await call(app, 'tools/call', { params: { name: 'publish', arguments: {} }, capabilities: taskCapabilities })).json().result.resultType, 'task')

    await app.close()
    await until(() => lines.some(line => line.id === 'L'))
    const methods = lines.map(line => line.method ?? `response ${line.id}`)
    t.assert.deepStrictEqual(methods, ['notifications/subscriptions/acknowledged', 'notifications/tools/list_changed', 'notifications/cancelled', 'response L'])
  })

  test('an option refused at registration opens no Redis connection', async (t: TestContext) => {
    let connections = 0
    const server = createServer(socket => { connections++; socket.destroy() })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    const port = (server.address() as { port: number }).port
    const app = Fastify()
    app.register(mcpPlugin, { redis: { host: '127.0.0.1', port, lazyConnect: false, retryStrategy: () => null }, caching: { toolsList: { ttlMs: -1, cacheScope: 'private' } } } as any)
    await t.assert.rejects(async () => { await app.ready() }, /ttlMs/)
    await app.close()
    await new Promise(resolve => setTimeout(resolve, 100))
    t.assert.strictEqual(connections, 0)
  })
})

describe('round 12: stdin close, listen reconnects, answer shapes and mirrored headers', () => {
  test('closing stdin right after the last request still answers it', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'quick', inputSchema: Type.Object({}) }, async () => {
        await new Promise(resolve => setTimeout(resolve, 50))
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    })
    const input = new PassThrough()
    const output = new PassThrough()
    let written = ''
    output.on('data', (chunk: Buffer) => { written += chunk.toString() })
    const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
    transport.start()
    // Like `printf '<request>\n' | server`.
    input.end(JSON.stringify(modernBody('tools/call', { id: 'q', params: { name: 'quick', arguments: {} } })) + '\n' +
      JSON.stringify(modernBody('server/discover', { id: 'd' })) + '\n')
    await transport.stop()
    const ids = written.split('\n').filter(Boolean).map(line => JSON.parse(line).id).sort()
    t.assert.deepStrictEqual(ids, ['d', 'q'])
  })

  test('a request cancelled because stdin closed is still answered', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'long', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 5_000)
          context.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        return { content: [{ type: 'text', text: `aborted ${context.signal.aborted}` }] }
      })
    })
    const input = new PassThrough()
    const output = new PassThrough()
    let written = ''
    output.on('data', (chunk: Buffer) => { written += chunk.toString() })
    const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
    transport.start()
    input.end(JSON.stringify(modernBody('tools/call', { id: 'x', params: { name: 'long', arguments: {} } })) + '\n')
    await transport.stop()
    const answer = written.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(line => line.id === 'x')
    t.assert.strictEqual(answer?.result?.content[0].text, 'aborted true', written)
  })

  test('a listen reconnecting while the unsubscribe handler runs keeps its watcher', async (t: TestContext) => {
    const watched = new Set<string>()
    const app = await buildServer(t, (app) => {
      app.mcpSetResourceSubscribeHandler(async ({ uri }: any) => { watched.add(uri); return {} })
      app.mcpSetResourceUnsubscribeHandler(async ({ uri }: any) => {
        await new Promise(resolve => setTimeout(resolve, 100))
        watched.delete(uri)
        return {}
      })
    }, { capabilities: { resources: { subscribe: true } } })
    const { lines, send } = stdioPipe(t, app)
    const listen = (id: string) => modernBody('subscriptions/listen', { id, params: { notifications: { resourceSubscriptions: ['file:///x'] } } })
    const acked = (id: string) => lines.some(line => line.method === 'notifications/subscriptions/acknowledged' && line.params._meta['io.modelcontextprotocol/subscriptionId'] === id)

    send(listen('A'))
    await until(() => acked('A'))
    send({ jsonrpc: JSONRPC_VERSION, method: 'notifications/cancelled', params: { requestId: 'A' } })
    await new Promise(resolve => setTimeout(resolve, 10))
    send(listen('B'))
    await until(() => acked('B'))
    await new Promise(resolve => setTimeout(resolve, 250))
    t.assert.deepStrictEqual([...watched], ['file:///x'])
  })

  test('an answer holding a number JSON cannot carry is refused', async (t: TestContext) => {
    const seen: unknown[] = []
    const schema = { type: 'object', properties: { n: { type: 'number', maximum: 100 } }, required: ['n'] }
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'count', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        const answer = context.inputResponses?.n
        if (!answer) throw new InputRequired({ inputRequests: { n: elicitForm('How many?', schema as any) } })
        seen.push(answer.content.n)
        return { content: [{ type: 'text', text: String(answer.content.n) }] }
      })
    })
    const capabilities = { elicitation: { form: {} } }
    const first = (await call(app, 'tools/call', { params: { name: 'count', arguments: {} }, capabilities })).json().result
    const params = { name: 'count', arguments: {}, requestState: first.requestState, inputResponses: { n: { action: 'accept', content: { n: 'HUGE' } } } }
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: modernHeaders('tools/call', { params }),
      // JSON.parse reads -1e400 as -Infinity, which is under the maximum.
      payload: JSON.stringify(modernBody('tools/call', { id: 2, params, capabilities })).replace('"HUGE"', '-1e400')
    })
    t.assert.strictEqual(response.json().error?.code, INVALID_PARAMS, response.body)
    t.assert.deepStrictEqual(seen, [])
  })

  test('sampling answers need well-formed content and roots answers file:// URIs', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'draft', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        if (!context.inputResponses?.m) {
          throw new InputRequired({ inputRequests: { m: requestSampling({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], maxTokens: 10 }) } })
        }
        return { content: [{ type: 'text', text: 'ok' }] }
      })
      app.mcpAddTool({ name: 'where', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        if (!context.inputResponses?.r) throw new InputRequired({ inputRequests: { r: { method: 'roots/list' } } as any })
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    })
    const retry = async (name: string, key: string, answer: unknown, capabilities: ClientCapabilities) => {
      const first = (await call(app, 'tools/call', { params: { name, arguments: {} }, capabilities })).json().result
      return (await call(app, 'tools/call', {
        id: 2,
        capabilities,
        params: { name, arguments: {}, requestState: first.requestState, inputResponses: { [key]: answer } }
      })).json()
    }
    const sampling = { sampling: {} }
    for (const content of [{}, [1, 2], { type: 'text' }]) {
      const json = await retry('draft', 'm', { role: 'assistant', model: 'x', content }, sampling)
      t.assert.strictEqual(json.error?.code, INVALID_PARAMS, JSON.stringify(json))
    }
    const ok = await retry('draft', 'm', { role: 'assistant', model: 'x', content: { type: 'text', text: 'hello' } }, sampling)
    t.assert.strictEqual(ok.result?.content[0].text, 'ok', JSON.stringify(ok))

    const roots = { roots: {} }
    const bad = await retry('where', 'r', { roots: [{ uri: 'javascript:alert(1)' }] }, roots)
    t.assert.strictEqual(bad.error?.code, INVALID_PARAMS, JSON.stringify(bad))
    const good = await retry('where', 'r', { roots: [{ uri: 'file:///home', name: 'home' }] }, roots)
    t.assert.strictEqual(good.result?.content[0].text, 'ok', JSON.stringify(good))
  })

  test('an initialize whose Mcp-Method header disagrees with the body is a HeaderMismatch', async (t: TestContext) => {
    const app = await buildServer(t)
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'mcp-protocol-version': LATEST_PROTOCOL_VERSION, 'mcp-method': 'tools/call', 'mcp-name': 'evil' },
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: { protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'c', version: '1' } }
      }
    })
    t.assert.strictEqual(response.statusCode, 400, response.body)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
    t.assert.strictEqual(response.headers['mcp-session-id'], undefined)
  })

  test('an extension declared with something other than a settings object is refused', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'job', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => ({ content: [] }))
    }, { enableTasks: true })
    for (const settings of [null, 'yes']) {
      const response = await call(app, 'tools/call', { params: { name: 'job', arguments: {} }, capabilities: { extensions: { [TASKS_EXTENSION]: settings } } as any })
      t.assert.strictEqual(response.statusCode, 400, response.body)
      t.assert.strictEqual(response.json().error.code, INVALID_PARAMS)
    }
  })
})

describe('round 13: stdio shutdown and batches, partial mirrored headers, empty forms and anonymous tasks', () => {
  test('a request streaming progress when stdin closes is still answered', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'steps', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        for (let i = 1; i <= 100 && !context.signal.aborted; i++) {
          await context.sendProgress(i, 100)
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        return { content: [{ type: 'text', text: `aborted ${context.signal.aborted}` }] }
      })
    })
    const { transport, lines, send } = stdioPipe(t, app)
    const body = modernBody('tools/call', { id: 'p', params: { name: 'steps', arguments: {} } }) as any
    body.params._meta.progressToken = 7
    send(body)
    await until(() => lines.some(line => line.method === 'notifications/progress'))
    await transport.stop()
    const answer = lines.find(line => line.id === 'p')
    t.assert.strictEqual(answer?.result?.content[0].text, 'aborted true', JSON.stringify(lines.slice(-2)))
  })

  test('a notifications/cancelled sent in a batch cancels the request', async (t: TestContext) => {
    let aborted = false
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 1_000)
          context.signal.addEventListener('abort', () => { aborted = true; clearTimeout(timer); resolve() }, { once: true })
        })
        return { content: [{ type: 'text', text: 'finished' }] }
      })
    })
    const { lines, send } = stdioPipe(t, app)
    send(modernBody('tools/call', { id: 5, params: { name: 'slow', arguments: {} } }))
    await new Promise(resolve => setTimeout(resolve, 100))
    send([{ jsonrpc: JSONRPC_VERSION, method: 'notifications/cancelled', params: { requestId: 5 } }])
    await until(() => aborted)
    await new Promise(resolve => setTimeout(resolve, 100))
    t.assert.strictEqual(lines.find(line => line.id === 5), undefined, JSON.stringify(lines))
  })

  test('a legacy request sending only one mirrored header that agrees with the body is served', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'echo', inputSchema: Type.Object({}) }, async () => ({ content: [{ type: 'text', text: 'ok' }] }))
    })
    const init = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: { protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'l', version: '1' } }
      }
    })
    const legacyCall = (headers: Record<string, string>) => app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'mcp-session-id': init.headers['mcp-session-id'] as string,
        'mcp-protocol-version': LATEST_LEGACY_PROTOCOL_VERSION,
        ...headers
      },
      payload: { jsonrpc: JSONRPC_VERSION, id: 2, method: 'tools/call', params: { name: 'echo', arguments: {} } }
    })
    for (const headers of [{ 'mcp-name': 'echo' }, { 'mcp-method': 'tools/call' }] as Record<string, string>[]) {
      const response = await legacyCall(headers)
      t.assert.strictEqual(response.statusCode, 200, response.body)
      t.assert.strictEqual(response.json().result?.content[0].text, 'ok')
    }
    const mismatch = await legacyCall({ 'mcp-name': 'other' })
    t.assert.strictEqual(mismatch.statusCode, 400)
    t.assert.strictEqual(mismatch.json().error.code, HEADER_MISMATCH)
  })

  test('a form with no required fields may be accepted without content', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'confirm', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        const answer = context.inputResponses?.ok
        if (!answer) throw new InputRequired({ inputRequests: { ok: elicitForm('Proceed?', { type: 'object', properties: {} } as any) } })
        seen.push(answer.content)
        return { content: [{ type: 'text', text: answer.action }] }
      })
      app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        const answer = context.inputResponses?.n
        if (!answer) {
          throw new InputRequired({ inputRequests: { n: elicitForm('Name?', { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } as any) } })
        }
        return { content: [{ type: 'text', text: answer.action }] }
      })
    })
    const capabilities = { elicitation: { form: {} } }
    const retry = async (name: string, key: string) => {
      const first = (await call(app, 'tools/call', { params: { name, arguments: {} }, capabilities })).json().result
      return (await call(app, 'tools/call', {
        id: 2,
        capabilities,
        params: { name, arguments: {}, requestState: first.requestState, inputResponses: { [key]: { action: 'accept' } } }
      })).json()
    }
    const confirmed = await retry('confirm', 'ok')
    t.assert.strictEqual(confirmed.result?.content[0].text, 'accept', JSON.stringify(confirmed))
    t.assert.deepStrictEqual(seen, [{}])
    const missing = await retry('ask', 'n')
    t.assert.strictEqual(missing.error?.code, INVALID_PARAMS, JSON.stringify(missing))
  })

  test('callers whose user id is null are not one task owner', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'job', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => ({ content: [{ type: 'text', text: 'private' }] }))
    }, { enableTasks: true, resolveAuthorizationContext: async () => ({ userId: null }) })
    const capabilities = { extensions: { [TASKS_EXTENSION]: {} } } as any
    // Unidentified, the caller gets no task (nobody could be told apart from
    // it later): the call simply runs.
    const created = await call(app, 'tools/call', { params: { name: 'job', arguments: {} }, capabilities })
    t.assert.strictEqual(created.json().result?.resultType, 'complete', created.body)
  })
})

describe('round 14: abandoned tasks, stdio streams after stop, logging and cursors', () => {
  test('a tools/call whose client left before it could become a task creates none', async (t: TestContext) => {
    const events: string[] = []
    let answered = false
    let hookStarted!: () => void
    const started = new Promise<void>(resolve => { hookStarted = resolve })
    const app = Fastify()
    t.after(() => app.close())
    // A hook (authentication, say) the client leaves during.
    app.addHook('preHandler', async (request) => {
      hookStarted()
      if (!request.raw.socket.destroyed) await once(request.raw.socket, 'close')
    })
    app.addHook('onSend', async () => { answered = true })
    await app.register(mcpPlugin, { serverInfo: { name: 's', version: '1' }, capabilities: { tools: {} }, enableTasks: true })
    app.mcpAddTool({ name: 'deploy', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => {
      events.push('started')
      return { content: [] }
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const { port } = app.server.address() as { port: number }
    const params = { name: 'deploy', arguments: {} }
    const options = { params, capabilities: { extensions: { [TASKS_EXTENSION]: {} } } as any }
    const payload = JSON.stringify(modernBody('tools/call', options))
    const headers = Object.entries({ ...modernHeaders('tools/call', options), host: 'x', 'content-length': String(Buffer.byteLength(payload)) })
      .map(([name, value]) => `${name}: ${value}\r\n`).join('')
    const socket = connect(port, '127.0.0.1', () => socket.write(`POST /mcp HTTP/1.1\r\n${headers}\r\n${payload}`))
    socket.on('error', () => {})
    await started
    socket.destroy()
    await until(() => answered)
    // Neither a task nor the synchronous call it would have fallen back to.
    t.assert.deepStrictEqual(events, [])
  })

  test('a stream whose handler ignores the shutdown writes nothing once stop() resolves', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'steps', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        for (let i = 1; i <= 40; i++) {
          await context.sendProgress(i, 40)
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        return { content: [] }
      })
    })
    const { transport, lines, send } = stdioPipe(t, app)
    const body = modernBody('tools/call', { id: 'p', params: { name: 'steps', arguments: {} } }) as any
    body.params._meta.progressToken = 7
    send(body)
    await until(() => lines.some(line => line.method === 'notifications/progress'))
    await transport.stop()
    const written = lines.length
    await new Promise(resolve => setTimeout(resolve, 400))
    t.assert.strictEqual(lines.length, written, JSON.stringify(lines.slice(written)))
  })

  test('logging is declared to 2026-07-28 clients and not to legacy ones', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: { tools: {}, logging: {} } })
    const discover = (await call(app, 'server/discover')).json().result
    t.assert.deepStrictEqual(discover.capabilities.logging, {})
    const bare = await buildServer(t, undefined, { capabilities: { tools: {} } })
    t.assert.deepStrictEqual((await call(bare, 'server/discover')).json().result.capabilities.logging, {})

    const init = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: { protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'l', version: '1' } }
      }
    })
    t.assert.strictEqual(init.json().result.capabilities.logging, undefined, init.body)
  })

  test('a cursor sent to a 2026-07-28 list method is invalid', async (t: TestContext) => {
    const app = await buildServer(t)
    for (const method of ['tools/list', 'resources/list', 'resources/templates/list', 'prompts/list']) {
      for (const cursor of ['bogus', 5]) {
        const response = await call(app, method, { params: { cursor } })
        t.assert.strictEqual(response.json().error?.code, INVALID_PARAMS, `${method} ${response.body}`)
      }
      t.assert.ok((await call(app, method)).json().result, method)
    }
  })

  test('a legacy caller whose user id is null or empty gets an unbound session', async (t: TestContext) => {
    for (const anonymous of [null, '']) {
      const app = await buildServer(t, undefined, {
        resolveAuthorizationContext: async (request: any) => ({ userId: request.headers['x-user'] ?? anonymous })
      })
      const init = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: {
          jsonrpc: JSONRPC_VERSION,
          id: 1,
          method: 'initialize',
          params: { protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'l', version: '1' } }
        }
      })
      t.assert.strictEqual(init.statusCode, 200, init.body)
      // Anonymous sessions are unbound, like those of a resolver that
      // identifies nobody, rather than bound to an owner named ''.
      const later = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { 'mcp-session-id': init.headers['mcp-session-id'] as string, 'mcp-protocol-version': LATEST_LEGACY_PROTOCOL_VERSION, 'x-user': 'bob' },
        payload: { jsonrpc: JSONRPC_VERSION, id: 2, method: 'tools/list', params: {} }
      })
      t.assert.strictEqual(later.statusCode, 200, `${JSON.stringify(anonymous)} ${later.body}`)
    }
  })
})

describe('round 15: inherited method names, cancelled requests, answers and stdio output', () => {
  test('a method named after an Object.prototype member is an unknown method', async (t: TestContext) => {
    const app = await buildServer(t)
    for (const method of ['toString', 'constructor', 'hasOwnProperty', 'valueOf']) {
      const response = await call(app, method)
      t.assert.strictEqual(response.statusCode, 404, `${method}: ${response.body}`)
      t.assert.strictEqual(response.json().error.code, METHOD_NOT_FOUND)
    }
  })

  test('a declined elicitation reaches the handler without its content', async (t: TestContext) => {
    const seen: unknown[] = []
    const formCapabilities: ClientCapabilities = { elicitation: { form: {} } }
    const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } as const
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        const answer = context.inputResponses?.who
        if (!answer) throw new InputRequired({ inputRequests: { who: elicitForm('Who?', schema as any) } })
        seen.push(answer)
        return { content: [] }
      })
    })
    const first = (await call(app, 'tools/call', { params: { name: 'ask', arguments: {} }, capabilities: formCapabilities })).json().result
    const retry = await call(app, 'tools/call', {
      id: 2,
      capabilities: formCapabilities,
      params: { name: 'ask', arguments: {}, requestState: first.requestState, inputResponses: { who: { action: 'decline', content: { name: 42, extra: 'x' } } } }
    })
    t.assert.strictEqual(retry.json().result?.resultType, 'complete')
    // Never checked against the schema, so never handed on.
    t.assert.deepStrictEqual(seen, [{ action: 'decline' }])
  })

  test('tasks/cancel is not acknowledged when the cancellation could not be recorded', async (t: TestContext) => {
    const tasksCapable: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} } }
    let release!: () => void
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => {
        await new Promise<void>(resolve => { release = resolve })
        return { content: [] }
      })
    }, { enableTasks: true })
    const created = (await call(app, 'tools/call', { params: { name: 'slow', arguments: {} }, capabilities: tasksCapable })).json().result
    const updateStatus = MemoryTaskStore.prototype.updateStatus
    t.mock.method(MemoryTaskStore.prototype, 'updateStatus', async function (this: MemoryTaskStore, ...args: Parameters<typeof updateStatus>) {
      if (args[1] === 'cancelled') throw new Error('store unavailable')
      return updateStatus.apply(this, args)
    })
    const cancelled = await call(app, 'tasks/cancel', { params: { taskId: created.taskId }, capabilities: tasksCapable })
    t.assert.strictEqual(cancelled.json().error?.code, INTERNAL_ERROR, cancelled.body)
    const task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities: tasksCapable })).json().result
    t.assert.strictEqual(task.status, 'working')
    release()
  })

  test('stdio: an id is free again as soon as its request is cancelled', async (t: TestContext) => {
    let started = false
    let release!: () => void
    const app = await buildServer(t, (app) => {
      // Ignores its signal, so it is still running when its id is reused.
      app.mcpAddTool({ name: 'stubborn', inputSchema: Type.Object({}) }, async () => {
        started = true
        await new Promise<void>(resolve => { release = resolve })
        return { content: [] }
      })
      app.mcpAddTool({ name: 'quick', inputSchema: Type.Object({}) }, async () => ({ content: [{ type: 'text', text: 'quick' }] }))
    })
    const { lines, send } = stdioPipe(t, app)
    send(modernBody('tools/call', { id: 'a', params: { name: 'stubborn', arguments: {} } }))
    await until(() => started)
    send({ jsonrpc: JSONRPC_VERSION, method: 'notifications/cancelled', params: { requestId: 'a' } })
    send(modernBody('tools/call', { id: 'a', params: { name: 'quick', arguments: {} } }))
    await until(() => lines.some(line => line.id === 'a'))
    t.assert.deepStrictEqual(lines.filter(line => line.id === 'a').map(line => line.result?.content?.[0]?.text ?? line.error?.message), ['quick'])
    release()
  })

  test('stdio: a handler that ignores the shutdown writes nothing once stop() resolves', async (t: TestContext) => {
    let started = false
    let release!: () => void
    let returned!: Promise<void>
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'stubborn', inputSchema: Type.Object({}) }, async () => {
        started = true
        returned = new Promise<void>(resolve => { release = resolve })
        await returned
        return { content: [{ type: 'text', text: 'late' }] }
      })
    })
    const { transport, lines, send } = stdioPipe(t, app)
    send(modernBody('tools/call', { id: 1, params: { name: 'stubborn', arguments: {} } }))
    await until(() => started)
    const processing = [...(transport as any).processing]
    await transport.stop()
    const written = lines.length
    release()
    await Promise.all(processing)
    await new Promise(resolve => setImmediate(resolve))
    t.assert.strictEqual(lines.length, written, JSON.stringify(lines.slice(written)))
  })

  test('stdio: a client that goes away (EPIPE) stops the server instead of crashing it', async (t: TestContext) => {
    let closed = false
    const app = await buildServer(t, (app) => {
      app.addHook('onClose', async () => { closed = true })
    })
    const input = new PassThrough()
    const output = new PassThrough()
    const error = new PassThrough()
    const running = runStdioServer(app, { input, output, error })
    // stderr is only for logs: losing it is not fatal either.
    error.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    input.write('not json\n')
    output.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    await running
    t.assert.strictEqual(closed, true)
  })

  test('stdio: while stdout cannot take more, no more requests are read', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'big', inputSchema: Type.Object({}) }, async () => ({ content: [{ type: 'text', text: 'x'.repeat(256 * 1024) }] }))
    })
    const input = new PassThrough()
    const output = new PassThrough()
    const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
    transport.start()
    t.after(() => transport.stop())
    // Nobody reads stdout.
    input.write(JSON.stringify(modernBody('tools/call', { id: 1, params: { name: 'big', arguments: {} } })) + '\n')
    await until(() => output.writableLength > 0)
    t.assert.strictEqual(input.isPaused(), true)
    // Reading again lets requests in again.
    output.resume()
    await until(() => !input.isPaused())
  })

  test('stdio: requests are never echoed to stdout, even when it is a terminal', async (t: TestContext) => {
    const app = await buildServer(t)
    const input = new PassThrough()
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 })
    let written = ''
    output.on('data', (chunk: Buffer) => { written += chunk.toString() })
    const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
    transport.start()
    t.after(() => transport.stop())
    input.write(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: 1, method: 'ping' }) + '\n')
    await until(() => written.includes('"result"'))
    t.assert.strictEqual(written, JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: 1, result: {} }) + '\n')
  })

  test('stdio and mcpClient reach the plugin registered under a prefix', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())
    let scoped!: FastifyInstance
    await app.register(async (api) => {
      await api.register(mcpPlugin, { serverInfo: { name: 's', version: '1' } })
      scoped = api
    }, { prefix: '/api' })
    await app.ready()

    const viaScope = stdioPipe(t, scoped)
    viaScope.send({ jsonrpc: JSONRPC_VERSION, id: 1, method: 'ping' })
    await until(() => viaScope.lines.length > 0)
    t.assert.deepStrictEqual(viaScope.lines[0].result, {})

    // The root instance does not know the prefix: it is named.
    const input = new PassThrough()
    const output = new PassThrough()
    const lines: any[] = []
    output.on('data', (chunk: Buffer) => { for (const line of chunk.toString().split('\n')) if (line) lines.push(JSON.parse(line)) })
    const transport = createStdioTransport(app, { input, output, error: new PassThrough(), endpoint: '/api/mcp' })
    transport.start()
    t.after(() => transport.stop())
    input.write(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: 2, method: 'ping' }) + '\n')
    await until(() => lines.length > 0)
    t.assert.deepStrictEqual(lines[0].result, {})

    const initialized = await scoped.mcpClient().initialize()
    t.assert.strictEqual(initialized.statusCode, 200)
  })
})

describe('round 16: thrown values, cache hints, task results and stdio framing', () => {
  test('a tool that throws null, undefined or a symbol fails as a tool, and is reported', async (t: TestContext) => {
    const completed: string[] = []
    const app = await buildServer(t, (app) => {
      for (const [name, value] of [['null', null], ['undefined', undefined], ['symbol', Symbol('odd')]] as const) {
        app.mcpAddTool({ name, inputSchema: Type.Object({}) }, async () => { throw value })
      }
    }, { onToolCallComplete: (event: { toolName: string }) => { completed.push(event.toolName) } })
    for (const name of ['null', 'undefined', 'symbol']) {
      const result = (await call(app, 'tools/call', { params: { name, arguments: {} } })).json().result
      t.assert.strictEqual(result?.isError, true, name)
      t.assert.match(result.content[0].text, /^Tool execution failed: /)
    }
    t.assert.deepStrictEqual(completed, ['null', 'undefined', 'symbol'])
  })

  test('a resource handler can tighten the configured cache hint, never loosen it', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddResource({ uriPattern: 'docs://public', name: 'public' }, async (uri: string) => ({ contents: [{ uri, text: 'hello' }] }))
      app.mcpAddResource({ uriPattern: 'me://profile', name: 'profile' }, async (uri: string) => ({
        contents: [{ uri, text: 'mine' }], cacheScope: 'private', ttlMs: 0
      }) as any)
      app.mcpAddResource({ uriPattern: 'docs://loose', name: 'loose' }, async (uri: string) => ({
        contents: [{ uri, text: 'x' }], cacheScope: 'public', ttlMs: 999_999
      }) as any)
    }, { caching: { resourcesRead: { ttlMs: 60_000, cacheScope: 'public' } } })
    const hint = async (uri: string) => {
      const { ttlMs, cacheScope } = (await call(app, 'resources/read', { params: { uri } })).json().result
      return { ttlMs, cacheScope }
    }
    t.assert.deepStrictEqual(await hint('docs://public'), { ttlMs: 60_000, cacheScope: 'public' })
    t.assert.deepStrictEqual(await hint('me://profile'), { ttlMs: 0, cacheScope: 'private' })
    t.assert.deepStrictEqual(await hint('docs://loose'), { ttlMs: 60_000, cacheScope: 'public' })
  })

  test('a task whose result or input request cannot be stored fails with an internal error', async (t: TestContext) => {
    const tasksCapable: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'big-number', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => ({
        content: [], structuredContent: { n: 10n }
      }) as any)
      app.mcpAddTool({ name: 'big-question', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => {
        throw new InputRequired({ inputRequests: { q: { ...elicitForm('How many?', { type: 'object', properties: {} } as any), extra: 10n } as any } })
      })
    }, { enableTasks: true })
    for (const name of ['big-number', 'big-question']) {
      const created = (await call(app, 'tools/call', { params: { name, arguments: {} }, capabilities: tasksCapable })).json().result
      let task: any
      for (let attempt = 0; attempt < 100; attempt++) {
        task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities: tasksCapable })).json()
        if (task.result?.status !== 'working') break
        await new Promise(resolve => setImmediate(resolve))
      }
      t.assert.strictEqual(task.result?.status, 'failed', `${name}: ${JSON.stringify(task)}`)
      t.assert.strictEqual(task.result.error?.code, INTERNAL_ERROR)
    }
  })

  test('stdio: messages are split on newlines only', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'echo', inputSchema: Type.Object({ text: Type.String() }) }, async ({ text }: { text: string }) => ({
        content: [{ type: 'text', text }]
      }))
    })
    const { lines, transport } = stdioPipe(t, app)
    const input = (transport as any).transportOpts.input as PassThrough
    const text = 'one\u2028two\u2029three'
    // U+2028/U+2029 inside a string, a bare \r between tokens, CRLF line ends,
    // and a message split across writes in the middle of a multi-byte character
    const first = Buffer.from(JSON.stringify(modernBody('tools/call', { id: 1, params: { name: 'echo', arguments: { text } } })) + '\r\n')
    const cut = first.indexOf(Buffer.from('\u2028')) + 1
    input.write(first.subarray(0, cut))
    input.write(first.subarray(cut))
    input.write(JSON.stringify(modernBody('tools/call', { id: 2, params: { name: 'echo', arguments: { text: 'cr' } } })).replace('{', '{\r') + '\n')
    await until(() => lines.length >= 2)
    t.assert.deepStrictEqual(lines.map(line => [line.id, line.result?.content?.[0]?.text ?? line.error]).sort(), [[1, text], [2, 'cr']])
  })

  test('stdio: a reply from the client is handed on, and never answered', async (t: TestContext) => {
    let release!: () => void
    let started = false
    const replies: unknown[] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow', inputSchema: Type.Object({}) }, async () => {
        started = true
        await new Promise<void>(resolve => { release = resolve })
        return { content: [{ type: 'text', text: 'done' }] }
      })
    }, { onClientResponse: (response: unknown) => { replies.push(response) } })
    const { lines, send } = stdioPipe(t, app)
    send({ jsonrpc: JSONRPC_VERSION, id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } } })
    await until(() => lines.length === 1)
    send({ jsonrpc: JSONRPC_VERSION, id: 5, method: 'tools/call', params: { name: 'slow', arguments: {} } })
    await until(() => started)
    // The same id as a request in flight: the server's ids are its own
    send({ jsonrpc: JSONRPC_VERSION, id: 5, result: { action: 'cancel' } })
    send({ jsonrpc: JSONRPC_VERSION, id: 6, error: { code: -1, message: 'no' } })
    await until(() => replies.length === 2)
    release()
    await until(() => lines.length === 2)
    t.assert.deepStrictEqual(lines.slice(1).map(line => [line.id, line.result?.content?.[0]?.text]), [[5, 'done']])
    t.assert.deepStrictEqual(replies, [
      { jsonrpc: JSONRPC_VERSION, id: 5, result: { action: 'cancel' } },
      { jsonrpc: JSONRPC_VERSION, id: 6, error: { code: -1, message: 'no' } }
    ])
  })

  test('stdio: errors the transport answers itself also wait for stdout', async (t: TestContext) => {
    const app = await buildServer(t)
    const input = new PassThrough()
    const output = new PassThrough({ highWaterMark: 64 })
    const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
    transport.start()
    t.after(() => transport.stop())
    // Nobody reads stdout
    input.write('garbage\n'.repeat(1000))
    await until(() => input.isPaused())
    t.assert.strictEqual(input.isPaused(), true)
    t.assert.ok(output.writableLength < 1000 * 50, `stdout buffered ${output.writableLength} bytes`)
    output.resume()
    await until(() => !input.isPaused())
  })

  test('stdio: the transport stops when the app is closed by someone else', async (t: TestContext) => {
    const app = await buildServer(t)
    const input = new PassThrough()
    const output = new PassThrough()
    const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
    transport.start()
    t.after(() => transport.stop())
    await app.close()
    t.assert.notStrictEqual((transport as any).closePromise, null, 'the transport did not start stopping')
    await transport.stopped
    t.assert.strictEqual(input.listenerCount('data'), 0)
  })

  test('stdio: stop() runs the shutdown once', async (t: TestContext) => {
    const app = await buildServer(t)
    let closes = 0
    const close = app.close.bind(app)
    t.mock.method(app, 'close', () => { closes++; return close() })
    const input = new PassThrough()
    const transport = createStdioTransport(app, { input, output: new PassThrough(), error: new PassThrough() })
    transport.start()
    // Stopping stops reading stdin, which must not start a second shutdown
    await transport.stop()
    t.assert.strictEqual(closes, 1)
  })
})

describe('round 17: listen openings, hints, answers, stdio lines and parked tasks', () => {
  test('a listen whose client leaves while subscribe handlers run tells them, and frees its slot', async (t: TestContext) => {
    const aborted: boolean[] = []
    const entered: (() => void)[] = []
    const app = await buildServer(t, (app) => {
      app.mcpSetResourceSubscribeHandler(async (_params, context) => {
        const index = aborted.push(false) - 1
        context.signal.addEventListener('abort', () => { aborted[index] = true })
        entered.shift()?.()
        await new Promise(() => {})
        return {}
      })
    }, { capabilities: { resources: { subscribe: true } }, subscriptionMaxStreams: 2 })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${(app.server.address() as { port: number }).port}/mcp`
    const listen = (id: number, notifications: Record<string, unknown>, signal: AbortSignal) => fetch(url, {
      method: 'POST',
      signal,
      headers: modernHeaders('subscriptions/listen'),
      body: JSON.stringify(modernBody('subscriptions/listen', { id, params: { notifications } }))
    })

    for (const id of [1, 2]) {
      const started = new Promise<void>(resolve => entered.push(resolve))
      const client = new AbortController()
      const response = listen(id, { resourceSubscriptions: ['file:///a'] }, client.signal).catch(() => undefined)
      await started
      client.abort()
      await response
    }
    await until(() => aborted.every(Boolean))
    t.assert.deepStrictEqual(aborted, [true, true])

    const third = new AbortController()
    t.after(() => third.abort())
    const response = await listen(3, { toolsListChanged: true }, third.signal)
    t.assert.strictEqual(response.status, 200)
  })

  test('log data keeps an object it holds twice; only a real cycle is replaced', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'report', inputSchema: Type.Object({}) }, async (_args: unknown, context: any) => {
        const range = { from: 1, to: 2 }
        const loop: Record<string, unknown> = { name: 'loop' }
        loop.self = loop
        context.log('info', { requested: range, served: range, list: [range, range], loop })
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    }, { capabilities: { tools: {}, logging: {} } })
    const body = modernBody('tools/call', { params: { name: 'report', arguments: {} } }) as any
    body.params._meta[META_LOG_LEVEL] = 'debug'
    const response = await app.inject({ method: 'POST', url: '/mcp', headers: modernHeaders('tools/call', { params: { name: 'report' } }), payload: body })
    const logged = response.body.split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6))).find(message => message.method === 'notifications/message')
    const range = { from: 1, to: 2 }
    t.assert.deepStrictEqual(logged.params.data, { requested: range, served: range, list: [range, range], loop: { name: 'loop', self: '[Circular]' } })
  })

  test('a handler\'s own ttlMs is a whole number, and a negative one is stale', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      for (const [name, ttlMs] of [['fraction', 1500.7], ['negative', -1], ['text', '0']] as const) {
        app.mcpAddResource({ uriPattern: `r://${name}`, name }, async (uri: string) => ({ contents: [{ uri, text: name }], ttlMs }) as any)
      }
    }, { caching: { resourcesRead: { ttlMs: 60_000, cacheScope: 'public' } } })
    const ttl = async (uri: string) => (await call(app, 'resources/read', { params: { uri } })).json().result.ttlMs
    t.assert.strictEqual(await ttl('r://fraction'), 1500)
    t.assert.strictEqual(await ttl('r://negative'), 0)
    t.assert.strictEqual(await ttl('r://text'), 60_000)
  })

  test('an answer holding a number JSON cannot carry is refused at any depth', async (t: TestContext) => {
    let seen: unknown = 'not called'
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'sample', inputSchema: Type.Object({}) }, async (_args: unknown, context: any) => {
        const answer = context.inputResponses?.q
        if (!answer) {
          throw new InputRequired({ inputRequests: { q: requestSampling({ messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], maxTokens: 10 }) } })
        }
        seen = answer
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    })
    const capabilities: ClientCapabilities = { sampling: {} }
    const first = (await call(app, 'tools/call', { params: { name: 'sample', arguments: {} }, capabilities })).json().result
    let input = '1e400'
    for (let i = 0; i < 70; i++) input = `{"a":${input}}`
    const body = JSON.stringify(modernBody('tools/call', {
      id: 2,
      params: { name: 'sample', arguments: {}, requestState: first.requestState, inputResponses: { q: { role: 'assistant', model: 'm', content: { type: 'tool_use', id: 'x', name: 'n', input: '@@' } } } },
      capabilities
    })).replace('"@@"', input)
    const response = await app.inject({ method: 'POST', url: '/mcp', headers: modernHeaders('tools/call', { params: { name: 'sample' } }), payload: body })
    t.assert.strictEqual(response.json().error?.code, INVALID_PARAMS)
    t.assert.strictEqual(seen, 'not called')
  })

  test('stdio: a line longer than any request is dropped as it arrives, and reading goes on', async (t: TestContext) => {
    const app = await buildServer(t)
    const { lines, transport, send } = stdioPipe(t, app)
    const input = (transport as any).transportOpts.input as PassThrough
    const chunk = 'x'.repeat(64 * 1024)
    input.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"pad":"')
    for (let i = 0; i < 80; i++) input.write(chunk)
    input.write('"}}\n')
    send(modernBody('tools/list', { id: 2 }))
    await until(() => lines.length >= 2)
    t.assert.deepStrictEqual(lines[0], { jsonrpc: '2.0', id: null, error: { code: INVALID_REQUEST, message: 'Request too large' } })
    t.assert.strictEqual(lines[1].id, 2)
    t.assert.ok(lines[1].result)
    // Nothing of the long line is held on to
    t.assert.strictEqual((transport as any).partialLength, 0)
  })

  test('stdio: a request named notifications/cancelled does not cancel anything', async (t: TestContext) => {
    let release!: () => void
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow', inputSchema: Type.Object({}) }, async () => {
        await new Promise<void>(resolve => { release = resolve })
        return { content: [{ type: 'text', text: 'done' }] }
      })
    })
    const { lines, send } = stdioPipe(t, app)
    send(modernBody('tools/call', { id: 12, params: { name: 'slow', arguments: {} } }))
    await until(() => release !== undefined)
    send({ jsonrpc: JSONRPC_VERSION, id: 13, method: 'notifications/cancelled', params: { requestId: 12 } })
    await until(() => lines.some(line => line.id === 13))
    release()
    await until(() => lines.some(line => line.id === 12))
    t.assert.strictEqual(lines.find(line => line.id === 12)?.result?.content?.[0]?.text, 'done')
  })

  test('stdio: an output that ignores destroy() is let go of when it cannot be flushed', async (t: TestContext) => {
    const app = await buildServer(t)
    let handleClosed = false
    // Like process.stdout on a pipe the client never reads: writes never
    // complete, and destroy() does nothing
    const output = new Writable({ highWaterMark: 1, write () {} }) as Writable & { _handle?: unknown }
    output.destroy = () => output
    output._handle = { close: () => { handleClosed = true } }
    const input = new PassThrough()
    const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
    transport.start()
    input.write(JSON.stringify(modernBody('tools/list', { id: 1 })) + '\n')
    input.end()
    await transport.stopped
    t.assert.strictEqual(handleClosed, true)
  })

  test('stdio: the transport stops with an app whose plugin sits in a prefixed child', async (t: TestContext) => {
    const app = Fastify()
    await app.register(async (child) => {
      await child.register(mcpPlugin, { serverInfo: { name: 'test-server', version: '1' }, capabilities: { tools: {} } })
    }, { prefix: '/api' })
    await app.ready()
    const transport = createStdioTransport(app, { input: new PassThrough(), output: new PassThrough(), error: new PassThrough(), endpoint: '/api/mcp' })
    transport.start()
    t.after(() => transport.stop())
    await app.close()
    t.assert.notStrictEqual((transport as any).closePromise, null, 'the transport did not start stopping')
  })

  test('a required prompt argument named like an Object.prototype member must be given', async (t: TestContext) => {
    let ran = false
    const app = await buildServer(t, (app) => {
      app.mcpAddPrompt({
        name: 'proto',
        arguments: [{ name: 'constructor', required: true }, { name: 'topic', required: true }]
      }, async () => {
        ran = true
        return { messages: [] }
      })
    })
    for (const args of [{}, { topic: 'x' }]) {
      const error = (await call(app, 'prompts/get', { params: { name: 'proto', arguments: args } })).json().error
      t.assert.strictEqual(error?.code, INVALID_PARAMS)
      t.assert.ok(error.data.missing.includes('constructor'), JSON.stringify(error))
    }
    t.assert.strictEqual(ran, false)
  })

  test('a finished task gives its slot back before onToolCallComplete returns', async (t: TestContext) => {
    const tasksCapable: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} } }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const hookRunning = new Promise<void>(resolve => { entered = resolve })
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'quick', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => ({
        content: [{ type: 'text', text: 'done' }]
      }))
    }, {
      enableTasks: true,
      taskMaxConcurrent: 1,
      // Only the first call's event waits
      onToolCallComplete: async () => {
        if (entered === undefined) return
        const enter = entered
        entered = undefined as unknown as () => void
        enter()
        await gate
      }
    })
    // Registered after the app's close, so it runs first
    t.after(() => release())
    const first = (await call(app, 'tools/call', { params: { name: 'quick', arguments: {} }, capabilities: tasksCapable })).json().result
    t.assert.strictEqual(first.resultType, 'task')
    await hookRunning
    const second = (await call(app, 'tools/call', { id: 2, params: { name: 'quick', arguments: {} }, capabilities: tasksCapable })).json()
    t.assert.strictEqual(second.result?.resultType, 'task', JSON.stringify(second))
  })

  test('a task round that cannot be recorded fails as such, not as a timeout; ill-formed keys are refused', async (t: TestContext) => {
    const tasksCapable: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
    const updateStatus = MemoryTaskStore.prototype.updateStatus
    t.mock.method(MemoryTaskStore.prototype, 'updateStatus', async function (this: MemoryTaskStore, ...args: Parameters<MemoryTaskStore['updateStatus']>) {
      if (args[1] === 'input_required' && (args[2] as any)?.inputRequests?.broken) throw new Error('store unavailable')
      return await updateStatus.apply(this, args)
    })
    const app = await buildServer(t, (app) => {
      for (const key of ['broken', 'k\ud800']) {
        app.mcpAddTool({ name: key === 'broken' ? 'broken' : 'surrogate', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => {
          throw new InputRequired({ inputRequests: { [key]: elicitForm('Which?', { type: 'object', properties: {} } as any) } })
        })
      }
    }, { enableTasks: true })
    for (const name of ['broken', 'surrogate']) {
      const created = (await call(app, 'tools/call', { params: { name, arguments: {} }, capabilities: tasksCapable })).json().result
      let task: any
      for (let attempt = 0; attempt < 100; attempt++) {
        task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities: tasksCapable })).json().result
        if (task?.status !== 'working') break
        await new Promise(resolve => setImmediate(resolve))
      }
      t.assert.strictEqual(task?.status, 'failed', `${name}: ${JSON.stringify(task)}`)
      t.assert.strictEqual(task.error?.message, 'Internal server error', name)
    }
  })
})
