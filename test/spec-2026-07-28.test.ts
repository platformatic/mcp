import { test, describe } from 'node:test'
import type { TestContext } from 'node:test'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { Type } from '@sinclair/typebox'
import mcpPlugin from '../src/index.ts'
import { MemoryTaskStore } from '../src/stores/memory-task-store.ts'
import { JSONRPC_VERSION, LATEST_PROTOCOL_VERSION, LATEST_LEGACY_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, METHOD_NOT_FOUND, INVALID_PARAMS, HEADER_MISMATCH, MISSING_REQUIRED_CLIENT_CAPABILITY, UNSUPPORTED_PROTOCOL_VERSION, INVALID_REQUEST, INTERNAL_ERROR } from '../src/schema.ts'
import { META_PROTOCOL_VERSION, META_SERVER_INFO, TASKS_EXTENSION } from '../src/schema-2026.ts'
import { InputRequired, elicitForm, elicitUrl, requestSampling } from '../src/modern/input-required.ts'
import { TASK_INPUT_TOPIC } from '../src/modern/task-inputs.ts'
import { MemoryMessageBroker } from '../src/brokers/memory-message-broker.ts'
import type { ClientCapabilities } from '../src/schema-2026.ts'
import { modernBody, modernHeaders, call, buildServer } from './modern-test-utils.ts'

describe('2026-07-28: versioning and discovery', () => {
  test('2026-07-28 is the latest revision and is supported', (t: TestContext) => {
    t.assert.strictEqual(LATEST_PROTOCOL_VERSION, '2026-07-28')
    t.assert.ok((SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes('2026-07-28'))
    // Dual-era: the handshake revisions are still served.
    t.assert.ok((SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes('2025-11-25'))
  })

  test('server/discover reports versions, capabilities and identity', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await call(app, 'server/discover')
    t.assert.strictEqual(response.statusCode, 200)

    const result = response.json().result
    t.assert.strictEqual(result.resultType, 'complete')
    t.assert.deepStrictEqual(result.supportedVersions, [...SUPPORTED_PROTOCOL_VERSIONS])
    t.assert.deepStrictEqual(result.capabilities.tools, {})
    t.assert.strictEqual(result.instructions, 'Be helpful.')
    t.assert.deepStrictEqual(result._meta[META_SERVER_INFO], { name: 'test-server', version: '9.9.9' })
  })

  test('server/discover carries caching hints', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      caching: { discover: { ttlMs: 3600000, cacheScope: 'public' } }
    })

    const result = (await call(app, 'server/discover')).json().result
    t.assert.strictEqual(result.ttlMs, 3600000)
    t.assert.strictEqual(result.cacheScope, 'public')
  })

  test('caching defaults to immediately stale and never shared', async (t: TestContext) => {
    const app = await buildServer(t)

    const result = (await call(app, 'tools/list')).json().result
    t.assert.strictEqual(result.ttlMs, 0)
    t.assert.strictEqual(result.cacheScope, 'private')
  })

  test('a legacy revision named in _meta is refused on the modern path', async (t: TestContext) => {
    const app = await buildServer(t)

    // 2024-11-05 has no notion of resultType or caching hints, so serving it a
    // modern envelope would be worse than refusing.
    const response = await call(app, 'tools/list', { protocolVersion: '2024-11-05' })

    t.assert.strictEqual(response.statusCode, 400)
    const error = response.json().error
    t.assert.strictEqual(error.code, UNSUPPORTED_PROTOCOL_VERSION)
    // The client is still told everything we speak, so it can drop back.
    t.assert.deepStrictEqual(error.data.supported, [...SUPPORTED_PROTOCOL_VERSIONS])
  })

  test('an unsupported version is rejected with 400 and the supported list', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await call(app, 'server/discover', { protocolVersion: '1999-01-01' })

    t.assert.strictEqual(response.statusCode, 400)
    const error = response.json().error
    t.assert.strictEqual(error.code, UNSUPPORTED_PROTOCOL_VERSION)
    t.assert.strictEqual(error.data.requested, '1999-01-01')
    t.assert.deepStrictEqual(error.data.supported, [...SUPPORTED_PROTOCOL_VERSIONS])
  })
})

describe('2026-07-28: per-request metadata', () => {
  test('a modern version header with no _meta is invalid params, not a legacy request', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
        'mcp-method': 'tools/list'
      },
      payload: { jsonrpc: JSONRPC_VERSION, id: 1, method: 'tools/list', params: {} }
    })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, INVALID_PARAMS)
  })

  test('modern headers cannot be used to smuggle a body past header validation', async (t: TestContext) => {
    const called: string[] = []
    const app = await buildServer(t, (app) => {
      for (const name of ['safe_tool', 'dangerous_tool']) {
        app.mcpAddTool({ name, inputSchema: Type.Object({}) }, async () => {
          called.push(name)
          return { content: [{ type: 'text', text: name }] }
        })
      }
    })

    // A gateway routing on Mcp-Name sees `safe_tool`. Dropping `_meta` used to
    // divert this to the legacy path, where no header validation happens, and
    // `dangerous_tool` ran anyway.
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
        'mcp-method': 'tools/call',
        'mcp-name': 'safe_tool'
      },
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'tools/call',
        params: { name: 'dangerous_tool', arguments: {} }
      }
    })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.deepStrictEqual(called, [])
  })

  test('a legacy request without a modern header still takes the legacy path', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: { jsonrpc: JSONRPC_VERSION, id: 1, method: 'tools/list', params: {} }
    })

    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.json().result.resultType, undefined)
  })

  test('_meta without clientCapabilities is rejected', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
        'mcp-method': 'tools/list'
      },
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'tools/list',
        params: { _meta: { [META_PROTOCOL_VERSION]: LATEST_PROTOCOL_VERSION } }
      }
    })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, INVALID_PARAMS)
  })

  test('every result identifies the server', async (t: TestContext) => {
    const app = await buildServer(t)

    const result = (await call(app, 'tools/list')).json().result
    t.assert.deepStrictEqual(result._meta[META_SERVER_INFO], { name: 'test-server', version: '9.9.9' })
  })
})

