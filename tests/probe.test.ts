import { afterEach, describe, expect, test } from "bun:test";
import { makeApp, mockServer, json, api, createSite, type TestApp, type MockServer } from "./helpers.ts";

let t: TestApp | null = null;
let upstream: MockServer | null = null;

afterEach(async () => {
  if (upstream) await upstream.close();
  if (t) await t.cleanup();
  upstream = null;
  t = null;
});

async function setup(handler: (req: Request, body: string) => Response | Promise<Response>, now?: () => number) {
  upstream = await mockServer(handler);
  t = await makeApp({ now });
  return { app: t.app, origin: upstream.url, upstream };
}

describe("model listing by protocol", () => {
  test("openai uses Bearer and falls back to /v1/models on 404", async () => {
    const { app, origin, upstream } = await setup((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/models") return json({ error: "not found" }, 404);
      if (p === "/v1/models") return json({ data: [{ id: "gpt-4o-mini" }] });
      return json({}, 404);
    });
    await createSite(app, { origin, id: "oai", proto: "openai" });
    const r = await api(app, "/api/sites/oai/models", { method: "POST", body: {} });
    expect(r.status).toBe(200);
    expect(r.json.models).toEqual(["gpt-4o-mini"]);
    const calls = upstream.requests;
    expect(calls[0].path).toBe("/models");
    expect(calls[1].path).toBe("/v1/models");
    expect(calls[1].headers["authorization"]).toBe("Bearer sk-test-1234567890abcdef");
  });

  test("anthropic sends x-api-key and anthropic-version", async () => {
    const { app, origin, upstream } = await setup((req) => {
      if (new URL(req.url).pathname === "/models") return json({ data: [{ id: "claude-3" }] });
      return json({}, 404);
    });
    await createSite(app, { origin, id: "ant", proto: "anthropic" });
    const r = await api(app, "/api/sites/ant/models", { method: "POST", body: {} });
    expect(r.json.models).toEqual(["claude-3"]);
    expect(upstream.requests[0].headers["x-api-key"]).toBe("sk-test-1234567890abcdef");
    expect(upstream.requests[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(upstream.requests[0].headers["authorization"]).toBeUndefined();
  });

  test("gemini uses /v1beta/models and x-goog-api-key, stripping models/ prefix", async () => {
    const { app, origin, upstream } = await setup((req) => {
      if (new URL(req.url).pathname === "/v1beta/models") {
        return json({ models: [{ name: "models/gemini-2.0-flash" }] });
      }
      return json({}, 404);
    });
    await createSite(app, { origin, id: "gem", proto: "gemini" });
    const r = await api(app, "/api/sites/gem/models", { method: "POST", body: {} });
    expect(r.json.models).toEqual(["gemini-2.0-flash"]);
    expect(upstream.requests[0].path).toBe("/v1beta/models");
    expect(upstream.requests[0].headers["x-goog-api-key"]).toBe("sk-test-1234567890abcdef");
  });
});

describe("24-hour health window", () => {
  test("a successful model fetch is healthy for 24h, then stale", async () => {
    let clock = Date.parse("2026-05-01T12:00:00+08:00");
    const { app, origin } = await setup(
      () => json({ data: [{ id: "m1" }] }),
      () => clock,
    );
    await createSite(app, { origin, id: "health" });
    const list = await api(app, "/api/sites/health/models", { method: "POST", body: {} });
    expect(list.json.health.healthy).toBe(true);

    clock += 23 * 3_600_000;
    const still = await api(app, "/api/sites");
    expect(still.json.sites[0].health.healthy).toBe(true);

    clock += 2 * 3_600_000; // 25h after the success
    const stale = await api(app, "/api/sites");
    expect(stale.json.sites[0].health.healthy).toBe(false);
  });
});

describe("minimal token probe rate limit", () => {
  test("manual confirm is required and the 4th probe in an hour returns 429", async () => {
    let chatCalls = 0;
    const { app, origin } = await setup((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/models" || p === "/v1/models") return json({ data: [{ id: "gpt-x" }] });
      if (p === "/v1/chat/completions") {
        chatCalls++;
        return json({ choices: [{ message: { content: "p" } }] });
      }
      return json({}, 404);
    });
    await createSite(app, { origin, id: "probe" });
    await api(app, "/api/sites/probe/models", { method: "POST", body: {} });

    const noConfirm = await api(app, "/api/sites/probe/probe", { method: "POST", body: {} });
    expect(noConfirm.status).toBe(409);

    for (let i = 0; i < 3; i++) {
      const ok = await api(app, "/api/sites/probe/probe", { method: "POST", body: { confirm: true } });
      expect(ok.status).toBe(200);
      expect(ok.json.result.ok).toBe(true);
    }
    const fourth = await api(app, "/api/sites/probe/probe", { method: "POST", body: { confirm: true } });
    expect(fourth.status).toBe(429);
    expect(fourth.json.error.detail.retryAfter).toBeGreaterThan(0);
    expect(chatCalls).toBe(3);
  });

  test("an insufficient-quota response marks the site zeroed and unhealthy", async () => {
    const { app, origin } = await setup((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/models" || p === "/v1/models") return json({ data: [{ id: "gpt-x" }] });
      if (p === "/v1/chat/completions") return json({ error: "insufficient quota" }, 402);
      return json({}, 404);
    });
    await createSite(app, { origin, id: "zero" });
    await api(app, "/api/sites/zero/models", { method: "POST", body: {} });
    const r = await api(app, "/api/sites/zero/probe", { method: "POST", body: { confirm: true } });
    expect(r.json.result.ok).toBe(false);
    expect(r.json.health.zeroed).toBe(true);
    expect(r.json.health.healthy).toBe(false);
  });
});
