import { test, describe } from 'node:test'
import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import Fastify from 'fastify'
import { JwksClient } from '../src/auth/jwks-client.ts'
import { TokenValidator } from '../src/auth/token-validator.ts'
import { createTestAuthConfig, createTestJWT, generateMockJWKSResponse } from './auth-test-utils.ts'

async function startJwksServer (t: TestContext) {
  const state = { hits: 0, status: 200, body: generateMockJWKSResponse('key-1') as any }
  const server = createServer((_req, res) => {
    state.hits++
    res.writeHead(state.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(state.body))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { state, uri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks.json` }
}

describe('JwksClient', () => {
  test('unknown kids do not cause a fetch per request nor evict real keys', async (t: TestContext) => {
    const { state, uri } = await startJwksServer(t)
    const validator = new TokenValidator(createTestAuthConfig({ tokenValidation: { jwksUri: uri } }), Fastify())

    for (let i = 0; i < 100; i++) {
      t.assert.strictEqual((await validator.validateToken(createTestJWT({ kid: `random-${i}` }))).valid, false)
      t.assert.strictEqual((await validator.validateToken(createTestJWT({ kid: 'same' }))).valid, false)
    }
    // The first forged token must not lock out a kid nobody asked for yet
    t.assert.strictEqual((await validator.validateToken(createTestJWT({ kid: 'key-1' }))).valid, true)
    t.assert.strictEqual(state.hits, 1)
  })

  test('concurrent lookups share one request', async (t: TestContext) => {
    const { state, uri } = await startJwksServer(t)
    const client = new JwksClient(uri)
    await Promise.all(Array.from({ length: 10 }, () => client.getPublicKey({ kid: 'key-1', alg: 'RS256' })))
    t.assert.strictEqual(state.hits, 1)
  })

  test('picks up a rotated key once the refresh interval has passed', async (t: TestContext) => {
    const { state, uri } = await startJwksServer(t)
    const client = new JwksClient(uri, { refreshIntervalMs: 100 })
    await client.getPublicKey({ kid: 'key-1' })
    state.body = generateMockJWKSResponse('key-2')

    await t.assert.rejects(client.getPublicKey({ kid: 'key-2' }), /No matching key/)
    await sleep(120)
    t.assert.match(await client.getPublicKey({ kid: 'key-2' }), /BEGIN PUBLIC KEY/)
    // The key set is replaced, so a withdrawn key stops working
    await t.assert.rejects(client.getPublicKey({ kid: 'key-1' }), /No matching key/)
    t.assert.strictEqual(state.hits, 2)
  })

  test('limits retries while the endpoint fails, then recovers', async (t: TestContext) => {
    const { state, uri } = await startJwksServer(t)
    const client = new JwksClient(uri, { retryIntervalMs: 100 })
    state.status = 503

    await t.assert.rejects(client.getPublicKey({ kid: 'key-1' }), /status 503/)
    for (let i = 0; i < 5; i++) await t.assert.rejects(client.getPublicKey({ kid: 'key-1' }))
    t.assert.strictEqual(state.hits, 1)

    state.status = 200
    await sleep(120)
    t.assert.match(await client.getPublicKey({ kid: 'key-1' }), /BEGIN PUBLIC KEY/)
  })

  test('keeps known keys for one more ttl when a refresh fails', async (t: TestContext) => {
    const { state, uri } = await startJwksServer(t)
    const client = new JwksClient(uri, { ttlMs: 400, refreshIntervalMs: 1, retryIntervalMs: 1 })
    await client.getPublicKey({ kid: 'key-1' })
    state.status = 503

    await sleep(500)
    t.assert.match(await client.getPublicKey({ kid: 'key-1' }), /BEGIN PUBLIC KEY/)
    t.assert.strictEqual(state.hits, 2)
    await sleep(400)
    await t.assert.rejects(client.getPublicKey({ kid: 'key-1' }), /status 503/)
  })
})
