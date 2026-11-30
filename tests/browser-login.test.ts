import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  browserCandidates,
  browserStatus,
  captureCredentials,
  isProfileLocked,
  launchAssist,
  launchLogin,
  resolveBrowser,
} from "../src/service/browser_login.ts";
import { pathsFor } from "../src/shared/paths.ts";
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts";
import { json, tempDir } from "./helpers.ts";

let dir = "";

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  dir = "";
});

describe("browser resolution and profile lock probing", () => {
  test("builds stable Edge/Chrome candidates without duplicates", () => {
    const list = browserCandidates({
      LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
    } as any);
    expect(list.length).toBe(2);
    expect(list.map((c) => c.kind).sort()).toEqual(["chrome", "edge"]);
    expect(list.find((c) => c.kind === "edge")?.path).toContain("msedge.exe");
    expect(list.find((c) => c.kind === "chrome")?.path).toContain("chrome.exe");
  });

  test("honours an explicit executable path and infers its kind", async () => {
    dir = await tempDir("wh-browser-");
    const exe = join(dir, "msedge.exe");
    await writeFile(exe, "");
    const chosen = await resolveBrowser({
      ...DEFAULT_SETTINGS,
      browser: { kind: "chrome", executablePath: exe },
    });
    expect(chosen?.kind).toBe("edge");
    expect(chosen?.path).toBe(exe);
  });

  test("reports an unused independent profile as unlocked", async () => {
    dir = await tempDir("wh-profile-");
    const paths = pathsFor(dir);
    await mkdir(paths.browserProfile, { recursive: true });
    expect(await isProfileLocked(paths.browserProfile)).toBe(false);
    await writeFile(join(paths.browserProfile, "SingletonLock"), "host-12345");
    // A normal file can be renamed, so it is a stale lock, not a live one.
    expect(await isProfileLocked(paths.browserProfile)).toBe(false);
    const status = await browserStatus(paths, DEFAULT_SETTINGS);
    expect(status.profileDir).toBe(paths.browserProfile);
    expect(status.profileLocked).toBe(false);
    expect(status.running).toBe(false);
  });

  test("detects a live lockfile as occupied without scanning processes", async () => {
    dir = await tempDir("wh-lockfile-");
    const paths = pathsFor(dir);
    const lock = join(paths.browserProfile, "lockfile");
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, "held"), "x");
    const holder = Bun.spawn(["powershell", "-NoProfile", "-Command", "Start-Sleep -Seconds 20"], {
      cwd: lock,
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
    try {
      await Bun.sleep(900);
      expect(await isProfileLocked(paths.browserProfile)).toBe(true);
      let failure: any = null;
      try {
        await launchLogin(paths, DEFAULT_SETTINGS, "https://cat.example");
      } catch (err) {
        failure = err;
      }
      expect(failure?.status).toBe(409);
      expect(failure?.code).toBe("browser_profile_locked");
      expect(failure?.message).toContain("请先关闭插件浏览器窗口");
    } finally {
      holder.kill();
      await Bun.sleep(200);
    }
  }, 30_000);

  test("BROWSER_LOGIN_STUB avoids launching a real browser", async () => {
    dir = await tempDir("wh-stub-");
    const paths = pathsFor(dir);
    process.env.BROWSER_LOGIN_STUB = "1";
    try {
      const launch = await launchLogin(paths, DEFAULT_SETTINGS, "https://cat.example");
      expect(launch.stub).toBe(true);
      expect(launch.pid).toBeNull();
      expect(launch.debugPort).toBeNull();
      const assist = await launchAssist(paths, DEFAULT_SETTINGS, "https://cat.example/console/personal");
      expect(assist.debugPort).toBeNull();
      expect(assist.stub).toBe(true);
    } finally {
      delete process.env.BROWSER_LOGIN_STUB;
    }
  });

  test("captures cookies + userId over a mock CDP server and closes gently", async () => {
    dir = await tempDir("wh-cdp-");
    const paths = pathsFor(dir);
    await mkdir(paths.browserProfile, { recursive: true });
    const cdp = mockCdp();
    try {
      await writeFile(join(paths.browserProfile, "DevToolsActivePort"), `${cdp.port}\n/ws/browser`);
      process.env.BROWSER_LOGIN_STUB = "1";
      const result = await captureCredentials(paths, {
        id: "cat1",
        remoteId: "cat1",
        name: "Cat",
        origin: "https://cat.example",
        baseUrl: "https://cat.example",
        siteType: "new-api",
        proto: "openai",
        checkinMode: "manual_link",
        deployTarget: "local_only",
        quotaPerUsd: 500_000,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(result.mgmt.cookie).toBe("session=cookie-secret");
      expect(result.mgmt.cookie).not.toContain("other.com");
      expect(result.mgmt.userId).toBe("42");
      expect(result.mgmt.accessToken).toBeUndefined();
      expect(cdp.commands).toContain("Storage.getCookies");
      expect(cdp.commands).toContain("Runtime.evaluate");
      expect(cdp.commands).toContain("Browser.close");
      expect(cdp.commands).not.toContain("Runtime.enable");
      expect(cdp.httpPaths.some((p) => p.includes("/api/user/token"))).toBe(false);
    } finally {
      delete process.env.BROWSER_LOGIN_STUB;
      cdp.server.stop(true);
    }
  });

  test("capture ignores a page target whose origin only shares a prefix", async () => {
    dir = await tempDir("wh-browser-");
    const paths = pathsFor(dir);
    await mkdir(paths.browserProfile, { recursive: true });
    const cdp = mockCdp("https://cat.example.evil.test/console");
    try {
      await writeFile(join(paths.browserProfile, "DevToolsActivePort"), `${cdp.port}\n/ws/browser`);
      process.env.BROWSER_LOGIN_STUB = "1";
      const result = await captureCredentials(paths, {
        id: "cat2",
        remoteId: "cat2",
        name: "Cat",
        origin: "https://cat.example",
        baseUrl: "https://cat.example",
        siteType: "new-api",
        proto: "openai",
        checkinMode: "manual_link",
        deployTarget: "local_only",
        quotaPerUsd: 500_000,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      expect(result.mgmt.cookie).toBe("session=cookie-secret");
      expect(result.mgmt.userId).toBeUndefined();
      expect(cdp.commands).not.toContain("Runtime.evaluate");
    } finally {
      delete process.env.BROWSER_LOGIN_STUB;
      cdp.server.stop(true);
    }
  });
});

function mockCdp(targetUrl = "https://cat.example/console"): { server: any; port: number; commands: string[]; httpPaths: string[] } {
  const commands: string[] = [];
  const httpPaths: string[] = [];
  let server: any;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req: Request, srv: any) {
      const path = new URL(req.url).pathname;
      httpPaths.push(path);
      if (path === "/json/version") {
        return json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/ws/browser` });
      }
      if (path === "/json/list") {
        return json([
          {
            type: "page",
            url: targetUrl,
            webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/ws/page`,
          },
        ]);
      }
      if (path === "/ws/browser" || path === "/ws/page") {
        const ok = srv.upgrade(req, { data: { kind: path.endsWith("browser") ? "browser" : "page" } });
        return ok ? undefined : new Response("upgrade failed", { status: 500 });
      }
      return new Response("", { status: 404 });
    },
    websocket: {
      message(ws: any, raw: any) {
        const msg = JSON.parse(String(raw));
        commands.push(msg.method);
        if (msg.method === "Storage.getCookies") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                cookies: [
                  { name: "session", value: "cookie-secret", domain: ".cat.example" },
                  { name: "other", value: "should-not-leak", domain: ".other.com" },
                ],
              },
            }),
          );
        } else if (msg.method === "Runtime.evaluate") {
          ws.send(JSON.stringify({ id: msg.id, result: { result: { type: "object", value: { id: 42 } } } }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      },
    },
  });
  return { server, port: Number(server.port), commands, httpPaths };
}
