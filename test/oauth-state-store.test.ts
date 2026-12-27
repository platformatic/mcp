import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import Fastify from 'fastify'
import type { Redis } from 'ioredis'
import mcpPlugin from '../src/index.ts'
import { MemoryOAuthStateStore, RedisOAuthStateStore } from '../src/stores/oauth-state-store.ts'
import type { OAuthStateStore } from '../src/stores/oauth-state-store.ts'
import { RedisSessionStore } from '../src/stores/redis-session-store.ts'
import { JSONRPC_VERSION } from '../src/schema.ts'
import { createTestAuthConfig, createTestJWT, generateMockJWKSResponse, setupMockAgent } from './auth-test-utils.ts'
import { testWithRedis } from './redis-test-utils.ts'

const entry = (state: string) => ({
  state,
  pkce: { codeVerifier: 'v', codeChallenge: 'c', codeChallengeMethod: 'S256' as const },
  callbackUrl: 'https://mcp.example.com/oauth/callback'
})

describe('OAuth state store', () => {
  async function assertSingleUseAndExpiry (t: TestContext, build: (ttlMs?: number) => OAuthStateStore) {
    const store = build()
    await store.create(entry('a'))
    t.assert.deepStrictEqual(await store.take('a'), entry('a'))
    t.assert.strictEqual(await store.take('a'), null)
    t.assert.strictEqual(await store.take('unknown'), null)

    const shortLived = build(20)
    await shortLived.create(entry('b'))
    await sleep(60)
    t.assert.strictEqual(await shortLived.take('b'), null)
  }

  test('entries are single use and expire (memory)', async (t: TestContext) => {
    await assertSingleUseAndExpiry(t, ttlMs => new MemoryOAuthStateStore({ ttlMs }))
  })

  testWithRedis('entries are single use and expire (redis)', async (redis, t: TestContext) => {
    await assertSingleUseAndExpiry(t, ttlMs => new RedisOAuthStateStore({ redis, ttlMs }))
  })

  test('the memory store is bounded and drops the oldest entry first', async (t: TestContext) => {
    const store = new MemoryOAuthStateStore({ maxEntries: 2 })
    for (const state of ['a', 'b', 'c']) await store.create(entry(state))
    t.assert.strictEqual(await store.take('a'), null)
    t.assert.ok(await store.take('b'))
    t.assert.ok(await store.take('c'))
  })

  async function assertStateIsNotASession (t: TestContext, redis?: Redis) {
    const restoreMock = setupMockAgent({
      'https://auth.example.com/.well-known/jwks.json': generateMockJWKSResponse(),
      'https://auth.example.com/oauth/token': { access_token: 'at', token_type: 'Bearer' }
    })
    const app = Fastify()
    t.after(async () => {
      await app.close()
      restoreMock()
    })
    await app.register(mcpPlugin, {
      enableSSE: true,
      authorization: {
        ...createTestAuthConfig(),
        oauth2Client: { clientId: 'client', authorizationServer: 'https://auth.example.com' }
      } as any,
      ...(redis ? { redis: { host: redis.options.host!, port: redis.options.port!, db: redis.options.db! } } : {})
    })
    await app.ready()

    const authorize = await app.inject({ method: 'GET', url: '/oauth/authorize' })
    t.assert.strictEqual(authorize.statusCode, 302)
    const state = new URL(authorize.headers.location as string).searchParams.get('state')!
    if (redis) {
      t.assert.strictEqual(await new RedisSessionStore({ redis }).get(state), null)
    }

    const authorization = `Bearer ${createTestJWT({ sub: 'alice' })}`
    const post = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization, 'mcp-session-id': state },
      payload: { jsonrpc: JSONRPC_VERSION, id: 1, method: 'ping' }
    })
    t.assert.notStrictEqual(post.headers['mcp-session-id'], state)

    await app.inject({ method: 'DELETE', url: '/mcp', headers: { authorization, 'mcp-session-id': state } })

    // The pending login survived all of the above, and completes once
    const callback = `/oauth/callback?code=code&state=${state}`
    t.assert.strictEqual((await app.inject({ method: 'GET', url: callback })).statusCode, 200)
    t.assert.strictEqual((await app.inject({ method: 'GET', url: callback })).statusCode, 400)
  }

  test('a state is not usable as an MCP session (memory)', async (t: TestContext) => {
    await assertStateIsNotASession(t)
  })

  testWithRedis('a state is not usable as an MCP session (redis)', async (redis, t: TestContext) => {
    await assertStateIsNotASession(t, redis)
  })
})
