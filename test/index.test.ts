import { test, describe } from 'node:test'
import type { TestContext } from 'node:test'
import Fastify from 'fastify'
import mcpPlugin from '../src/index.ts'
import type {
  JSONRPCRequest,
  JSONRPCResultResponse,
  JSONRPCError,
  JSONRPCNotification,
  InitializeResult,
  ListToolsResult,
  ListResourcesResult,
  ListPromptsResult
} from '../src/schema.ts'
import {
  once
} from 'node:events'
import {
  JSONRPC_VERSION,
  LATEST_LEGACY_PROTOCOL_VERSION,
  METHOD_NOT_FOUND,
  INVALID_PARAMS,
  RESOURCE_NOT_FOUND,
  INVALID_REQUEST
} from '../src/schema.ts'

describe('MCP Fastify Plugin', () => {
  test('should register plugin successfully', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())

    await app.register(mcpPlugin)
    await app.ready()

    t.assert.ok(app.hasPlugin('@platformatic/mcp'))
  })

  test('should register plugin with custom options', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())

    await app.register(mcpPlugin, {
      serverInfo: { name: 'test-server', version: '2.0.0' },
      capabilities: { tools: { listChanged: true } },
      instructions: 'Test instructions'
    })
    await app.ready()

    t.assert.ok(app.hasPlugin('@platformatic/mcp'))
  })

  describe('MCP Protocol Handlers', () => {
    test('rejects a JSON-RPC batch with -32600 rather than a 500', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      // Batching was removed in 2025-06-18; an array body must be refused
      // gracefully as a protocol error, not surface as an opaque HTTP 500.
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: [
          { jsonrpc: JSONRPC_VERSION, id: 1, method: 'ping', params: {} },
          { jsonrpc: JSONRPC_VERSION, id: 2, method: 'ping', params: {} }
        ]
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as { error: { code: number }, id: unknown }
      t.assert.strictEqual(body.error.code, -32600)
      t.assert.strictEqual(body.id, null)
    })

    test('rejects a numeric id above 2^53 instead of answering with a different id', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      // JSON.parse turns 9007199254740993 into 9007199254740992; the response
      // must not carry an id the client never sent
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { 'content-type': 'application/json' },
        payload: '{"jsonrpc":"2.0","id":9007199254740993,"method":"tools/list"}'
      })

      t.assert.strictEqual(response.statusCode, 400)
      const body = response.json() as JSONRPCError
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.id, null)
      t.assert.strictEqual(body.error.code, -32600)
    })

    test('rejects a fractional numeric id with -32600', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      // basic.md: requests MUST include a string or integer ID
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: { jsonrpc: JSONRPC_VERSION, id: 1.5, method: 'ping' }
      })

      t.assert.strictEqual(response.statusCode, 400)
      const body = response.json() as JSONRPCError
      t.assert.strictEqual(body.id, null)
      t.assert.strictEqual(body.error.code, -32600)
    })

    test('rejects request ids that are not a string or an integer (#318)', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      // basic.md: requests MUST include a string or integer ID, and the ID
      // MUST NOT be null. Such ids must not be processed and echoed back.
      for (const id of [null, true, false, { a: 1 }, [1], 1.5]) {
        const response = await app.inject({
          method: 'POST',
          url: '/mcp',
          payload: { jsonrpc: JSONRPC_VERSION, id, method: 'ping' }
        })

        t.assert.strictEqual(response.statusCode, 400, `id ${JSON.stringify(id)}`)
        const body = response.json()
        t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
        t.assert.strictEqual(body.id, null)
        t.assert.strictEqual(body.error.code, INVALID_REQUEST)
        t.assert.strictEqual(body.result, undefined)
      }
    })

    test('still handles a message without an id as a notification', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: { jsonrpc: JSONRPC_VERSION, method: 'notifications/initialized' }
      })

      t.assert.strictEqual(response.statusCode, 202)
    })

    test('still accepts a client error response with a null id', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      // JSON-RPC 2.0 §5: an error response carries a null id when the request
      // id could not be determined
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: { jsonrpc: JSONRPC_VERSION, id: null, error: { code: -32700, message: 'Parse error' } }
      })

      t.assert.strictEqual(response.statusCode, 202)
    })

    test('accepts string and integer request ids', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      for (const id of [0, 1, -1, 'abc', '']) {
        const response = await app.inject({
          method: 'POST',
          url: '/mcp',
          payload: { jsonrpc: JSONRPC_VERSION, id, method: 'ping' }
        })

        t.assert.strictEqual(response.statusCode, 200)
        t.assert.strictEqual(response.json().id, id)
      }
    })

    test('accepts the largest safe integer id and large string ids', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      for (const id of [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, '9007199254740993']) {
        const response = await app.inject({
          method: 'POST',
          url: '/mcp',
          payload: { jsonrpc: JSONRPC_VERSION, id, method: 'ping' }
        })

        t.assert.strictEqual(response.statusCode, 200)
        t.assert.strictEqual(response.json().id, id)
      }
    })

    test('should handle initialize request', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin, {
        serverInfo: { name: 'test-server', version: '1.0.0' },
        instructions: 'Test server for MCP'
      })
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_LEGACY_PROTOCOL_VERSION,
          capabilities: { roots: {} },
          clientInfo: { name: 'test-client', version: '1.0.0' }
        }
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCResultResponse
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.id, 1)

      const result = body.result as InitializeResult
      t.assert.strictEqual(result.protocolVersion, LATEST_LEGACY_PROTOCOL_VERSION)
      t.assert.strictEqual(result.serverInfo.name, 'test-server')
      t.assert.strictEqual(result.serverInfo.version, '1.0.0')
      t.assert.strictEqual(result.instructions, 'Test server for MCP')
      t.assert.ok(result.capabilities)
    })

    test('should handle ping request', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 2,
        method: 'ping'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCResultResponse
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.id, 2)
      t.assert.deepStrictEqual(body.result, {})
    })

    test('should handle tools/list request', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 3,
        method: 'tools/list'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCResultResponse
      const result = body.result as ListToolsResult
      t.assert.ok(Array.isArray(result.tools))
      t.assert.strictEqual(result.tools.length, 0)
    })

    test('should handle resources/list request', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 4,
        method: 'resources/list'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCResultResponse
      const result = body.result as ListResourcesResult
      t.assert.ok(Array.isArray(result.resources))
      t.assert.strictEqual(result.resources.length, 0)
    })

    test('should handle prompts/list request', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 5,
        method: 'prompts/list'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCResultResponse
      const result = body.result as ListPromptsResult
      t.assert.ok(Array.isArray(result.prompts))
      t.assert.strictEqual(result.prompts.length, 0)
    })

    test('should handle tools/call request for non-existent tool', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 6,
        method: 'tools/call',
        params: { name: 'test-tool', arguments: { arg1: 'value1' } }
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCError
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.id, 6)
      // tools.md, Error Handling: unknown tools are an Invalid params protocol error
      t.assert.strictEqual(body.error.code, INVALID_PARAMS)
      t.assert.ok(body.error.message.includes('test-tool'))
    })

    test('should handle resources/read request for non-existent resource', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 7,
        method: 'resources/read',
        params: { uri: 'file://test.txt' }
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCError
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.id, 7)
      // resources.md, Error Handling: "Resource not found: -32002"
      t.assert.strictEqual(body.error.code, RESOURCE_NOT_FOUND)
      t.assert.ok(body.error.message.includes('file://test.txt'))
      t.assert.deepStrictEqual(body.error.data, { uri: 'file://test.txt' })
    })

    test('should handle prompts/get request for non-existent prompt', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 8,
        method: 'prompts/get',
        params: { name: 'test-prompt' }
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCError
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.id, 8)
      // prompts.md, Error Handling: "Invalid prompt name: -32602 (Invalid params)"
      t.assert.strictEqual(body.error.code, INVALID_PARAMS)
      t.assert.ok(body.error.message.includes('test-prompt'))
    })

    test('should return method not found for unknown method', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 9,
        method: 'unknown/method'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      t.assert.strictEqual(response.statusCode, 200)
      const body = response.json() as JSONRPCError
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.id, 9)
      t.assert.strictEqual(body.error.code, METHOD_NOT_FOUND)
      t.assert.ok(body.error.message.includes('unknown/method'))
    })

    test('should handle notifications without response', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const notification: JSONRPCNotification = {
        jsonrpc: JSONRPC_VERSION,
        method: 'notifications/initialized'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: notification
      })

      t.assert.strictEqual(response.statusCode, 202)
    })

    test('should handle cancelled notification', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const notification: JSONRPCNotification = {
        jsonrpc: JSONRPC_VERSION,
        method: 'notifications/cancelled',
        params: { requestId: 123, reason: 'User cancelled' }
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: notification
      })

      t.assert.strictEqual(response.statusCode, 202)
    })

    test('should handle invalid JSON-RPC message', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      const invalidMessage = { invalid: 'message' }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: invalidMessage
      })

      t.assert.strictEqual(response.statusCode, 400)
      const body = response.json() as JSONRPCError
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.error.code, INVALID_REQUEST)
    })
  })

  describe('SSE Support', () => {
    test('should handle GET request with SSE support', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin, { enableSSE: true })
      await app.ready()

      // First create a session with POST
      const initRequest: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' }
        }
      }

      const initResponse = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: initRequest
      })

      t.assert.strictEqual(initResponse.statusCode, 200)
      const sessionId = initResponse.headers['mcp-session-id'] as string
      t.assert.ok(sessionId)

      // Now establish SSE connection with GET
      const response = await app.inject({
        method: 'GET',
        url: '/mcp',
        payloadAsStream: true,
        headers: {
          accept: 'text/event-stream',
          'mcp-session-id': sessionId
        }
      })

      const stream = response.stream()
      stream.setEncoding('utf8')

      const [payload] = await once(stream, 'data')

      t.assert.strictEqual(response.statusCode, 200)
      t.assert.strictEqual(response.headers['content-type'], 'text/event-stream')
      t.assert.ok(payload.includes('heartbeat'))

      stream.destroy()
    })

    test('should return 405 for GET request when SSE is disabled', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin, { enableSSE: false })
      await app.ready()

      const response = await app.inject({
        method: 'GET',
        url: '/mcp',
        headers: {
          accept: 'text/event-stream'
        }
      })

      t.assert.strictEqual(response.statusCode, 405)
      t.assert.strictEqual(response.headers.allow, 'POST, DELETE')
    })

    test('should return 405 for GET request without SSE support', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin, { enableSSE: true })
      await app.ready()

      const response = await app.inject({
        method: 'GET',
        url: '/mcp',
        headers: {
          accept: 'application/json'
        }
      })

      t.assert.strictEqual(response.statusCode, 405)
      t.assert.strictEqual(response.headers.allow, 'GET, POST, DELETE')
    })

    test('should handle regular JSON response when SSE not requested', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin, { enableSSE: true })
      await app.ready()

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'ping'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request,
        headers: {
          accept: 'application/json'
        }
      })

      t.assert.strictEqual(response.statusCode, 200)
      t.assert.strictEqual(response.headers['content-type'], 'application/json; charset=utf-8')
      const body = response.json() as JSONRPCResultResponse
      t.assert.strictEqual(body.jsonrpc, JSONRPC_VERSION)
      t.assert.strictEqual(body.id, 1)
    })

    test('should provide session management through interfaces', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin, { enableSSE: true })
      await app.ready()

      // Session management is now internal, verify SSE endpoints exist
      t.assert.ok(typeof app.mcpBroadcastNotification === 'function')
      t.assert.ok(typeof app.mcpSendToSession === 'function')
    })

    test('should provide notification broadcasting decorators', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin, { enableSSE: true })
      await app.ready()

      t.assert.ok(typeof app.mcpBroadcastNotification === 'function')
      t.assert.ok(typeof app.mcpSendToSession === 'function')

      // Test that they don't throw when called with no sessions
      await app.mcpBroadcastNotification({
        jsonrpc: JSONRPC_VERSION,
        method: 'notifications/message',
        params: { text: 'test' }
      })

      const result = await app.mcpSendToSession('nonexistent', {
        jsonrpc: JSONRPC_VERSION,
        method: 'notifications/message',
        params: { text: 'test' }
      })
      t.assert.strictEqual(result, false)
    })
  })

  describe('Plugin Decorators', () => {
    test('should provide mcpAddTool decorator', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      t.assert.ok(typeof app.mcpAddTool === 'function')

      const tool = {
        name: 'test-tool',
        description: 'A test tool',
        inputSchema: { type: 'object', properties: {} }
      }

      app.mcpAddTool(tool)

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'tools/list'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      const body = response.json() as JSONRPCResultResponse
      const result = body.result as ListToolsResult
      t.assert.strictEqual(result.tools.length, 1)
      t.assert.strictEqual(result.tools[0].name, 'test-tool')
    })

    test('should provide mcpAddResource decorator', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      t.assert.ok(typeof app.mcpAddResource === 'function')

      const resource = {
        uri: 'file://test.txt',
        name: 'Test Resource',
        description: 'A test resource'
      }

      app.mcpAddResource(resource)

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'resources/list'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      const body = response.json() as JSONRPCResultResponse
      const result = body.result as ListResourcesResult
      t.assert.strictEqual(result.resources.length, 1)
      t.assert.strictEqual(result.resources[0].name, 'Test Resource')
    })

    test('should provide mcpAddPrompt decorator', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      t.assert.ok(typeof app.mcpAddPrompt === 'function')

      const prompt = {
        name: 'test-prompt',
        description: 'A test prompt'
      }

      app.mcpAddPrompt(prompt)

      const request: JSONRPCRequest = {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'prompts/list'
      }

      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: request
      })

      const body = response.json() as JSONRPCResultResponse
      const result = body.result as ListPromptsResult
      t.assert.strictEqual(result.prompts.length, 1)
      t.assert.strictEqual(result.prompts[0].name, 'test-prompt')
    })

    test('should provide mcpHasTool and mcpListToolNames decorators', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      t.assert.ok(typeof app.mcpHasTool === 'function')
      t.assert.ok(typeof app.mcpListToolNames === 'function')
    })

    test('mcpHasTool should report registered and unknown tools', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      app.mcpAddTool({
        name: 'search',
        description: 'Search tool',
        inputSchema: { type: 'object', properties: {} }
      })

      t.assert.strictEqual(app.mcpHasTool('search'), true)
      t.assert.strictEqual(app.mcpHasTool('unknown'), false)
    })

    test('mcpListToolNames should return all names in registration order', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      app.mcpAddTool({ name: 'search', description: 'Search', inputSchema: { type: 'object', properties: {} } })
      app.mcpAddTool({ name: 'summarize', description: 'Summarize', inputSchema: { type: 'object', properties: {} } })
      app.mcpAddTool({ name: 'translate', description: 'Translate', inputSchema: { type: 'object', properties: {} } })

      t.assert.deepStrictEqual(app.mcpListToolNames(), ['search', 'summarize', 'translate'])
    })

    test('mcpListToolNames should reflect tools added after an earlier call', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin)
      await app.ready()

      app.mcpAddTool({ name: 'search', description: 'Search', inputSchema: { type: 'object', properties: {} } })
      t.assert.deepStrictEqual(app.mcpListToolNames(), ['search'])

      app.mcpAddTool({ name: 'summarize', description: 'Summarize', inputSchema: { type: 'object', properties: {} } })
      t.assert.deepStrictEqual(app.mcpListToolNames(), ['search', 'summarize'])
    })

    test('tool registry introspection should not invoke handlers or canAccessTool', async (t: TestContext) => {
      let handlerCallCount = 0
      let canAccessCallCount = 0

      const app = Fastify()
      t.after(() => app.close())

      await app.register(mcpPlugin, {
        canAccessTool: async () => {
          canAccessCallCount++
          return false
        }
      })
      await app.ready()

      app.mcpAddTool({
        name: 'denied-tool',
        description: 'Denied tool',
        inputSchema: { type: 'object', properties: {} }
      }, async () => {
        handlerCallCount++
        return { content: [{ type: 'text', text: 'ok' }] }
      })

      t.assert.strictEqual(app.mcpHasTool('denied-tool'), true)
      t.assert.deepStrictEqual(app.mcpListToolNames(), ['denied-tool'])
      t.assert.strictEqual(handlerCallCount, 0)
      t.assert.strictEqual(canAccessCallCount, 0)
    })
  })

  describe('Top-Level Exports', () => {
    test('should export stdio transport functions', async (t: TestContext) => {
      const { runStdioServer, createStdioTransport, StdioTransport } = await import('../src/index.ts')

      t.assert.ok(typeof runStdioServer === 'function', 'runStdioServer should be exported as a function')
      t.assert.ok(typeof createStdioTransport === 'function', 'createStdioTransport should be exported as a function')
      t.assert.ok(typeof StdioTransport === 'function', 'StdioTransport should be exported as a class/function')
    })

    test('should export plugin types', async (t: TestContext) => {
      // Test that TypeScript types are properly exported by importing them
      const module = await import('../src/index.ts')

      // We can't test types directly at runtime, but we can verify the module exports exist
      t.assert.ok(module.default, 'Default export (mcpPlugin) should exist')
      t.assert.ok(typeof module.default === 'function', 'Default export should be a function')
    })

    test('should export MCP protocol types', async (t: TestContext) => {
      // Test that we can import types from the main module
      const module = await import('../src/index.ts')

      // Verify that the main plugin export exists and is functional
      t.assert.ok(module.default, 'Default export should exist')
      t.assert.ok(typeof module.default === 'function', 'Default export should be a function')

      // Verify stdio exports are available
      t.assert.ok(module.runStdioServer, 'runStdioServer should be exported')
      t.assert.ok(module.createStdioTransport, 'createStdioTransport should be exported')
      t.assert.ok(module.StdioTransport, 'StdioTransport should be exported')
    })

    test('should allow importing with unified syntax', async (t: TestContext) => {
      // Test the new unified import syntax that was added in the refactor
      const { default: mcpPlugin, runStdioServer, createStdioTransport, StdioTransport } = await import('../src/index.ts')

      t.assert.ok(typeof mcpPlugin === 'function', 'Default export should be a function')
      t.assert.ok(typeof runStdioServer === 'function', 'runStdioServer should be exported')
      t.assert.ok(typeof createStdioTransport === 'function', 'createStdioTransport should be exported')
      t.assert.ok(typeof StdioTransport === 'function', 'StdioTransport should be exported')
    })

    test('should export mcpPlugin as a named export', async (t: TestContext) => {
      // Test that mcpPlugin is available as a named export in addition to default export
      const { mcpPlugin, default: defaultExport } = await import('../src/index.ts')

      t.assert.ok(typeof mcpPlugin === 'function', 'mcpPlugin should be exported as a named function')
      t.assert.ok(typeof defaultExport === 'function', 'Default export should be a function')
      t.assert.strictEqual(mcpPlugin, defaultExport, 'Named export should be the same as default export')
    })
  })
})
