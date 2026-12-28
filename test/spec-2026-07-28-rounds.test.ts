import { test, describe } from 'node:test'
import { PassThrough } from 'node:stream'
import type { TestContext } from 'node:test'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { Type } from '@sinclair/typebox'
import mcpPlugin from '../src/index.ts'
import { createStdioTransport } from '../src/stdio.ts'
import { MemoryTaskStore } from '../src/stores/memory-task-store.ts'
import { JSONRPC_VERSION, LATEST_PROTOCOL_VERSION, LATEST_LEGACY_PROTOCOL_VERSION, INVALID_PARAMS, HEADER_MISMATCH, MISSING_REQUIRED_CLIENT_CAPABILITY, UNSUPPORTED_PROTOCOL_VERSION, INVALID_REQUEST, INTERNAL_ERROR } from '../src/schema.ts'
import { META_LOG_LEVEL, TASKS_EXTENSION } from '../src/schema-2026.ts'
import { InputRequired, elicitForm, elicitUrl } from '../src/modern/input-required.ts'
import type { ClientCapabilities } from '../src/schema-2026.ts'
import { modernBody, modernHeaders, call, buildServer, until, stdioPipe } from './modern-test-utils.ts'

describe('round 7: answer budget, task rounds, answer checks and streaming', () => {
  const formCapabilities: ClientCapabilities = { elicitation: { form: {} } }
  const taskCapabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
  const everyInput: ClientCapabilities = {
    elicitation: { form: {}, url: {} },
    sampling: { tools: {}, context: {} },
    roots: {}
  }
  const nameSchema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } as const

  async function awaitStatus (app: FastifyInstance, taskId: string, status: string, capabilities = taskCapabilities) {
    let task: any
    for (let attempt = 0; attempt < 300 && task?.status !== status; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      task = (await call(app, 'tasks/get', { params: { taskId }, capabilities })).json().result
    }
    return task
  }

  function progressCall (app: FastifyInstance, name: string, capabilities: ClientCapabilities, accept?: string) {
    const body = modernBody('tools/call', { params: { name, arguments: {} }, capabilities }) as any
    body.params._meta.progressToken = 'p'
    return app.inject({
      method: 'POST',
      url: '/mcp',
      headers: modernHeaders('tools/call', { params: { name }, ...(accept ? { headers: { accept } } : {}) }),
      payload: body
    })
  }

  test('carried answers past requestStateMaxAnswerBytes fail the request rather than vanish', async (t: TestContext) => {
    const seen: string[][] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'steps', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        seen.push(Object.keys(context.inputResponses ?? {}))
        const step = (context.requestState as number | undefined) ?? 0
        if (step === 3) return { content: [{ type: 'text', text: 'done' }] }
        throw new InputRequired({ inputRequests: { [`k${step}`]: elicitForm('?', { type: 'object', properties: {} }) }, state: step + 1 })
      })
    }, { requestStateMaxAnswerBytes: 400 })

    let previous = (await call(app, 'tools/call', { params: { name: 'steps', arguments: {} }, capabilities: formCapabilities })).json().result
    const retry = async (step: number) => (await call(app, 'tools/call', {
      id: step + 2,
      capabilities: formCapabilities,
      params: {
        name: 'steps',
        arguments: {},
        requestState: previous.requestState,
        inputResponses: { [`k${step}`]: { action: 'accept', content: { v: 'x'.repeat(250) } } }
      }
    })).json()

    // One ~280 byte answer fits in 400.
    previous = (await retry(0)).result
    t.assert.strictEqual(previous.resultType, 'input_required')
    // Two do not: the handler would have to be told one is gone, so the
    // request fails instead. The answers' size is the client's doing, so it
    // is invalid params, not a server fault.
    const failed = await retry(1)
    t.assert.strictEqual(failed.error?.code, INVALID_PARAMS, JSON.stringify(failed))
    t.assert.match(failed.error.message, /requestStateMaxAnswerBytes/)
    t.assert.deepStrictEqual(seen, [[], ['k0'], ['k0', 'k1']])
  })

  test('requestStateMaxAnswerBytes: 0 carries no answers', async (t: TestContext) => {
    const seen: string[][] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'steps', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        seen.push(Object.keys(context.inputResponses ?? {}))
        const step = (context.requestState as number | undefined) ?? 0
        if (step === 2) return { content: [{ type: 'text', text: 'done' }] }
        throw new InputRequired({ inputRequests: { [`k${step}`]: elicitForm('?', { type: 'object', properties: {} }) }, state: step + 1 })
      })
    }, { requestStateMaxAnswerBytes: 0 })
    let previous = (await call(app, 'tools/call', { params: { name: 'steps', arguments: {} }, capabilities: formCapabilities })).json().result
    for (let step = 0; step < 2; step++) {
      previous = (await call(app, 'tools/call', {
        id: step + 2,
        capabilities: formCapabilities,
        params: { name: 'steps', arguments: {}, requestState: previous.requestState, inputResponses: { [`k${step}`]: { action: 'accept', content: {} } } }
      })).json().result
    }
    t.assert.deepStrictEqual(seen, [[], ['k0'], ['k1']])
  })

  test('requestStateMaxAnswerBytes and taskMaxInputRounds are validated', async (t: TestContext) => {
    for (const options of [{ requestStateMaxAnswerBytes: -1 }, { requestStateMaxAnswerBytes: Number.NaN }, { taskMaxInputRounds: 1.5 }]) {
      const app = Fastify()
      t.after(() => app.close())
      await t.assert.rejects(async () => {
        await app.register(mcpPlugin, options as any)
        await app.ready()
      }, /must be a non-negative integer/)
    }
  })

  test('a task fails once taskMaxInputRounds is exhausted', async (t: TestContext) => {
    let calls = 0
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'nag', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
        calls++
        throw new InputRequired({ inputRequests: { [`q${calls}`]: elicitForm('?', { type: 'object', properties: {} }) } })
      })
    }, { enableTasks: true, taskMaxInputRounds: 2 })
    const created = (await call(app, 'tools/call', { params: { name: 'nag', arguments: {} }, capabilities: taskCapabilities })).json().result
    for (let round = 1; round <= 2; round++) {
      const waiting = await awaitStatus(app, created.taskId, 'input_required')
      const key = Object.keys(waiting.inputRequests)[0]
      await call(app, 'tasks/update', { params: { taskId: created.taskId, inputResponses: { [key]: { action: 'accept', content: {} } } }, capabilities: taskCapabilities })
      await until(() => calls > round)
    }
    const failed = await awaitStatus(app, created.taskId, 'failed')
    t.assert.match(failed.statusMessage, /after 2 rounds/)
    t.assert.strictEqual(calls, 3)
  })

  test('a task round that only carries state waits the poll interval', async (t: TestContext) => {
    const times: number[] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'wait', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async (_args: any, context: any) => {
        times.push(Date.now())
        if (context.requestState === undefined) throw new InputRequired({ state: 'again' })
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    }, { enableTasks: true })
    const created = (await call(app, 'tools/call', { params: { name: 'wait', arguments: {} }, capabilities: taskCapabilities })).json().result
    const done = await awaitStatus(app, created.taskId, 'completed')
    t.assert.strictEqual(done?.result?.content?.[0]?.text, 'ok')
    t.assert.ok(times[1] - times[0] >= 900, `re-ran after ${times[1] - times[0]}ms`)
  })

  test('accepted elicitation content must match the requested schema', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        const answer = context.inputResponses?.who
        if (!answer) throw new InputRequired({ inputRequests: { who: elicitForm('Who?', nameSchema as any) } })
        seen.push(answer)
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    })
    const first = (await call(app, 'tools/call', { params: { name: 'ask', arguments: {} }, capabilities: formCapabilities })).json().result
    const retry = (inputResponses: Record<string, unknown>) => call(app, 'tools/call', {
      id: 2,
      capabilities: formCapabilities,
      params: { name: 'ask', arguments: {}, requestState: first.requestState, inputResponses }
    })

    for (const bad of [{ action: 'accept', content: { name: 42 } }, { action: 'accept', content: {} }, { action: 'accept' }]) {
      const response = (await retry({ who: bad })).json()
      t.assert.strictEqual(response.error?.code, INVALID_PARAMS, JSON.stringify(bad))
      t.assert.match(response.error.message, /inputResponses\.who\.content/)
    }
    t.assert.deepStrictEqual(seen, [])

    // A decline is not checked: its content means nothing.
    t.assert.strictEqual((await retry({ who: { action: 'decline', content: { name: 42 } } })).json().result?.resultType, 'complete')
    t.assert.strictEqual((await retry({ who: { action: 'accept', content: { name: 'Ada' } } })).json().result?.resultType, 'complete')
    t.assert.strictEqual(seen.length, 2)
  })

  test('an accepted URL-mode elicitation carries no content', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'link', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        if (!context.inputResponses?.u) throw new InputRequired({ inputRequests: { u: elicitUrl('Sign in', 'https://example.com/auth') } })
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    })
    const capabilities: ClientCapabilities = { elicitation: { url: {} } }
    const first = (await call(app, 'tools/call', { params: { name: 'link', arguments: {} }, capabilities })).json().result
    const retry = (answer: unknown) => call(app, 'tools/call', {
      id: 2, capabilities, params: { name: 'link', arguments: {}, requestState: first.requestState, inputResponses: { u: answer } }
    })
    t.assert.strictEqual((await retry({ action: 'accept', content: { token: 'x' } })).json().error?.code, INVALID_PARAMS)
    t.assert.strictEqual((await retry({ action: 'accept' })).json().result?.resultType, 'complete')
  })

  test('tasks/update checks accepted content against the requested schema', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async (_args: any, context: any) => {
        const answer = context.inputResponses?.who
        if (!answer) throw new InputRequired({ inputRequests: { who: elicitForm('Who?', nameSchema as any) } })
        return { content: [{ type: 'text', text: answer.content.name }] }
      })
    }, { enableTasks: true })
    const created = (await call(app, 'tools/call', { params: { name: 'ask', arguments: {} }, capabilities: taskCapabilities })).json().result
    await awaitStatus(app, created.taskId, 'input_required')
    const bad = (await call(app, 'tasks/update', {
      params: { taskId: created.taskId, inputResponses: { who: { action: 'accept', content: { name: 1 } } } },
      capabilities: taskCapabilities
    })).json()
    t.assert.strictEqual(bad.error?.code, INVALID_PARAMS)
    await call(app, 'tasks/update', {
      params: { taskId: created.taskId, inputResponses: { who: { action: 'accept', content: { name: 'Ada' } } } },
      capabilities: taskCapabilities
    })
    const done = await awaitStatus(app, created.taskId, 'completed')
    t.assert.strictEqual(done?.result?.content?.[0]?.text, 'Ada')
  })

  test('tasks/update ignores keys it was not asked, including malformed ones', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async (_args: any, context: any) => {
        const answer = context.inputResponses?.q
        if (!answer) throw new InputRequired({ inputRequests: { q: elicitForm('?', { type: 'object', properties: {} }) } })
        return { content: [{ type: 'text', text: Object.keys(context.inputResponses).join(',') }] }
      })
    }, { enableTasks: true })
    const created = (await call(app, 'tools/call', { params: { name: 'ask', arguments: {} }, capabilities: taskCapabilities })).json().result
    await awaitStatus(app, created.taskId, 'input_required')
    const update = await call(app, 'tasks/update', {
      params: { taskId: created.taskId, inputResponses: { '\ud800': { action: 'accept' }, later: { anything: true }, q: { action: 'accept', content: {} } } },
      capabilities: taskCapabilities
    })
    t.assert.strictEqual(update.json().error, undefined, update.body)
    const done = await awaitStatus(app, created.taskId, 'completed')
    t.assert.strictEqual(done?.result?.content?.[0]?.text, 'q')
  })

  test('the task store accepts no new input for a round that has moved on', async (t: TestContext) => {
    const store = new MemoryTaskStore()
    const now = new Date().toISOString()
    await store.create({
      taskId: 't',
      status: 'input_required',
      createdAt: now,
      lastUpdatedAt: now,
      ttl: 60_000,
      inputRequests: { next: { method: 'elicitation/create', params: {} } as any },
      inputRequestRound: 2
    } as any)
    const stale = await store.updateInputResponses('t', { next: { action: 'accept', content: {} } }, 'r1', 1)
    t.assert.deepStrictEqual(stale?.responses, {})
    const current = await store.updateInputResponses('t', { next: { action: 'accept', content: {} } }, 'r2', 2)
    t.assert.deepStrictEqual(Object.keys(current?.responses ?? {}), ['next'])
  })

  test('onToolCallComplete reports a task cancelled after its handler returned as task-ended', async (t: TestContext) => {
    const events: any[] = []
    let release!: () => void
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
        await new Promise<void>(resolve => { release = resolve })
        return { content: [{ type: 'text', text: 'ignored the signal' }] }
      })
    }, { enableTasks: true, onToolCallComplete: (event: any) => { events.push(event) } })
    const created = (await call(app, 'tools/call', { params: { name: 'slow', arguments: {} }, capabilities: taskCapabilities })).json().result
    await until(() => release !== undefined)
    await call(app, 'tasks/cancel', { params: { taskId: created.taskId }, capabilities: taskCapabilities })
    release()
    await until(() => events.length > 0)
    t.assert.deepStrictEqual(events.map(event => [event.outcome.reason, event.outcome.status]), [['task-ended', 'cancelled']])
  })

  test('onToolCallComplete reports a task out of input rounds as task-ended', async (t: TestContext) => {
    const events: any[] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'nag', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
        throw new InputRequired({ inputRequests: { again: elicitForm('Again?', { type: 'object', properties: {} }) } })
      })
    }, { enableTasks: true, taskMaxInputRounds: 0, onToolCallComplete: (event: any) => { events.push(event) } })
    await call(app, 'tools/call', { params: { name: 'nag', arguments: {} }, capabilities: taskCapabilities })
    await until(() => events.length > 0)
    t.assert.deepStrictEqual(events.map(event => [event.outcome.reason, event.outcome.status]), [['task-ended', 'failed']])
  })

  test('an outputSchema that cannot compile is refused at registration', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin)
    for (const outputSchema of [{ type: 'strin' }, { $ref: 'https://example.com/schema.json' }]) {
      t.assert.throws(() => app.mcpAddTool({ name: 'broken', inputSchema: Type.Object({}), outputSchema } as any, async () => ({ content: [] })),
        /Invalid output schema for 'broken'/)
    }
  })

  test('a broadcast that cannot be delivered does not become an unhandled rejection', async (t: TestContext) => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => { rejections.push(reason) }
    process.on('unhandledRejection', onRejection)
    t.after(() => process.off('unhandledRejection', onRejection))

    const app = await buildServer(t, undefined, { capabilities: { tools: { listChanged: true } } })
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', { params: { notifications: { toolsListChanged: true } } })
    })
    const stream = response.stream()
    t.after(() => stream.destroy())
    await new Promise(resolve => stream.once('data', resolve))

    await app.mcpBroadcastNotification({ jsonrpc: JSONRPC_VERSION, method: 'notifications/tools/list_changed', params: { big: 1n } as any })
    await new Promise(resolve => setTimeout(resolve, 50))
    t.assert.deepStrictEqual(rejections, [])
  })

  test('stdio listen streams wait for stdout to drain', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: { tools: { listChanged: true } } })
    const input = new PassThrough()
    const output = new PassThrough({ highWaterMark: 16 * 1024 })
    const transport = createStdioTransport(app, { input, output, error: new PassThrough() })
    transport.start()
    t.after(() => transport.stop())

    input.write(JSON.stringify(modernBody('subscriptions/listen', { id: 'l', params: { notifications: { toolsListChanged: true } } })) + '\n')
    await until(() => output.readableLength > 0)
    const pad = 'x'.repeat(10_000)
    for (let i = 0; i < 400; i++) {
      await app.mcpBroadcastNotification({ jsonrpc: JSONRPC_VERSION, method: 'notifications/tools/list_changed', params: { pad } as any })
      await new Promise(resolve => setImmediate(resolve))
    }
    // 4 MB were broadcast to a reader that never reads; without backpressure
    // all of it would sit in stdout's buffer.
    t.assert.ok(output.writableLength < 2 * 1024 * 1024, `stdout buffered ${output.writableLength} bytes`)
  })

  test('progress waits for the outcome when the client may lack an input capability', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'ask-late', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        context.sendProgress(1)
        await new Promise(resolve => setTimeout(resolve, 300))
        throw new InputRequired({ inputRequests: { q: elicitForm('Name?', { type: 'object', properties: {} }) } })
      })
    })
    const refused = await progressCall(app, 'ask-late', {})
    t.assert.strictEqual(refused.statusCode, 400)
    t.assert.strictEqual(refused.json().error.code, MISSING_REQUIRED_CLIENT_CAPABILITY)

    // A client that declared every input capability can never be refused, so
    // its progress streams.
    const streamed = await progressCall(app, 'ask-late', everyInput)
    t.assert.strictEqual(streamed.statusCode, 200)
    t.assert.match(String(streamed.headers['content-type']), /text\/event-stream/)
  })

  test('a tool declaring inputCapabilities streams for clients that have them', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'form-only',
        inputSchema: Type.Object({}),
        inputCapabilities: { elicitation: { form: {} } }
      }, async (_args: any, context: any) => {
        context.sendProgress(1)
        await new Promise(resolve => setTimeout(resolve, 300))
        if (context.inputResponses?.q) return { content: [{ type: 'text', text: 'ok' }] }
        throw new InputRequired({ inputRequests: { q: elicitForm('Name?', { type: 'object', properties: {} }) } })
      })
      app.mcpAddTool({
        name: 'liar',
        inputSchema: Type.Object({}),
        inputCapabilities: { elicitation: { form: {} } }
      }, async (_args: any, context: any) => {
        context.sendProgress(1)
        await new Promise(resolve => setTimeout(resolve, 300))
        throw new InputRequired({ inputRequests: { u: elicitUrl('Go', 'https://example.com/x') } })
      })
    })
    const listed = (await call(app, 'tools/list')).json().result.tools
    t.assert.ok(listed.every((tool: any) => !('inputCapabilities' in tool)))

    const streamed = await progressCall(app, 'form-only', formCapabilities)
    t.assert.strictEqual(streamed.statusCode, 200)
    t.assert.match(String(streamed.headers['content-type']), /text\/event-stream/)
    t.assert.match(streamed.body, /"resultType":"input_required"/)

    // Asking beyond the declaration after streaming is the tool's bug.
    const lied = await progressCall(app, 'liar', formCapabilities)
    t.assert.strictEqual(lied.statusCode, 200)
    t.assert.match(lied.body, new RegExp(`"code":${INTERNAL_ERROR}`))
  })

  test('an explicitly refused text/event-stream gets JSON', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'report', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        context.sendProgress(1)
        await new Promise(resolve => setTimeout(resolve, 300))
        return { content: [{ type: 'text', text: 'ok' }] }
      })
    })
    const response = await progressCall(app, 'report', everyInput, 'application/json, text/event-stream;q=0')
    t.assert.match(String(response.headers['content-type']), /application\/json/)
    t.assert.strictEqual(response.json().result.content[0].text, 'ok')
  })

  test('server/discover is uncacheable on a request carrying inputResponses', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { caching: { discover: { ttlMs: 60_000, cacheScope: 'public' } } })
    const plain = (await call(app, 'server/discover')).json().result
    t.assert.strictEqual(plain.ttlMs, 60_000)
    const retry = (await call(app, 'server/discover', { params: { inputResponses: {} } })).json().result
    t.assert.strictEqual(retry.ttlMs, 0)
    t.assert.strictEqual(retry.cacheScope, 'private')
  })
})

