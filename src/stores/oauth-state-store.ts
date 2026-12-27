import type { Redis } from 'ioredis'
import type { PKCEChallenge } from '../auth/oauth-client.ts'

/** A pending authorization request, kept between /oauth/authorize and /oauth/callback */
export interface OAuthState {
  state: string
  pkce: PKCEChallenge
  resourceUri?: string
  /** The redirect_uri sent in the authorization request; the token exchange must repeat it */
  callbackUrl?: string
}

/**
 * Storage for pending OAuth authorization requests.
 *
 * Kept apart from the MCP `SessionStore`: these records are created by
 * unauthenticated requests and their key (`state`) is visible to the caller, so
 * they must never be usable as an MCP session.
 */
export interface OAuthStateStore {
  create (entry: OAuthState): Promise<void>
  /** Return and remove the entry, so each `state` can be used only once */
  take (state: string): Promise<OAuthState | null>
}

/** Time a user has to complete the login (10 minutes) */
const DEFAULT_TTL_MS = 10 * 60 * 1000
/** Bounds the memory unauthenticated requests can use */
const DEFAULT_MAX_ENTRIES = 10_000

export class MemoryOAuthStateStore implements OAuthStateStore {
  private entries = new Map<string, { entry: OAuthState, expiresAt: number }>()
  private ttlMs: number
  private maxEntries: number

  constructor (options: { ttlMs?: number, maxEntries?: number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  }

  async create (entry: OAuthState): Promise<void> {
    const now = performance.now()
    // The TTL is constant, so insertion order is expiry order
    for (const [key, { expiresAt }] of this.entries) {
      if (expiresAt > now && this.entries.size < this.maxEntries) break
      this.entries.delete(key)
    }
    this.entries.set(entry.state, { entry, expiresAt: now + this.ttlMs })
  }

  async take (state: string): Promise<OAuthState | null> {
    const found = this.entries.get(state)
    this.entries.delete(state)
    return found && found.expiresAt > performance.now() ? found.entry : null
  }
}

export class RedisOAuthStateStore implements OAuthStateStore {
  private redis: Redis
  private ttlMs: number

  constructor (options: { redis: Redis, ttlMs?: number }) {
    this.redis = options.redis
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  }

  async create (entry: OAuthState): Promise<void> {
    await this.redis.set(this.key(entry.state), JSON.stringify(entry), 'PX', this.ttlMs)
  }

  async take (state: string): Promise<OAuthState | null> {
    const key = this.key(state)
    // MULTI rather than GETDEL, which needs Redis 6.2
    const results = await this.redis.multi().get(key).del(key).exec()
    const [err, value] = results![0]
    if (err) throw err
    return value ? JSON.parse(value as string) : null
  }

  private key (state: string): string {
    return `oauth:state:${state}`
  }
}
