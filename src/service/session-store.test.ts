import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type WelfareApp } from "./app.ts";
import { SessionStore, hashToken } from "./session-store.ts";

const T0 = 1_000_000;

async function tempFile(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "wh-session-"));
  return { dir, file: join(dir, "sessions.json") };
}

describe("SessionStore", () => {
  test("issues a token, persists only its sha256 + expiry, and verifies it", async () => {
    const { dir, file } = await tempFile();
    try {
      const store = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 });
      await store.load();
      const { token, expiresAt } = await store.issue();
      expect(typeof token).toBe("string");
      expect(token.length).toBeGreaterThan(20);
      expect(store.verify(token).ok).toBe(true);

      const raw = await readFile(file, "utf8");
      expect(raw).not.toContain(token); // never write the plaintext token
      const parsed = JSON.parse(raw);
      expect(parsed.version).toBe(1);
      expect(parsed.sessions[hashToken(token)]).toBe(expiresAt);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a token survives a restart (a fresh instance reloads it)", async () => {
    const { dir, file } = await tempFile();
    try {
      const first = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 });
      await first.load();
      const { token } = await first.issue();

      const second = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 });
      await second.load();
      expect(second.size).toBe(1);
      expect(second.verify(token).ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects an expired token (reason expired_token)", async () => {
    const { dir, file } = await tempFile();
    try {
      let t = T0;
      const store = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => t });
      await store.load();
      const { token } = await store.issue();
      t = T0 + 5000;
      const result = store.verify(token);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("expired_token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("load() drops entries that are already expired", async () => {
    const { dir, file } = await tempFile();
    try {
      const store = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 });
      await store.load();
      await store.issue();

      const later = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 + 5000 });
      await later.load();
      expect(later.size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a corrupt file degrades to an empty set without throwing", async () => {
    const { dir, file } = await tempFile();
    try {
      await writeFile(file, "{ not json", "utf8");
      const store = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 });
      await store.load();
      expect(store.size).toBe(0);
      expect(store.verify("anything").reason).toBe("unknown_token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a missing file degrades to an empty set", async () => {
    const { dir, file } = await tempFile();
    try {
      const store = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 });
      await store.load();
      expect(store.size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("enforces the cap (128)", async () => {
    const { dir, file } = await tempFile();
    try {
      const store = new SessionStore(file, { ttlMs: 1_000_000, max: 128, now: () => T0 });
      await store.load();
      for (let i = 0; i < 130; i++) await store.issue();
      expect(store.size).toBeLessThanOrEqual(128);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports missing vs unknown token reasons", async () => {
    const { dir, file } = await tempFile();
    try {
      const store = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 });
      await store.load();
      expect(store.verify("").reason).toBe("missing_token");
      expect(store.verify("definitely-not-a-token").reason).toBe("unknown_token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("atomic write leaves no .tmp file behind", async () => {
    const { dir, file } = await tempFile();
    try {
      const store = new SessionStore(file, { ttlMs: 1000, max: 128, now: () => T0 });
      await store.load();
      await store.issue();
      expect((await readdir(dir)).filter((f: string) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** Drive the real page handshake: GET / for a nonce, POST /api/session for a token. */
async function sessionToken(app: WelfareApp): Promise<string> {
  const base = `http://127.0.0.1:${app.port}`;
  const html = await (await fetch(`${base}/`)).text();
  const nonce = /name="welfare-nonce" content="([^"]+)"/.exec(html)?.[1];
  expect(nonce).toBeTruthy();
  const res = await fetch(`${base}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ nonce }),
  });
  expect(res.status).toBe(200);
  return (await res.json()).token as string;
}

describe("session persistence across a Service restart", () => {
  test("a session token issued before restart still authorizes after restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wh-session-"));
    try {
      const first = await createApp({ dataDir: dir, port: 0, startCatchup: false, hardenAcl: false });
      const token = await sessionToken(first);
      expect(token).not.toBe(first.token); // session token != master token

      // The plaintext token must never reach disk; only its hash is stored.
      const onDisk = await readFile(join(dir, "sessions.json"), "utf8");
      expect(onDisk).not.toContain(token);
      expect(JSON.parse(onDisk).sessions[hashToken(token)]).toBeGreaterThan(0);
      await first.close();

      // Restart against the same data dir: the session is still honoured.
      const second = await createApp({ dataDir: dir, port: 0, startCatchup: false, hardenAcl: false });
      try {
        const ok = await fetch(`http://127.0.0.1:${second.port}/api/sites`, {
          headers: { "X-Plugin-Token": token, Origin: "null" },
        });
        expect(ok.status).toBe(200);

        const bad = await fetch(`http://127.0.0.1:${second.port}/api/sites`, {
          headers: { "X-Plugin-Token": "definitely-not-a-session", Origin: "null" },
        });
        expect(bad.status).toBe(401);
      } finally {
        await second.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