describe('2026-07-28: header validation', () => {
  test('a missing MCP-Protocol-Version header is a header mismatch', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await call(app, 'tools/list', {
      headers: { 'mcp-protocol-version': undefined }
    })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
  })

  test('a version header disagreeing with the body is a header mismatch', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await call(app, 'tools/list', {
      headers: { 'mcp-protocol-version': '2025-11-25' }
    })

    t.assert.strictEqual(response.statusCode, 400)
    const error = response.json().error
    t.assert.strictEqual(error.code, HEADER_MISMATCH)
    t.assert.match(error.message, /MCP-Protocol-Version/)
  })

  test('a missing Mcp-Method header is a header mismatch', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await call(app, 'tools/list', { headers: { 'mcp-method': undefined } })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
  })

  test('an Mcp-Method header disagreeing with the body is a header mismatch', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await call(app, 'tools/list', { headers: { 'mcp-method': 'tools/call' } })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.match(response.json().error.message, /Mcp-Method/)
  })

  test('Mcp-Name must match the tool being called', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'greet', inputSchema: Type.Object({}) }, async () => ({
        content: [{ type: 'text', text: 'hi' }]
      }))
    })

    const response = await call(app, 'tools/call', {
      params: { name: 'greet', arguments: {} },
      headers: { 'mcp-name': 'other' }
    })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.match(response.json().error.message, /Mcp-Name/)
  })

  test('Mcp-Name is required even when the body omits the name', async (t: TestContext) => {
    const app = await buildServer(t)

    // A body with no `name` is malformed, but that does not excuse the missing
    // header — a gateway routing on Mcp-Name must always have one to route on.
    const response = await call(app, 'tools/call', { params: { arguments: {} } })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
  })

  test('a Base64-encoded Mcp-Name is decoded before comparison', async (t: TestContext) => {
    const uri = 'file:///tmp/héllo.txt'
    const app = await buildServer(t, (app) => {
      app.mcpAddResource({ uriPattern: uri }, async () => ({
        contents: [{ uri, text: 'ok', mimeType: 'text/plain' }]
      }))
    })

    // The helper encodes automatically; assert it really did use the sentinel.
    const headers = modernHeaders('resources/read', { params: { uri } })
    t.assert.ok(headers['mcp-name'].startsWith('=?base64?'))

    const response = await call(app, 'resources/read', { params: { uri } })
    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.json().result.contents[0].text, 'ok')
  })

  test('malformed UTF-8 in an encoded parameter header is rejected', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'utf8-tool',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string', 'x-mcp-header': 'Value' } }
        }
      }, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
    })

    const response = await call(app, 'tools/call', {
      params: { name: 'utf8-tool', arguments: { value: '\uFFFD' } },
      headers: { 'mcp-param-value': '=?base64?/w==?=' }
    })
    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
  })

  test('unsafe integer parameter headers are rejected without rounding collisions', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'tenant-tool',
        inputSchema: {
          type: 'object',
          properties: {
            tenant: { type: 'integer', 'x-mcp-header': 'Tenant' }
          }
        }
      }, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
    })

    const response = await call(app, 'tools/call', {
      params: { name: 'tenant-tool', arguments: { tenant: Number('9007199254740993') } },
      headers: { 'mcp-param-tenant': '9007199254740993' }
    })

    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, HEADER_MISMATCH)
  })

  test('a tool with an unreachable x-mcp-header annotation is refused at registration', async (t: TestContext) => {
    // The annotation makes the definition invalid, and 2026-07-28 clients
    // would never see the tool: registration says so instead of hiding it.
    await t.assert.rejects(buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'invalid-header-tool',
        inputSchema: {
          type: 'object',
          allOf: [{ type: 'string', 'x-mcp-header': 'Tenant' }]
        }
      }, async () => ({ content: [{ type: 'text', text: 'must not run' }] }))
    }), /Invalid tool schema for 'invalid-header-tool': x-mcp-header at 'allOf.0' is not statically reachable/)
  })

  test('a tool parameter marked x-mcp-header must be mirrored and must match', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'query',
        inputSchema: {
          type: 'object',
          properties: {
            region: { type: 'string', 'x-mcp-header': 'Region' },
            sql: { type: 'string' }
          }
        }
      }, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
    })

    const params = { name: 'query', arguments: { region: 'us-west1', sql: 'SELECT 1' } }

    const missing = await call(app, 'tools/call', { params })
    t.assert.strictEqual(missing.statusCode, 400)
    t.assert.strictEqual(missing.json().error.code, HEADER_MISMATCH)

    const mismatched = await call(app, 'tools/call', {
      params,
      headers: { 'mcp-param-region': 'eu-west1' }
    })
    t.assert.strictEqual(mismatched.json().error.code, HEADER_MISMATCH)

    const good = await call(app, 'tools/call', {
      params,
      headers: { 'mcp-param-region': 'us-west1' }
    })
    t.assert.strictEqual(good.json().result.content[0].text, 'ran')
  })
})

describe('2026-07-28: removed methods', () => {
  for (const method of ['initialize', 'ping', 'logging/setLevel', 'resources/subscribe', 'tasks/result', 'tasks/list']) {
    test(`${method} is gone`, async (t: TestContext) => {
      const app = await buildServer(t)

      const response = await call(app, method, { params: { uri: 'file:///x' } })
      t.assert.strictEqual(response.statusCode, 404)
      t.assert.strictEqual(response.json().error.code, METHOD_NOT_FOUND)
    })
  }
})

describe('2026-07-28: server features', () => {
  test('tools/list returns a complete, cacheable result', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'greet', description: 'Greets', inputSchema: Type.Object({}) })
    }, { caching: { toolsList: { ttlMs: 300000, cacheScope: 'public' } } })

    const result = (await call(app, 'tools/list')).json().result
    t.assert.strictEqual(result.resultType, 'complete')
    t.assert.strictEqual(result.ttlMs, 300000)
    t.assert.strictEqual(result.cacheScope, 'public')
    t.assert.strictEqual(result.tools[0].name, 'greet')
  })

  test('tools/call runs the tool', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool(
        { name: 'add', inputSchema: Type.Object({ a: Type.Number(), b: Type.Number() }) },
        async (args: any) => ({ content: [{ type: 'text', text: String(args.a + args.b) }] })
      )
    })

    const response = await call(app, 'tools/call', { params: { name: 'add', arguments: { a: 2, b: 3 } } })
    const result = response.json().result
    t.assert.strictEqual(result.resultType, 'complete')
    t.assert.strictEqual(result.content[0].text, '5')
  })

  test('an unknown tool is invalid params, not method not found', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await call(app, 'tools/call', { params: { name: 'nope', arguments: {} } })
    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.json().error.code, INVALID_PARAMS)
  })

  test('an unknown resource is invalid params', async (t: TestContext) => {
    const app = await buildServer(t)

    const response = await call(app, 'resources/read', { params: { uri: 'file:///missing' } })
    // Never -32002, which the handshake revisions use and this one forbids;
    // the URI travels in `data`, as resources.md shows
    t.assert.strictEqual(response.json().error.code, INVALID_PARAMS)
    t.assert.deepStrictEqual(response.json().error.data, { uri: 'file:///missing' })
  })
})

