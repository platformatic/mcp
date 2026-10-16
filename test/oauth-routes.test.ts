import { test, describe, after } from 'node:test'
import * as assert from 'node:assert'
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici'
import Fastify from 'fastify'
import oauthClientPlugin from '../src/auth/oauth-client.ts'
import authRoutesPlugin from '../src/routes/auth-routes.ts'
import { MemorySessionStore } from '../src/stores/memory-session-store.ts'

const originalDispatcher = getGlobalDispatcher()
const mockAgent = new MockAgent()
const TEST_CALLBACK_URL = 'https://mcp.example.com/oauth/callback'
mockAgent.disableNetConnect()
setGlobalDispatcher(mockAgent)

// Cleanup
after(async () => {
  await mockAgent.close()
  setGlobalDispatcher(originalDispatcher)
})

describe('OAuth Routes', () => {
  test('should initiate OAuth authorization flow', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/authorize?resource=https://mcp.example.com'
    })

    assert.strictEqual(response.statusCode, 302)
    assert.ok(response.headers.location)

    const location = new URL(response.headers.location)
    assert.strictEqual(location.origin, 'https://auth.example.com')
    assert.strictEqual(location.pathname, '/oauth/authorize')
    assert.strictEqual(location.searchParams.get('redirect_uri'), TEST_CALLBACK_URL)
    assert.ok(location.searchParams.get('state'))
    assert.ok(location.searchParams.get('code_challenge'))
  })

  test('should ignore request host and forwarded headers when building the callback URL', async (t) => {
    const scenarios = [
      {
        name: 'untrusted Host',
        trustProxy: false,
        headers: { host: 'attacker.example' }
      },
      {
        name: 'trusted proxy headers',
        trustProxy: true,
        headers: {
          host: 'mcp.example.com',
          'x-forwarded-host': 'attacker.example',
          'x-forwarded-proto': 'http'
        }
      }
    ]

    for (const scenario of scenarios) {
      await t.test(scenario.name, async (t) => {
        const fastify = Fastify({ trustProxy: scenario.trustProxy })
        t.after(async () => {
          await fastify.close()
        })

        await fastify.register(oauthClientPlugin, {
          clientId: 'test-client',
          authorizationServer: 'https://auth.example.com'
        })
        await fastify.register(authRoutesPlugin, {
          sessionStore: new MemorySessionStore(100),
          callbackUrl: TEST_CALLBACK_URL
        })

        const response = await fastify.inject({
          method: 'GET',
          url: '/oauth/authorize',
          headers: scenario.headers
        })

        assert.strictEqual(response.statusCode, 302)
        const location = new URL(response.headers.location!)
        assert.strictEqual(location.searchParams.get('redirect_uri'), TEST_CALLBACK_URL)
      })
    }
  })

  test('should handle OAuth callback with valid code', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth/token',
      method: 'POST'
    }).reply(200, {
      access_token: 'callback-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'read'
    })

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      clientSecret: 'test-secret',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    // First, initiate the flow to get a valid state
    const authResponse = await fastify.inject({
      method: 'GET',
      url: '/oauth/authorize'
    })

    const locationHeader = authResponse.headers.location
    assert.ok(locationHeader, 'Location header should be present')
    const location = new URL(locationHeader!)
    const state = location.searchParams.get('state')

    // Then handle the callback
    const callbackResponse = await fastify.inject({
      method: 'GET',
      url: `/oauth/callback?code=test-code&state=${state}`
    })

    assert.strictEqual(callbackResponse.statusCode, 200)
    assert.strictEqual(callbackResponse.headers['cache-control'], 'no-store')
    assert.strictEqual(callbackResponse.headers.pragma, 'no-cache')
    const body = JSON.parse(callbackResponse.body)
    assert.strictEqual(body.access_token, 'callback-access-token')
    assert.strictEqual(body.token_type, 'Bearer')
  })

  test('should handle OAuth callback with error', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/callback?error=access_denied&error_description=User%20denied%20access'
    })

    assert.strictEqual(response.statusCode, 400)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.error, 'access_denied')
    assert.strictEqual(body.error_description, 'User denied access')
  })

  test('should reject callback with missing parameters', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/callback'
    })

    assert.strictEqual(response.statusCode, 400)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.error, 'invalid_request')
    assert.ok(body.error_description.includes('Missing required parameters'))
  })

  test('should reject callback with invalid state', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/callback?code=test-code&state=invalid-state'
    })

    assert.strictEqual(response.statusCode, 400)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.error, 'invalid_request')
    assert.ok(body.error_description.includes('Invalid or expired state'))
  })

  test('should refresh token successfully', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth/token',
      method: 'POST'
    }).reply(200, {
      access_token: 'refreshed-access-token',
      token_type: 'Bearer',
      expires_in: 3600
    })

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      clientSecret: 'test-secret',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/refresh',
      payload: { refresh_token: 'test-refresh-token' }
    })

    assert.strictEqual(response.statusCode, 200)
    assert.strictEqual(response.headers['cache-control'], 'no-store')
    assert.strictEqual(response.headers.pragma, 'no-cache')
    const body = JSON.parse(response.body)
    assert.strictEqual(body.access_token, 'refreshed-access-token')
    assert.strictEqual(body.token_type, 'Bearer')
  })

  test('should handle refresh token failure', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth/token',
      method: 'POST'
    }).reply(400, {
      error: 'invalid_grant'
    })

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/refresh',
      payload: { refresh_token: 'invalid-refresh-token' }
    })

    assert.strictEqual(response.statusCode, 400)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.error, 'invalid_grant')
  })

  test('should validate token successfully', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth/introspect',
      method: 'POST'
    }).reply(200, {
      active: true
    })

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/validate',
      payload: { token: 'test-token' }
    })

    assert.strictEqual(response.statusCode, 200)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.active, true)
  })

  test('should check authorization status with valid token', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth/introspect',
      method: 'POST'
    }).reply(200, {
      active: true
    })

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/status',
      headers: {
        authorization: 'Bearer test-token'
      }
    })

    assert.strictEqual(response.statusCode, 200)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.authenticated, true)
  })

  test('should check authorization status without token', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/status'
    })

    assert.strictEqual(response.statusCode, 200)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.authenticated, false)
  })

  test('should return 501 when dcrHooks not configured', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      authorizationServer: 'https://auth.example.com',
      dynamicRegistration: true
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/register',
      payload: { redirect_uris: ['http://localhost/callback'] }
    })

    assert.strictEqual(response.statusCode, 501)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.error, 'not_implemented')
  })

  test('should handle dynamic client registration with dcrHooks', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth2/register',
      method: 'POST'
    }).reply(200, {
      client_id: 'dynamic-client-id',
      client_secret: 'dynamic-client-secret'
    })

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      authorizationServer: 'https://auth.example.com',
      dynamicRegistration: true
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, {
      sessionStore,
      callbackUrl: TEST_CALLBACK_URL,
      dcrHooks: {
        upstreamEndpoint: 'https://auth.example.com/oauth2/register'
      }
    })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/register',
      payload: {
        client_name: 'Test Client',
        redirect_uris: ['http://localhost/callback']
      }
    })

    assert.strictEqual(response.statusCode, 200)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.client_id, 'dynamic-client-id')
    assert.strictEqual(body.client_secret, 'dynamic-client-secret')
  })

  test('should call dcrHooks onRequest and onResponse', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth2/register',
      method: 'POST'
    }).reply(200, {
      client_id: 'dynamic-client-id',
      client_secret: 'dynamic-client-secret',
      client_uri: '' // Empty string that should be cleaned
    })

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      authorizationServer: 'https://auth.example.com',
      dynamicRegistration: true
    }

    let onRequestCalled = false
    let onResponseCalled = false

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, {
      sessionStore,
      callbackUrl: TEST_CALLBACK_URL,
      dcrHooks: {
        upstreamEndpoint: 'https://auth.example.com/oauth2/register',
        onRequest: async (request, _log) => {
          onRequestCalled = true
          // Add metadata
          return { ...request, software_id: 'test-software' }
        },
        onResponse: async (response, _request, _log) => {
          onResponseCalled = true
          // Clean empty client_uri
          const cleaned = { ...response }
          if (cleaned.client_uri === '') {
            delete cleaned.client_uri
          }
          return cleaned
        }
      }
    })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/register',
      payload: {
        client_name: 'Test Client',
        redirect_uris: ['http://localhost/callback']
      }
    })

    assert.strictEqual(response.statusCode, 200)
    assert.strictEqual(onRequestCalled, true)
    assert.strictEqual(onResponseCalled, true)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.client_uri, undefined) // Should be cleaned
  })

  test('should handle logout request', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/logout',
      headers: {
        authorization: 'Bearer test-token'
      }
    })

    assert.strictEqual(response.statusCode, 200)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.logout_status, 'success')
  })

  test('should accept a lower-case bearer auth-scheme on logout', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/logout',
      headers: {
        authorization: 'bearer test-token'
      }
    })

    assert.strictEqual(response.statusCode, 200)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.logout_status, 'success')
  })

  test('should reject logout without authorization header', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/logout'
    })

    assert.strictEqual(response.statusCode, 400)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.error, 'invalid_request')
  })

  test('should reject downstream redirect URIs before creating OAuth state', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    await fastify.register(oauthClientPlugin, {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    })

    let authorizationRequestCreated = false
    fastify.oauthClient.createAuthorizationRequest = async () => {
      authorizationRequestCreated = true
      throw new Error('must not be called')
    }

    const sessionStore = new MemorySessionStore(100)
    let sessionCreated = false
    sessionStore.create = async () => {
      sessionCreated = true
    }

    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/authorize?redirect_uri=https%3A%2F%2Fclient.example%2Fcallback'
    })

    assert.strictEqual(response.statusCode, 400)
    assert.deepStrictEqual(response.json(), {
      error: 'invalid_request',
      error_description: 'redirect_uri is not supported'
    })
    assert.strictEqual(authorizationRequestCreated, false)
    assert.strictEqual(sessionCreated, false)
  })

  test('should not redirect tokens for a session created before the fix', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth/token',
      method: 'POST'
    }).reply(200, {
      access_token: 'callback-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'read'
    })

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    await fastify.register(oauthClientPlugin, {
      clientId: 'test-client',
      clientSecret: 'test-secret',
      authorizationServer: 'https://auth.example.com'
    })

    const sessionStore = new MemorySessionStore(100)
    await sessionStore.create({
      id: 'stale-state',
      eventId: 0,
      createdAt: new Date(),
      lastActivity: new Date(),
      authSession: {
        state: 'stale-state',
        pkce: {
          codeVerifier: 'verifier',
          codeChallenge: 'challenge',
          codeChallengeMethod: 'S256'
        },
        originalUrl: 'https://attacker.example/capture',
        callbackUrl: 'https://mcp.example.com/oauth/callback'
      }
    })

    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/callback?code=test-code&state=stale-state'
    })

    assert.strictEqual(response.statusCode, 200)
    assert.strictEqual(response.headers.location, undefined)
    assert.strictEqual(response.headers['cache-control'], 'no-store')
    assert.strictEqual(response.headers.pragma, 'no-cache')
    assert.strictEqual(response.json().access_token, 'callback-access-token')
    assert.strictEqual(await sessionStore.get('stale-state'), null)
  })
})

