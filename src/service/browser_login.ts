import { access, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { MgmtCredential, Settings, Site } from "../shared/types.ts";
import type { Paths } from "../shared/paths.ts";
import { ApiError } from "./store.ts";

export type BrowserKind = "edge" | "chrome";

export interface BrowserCandidate {
  kind: BrowserKind;
  path: string;
}

export interface BrowserStatus {
  candidates: BrowserCandidate[];
  preferred: BrowserCandidate | null;
  profileDir: string;
  running: boolean;
  profileLocked: boolean;
}

export interface BrowserLaunch {
  pid: number | null;
  profileDir: string;
  debugPort: number | null;
  attached: boolean;
  kind?: BrowserKind | null;
  stub?: boolean;
}

interface Session {
  child: any;
  pid: number;
  port: number;
  profileDir: string;
}

const sessions = new Map<string, Session>();

export function browserCandidates(env: NodeJS.ProcessEnv = process.env): BrowserCandidate[] {
  const roots = [
    env["PROGRAMFILES(X86)"],
    env.PROGRAMFILES,
    env.LOCALAPPDATA,
  ].filter((x): x is string => !!x);
  const out: BrowserCandidate[] = [];
  for (const root of roots) {
    add(out, "edge", join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
    add(out, "chrome", join(root, "Google", "Chrome", "Application", "chrome.exe"));
  }
  return dedupe(out);
}

function add(out: BrowserCandidate[], kind: BrowserKind, path: string): void {
  out.push({ kind, path });
}

function dedupe(list: BrowserCandidate[]): BrowserCandidate[] {
  const seen = new Set<string>();
  return list.filter((c) => {
    const key = c.path.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function resolveBrowser(settings: Settings): Promise<BrowserCandidate | null> {
  const preferred = settings.browser.executablePath;
  if (preferred) {
    try {
      await access(preferred);
      const lower = preferred.toLowerCase();
      return { kind: lower.includes("msedge") ? "edge" : "chrome", path: preferred };
    } catch {}
  }
  const candidates = browserCandidates();
  const kind = settings.browser.kind;
  const ordered = kind === "auto" ? candidates : [
    ...candidates.filter((c) => c.kind === kind),
    ...candidates.filter((c) => c.kind !== kind),
  ];
  for (const candidate of ordered) {
    try {
      await access(candidate.path);
      return candidate;
    } catch {}
  }
  return null;
}

export async function browserStatus(paths: Paths, settings: Settings): Promise<BrowserStatus> {
  const candidates: BrowserCandidate[] = [];
  for (const candidate of browserCandidates()) {
    try {
      await access(candidate.path);
      candidates.push(candidate);
    } catch {}
  }
  const preferred = await resolveBrowser(settings);
  const profileDir = paths.browserProfile;
  return {
    candidates,
    preferred,
    profileDir,
    running: sessions.size > 0,
    profileLocked: await isProfileLocked(profileDir),
  };
}

/**
 * Chrome/Edge keep a SingletonLock while a profile is open. Probe by renaming
 * it and immediately restoring; EBUSY/EPERM means another process holds it.
 */
export async function isProfileLocked(profileDir: string): Promise<boolean> {
  for (const name of ["SingletonLock", "lockfile"]) {
    const lock = join(profileDir, name);
    try {
      await access(lock);
    } catch {
      continue;
    }
    const probe = `${lock}.${process.pid}.probe`;
    try {
      await rename(lock, probe);
      await rename(probe, lock);
      return false;
    } catch (err: any) {
      if (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES") return true;
      // Unknown error: treat as locked rather than risking a second profile.
      return true;
    }
  }
  return false;
}

/** Login mode: start the independent profile browser with a debugging port. */
export async function launchLogin(
  paths: Paths,
  settings: Settings,
  url: string,
  opts: { debug?: boolean } = {},
): Promise<BrowserLaunch> {
  const existing = sessions.get("login");
  if (existing && (await pidAlive(existing.pid))) {
    if (opts.debug === false) {
      throw new ApiError(409, "browser_profile_locked", "请先关闭插件浏览器窗口（登录窗口仍占用专用 Profile）");
    }
    return { pid: existing.pid, profileDir: existing.profileDir, debugPort: existing.port, attached: false };
  }
  await mkdir(paths.browserProfile, { recursive: true });
  const debug = opts.debug !== false;
  const portFile = join(paths.browserProfile, "DevToolsActivePort");

  // Tests and CI can set BROWSER_LOGIN_STUB=1: no real Edge/Chrome process is
  // started, but the profile and a pre-seeded DevToolsActivePort are still
  // usable for a mock CDP server.
  if (process.env.BROWSER_LOGIN_STUB === "1") {
    return {
      pid: null,
      profileDir: paths.browserProfile,
      debugPort: debug ? await readDevToolsPort(portFile) : null,
      attached: false,
      kind: null,
      stub: true,
    };
  }

  if (await isProfileLocked(paths.browserProfile)) {
    throw new ApiError(
      409,
      "browser_profile_locked",
      "请先关闭插件浏览器窗口（专用 Profile 正被占用）",
    );
  }
  const browser = await resolveBrowser(settings);
  if (!browser) {
    throw new ApiError(
      409,
      "browser_not_found",
      "未找到 Edge 或 Chrome；请安装浏览器，或在设置里填写浏览器可执行文件路径",
    );
  }
  if (debug) await rm(portFile, { force: true }).catch(() => {});

  const args = [
    `--user-data-dir=${paths.browserProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    ...(debug ? ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"] : []),
    url || "about:blank",
  ];
  const child = spawnDetached(browser.path, args);
  if (!child) throw new ApiError(500, "browser_spawn_failed", "浏览器启动失败");

  let port: number | null = null;
  if (debug) {
    port = await waitForDevToolsPort(portFile, settings.loginTimeoutMs);
    if (!port) {
      await closeChild(child);
      throw new ApiError(502, "browser_debug_unavailable", "浏览器登录窗口未开放调试端口；请重试");
    }
    sessions.set("login", { child, pid: child.pid ?? 0, port, profileDir: paths.browserProfile });
  }
  return {
    pid: child.pid ?? null,
    profileDir: paths.browserProfile,
    debugPort: port,
    attached: false,
    kind: browser.kind,
  };
}

/** Browser-assisted check-in: open the page with no debugging port, no capture. */
export async function launchAssist(paths: Paths, settings: Settings, url: string): Promise<BrowserLaunch> {
  return launchLogin(paths, settings, url, { debug: false });
}

export interface CaptureResult {
  mgmt: MgmtCredential;
  warnings: string[];
}

/**
 * Read cookies through the browser-level CDP endpoint and a user id through
 * page localStorage. Runtime.enable is deliberately never called.
 */
export async function captureCredentials(
  paths: Paths,
  site: Site,
  opts: { timeoutMs?: number } = {},
): Promise<CaptureResult> {
  const session = sessions.get("login");
  const port = session?.port ?? (await readDevToolsPort(join(paths.browserProfile, "DevToolsActivePort")));
  if (!port) {
    throw new ApiError(409, "browser_not_logged_in", "没有可用的浏览器登录会话；请先打开登录窗口");
  }
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const versionRes = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!versionRes.ok) throw new ApiError(502, "browser_cdp_failed", `浏览器调试端点返回 ${versionRes.status}`);
  const version: any = await versionRes.json();
  const browserWs = version?.webSocketDebuggerUrl;
  if (!browserWs) throw new ApiError(502, "browser_cdp_failed", "浏览器调试端点缺少 WebSocket 地址");

  const warnings: string[] = [];
  const cookies: Array<{ name: string; value: string; domain: string }> = [];
  const browser = await Cdp.connect(browserWs, timeoutMs);
  try {
    const result = await browser.send("Storage.getCookies", {});
    if (Array.isArray(result?.cookies)) cookies.push(...result.cookies);
  } finally {
    await browser.close();
  }

  let userId = "";
  try {
    const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const targets: any[] = await listRes.json();
    const page = targets.find((t) => {
      if (t?.type !== "page") return false;
      try {
        const target = new URL(String(t.url ?? ""));
        return !target.username && !target.password && target.origin === site.origin;
      } catch {
        return false;
      }
    });
    if (page?.webSocketDebuggerUrl) {
      const target = await Cdp.connect(page.webSocketDebuggerUrl, timeoutMs);
      try {
        // Runtime.enable is intentionally NOT called. Only the user id is read
        // from localStorage; the default capture stores Cookie only and never
        // calls GET/POST /api/user/token.
        const evaluated = await target.send("Runtime.evaluate", {
          expression:
            "(()=>{try{const u=JSON.parse(localStorage.getItem('user')||sessionStorage.getItem('user')||'null');return u?{id:u.id,userId:u.user_id}:null}catch{return null}})()",
          returnByValue: true,
        });
        const value = evaluated?.result?.value;
        if (value && typeof value === "object") {
          userId = String(value.id ?? value.userId ?? "");
        }
      } finally {
        await target.close();
      }
    }
  } catch (err: any) {
    warnings.push(`读取页面 localStorage 失败：${String(err?.message ?? err).slice(0, 120)}`);
  }

  const cookie = cookieHeaderFor(site.origin, cookies);
  if (!cookie) warnings.push("未捕获到站点 Cookie；请确认已在登录窗口完成登录");
  if (!userId) warnings.push("未捕获到用户 ID；个别站点可能要求 New-Api-User");

  await closeLoginBrowser(paths);
  return {
    mgmt: {
      ...(cookie ? { cookie } : {}),
      ...(userId ? { userId } : {}),
      updatedAt: new Date().toISOString(),
    },
    warnings,
  };
}

/**
 * Close the dedicated browser via CDP first (letting Chromium flush cookies),
 * then wait up to 5 seconds before force-killing the launched process.
 */
export async function closeLoginBrowser(paths?: Paths): Promise<void> {
  const session = sessions.get("login");
  const port = session?.port ?? (paths ? await readDevToolsPort(join(paths.browserProfile, "DevToolsActivePort")) : null);
  if (!port) {
    if (session) sessions.delete("login");
    return;
  }
  if (session) sessions.delete("login");
  try {
    const versionRes = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(2_000),
    });
    const version: any = await versionRes.json();
    if (version?.webSocketDebuggerUrl) {
      const cdp = await Cdp.connect(version.webSocketDebuggerUrl, 5_000);
      try {
        await cdp.send("Browser.close", {});
      } catch {}
      await cdp.close().catch(() => {});
    }
  } catch {}
  if (session) {
    await waitExit(session.child, 5_000);
    if (await pidAlive(session.pid)) await closeChild(session.child);
  }
}

/** Open a link with the Windows shell; the caller validates the URL. */
export async function openExternal(url: string): Promise<void> {
  if (process.platform !== "win32") {
    throw new ApiError(409, "open_external_unsupported", "当前平台不支持 explorer.exe");
  }
  const child = spawnDetached("explorer.exe", [url]);
  if (!child) throw new ApiError(500, "open_external_failed", "无法启动系统浏览器");
  child.unref?.();
}

function cookieHeaderFor(origin: string, cookies: Array<{ name: string; value: string; domain: string }>): string {
  let host = "";
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return "";
  }
  const pairs = cookies
    .filter((c) => {
      const domain = String(c.domain ?? "").toLowerCase().replace(/^\./, "");
      return domain === host || host.endsWith(`.${domain}`);
    })
    .filter((c) => c.name && c.value !== undefined)
    .map((c) => `${c.name}=${c.value}`);
  return pairs.join("; ");
}

function spawnDetached(exe: string, args: string[]): any {
  const bun = (globalThis as any).Bun;
  if (!bun?.spawn) return null;
  try {
    return bun.spawn([exe, ...args], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: false,
    });
  } catch {
    return null;
  }
}

async function waitForDevToolsPort(file: string, timeoutMs: number): Promise<number | null> {
  const limit = Date.now() + Math.min(Math.max(timeoutMs, 3_000), 30_000);
  while (Date.now() < limit) {
    const port = await readDevToolsPort(file);
    if (port) return port;
    await Bun.sleep(150);
  }
  return null;
}

async function readDevToolsPort(file: string): Promise<number | null> {
  try {
    const raw = await readFile(file, "utf8");
    const first = raw.split(/\r?\n/)[0]?.trim();
    const port = Number(first);
    return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null;
  } catch {
    return null;
  }
}

async function pidAlive(pid: number): Promise<boolean> {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitExit(child: any, timeoutMs: number): Promise<void> {
  const exited = child?.exited;
  if (!exited || typeof exited.then !== "function") return;
  await Promise.race([exited.catch(() => {}), Bun.sleep(timeoutMs)]);
}

async function closeChild(child: any): Promise<void> {
  try {
    child?.kill?.();
  } catch {}
}

class Cdp {
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  private constructor(private readonly ws: WebSocket) {}

  static async connect(url: string, timeoutMs: number): Promise<Cdp> {
    const ws = new WebSocket(url);
    const client = new Cdp(ws);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP 连接超时")), timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP 连接失败"));
      });
    });
    ws.addEventListener("message", (event: any) => {
      let msg: any;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const pending = client.pending.get(msg.id);
      if (!pending) return;
      client.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(String(msg.error.message ?? "CDP 错误")));
      else pending.resolve(msg.result);
    });
    return client;
  }

  send(method: string, params: Record<string, unknown>): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(String(err?.message ?? err)));
      }
    });
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {}
  }
}