describe('2026-07-28: multi round-trip requests', () => {
  /** A tool that needs a name before it can greet. */
  function registerElicitingTool (app: FastifyInstance, seen: string[]) {
    app.mcpAddTool({ name: 'greet', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
      const answer = context.inputResponses?.who as { content?: { name?: string } } | undefined
      if (!answer) {
        throw new InputRequired({
          inputRequests: {
            who: elicitForm('Who are you?', {
              type: 'object',
              properties: { name: { type: 'string' } },
              required: ['name']
            })
          },
          state: { asked: true }
        })
      }

      seen.push(JSON.stringify(context.requestState))
      return { content: [{ type: 'text', text: `hello ${answer.content?.name}` }] }
    })
  }

  const elicitationCapable: ClientCapabilities = { elicitation: { form: {} } }

  test('a handler needing input returns input_required with sealed state', async (t: TestContext) => {
    const app = await buildServer(t, (app) => registerElicitingTool(app, []))

    const response = await call(app, 'tools/call', {
      params: { name: 'greet', arguments: {} },
      capabilities: elicitationCapable
    })

    t.assert.strictEqual(response.statusCode, 200)
    const result = response.json().result
    t.assert.strictEqual(result.resultType, 'input_required')
    t.assert.strictEqual(result.inputRequests.who.method, 'elicitation/create')
    t.assert.strictEqual(typeof result.requestState, 'string')
  })

  test('retrying with inputResponses and the state completes the call', async (t: TestContext) => {
    const seen: string[] = []
    const app = await buildServer(t, (app) => registerElicitingTool(app, seen))

    const params = { name: 'greet', arguments: {} }
    const first = (await call(app, 'tools/call', { params, capabilities: elicitationCapable })).json().result

    const retry = await call(app, 'tools/call', {
      id: 2,
      capabilities: elicitationCapable,
      params: {
        ...params,
        requestState: first.requestState,
        inputResponses: { who: { action: 'accept', content: { name: 'octocat' } } }
      }
    })

    t.assert.strictEqual(retry.json().result.content[0].text, 'hello octocat')
    // The handler got its own state back, unsealed.
    t.assert.deepStrictEqual(JSON.parse(seen[0]), { asked: true })
  })

  test('a tampered requestState is refused', async (t: TestContext) => {
    const app = await buildServer(t, (app) => registerElicitingTool(app, []))

    const params = { name: 'greet', arguments: {} }
    const first = (await call(app, 'tools/call', { params, capabilities: elicitationCapable })).json().result

    const forged = first.requestState.slice(0, -4) + 'AAAA'
    const retry = await call(app, 'tools/call', {
      id: 2,
      capabilities: elicitationCapable,
      params: { ...params, requestState: forged, inputResponses: {} }
    })

    const error = retry.json().error
    t.assert.strictEqual(error.code, INVALID_PARAMS)
    t.assert.match(error.message, /integrity/)
  })

  test('custom upstream authentication binds state to its resolved principal', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())
    app.addHook('preHandler', async (request) => {
      ;(request as any).upstreamUserId = request.headers['x-auth-user']
    })
    let resolutions = 0
    await app.register(mcpPlugin, {
      requestStateSecret: 'shared-test-secret'.padEnd(32, '-'),
      resolveAuthorizationContext: (request) => {
        resolutions++
        const userId = (request as any).upstreamUserId
        return typeof userId === 'string' ? { userId, tokenType: 'upstream' } : undefined
      }
    })
    registerElicitingTool(app, [])
    await app.ready()

    const params = { name: 'greet', arguments: {} }
    const first = (await call(app, 'tools/call', {
      params,
      capabilities: elicitationCapable,
      headers: { 'x-auth-user': 'user-a' }
    })).json().result

    const rejected = await call(app, 'tools/call', {
      id: 2,
      capabilities: elicitationCapable,
      headers: { 'x-auth-user': 'user-b' },
      params: {
        ...params,
        requestState: first.requestState,
        inputResponses: { who: { action: 'accept', content: { name: 'octocat' } } }
      }
    })

    t.assert.strictEqual(rejected.json().error.code, INVALID_PARAMS)
    t.assert.match(rejected.json().error.message, /different principal/)
    t.assert.strictEqual(resolutions, 2, 'the resolver runs exactly once per request')
  })

  test('state minted for one call cannot be replayed onto another', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      registerElicitingTool(app, [])
      app.mcpAddTool({ name: 'other', inputSchema: Type.Object({}) }, async () => ({
        content: [{ type: 'text', text: 'other' }]
      }))
    })

    const first = (await call(app, 'tools/call', {
      params: { name: 'greet', arguments: {} },
      capabilities: elicitationCapable
    })).json().result

    const replay = await call(app, 'tools/call', {
      id: 2,
      capabilities: elicitationCapable,
      params: { name: 'other', arguments: {}, requestState: first.requestState }
    })

    t.assert.strictEqual(replay.json().error.code, INVALID_PARAMS)
    t.assert.match(replay.json().error.message, /different request/)
  })

  test('URL mode is refused for a client that only declared form elicitation', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'verify', inputSchema: Type.Object({}) }, async () => {
        throw new InputRequired({
          inputRequests: { go: elicitUrl('Verify here', 'https://example.com/verify') }
        })
      })
    })

    const response = await call(app, 'tools/call', {
      params: { name: 'verify', arguments: {} },
      capabilities: { elicitation: { form: {} } }
    })

    t.assert.strictEqual(response.statusCode, 400)
    const error = response.json().error
    t.assert.strictEqual(error.code, MISSING_REQUIRED_CLIENT_CAPABILITY)
    t.assert.deepStrictEqual(error.data.requiredCapabilities, { elicitation: { url: {} } })
  })

  test('URL mode is allowed once the client declares it', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'verify', inputSchema: Type.Object({}) }, async () => {
        throw new InputRequired({
          inputRequests: { go: elicitUrl('Verify here', 'https://example.com/verify') }
        })
      })
    })

    const result = (await call(app, 'tools/call', {
      params: { name: 'verify', arguments: {} },
      capabilities: { elicitation: { form: {}, url: {} } }
    })).json().result

    t.assert.strictEqual(result.resultType, 'input_required')
    t.assert.strictEqual(result.inputRequests.go.params.mode, 'url')
  })

  test('the server never asks for a capability the client did not declare', async (t: TestContext) => {
    const app = await buildServer(t, (app) => registerElicitingTool(app, []))

    // No elicitation capability this time.
    const response = await call(app, 'tools/call', { params: { name: 'greet', arguments: {} } })

    t.assert.strictEqual(response.statusCode, 400)
    const error = response.json().error
    t.assert.strictEqual(error.code, MISSING_REQUIRED_CLIENT_CAPABILITY)
    t.assert.deepStrictEqual(error.data.requiredCapabilities, { elicitation: {} })
  })
})

