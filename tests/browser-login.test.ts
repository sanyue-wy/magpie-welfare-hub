import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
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

  test("a missing cookie store is reported as cookie_db_unreadable", async () => {
    dir = await tempDir("wh-no-cookies-");
    const paths = pathsFor(dir);
    await mkdir(paths.browserProfile, { recursive: true });
    let failure: any = null;
    try {
      await captureCredentials(paths, site("cat-none"), { timeoutMs: 1_000 });
    } catch (err) {
      failure = err;
    }
    expect(failure?.status).toBe(422);
    expect(failure?.code).toBe("cookie_db_unreadable");
  });

  test("a locked profile returns 409 browser_still_open after the short grace", async () => {
    dir = await tempDir("wh-lock-capture-");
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
      const started = Date.now();
      let failure: any = null;
      try {
        await captureCredentials(paths, site("cat-locked"), { timeoutMs: 900 });
      } catch (err) {
        failure = err;
      }
      expect(failure?.status).toBe(409);
      expect(failure?.code).toBe("browser_still_open");
      // It must stop after the grace, not wait blindly for 20 seconds.
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      holder.kill();
      await Bun.sleep(200);
    }
  }, 30_000);

  test("a host with no rows is no_matching_host", async () => {
    dir = await tempDir("wh-no-host-");
    const paths = pathsFor(dir);
    const key = crypto.getRandomValues(new Uint8Array(32));
    makeCookieDb(paths.browserProfile, [["other.example", "session", Buffer.from("v10deadbeef", "hex")]]);
    let failure: any = null;
    try {
      await captureFromProfile(paths.browserProfile, site("cat-other"), { aesKey: key, timeoutMs: 1_000 });
    } catch (err) {
      failure = err;
    }
    expect(failure?.status).toBe(422);
    expect(failure?.code).toBe("no_matching_host");
  });

  test("only cf_clearance present is session_cookie_not_persisted", async () => {
    dir = await tempDir("wh-cf-only-");
    const paths = pathsFor(dir);
    const key = crypto.getRandomValues(new Uint8Array(32));
    makeCookieDb(paths.browserProfile, [["cat.example", "cf_clearance", Buffer.from("v10deadbeef", "hex")]]);
    let failure: any = null;
    try {
      await captureFromProfile(paths.browserProfile, site("cat-cf"), { aesKey: key, timeoutMs: 1_000 });
    } catch (err) {
      failure = err;
    }
    expect(failure?.status).toBe(422);
    expect(failure?.code).toBe("session_cookie_not_persisted");
  });

  test("a v20 auth cookie is v20_app_bound_encryption, even next to a v10 cf_clearance", async () => {
    dir = await tempDir("wh-v20-");
    const paths = pathsFor(dir);
    const key = crypto.getRandomValues(new Uint8Array(32));
    makeCookieDb(paths.browserProfile, [
      ["cat.example", "cf_clearance", "v10deadbeef"],
      ["cat.example", "session", Buffer.concat([Buffer.from("v20"), Buffer.alloc(40)])],
    ]);
    let failure: any = null;
    try {
      await captureFromProfile(paths.browserProfile, site("cat-v20"), { aesKey: key, timeoutMs: 1_000 });
    } catch (err) {
      failure = err;
    }
    expect(failure?.status).toBe(422);
    expect(failure?.code).toBe("v20_app_bound_encryption");
  });

  test("a v20 cf_clearance with a v10 session is not an error", async () => {
    dir = await tempDir("wh-cf-v20-");
    const paths = pathsFor(dir);
    const key = crypto.getRandomValues(new Uint8Array(32));
    const blob = await encryptV10(key, "cat.example", "ok-value");
    makeCookieDb(paths.browserProfile, [
      ["cat.example", "cf_clearance", Buffer.concat([Buffer.from("v20"), Buffer.alloc(40)])],
      ["cat.example", "session", blob],
    ]);
    const result = await captureFromProfile(paths.browserProfile, site("cat-mixed"), {
      aesKey: key,
      timeoutMs: 1_000,
    });
    expect(result.mgmt.cookie).toBe("session=ok-value");
  });

  test("decrypts a v10 Chromium cookie (SHA-256 host prefix + AES-256-GCM)", async () => {
    dir = await tempDir("wh-cookie-db-");
    const paths = pathsFor(dir);
    const key = crypto.getRandomValues(new Uint8Array(32));
    const blob = await encryptV10(key, "cat.example", "cookie-secret-value");
    makeCookieDb(paths.browserProfile, [["cat.example", "session", blob]]);

    const result = await captureFromProfile(paths.browserProfile, site("cat-db"), { aesKey: key });
    expect(result.mgmt.cookie).toBe("session=cookie-secret-value");
  });

  test("capture leaves no wh-cookie-* scratch directories behind", async () => {
    dir = await tempDir("wh-scratch-");
    const paths = pathsFor(dir);
    const key = crypto.getRandomValues(new Uint8Array(32));
    const blob = await encryptV10(key, "cat.example", "v");
    makeCookieDb(paths.browserProfile, [["cat.example", "session", blob]]);
    const { readdir } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const before = (await readdir(tmpdir())).filter((n) => n.startsWith("wh-cookie"));
    await captureFromProfile(paths.browserProfile, site("cat-scratch"), { aesKey: key });
    const after = (await readdir(tmpdir())).filter((n) => n.startsWith("wh-cookie"));
    expect(after).toEqual(before);
  });
});

async function encryptV10(key: Uint8Array, host: string, value: string): Promise<Buffer> {
  const digest = Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(host)));
  const plain = Buffer.concat([digest, Buffer.from(value)]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const imported = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const cipher = Buffer.from(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, imported, plain));
  return Buffer.concat([Buffer.from("v10"), Buffer.from(iv), cipher]);
}

function makeCookieDb(profileDir: string, rows: Array<[string, string, Buffer]>): void {
  const dir = join(profileDir, "Default", "Network");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "Cookies"));
  db.run("create table cookies (host_key text, name text, encrypted_value blob)");
  for (const [host, name, hex] of rows) {
    db.run("insert into cookies values (?, ?, ?)", [host, name, hex]);
  }
  db.close();
}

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
