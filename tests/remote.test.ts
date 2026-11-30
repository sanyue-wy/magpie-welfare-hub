import { afterEach, describe, expect, test } from "bun:test";
import { makeApp, mockServer, json, api, createSite, type TestApp, type MockServer } from "./helpers.ts";
import { syncSite } from "../src/service/remote.ts";
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts";

let t: TestApp | null = null;
let downstream: MockServer | null = null;
let remote: MockServer | null = null;

afterEach(async () => {
  if (downstream) await downstream.close();
  if (remote) await remote.close();
  if (t) await t.cleanup();
  downstream = null;
  remote = null;
  t = null;
});

async function setup() {
  downstream = await mockServer((req) => {
    if (new URL(req.url).pathname === "/models") return json({ data: [{ id: "m1" }] });
    return json({}, 404);
  });
  remote = await mockServer((req) => {
    const p = new URL(req.url).pathname;
    if (p === "/api/channels/sync") return json({ ok: true, id: "whatever", action: "created" });
    if (req.method === "DELETE" && p === "/api/sites/preset") return json({ error: "preset channel" }, 409);
    if (req.method === "DELETE" && p === "/api/sites/gone") return json({ error: "missing" }, 404);
    if (req.method === "DELETE") return json({ error: "boom" }, 500);
    return json({}, 404);
  });
  t = await makeApp({
    // Test-only DNS: sites must use a public https baseUrl for remote sync,
    // while model probing must reach the local mock upstream.
    fetchImpl: (async (input: any, init?: any) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(raw);
      if (u.hostname.endsWith(".example.com")) {
        return fetch(downstream!.url + u.pathname + u.search, init);
      }
      return fetch(input, init);
    }) as typeof fetch,
  });
  const app = t.app;
  await api(app, "/api/settings", {
    method: "PUT",
    body: {
      remoteToken: "remote-secret-token-xyz",
      remote: { baseUrl: remote.url, connect: true, sshHost: "TestHost", localPort: 13431, remotePort: 3431 },
    },
  });
  return { app, origin: downstream.url, remoteUrl: remote.url, remote };
}