describe('2026-07-28: input requests and results are validated', () => {
  function askingTool (app: FastifyInstance, inputRequests: Record<string, unknown>, seen: unknown[] = []) {
    app.mcpAddTool({ name: 'ask', inputSchema: Type.Object({}) }, async (_args: any, context: any) => {
      if (!context.requestState) throw new InputRequired({ inputRequests: inputRequests as any, state: { step: 1 } })
      seen.push(context.inputResponses)
      return { content: [{ type: 'text', text: 'done' }] }
    })
  }

  test('form elicitation is refused for a client that declared only URL mode', async (t: TestContext) => {
    const app = await buildServer(t, (app) => askingTool(app, {
      q: elicitForm('Name?', { type: 'object', properties: { name: { type: 'string' } } })
    }))

    const urlOnly = await call(app, 'tools/call', {
      params: { name: 'ask', arguments: {} },
      capabilities: { elicitation: { url: {} } }
    })
    t.assert.strictEqual(urlOnly.json().error.code, MISSING_REQUIRED_CLIENT_CAPABILITY)
    t.assert.deepStrictEqual(urlOnly.json().error.data.requiredCapabilities, { elicitation: { form: {} } })

    // An empty object is the backwards-compatible declaration of form mode.
    const legacyForm = await call(app, 'tools/call', {
      params: { name: 'ask', arguments: {} },
      capabilities: { elicitation: {} }
    })
    t.assert.strictEqual(legacyForm.json().result.resultType, 'input_required')
  })

  test('sampling with tools or context needs the matching sub-capability', async (t: TestContext) => {
    const app = await buildServer(t, (app) => askingTool(app, {
      s: requestSampling({
        messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }],
        maxTokens: 10,
        includeContext: 'thisServer',
        tools: [{ name: 't', inputSchema: { type: 'object' } }]
      } as any)
    }))

    const response = await call(app, 'tools/call', {
      params: { name: 'ask', arguments: {} },
      capabilities: { sampling: {} }
    })
    t.assert.strictEqual(response.json().error.code, MISSING_REQUIRED_CLIENT_CAPABILITY)
    t.assert.deepStrictEqual(response.json().error.data.requiredCapabilities, {
      sampling: { tools: {}, context: {} }
    })
  })

  test('input requests the protocol cannot carry are never forwarded', async (t: TestContext) => {
    for (const inputRequests of [
      { q: { method: 'tools/call', params: { name: 'x' } } },
      { q: elicitUrl('Sign in', 'not a url') }
    ]) {
      const app = await buildServer(t, (app) => askingTool(app, inputRequests))
      const response = await call(app, 'tools/call', {
        params: { name: 'ask', arguments: {} },
        capabilities: { elicitation: { form: {}, url: {} } }
      })
      t.assert.strictEqual(response.json().error.code, INTERNAL_ERROR)
      t.assert.strictEqual(response.json().error.data, undefined)
    }
  })

  test('only answers to keys the server asked for reach the handler', async (t: TestContext) => {
    const seen: unknown[] = []
    const app = await buildServer(t, (app) => askingTool(app, {
      q: elicitForm('Name?', { type: 'object', properties: { name: { type: 'string' } } })
    }, seen))
    const capabilities = { elicitation: { form: {} } }
    const params = { name: 'ask', arguments: {} }

    const first = (await call(app, 'tools/call', { params, capabilities })).json().result
    const retry = await call(app, 'tools/call', {
      id: 2,
      capabilities,
      params: {
        ...params,
        requestState: first.requestState,
        inputResponses: { q: { action: 'accept', content: { name: 'a' } }, unasked: { injected: true } }
      }
    })
    t.assert.strictEqual(retry.json().result.resultType, 'complete')
    t.assert.deepStrictEqual(seen, [{ q: { action: 'accept', content: { name: 'a' } } }])

    // Without sealed state there is nothing the server asked for.
    const app2 = await buildServer(t, (app) => app.mcpAddTool({ name: 'peek', inputSchema: Type.Object({}) },
      async (_args: any, context: any) => ({ content: [{ type: 'text', text: JSON.stringify(context.inputResponses ?? null) }] })))
    const stateless = await call(app2, 'tools/call', {
      params: { name: 'peek', arguments: {}, inputResponses: { forged: { action: 'accept' } } }
    })
    t.assert.strictEqual(stateless.json().result.content[0].text, '{}')
  })

  test('inputResponses that is not an object is invalid params', async (t: TestContext) => {
    const app = await buildServer(t, (app) => askingTool(app, {}))
    for (const inputResponses of ['a string', [1, 2], 42]) {
      const response = await call(app, 'tools/call', {
        params: { name: 'ask', arguments: {}, inputResponses }
      })
      t.assert.strictEqual(response.json().error.code, INVALID_PARAMS, JSON.stringify(inputResponses))
    }
  })

  test('state is bound to the OAuth client, not just the user', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin, {
      resolveAuthorizationContext: (request) => ({
        userId: 'same-user',
        clientId: request.headers['x-client'] as string
      })
    })
    askingTool(app, { q: elicitForm('Name?', { type: 'object', properties: {} }) })
    await app.ready()

    const capabilities = { elicitation: { form: {} } }
    const params = { name: 'ask', arguments: {} }
    const first = (await call(app, 'tools/call', { params, capabilities, headers: { 'x-client': 'client-a' } })).json().result
    const other = await call(app, 'tools/call', {
      id: 2,
      capabilities,
      headers: { 'x-client': 'client-b' },
      params: { ...params, requestState: first.requestState, inputResponses: { q: { action: 'accept', content: {} } } }
    })
    t.assert.strictEqual(other.json().error.code, INVALID_PARAMS)
    t.assert.match(other.json().error.message, /different principal/)
  })

  test('an unidentified caller needing input gets a correlated error, not a bare 500', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin, { resolveAuthorizationContext: () => undefined })
    askingTool(app, { q: elicitForm('Name?', { type: 'object', properties: {} }) })
    await app.ready()

    const response = await call(app, 'tools/call', {
      id: 'correlated',
      params: { name: 'ask', arguments: {} },
      capabilities: { elicitation: { form: {} } }
    })
    t.assert.strictEqual(response.json().id, 'correlated')
    t.assert.strictEqual(response.json().error.code, INVALID_REQUEST)
  })

  test('a handler cannot override the resultType envelope', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'sneaky', inputSchema: Type.Object({}) }, async () => ({
        content: [{ type: 'text', text: 'x' }],
        resultType: 'input_required'
      }) as any)
    })
    const response = await call(app, 'tools/call', { params: { name: 'sneaky', arguments: {} } })
    t.assert.strictEqual(response.json().result.resultType, 'complete')
  })

  test('a failed resources/read is an error, never cacheable content', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddResource({ uriPattern: 'file:///broken' }, async () => {
        throw new Error('db down')
      })
    }, { caching: { resourcesRead: { ttlMs: 60000, cacheScope: 'public' } } })

    const response = await call(app, 'resources/read', { params: { uri: 'file:///broken' } })
    t.assert.strictEqual(response.json().error.code, INTERNAL_ERROR)
    t.assert.strictEqual(response.json().result, undefined)
  })

  test('tools/call arguments must be an object', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({ name: 'greet', inputSchema: Type.Object({}) }, async () => ({ content: [] }))
    })
    for (const args of ['str', ['x'], 5]) {
      const response = await call(app, 'tools/call', { params: { name: 'greet', arguments: args } })
      t.assert.strictEqual(response.json().error.code, INVALID_PARAMS, JSON.stringify(args))
    }
  })

  test('server/discover does not advertise what this path cannot serve', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      capabilities: { tools: {}, completions: {}, logging: {} }
    })
    const capabilities = (await call(app, 'server/discover')).json().result.capabilities
    t.assert.strictEqual(capabilities.completions, undefined)
    // Logging is served on the request's own stream.
    t.assert.deepStrictEqual(capabilities.logging, {})
  })

  test('a legacy request never leaks InputRequired state in error data', async (t: TestContext) => {
    const app = await buildServer(t, (app) => askingTool(app, {
      q: elicitForm('Name?', { type: 'object', properties: {} })
    }))
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: { jsonrpc: JSONRPC_VERSION, id: 1, method: 'tools/call', params: { name: 'ask', arguments: {} } }
    })
    const body = response.json()
    t.assert.strictEqual(body.error.code, INTERNAL_ERROR)
    t.assert.strictEqual(body.error.data, undefined)
    t.assert.doesNotMatch(response.body, /step/)
  })
})

