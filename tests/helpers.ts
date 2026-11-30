import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type AppOptions, type WelfareApp } from "../src/service/app.ts";

let counter = 0;

export async function tempDir(prefix = "wh-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export interface TestApp {
  app: WelfareApp;
  dir: string;
  cleanup(): Promise<void>;
}

export async function makeApp(opts: AppOptions = {}): Promise<TestApp> {
  const dir = opts.dataDir ?? (await tempDir());
  const app = await createApp({
    ...opts,
    dataDir: dir,
    port: 0,
    startCatchup: false,
    hardenAcl: false,
  });
  return {
    app,
    dir,
    async cleanup() {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export function base(app: WelfareApp): string {
  return `http://127.0.0.1:${app.port}`;
}

export async function api(
  app: WelfareApp,
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    token?: string;
    origin?: string | null;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: Headers; json: any }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const token = opts.token === undefined ? app.token : opts.token;
  if (token) headers["X-Plugin-Token"] = token;
  if (opts.origin !== undefined && opts.origin !== null) headers["Origin"] = opts.origin;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(base(app) + path, { method: opts.method ?? "GET", headers, body, redirect: "manual" });
  let json: any = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, headers: res.headers, json };
}

export async function createSite(app: WelfareApp, overrides: Record<string, unknown> = {}) {
  const id = (overrides.id as string) ?? `site${++counter}`;
  const body = {
    id,
    name: `Site ${id}`,
    origin: "https://example.com",
    siteType: "new-api",
    proto: "openai",
    deployTarget: "local_only",
    apiKey: "sk-test-1234567890abcdef",
    ...overrides,
  };
  const res = await api(app, "/api/sites", { method: "POST", body });
  if (res.status !== 201) throw new Error(`createSite failed ${res.status}: ${JSON.stringify(res.json)}`);
  return res.json.site as any;
}

/**
 * Create a site as manual_link, complete the required same-day dryRun, then
 * switch it to http_auto through the normal PATCH gate.
 */
export async function createAutoSite(app: WelfareApp, overrides: Record<string, unknown> = {}) {
  const site = await createSite(app, { checkinMode: "manual_link", ...overrides });
  const dry = await api(app, `/api/sites/${site.id}/checkin`, { method: "POST", body: {} });
  if (dry.status !== 200) throw new Error(`dryRun failed ${dry.status}: ${JSON.stringify(dry.json)}`);
  const patched = await api(app, `/api/sites/${site.id}`, {
    method: "PATCH",
    body: { checkinMode: "http_auto" },
  });
  if (patched.status !== 200) throw new Error(`switch to http_auto failed ${patched.status}: ${JSON.stringify(patched.json)}`);
  return patched.json.site as any;
}

export interface MockServer {
  url: string;
  port: number;
  requests: Array<{ method: string; path: string; headers: Record<string, string>; body: string }>;
  close(): Promise<void>;
}

export async function mockServer(
  handler: (req: Request, body: string) => Response | Promise<Response>,
): Promise<MockServer> {
  const requests: MockServer["requests"] = [];
  const server = (globalThis as any).Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req: Request) {
      const body = await req.text();
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => (headers[k] = v));
      requests.push({ method: req.method, path: new URL(req.url).pathname, headers, body });
      return handler(req, body);
    },
  });
  const port = Number(server.port);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    async close() {
      server.stop(true);
    },
  };
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
  stepMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}
