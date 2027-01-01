import { test, describe } from 'node:test'
import type { TestContext } from 'node:test'
import { once } from 'node:events'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import mcpPlugin from '../src/index.ts'
import { MemoryTaskStore } from '../src/stores/memory-task-store.ts'
import { drainTasks, reserveTask } from '../src/task-registry.ts'
import { buildServer, call, modernBody, modernHeaders, until } from './modern-test-utils.ts'

const legacyPing = { method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 7, method: 'ping' } } as const

describe('preSerialization hooks and response schemas on /mcp', () => {
  for (const era of ['modern', 'legacy']) {
    const send = (app: any) => era === 'modern' ? call(app, 'tools/list', { id: 7 }) : app.inject(legacyPing)

    test(`a payload a hook returns is sent (${era})`, async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      app.addHook('preSerialization', async (_request, _reply, payload) => ({ ...(payload as object), added: true }))
      await app.register(mcpPlugin, {})
      const response = await send(app)
      t.assert.strictEqual(response.statusCode, 200)
      t.assert.strictEqual(response.json().id, 7)
      t.assert.strictEqual(response.json().added, true)
    })

    test(`a payload a hook changes in place is sent (${era})`, async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      app.addHook('preSerialization', async (_request, _reply, payload) => {
        (payload as any).added = true
        return payload
      })
      await app.register(mcpPlugin, {})
      t.assert.strictEqual((await send(app)).json().added, true)
    })

    test(`a response schema is applied (${era})`, async (t: TestContext) => {
      const app = await buildServer(t, undefined, {
        transformRouteSchema: (schema: object, { routeId }: { routeId: string }) => routeId === 'mcp.post'
          ? { ...schema, response: { 200: { type: 'object', properties: { id: { type: 'number' } } } } }
          : schema
      })
      t.assert.deepStrictEqual((await send(app)).json(), { id: 7 })
    })
  }
})

describe('task drain at shutdown', () => {
  test('refuses the first task of an instance once draining has begun', async (t: TestContext) => {
    const store = new MemoryTaskStore()
    await drainTasks(store, 10)
    const reservation = reserveTask(store, 'late', undefined, {})
    t.assert.strictEqual(reservation.ok, false)
  })

  test('does not wait for a store that never answers', { timeout: 10_000 }, async (t: TestContext) => {
    const store = new MemoryTaskStore()
    const asked: string[] = []
    store.updateStatus = async (taskId) => {
      asked.push(taskId)
      return await new Promise(() => {})
    }
    for (const id of ['a', 'b', 'c']) reserveTask(store, id, undefined, {})
    // Keeps the loop alive: the drain's own timers are unref'd.
    const alive = setInterval(() => {}, 1000)
    t.after(() => clearInterval(alive))
    const started = Date.now()
    await drainTasks(store, 10)
    t.assert.ok(Date.now() - started < 4000, `drain took ${Date.now() - started}ms`)
    t.assert.deepStrictEqual(asked, ['a', 'b', 'c'])
  })

  test('one task that cannot be recorded does not stop the others', { timeout: 10_000 }, async (t: TestContext) => {
    const store = new MemoryTaskStore()
    const recorded: string[] = []
    store.updateStatus = async (taskId) => {
      if (taskId === 'a') throw new Error('store unreachable')
      recorded.push(taskId)
      return null
    }
    for (const id of ['a', 'b']) reserveTask(store, id, undefined, {})
    const alive = setInterval(() => {}, 1000)
    t.after(() => clearInterval(alive))
    await drainTasks(store, 10)
    t.assert.deepStrictEqual(recorded, ['b'])
  })
})

test('a client that leaves during authorization does not keep its subscription slot', { timeout: 15_000 }, async (t: TestContext) => {
  let authorizing = false
  let finishAuthorizing = () => {}
  const gate = new Promise<void>(resolve => { finishAuthorizing = resolve })
  let first = true
  const app = await buildServer(t, (app) => {
    app.mcpAddResource({ uri: 'file:///a', name: 'a' } as any, async () => ({ contents: [] }))
    app.mcpSetResourceSubscribeHandler(async (_params: any, context: any) => {
      // Waits for its signal, as a slow access check would.
      await once(context.signal, 'abort')
      return {}
    })
  }, {
    capabilities: { resources: { subscribe: true } },
    subscriptionMaxStreams: 1,
    resolveAuthorizationContext: async () => {
      if (first) {
        first = false
        authorizing = true
        await gate
      }
      return { userId: 'alice' }
    }
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address() as AddressInfo

  const params = { notifications: { resourceSubscriptions: ['file:///a'] } }
  const body = JSON.stringify(modernBody('subscriptions/listen', { params }))
  const headers = { ...modernHeaders('subscriptions/listen', { params }), host: 'localhost', 'content-length': String(Buffer.byteLength(body)) }
  const closed = once(app.server, 'connection').then(async ([socket]) => await once(socket, 'close'))
  const client = connect(port, '127.0.0.1')
  client.write(`POST /mcp HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body}`)
  await until(() => authorizing)
  t.assert.ok(authorizing)
  client.destroy()
  await closed
  finishAuthorizing()
  await delay(100)

  // The only slot is free again, so this stream opens.
  const response = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: modernHeaders('subscriptions/listen', { params: { notifications: { toolsListChanged: true } } }),
    payload: modernBody('subscriptions/listen', { params: { notifications: { toolsListChanged: true } } }),
    payloadAsStream: true
  })
  t.assert.strictEqual(response.statusCode, 200)
  response.stream().destroy()
})