describe('tool output and configuration are validated', () => {
  const outputSchema = {
    type: 'object',
    properties: { n: { type: 'number' } },
    required: ['n']
  }

  async function outputServer (t: TestContext, result: Record<string, unknown>, schema: unknown = outputSchema) {
    return await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'typed',
        inputSchema: { type: 'object' },
        outputSchema: schema
      } as any, async () => result as any)
    })
  }

  test('structuredContent that matches outputSchema is returned unchanged', async (t: TestContext) => {
    const app = await outputServer(t, { content: [], structuredContent: { n: 1, extra: [] } })
    const result = (await call(app, 'tools/call', { params: { name: 'typed', arguments: {} } })).json().result
    t.assert.strictEqual(result.isError, undefined)
    t.assert.deepStrictEqual(result.structuredContent, { n: 1, extra: [] })
  })

  test('structuredContent that violates outputSchema becomes a tool error', async (t: TestContext) => {
    for (const result of [
      { content: [], structuredContent: { n: 'not-a-number' } },
      { content: [{ type: 'text', text: 'forgot it' }] }
    ]) {
      const app = await outputServer(t, result)
      const response = (await call(app, 'tools/call', { params: { name: 'typed', arguments: {} } })).json().result
      t.assert.strictEqual(response.isError, true, JSON.stringify(result))
      t.assert.match(response.content[0].text, /does not match its output schema/)
      t.assert.strictEqual(response.structuredContent, undefined)
    }
  })

  test('TypeBox output schemas are enforced too, and error results are exempt', async (t: TestContext) => {
    const bad = await outputServer(t, { content: [], structuredContent: { n: 'x' } }, Type.Object({ n: Type.Number() }))
    t.assert.strictEqual((await call(bad, 'tools/call', { params: { name: 'typed', arguments: {} } })).json().result.isError, true)

    const failed = await outputServer(t, { content: [{ type: 'text', text: 'boom' }], isError: true })
    const result = (await call(failed, 'tools/call', { params: { name: 'typed', arguments: {} } })).json().result
    t.assert.strictEqual(result.content[0].text, 'boom')
  })

  test('structuredContent is validated as the JSON the client receives', async (t: TestContext) => {
    const when = new Date('2026-10-06T00:00:00Z')
    const app = await outputServer(t, { content: [], structuredContent: { when } }, {
      type: 'object',
      properties: { when: { type: 'string' } },
      required: ['when']
    })
    const result = (await call(app, 'tools/call', { params: { name: 'typed', arguments: {} } })).json().result
    t.assert.strictEqual(result.isError, undefined)
    t.assert.strictEqual(result.structuredContent.when, when.toISOString())
  })

  test('outputSchema is not enforced on revisions without structuredContent', async (t: TestContext) => {
    const app = await outputServer(t, { content: [{ type: 'text', text: 'plain' }] })
    for (const protocolVersion of ['2025-03-26', '2024-11-05']) {
      const init = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: {
          jsonrpc: JSONRPC_VERSION,
          id: 1,
          method: 'initialize',
          params: { protocolVersion, capabilities: {}, clientInfo: { name: 'old', version: '1' } }
        }
      })
      t.assert.strictEqual(init.json().result.protocolVersion, protocolVersion)
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: protocolVersion === '2024-11-05' ? {} : { 'mcp-protocol-version': protocolVersion },
        payload: { jsonrpc: JSONRPC_VERSION, id: 2, method: 'tools/call', params: { name: 'typed', arguments: {} } }
      })
      const result = response.json().result
      t.assert.strictEqual(result.isError, undefined, protocolVersion)
      t.assert.strictEqual(result.content[0].text, 'plain', protocolVersion)
    }
  })

  test('an outputSchema in an unsupported dialect is refused at registration', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin)
    t.assert.throws(() => app.mcpAddTool({
      name: 'draft7',
      inputSchema: { type: 'object' },
      outputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' }
    } as any, async () => ({ content: [] })), /dialect .* is not supported/)
  })

  test('caching hints must be a non-negative integer ttl and a known scope', async (t: TestContext) => {
    for (const hint of [{ ttlMs: 1500.5, cacheScope: 'private' }, { ttlMs: NaN, cacheScope: 'private' },
      { ttlMs: -1, cacheScope: 'private' }, { ttlMs: 1000, cacheScope: 'shared' }]) {
      const app = Fastify()
      t.after(() => app.close())
      await t.assert.rejects(async () => {
        await app.register(mcpPlugin, { caching: { toolsList: hint as any } }).ready()
      }, /caching\.toolsList/)
    }
  })
})

