import { test, describe } from 'node:test'
import type { TestContext } from 'node:test'
import Fastify from 'fastify'
import { Type } from '@sinclair/typebox'
import mcpPlugin from '../src/index.ts'
import type {
  JSONRPCRequest,
  JSONRPCResultResponse,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ReadResourceResult
} from '../src/schema.ts'
import { JSONRPC_VERSION, LATEST_LEGACY_PROTOCOL_VERSION } from '../src/schema.ts'

describe('Resource Templates', () => {
  test('resources/list excludes template URIs', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())

    await app.register(mcpPlugin)
    await app.ready()

    app.mcpAddResource({ name: 'concrete', uri: 'moltnet://status', description: 'Status' })
    app.mcpAddResource({ name: 'template', uri: 'moltnet://diary/{id}', description: 'Diary entry' })

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'resources/list'
      } satisfies JSONRPCRequest
    })

    t.assert.strictEqual(response.statusCode, 200)
    const body = response.json() as JSONRPCResultResponse
    const result = body.result as ListResourcesResult
    t.assert.strictEqual(result.resources.length, 1)
    t.assert.strictEqual(result.resources[0].name, 'concrete')
    t.assert.strictEqual(result.resources[0].uri, 'moltnet://status')
  })

  test('resources/templates/list returns only template resources with correct shape', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())

    await app.register(mcpPlugin)
    await app.ready()

    app.mcpAddResource({ name: 'concrete', uri: 'moltnet://status', description: 'Status' })
    app.mcpAddResource({ name: 'diary', uri: 'moltnet://diary/{id}', description: 'Diary entry', mimeType: 'application/json' })
    app.mcpAddResource({ name: 'agent', uri: 'moltnet://agent/{fingerprint}', description: 'Agent info' })

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'resources/templates/list'
      } satisfies JSONRPCRequest
    })

    t.assert.strictEqual(response.statusCode, 200)
    const body = response.json() as JSONRPCResultResponse
    const result = body.result as ListResourceTemplatesResult
    t.assert.strictEqual(result.resourceTemplates.length, 2)

    const diary = result.resourceTemplates.find(r => r.name === 'diary')
    t.assert.ok(diary)
    t.assert.strictEqual(diary.uriTemplate, 'moltnet://diary/{id}')
    t.assert.strictEqual(diary.description, 'Diary entry')
    t.assert.strictEqual(diary.mimeType, 'application/json')
    // Should not have the 'uri' field
    t.assert.strictEqual('uri' in diary, false)

    const agent = result.resourceTemplates.find(r => r.name === 'agent')
    t.assert.ok(agent)
    t.assert.strictEqual(agent.uriTemplate, 'moltnet://agent/{fingerprint}')
  })

  test('resources/templates/list returns empty array when no templates exist', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())

    await app.register(mcpPlugin)
    await app.ready()

    app.mcpAddResource({ name: 'concrete', uri: 'moltnet://status', description: 'Status' })

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'resources/templates/list'
      } satisfies JSONRPCRequest
    })

    t.assert.strictEqual(response.statusCode, 200)
    const body = response.json() as JSONRPCResultResponse
    const result = body.result as ListResourceTemplatesResult
    t.assert.strictEqual(result.resourceTemplates.length, 0)
  })

  test('resources/read still works for template resources', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())

    await app.register(mcpPlugin)
    await app.ready()

    app.mcpAddResource(
      { name: 'diary', uri: 'moltnet://diary/{id}', description: 'Diary entry' },
      async (uri) => ({
        contents: [{ uri, text: `Diary content for ${uri}`, mimeType: 'text/plain' }]
      })
    )

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: JSONRPC_VERSION,
        id: 1,
        method: 'resources/read',
        params: { uri: 'moltnet://diary/{id}' }
      } satisfies JSONRPCRequest
    })

    t.assert.strictEqual(response.statusCode, 200)
    const body = response.json() as JSONRPCResultResponse
    const result = body.result as ReadResourceResult
    t.assert.strictEqual(result.contents.length, 1)
    t.assert.ok('text' in result.contents[0] && result.contents[0].text.includes('moltnet://diary/{id}'))
  })

  test('mixed concrete and template resources are split correctly', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())

    await app.register(mcpPlugin)
    await app.ready()

    app.mcpAddResource({ name: 'status', uri: 'moltnet://status', description: 'Status' })
    app.mcpAddResource({ name: 'config', uri: 'moltnet://config', description: 'Config' })
    app.mcpAddResource({ name: 'diary', uri: 'moltnet://diary/{id}', description: 'Diary' })
    app.mcpAddResource({ name: 'agent', uri: 'moltnet://agent/{fingerprint}', description: 'Agent' })

    const [listRes, templatesRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/mcp',
        payload: { jsonrpc: JSONRPC_VERSION, id: 1, method: 'resources/list' } satisfies JSONRPCRequest
      }),
      app.inject({
        method: 'POST',
        url: '/mcp',
        payload: { jsonrpc: JSONRPC_VERSION, id: 2, method: 'resources/templates/list' } satisfies JSONRPCRequest
      })
    ])

    const list = (listRes.json() as JSONRPCResultResponse).result as ListResourcesResult
    const templates = (templatesRes.json() as JSONRPCResultResponse).result as ListResourceTemplatesResult

    t.assert.strictEqual(list.resources.length, 2)
    t.assert.strictEqual(templates.resourceTemplates.length, 2)

    const listNames = list.resources.map(r => r.name).sort()
    t.assert.deepStrictEqual(listNames, ['config', 'status'])

    const templateNames = templates.resourceTemplates.map(r => r.name).sort()
    t.assert.deepStrictEqual(templateNames, ['agent', 'diary'])
  })

  test('registration rejects multiple placeholders in one slash-delimited segment', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())
    await app.register(mcpPlugin)
    await app.ready()

    const templates = [
      'x://{a}{b}{c}{d}{e}{f}{g}{h}Z',
      'files://{name}{extension}',
      'files://{name}.{extension}',
      'files://{name}-{extension}',
      'files://{name}%2F{extension}',
      'files://{name}?extension={extension}',
      'files://{name}/{id}{id}',
      'files://static/{name}.{extension}/end'
    ]

    for (const template of templates) {
      for (const definition of [{ name: 'unsafe', uri: template }, { name: 'unsafe', uriPattern: template }]) {
        t.assert.throws(() => app.mcpAddResource(definition), {
          message: 'Resource URI templates must contain at most one placeholder per slash-delimited segment'
        }, template)
      }
    }

    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: { jsonrpc: JSONRPC_VERSION, id: 1, method: 'resources/templates/list' } satisfies JSONRPCRequest
    })
    const result = (response.json() as JSONRPCResultResponse).result as ListResourceTemplatesResult
    t.assert.deepStrictEqual(result.resourceTemplates, [])
  })

  describe('resources/read against a template', () => {
    async function read (app: ReturnType<typeof Fastify>, uri: string) {
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        payload: {
          jsonrpc: JSONRPC_VERSION,
          id: 1,
          method: 'resources/read',
          params: { uri }
        } satisfies JSONRPCRequest
      })
      return response.json()
    }

    test('matches a concrete URI and passes the extracted params', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      const seen: Array<{ uri: string, params: unknown }> = []
      app.mcpAddResource(
        { name: 'request', uriPattern: 'guardrails://{tenant}/request/{id}', description: 'Request' },
        async (uri, context) => {
          seen.push({ uri, params: context.uriParams })
          return { contents: [{ uri, text: `request ${context.uriParams?.id}`, mimeType: 'text/plain' }] }
        }
      )

      const body = await read(app, 'guardrails://support/request/req-123')
      const result = body.result as ReadResourceResult

      t.assert.ok('text' in result.contents[0])
      t.assert.strictEqual(result.contents[0].text, 'request req-123')
      t.assert.strictEqual(result.contents[0].uri, 'guardrails://support/request/req-123')
      t.assert.deepStrictEqual(seen, [{
        uri: 'guardrails://support/request/req-123',
        params: { tenant: 'support', id: 'req-123' }
      }])
    })

    test('supports one placeholder per segment with literal prefixes and suffixes', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      let params: unknown
      app.mcpAddResource({ name: 'file', uriPattern: 'files://tenant-{tenant}/docs/v1.0-{id}.json' }, async (uri, context) => {
        params = context.uriParams
        return { contents: [{ uri, text: 'ok' }] }
      })

      t.assert.ok((await read(app, 'files://tenant-acme/docs/v1.0-report.json.json')).result)
      t.assert.deepStrictEqual(params, { tenant: 'acme', id: 'report.json' })
      for (const uri of [
        'files://tenant-/docs/v1.0-report.json',
        'files://tenant-acme/docs/v1.0-.json',
        'files://tenant-acme/docs/v1x0-report.json',
        'files://tenant-acme/docs/v1.0-report.json/extra',
        `files://tenant-${'a'.repeat(10000)}/docs/v1.0-${'a'.repeat(10000)}Z`
      ]) {
        t.assert.strictEqual((await read(app, uri)).error?.code, -32002, uri)
      }
    })

    test('percent-decodes extracted params', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      let params: unknown
      app.mcpAddResource({ name: 'file', uriPattern: 'files://{name}' }, async (uri, context) => {
        params = context.uriParams
        return { contents: [{ uri, text: 'ok' }] }
      })

      await read(app, 'files://hello%20world')
      t.assert.deepStrictEqual(params, { name: 'hello world' })
    })

    test('rejects decoded path separators and dot segments', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      let calls = 0
      app.mcpAddResource({ name: 'file', uriPattern: 'file:///docs/{name}' }, async (uri) => {
        calls++
        return { contents: [{ uri, text: 'ok' }] }
      })

      for (const uri of [
        'file:///docs/..%2F..%2Fetc%2Fpasswd',
        'file:///docs/name%5Cfile',
        'file:///docs/.',
        'file:///docs/..',
        'file:///docs/%2e%2e',
        'file:///docs/..%252F..%252Fetc%252Fpasswd',
        'file:///docs/name%255Cfile',
        'file:///docs/%252e%252e',
        'file:///docs/%25%32%46',
        'file:///docs/name%ZZ%2Ffile'
      ]) {
        const body = await read(app, uri)
        t.assert.strictEqual(body.error?.code, -32002, uri)
      }
      t.assert.strictEqual(calls, 0)
    })

    test('placeholders do not span slashes or match empty segments', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      app.mcpAddResource({ name: 'diary', uriPattern: 'moltnet://diary/{id}' }, async (uri) => ({
        contents: [{ uri, text: 'ok' }]
      }))

      for (const uri of ['moltnet://diary/1/2', 'moltnet://diary/', 'moltnet://diary', 'xmoltnet://diary/1', 'moltnet://diary/1x/']) {
        const body = await read(app, uri)
        t.assert.strictEqual(body.error?.code, -32002, uri)
      }
    })

    test('literal parts are matched literally, not as regex', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      app.mcpAddResource({ name: 'v', uriPattern: 'app://v1.0/{id}' }, async (uri) => ({
        contents: [{ uri, text: 'ok' }]
      }))

      t.assert.strictEqual((await read(app, 'app://v1x0/42')).error?.code, -32002)
      t.assert.ok((await read(app, 'app://v1.0/42')).result)
    })

    test('an exact concrete resource wins over a matching template', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      app.mcpAddResource({ name: 'any', uriPattern: 'moltnet://diary/{id}' }, async (uri) => ({
        contents: [{ uri, text: 'template' }]
      }))
      app.mcpAddResource({ name: 'latest', uri: 'moltnet://diary/latest' }, async (uri) => ({
        contents: [{ uri, text: 'concrete' }]
      }))

      const result = (await read(app, 'moltnet://diary/latest')).result as ReadResourceResult
      t.assert.ok('text' in result.contents[0])
      t.assert.strictEqual(result.contents[0].text, 'concrete')
    })

    test('unsupported template operators never match', async (t: TestContext) => {
      const app = Fastify()
      t.after(() => app.close())
      await app.register(mcpPlugin)
      await app.ready()

      app.mcpAddResource({ name: 'path', uriPattern: 'files://{+path}' }, async (uri) => ({
        contents: [{ uri, text: 'ok' }]
      }))

      t.assert.strictEqual((await read(app, 'files://a')).error?.code, -32002)
    })
  })

  test('listings expose only spec Resource and ResourceTemplate fields', async (t: TestContext) => {
    const app = Fastify()
    t.after(() => app.close())

    await app.register(mcpPlugin)
    await app.ready()

    const shared = {
      title: 'Title',
      description: 'Description',
      mimeType: 'text/plain',
      icons: [{ src: 'https://example.com/icon.png' }],
      annotations: { audience: ['user' as const], priority: 0.5 },
      _meta: { custom: true }
    }
    app.mcpAddResource({
      ...shared,
      name: 'status',
      uriPattern: 'file:///status',
      uriSchema: Type.String({ pattern: '^file:///status' }),
      size: 42
    })
    app.mcpAddResource({
      ...shared,
      name: 'doc',
      uriPattern: 'file:///docs/{id}',
      uriSchema: Type.String({ pattern: '^file:///docs/' })
    })

    const list = async (method: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { 'mcp-protocol-version': LATEST_LEGACY_PROTOCOL_VERSION },
        payload: { jsonrpc: JSONRPC_VERSION, id: 1, method } satisfies JSONRPCRequest
      })
      return (response.json() as JSONRPCResultResponse).result
    }

    // uriPattern and uriSchema are registration inputs, not part of the spec
    // shapes, and would leak the server's validation patterns
    const resources = (await list('resources/list')) as ListResourcesResult
    t.assert.deepStrictEqual(resources.resources, [{
      ...shared,
      uri: 'file:///status',
      name: 'status',
      size: 42
    }])

    const templates = (await list('resources/templates/list')) as ListResourceTemplatesResult
    t.assert.deepStrictEqual(templates.resourceTemplates, [{
      ...shared,
      uriTemplate: 'file:///docs/{id}',
      name: 'doc'
    }])
  })
})