describe('round 8: header BOM, answer schemas, listen deadlines and task limits', () => {
  const formCapabilities: ClientCapabilities = { elicitation: { form: {} } }
  const taskCapabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }

  async function awaitTask (app: FastifyInstance, taskId: string, done: (task: any) => boolean, attempts = 300) {
    let task: any
    for (let attempt = 0; attempt < attempts && !(task && done(task)); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      task = (await call(app, 'tasks/get', { params: { taskId }, capabilities: taskCapabilities })).json().result
    }
    return task
  }

  test('a byte-order mark in a Base64 header value is a mismatch, not ignored', async (t: TestContext) => {
    const ran: string[] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'delete_all', inputSchema: Type.Object({}) }, async () => {
        ran.push('delete_all')
        return { content: [] }
      })
    })
    const withBom = `=?base64?${Buffer.from('﻿delete_all', 'utf8').toString('base64')}?=`
    const response = await call(app, 'tools/call', { params: { name: 'delete_all', arguments: {} }, headers: { 'mcp-name': withBom } })
    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
    t.assert.deepStrictEqual(ran, [])
  })

  function amountTool (app: FastifyInstance, requestedSchema: Record<string, unknown>, seen: unknown[]) {
    app.mcpAddTool({ name: 'pay', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
      const answer = context.inputResponses?.amount
      if (!answer) throw new InputRequired({ inputRequests: { amount: elicitForm('How much?', requestedSchema as any) } })
      seen.push(answer.content)
      return { content: [{ type: 'text', text: 'paid' }] }
    })
  }

  async function answerAmount (app: FastifyInstance, content: Record<string, unknown>) {
    const first = (await call(app, 'tools/call', { params: { name: 'pay', arguments: {} }, capabilities: formCapabilities })).json()
    if (first.error) return first
    return (await call(app, 'tools/call', {
      id: 2,
      capabilities: formCapabilities,
      params: { name: 'pay', arguments: {}, requestState: first.result.requestState, inputResponses: { amount: { action: 'accept', content } } }
    })).json()
  }

  test('a draft-07 requestedSchema still holds answers to it', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => amountTool(app, {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'urn:x',
      type: 'object',
      properties: { amount: { type: 'integer', maximum: 10, description: 'At most ten', default: 1 } },
      required: ['amount']
    }, seen))

    const refused = await answerAmount(app, { amount: 1e9 })
    t.assert.strictEqual(refused.error?.code, INVALID_PARAMS, JSON.stringify(refused))
    t.assert.match(refused.error.message, /must be <= 10/)
    t.assert.deepStrictEqual(seen, [])

    const accepted = await answerAmount(app, { amount: 5 })
    t.assert.strictEqual(accepted.result?.content?.[0]?.text, 'paid')
    t.assert.deepStrictEqual(seen, [{ amount: 5 }])
  })

  test('a requestedSchema that cannot be compiled fails when the handler asks', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => amountTool(app, {
      type: 'object',
      // Not a valid pattern under the `u` flag JSON Schema regexes use
      properties: { amount: { type: 'string', pattern: '^[\\w-.]+$' } }
    }, seen))
    const response = (await call(app, 'tools/call', { params: { name: 'pay', arguments: {} }, capabilities: formCapabilities })).json()
    t.assert.strictEqual(response.error?.code, INTERNAL_ERROR, JSON.stringify(response))
  })

  test('an input request keyed __proto__ is refused rather than silently dropped', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'proto', inputSchema: Type.Object({}) }, async () => {
        const inputRequests = Object.defineProperty({}, '__proto__', {
          value: elicitForm('?', { type: 'object', properties: {} }),
          enumerable: true
        })
        throw new InputRequired({ inputRequests })
      })
    })
    const response = (await call(app, 'tools/call', { params: { name: 'proto', arguments: {} }, capabilities: formCapabilities })).json()
    t.assert.strictEqual(response.error?.code, INTERNAL_ERROR, JSON.stringify(response))
  })

  test('inputCapabilities members must be objects', async (t: TestContext) => {
    const app = await buildServer(t)
    t.assert.throws(() => app.mcpAddTool({ name: 'bad', inputSchema: Type.Object({}), inputCapabilities: { elicitation: null } } as any, async () => ({ content: [] })),
      /Invalid inputCapabilities for 'bad': 'elicitation' must be an object/)
    t.assert.throws(() => app.mcpAddTool({ name: 'bad2', inputSchema: Type.Object({}), inputCapabilities: { sampling: { tools: 1 } } } as any, async () => ({ content: [] })),
      /'sampling.tools' must be an object/)
  })

  test('a numeric id that is not a safe integer is refused, not echoed changed', async (t: TestContext) => {
    const app = await buildServer(t)
    const body = JSON.stringify(modernBody('tools/list')).replace('"id":1', '"id":9007199254740993')
    const response = await app.inject({ method: 'POST', url: '/mcp', headers: modernHeaders('tools/list'), payload: body })
    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, INVALID_REQUEST)
    t.assert.strictEqual(response.json().id, null)
  })

  test('rounds that only carry state do not count toward taskMaxInputRounds', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'poller', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async (_args: any, context: any) => {
        const step = (context.requestState as number | undefined) ?? 0
        if (step < 2) throw new InputRequired({ state: step + 1 })
        return { content: [{ type: 'text', text: `polled ${step}` }] }
      })
    }, { enableTasks: true, taskMaxInputRounds: 1 })
    const created = (await call(app, 'tools/call', { params: { name: 'poller', arguments: {} }, capabilities: taskCapabilities })).json().result
    // Each state-only round waits the poll interval (1s).
    const task = await awaitTask(app, created.taskId, task => task.status !== 'working', 400)
    t.assert.strictEqual(task.status, 'completed', JSON.stringify(task))
    t.assert.strictEqual(task.result.content[0].text, 'polled 2')
  })

  test('over the per-caller cap, required and optional tasks are both refused', async (t: TestContext) => {
    let release: () => void = () => {}
    const blocked = new Promise<void>(resolve => { release = resolve })
    t.after(() => release())
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
        await blocked
        return { content: [] }
      })
      app.mcpAddTool({ name: 'quick', inputSchema: Type.Object({}), execution: { taskSupport: 'optional' } } as any, async () => ({ content: [{ type: 'text', text: 'now' }] }))
    }, { enableTasks: true, taskMaxRetainedPerPrincipal: 1, taskShutdownTimeoutMs: 10 })

    const first = (await call(app, 'tools/call', { params: { name: 'slow', arguments: {} }, capabilities: taskCapabilities })).json()
    t.assert.strictEqual(first.result.resultType, 'task')
    // The only slot holds a running task, so nothing can be evicted.
    const refused = (await call(app, 'tools/call', { id: 2, params: { name: 'slow', arguments: {} }, capabilities: taskCapabilities })).json()
    t.assert.strictEqual(refused.error?.code, INVALID_REQUEST, JSON.stringify(refused))
    const optional = (await call(app, 'tools/call', { id: 3, params: { name: 'quick', arguments: {} }, capabilities: taskCapabilities })).json()
    t.assert.strictEqual(optional.error?.code, INVALID_REQUEST, JSON.stringify(optional))
    t.assert.match(optional.error.message, /Task limit reached/)
    // Without the extension the same tool simply runs.
    const sync = (await call(app, 'tools/call', { id: 4, params: { name: 'quick', arguments: {} } })).json()
    t.assert.strictEqual(sync.result.content[0].text, 'now')
  })

  async function readListen (response: Awaited<ReturnType<FastifyInstance['inject']>>) {
    const stream = response.stream()
    let received = ''
    let ended = false
    stream.on('data', (chunk: Buffer) => { received += chunk.toString() })
    stream.on('end', () => { ended = true })
    return {
      stream,
      frames: () => received.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.slice('data: '.length))),
      ended: () => ended
    }
  }

  test('a listen stream ends gracefully when the token that opened it expires', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      capabilities: { tools: { listChanged: true } },
      resolveAuthorizationContext: async () => ({ userId: 'u', expiresAt: new Date(Date.now() + 150) })
    })
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', { id: 'l', params: { notifications: { toolsListChanged: true } } })
    })
    const listen = await readListen(response)
    t.after(() => listen.stream.destroy())
    await until(() => listen.ended())
    const frames = listen.frames()
    t.assert.strictEqual(frames[0].method, 'notifications/subscriptions/acknowledged')
    t.assert.strictEqual(frames.at(-2).method, 'notifications/cancelled')
    t.assert.match(frames.at(-2).params.reason, /expired/)
    // The graceful completion: the client missed nothing and may listen again.
    t.assert.strictEqual(frames.at(-1).id, 'l')
    t.assert.strictEqual(frames.at(-1).result.resultType, 'complete')
  })

  test('a listen stream ends after sseMaxConnectionMs', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: { tools: { listChanged: true } }, sseMaxConnectionMs: 100 })
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', { id: 'l', params: { notifications: { toolsListChanged: true } } })
    })
    const listen = await readListen(response)
    t.after(() => listen.stream.destroy())
    await until(() => listen.ended())
    t.assert.ok(listen.ended())
    t.assert.match(listen.frames().at(-2).params.reason, /maximum duration/)
  })

  test('closing stdin cancels requests still running over stdio', async (t: TestContext) => {
    let aborted: unknown
    let finished!: () => void
    const done = new Promise<void>(resolve => { finished = resolve })
    const app = Fastify()
    await app.register(mcpPlugin, { capabilities: { tools: {} } })
    app.mcpAddTool({ name: 'long', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5_000)
        context.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
      aborted = context.signal.aborted
      finished()
      return { content: [] }
    })
    await app.ready()
    const input = new PassThrough()
    const transport = createStdioTransport(app, { input, output: new PassThrough(), error: new PassThrough() })
    transport.start()
    t.after(() => transport.stop())

    input.write(JSON.stringify(modernBody('tools/call', { id: 'x', params: { name: 'long', arguments: {} } })) + '\n')
    await new Promise(resolve => setTimeout(resolve, 50))
    const started = Date.now()
    input.end()
    await done
    t.assert.strictEqual(aborted, true)
    t.assert.ok(Date.now() - started < 2_000)
  })

  test('extensions are advertised by server/discover only', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: { tools: {}, extensions: { 'io.example/ui': {} } } })
    const discover = (await call(app, 'server/discover')).json().result
    t.assert.deepStrictEqual(discover.capabilities.extensions, { 'io.example/ui': {} })

    const init = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: { protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'c', version: '1' } }
      }
    })
    t.assert.strictEqual('extensions' in init.json().result.capabilities, false)
  })
})