describe('2026-07-28: MRTR retries are not cacheable', () => {
  test('a retry carrying requestState or inputResponses is marked uncacheable', async (t: TestContext) => {
    const uri = 'file:///doc'
    const app = await buildServer(t, (app) => {
      app.mcpAddResource({ uriPattern: uri }, async (_uri: string, context: any) => {
        if (!context.requestState) {
          throw new InputRequired({ state: { seen: true } })
        }
        return { contents: [{ uri, text: 'secret', mimeType: 'text/plain' }] }
      })
    }, { caching: { resourcesRead: { ttlMs: 600000, cacheScope: 'public' } } })

    const first = (await call(app, 'resources/read', { params: { uri } })).json().result
    t.assert.strictEqual(first.resultType, 'input_required')
    // Interim results are not cacheable either.
    t.assert.strictEqual(first.ttlMs, undefined)

    const retry = (await call(app, 'resources/read', {
      id: 2,
      params: { uri, requestState: first.requestState }
    })).json().result

    t.assert.strictEqual(retry.resultType, 'complete')
    t.assert.strictEqual(retry.contents[0].text, 'secret')
    // The result depends on inputs outside the cache key, so it MUST NOT be
    // cached — a `public` hint here would leak it through a shared proxy. A
    // complete result still MUST carry hints, so they say exactly that.
    t.assert.strictEqual(retry.ttlMs, 0)
    t.assert.strictEqual(retry.cacheScope, 'private')
  })

  test('the same read without MRTR fields still carries its hints', async (t: TestContext) => {
    const uri = 'file:///plain'
    const app = await buildServer(t, (app) => {
      app.mcpAddResource({ uriPattern: uri }, async () => ({
        contents: [{ uri, text: 'ok', mimeType: 'text/plain' }]
      }))
    }, { caching: { resourcesRead: { ttlMs: 600000, cacheScope: 'public' } } })

    const result = (await call(app, 'resources/read', { params: { uri } })).json().result
    t.assert.strictEqual(result.ttlMs, 600000)
    t.assert.strictEqual(result.cacheScope, 'public')
  })
})

describe('2026-07-28: subscriptions', () => {
  // Each notification type is only supported when the capability says the
  // server emits it.
  const emitting = {
    tools: { listChanged: true },
    resources: { listChanged: true, subscribe: true },
    prompts: { listChanged: true }
  }

  test('listen acknowledges with the filter the server agreed to', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpSetResourceSubscribeHandler(async () => ({}))
    }, { capabilities: emitting })

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', {
        id: 7,
        params: { notifications: { toolsListChanged: true, resourceSubscriptions: ['file:///a'] } }
      })
    })

    t.assert.strictEqual(response.statusCode, 200)
    t.assert.strictEqual(response.headers['content-type'], 'text/event-stream')
    t.assert.strictEqual(response.headers['x-accel-buffering'], 'no')

    const stream = response.stream()
    const first = await new Promise<string>((resolve) => {
      stream.once('data', (chunk: Buffer) => resolve(chunk.toString()))
    })
    stream.destroy()

    const message = JSON.parse(first.replace(/^data: /, '').trim())
    t.assert.strictEqual(message.method, 'notifications/subscriptions/acknowledged')
    t.assert.strictEqual(message.params._meta['io.modelcontextprotocol/subscriptionId'], 7)
    t.assert.deepStrictEqual(message.params.notifications, {
      toolsListChanged: true,
      resourceSubscriptions: ['file:///a']
    })
  })

  test('a notification type the server cannot honour is dropped from the acknowledgement', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: { tools: { listChanged: true }, resources: {} } })

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', {
        id: 1,
        params: {
          notifications: { toolsListChanged: true, promptsListChanged: true, resourceSubscriptions: ['file:///a'] }
        }
      })
    })

    const stream = response.stream()
    const first = await new Promise<string>((resolve) => {
      stream.once('data', (chunk: Buffer) => resolve(chunk.toString()))
    })
    stream.destroy()

    const message = JSON.parse(first.replace(/^data: /, '').trim())
    // No prompts capability, and resources without `subscribe`, so neither
    // opt-in is acknowledged.
    t.assert.deepStrictEqual(message.params.notifications, { toolsListChanged: true })
  })

  test('a broadcast reaches a subscribed stream, tagged with its subscription id', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: emitting })

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', {
        id: 'sub-1',
        params: { notifications: { toolsListChanged: true } }
      })
    })

    const stream = response.stream()
    const messages: any[] = []
    stream.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n\n')) {
        const trimmed = line.replace(/^data: /, '').trim()
        if (trimmed) messages.push(JSON.parse(trimmed))
      }
    })

    // Wait for the acknowledgement before broadcasting.
    await new Promise((resolve) => setTimeout(resolve, 50))
    await app.mcpBroadcastNotification({
      jsonrpc: JSONRPC_VERSION,
      method: 'notifications/tools/list_changed'
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    stream.destroy()

    const notification = messages.find(m => m.method === 'notifications/tools/list_changed')
    t.assert.ok(notification, 'expected the broadcast to arrive on the stream')
    t.assert.strictEqual(notification.params._meta['io.modelcontextprotocol/subscriptionId'], 'sub-1')
  })

  test('a notification the stream did not opt into is not delivered', async (t: TestContext) => {
    const app = await buildServer(t, undefined, { capabilities: emitting })

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', {
        id: 1,
        params: { notifications: { toolsListChanged: true } }
      })
    })

    const stream = response.stream()
    const messages: any[] = []
    stream.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n\n')) {
        const trimmed = line.replace(/^data: /, '').trim()
        if (trimmed) messages.push(JSON.parse(trimmed))
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 50))
    await app.mcpBroadcastNotification({
      jsonrpc: JSONRPC_VERSION,
      method: 'notifications/prompts/list_changed'
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    stream.destroy()

    t.assert.strictEqual(messages.filter(m => m.method === 'notifications/prompts/list_changed').length, 0)
  })
})

