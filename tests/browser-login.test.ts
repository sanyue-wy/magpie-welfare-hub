import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  browserCandidates,
  browserStatus,
  captureCredentials,
  captureFromProfile,
  isProfileLocked,
  launchAssist,
  launchLogin,
  resolveBrowser,
} from "../src/service/browser_login.ts";
import { pathsFor } from "../src/shared/paths.ts";
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts";
import { tempDir } from "./helpers.ts";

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

  test("capture reports the not-logged-in state when no cookie store exists", async () => {
    dir = await tempDir("wh-still-open-");
    const paths = pathsFor(dir);
    await mkdir(paths.browserProfile, { recursive: true });
    let failure: any = null;
    try {
      await captureCredentials(paths, site("cat-open"), { timeoutMs: 1_000 });
    } catch (err) {
      failure = err;
    }
    expect(failure?.status).toBe(409);
    expect(failure?.code).toBe("browser_not_logged_in");
  });

  test("capture reports a missing profile cookie store instead of inventing one", async () => {
    dir = await tempDir("wh-no-cookies-");
    const paths = pathsFor(dir);
    await mkdir(paths.browserProfile, { recursive: true });
    let failure: any = null;
    try {
      await captureCredentials(paths, site("cat-none"), { timeoutMs: 1_000 });
    } catch (err) {
      failure = err;
    }
    expect(failure?.status).toBe(409);
    expect(failure?.code).toBe("browser_not_logged_in");
  });

  test("decrypts a v10 Chromium cookie (SHA-256 host prefix + AES-256-GCM)", async () => {
    dir = await tempDir("wh-cookie-db-");
    const paths = pathsFor(dir);
    await mkdir(join(paths.browserProfile, "Default", "Network"), { recursive: true });
    const key = crypto.getRandomValues(new Uint8Array(32));
    const host = "cat.example";
    const value = "cookie-secret-value";
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(host)));
    const plain = Buffer.concat([digest, Buffer.from(value)]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const subtle = crypto.subtle;
    const imported = await subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
    const cipher = Buffer.from(await subtle.encrypt({ name: "AES-GCM", iv }, imported, plain));
    const blob = Buffer.concat([Buffer.from("v10"), Buffer.from(iv), cipher]);

    const db = new Database(join(paths.browserProfile, "Default", "Network", "Cookies"));
    db.run("create table cookies (host_key text, name text, encrypted_value blob)");
    db.run("insert into cookies values (?, ?, ?)", [host, "session", blob]);
    db.close();

    const result = await captureFromProfile(paths.browserProfile, site("cat-db"), { aesKey: key });
    expect(result.mgmt.cookie).toBe(`session=${value}`);
  });
});

function site(id: string) {
  return {
    id,
    remoteId: id,
    name: "Cat",
    origin: "https://cat.example",
    baseUrl: "https://cat.example",
    siteType: "new-api" as const,
    proto: "openai" as const,
    checkinMode: "manual_link" as const,
    deployTarget: "local_only" as const,
    quotaPerUsd: 500_000,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}