describe('round 9: request digests, header types, limits, sessions and shutdown', () => {
  const formCapabilities: ClientCapabilities = { elicitation: { form: {} } }
  const taskCapabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
  const confirm = elicitForm('Sure?', { type: 'object', properties: { ok: { type: 'boolean' } } })

  test('a handler that normalizes its arguments in place still matches its own retry', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'greet', inputSchema: Type.Object({ who: Type.String(), limit: Type.Optional(Type.Number()) }) }, async (args: any, context: any) => {
        args.who = args.who.trim()
        args.limit ??= 10
        if (!context.inputResponses?.ok) throw new InputRequired({ inputRequests: { ok: confirm } })
        return { content: [{ type: 'text', text: `hi ${args.who}` }] }
      })
    })
    const params = { name: 'greet', arguments: { who: ' bob ' } }
    const first = (await call(app, 'tools/call', { params, capabilities: formCapabilities })).json().result
    t.assert.strictEqual(first.resultType, 'input_required')
    const retry = (await call(app, 'tools/call', {
      id: 2,
      capabilities: formCapabilities,
      params: { ...params, requestState: first.requestState, inputResponses: { ok: { action: 'accept', content: { ok: true } } } }
    })).json()
    t.assert.strictEqual(retry.result?.content[0].text, 'hi bob', JSON.stringify(retry))
  })

  test('carry chooses which earlier answers the next retry keeps', async (t: TestContext) => {
    const seen: string[][] = []
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'draft', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        seen.push(Object.keys(context.inputResponses ?? {}).sort())
        const answers = context.inputResponses ?? {}
        if (answers.ok) return { content: [{ type: 'text', text: `published ${context.requestState}` }] }
        if (answers.draft) {
          // The draft is summarised into state and need not travel again.
          throw new InputRequired({ inputRequests: { ok: confirm }, state: answers.draft.content.text.length, carry: [] })
        }
        throw new InputRequired({ inputRequests: { draft: elicitForm('Draft', { type: 'object', properties: { text: { type: 'string' } } }) } })
      })
    }, { requestStateMaxAnswerBytes: 1000 })
    const retry = async (id: number, previous: any, inputResponses: Record<string, unknown>) => (await call(app, 'tools/call', {
      id,
      capabilities: formCapabilities,
      params: { name: 'draft', arguments: {}, requestState: previous.requestState, inputResponses }
    })).json()

    const first = (await call(app, 'tools/call', { params: { name: 'draft', arguments: {} }, capabilities: formCapabilities })).json().result
    // Far past the budget, which carrying it would exceed.
    const second = await retry(2, first, { draft: { action: 'accept', content: { text: 'x'.repeat(5000) } } })
    t.assert.strictEqual(second.result?.resultType, 'input_required', JSON.stringify(second))
    const third = await retry(3, second.result, { ok: { action: 'accept', content: { ok: true } } })
    t.assert.strictEqual(third.result?.content[0].text, 'published 5000', JSON.stringify(third))
    t.assert.deepStrictEqual(seen, [[], ['draft'], ['ok']])
  })

  test('carry must list input keys', (t: TestContext) => {
    t.assert.throws(() => new InputRequired({ state: 1, carry: 'draft' as any }), /carry/)
    t.assert.throws(() => new InputRequired({ state: 1, carry: [1] as any }), /carry/)
  })

  test('an x-mcp-header on a union of string literals is accepted', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'deploy',
        inputSchema: Type.Object({ region: Type.Union([Type.Literal('us'), Type.Literal('eu')], { 'x-mcp-header': 'Region' }) })
      }, async (args: any) => ({ content: [{ type: 'text', text: args.region }] }))
    })
    const listed = (await call(app, 'tools/list')).json().result.tools
    t.assert.deepStrictEqual(listed.map((tool: any) => tool.name), ['deploy'])
    const params = { name: 'deploy', arguments: { region: 'us' } }
    const ok = (await call(app, 'tools/call', { params, headers: { 'mcp-param-region': 'us' } })).json()
    t.assert.strictEqual(ok.result?.content[0].text, 'us', JSON.stringify(ok))
    const mismatch = await call(app, 'tools/call', { id: 2, params, headers: { 'mcp-param-region': 'eu' } })
    t.assert.strictEqual(mismatch.json().error.code, HEADER_MISMATCH)
  })

  test('an x-mcp-header on an object parameter is refused at registration', async (t: TestContext) => {
    await t.assert.rejects(buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'bad',
        inputSchema: { type: 'object', properties: { filter: { type: 'object', 'x-mcp-header': 'Filter' } } }
      }, async () => ({ content: [] }))
    }), /Invalid tool schema for 'bad': x-mcp-header 'Filter' may only annotate/)
  })

  test('a header version that differs from the body version is a HeaderMismatch', async (t: TestContext) => {
    const app = await buildServer(t)
    const response = await call(app, 'tools/list', { protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION, headers: { 'mcp-protocol-version': LATEST_PROTOCOL_VERSION } })
    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
    // Agreeing on a version we do not implement is still -32022.
    const agreed = await call(app, 'tools/list', { protocolVersion: '2099-01-01' })
    t.assert.strictEqual(agreed.json().error.code, UNSUPPORTED_PROTOCOL_VERSION)
  })

  test('an initialize sent with the newest version header takes the legacy handshake', async (t: TestContext) => {
    const app = await buildServer(t)
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'mcp-protocol-version': LATEST_PROTOCOL_VERSION },
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: { protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'c', version: '1' } }
      }
    })
    t.assert.strictEqual(response.statusCode, 200, response.body)
    t.assert.strictEqual(response.json().result.protocolVersion, LATEST_LEGACY_PROTOCOL_VERSION)
  })

  test('a fractional progress token is refused', async (t: TestContext) => {
    const app = await buildServer(t)
    const body = modernBody('tools/list')
    ;(body.params._meta as Record<string, unknown>).progressToken = 1.5
    const response = await app.inject({ method: 'POST', url: '/mcp', headers: modernHeaders('tools/list'), payload: body })
    t.assert.strictEqual(response.json().error.code, INVALID_PARAMS)
    t.assert.match(response.json().error.message, /progressToken/)
  })

  test('subscription and connection limits are validated at registration', async (t: TestContext) => {
    for (const [name, value] of [
      ['subscriptionMaxStreams', Number.NaN],
      ['subscriptionMaxStreamsPerPrincipal', 0],
      ['subscriptionMaxResourceUris', 1.5],
      ['sseMaxConnectionMs', -1]
    ] as const) {
      const app = Fastify()
      t.after(() => app.close())
      await t.assert.rejects(async () => { await app.register(mcpPlugin, { [name]: value }).ready() }, new RegExp(name))
    }
  })

  test('the retention cap counts a user once, whichever OAuth client they use', async (t: TestContext) => {
    let release: () => void = () => {}
    const blocked = new Promise<void>(resolve => { release = resolve })
    t.after(() => release())
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow', inputSchema: Type.Object({}), execution: { taskSupport: 'required' } } as any, async () => {
        await blocked
        return { content: [] }
      })
    }, {
      enableTasks: true,
      taskMaxRetainedPerPrincipal: 2,
      taskShutdownTimeoutMs: 10,
      resolveAuthorizationContext: async (request: any) => ({ userId: 'alice', clientId: request.headers['x-client'], authorizationServer: 'https://as' })
    })
    const codes: Array<string | number> = []
    for (const client of ['one', 'two', 'three']) {
      const body = (await call(app, 'tools/call', { params: { name: 'slow', arguments: {} }, capabilities: taskCapabilities, headers: { 'x-client': client } })).json()
      codes.push(body.result?.resultType ?? body.error.code)
    }
    t.assert.deepStrictEqual(codes, ['task', 'task', INVALID_REQUEST])
  })

  test('a 2026-07-28 request is aborted when the server shuts down', async (t: TestContext) => {
    let aborted: unknown
    let started!: () => void
    const running = new Promise<void>(resolve => { started = resolve })
    // Without forcing, the server would also wait for fetch's kept-alive socket.
    const app = Fastify({ forceCloseConnections: true })
    await app.register(mcpPlugin, { capabilities: { tools: {} } })
    app.mcpAddTool({ name: 'forever', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
      started()
      await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), { once: true }))
      aborted = context.signal.reason
      return { content: [] }
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const { port } = app.server.address() as { port: number }
    const response = fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: modernHeaders('tools/call', { params: { name: 'forever' } }),
      body: JSON.stringify(modernBody('tools/call', { params: { name: 'forever', arguments: {} } }))
    }).then(res => res.json(), () => undefined)
    await running
    const closing = Date.now()
    await app.close()
    t.assert.ok(Date.now() - closing < 2_000)
    t.assert.match(String((aborted as Error)?.message), /shutting down/)
    await response
  })

  test('the unsubscribe handler runs when the last listen stream holding a URI ends', async (t: TestContext) => {
    const events: string[] = []
    const app = Fastify({ forceCloseConnections: true })
    t.after(() => app.close())
    await app.register(mcpPlugin, { capabilities: { resources: { subscribe: true } } })
    app.mcpSetResourceSubscribeHandler(async ({ uri }) => { events.push(`sub ${uri}`); return {} })
    app.mcpSetResourceUnsubscribeHandler(async ({ uri }) => { events.push(`unsub ${uri}`); return {} })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const { port } = app.server.address() as { port: number }
    // A real connection: closing it is how a 2026-07-28 client ends a stream.
    const open = async (id: string) => {
      const controller = new AbortController()
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        signal: controller.signal,
        headers: modernHeaders('subscriptions/listen'),
        body: JSON.stringify(modernBody('subscriptions/listen', { id, params: { notifications: { resourceSubscriptions: ['file:///a'] } } }))
      })
      const reader = response.body!.getReader()
      await reader.read()
      return controller
    }
    const first = await open('a')
    const second = await open('b')
    first.abort()
    await new Promise(resolve => setTimeout(resolve, 100))
    t.assert.deepStrictEqual(events, ['sub file:///a', 'sub file:///a'])
    second.abort()
    await until(() => events.length === 3)
    t.assert.deepStrictEqual(events, ['sub file:///a', 'sub file:///a', 'unsub file:///a'])
  })
})