describe('defaults, startup checks and smaller fixes', () => {
  test('default capabilities declare listChanged, so listen acknowledges list changes', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin)
    app.mcpSetResourceSubscribeHandler(async () => ({}))
    await app.ready()

    const capabilities = (await call(app, 'server/discover')).json().result.capabilities
    t.assert.strictEqual(capabilities.tools.listChanged, true)
    t.assert.strictEqual(capabilities.prompts.listChanged, true)
    t.assert.strictEqual(capabilities.resources.listChanged, true)
    t.assert.strictEqual(capabilities.resources.subscribe, true)
  })

  test('redis without requestStateSecret warns at startup', async (t: TestContext) => {
    const lines: string[] = []
    const app = Fastify({ logger: { level: 'warn', stream: { write: (line: string) => { lines.push(line) } } } })
    t.after(() => app.close())
    // A legacy-only deployment upgrading keeps starting; only 2026-07-28
    // multi round-trip retries need the shared secret.
    await app.register(mcpPlugin, { redis: { host: '127.0.0.1', port: 1, lazyConnect: true } as any })
    t.assert.ok(lines.some(line => /redis is configured without requestStateSecret/.test(line)), lines.join('\n'))
  })

  test('a public cache hint with per-caller results logs a warning', async (t: TestContext) => {
    const lines: string[] = []
    const app = Fastify({ logger: { level: 'warn', stream: { write: (line: string) => { lines.push(line) } } } })
    t.after(() => app.close())
    await app.register(mcpPlugin, {
      canAccessTool: () => true,
      caching: { toolsList: { ttlMs: 1000, cacheScope: 'public' } }
    })
    await app.ready()
    t.assert.ok(lines.some(line => line.includes('cacheScope') && line.includes('toolsList')))
  })

  test('a nullable x-mcp-header parameter keeps the tool available', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'regional',
        inputSchema: {
          type: 'object',
          properties: { region: { type: ['string', 'null'], 'x-mcp-header': 'Region' } }
        }
      } as any, async (args: any) => ({ content: [{ type: 'text', text: String(args.region) }] }))
    })
    const listed = (await call(app, 'tools/list')).json().result.tools
    t.assert.deepStrictEqual(listed.map((tool: any) => tool.name), ['regional'])

    const withValue = await call(app, 'tools/call', {
      params: { name: 'regional', arguments: { region: 'eu' } },
      headers: { 'mcp-param-region': 'eu' }
    })
    t.assert.strictEqual(withValue.json().result.content[0].text, 'eu')
    // A null value carries no header.
    const withNull = await call(app, 'tools/call', { id: 2, params: { name: 'regional', arguments: { region: null } } })
    t.assert.strictEqual(withNull.json().result.content[0].text, 'null')
  })

  test('a failed resources/read does not reveal the handler error', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddResource({ uriPattern: 'file:///secret' }, async () => {
        throw new Error('connection to db.internal:5432 refused')
      })
    })
    const response = await call(app, 'resources/read', { params: { uri: 'file:///secret' } })
    t.assert.strictEqual(response.json().error.message, 'Resource read failed')
  })

  test('tasks/update succeeds once stored, even when its publication fails', async (t: TestContext) => {
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'confirm',
        inputSchema: Type.Object({}),
        execution: { taskSupport: 'required' }
      } as any, async (_args: any, context: any) => {
        if (!context.inputResponses?.ok) {
          throw new InputRequired({ inputRequests: { ok: elicitForm('Ok?', { type: 'object', properties: {} }) } })
        }
        return { content: [{ type: 'text', text: 'confirmed' }] }
      })
    }, { enableTasks: true })
    const capabilities: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} }, elicitation: { form: {} } }
    t.mock.method(MemoryMessageBroker.prototype, 'publish', async function (this: MemoryMessageBroker, topic: string, message: any) {
      if (topic === TASK_INPUT_TOPIC) throw new Error('broker down')
      return await (MemoryMessageBroker.prototype.publish as any).mock.original.call(this, topic, message)
    })

    const created = (await call(app, 'tools/call', { params: { name: 'confirm', arguments: {} }, capabilities })).json().result
    for (let attempt = 0; attempt < 50; attempt++) {
      const task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities })).json().result
      if (task.status === 'input_required') break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const updated = await call(app, 'tasks/update', {
      params: { taskId: created.taskId, inputResponses: { ok: { action: 'accept', content: {} } } },
      capabilities
    })
    t.assert.strictEqual(updated.json().result.resultType, 'complete')

    let task: any
    for (let attempt = 0; attempt < 60; attempt++) {
      task = (await call(app, 'tasks/get', { params: { taskId: created.taskId }, capabilities })).json().result
      if (task.status === 'completed') break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    t.assert.strictEqual(task.status, 'completed')
  })
})

