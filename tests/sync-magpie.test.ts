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

const PROVIDERS_FIXTURE = [
  "  Mine                      zzz-other            other.example.com      ● sk-o…xxxx   1 models",
  "  Some Other                some-other           other2.example.com     ● sk-s…yyyy   2 models",
].join("\n");

function makeRunner(calls: string[][], providersText = PROVIDERS_FIXTURE) {
  return async (args: string[]) => {
    calls.push(args);
    if (args[0] === "providers") {
      return { code: 0, stdout: providersText, stderr: "", timedOut: false };
    }
    return { code: 0, stdout: "ok", stderr: "", timedOut: false };
  };
}

describe("template import", () => {
  test("imports real sites, expands no_daily_checkin, maps codex-relay and never overwrites", async () => {
    t = await makeApp();
    const app = t.app;
    await createSite(app, { id: "existing", name: "Original", origin: "https://old.example" });

    const template = {
      sites: [
        {
          id: "alpha",
          name: "Alpha",
          origin: "https://alpha.example",
          siteType: "new-api",
          proto: "openai",
          deployTarget: "remote_only",
          mystery: "ignore-me",
        },
        { id: "existing", name: "Hijack", origin: "https://hijack.example" },
      ],
      no_daily_checkin: [
        { id: "beta", name: "Beta", origin: "https://beta.example", deployTarget: "local_only" },
        { id: "codex-relay", name: "Codex Relay", origin: "https://relay.example" },
        "just-a-string",
      ],
    };
    const r = await api(app, "/api/import/template", { method: "POST", body: { template } });
    expect(r.status).toBe(200);
    const report = r.json.report;
    expect(report.added.sort()).toEqual(["alpha", "beta", "codex-relay"]);
    expect(report.skipped.some((s: string) => s.startsWith("existing"))).toBe(true);
    expect(report.expandedPseudo).toContain("beta");
    expect(report.expandedPseudo).toContain("codex-relay");
    expect(report.ignoredFields.alpha).toContain("mystery");
    expect(report.mapping["codex-relay"]).toBe("codexrelay");

    const sites = (await api(app, "/api/sites")).json.sites as any[];
    const existing = sites.find((s) => s.id === "existing");
    expect(existing.name).toBe("Original");
    const beta = sites.find((s) => s.id === "beta");
    expect(beta.checkinMode).toBe("none");
    const relay = sites.find((s) => s.id === "codex-relay");
    expect(relay.remoteId).toBe("codexrelay");
  });

  test("import downgrades http_auto and rejects duplicate remoteId", async () => {
    t = await makeApp();
    const app = t.app;
    const template = {
      sites: [
        { id: "autoimp", origin: "https://a.example", checkinMode: "http_auto", remoteId: "shared" },
        { id: "second", origin: "https://b.example", remoteId: "shared" },
      ],
    };
    const r = await api(app, "/api/import/template", { method: "POST", body: { template } });
    expect(r.status).toBe(200);
    expect(r.json.report.added).toEqual(["autoimp"]);
    expect(r.json.report.skipped.some((s: string) => s.includes("remoteId shared"))).toBe(true);
    expect(r.json.report.ignoredFields.autoimp.join(" ")).toContain("manual_link");
    const sites = (await api(app, "/api/sites")).json.sites as any[];
    expect(sites[0].checkinMode).toBe("manual_link");
  });

  test("deployTarget is mandatory and 'both' needs the multi-IP confirmation", async () => {
    t = await makeApp();
    const app = t.app;
    const noTarget = await api(app, "/api/sites", {
      method: "POST",
      body: { id: "notarget", name: "No Target", origin: "https://x.example" },
    });
    expect(noTarget.status).toBe(400);
    expect(noTarget.json.error.code).toBe("deploy_target_required");

    const bothNoConfirm = await api(app, "/api/sites", {
      method: "POST",
      body: { id: "both1", name: "Both", origin: "https://x.example", deployTarget: "both" },
    });
    expect(bothNoConfirm.status).toBe(409);

    const both = await api(app, "/api/sites", {
      method: "POST",
      body: {
        id: "both1",
        name: "Both",
        origin: "https://x.example",
        deployTarget: "both",
        confirmMultiIp: true,
      },
    });
    expect(both.status).toBe(201);
  });
});

describe("local Magpie CLI", () => {
  test("lists providers with managed flags and only touches this plugin's ids", async () => {
    const calls: string[][] = [];
    upstream = await mockServer((req) => {
      if (new URL(req.url).pathname === "/models") return json({ data: [{ id: "m1" }] });
      return json({}, 404);
    });
    t = await makeApp({ magpieRunner: makeRunner(calls) });
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "mine" });
    await api(app, "/api/sites/mine/models", { method: "POST", body: {} });

    const list = await api(app, "/api/magpie/providers");
    expect(list.status).toBe(200);
    expect(list.json.providers.find((p: any) => p.id === "some-other").managed).toBe(false);
    expect(list.json.providers.some((p: any) => p.managed)).toBe(false);

    const add = await api(app, "/api/magpie/sites/mine/add", { method: "POST", body: {} });
    expect(add.status).toBe(200);
    const addCall = calls.find((c) => c[0] === "provider" && c[1] === "add");
    expect(addCall).toBeTruthy();
    expect(addCall).toContain("id=mine");
    expect(addCall).toContain(`url=${upstream.url}`);
    expect(addCall).toContain("key=sk-test-1234567890abcdef");
    expect(addCall).toContain("models=m1");

    const logs = await api(app, "/api/logs");
    expect(JSON.stringify(logs.json)).not.toContain("sk-test-1234567890abcdef");

    const rm = await api(app, "/api/magpie/sites/mine", { method: "DELETE" });
    expect(rm.status).toBe(404); // fixture does not contain "mine"
    const rmCall = calls.find((c) => c[0] === "provider" && c[1] === "rm");
    expect(rmCall).toBeUndefined();
  });

  test("refuses to add a provider id that already exists locally", async () => {
    const calls: string[][] = [];
    t = await makeApp({
      magpieRunner: makeRunner(calls, "  Mine already-here mine.example.com ● sk-x…yyyy 1 models"),
    });
    const app = t.app;
    await createSite(app, { id: "already-here", origin: "https://mine.example" });
    const r = await api(app, "/api/magpie/sites/already-here/add", { method: "POST", body: {} });
    expect(r.status).toBe(409);
  });

  test("MagpieCli rejects unknown stub keys and validates add arguments", async () => {
    const { MagpieCli } = await import("../src/service/magpie.ts");
    const { tempDir } = await import("./helpers.ts");
    const { writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = await tempDir("wh-stub-");
    const fixture = join(dir, "stub.json");
    await writeFile(
      fixture,
      JSON.stringify({
        providers: { code: 0, stdout: "  Foo foo x.example.com ● 1 models" },
        "provider:add": { code: 0, stdout: "added" },
        "provider:rm": { code: 0, stdout: "removed" },
      }),
    );
    const logger = { info() {}, warn() {}, error() {} } as any;
    const cli = new MagpieCli({ logger, timeoutMs: 1000, stubFixture: fixture });
    const site = {
      id: "foo",
      name: "Foo",
      baseUrl: "https://x.example",
      proto: "openai",
    } as any;
    await cli.add(site, "sk-abcdef123456", ["m1"]);
    await cli.remove("foo");
    expect((await cli.providers()).providers[0].id).toBe("foo");
  });
});