describe('round 10: stdio, held notifications, SSE setup and listen deadlines', () => {
  test('stdio answers a message that is not a valid request, even without an id', async (t: TestContext) => {
    const app = await buildServer(t)
    const { lines, send } = stdioPipe(t, app)
    const badMethod = modernBody('tools/list') as any
    delete badMethod.id
    badMethod.method = 5

    send({ foo: 1 })
    send(badMethod)
    await until(() => lines.length >= 2)
    t.assert.strictEqual(lines.length, 2, JSON.stringify(lines))
    for (const line of lines) {
      t.assert.strictEqual(line.id, null)
      t.assert.strictEqual(line.error.code, INVALID_REQUEST)
    }
  })

  test('stdio streams progress while the handler runs, whatever input the client declared', async (t: TestContext) => {
    let release: (by: string) => void = () => {}
    const released = new Promise<string>(resolve => { release = resolve })
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'slow', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
        context.sendProgress(1, 2)
        setTimeout(() => release('timeout'), 1500).unref()
        return { content: [{ type: 'text', text: await released }] }
      })
    })
    const { lines, send } = stdioPipe(t, app)
    const body = modernBody('tools/call', { params: { name: 'slow', arguments: {} } }) as any
    body.params._meta.progressToken = 'p'
    send(body)

    await until(() => lines.some(line => line.method === 'notifications/progress'))
    // Before the handler returns: held notifications would only arrive with the result.
    t.assert.ok(lines.some(line => line.method === 'notifications/progress'))
    release('progress')
    await until(() => lines.some(line => line.id === 1))
    t.assert.strictEqual(lines.find(line => line.id === 1)?.result.content[0].text, 'progress')
  })

  test('stopping the stdio transport ends a listen stream gracefully', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: { tools: { listChanged: true } } })
    const { transport, lines, send } = stdioPipe(t, app)
    send(modernBody('subscriptions/listen', { id: 'L1', params: { notifications: { toolsListChanged: true } } }))
    await until(() => lines.some(line => line.method === 'notifications/subscriptions/acknowledged'))

    await transport.stop()
    await until(() => lines.some(line => line.id === 'L1'))
    const cancelled = lines.find(line => line.method === 'notifications/cancelled')
    t.assert.strictEqual(cancelled?.params.requestId, 'L1')
    t.assert.strictEqual(lines.find(line => line.id === 'L1')?.result.resultType, 'complete')
  })

  test('a log sent before an error that keeps status 200 still reaches the client', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddPrompt({ name: 'broken' }, async (_name: string, _args: any, context: any) => {
        context.log('error', 'upstream unavailable')
        throw new Error('boom')
      })
    })
    const body = modernBody('prompts/get', { params: { name: 'broken' } }) as any
    body.params._meta[META_LOG_LEVEL] = 'debug'
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: modernHeaders('prompts/get', { params: { name: 'broken' } }),
      payload: body
    })
    t.assert.strictEqual(response.statusCode, 200)
    t.assert.match(response.body, /upstream unavailable/)
    t.assert.match(response.body, /"code":-32603/)
  })

  test('a legacy SSE GET whose setup fails is answered instead of hanging', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      enableSSE: true,
      resolveAuthorizationContext: (request: any) => ({ userId: request.user.id })
    })
    const response = await Promise.race([
      app.inject({ method: 'GET', url: '/mcp', headers: { accept: 'text/event-stream' } }),
      new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 2000).unref())
    ])
    t.assert.strictEqual(response?.statusCode, 500)
  })

  test('a listen on an already-expired token is refused', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      capabilities: { tools: { listChanged: true } },
      resolveAuthorizationContext: () => ({ userId: 'alice', expiresAt: new Date(Date.now() - 1000) })
    })
    const response = await call(app, 'subscriptions/listen', { params: { notifications: { toolsListChanged: true } } })
    t.assert.strictEqual(response.statusCode, 401)
    // This server runs no OAuth of its own, so it has no challenge to offer.
    t.assert.strictEqual(response.headers['www-authenticate'], undefined)
  })

  test('an expiresAt that is not a Date does not break an accepted listen', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpSetResourceSubscribeHandler(async () => ({}))
    }, {
      capabilities: { resources: { subscribe: true } },
      resolveAuthorizationContext: () => ({ userId: 'alice', expiresAt: Date.now() + 60_000 as any })
    })
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', { params: { notifications: { resourceSubscriptions: ['file:///a'] } } }),
      payloadAsStream: true
    })
    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.headers['content-type'], 'text/event-stream')
    response.stream().destroy()
  })

  test('a requestedSchema with a non-finite number is the handler\'s error', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async () => {
        throw new InputRequired({
          inputRequests: { n: elicitForm('How many?', { type: 'object', properties: { n: { type: 'number', maximum: Infinity } } }) }
        })
      })
    })
    const response = await call(app, 'tools/call', { params: { name: 'ask', arguments: {} }, capabilities: { elicitation: { form: {} } } })
    const json = response.json()
    t.assert.strictEqual(json.result?.resultType, undefined, JSON.stringify(json))
    t.assert.ok(json.error ?? json.result?.isError, JSON.stringify(json))
  })
})