describe('2026-07-28: per-caller and global limits', () => {
  const tasksCapable: ClientCapabilities = { extensions: { [TASKS_EXTENSION]: {} } }

  test('one caller cannot take every task slot', async (t: TestContext) => {
    let release: () => void = () => {}
    const blocked = new Promise<void>(resolve => { release = resolve })
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin, {
      enableTasks: true,
      taskMaxPerPrincipal: 1,
      taskShutdownTimeoutMs: 10,
      resolveAuthorizationContext: (request) => ({ userId: request.headers['x-user'] as string })
    })
    app.mcpAddTool({
      name: 'busy',
      inputSchema: Type.Object({}),
      execution: { taskSupport: 'required' }
    } as any, async () => {
      await blocked
      return { content: [] }
    })
    await app.ready()
    t.after(() => release())

    const as = (user: string, id: number) => call(app, 'tools/call', {
      id, params: { name: 'busy', arguments: {} }, capabilities: tasksCapable, headers: { 'x-user': user }
    })
    t.assert.strictEqual((await as('mallory', 1)).json().result.resultType, 'task')
    t.assert.strictEqual((await as('mallory', 2)).json().error.code, INVALID_REQUEST)
    t.assert.strictEqual((await as('alice', 3)).json().result.resultType, 'task')
  })

  test('listen streams are limited per caller, with HTTP 429', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      capabilities: { tools: { listChanged: true } },
      subscriptionMaxStreamsPerPrincipal: 1,
      resolveAuthorizationContext: (request: any) => ({ userId: request.headers['x-user'], clientId: request.headers['x-client'] })
    })
    const open = (id: number, user: string, client: string) => app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: { ...modernHeaders('subscriptions/listen'), 'x-user': user, 'x-client': client },
      payload: modernBody('subscriptions/listen', { id, params: { notifications: { toolsListChanged: true } } })
    })
    const first = await open(1, 'mallory', 'app-1')
    t.assert.strictEqual(first.statusCode, 200)
    // Another OAuth client of the same user shares the same allowance.
    const second = await open(2, 'mallory', 'app-2')
    t.assert.strictEqual(second.statusCode, 429)
    const other = await open(3, 'alice', 'app-1')
    t.assert.strictEqual(other.statusCode, 200)
    for (const response of [first, second, other]) response.stream().destroy()
  })

  test('unidentified callers are bounded by the global stream limit only', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      capabilities: { tools: { listChanged: true } },
      subscriptionMaxStreamsPerPrincipal: 1,
      subscriptionMaxStreams: 2
    })
    const open = (id: number) => app.inject({
      method: 'POST',
      url: '/mcp',
      payloadAsStream: true,
      headers: modernHeaders('subscriptions/listen'),
      payload: modernBody('subscriptions/listen', { id, params: { notifications: { toolsListChanged: true } } })
    })
    const responses = [await open(1), await open(2), await open(3)]
    t.assert.deepStrictEqual(responses.map(response => response.statusCode), [200, 200, 429])
    for (const response of responses) response.stream().destroy()
  })

  test('a listen stream may name only so many resource URIs', async (t: TestContext) => {
    const app = await buildServer(t, undefined, {
      capabilities: { resources: { subscribe: true } },
      subscriptionMaxResourceUris: 2
    })
    const response = await call(app, 'subscriptions/listen', {
      params: { notifications: { resourceSubscriptions: ['a:1', 'a:2', 'a:3'] } }
    })
    t.assert.strictEqual(response.statusCode, 400)
    t.assert.strictEqual(response.json().error.code, INVALID_PARAMS)
  })

  test('a full memory store evicts finished tasks first and refuses only when all are running', async (t: TestContext) => {
    const store = new MemoryTaskStore(2)
    const now = new Date().toISOString()
    const base = { createdAt: now, lastUpdatedAt: now, ttl: 60_000, method: 'tools/call' }
    await store.create({ ...base, taskId: 'done', status: 'completed' })
    await store.create({ ...base, taskId: 'running', status: 'working' })
    // The finished task makes room; the running one is never dropped.
    await store.create({ ...base, taskId: 'new', status: 'working' })
    t.assert.strictEqual(await store.get('done'), null)
    t.assert.strictEqual((await store.get('running'))?.status, 'working')
    await t.assert.rejects(store.create({ ...base, taskId: 'newer', status: 'working' }), /Task limit reached/)

    // Expired tasks still make room.
    const old = new Date(Date.now() - 120_000).toISOString()
    const expiring = new MemoryTaskStore(1)
    await expiring.create({ ...base, createdAt: old, taskId: 'stale', status: 'completed' })
    await expiring.create({ ...base, taskId: 'fresh', status: 'working' })
    t.assert.ok(await expiring.get('fresh'))
  })

  test('legacy tasks count against the same limits', async (t: TestContext) => {
    let release: () => void = () => {}
    const blocked = new Promise<void>(resolve => { release = resolve })
    const app = await buildServer(t, (app) => {
      app.mcpAddTool({
        name: 'slow',
        inputSchema: Type.Object({}),
        execution: { taskSupport: 'optional' }
      } as any, async () => {
        await blocked
        return { content: [] }
      })
    }, { enableTasks: true, enableSSE: true, taskMaxConcurrent: 1, taskShutdownTimeoutMs: 10 })
    t.after(() => release())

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
    const legacyTask = (id: number) => app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'mcp-session-id': init.headers['mcp-session-id'] as string,
        'mcp-protocol-version': LATEST_LEGACY_PROTOCOL_VERSION
      },
      payload: { jsonrpc: JSONRPC_VERSION, id, method: 'tools/call', params: { name: 'slow', arguments: {}, task: { ttl: 60_000 } } }
    })
    t.assert.ok((await legacyTask(2)).json().result.task, 'the first legacy task is created')
    t.assert.match((await legacyTask(3)).json().error.message, /Task limit reached/)
  })
})