describe("remote sync contract", () => {
  test("pushes exactly the documented body, header only, and never logs the key", async () => {
    const { app, origin, remote } = await setup();
    await createSite(app, {
      origin,
      id: "relay1",
      name: "Relay One",
      remoteId: "relay1",
      baseUrl: "https://relay.example.com",
      proto: "openai",
      deployTarget: "remote_only",
    });
    await api(app, "/api/sites/relay1/models", { method: "POST", body: {} });

    const r = await api(app, "/api/remote/sync/relay1", { method: "POST", body: {} });
    expect(r.status).toBe(200);
    expect(r.json.result.ok).toBe(true);
    expect(r.json.result.action).toBe("created");

    const req = remote.requests[0];
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/api/channels/sync");
    expect(req.headers["x-welfare-token"]).toBe("remote-secret-token-xyz");
    expect(req.headers["cookie"]).toBeUndefined();
    const body = JSON.parse(req.body);
    expect(body).toEqual({
      id: "relay1",
      name: "Relay One",
      baseUrl: "https://relay.example.com",
      apiKey: "sk-test-1234567890abcdef",
      proto: "openai",
      models: ["m1"],
      connect: true,
    });
    expect(r.json).not.toHaveProperty("result.apiKey");

    const logs = await api(app, "/api/logs", { query: { limit: 200 } });
    const text = JSON.stringify(logs.json);
    expect(text).not.toContain("sk-test-1234567890abcdef");
    expect(text).not.toContain("remote-secret-token-xyz");
  });

  test("delete maps 409 to a clear preset-channel message and 404 to idempotent success", async () => {
    const { app, origin } = await setup();
    await createSite(app, { origin, id: "preset", remoteId: "preset", deployTarget: "remote_only" });
    const preset = await api(app, "/api/remote/sites/preset", { method: "DELETE" });
    expect(preset.status).toBe(409);
    expect(preset.json.error.code).toBe("remote_preset");
    expect(preset.json.error.message).toContain("预设");

    await createSite(app, { origin, id: "gone", remoteId: "gone", deployTarget: "remote_only" });
    const gone = await api(app, "/api/remote/sites/gone", { method: "DELETE" });
    expect(gone.status).toBe(200);
    expect(gone.json.result.status).toBe(404);
  });

  test("rejects deployTarget without remote, non-https, private hosts and missing catalogs", async () => {
    const { app, origin } = await setup();
    await createSite(app, { origin, id: "localonly", deployTarget: "local_only" });
    expect((await api(app, "/api/remote/sync/localonly", { method: "POST", body: {} })).status).toBe(409);

    const plain = await api(app, "/api/sites", {
      method: "POST",
      body: {
        id: "plainhttp",
        name: "Plain HTTP",
        origin,
        baseUrl: "http://relay.example.com",
        deployTarget: "remote_only",
        apiKey: "sk-test-1234567890abcdef",
      },
    });
    expect(plain.status).toBe(400);
    expect(plain.json.error.message).toContain("https");

    await createSite(app, {
      origin,
      id: "private",
      baseUrl: "https://127.0.0.1",
      deployTarget: "remote_only",
    });
    const priv = await api(app, "/api/remote/sync/private", { method: "POST", body: {} });
    expect(priv.status).toBe(400);

    await createSite(app, {
      origin,
      id: "unhealthy",
      baseUrl: "https://relay2.example.com",
      deployTarget: "remote_only",
    });
    const unhealthy = await api(app, "/api/remote/sync/unhealthy", { method: "POST", body: {} });
    expect(unhealthy.status).toBe(409);
    expect(unhealthy.json.error.code).toBe("remote_catalog_missing");
  });

  test("never pushes a management token when only mgmt exists", async () => {
    const { app, origin } = await setup();
    await createSite(app, {
      origin,
      id: "mgmt-only",
      apiKey: undefined,
      accessToken: "management-token-only",
      deployTarget: "remote_only",
      baseUrl: "https://relay3.example.com",
    });
    const r = await api(app, "/api/remote/sync/mgmt-only", { method: "POST", body: {} });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("api_key_missing");
    expect(remote!.requests.filter((x) => x.path === "/api/channels/sync").length).toBe(0);
  });
});

describe("ssh tunnel lifecycle", () => {
  test("syncSite itself rejects a non-https baseUrl", async () => {
    const deps = {
      logger: { info() {}, warn() {}, error() {} } as any,
      fetchImpl: fetch,
      settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
    };
    const site: any = {
      id: "plain",
      remoteId: "plain",
      name: "Plain",
      baseUrl: "http://relay.example.com",
      proto: "openai",
      deployTarget: "remote_only",
    };
    let caught: any = null;
    try {
      await syncSite(deps, site, "sk-test-abcdef", ["m1"], "tok");
    } catch (err) {
      caught = err;
    }
    expect(caught?.status).toBe(400);
    expect(String(caught?.message)).toContain("https");
  });

  test("spawns the injected tunnel, syncs, and always closes it", async () => {
    downstream = await mockServer((req) => {
      if (new URL(req.url).pathname === "/api/channels/sync") return json({ ok: true, action: "updated" });
      return json({}, 404);
    });
    let closed = false;
    let opened = 0;
    const deps = {
      logger: { info() {}, warn() {}, error() {} } as any,
      fetchImpl: fetch,
      settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
      openTunnel: async () => {
        opened++;
        return {
          baseUrl: downstream!.url,
          async close() {
            closed = true;
          },
        };
      },
    };
    const site: any = {
      id: "tunnel",
      remoteId: "tunnel",
      name: "Tunnel",
      baseUrl: "https://relay.example.com",
      proto: "openai",
      deployTarget: "remote_only",
    };
    const r = await syncSite(deps, site, "sk-test-abcdef", ["m1"], "tok");
    expect(r.ok).toBe(true);
    expect(opened).toBe(1);
    expect(closed).toBe(true);
  });
});
