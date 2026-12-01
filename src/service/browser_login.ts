import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { MgmtCredential, Settings, Site, SiteType } from "../shared/types.ts";
import type { Paths } from "../shared/paths.ts";
import { runProcess } from "../shared/process.ts";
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
  /** Always null: the login window never opens a debugging port. */
  debugPort: null;
  attached: boolean;
  kind?: BrowserKind | null;
  stub?: boolean;
}

interface Session {
  child: any;
  pid: number;
  profileDir: string;
}

const sessions = new Map<string, Session>();

export function browserCandidates(env: NodeJS.ProcessEnv = process.env): BrowserCandidate[] {
  const roots = [
    env["PROGRAMFILES(X86)"],
    env.PROGRAMFILES,
    env.LOCALAPPDATA,
  ].filter((x): x is string => Boolean(x));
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

/**
 * Open the dedicated-profile browser with NO debugging port.
 *
 * Any Chromium started with `--remote-debugging-port` (or `-pipe`) exposes
 * `navigator.webdriver === true` to page script; Cloudflare Turnstile reads
 * that and rejects the challenge. Leaving the debug endpoint off is the only
 * way the login window looks like an ordinary browser, so capture works by
 * reading the profile's cookie store after the window is closed.
 */
export async function launchLogin(
  paths: Paths,
  settings: Settings,
  url: string,
): Promise<BrowserLaunch> {
  const existing = sessions.get("login");
  if (existing && (await pidAlive(existing.pid))) {
    return { pid: existing.pid, profileDir: existing.profileDir, debugPort: null, attached: true };
  }
  await mkdir(paths.browserProfile, { recursive: true });

  // Tests and CI can set BROWSER_LOGIN_STUB=1: no real Edge/Chrome process is
  // started, but the profile is still usable for a mock cookie store.
  if (process.env.BROWSER_LOGIN_STUB === "1") {
    return { pid: null, profileDir: paths.browserProfile, debugPort: null, attached: false, kind: null, stub: true };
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

  const args = [
    `--user-data-dir=${paths.browserProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    // Keep the window from lingering in the background after it is closed:
    // a background process keeps the cookie database locked and blocks capture.
    "--disable-background-mode",
    url || "about:blank",
  ];
  const child = spawnDetached(browser.path, args);
  if (!child) throw new ApiError(500, "browser_spawn_failed", "浏览器启动失败");

  sessions.set("login", { child, pid: child.pid ?? 0, profileDir: paths.browserProfile });
  return { pid: child.pid ?? null, profileDir: paths.browserProfile, debugPort: null, attached: false, kind: browser.kind };
}

/** Browser-assisted check-in: open the page, no capture. Same plain launch. */
export async function launchAssist(paths: Paths, settings: Settings, url: string): Promise<BrowserLaunch> {
  return launchLogin(paths, settings, url);
}

export interface CaptureResult {
  mgmt: MgmtCredential;
  warnings: string[];
}

interface ProfileCookie {
  hostKey: string;
  name: string;
  value: string;
}

/** Raw row as stored in the profile: values stay encrypted until checked. */
interface CookieRow {
  hostKey: string;
  name: string;
  /** Lower-case hex of `encrypted_value`. */
  encrypted: string;
}

/**
 * Login cookies per backend. A host that only has `cf_clearance` (or similar
 * anti-bot cookies) is *not* logged in, even though it has rows in the store.
 */
const AUTH_COOKIE_NAMES: Record<string, string[]> = {
  "new-api": ["session"],
  xingchiapi: [],
  "one-api": ["session"],
  veloera: ["session"],
  sub2api: ["session", "sub2api_session"],
  custom: ["session"],
};

export function authCookieNames(siteType: SiteType | undefined): string[] {
  if (siteType === undefined) return AUTH_COOKIE_NAMES.custom;
  // An unregistered id (fail-closed sentinel) contributes no cookie names.
  return Object.hasOwn(AUTH_COOKIE_NAMES, siteType) ? AUTH_COOKIE_NAMES[siteType] : [];
}

const LOCK_GRACE_MS = 3_000;
const LOCK_RETRY_MS = 300;

/**
 * Read the dedicated profile's cookies. The window must already be closed:
 * Chromium keeps the cookie database locked while running, and session
 * cookies (no expiry) are never written to disk, so this only recovers the
 * persistent cookies the site set.
 */
export async function captureCredentials(
  paths: Paths,
  site: Site,
  opts: { timeoutMs?: number } = {},
): Promise<CaptureResult> {
  if (process.env.BROWSER_LOGIN_STUB === "1" && process.env.BROWSER_LOGIN_STUB_COOKIES) {
    const cookies = parseStubCookies(process.env.BROWSER_LOGIN_STUB_COOKIES, hostOf(site.origin));
    return buildCapture(site, cookies, []);
  }

  const session = sessions.get("login");
  if (session && (await pidAlive(session.pid))) {
    throw new ApiError(
      409,
      "browser_still_open",
      "登录窗口仍在运行；请先关闭窗口，或点「结束登录浏览器」后再读取",
    );
  }

  return captureFromProfile(paths.browserProfile, site, { timeoutMs: opts.timeoutMs });
}

/**
 * Read cookies out of a closed profile and build the credential. Exported so
 * tests can inject the AES key and skip the DPAPI unwrap.
 *
 * Failures are classified, never swallowed: each branch maps to exactly one
 * `ApiError` code so the page can tell the user what actually went wrong.
 */
export async function captureFromProfile(
  profileDir: string,
  site: Site,
  opts: { timeoutMs?: number; aesKey?: Buffer } = {},
): Promise<CaptureResult> {
  // A just-closed browser may still be flushing its database. Give it a short
  // grace period instead of waiting blindly, then report precisely.
  if (await waitForUnlock(profileDir, opts.timeoutMs ?? LOCK_GRACE_MS)) {
    throw new ApiError(
      409,
      "browser_still_open",
      "专用 Profile 仍被占用（浏览器还没完全退出）；请关闭窗口，或点「结束登录浏览器」后再读取",
    );
  }

  const dbPath = await waitForCookieDb(profileDir, opts.timeoutMs ?? LOCK_GRACE_MS);
  if (!dbPath) {
    throw new ApiError(
      422,
      "cookie_db_unreadable",
      "找不到或无法读取专用 Profile 的 Cookies 数据库；请先打开登录窗口并完成登录",
    );
  }

  const rows = await readProfileCookies(profileDir, dbPath);
  const host = hostOf(site.origin);
  const hostRows = rows.filter((r) => hostMatches(r.hostKey, host));
  if (!hostRows.length) {
    throw new ApiError(
      422,
      "no_matching_host",
      `Cookie 中没有 ${host || "当前站点"} 的条目；可能未登录成功，或登录落在了其他域名`,
    );
  }

  const authNames = new Set(authCookieNames(site.siteType));
  const authRows = hostRows.filter((r) => authNames.has(r.name));
  if (!authRows.length) {
    throw new ApiError(
      422,
      "session_cookie_not_persisted",
      `站点只有非登录 Cookie（如 cf_clearance），缺少 ${[...authNames].join(" / ")}；该站登录态可能是纯会话 Cookie，关窗未落盘，请改用 cURL 粘贴`,
    );
  }

  const key = opts.aesKey ?? (await profileAesKeyOrThrow(profileDir));
  const warnings: string[] = [];
  const cookies: ProfileCookie[] = [];
  const unreadableAuth: string[] = [];
  for (const row of hostRows) {
    const value = await decryptCookieValue(key, row.hostKey, row.encrypted);
    if (value !== null) cookies.push({ hostKey: row.hostKey, name: row.name, value });
    else if (authNames.has(row.name)) unreadableAuth.push(row.name);
  }

  if (unreadableAuth.length === authRows.length) {
    const allV20 = authRows.every((r) => prefixOf(r.encrypted) === "v20");
    if (allV20) {
      throw new ApiError(
        422,
        "v20_app_bound_encryption",
        "站点登录 Cookie 使用 v20（App-Bound Encryption），无法从 Profile 离线解密；请改用 cURL 粘贴或浏览器伴侣扩展",
      );
    }
    throw new ApiError(
      422,
      "cookie_db_unreadable",
      "登录 Cookie 存在但无法解密（v10 数据损坏或密钥不匹配）；请重新登录后再试",
    );
  }
  if (unreadableAuth.length) {
    warnings.push(`部分 Cookie 无法解密（${unreadableAuth.join(", ")}），已跳过`);
  }
  return buildCapture(site, cookies, warnings);
}

function buildCapture(site: Site, cookies: ProfileCookie[], warnings: string[]): CaptureResult {
  const cookie = cookieHeaderFor(site.origin, cookies);
  if (!cookie && !warnings.some((w) => w.includes("Cookie"))) {
    warnings.push("未捕获到站点 Cookie；请确认已在登录窗口完成登录");
  }
  return {
    mgmt: {
      ...(cookie ? { cookie } : {}),
      updatedAt: new Date().toISOString(),
    },
    warnings,
  };
}

function parseStubCookies(raw: string, host: string): ProfileCookie[] {
  const out: ProfileCookie[] = [];
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && value) out.push({ hostKey: host || "stub.example", name, value });
  }
  return out;
}

function hostMatches(hostKey: string, host: string): boolean {
  if (!host) return false;
  const domain = hostKey.toLowerCase().replace(/^\./, "");
  return domain === host || host.endsWith(`.${domain}`);
}

/** Poll the profile lock for a short grace period; true means still locked. */
async function waitForUnlock(profileDir: string, graceMs: number): Promise<boolean> {
  const limit = Date.now() + Math.max(0, graceMs);
  while (true) {
    if (!(await isProfileLocked(profileDir))) return false;
    if (Date.now() >= limit) return true;
    await Bun.sleep(LOCK_RETRY_MS);
  }
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function profileCookieDb(profileDir: string): string {
  return join(profileDir, "Default", "Network", "Cookies");
}

async function waitForCookieDb(profileDir: string, timeoutMs: number): Promise<string | null> {
  const dbPath = profileCookieDb(profileDir);
  const limit = Date.now() + Math.min(Math.max(timeoutMs, 1_000), 20_000);
  while (Date.now() < limit) {
    try {
      const info = await stat(dbPath);
      if (info.isFile() && info.size > 0) {
        // The file exists; confirm it is no longer held open by a live browser.
        const copy = await tryCopy(dbPath, profileDir);
        if (copy) {
          await rm(copy, { force: true }).catch(() => {});
          return dbPath;
        }
      }
    } catch {}
    await Bun.sleep(200);
  }
  return null;
}

async function tryCopy(dbPath: string, profileDir: string): Promise<string | null> {
  const scratch = await mkdtemp(join(tmpdir(), "wh-cookie-copy-"));
  const dest = join(scratch, "Cookies");
  try {
    await copyFile(dbPath, dest);
    return dest;
  } catch {
    return null;
  } finally {
    // Always remove the whole scratch directory, not just the copied file.
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Read every cookie row (still encrypted). Classified failures only: a broken
 * database is reported, never silently turned into an empty list.
 */
async function readProfileCookies(profileDir: string, dbPath: string): Promise<CookieRow[]> {
  const scratch = await mkdtemp(join(tmpdir(), "wh-cookie-"));
  try {
    // Copy the database (and any journal) so we never touch the live file.
    let copied = false;
    for (const name of ["Cookies", "Cookies-wal", "Cookies-shm"]) {
      try {
        await copyFile(join(profileDir, "Default", "Network", name), join(scratch, name));
        if (name === "Cookies") copied = true;
      } catch {}
    }
    if (!copied) {
      throw new ApiError(422, "cookie_db_unreadable", "无法复制 Cookies 数据库；请确认登录窗口已完全退出");
    }
    let rows: Array<{ host_key: string; name: string; encrypted_value: string }>;
    try {
      const db = new Database(join(scratch, "Cookies"), { readonly: true });
      try {
        rows = db
          .query("select host_key, name, hex(encrypted_value) as encrypted_value from cookies")
          .all() as any;
      } finally {
        db.close();
      }
    } catch {
      throw new ApiError(422, "cookie_db_unreadable", "Cookies 数据库无法读取（可能已损坏或正被占用）");
    }
    return rows.map((row) => ({
      hostKey: String(row.host_key ?? ""),
      name: String(row.name ?? ""),
      encrypted: String(row.encrypted_value ?? ""),
    }));
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

/** Lower-case ciphertext prefix ("v10", "v20", ...), empty when not readable. */
function prefixOf(hexValue: string): string {
  try {
    return Buffer.from(hexValue, "hex").subarray(0, 3).toString();
  } catch {
    return "";
  }
}

/** DPAPI-unwrapped AES key, with the two failure modes kept distinct. */
async function profileAesKeyOrThrow(profileDir: string): Promise<Buffer> {
  let encoded = "";
  try {
    const raw = await readFile(join(profileDir, "Local State"), "utf8");
    const local = JSON.parse(raw);
    encoded = typeof local?.os_crypt?.encrypted_key === "string" ? local.os_crypt.encrypted_key : "";
  } catch {
    throw new ApiError(422, "cookie_db_unreadable", "找不到或无法读取 Local State；请先打开登录窗口并完成登录");
  }
  if (!encoded) {
    throw new ApiError(422, "cookie_db_unreadable", "Local State 中没有 os_crypt.encrypted_key");
  }
  const wrapped = Buffer.from(encoded, "base64");
  // "DPAPI" prefix, then the DPAPI blob.
  if (wrapped.subarray(0, 5).toString() !== "DPAPI") {
    throw new ApiError(422, "dpapi_failed", "Local State 的密钥不是 DPAPI 格式，无法解密");
  }
  const plain = await dpapiUnprotect(wrapped.subarray(5));
  if (!plain || !plain.length) {
    throw new ApiError(422, "dpapi_failed", "Windows DPAPI 解包 Local State 密钥失败；请确认与登录时是同一 Windows 用户");
  }
  return plain;
}

async function dpapiUnprotect(cipher: Buffer): Promise<Buffer | null> {
  if (process.platform !== "win32") return null;
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in=[Console]::In.ReadToEnd().Trim()",
    "$cipher=[Convert]::FromBase64String($in)",
    "$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($cipher,$null,'CurrentUser')",
    "[Console]::Out.Write([Convert]::ToBase64String($plain))",
  ].join("\n");
  const result = await runProcess(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { stdin: cipher.toString("base64"), timeoutMs: 20_000 },
  );
  if (result.spawnError || result.timedOut || result.code !== 0) return null;
  const out = result.stdout.trim();
  if (!out) return null;
  try {
    return Buffer.from(out, "base64");
  } catch {
    return null;
  }
}

async function decryptCookieValue(key: Buffer | null, hostKey: string, hexValue: string): Promise<string | null> {
  if (!key || !hexValue) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(hexValue, "hex");
  } catch {
    return null;
  }
  const prefix = buf.subarray(0, 3).toString();
  // v10 = AES-256-GCM; anything else (e.g. v20 app-bound) is left unreadable.
  if (prefix !== "v10" || buf.length < 15 + 16) return null;
  try {
    const subtle = crypto.subtle;
    const imported = await subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
    const plain = Buffer.from(
      await subtle.decrypt({ name: "AES-GCM", iv: buf.subarray(3, 15) }, imported, buf.subarray(15)),
    );
    // Modern Chromium prepends SHA-256(host_key) to the value.
    const digest = Buffer.from(await subtle.digest("SHA-256", Buffer.from(hostKey)));
    if (plain.length >= 32 && plain.subarray(0, 32).equals(digest)) {
      return plain.subarray(32).toString("utf8");
    }
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Ask the browser to exit normally so it flushes its cookie database, then
 * wait up to 5 seconds before force-killing the launched process.
 */
export async function closeLoginBrowser(paths?: Paths): Promise<void> {
  const session = sessions.get("login");
  if (!session) {
    if (paths) await rm(join(paths.browserProfile, "DevToolsActivePort"), { force: true }).catch(() => {});
    return;
  }
  sessions.delete("login");
  if (await pidAlive(session.pid)) {
    // taskkill without /F posts WM_CLOSE; Chromium flushes state and exits.
    await runProcess("taskkill.exe", ["/PID", String(session.pid)], { timeoutMs: 5_000 }).catch(() => null);
  }
  await waitExit(session.child, 5_000);
  if (await pidAlive(session.pid)) await closeChild(session.child);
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

function cookieHeaderFor(origin: string, cookies: ProfileCookie[]): string {
  const host = hostOf(origin);
  if (!host) return "";
  const pairs = cookies
    .filter((c) => {
      const domain = c.hostKey.toLowerCase().replace(/^\./, "");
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

async function pidAlive(pid: number): Promise<boolean> {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists but belongs to another user.
    return err?.code === "EPERM";
  }
}

async function waitExit(child: any, timeoutMs: number): Promise<void> {
  if (!child) return;
  try {
    await Promise.race([child.exited, Bun.sleep(timeoutMs)]);
  } catch {}
}

async function closeChild(child: any): Promise<void> {
  try {
    child?.kill?.();
  } catch {}
}
