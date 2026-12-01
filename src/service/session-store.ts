import { createHash, randomBytes } from "node:crypto";
import { readJson, withFileLock, writeJsonAtomic } from "../shared/json.ts";

/**
 * Cross-restart store for page session tokens.
 *
 * The page shell is public (loopback + Host/Origin checked) and only carries a
 * 60s one-time nonce; it trades that nonce for a short-lived session token via
 * `POST /api/session`. Previously that session token lived only in process
 * memory, so every Service restart invalidated it and the page had to reload
 * for a fresh nonce.
 *
 * This store keeps the token valid across a restart by persisting *only* the
 * SHA-256 of the token plus its expiry (`sessions.json`). The plaintext token
 * is never written to disk, and verification re-hashes the incoming
 * `X-Plugin-Token` before comparing. A missing or corrupt file degrades to an
 * empty set (all sessions invalidated) rather than throwing.
 */

/** On-disk shape of `sessions.json`. `sessions` maps sha256hex -> expiresAt(ms). */
export interface SessionFile {
  version: number;
  sessions: Record<string, number>;
}

export type SessionReason = "missing_token" | "unknown_token" | "expired_token";

export interface SessionVerifyResult {
  ok: boolean;
  reason?: SessionReason;
}

export interface SessionStoreOptions {
  /** Lifetime applied to a freshly issued token. */
  ttlMs: number;
  /** Hard cap on live sessions; oldest is evicted past this. Default 128. */
  max?: number;
  /** Injectable clock (epoch ms). Default Date.now. */
  now?: () => number;
}

const EMPTY_FILE: SessionFile = { version: 1, sessions: {} };
const HASH_RE = /^[0-9a-f]{64}$/;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class SessionStore {
  private sessions = new Map<string, number>();
  private readonly path: string;
  private readonly opts: SessionStoreOptions;

  constructor(path: string, opts: SessionStoreOptions) {
    this.path = path;
    this.opts = opts;
  }

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get max(): number {
    return this.opts.max ?? 128;
  }

  /** Number of live (non-expired) sessions currently held. */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * Load persisted hashes from disk, dropping anything already expired.
   * Missing / unreadable / malformed file => empty set; never throws.
   */
  async load(): Promise<void> {
    const data = await readJson<SessionFile>(this.path, EMPTY_FILE);
    const at = this.now;
    const raw =
      data && typeof data === "object" && data.sessions && typeof data.sessions === "object"
        ? data.sessions
        : {};
    const next = new Map<string, number>();
    for (const [hash, expiresAt] of Object.entries(raw as Record<string, unknown>)) {
      // Keep only well-formed, still-valid entries; everything else is dropped.
      if (HASH_RE.test(hash) && typeof expiresAt === "number" && expiresAt > at) {
        next.set(hash, expiresAt);
      }
    }
    this.sessions = next;
  }

  /** Issue a fresh token and persist the (hash, expiry) set atomically. */
  async issue(): Promise<{ token: string; expiresAt: number }> {
    const at = this.now;
    const token = randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const expiresAt = at + this.opts.ttlMs;
    await withFileLock(this.path, async () => {
      this.sessions.set(hash, expiresAt);
      this.prune(at);
      await this.persist();
    });
    return { token, expiresAt };
  }

  /** Re-hash the supplied token and look it up; expired entries are dropped. */
  verify(token: string): SessionVerifyResult {
    if (!token) return { ok: false, reason: "missing_token" };
    const hash = hashToken(token);
    const expiresAt = this.sessions.get(hash);
    if (expiresAt === undefined) return { ok: false, reason: "unknown_token" };
    if (expiresAt <= this.now) {
      this.sessions.delete(hash);
      return { ok: false, reason: "expired_token" };
    }
    return { ok: true };
  }

  /** Drop expired entries, then evict oldest until under the cap. */
  private prune(at: number): void {
    for (const [hash, expiresAt] of this.sessions) {
      if (expiresAt <= at) this.sessions.delete(hash);
    }
    while (this.sessions.size > this.max) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }

  private async persist(): Promise<void> {
    const sessions: Record<string, number> = {};
    for (const [hash, expiresAt] of this.sessions) sessions[hash] = expiresAt;
    await writeJsonAtomic(this.path, { version: 1, sessions } satisfies SessionFile);
  }
}