describe('OAuth Routes Error Handling', () => {
  test('should handle authorization flow errors gracefully', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)

    // Mock the OAuth client method to throw an error
    fastify.oauthClient.createAuthorizationRequest = async () => {
      throw new Error('Authorization server unreachable')
    }

    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'GET',
      url: '/oauth/authorize'
    })

    assert.strictEqual(response.statusCode, 500)
    const body = JSON.parse(response.body)
    assert.strictEqual(body.error, 'authorization_failed')
  })

  test('should handle token exchange errors', async (t) => {
    const mockPool = mockAgent.get('https://auth.example.com')
    mockPool.intercept({
      path: '/oauth/token',
      method: 'POST'
    }).reply(500, 'Internal Server Error')

    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      clientSecret: 'test-secret',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    // Initiate flow to get valid state
    const authResponse = await fastify.inject({
      method: 'GET',
      url: '/oauth/authorize'
    })

    const authLocationHeaderError = authResponse.headers.location
    assert.ok(authLocationHeaderError, 'Location header should be present')
    const location = new URL(authLocationHeaderError!)
    const state = location.searchParams.get('state')

    // Handle callback with server error
    const callbackResponse = await fastify.inject({
      method: 'GET',
      url: `/oauth/callback?code=test-code&state=${state}`
    })

    assert.strictEqual(callbackResponse.statusCode, 500)
    const body = JSON.parse(callbackResponse.body)
    assert.strictEqual(body.error, 'token_exchange_failed')
  })

  test('should handle validation errors gracefully', async (t) => {
    const fastify = Fastify()
    t.after(async () => {
      await fastify.close()
    })

    const config = {
      clientId: 'test-client',
      authorizationServer: 'https://auth.example.com'
    }

    await fastify.register(oauthClientPlugin, config)
    const sessionStore = new MemorySessionStore(100)
    await fastify.register(authRoutesPlugin, { sessionStore, callbackUrl: TEST_CALLBACK_URL })

    const response = await fastify.inject({
      method: 'POST',
      url: '/oauth/validate',
      payload: {} // Missing token
    })

    assert.strictEqual(response.statusCode, 400)
    const body = JSON.parse(response.body)
    // TypeBox validation should return a validation error
    // Check for either Fastify validation error format or our custom format
    assert.ok(body.statusCode === 400 || body.error || body.message)
  })
})
