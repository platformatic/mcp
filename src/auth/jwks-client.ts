import { createPublicKey } from 'node:crypto'
import type { JsonWebKey } from 'node:crypto'

interface Jwk extends JsonWebKey {
  kid?: string
  alg?: string
}

export interface JwksClientOptions {
  /** How long a fetched key set is used before it is refreshed (default 10 minutes) */
  ttlMs?: number
  /** Minimum time between two refreshes of the key set (default 30 seconds) */
  refreshIntervalMs?: number
  /** Minimum time before retrying after a failed refresh (default 5 seconds) */
  retryIntervalMs?: number
}

const FETCH_TIMEOUT_MS = 5_000

/**
 * Resolves token signing keys from a JWKS endpoint.
 *
 * The `kid` of a token is read before its signature is verified, so any client
 * can present any value. The key set is therefore cached as a whole, and
 * refreshes are limited per endpoint, never per `kid`: unknown values cannot
 * evict real keys nor cause more than one request per interval. A rotated key is
 * picked up by the next allowed refresh.
 */
export class JwksClient {
  private readonly uri: string
  private readonly ttlMs: number
  private readonly refreshIntervalMs: number
  private readonly retryIntervalMs: number
  private keys: Jwk[] = []
  private fetchedAt = -Infinity
  private nextRefreshAt = -Infinity
  private pending?: Promise<void>

  constructor (uri: string, options: JwksClientOptions = {}) {
    this.uri = uri
    this.ttlMs = options.ttlMs ?? 600_000
    this.refreshIntervalMs = options.refreshIntervalMs ?? 30_000
    this.retryIntervalMs = options.retryIntervalMs ?? 5_000
  }

  /** The PEM public key for a token header; rejects when there is none. */
  async getPublicKey (header: { kid?: string, alg?: string }): Promise<string> {
    let jwk = this.age() < this.ttlMs ? this.find(header) : undefined

    if (!jwk) {
      let refreshError: unknown
      try {
        await this.refresh()
      } catch (err) {
        refreshError = err
      }
      // When the endpoint is unavailable keep using known keys for one more TTL
      jwk = this.age() < this.ttlMs * 2 ? this.find(header) : undefined
      if (!jwk) {
        throw refreshError ?? new Error('No matching key found in the JWKS')
      }
    }

    return createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' }) as string
  }

  private age (): number {
    return performance.now() - this.fetchedAt
  }

  private find ({ kid, alg }: { kid?: string, alg?: string }): Jwk | undefined {
    return this.keys.find(key =>
      key.kid === kid && (alg === undefined || key.alg === undefined || key.alg === alg)
    )
  }

  /** Concurrent callers share one request; does nothing while the interval is open. */
  private async refresh (): Promise<void> {
    if (!this.pending) {
      if (performance.now() < this.nextRefreshAt) return
      this.pending = this.fetchKeys().finally(() => { this.pending = undefined })
    }
    return this.pending
  }

  private async fetchKeys (): Promise<void> {
    try {
      const response = await fetch(this.uri, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`JWKS request failed with status ${response.status}`)
      }
      const body = await response.json() as { keys?: Jwk[] } | null
      if (!Array.isArray(body?.keys) || body.keys.length === 0) {
        throw new Error('JWKS response contains no keys')
      }
      this.keys = body.keys
      this.fetchedAt = performance.now()
      this.nextRefreshAt = this.fetchedAt + this.refreshIntervalMs
    } catch (err) {
      this.nextRefreshAt = performance.now() + this.retryIntervalMs
      throw err
    }
  }
}
