// @bun
// src/service/app.ts
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { readFile as readFile5, access as access3 } from "fs/promises";
import { join as join3, resolve, sep } from "path";

// src/shared/json.ts
import { mkdir, readFile, rename, unlink, writeFile } from "fs/promises";
import { dirname } from "path";
async function readJson(path, fallback) {
  let lastErr;
  for (let attempt = 0;attempt < 4; attempt++) {
    try {
      const raw = await readFile(path, "utf8");
      if (!raw.trim())
        return fallback;
      return JSON.parse(raw);
    } catch (err) {
      lastErr = err;
      if (err?.code === "ENOENT")
        return fallback;
      if (attempt < 3)
        await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
    }
  }
  if (lastErr?.code === "ENOENT")
    return fallback;
  return fallback;
}
async function ensureDir(dir) {
  await mkdir(dir, { recursive: true });
}
async function writeJsonAtomic(path, value) {
  await ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  try {
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}
var queues = new Map;
function withFileLock(path, fn) {
  const prev = queues.get(path) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(path, next);
  next.then(() => {
    if (queues.get(path) === next)
      queues.delete(path);
  }, () => {
    if (queues.get(path) === next)
      queues.delete(path);
  });
  return next;
}
async function updateJson(path, fallback, fn) {
  return withFileLock(path, async () => {
    const current = await readJson(path, fallback);
    const next = await fn(current);
    await writeJsonAtomic(path, next);
    return next;
  });
}

// src/shared/log.ts
import { appendFile, mkdir as mkdir2 } from "fs/promises";
import { dirname as dirname2 } from "path";

// src/shared/redact.ts
var SECRET_PATTERNS = [
  [/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{5,}/g, "sk-***"],
  [/\bms-[A-Za-z0-9][A-Za-z0-9_-]{5,}/g, "ms-***"],
  [/\b(Authorization\s*[:=]\s*)([^\s,;"']+)/gi, "$1***"],
  [/\b(Bearer\s+)([A-Za-z0-9._~+\/-]{8,}=*)/gi, "$1***"],
  [/\b(Cookie\s*[:=]\s*)([^\r\n]+)/gi, "$1***"],
  [/\b(session\s*=\s*)([^\s,;"']+)/gi, "$1***"],
  [/\b(New-Api-User\s*[:=]\s*)([^\s,;"']+)/gi, "$1***"],
  [/\b(X-Welfare-Token\s*[:=]\s*)([^\s,;"']+)/gi, "$1***"],
  [/\b(X-Plugin-Token\s*[:=]\s*)([^\s,;"']+)/gi, "$1***"],
  [/(["'](?:apiKey|api_key|key|token|cookie|password)["']\s*:\s*")([^"]*)(")/gi, "$1***$3"]
];
function redact(input) {
  let text = typeof input === "string" ? input : safeStringify(input);
  for (const [re, replacement] of SECRET_PATTERNS)
    text = text.replace(re, replacement);
  return text;
}
function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// src/shared/log.ts
class Logger {
  logPath;
  max;
  ring = [];
  writing = Promise.resolve();
  constructor(logPath, max = 300) {
    this.logPath = logPath;
    this.max = max;
  }
  info(event, message, siteId) {
    this.push("info", event, message, siteId);
  }
  warn(event, message, siteId) {
    this.push("warn", event, message, siteId);
  }
  error(event, message, siteId) {
    this.push("error", event, message, siteId);
  }
  recent(limit = 100) {
    return this.ring.slice(-limit).reverse();
  }
  push(level, event, message, siteId) {
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      message: redact(message),
      ...siteId ? { siteId } : {}
    };
    this.ring.push(entry);
    if (this.ring.length > this.max)
      this.ring.splice(0, this.ring.length - this.max);
    this.writing = this.writing.then(async () => {
      await mkdir2(dirname2(this.logPath), { recursive: true });
      await appendFile(this.logPath, JSON.stringify(entry) + `
`, "utf8");
    }).catch(() => {});
    if (level === "error")
      console.error(`[welfare-hub] ${event}: ${entry.message}`);
    else if (level === "warn")
      console.warn(`[welfare-hub] ${event}: ${entry.message}`);
  }
  async flush() {
    await this.writing.catch(() => {});
  }
}

// src/shared/paths.ts
import { join } from "path";
import { homedir, userInfo } from "os";
function resolveDataDir(env = process.env) {
  const explicit = env.MAGPIE_WELFARE_HUB_DATA_DIR?.trim();
  if (explicit)
    return explicit;
  const appdata = env.APPDATA?.trim();
  if (appdata)
    return join(appdata, "magpie-welfare-hub");
  return join(homedir(), ".magpie-welfare-hub");
}
function pathsFor(dataDir) {
  return {
    dataDir,
    sites: join(dataDir, "sites.json"),
    settings: join(dataDir, "settings.json"),
    checkins: join(dataDir, "checkins.json"),
    health: join(dataDir, "health.json"),
    probes: join(dataDir, "probes.json"),
    balances: join(dataDir, "balances.json"),
    logs: join(dataDir, "logs.jsonl"),
    vault: join(dataDir, "vault.bin"),
    vaultBak: join(dataDir, "vault.bin.bak"),
    lock: join(dataDir, "checkin.lock"),
    taskLog: join(dataDir, "checkin-task.log"),
    aclMarker: join(dataDir, ".acl-ok")
  };
}
function currentWindowsUser() {
  try {
    const info = userInfo();
    const name = info.username;
    return name.includes("\\") ? name : name;
  } catch {
    return process.env.USERNAME ?? process.env.USER ?? "";
  }
}

// src/shared/vault.ts
import { copyFile, mkdir as mkdir3, readFile as readFile2, rename as rename2, unlink as unlink2, writeFile as writeFile2, access } from "fs/promises";
import { dirname as dirname3 } from "path";

// src/shared/process.ts
import { spawn } from "child_process";
var isBun = typeof globalThis.Bun !== "undefined";
async function runProcess(cmd, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 30000;
  if (isBun)
    return runBun(cmd, args, opts, timeoutMs);
  return runNode(cmd, args, opts, timeoutMs);
}
async function runBun(cmd, args, opts, timeoutMs) {
  const Bun = globalThis.Bun;
  let proc;
  try {
    proc = Bun.spawn({
      cmd: [cmd, ...args],
      stdin: opts.stdin !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...opts.env ?? {} },
      cwd: opts.cwd,
      windowsHide: true
    });
  } catch (err) {
    return { code: -1, stdout: "", stderr: "", timedOut: false, spawnError: String(err?.message ?? err) };
  }
  if (opts.stdin !== undefined) {
    try {
      proc.stdin.write(opts.stdin);
      await proc.stdin.end();
    } catch {}
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {}
  }, timeoutMs);
  timer.unref?.();
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited
    ]);
    return { code: Number(code ?? -1), stdout, stderr, timedOut };
  } catch (err) {
    return { code: -1, stdout: "", stderr: "", timedOut, spawnError: String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}
function runNode(cmd, args, opts, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        env: { ...process.env, ...opts.env ?? {} },
        cwd: opts.cwd,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: "", timedOut: false, spawnError: String(err?.message ?? err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => stdout += d);
    child.stderr?.on("data", (d) => stderr += d);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    timer.unref?.();
    if (opts.stdin !== undefined)
      child.stdin?.end(opts.stdin);
    else
      child.stdin?.end();
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr, timedOut, spawnError: String(err?.message ?? err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: Number(code ?? -1), stdout, stderr, timedOut });
    });
  });
}

// src/shared/vault.ts
var ENCRYPT_PS = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Security",
  "$in=[Console]::In.ReadToEnd().Trim()",
  "$plain=[Convert]::FromBase64String($in)",
  "$cipher=[System.Security.Cryptography.ProtectedData]::Protect($plain,$null,'CurrentUser')",
  "[Console]::Out.Write([Convert]::ToBase64String($cipher))"
].join("; ");
var DECRYPT_PS = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Security",
  "$in=[Console]::In.ReadToEnd().Trim()",
  "$cipher=[Convert]::FromBase64String($in)",
  "$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($cipher,$null,'CurrentUser')",
  "[Console]::Out.Write([Convert]::ToBase64String($plain))"
].join("; ");
function isWindows() {
  return process.platform === "win32";
}

class Vault {
  vaultPath;
  backupPath;
  constructor(vaultPath, backupPath) {
    this.vaultPath = vaultPath;
    this.backupPath = backupPath;
  }
  async read() {
    let cipherB64;
    try {
      cipherB64 = (await readFile2(this.vaultPath, "utf8")).trim();
    } catch (err) {
      if (err?.code === "ENOENT")
        return { siteKeys: {} };
      throw err;
    }
    if (!cipherB64)
      return { siteKeys: {} };
    const plainB64 = await this.runPowerShell(DECRYPT_PS, cipherB64);
    const parsed = JSON.parse(Buffer.from(plainB64, "base64").toString("utf8"));
    return { siteKeys: {}, ...parsed, siteKeys: { ...parsed.siteKeys ?? {} } };
  }
  async with(fn) {
    const data = await this.read();
    try {
      return await fn(data);
    } finally {
      for (const k of Object.keys(data.siteKeys))
        delete data.siteKeys[k];
      delete data.remoteToken;
      delete data.uiToken;
    }
  }
  async update(fn) {
    const current = await this.read();
    const next = await fn(current);
    await this.write(next);
  }
  async write(data) {
    await mkdir3(dirname3(this.vaultPath), { recursive: true });
    const plainB64 = Buffer.from(JSON.stringify(data), "utf8").toString("base64");
    const cipherB64 = await this.runPowerShell(ENCRYPT_PS, plainB64);
    const tmp = `${this.vaultPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile2(tmp, cipherB64, "utf8");
    try {
      await copyFile(this.vaultPath, this.backupPath).catch(() => {});
      await rename2(tmp, this.vaultPath);
    } catch (err) {
      await unlink2(tmp).catch(() => {});
      throw err;
    }
  }
  async runPowerShell(script, stdin) {
    if (!isWindows()) {
      throw new Error("magpie-welfare-hub \u7684\u51ED\u636E\u5E93\u4F7F\u7528 Windows DPAPI\uFF0C\u5F53\u524D\u5E73\u53F0\u4E0D\u53D7\u652F\u6301");
    }
    const result = await runProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdin, timeoutMs: 30000 });
    if (result.spawnError)
      throw new Error(`PowerShell \u542F\u52A8\u5931\u8D25: ${result.spawnError}`);
    if (result.timedOut)
      throw new Error("PowerShell DPAPI \u8C03\u7528\u8D85\u65F6\uFF0830s\uFF09");
    if (result.code !== 0) {
      throw new Error(`DPAPI \u8C03\u7528\u5931\u8D25\uFF08exit ${result.code}\uFF09: ${result.stderr.trim().slice(0, 300)}`);
    }
    const out = result.stdout.trim();
    if (!out)
      throw new Error("DPAPI \u8FD4\u56DE\u4E3A\u7A7A");
    return out;
  }
}
async function hardenDataDir(dataDir, user) {
  if (!isWindows())
    return null;
  if (!user)
    return "\u65E0\u6CD5\u786E\u5B9A\u5F53\u524D Windows \u7528\u6237\u540D\uFF0C\u8DF3\u8FC7 ACL \u52A0\u56FA";
  const result = await runProcess("icacls", [dataDir, "/inheritance:r", "/grant:r", `${user}:F`], { timeoutMs: 15000 });
  if (result.code !== 0) {
    return `icacls \u5931\u8D25\uFF08exit ${result.code}\uFF09: ${(result.stderr || result.stdout).trim().slice(0, 300)}`;
  }
  return null;
}
async function aclAlreadyHardened(marker) {
  try {
    await access(marker);
    return true;
  } catch {
    return false;
  }
}
async function markAclDone(marker) {
  await writeFile2(marker, new Date().toISOString(), "utf8");
}

// src/shared/validate.ts
var ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
var PRIVATE_V4 = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^192\.168\./,
  /^0\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./
];
function parseHttpUrl(raw, opts = {}) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return { issue: "\u4E0D\u662F\u5408\u6CD5 URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    return { issue: "\u53EA\u652F\u6301 http/https" };
  if (opts.requireHttps && url.protocol !== "https:")
    return { issue: "\u5FC5\u987B\u4F7F\u7528 https" };
  if (url.username || url.password)
    return { issue: "URL \u4E0D\u5F97\u5305\u542B\u7528\u6237\u540D\u6216\u5BC6\u7801" };
  if (url.search || url.hash)
    return { issue: "URL \u4E0D\u5F97\u5305\u542B\u67E5\u8BE2\u53C2\u6570\u6216\u7247\u6BB5" };
  if (!url.hostname)
    return { issue: "URL \u7F3A\u5C11\u4E3B\u673A\u540D" };
  if (!opts.allowPrivate && isPrivateHost(url.hostname)) {
    return { issue: "\u4E3B\u673A\u4E3A\u56DE\u73AF\u3001\u79C1\u7F51\u6216\u94FE\u8DEF\u672C\u5730\u5730\u5740" };
  }
  return { url };
}
function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host === "0.0.0.0")
    return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal"))
    return true;
  if (PRIVATE_V4.some((re) => re.test(host)))
    return true;
  if (host.includes(":")) {
    if (host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb")) {
      return true;
    }
    if (host.startsWith("::ffff:"))
      return isPrivateHost(host.slice(7));
  }
  return false;
}
function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./.test(host) || host.endsWith(".localhost");
}
function normalizeOrigin(raw) {
  const parsed = parseHttpUrl(raw, { allowPrivate: true });
  if (parsed.issue || !parsed.url)
    return { issue: parsed.issue };
  const url = parsed.url;
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    return { issue: "\u4E3A\u4FDD\u62A4 API Key\uFF0C\u7AD9\u70B9\u5FC5\u987B\u4F7F\u7528 https\uFF08\u4EC5\u672C\u673A\u56DE\u73AF\u5730\u5740\u5141\u8BB8 http \u8C03\u8BD5\uFF09" };
  }
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return { origin: url.origin };
}
function validateSiteId(id, field = "id") {
  if (typeof id !== "string" || !ID_RE.test(id)) {
    return { field, message: "\u9700\u5339\u914D ^[a-z0-9][a-z0-9_-]{1,31}$" };
  }
  return null;
}
function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function clampNumber(v, fallback, min, max) {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n))
    return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
var PROTO_SET = new Set(["openai", "anthropic", "gemini"]);
var SITE_TYPE_SET = new Set(["new-api", "one-api", "veloera", "sub2api", "custom"]);
var CHECKIN_MODE_SET = new Set(["manual_only", "http_auto", "none"]);
var DEPLOY_TARGET_SET = new Set(["local_only", "remote_only", "both"]);

// src/shared/settings.ts
var DEFAULT_SETTINGS = {
  probeLimitPerHour: 3,
  checkinTimeoutMs: 15000,
  cliTimeoutMs: 30000,
  remote: {
    sshHost: "LightsailUS",
    localPort: 13431,
    remotePort: 3431,
    baseUrl: "",
    connect: true,
    timeoutMs: 15000
  }
};
async function readSettings(path) {
  const raw = await readJson(path, {});
  return mergeSettings(DEFAULT_SETTINGS, raw);
}
async function saveSettings(path, patch) {
  let saved = DEFAULT_SETTINGS;
  await updateJson(path, {}, (current) => {
    const merged = mergeSettings(mergeSettings(DEFAULT_SETTINGS, current), patch);
    saved = merged;
    return merged;
  });
  return saved;
}
function mergeSettings(base, patch) {
  const p = isPlainObject(patch) ? patch : {};
  const remote = isPlainObject(p.remote) ? p.remote : {};
  return {
    probeLimitPerHour: clampNumber(p.probeLimitPerHour ?? base.probeLimitPerHour, base.probeLimitPerHour, 1, 50),
    checkinTimeoutMs: clampNumber(p.checkinTimeoutMs ?? base.checkinTimeoutMs, base.checkinTimeoutMs, 1000, 60000),
    cliTimeoutMs: clampNumber(p.cliTimeoutMs ?? base.cliTimeoutMs, base.cliTimeoutMs, 1000, 120000),
    remote: {
      sshHost: stringOr(remote.sshHost, base.remote.sshHost),
      localPort: clampNumber(remote.localPort ?? base.remote.localPort, base.remote.localPort, 1, 65535),
      remotePort: clampNumber(remote.remotePort ?? base.remote.remotePort, base.remote.remotePort, 1, 65535),
      baseUrl: stringOr(remote.baseUrl, base.remote.baseUrl).replace(/\/+$/, ""),
      connect: typeof remote.connect === "boolean" ? remote.connect : base.remote.connect,
      timeoutMs: clampNumber(remote.timeoutMs ?? base.remote.timeoutMs, base.remote.timeoutMs, 1000, 60000)
    }
  };
}
function stringOr(v, fallback) {
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// src/shared/time.ts
var UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;
function dayKey(ts = Date.now()) {
  const d = new Date(ts + UTC8_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function dayStart(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m)
    return Number.NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0) - UTC8_OFFSET_MS;
}
function dayDiff(a, b) {
  return Math.round((dayStart(b) - dayStart(a)) / 86400000);
}
function isIsoWithin(iso, now, windowMs) {
  if (!iso)
    return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && now - t >= 0 && now - t <= windowMs;
}
var HOUR_MS = 3600000;
var DAY_MS = 86400000;

// src/service/store.ts
class ApiError extends Error {
  status;
  code;
  detail;
  constructor(status, code, message, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}
var REMOTE_ID_MAP = {
  "codex-relay": "codexrelay"
};

class SiteStore {
  deps;
  constructor(deps) {
    this.deps = deps;
  }
  async list() {
    const file = await readJson(this.deps.paths.sites, { sites: [] });
    return Array.isArray(file.sites) ? file.sites : [];
  }
  async get(id) {
    return (await this.list()).find((s) => s.id === id) ?? null;
  }
  async require(id) {
    const site = await this.get(id);
    if (!site)
      throw new ApiError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`);
    return site;
  }
  async create(input) {
    const body = isPlainObject(input) ? input : {};
    if (!this.deps.vault)
      throw new ApiError(500, "vault_missing", "\u51ED\u636E\u5E93\u672A\u521D\u59CB\u5316");
    const site = await this.normalizeNew(body);
    const deployTarget = body.deployTarget;
    if (!deployTarget) {
      throw new ApiError(400, "deploy_target_required", "deployTarget \u5FC5\u987B\u7531\u7528\u6237\u9009\u62E9\uFF0C\u7981\u6B62\u9ED8\u8BA4 both");
    }
    if (deployTarget === "both" && body.confirmMultiIp !== true) {
      throw new ApiError(409, "multi_ip_confirm_required", "\u672C\u5730 IP \u4E0E\u7F8E\u56FD\u8FDC\u7AEF IP \u540C\u65F6\u4F7F\u7528\u540C\u4E00\u516C\u76CA\u7AD9 Key\uFF0C\u53EF\u80FD\u89E6\u53D1\u591A IP \u6EE5\u7528\u5C01\u53F7\u3002\u8BF7\u786E\u8BA4\u540E\u518D\u521B\u5EFA\u3002");
    }
    if (site.checkinMode === "http_auto") {
      throw new ApiError(409, "dry_run_required", "\u542F\u7528 http_auto \u524D\u5FC5\u987B\u5148\u4FDD\u5B58\u7AD9\u70B9\u5E76\u5B8C\u6210\u4E00\u6B21\u5F53\u65E5 dryRun \u6210\u529F\uFF1B\u8BF7\u5148\u7528 manual_only \u521B\u5EFA\u5E76\u6D4B\u8BD5\u3002");
    }
    const sites = await this.list();
    if (sites.some((s) => s.id === site.id)) {
      throw new ApiError(409, "site_exists", `\u7AD9\u70B9 id ${site.id} \u5DF2\u5B58\u5728`);
    }
    if (sites.some((s) => s.remoteId === site.remoteId)) {
      throw new ApiError(409, "remote_id_exists", `remoteId ${site.remoteId} \u5DF2\u88AB\u5360\u7528`);
    }
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (apiKey) {
      await this.deps.vault.with(async (data) => {
        data.siteKeys[site.id] = apiKey;
        await this.deps.vault.write(data);
      });
    }
    await updateJson(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: [...file.sites, site]
    }));
    this.deps.logger.info("site.create", `\u65B0\u589E\u7AD9\u70B9 ${site.id}`, site.id);
    return this.view(site, apiKey.length > 0);
  }
  async update(id, input) {
    const body = isPlainObject(input) ? input : {};
    const existing = await this.require(id);
    const patch = { ...body, id };
    const next = await this.normalizeNew(patch, existing);
    if (next.checkinMode === "http_auto" && existing.checkinMode !== "http_auto") {
      const state = await this.checkinState(id);
      if (state.days?.[dayKey(this.deps.now())]?.status !== "dry") {
        throw new ApiError(409, "dry_run_required", "\u5207\u6362\u5230 http_auto \u524D\u5FC5\u987B\u5148\u5B8C\u6210\u4E00\u6B21\u5F53\u65E5 dryRun \u6210\u529F");
      }
    }
    if (next.deployTarget === "both" && existing.deployTarget !== "both" && body.confirmMultiIp !== true) {
      throw new ApiError(409, "multi_ip_confirm_required", "\u672C\u5730 IP \u4E0E\u7F8E\u56FD\u8FDC\u7AEF IP \u540C\u65F6\u4F7F\u7528\u540C\u4E00\u516C\u76CA\u7AD9 Key\uFF0C\u53EF\u80FD\u89E6\u53D1\u591A IP \u6EE5\u7528\u5C01\u53F7\u3002\u8BF7\u786E\u8BA4\u540E\u518D\u5207\u6362\u3002");
    }
    const sites = await this.list();
    if (sites.some((s) => s.id !== id && s.remoteId === next.remoteId)) {
      throw new ApiError(409, "remote_id_exists", `remoteId ${next.remoteId} \u5DF2\u88AB\u5360\u7528`);
    }
    await updateJson(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.map((s) => s.id === id ? next : s)
    }));
    let hasKey = false;
    await this.deps.vault.with(async (data) => {
      if (typeof body.apiKey === "string") {
        if (body.apiKey.trim())
          data.siteKeys[id] = body.apiKey.trim();
        else
          delete data.siteKeys[id];
        await this.deps.vault.write(data);
      }
      hasKey = !!data.siteKeys[id];
    });
    this.deps.logger.info("site.update", `\u66F4\u65B0\u7AD9\u70B9 ${id}`, id);
    return this.view(next, hasKey);
  }
  async remove(id) {
    await this.require(id);
    await updateJson(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.filter((s) => s.id !== id)
    }));
    await this.deps.vault.with(async (data) => {
      if (data.siteKeys[id]) {
        delete data.siteKeys[id];
        await this.deps.vault.write(data);
      }
    });
    await updateJson(this.deps.paths.checkins, { sites: {} }, (file) => {
      const sites = { ...file.sites };
      delete sites[id];
      return { sites };
    });
    this.deps.logger.info("site.remove", `\u5220\u9664\u7AD9\u70B9 ${id}`, id);
  }
  async view(site, hasKey) {
    const state = await this.checkinState(site.id);
    const today = dayKey(this.deps.now());
    const record = state.days?.[today];
    return {
      ...site,
      hasKey,
      checkin: {
        today,
        status: record?.status === "ok" ? "ok" : record?.status === "fail" ? "fail" : "none",
        streak: state.streak ?? 0,
        lastOkDay: state.lastDay ?? null,
        lastFailDay: lastFailDay(state),
        dryRunOkToday: record?.status === "dry"
      }
    };
  }
  async views() {
    const sites = await this.list();
    return Promise.all(sites.map(async (site) => {
      const hasKey = await this.hasKey(site.id);
      return this.view(site, hasKey);
    }));
  }
  async withKey(id, fn) {
    await this.require(id);
    return this.deps.vault.with(async (data) => {
      const key = data.siteKeys[id] ?? "";
      if (!key)
        throw new ApiError(400, "missing_key", `\u7AD9\u70B9 ${id} \u672A\u4FDD\u5B58 API Key`);
      return fn(key);
    });
  }
  async hasKey(id) {
    return this.deps.vault.with((data) => !!data.siteKeys[id]);
  }
  async readVault(fn) {
    return this.deps.vault.with(fn);
  }
  async updateVault(fn) {
    return this.deps.vault.with(async (data) => {
      const result = await fn(data);
      await this.deps.vault.write(data);
      return result;
    });
  }
  async checkinState(id) {
    const file = await readJson(this.deps.paths.checkins, { sites: {} });
    return file.sites?.[id] ?? { lastDay: null, streak: 0, days: {} };
  }
  async writeCheckinState(id, next) {
    await updateJson(this.deps.paths.checkins, { sites: {} }, (file) => {
      const days = Object.fromEntries(Object.entries(next.days ?? {}).sort(([a], [b]) => a.localeCompare(b)).slice(-90));
      return { sites: { ...file.sites, [id]: { ...next, days } } };
    });
  }
  async normalizeNew(body, existing) {
    const rawId = existing?.id ?? body.id;
    const idIssue = validateSiteId(rawId);
    if (idIssue)
      throw new ApiError(400, "invalid_id", `id ${idIssue.message}`, idIssue);
    const id = String(rawId);
    const name = cleanName(body.name ?? existing?.name ?? id);
    if (!name)
      throw new ApiError(400, "invalid_name", "name \u4E0D\u80FD\u4E3A\u7A7A");
    const originRaw = body.origin ?? body.url ?? existing?.origin;
    const normalized = normalizeOrigin(String(originRaw ?? ""));
    if (normalized.issue || !normalized.origin) {
      throw new ApiError(400, "invalid_origin", `origin \u65E0\u6548\uFF1A${normalized.issue ?? "\u7F3A\u5C11 origin"}`);
    }
    const baseRaw = body.baseUrl ?? existing?.baseUrl ?? normalized.origin;
    const baseParsed = normalizeOrigin(String(baseRaw));
    if (baseParsed.issue || !baseParsed.origin) {
      throw new ApiError(400, "invalid_base_url", `baseUrl \u65E0\u6548\uFF1A${baseParsed.issue ?? "\u7F3A\u5C11 baseUrl"}`);
    }
    const proto = pick(body.proto ?? existing?.proto ?? "openai", PROTO_SET, "proto");
    const siteType = pick(body.siteType ?? existing?.siteType ?? "new-api", SITE_TYPE_SET, "siteType");
    const checkinMode = pick(body.checkinMode ?? existing?.checkinMode ?? "manual_only", CHECKIN_MODE_SET, "checkinMode");
    const deployTarget = pick(body.deployTarget ?? existing?.deployTarget ?? "local_only", DEPLOY_TARGET_SET, "deployTarget");
    const remoteIdRaw = body.remoteId ?? existing?.remoteId ?? REMOTE_ID_MAP[id] ?? id;
    const remoteId = String(remoteIdRaw);
    if (!ID_RE.test(remoteId)) {
      throw new ApiError(400, "invalid_remote_id", `remoteId \u9700\u5339\u914D ${ID_RE}`);
    }
    const quotaPerUsd = numberOr(body.quotaPerUsd ?? existing?.quotaPerUsd, 500000);
    if (!(quotaPerUsd > 0))
      throw new ApiError(400, "invalid_quota", "quotaPerUsd \u5FC5\u987B\u4E3A\u6B63\u6570");
    const checkinPath = sanitizePath(body.checkinPath ?? existing?.checkinPath ?? "/api/user/sign_in");
    const userIdRaw = body.userId ?? existing?.userId;
    const userId = userIdRaw === undefined || userIdRaw === null || String(userIdRaw).trim() === "" ? undefined : String(userIdRaw).trim();
    const nowIso = new Date(this.deps.now()).toISOString();
    return {
      id,
      remoteId,
      name,
      origin: normalized.origin,
      baseUrl: baseParsed.origin,
      siteType,
      proto,
      checkinMode,
      deployTarget,
      quotaPerUsd,
      checkinPath,
      ...userId ? { userId } : {},
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso
    };
  }
  async importTemplate(template) {
    if (!isPlainObject(template))
      throw new ApiError(400, "invalid_template", "\u6A21\u677F\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
    const report = { added: [], skipped: [], ignoredFields: {}, expandedPseudo: [], mapping: { ...REMOTE_ID_MAP } };
    const existing = await this.list();
    const taken = new Set(existing.map((s) => s.id));
    const takenRemote = new Set(existing.map((s) => s.remoteId));
    const rawSites = Array.isArray(template.sites) ? template.sites : [];
    const pseudo = template.no_daily_checkin;
    const candidates = rawSites.map((raw) => ({ raw, pseudo: false }));
    if (Array.isArray(pseudo)) {
      for (const entry of pseudo) {
        candidates.push({ raw: entry, pseudo: true });
        report.expandedPseudo.push(String(entry?.id ?? entry));
      }
    } else if (isPlainObject(pseudo)) {
      for (const [key, entry] of Object.entries(pseudo)) {
        const value = isPlainObject(entry) ? { id: key, ...entry } : { id: key };
        candidates.push({ raw: value, pseudo: true });
        report.expandedPseudo.push(key);
      }
    } else if (pseudo !== undefined) {
      report.ignoredFields["no_daily_checkin"] = ["\u5E94\u4E3A\u6570\u7EC4\u6216\u5BF9\u8C61"];
    }
    const allowed = new Set([
      "id",
      "remoteId",
      "name",
      "origin",
      "url",
      "baseUrl",
      "siteType",
      "proto",
      "checkinMode",
      "deployTarget",
      "quotaPerUsd",
      "checkinPath",
      "userId",
      "apiKey",
      "confirmMultiIp"
    ]);
    for (const { raw, pseudo: isPseudo } of candidates) {
      if (!isPlainObject(raw)) {
        report.skipped.push(String(raw));
        continue;
      }
      const id = String(raw.id ?? "").trim();
      if (!ID_RE.test(id)) {
        report.skipped.push(`${id || "(no id)"}: id \u975E\u6CD5`);
        continue;
      }
      if (taken.has(id)) {
        report.skipped.push(`${id}: \u5DF2\u5B58\u5728\uFF0C\u4E0D\u8986\u76D6`);
        continue;
      }
      const unknown = Object.keys(raw).filter((k) => !allowed.has(k));
      if (unknown.length)
        report.ignoredFields[id] = unknown;
      const originRaw = raw.origin ?? raw.url ?? raw.baseUrl;
      if (!originRaw) {
        report.skipped.push(`${id}: \u7F3A\u5C11 origin/url\uFF0C\u65E0\u6CD5\u5BFC\u5165`);
        continue;
      }
      const origin = normalizeOrigin(String(originRaw));
      if (!origin.origin) {
        report.skipped.push(`${id}: origin \u65E0\u6548 (${origin.issue})`);
        continue;
      }
      const proto = PROTO_SET.has(String(raw.proto)) ? String(raw.proto) : "openai";
      const siteType = SITE_TYPE_SET.has(String(raw.siteType)) ? String(raw.siteType) : "new-api";
      const deployTarget = DEPLOY_TARGET_SET.has(String(raw.deployTarget)) ? String(raw.deployTarget) : "local_only";
      if (deployTarget === "both") {
        report.skipped.push(`${id}: deployTarget=both \u9700\u4EBA\u683C\u5316\u786E\u8BA4\uFF0C\u5BFC\u5165\u4E0D\u81EA\u52A8\u91C7\u7528`);
        continue;
      }
      const remoteIdRaw = String(raw.remoteId ?? REMOTE_ID_MAP[id] ?? id);
      if (!ID_RE.test(remoteIdRaw)) {
        report.skipped.push(`${id}: remoteId \u975E\u6CD5`);
        continue;
      }
      if (takenRemote.has(remoteIdRaw)) {
        report.skipped.push(`${id}: remoteId ${remoteIdRaw} \u5DF2\u5B58\u5728\uFF0C\u4E0D\u8986\u76D6`);
        continue;
      }
      let importedMode = isPseudo ? "none" : CHECKIN_MODE_SET.has(String(raw.checkinMode)) ? String(raw.checkinMode) : "manual_only";
      if (importedMode === "http_auto") {
        importedMode = "manual_only";
        (report.ignoredFields[id] ??= []).push("checkinMode: http_auto \u9700\u5148\u5F53\u65E5 dryRun\uFF0C\u5DF2\u5BFC\u5165\u4E3A manual_only");
      }
      const nowIso = new Date(this.deps.now()).toISOString();
      const site = {
        id,
        remoteId: remoteIdRaw,
        name: cleanName(raw.name ?? id) || id,
        origin: origin.origin,
        baseUrl: normalizeOrigin(String(raw.baseUrl ?? origin.origin)).origin ?? origin.origin,
        siteType,
        proto,
        checkinMode: importedMode,
        deployTarget,
        quotaPerUsd: numberOr(raw.quotaPerUsd, 500000),
        checkinPath: sanitizePath(raw.checkinPath ?? "/api/user/sign_in"),
        createdAt: nowIso,
        updatedAt: nowIso
      };
      if (typeof raw.userId === "string" && raw.userId.trim())
        site.userId = raw.userId.trim();
      const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
      if (apiKey) {
        await this.deps.vault.with(async (data) => {
          data.siteKeys[id] = apiKey;
          await this.deps.vault.write(data);
        });
      }
      await updateJson(this.deps.paths.sites, { sites: [] }, (file) => ({
        sites: [...file.sites, site]
      }));
      taken.add(id);
      takenRemote.add(remoteIdRaw);
      report.added.push(id);
    }
    this.deps.logger.info("template.import", `\u5BFC\u5165\u5B8C\u6210\uFF1A\u65B0\u589E ${report.added.length}\uFF0C\u8DF3\u8FC7 ${report.skipped.length}`);
    return report;
  }
}
function lastFailDay(state) {
  const days = Object.entries(state.days ?? {}).filter(([, rec]) => rec.status === "fail").map(([day]) => day).sort();
  return days.at(-1) ?? null;
}
function pick(value, allowed, field) {
  const v = String(value ?? "");
  if (!allowed.has(v))
    throw new ApiError(400, `invalid_${field}`, `${field} \u53D6\u503C\u975E\u6CD5\uFF1A${v}`);
  return v;
}
function cleanName(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
}
function numberOr(value, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function sanitizePath(value) {
  const raw = String(value ?? "").trim();
  if (!raw)
    return "/api/user/sign_in";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("://"))
    return "/api/user/sign_in";
  return raw.slice(0, 200);
}

// src/shared/lock.ts
import { open, readFile as readFile3, stat, unlink as unlink3 } from "fs/promises";
async function acquireCheckinLock(path, opts = {}) {
  const staleMs = opts.staleMs ?? 10 * 60000;
  const now = opts.now ?? Date.now;
  await ensureDir(path.replace(/[\\/][^\\/]+$/, ""));
  for (let attempt = 0;attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: now() }));
      await handle.close();
      let released = false;
      return {
        async release() {
          if (released)
            return;
          released = true;
          await unlink3(path).catch(() => {});
        }
      };
    } catch (err) {
      if (err?.code !== "EEXIST")
        throw err;
      let age = Infinity;
      try {
        const st = await stat(path);
        age = now() - st.mtimeMs;
      } catch {}
      if (age <= staleMs)
        return null;
      try {
        await unlink3(path);
      } catch {}
      if (attempt === 1)
        return null;
    }
  }
  return null;
}

// src/shared/http.ts
var CHALLENGE_MARKERS = ["var arg1=", "CF_APP_WAF", "Just a moment", "cf-challenge", "challenge-platform"];
async function httpRequest(url, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const maxBodyBytes = opts.maxBodyBytes ?? 1048576;
  let res;
  try {
    res = await fetchImpl(url, {
      method: opts.method ?? "GET",
      headers: opts.headers,
      body: opts.body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      status: 0,
      ok: false,
      body: "",
      headers: {},
      redirected: false,
      timedOut,
      error: timedOut ? `\u8BF7\u6C42\u8D85\u65F6\uFF08${timeoutMs}ms\uFF09` : redact(err?.message ?? String(err))
    };
  }
  const headers = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  const status = res.status;
  const redirected = status >= 300 && status < 400;
  const location = headers["location"];
  let body = "";
  let error;
  if (!redirected && res.body) {
    try {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done)
          break;
        total += value.byteLength;
        if (total > maxBodyBytes) {
          await reader.cancel().catch(() => {});
          error = `\u54CD\u5E94\u4F53\u8D85\u8FC7 ${maxBodyBytes} \u5B57\u8282\uFF0C\u5DF2\u622A\u65AD\u8BFB\u53D6`;
          break;
        }
        chunks.push(value);
      }
      body = Buffer.concat(chunks).toString("utf8");
    } catch (err) {
      error = redact(err?.message ?? String(err));
    }
  } else if (redirected) {
    await res.body?.cancel().catch(() => {});
  }
  const challenge = CHALLENGE_MARKERS.find((m) => body.includes(m));
  return { status, ok: status >= 200 && status < 300, body, headers, redirected, location, challenge, error };
}
function diagnostic(outcome) {
  if (outcome.timedOut)
    return "\u8BF7\u6C42\u8D85\u65F6\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u4EE3\u7406";
  if (outcome.error && !outcome.status)
    return outcome.error;
  if (outcome.redirected) {
    return `\u7AD9\u70B9\u8FD4\u56DE ${outcome.status} \u91CD\u5B9A\u5411${outcome.location ? ` \u2192 ${outcome.location}` : ""}\uFF0C\u672A\u8DDF\u968F\uFF1B\u82E5\u4E3A\u767B\u5F55/\u98CE\u63A7\u8DF3\u8F6C\uFF0C\u8BF7\u628A\u7B7E\u5230\u6A21\u5F0F\u5207\u56DE manual_only`;
  }
  if (outcome.status === 401)
    return "401 \u9274\u6743\u5931\u8D25\uFF1AKey \u65E0\u6548\u3001\u8FC7\u671F\u6216\u8BE5\u63A5\u53E3\u9700\u8981\u7F51\u9875\u767B\u5F55\u6001";
  if (outcome.status === 403)
    return "403 \u88AB\u62D2\u7EDD\uFF1AKey \u65E0\u6743\u9650\u6216\u89E6\u53D1\u4E86\u7AD9\u70B9\u98CE\u63A7";
  if (outcome.challenge)
    return "\u68C0\u6D4B\u5230 JavaScript/WAF \u6311\u6218\uFF0C\u7EAF HTTP \u65E0\u6CD5\u5B8C\u6210\uFF1B\u8BF7\u628A\u7B7E\u5230\u6A21\u5F0F\u5207\u56DE manual_only";
  if (outcome.status === 429)
    return "429 \u8BF7\u6C42\u8FC7\u4E8E\u9891\u7E41\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5";
  if (outcome.status >= 500)
    return `\u4E0A\u6E38 ${outcome.status} \u9519\u8BEF\uFF0C\u7AD9\u70B9\u6682\u65F6\u4E0D\u53EF\u7528`;
  return null;
}
function parseJsonBody(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

// src/service/checkin.ts
function authHeaders(site, key) {
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${key}`
  };
  if (site.userId)
    headers["New-Api-User"] = site.userId;
  return headers;
}
async function fetchSelf(ctx, site, key) {
  const url = `${site.origin}/api/user/self`;
  const outcome = await httpRequest(url, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: authHeaders(site, key)
  });
  return { outcome, json: parseJsonBody(outcome.body) };
}
async function getBalance(ctx, site, key) {
  const { outcome, json } = await fetchSelf(ctx, site, key);
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "balance_failed", diag ?? `\u4F59\u989D\u63A5\u53E3\u8FD4\u56DE ${outcome.status}`);
  }
  const data = extractData(json);
  const quota = numberField(data, "quota");
  const used = numberField(data, "used_quota");
  const perUsd = site.quotaPerUsd > 0 ? site.quotaPerUsd : 500000;
  return {
    ok: true,
    quota,
    usedQuota: used,
    remainingUsd: quota / perUsd,
    usedUsd: used / perUsd,
    fetchedAt: new Date(ctx.now()).toISOString()
  };
}
async function getTokens(ctx, site, key) {
  const outcome = await httpRequest(`${site.origin}/api/token/?p=1&size=100`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: authHeaders(site, key)
  });
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag)
    throw new ApiError(502, "tokens_failed", diag ?? `Token \u63A5\u53E3\u8FD4\u56DE ${outcome.status}`);
  const parsed = parseJsonBody(outcome.body);
  const data = extractData(parsed);
  const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  return items.map((item) => {
    const rawKey = String(item?.key ?? "");
    return {
      id: item?.id,
      name: String(item?.name ?? ""),
      maskedKey: rawKey ? maskForDisplay(rawKey) : "",
      remainQuota: nullableNumber(item?.remain_quota),
      usedQuota: nullableNumber(item?.used_quota),
      unlimited: item?.unlimited_quota === true
    };
  });
}
async function dryRunSite(ctx, site) {
  return ctx.store.withKey(site.id, (key) => dryRunWithKey(ctx, site, key));
}
async function dryRunWithKey(ctx, site, key) {
  {
    const { outcome } = await fetchSelf(ctx, site, key);
    const diag = diagnostic(outcome);
    const today = dayKey(ctx.now());
    if (!outcome.ok || diag) {
      await record(ctx, site, today, "fail", "dryrun", diag ?? `HTTP ${outcome.status}`, true);
      return {
        ok: false,
        siteId: site.id,
        day: today,
        status: "fail",
        streak: (await ctx.store.checkinState(site.id)).streak,
        dryRun: true,
        idempotent: false,
        message: diag ?? `dryRun \u5931\u8D25\uFF1AHTTP ${outcome.status}`,
        httpStatus: outcome.status
      };
    }
    const state = await record(ctx, site, today, "dry", "dryrun", undefined, true);
    return {
      ok: true,
      siteId: site.id,
      day: today,
      status: "dry",
      streak: state.streak,
      dryRun: true,
      idempotent: false,
      message: "dryRun \u6210\u529F\uFF08\u4EC5\u8BF7\u6C42 /api/user/self\uFF0C\u672A\u8C03\u7528\u7B7E\u5230\u63A5\u53E3\uFF09",
      httpStatus: outcome.status
    };
  }
}
async function httpCheckin(ctx, site, source, note) {
  const today = dayKey(ctx.now());
  const before = await ctx.store.checkinState(site.id);
  if (before.days?.[today]?.status === "ok") {
    return {
      ok: true,
      siteId: site.id,
      day: today,
      status: "ok",
      streak: before.streak,
      dryRun: false,
      idempotent: true,
      message: "\u4ECA\u65E5\u5DF2\u7B7E\u5230\uFF0C\u5E42\u7B49\u8DF3\u8FC7"
    };
  }
  return ctx.store.withKey(site.id, (key) => httpCheckinWithKey(ctx, site, key, source, note));
}
async function httpCheckinWithKey(ctx, site, key, source, note) {
  const today = dayKey(ctx.now());
  const before = await ctx.store.checkinState(site.id);
  if (before.days?.[today]?.status === "ok") {
    return {
      ok: true,
      siteId: site.id,
      day: today,
      status: "ok",
      streak: before.streak,
      dryRun: false,
      idempotent: true,
      message: "\u4ECA\u65E5\u5DF2\u7B7E\u5230\uFF0C\u5E42\u7B49\u8DF3\u8FC7"
    };
  }
  {
    const url = `${site.origin}${site.checkinPath ?? "/api/user/sign_in"}`;
    const outcome = await httpRequest(url, {
      fetchImpl: ctx.fetchImpl,
      method: "POST",
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers: { ...authHeaders(site, key), "Content-Type": "application/json" },
      body: "{}"
    });
    const diag = diagnostic(outcome);
    const parsed = parseJsonBody(outcome.body);
    const apiFailure = apiSaysFailed(parsed);
    const ok = outcome.ok && !diag && !apiFailure;
    const message = ok ? "\u7B7E\u5230\u6210\u529F" : diag ?? (apiFailure ? `\u7AD9\u70B9\u8FD4\u56DE\u5931\u8D25\uFF1A${apiFailure}` : `\u7B7E\u5230\u63A5\u53E3\u8FD4\u56DE HTTP ${outcome.status}`);
    const state = await record(ctx, site, today, ok ? "ok" : "fail", source, ok ? note : message, false);
    if (ok)
      ctx.logger.info("checkin.ok", `\u7AD9\u70B9 ${site.id} \u7B7E\u5230\u6210\u529F\uFF08${source}\uFF09`, site.id);
    else
      ctx.logger.warn("checkin.fail", `\u7AD9\u70B9 ${site.id} \u7B7E\u5230\u5931\u8D25\uFF1A${message}`, site.id);
    return {
      ok,
      siteId: site.id,
      day: today,
      status: ok ? "ok" : "fail",
      streak: state.streak,
      dryRun: false,
      idempotent: false,
      message,
      httpStatus: outcome.status
    };
  }
}
async function manualPunch(ctx, site, note) {
  const today = dayKey(ctx.now());
  const state = await ctx.store.checkinState(site.id);
  const existing = state.days?.[today];
  if (existing?.status === "ok") {
    return {
      ok: true,
      siteId: site.id,
      day: today,
      status: "ok",
      streak: state.streak,
      dryRun: false,
      idempotent: true,
      message: "\u4ECA\u65E5\u5DF2\u6253\u5361\uFF0C\u5E42\u7B49"
    };
  }
  const next = await record(ctx, site, today, "ok", "manual", note, false);
  ctx.logger.info("checkin.manual", `\u7AD9\u70B9 ${site.id} \u4EBA\u5DE5\u6253\u5361`, site.id);
  return {
    ok: true,
    siteId: site.id,
    day: today,
    status: "ok",
    streak: next.streak,
    dryRun: false,
    idempotent: false,
    message: "\u4EBA\u5DE5\u6253\u5361\u6210\u529F"
  };
}
async function record(ctx, site, today, status, source, note, preserveStreak) {
  const current = await ctx.store.checkinState(site.id);
  const days = { ...current.days };
  const prev = days[today];
  if (prev?.status === "ok" && status !== "ok") {
    return current;
  }
  const at = new Date(ctx.now()).toISOString();
  if (status === "dry" && prev?.status === "ok")
    return current;
  let streak = current.streak;
  let lastDay = current.lastDay;
  if (status === "ok") {
    if (lastDay === today) {
      streak = current.streak;
    } else if (lastDay && dayDiff(lastDay, today) === 1) {
      streak = current.streak + 1;
    } else {
      streak = 1;
    }
    lastDay = today;
  } else if (!preserveStreak) {}
  days[today] = {
    status,
    at,
    source,
    ...note ? { note: redact(note).slice(0, 500) } : {}
  };
  const next = { lastDay, streak, days };
  await ctx.store.writeCheckinState(site.id, next);
  return next;
}
async function startupCatchup(ctx) {
  const lock = await acquireCheckinLock(ctx.paths.lock, { now: ctx.now });
  if (!lock) {
    ctx.logger.info("checkin.catchup", "\u8865\u7B7E\u9501\u88AB\u5360\u7528\uFF0C\u8DF3\u8FC7\u672C\u6B21\u542F\u52A8\u8865\u7B7E");
    return { skipped: true, checked: 0, ok: 0, failed: 0 };
  }
  let checked = 0;
  let ok = 0;
  let failed = 0;
  try {
    const sites = await ctx.store.list();
    const targets = sites.filter((s) => s.checkinMode === "http_auto");
    if (!targets.length)
      return { skipped: false, checked: 0, ok: 0, failed: 0 };
    const today = dayKey(ctx.now());
    const keys = await ctx.store.readVault((d) => ({ ...d.siteKeys }));
    try {
      for (const site of targets) {
        try {
          const state = await ctx.store.checkinState(site.id);
          const rec = state.days?.[today];
          if (rec?.status === "ok")
            continue;
          if (rec?.status === "fail") {
            ctx.logger.info("checkin.catchup", `\u7AD9\u70B9 ${site.id} \u4ECA\u65E5\u5DF2\u5931\u8D25\uFF0C\u81EA\u52A8\u8865\u7B7E\u4E0D\u91CD\u8BD5`, site.id);
            continue;
          }
          const key = keys[site.id];
          if (!key) {
            ctx.logger.warn("checkin.catchup", `\u7AD9\u70B9 ${site.id} \u65E0 Key\uFF0C\u8DF3\u8FC7`, site.id);
            continue;
          }
          checked++;
          const result = await httpCheckinWithKey(ctx, site, key, "auto");
          if (result.ok)
            ok++;
          else
            failed++;
        } catch (err) {
          failed++;
          ctx.logger.error("checkin.catchup", `\u7AD9\u70B9 ${site.id} \u8865\u7B7E\u5F02\u5E38\uFF1A${redact(err?.message ?? err)}`, site.id);
        }
      }
    } finally {
      for (const k of Object.keys(keys))
        delete keys[k];
    }
    return { skipped: false, checked, ok, failed };
  } finally {
    await lock.release();
  }
}
function extractData(parsed) {
  if (parsed && typeof parsed === "object") {
    const obj = parsed;
    if (obj.data !== undefined)
      return obj.data;
    return obj;
  }
  return null;
}
function numberField(data, key) {
  const n = Number(data?.[key] ?? 0);
  return Number.isFinite(n) ? n : 0;
}
function nullableNumber(v) {
  if (v === null || v === undefined)
    return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function apiSaysFailed(parsed) {
  if (!parsed || typeof parsed !== "object")
    return null;
  const obj = parsed;
  if (obj.success === false)
    return String(obj.message ?? obj.msg ?? "success=false");
  if (obj.ok === false)
    return String(obj.message ?? obj.msg ?? "ok=false");
  if (typeof obj.code === "number" && obj.code !== 0 && obj.code !== 200 && !obj.data) {
    return String(obj.message ?? obj.msg ?? `code=${obj.code}`);
  }
  return null;
}
function maskForDisplay(raw) {
  if (raw.length <= 8)
    return raw.slice(0, 2) + "***";
  const prefix = raw.startsWith("sk-") ? raw.slice(0, 5) : raw.slice(0, 3);
  return `${prefix}\u2026${raw.slice(-4)}`;
}

// src/service/balance.ts
async function balanceFor(ctx, site, key) {
  const current = await getBalance(ctx, site, key);
  const today = dayKey(ctx.now());
  const file = await readJson(ctx.paths.balances, { sites: {} });
  const prev = file.sites?.[site.id]?.days?.[today];
  const start = prev?.startUsd ?? current.remainingUsd;
  await updateJson(ctx.paths.balances, { sites: {} }, (f) => {
    const siteEntry = f.sites[site.id] ?? { days: {} };
    const days = {
      ...siteEntry.days,
      [today]: {
        startUsd: prev?.startUsd ?? current.remainingUsd,
        lastUsd: current.remainingUsd,
        at: current.fetchedAt
      }
    };
    const trimmed = Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).slice(-60));
    return { sites: { ...f.sites, [site.id]: { days: trimmed } } };
  });
  return {
    ...current,
    todayChangeUsd: round6(current.remainingUsd - start)
  };
}
function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

// src/service/probe.ts
function probeHeaders(proto, key) {
  if (proto === "anthropic") {
    return { "x-api-key": key, "anthropic-version": "2023-06-01", Accept: "application/json" };
  }
  if (proto === "gemini") {
    return { "x-goog-api-key": key, Accept: "application/json" };
  }
  return { Authorization: `Bearer ${key}`, Accept: "application/json" };
}
async function modelsUrl(proto, baseUrl) {
  const base = baseUrl.replace(/\/+$/, "");
  if (proto === "gemini") {
    return base.endsWith("/v1beta") ? [`${base}/models`] : [`${base}/v1beta/models`];
  }
  return [`${base}/models`, `${base}/v1/models`];
}
async function listModels(ctx, site, key, opts = {}) {
  const urls = await modelsUrl(site.proto, site.baseUrl);
  let lastDiag = "";
  let lastStatus = 0;
  for (const url of urls) {
    const outcome = await httpRequest(url, {
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers: probeHeaders(site.proto, key)
    });
    lastStatus = outcome.status;
    const diag = diagnostic(outcome);
    if (outcome.ok && !diag) {
      const models = parseModels(site.proto, parseJsonBody(outcome.body));
      if (opts.record !== false) {
        await recordHealth(ctx.paths.health, site.id, (h) => ({
          ...h,
          healthy: false,
          lastOkAt: new Date(ctx.now()).toISOString(),
          lastAttemptAt: new Date(ctx.now()).toISOString(),
          models,
          lastError: undefined
        }));
      }
      ctx.logger.info("probe.models", `\u7AD9\u70B9 ${site.id} \u62C9\u53D6\u6A21\u578B ${models.length} \u4E2A`, site.id);
      return models;
    }
    lastDiag = diag ?? `HTTP ${outcome.status}`;
    if (outcome.status !== 404)
      break;
  }
  if (opts.record !== false) {
    await recordHealth(ctx.paths.health, site.id, (h) => ({
      ...h,
      lastAttemptAt: new Date(ctx.now()).toISOString(),
      lastError: redact(lastDiag || `HTTP ${lastStatus}`).slice(0, 300)
    }));
  }
  throw new ApiError(502, "models_failed", `\u6A21\u578B\u5217\u8868\u5931\u8D25\uFF1A${lastDiag || `HTTP ${lastStatus}`}`);
}
async function probeSite(ctx, site, key, model) {
  const limit = ctx.settings.probeLimitPerHour;
  const now = ctx.now();
  await enforceRateLimit(ctx.paths.probes, site.id, limit, now);
  const health = (await readHealth(ctx.paths.health))[site.id];
  let useModel = model?.trim() || health?.models?.[0];
  if (!useModel) {
    const models = await listModels(ctx, site, key);
    useModel = models[0];
  }
  if (!useModel)
    throw new ApiError(502, "no_model", "\u7AD9\u70B9\u6CA1\u6709\u53EF\u7528\u6A21\u578B\uFF0C\u65E0\u6CD5\u63A2\u6D3B");
  const request = buildProbeRequest(site, useModel, key);
  const outcome = await httpRequest(request.url, {
    fetchImpl: ctx.fetchImpl,
    method: "POST",
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers: request.headers,
    body: JSON.stringify(request.body)
  });
  const diag = diagnostic(outcome);
  const zeroed = detectsZero(outcome.body, outcome.status);
  const ok = outcome.ok && !diag && !zeroed;
  const message = ok ? "\u63A2\u6D3B\u6210\u529F" : zeroed ? "\u63A2\u6D3B\u663E\u793A\u989D\u5EA6/\u4F59\u989D\u4E0D\u8DB3\uFF0C\u5DF2\u6807\u8BB0\u5F52\u96F6" : diag ?? `\u63A2\u6D3B\u5931\u8D25\uFF1AHTTP ${outcome.status}`;
  await recordHealth(ctx.paths.health, site.id, (h) => ({
    ...h,
    healthy: ok ? true : zeroed ? false : h.healthy,
    lastAttemptAt: new Date(now).toISOString(),
    ...ok ? { lastOkAt: new Date(now).toISOString(), zeroed: false, lastError: undefined } : {},
    ...zeroed ? { zeroed: true } : {},
    ...!ok && !zeroed ? { lastError: redact(message).slice(0, 300) } : {}
  }));
  if (ok)
    ctx.logger.info("probe.ok", `\u7AD9\u70B9 ${site.id} \u63A2\u6D3B\u6210\u529F (${useModel})`, site.id);
  else
    ctx.logger.warn("probe.fail", `\u7AD9\u70B9 ${site.id} \u63A2\u6D3B\u5931\u8D25\uFF1A${message}`, site.id);
  return { ok, model: useModel, status: outcome.status, message };
}
function healthView(h, now) {
  const base = h ?? {
    healthy: false,
    lastOkAt: null,
    lastAttemptAt: null,
    zeroed: false,
    models: []
  };
  const healthy = !base.zeroed && isIsoWithin(base.lastOkAt, now, DAY_MS);
  return { ...base, healthy };
}
async function readHealth(paths) {
  const file = await readJson(paths.health, { sites: {} });
  return file.sites ?? {};
}
async function getHealth(ctx, siteId) {
  const h = (await readHealth(ctx.paths))[siteId];
  return healthView(h, ctx.now());
}
async function recordHealth(path, siteId, fn) {
  await updateJson(path, { sites: {} }, (file) => {
    const prev = file.sites[siteId] ?? {
      healthy: false,
      lastOkAt: null,
      lastAttemptAt: null,
      zeroed: false,
      models: []
    };
    return { sites: { ...file.sites, [siteId]: fn(prev) } };
  });
}
async function enforceRateLimit(path, siteId, limit, now) {
  let retryAfter = 0;
  await updateJson(path, { sites: {} }, (file) => {
    const entry = file.sites[siteId] ?? { times: [] };
    const recent = entry.times.map((t) => Date.parse(t)).filter((t) => Number.isFinite(t) && now - t < HOUR_MS);
    if (recent.length >= limit) {
      const oldest = Math.min(...recent);
      retryAfter = Math.max(1, Math.ceil((oldest + HOUR_MS - now) / 1000));
      throw new ApiError(429, "probe_rate_limited", `\u8BE5\u7AD9\u70B9\u6BCF\u5C0F\u65F6\u6700\u591A\u63A2\u6D3B ${limit} \u6B21\uFF0C\u8BF7 ${retryAfter} \u79D2\u540E\u518D\u8BD5`, {
        retryAfter
      });
    }
    recent.push(now);
    return {
      sites: { ...file.sites, [siteId]: { times: recent.map((t) => new Date(t).toISOString()) } }
    };
  });
}
function buildProbeRequest(site, model, key) {
  const base = site.baseUrl.replace(/\/+$/, "");
  if (site.proto === "anthropic") {
    return {
      url: `${base}/messages`,
      headers: { ...probeHeaders("anthropic", key), "content-type": "application/json" },
      body: { model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }
    };
  }
  if (site.proto === "gemini") {
    const root = base.endsWith("/v1beta") ? base : `${base}/v1beta`;
    return {
      url: `${root}/models/${encodeURIComponent(model.replace(/^models\//, ""))}:generateContent`,
      headers: { ...probeHeaders("gemini", key), "content-type": "application/json" },
      body: {
        contents: [{ parts: [{ text: "ping" }] }],
        generationConfig: { maxOutputTokens: 1 }
      }
    };
  }
  const root = /\/v\d+$/.test(base) ? base : `${base}/v1`;
  return {
    url: `${root}/chat/completions`,
    headers: { ...probeHeaders("openai", key), "content-type": "application/json" },
    body: { model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }
  };
}
function parseModels(proto, parsed) {
  if (!parsed || typeof parsed !== "object")
    return [];
  const obj = parsed;
  const arr = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  return arr.map((m) => String(m?.id ?? m?.name ?? "").replace(/^models\//, "")).filter(Boolean).slice(0, 500);
}
function detectsZero(body, status) {
  if (status >= 200 && status < 300)
    return false;
  return /insufficient|quota|balance|\u4F59\u989D|\u989D\u5EA6\u4E0D\u8DB3|\u4F59\u989D\u4E0D\u8DB3|exceeded/i.test(body);
}

// src/service/magpie.ts
import { readFile as readFile4 } from "fs/promises";
var ID_LIKE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
var HOST_LIKE = /[.:]/;

class MagpieCli {
  deps;
  runner;
  constructor(deps) {
    this.deps = deps;
    this.runner = deps.runner ?? this.realRunner();
  }
  realRunner() {
    if (this.deps.stubFixture || process.env.MAGPIE_CLI_STUB === "1") {
      return async (args) => this.stubRun(args);
    }
    return (args, opts) => runProcess("magpie", args, {
      stdin: opts?.stdin,
      timeoutMs: this.deps.timeoutMs
    });
  }
  async providers() {
    const result = await this.run(["providers"]);
    const raw = redact(result.stdout);
    return { raw, providers: parseProviders(result.stdout) };
  }
  async add(site, key, models) {
    const protoArg = site.proto === "anthropic" ? `anthropic=${site.baseUrl}` : site.proto === "gemini" ? `gemini=${site.baseUrl}` : `url=${site.baseUrl}`;
    const args = [
      "provider",
      "add",
      /^-/.test(site.name) ? site.id : site.name,
      `id=${site.id}`,
      protoArg,
      `key=${key}`,
      ...models.length ? [`models=${models.join(",")}`] : []
    ];
    const result = await this.run(args);
    if (!result || result.code !== 0) {
      throw new ApiError(502, "magpie_add_failed", `magpie provider add \u5931\u8D25\uFF1A${this.errText(result)}`);
    }
    this.deps.logger.info("magpie.add", `\u5DF2\u52A0\u5165\u672C\u673A Magpie\uFF1A${site.id}`);
  }
  async remove(id) {
    const result = await this.run(["provider", "rm", id]);
    if (!result || result.code !== 0) {
      throw new ApiError(502, "magpie_rm_failed", `magpie provider rm \u5931\u8D25\uFF1A${this.errText(result)}`);
    }
    this.deps.logger.info("magpie.remove", `\u5DF2\u4ECE\u672C\u673A Magpie \u79FB\u9664\uFF1A${id}`);
  }
  async setKey(id, key) {
    const result = await this.run(["provider", "keys", id, "add", "-"], { stdin: key });
    if (!result || result.code !== 0) {
      throw new ApiError(502, "magpie_key_failed", `magpie provider keys \u5931\u8D25\uFF1A${this.errText(result)}`);
    }
  }
  async test(id) {
    const result = await this.run(["provider", "test", id]);
    return { ok: result.code === 0, output: redact(`${result.stdout}
${result.stderr}`).trim() };
  }
  async models(id) {
    const result = await this.run(["provider", "models", id]);
    return redact(result.stdout).trim();
  }
  async run(args, opts) {
    try {
      const result = await this.runner(args, opts);
      if (result.timedOut) {
        throw new ApiError(504, "magpie_timeout", `magpie ${redact(args[0])} \u8D85\u65F6\uFF08${this.deps.timeoutMs}ms\uFF09`);
      }
      if (result.spawnError) {
        throw new ApiError(502, "magpie_spawn_failed", `\u65E0\u6CD5\u542F\u52A8 magpie\uFF1A${result.spawnError}`);
      }
      return result;
    } catch (err) {
      if (err instanceof ApiError)
        throw err;
      throw new ApiError(502, "magpie_failed", `magpie \u8C03\u7528\u5931\u8D25\uFF1A${redact(String(err?.message ?? err))}`);
    }
  }
  errText(result) {
    if (!result)
      return "\u65E0\u7ED3\u679C";
    return redact((result.stderr || result.stdout || `exit ${result.code}`).trim()).slice(0, 400);
  }
  async stubRun(args) {
    const path = this.deps.stubFixture ?? process.env.MAGPIE_CLI_STUB_FIXTURE ?? "";
    if (!path) {
      return { code: 1, stdout: "", stderr: "MAGPIE_CLI_STUB=1 \u4F46\u672A\u63D0\u4F9B MAGPIE_CLI_STUB_FIXTURE" };
    }
    let fixture = {};
    try {
      fixture = JSON.parse(await readFile4(path, "utf8"));
    } catch (err) {
      return { code: 1, stdout: "", stderr: `\u6869\u5939\u5177\u8BFB\u53D6\u5931\u8D25\uFF1A${err?.message ?? err}` };
    }
    const key = args[0] === "provider" ? `provider:${args[1] ?? ""}` : args[0];
    const entry = fixture[key] ?? fixture["*"];
    if (!entry) {
      return { code: 1, stdout: "", stderr: `\u6869\u6CA1\u6709\u5B9A\u4E49 ${key}\uFF1B\u53C2\u6570\uFF1A${redact(args.join(" "))}` };
    }
    if (entry.code === 0 || entry.code === undefined) {
      if (args[0] === "provider" && args[1] === "add") {
        const bad = args.slice(3).filter((a) => !/^[a-z]+(\.\S+)?=/.test(a));
        if (bad.length)
          return { code: 1, stdout: "", stderr: `\u6869\u53C2\u6570\u6821\u9A8C\u5931\u8D25\uFF1A${redact(bad.join(" "))}` };
      }
    }
    return { code: entry.code ?? 0, stdout: entry.stdout ?? "", stderr: entry.stderr ?? "", timedOut: false };
  }
}
function parseProviders(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^usage:|^magpie:/.test(line.trim()))
      continue;
    const tokens = line.trim().split(/\s+/);
    let idIndex = -1;
    for (let i = 1;i < tokens.length - 1; i++) {
      if (ID_LIKE.test(tokens[i]) && HOST_LIKE.test(tokens[i + 1])) {
        idIndex = i;
        break;
      }
    }
    if (idIndex === -1)
      continue;
    const id = tokens[idIndex];
    const nameTokens = tokens.slice(0, idIndex);
    while (nameTokens.length && ["custom", "preset"].includes(nameTokens[nameTokens.length - 1].toLowerCase())) {
      nameTokens.pop();
    }
    const enabled = line.includes("\u25CF");
    const modelsMatch = /(\d+(?:\s+of\s+\d+)?\s+models?)/i.exec(line);
    rows.push({
      id,
      name: nameTokens.join(" ") || id,
      enabled,
      models: modelsMatch?.[1] ?? ""
    });
  }
  return rows;
}

// src/service/remote.ts
import { createConnection } from "net";
async function withRemote(deps, fn) {
  if (deps.settings.remote.baseUrl) {
    assertTunnelBase(deps.settings.remote.baseUrl);
    return fn(deps.settings.remote.baseUrl.replace(/\/+$/, ""));
  }
  const opener = deps.openTunnel ?? openSshTunnel;
  const tunnel = await opener(deps.settings);
  try {
    return await fn(tunnel.baseUrl.replace(/\/+$/, ""));
  } finally {
    await tunnel.close().catch(() => {});
  }
}
async function syncSite(deps, site, key, models, token) {
  const target = parseHttpUrl(site.baseUrl, { requireHttps: true });
  if (target.issue || !target.url) {
    throw new ApiError(400, "remote_base_url_invalid", `\u8FDC\u7AEF\u63A8\u9001\u8981\u6C42 https \u516C\u7F51\u5730\u5740\uFF1A${target.issue}`);
  }
  if (!models.length) {
    throw new ApiError(400, "no_models", "\u6CA1\u6709\u53EF\u63A8\u9001\u7684\u6A21\u578B\uFF0C\u8BF7\u5148\u62C9\u53D6\u6A21\u578B\u5217\u8868");
  }
  return withRemote(deps, async (baseUrl) => {
    const body = {
      id: site.remoteId,
      name: site.name,
      baseUrl: site.baseUrl.replace(/\/+$/, ""),
      apiKey: key,
      proto: site.proto,
      models,
      connect: deps.settings.remote.connect
    };
    const outcome = await httpRequest(`${baseUrl}/api/channels/sync`, {
      fetchImpl: deps.fetchImpl,
      method: "POST",
      timeoutMs: deps.settings.remote.timeoutMs,
      headers: {
        "X-Welfare-Token": token,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    const diag = describeRemoteFailure(outcome.status, outcome);
    if (!outcome.ok || diag) {
      deps.logger.warn("remote.sync.fail", `\u7AD9\u70B9 ${site.id} \u63A8\u9001\u5931\u8D25\uFF1AHTTP ${outcome.status} ${diag ?? ""}`, site.id);
      throw new ApiError(502, "remote_sync_failed", `\u8FDC\u7AEF\u63A8\u9001\u5931\u8D25\uFF08HTTP ${outcome.status}\uFF09\uFF1A${diag ?? "\u672A\u77E5\u9519\u8BEF"}`);
    }
    const parsed = parseJsonBody(outcome.body);
    const action = typeof parsed?.action === "string" ? parsed.action : undefined;
    deps.logger.info("remote.sync.ok", `\u7AD9\u70B9 ${site.id} \u5DF2\u63A8\u9001\u8FDC\u7AEF${action ? `\uFF08${action}\uFF09` : ""}`, site.id);
    return { ok: true, id: site.remoteId, action, status: outcome.status, message: "\u8FDC\u7AEF\u540C\u6B65\u6210\u529F" };
  });
}
async function removeRemote(deps, remoteId, token) {
  return withRemote(deps, async (baseUrl) => {
    const outcome = await httpRequest(`${baseUrl}/api/sites/${encodeURIComponent(remoteId)}`, {
      fetchImpl: deps.fetchImpl,
      method: "DELETE",
      timeoutMs: deps.settings.remote.timeoutMs,
      headers: { "X-Welfare-Token": token }
    });
    if (outcome.status === 404) {
      deps.logger.info("remote.remove.ok", `\u8FDC\u7AEF\u5DF2\u4E0D\u5B58\u5728 ${remoteId}\uFF0C\u5E42\u7B49\u6210\u529F`);
      return { ok: true, id: remoteId, status: 404, message: "\u8FDC\u7AEF\u5DF2\u4E0D\u5B58\u5728\uFF0C\u89C6\u4E3A\u6210\u529F" };
    }
    if (outcome.status === 409) {
      throw new ApiError(409, "remote_preset", "\u8BE5\u7AD9\u70B9\u662F\u8FDC\u7AEF\u9884\u8BBE\u6E20\u9053\uFF0C\u4E0D\u80FD\u5220\u9664\uFF1B\u4EC5\u652F\u6301\u65AD\u5F00\u6216\u6E05\u7A7A Key\u3002");
    }
    const diag = describeRemoteFailure(outcome.status, outcome);
    if (!outcome.ok || diag) {
      throw new ApiError(502, "remote_remove_failed", `\u8FDC\u7AEF\u79FB\u9664\u5931\u8D25\uFF08HTTP ${outcome.status}\uFF09\uFF1A${diag ?? "\u672A\u77E5\u9519\u8BEF"}`);
    }
    deps.logger.info("remote.remove.ok", `\u5DF2\u4ECE\u8FDC\u7AEF\u79FB\u9664 ${remoteId}`);
    return { ok: true, id: remoteId, status: outcome.status, message: "\u8FDC\u7AEF\u79FB\u9664\u6210\u529F" };
  });
}
async function openSshTunnel(settings) {
  const { localPort, remotePort, sshHost, timeoutMs } = settings.remote;
  const args = [
    "-N",
    "-L",
    `${localPort}:127.0.0.1:${remotePort}`,
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    sshHost
  ];
  const Bun = globalThis.Bun;
  if (!Bun?.spawn)
    throw new ApiError(500, "tunnel_unsupported", "\u5F53\u524D\u8FD0\u884C\u65F6\u4E0D\u80FD\u542F\u52A8 ssh \u8FDB\u7A0B");
  let proc;
  try {
    proc = Bun.spawn({
      cmd: ["ssh", ...args],
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true
    });
  } catch (err) {
    throw new ApiError(502, "tunnel_spawn_failed", `\u65E0\u6CD5\u542F\u52A8 ssh\uFF1A${err?.message ?? err}`);
  }
  let closed = false;
  const close = async () => {
    if (closed)
      return;
    closed = true;
    try {
      proc.kill();
    } catch {}
    await Promise.race([
      proc.exited,
      new Promise((r) => setTimeout(r, 3000))
    ]).catch(() => {});
  };
  try {
    await waitForPort(localPort, timeoutMs);
  } catch (err) {
    await close();
    const stderr = await new Response(proc.stderr).text().catch(() => "");
    throw new ApiError(502, "tunnel_failed", `ssh \u96A7\u9053\u672A\u5C31\u7EEA\uFF08${sshHost}: ${localPort}\u2192${remotePort}\uFF09\uFF1A${redact(stderr || err?.message || err).slice(0, 300)}`);
  }
  return { baseUrl: `http://127.0.0.1:${localPort}`, close };
}
function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + Math.min(timeoutMs, 15000);
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = createConnection({ host: "127.0.0.1", port });
      const done = (err) => {
        socket.destroy();
        if (!err)
          return resolve();
        if (Date.now() >= deadline)
          return reject(err);
        setTimeout(attempt, 200).unref?.();
      };
      socket.setTimeout(1000);
      socket.once("connect", () => done());
      socket.once("timeout", () => done(new Error("\u8FDE\u63A5\u8D85\u65F6")));
      socket.once("error", (err) => done(err));
    };
    attempt();
  });
}
function assertTunnelBase(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ApiError(400, "tunnel_base_invalid", "\u73B0\u6709\u96A7\u9053\u5730\u5740\u4E0D\u662F\u5408\u6CD5 URL");
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new ApiError(400, "tunnel_base_insecure", "X-Welfare-Token \u53EA\u5141\u8BB8\u53D1\u5F80\u672C\u673A http \u96A7\u9053\u6216 https \u5730\u5740");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ApiError(400, "tunnel_base_invalid", "\u73B0\u6709\u96A7\u9053\u5730\u5740\u5FC5\u987B\u662F\u4E0D\u5E26\u8DEF\u5F84/\u51ED\u636E\u7684 origin");
  }
}
function describeRemoteFailure(status, outcome) {
  const diag = outcome.body ? diagnostic({
    status,
    ok: status >= 200 && status < 300,
    body: outcome.body,
    headers: {},
    redirected: false
  }) : null;
  let message = "";
  try {
    const parsed = JSON.parse(outcome.body ?? "");
    message = typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message ?? parsed?.message ?? "";
  } catch {}
  if (status === 401 || status === 403)
    return `\u9274\u6743\u5931\u8D25\uFF1AX-Welfare-Token \u65E0\u6548\u6216\u65E0\u6743\u9650${message ? `\uFF08${redact(message)}\uFF09` : ""}`;
  if (status === 409)
    return `\u8FDC\u7AEF\u9884\u8BBE\u6E20\u9053\u9650\u5236${message ? `\uFF08${redact(message)}\uFF09` : ""}`;
  if (status >= 500)
    return `\u8FDC\u7AEF\u5185\u90E8\u9519\u8BEF${message ? `\uFF1A${redact(message)}` : ""}`;
  return diag ?? (message ? redact(message) : null);
}

// src/service/env.ts
import { access as access2, readdir } from "fs/promises";
import { join as join2 } from "path";
import { homedir as homedir2 } from "os";
async function detectBun() {
  const candidates = [];
  const explicit = process.env.MAGPIE_BUN?.trim();
  if (explicit) {
    candidates.push(explicit);
    if (await exists(explicit))
      return { path: explicit, source: "env", version: versionOf(explicit), candidates };
  }
  const cacheRoot = join2(homedir2(), ".cache", "magpie", "bun");
  try {
    const dirs = await readdir(cacheRoot, { withFileTypes: true });
    const versions = dirs.filter((d) => d.isDirectory()).map((d) => d.name).sort(compareVersionsDesc);
    for (const v of versions) {
      const exe = join2(cacheRoot, v, "magpie-bun.exe");
      candidates.push(exe);
      if (await exists(exe))
        return { path: exe, source: "magpie-cache", version: v, candidates };
    }
  } catch {}
  const local = process.env.LOCALAPPDATA;
  if (local) {
    const installed = join2(local, "Programs", "magpie");
    try {
      const names = await readdir(installed);
      for (const n of names) {
        if (/^(magpie-)?bun\.exe$/i.test(n)) {
          const exe = join2(installed, n);
          candidates.push(exe);
          if (await exists(exe))
            return { path: exe, source: "magpie-cache", version: null, candidates };
        }
      }
    } catch {}
  }
  const where = await runProcess("where", ["bun"], { timeoutMs: 5000 });
  if (where.code === 0) {
    const first = where.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first) {
      candidates.push(first);
      return { path: first, source: "path", version: versionOf(first), candidates };
    }
  }
  return { path: null, source: "none", version: null, candidates };
}
function versionOf(p) {
  const m = /[\\/]bun[\\/]([^\\/]+)[\\/]/.exec(p);
  return m?.[1] ?? null;
}
async function exists(p) {
  try {
    await access2(p);
    return true;
  } catch {
    return false;
  }
}
function compareVersionsDesc(a, b) {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0;i < n; i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0)
      return d;
  }
  return a.localeCompare(b);
}

// src/service/app.ts
var PAGE_NONCE_TTL_MS = 60000;
var SESSION_TTL_MS = 24 * 60 * 60 * 1000;
async function createApp(opts = {}) {
  const dataDir = opts.dataDir ?? resolveDataDir();
  const paths = pathsFor(dataDir);
  await ensureDir(dataDir);
  const pageRoot = await findPageDir();
  const logger = new Logger(paths.logs);
  const now = opts.now ?? Date.now;
  if (opts.hardenAcl !== false) {
    if (!await aclAlreadyHardened(paths.aclMarker)) {
      const warning = await hardenDataDir(dataDir, currentWindowsUser());
      if (warning)
        logger.warn("security.acl", warning);
      else
        await markAclDone(paths.aclMarker).catch(() => {});
    }
  }
  const vault = new Vault(paths.vault, paths.vaultBak);
  const token = await ensureUiToken(vault, logger);
  const store = new SiteStore({ paths, vault, logger, now });
  const settings = await readSettings(paths.settings);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ctx = { paths, store, logger, now, fetchImpl, settings };
  const magpie = new MagpieCli({
    logger,
    timeoutMs: settings.cliTimeoutMs,
    runner: opts.magpieRunner
  });
  const port = opts.port ?? 0;
  const hostname = opts.hostname ?? "127.0.0.1";
  const pageNonces = new Map;
  const sessionTokens = new Map;
  function prune(map, at, limit) {
    for (const [key, expiresAt] of map)
      if (expiresAt <= at)
        map.delete(key);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined)
        break;
      map.delete(oldest);
    }
  }
  function issueNonce() {
    const at = now();
    prune(pageNonces, at, 256);
    const nonce = randomBytes(32).toString("base64url");
    pageNonces.set(nonce, at + PAGE_NONCE_TTL_MS);
    return nonce;
  }
  function issueSession() {
    const at = now();
    prune(sessionTokens, at, 128);
    const session = randomBytes(32).toString("base64url");
    const expiresAt = at + SESSION_TTL_MS;
    sessionTokens.set(session, expiresAt);
    return { token: session, expiresAt };
  }
  function isAuthorized(request) {
    const supplied = request.headers.get("x-plugin-token") ?? "";
    if (!supplied)
      return false;
    if (tokensEqual(supplied, token))
      return true;
    const expiresAt = sessionTokens.get(supplied);
    if (!expiresAt)
      return false;
    if (expiresAt <= now()) {
      sessionTokens.delete(supplied);
      return false;
    }
    return true;
  }
  const handler = async (request) => {
    try {
      return await route(request);
    } catch (err) {
      if (err instanceof ApiError)
        return jsonError(err.status, err.code, err.message, err.detail);
      logger.error("http.unhandled", redact(err?.stack ?? err?.message ?? String(err)));
      return jsonError(500, "internal_error", "\u670D\u52A1\u5185\u90E8\u9519\u8BEF\uFF0C\u8BE6\u89C1\u65E5\u5FD7");
    }
  };
  const server = globalThis.Bun.serve({
    hostname,
    port,
    fetch: handler,
    error: (err) => {
      logger.error("http.fatal", redact(String(err?.message ?? err)));
      return jsonError(500, "internal_error", "\u670D\u52A1\u5185\u90E8\u9519\u8BEF");
    }
  });
  const actualPort = Number(server.port ?? port);
  logger.info("service.start", `Welfare Hub Service \u76D1\u542C 127.0.0.1:${actualPort}`);
  const app = {
    server,
    token,
    port: actualPort,
    paths,
    ctx,
    store,
    logger,
    async close() {
      try {
        server.stop(true);
      } catch {}
      await logger.flush();
    },
    runCatchup: () => startupCatchup(ctx)
  };
  if (opts.startCatchup !== false) {
    setTimeout(() => {
      app.runCatchup().catch((err) => logger.error("checkin.catchup", redact(String(err?.message ?? err))));
    }, 50).unref?.();
  }
  async function settingsNow() {
    return readSettings(paths.settings);
  }
  async function refreshCtxSettings() {
    ctx.settings = await settingsNow();
  }
  async function decorate(site, hasKeyOverride, cache) {
    const hasKey = hasKeyOverride ?? await store.hasKey(site.id);
    const view = await store.view(site, hasKey);
    const healthMap = cache?.health ?? await readHealth(paths);
    view.health = healthView(healthMap[site.id], now());
    const balances = cache?.balances ?? await readJson(paths.balances, { sites: {} });
    const day = dayKey(now());
    const snap = balances.sites?.[site.id]?.days?.[day];
    if (snap) {
      view.balance = {
        ok: true,
        quota: 0,
        usedQuota: 0,
        remainingUsd: snap.lastUsd,
        usedUsd: 0,
        todayChangeUsd: round62(snap.lastUsd - snap.startUsd),
        fetchedAt: snap.at
      };
    }
    return view;
  }
  async function decorateAll(sites) {
    const [keyIds, health, balances] = await Promise.all([
      store.readVault((d) => Object.keys(d.siteKeys)),
      readHealth(paths),
      readJson(paths.balances, { sites: {} })
    ]);
    const keySet = new Set(keyIds);
    const cache = { health, balances };
    return Promise.all(sites.map((s) => decorate(s, keySet.has(s.id), cache)));
  }
  function isRemoteEligible(view) {
    return (view.deployTarget === "remote_only" || view.deployTarget === "both") && !!view.health?.healthy && (view.health?.models?.length ?? 0) > 0;
  }
  async function route(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const headers = baseHeaders();
    if (!hostAllowed(request.headers.get("host"))) {
      return jsonError(403, "host_not_allowed", "Host \u5FC5\u987B\u662F 127.0.0.1 / localhost / ::1", undefined, headers);
    }
    if (!originAllowed(request.headers.get("origin"), request)) {
      return jsonError(403, "origin_not_allowed", "\u53EA\u63A5\u53D7\u540C\u6E90\u3001Origin: null \u6216\u4E0D\u5E26 Origin \u7684\u8BF7\u6C42", undefined, headers);
    }
    if (request.method === "GET" && (path === "/" || path === "/index.html")) {
      const html = await renderAppHtml(pageRoot, issueNonce());
      return new Response(html, {
        status: 200,
        headers: {
          ...headers,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": cspFor(actualPort, url)
        }
      });
    }
    if (request.method === "GET" && path === "/assets/app.js") {
      return await asset("app.js", "text/javascript; charset=utf-8", headers);
    }
    if (request.method === "GET" && path === "/assets/app.css") {
      return await asset("app.css", "text/css; charset=utf-8", headers);
    }
    if (request.method === "GET" && path === "/favicon.ico") {
      return new Response(null, { status: 204, headers });
    }
    if (!path.startsWith("/api/")) {
      return jsonError(404, "not_found", "Not found", undefined, headers);
    }
    Object.assign(headers, corsHeaders(request.headers.get("origin")));
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (path === "/api/health" && request.method === "GET") {
      return jsonResponse({ ok: true, app: "magpie-welfare-hub", version: "0.1.0", protocol: 1 }, headers);
    }
    if (path === "/api/session" && request.method === "POST") {
      const body = await readBody(request);
      const nonce = typeof body.nonce === "string" ? body.nonce : "";
      const expiresAt = nonce ? pageNonces.get(nonce) : undefined;
      if (!nonce || expiresAt === undefined || expiresAt <= now()) {
        if (nonce)
          pageNonces.delete(nonce);
        return jsonError(401, "invalid_nonce", "\u9875\u9762 nonce \u65E0\u6548\u6216\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u5237\u65B0\u9875\u9762", undefined, headers);
      }
      pageNonces.delete(nonce);
      const session = issueSession();
      return jsonResponse({ token: session.token, expiresAt: new Date(session.expiresAt).toISOString() }, headers);
    }
    if (!isAuthorized(request)) {
      return jsonError(401, "unauthorized", "\u7F3A\u5C11\u6216\u9519\u8BEF\u7684 X-Plugin-Token", undefined, headers);
    }
    const parts = path.split("/").filter(Boolean);
    const method = request.method.toUpperCase();
    if (path === "/api/overview" && method === "GET") {
      const sites = await decorateAll(await store.list());
      const today = dayKey(now());
      const counts = {
        sites: sites.length,
        healthy: sites.filter((s) => s.health?.healthy).length,
        remoteEligible: sites.filter(isRemoteEligible).length,
        checkedToday: sites.filter((s) => s.checkin?.status === "ok").length,
        failedToday: sites.filter((s) => s.checkin?.status === "fail").length,
        autoSites: sites.filter((s) => s.checkinMode === "http_auto").length
      };
      return jsonResponse({ today, counts, sites, logs: logger.recent(15) }, headers);
    }
    if (path === "/api/sites" && method === "GET") {
      const sites = await decorateAll(await store.list());
      return jsonResponse({ sites }, headers);
    }
    if (path === "/api/sites" && method === "POST") {
      const body = await readBody(request);
      const view = await store.create(body);
      const decorated = await decorate(view);
      return jsonResponse({ site: decorated }, headers, 201);
    }
    if (parts[1] === "sites" && parts[2]) {
      const id = decodeURIComponent(parts[2]);
      const site = await store.get(id);
      if (!site && parts[3] !== undefined) {
        return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
      }
      const sub = parts[3];
      const body = method === "GET" || method === "DELETE" ? {} : await readBody(request);
      if (sub === undefined && method === "PATCH") {
        const view = await store.update(id, body);
        return jsonResponse({ site: await decorate(view) }, headers);
      }
      if (sub === undefined && method === "DELETE") {
        await store.remove(id);
        return jsonResponse({ ok: true }, headers);
      }
      if (sub === "checkin" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const dryRun = body.dryRun !== false;
        if (!dryRun && site.checkinMode === "none") {
          return jsonError(409, "checkin_disabled", "\u8BE5\u7AD9\u70B9 checkinMode=none\uFF0C\u4E0D\u6267\u884C HTTP \u7B7E\u5230");
        }
        const result = dryRun ? await dryRunSite(ctx, site) : await httpCheckin(ctx, site, "manual", noteOf(body));
        return jsonResponse({ result, site: await decorate(site) }, headers);
      }
      if (sub === "manual-checkin" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const result = await manualPunch(ctx, site, noteOf(body));
        return jsonResponse({ result, site: await decorate(site) }, headers);
      }
      if (sub === "balance" && method === "GET") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const balance = await store.withKey(id, (key) => balanceFor(ctx, site, key));
        return jsonResponse({ balance }, headers);
      }
      if (sub === "tokens" && method === "GET") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const tokens = await store.withKey(id, (key) => getTokens(ctx, site, key));
        return jsonResponse({ tokens }, headers);
      }
      if (sub === "models" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const models = await store.withKey(id, (key) => listModels(ctx, site, key));
        return jsonResponse({ models, health: await getHealth(ctx, id) }, headers);
      }
      if (sub === "probe" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        if (body.confirm !== true) {
          return jsonError(409, "probe_confirm_required", "\u6700\u5C0F Token \u63A2\u6D3B\u4F1A\u6D88\u8017\u5C11\u91CF\u989D\u5EA6\uFF0C\u5FC5\u987B\u663E\u5F0F confirm=true", undefined, headers);
        }
        const model = typeof body.model === "string" ? body.model : undefined;
        const result = await store.withKey(id, (key) => probeSite(ctx, site, key, model));
        return jsonResponse({ result, health: await getHealth(ctx, id) }, headers);
      }
    }
    if (path === "/api/import/template" && method === "POST") {
      const body = await readBody(request);
      let template = body.template;
      if (template === undefined && typeof body.path === "string") {
        const target = resolve(dataDir, body.path);
        if (!target.startsWith(resolve(dataDir) + sep)) {
          return jsonError(400, "path_not_allowed", "\u53EA\u5141\u8BB8\u8BFB\u53D6\u6570\u636E\u76EE\u5F55\u5185\u7684\u6A21\u677F\u6587\u4EF6", undefined, headers);
        }
        const raw = await readFile5(target, "utf8").catch(() => null);
        if (raw === null)
          return jsonError(404, "template_missing", "\u6A21\u677F\u6587\u4EF6\u4E0D\u5B58\u5728", undefined, headers);
        try {
          template = JSON.parse(raw);
        } catch {
          return jsonError(400, "template_invalid", "\u6A21\u677F\u4E0D\u662F\u5408\u6CD5 JSON", undefined, headers);
        }
      }
      const report = await store.importTemplate(template);
      return jsonResponse({ report }, headers);
    }
    if (path === "/api/settings" && method === "GET") {
      const hasRemoteToken = await store.readVault((d) => !!d.remoteToken);
      return jsonResponse({ settings: await settingsNow(), hasRemoteToken }, headers);
    }
    if (path === "/api/settings" && method === "PUT") {
      const body = await readBody(request);
      const next = await saveSettings(paths.settings, body.settings ?? body);
      ctx.settings = next;
      if (typeof body.remoteToken === "string" && body.remoteToken.trim()) {
        const tokenValue = body.remoteToken.trim();
        await store.updateVault((data) => {
          data.remoteToken = tokenValue;
        });
      } else if (body.clearRemoteToken === true) {
        await store.updateVault((data) => {
          delete data.remoteToken;
        });
      }
      logger.info("settings.update", "\u8BBE\u7F6E\u5DF2\u66F4\u65B0");
      const hasRemoteToken = await store.readVault((d) => !!d.remoteToken);
      return jsonResponse({ settings: next, hasRemoteToken }, headers);
    }
    if (path === "/api/magpie/providers" && method === "GET") {
      const list = await magpie.providers();
      const own = new Set((await store.list()).map((s) => s.id));
      return jsonResponse({
        ...list,
        providers: list.providers.map((p) => ({ ...p, managed: own.has(p.id) }))
      }, headers);
    }
    if (parts[1] === "magpie" && parts[2] === "sites" && parts[3]) {
      const id = decodeURIComponent(parts[3]);
      const site = await store.require(id);
      const action = parts[4];
      if (action === "add" && method === "POST") {
        const live = await magpie.providers();
        if (live.providers.some((p) => p.id === site.id)) {
          return jsonError(409, "magpie_exists", `\u672C\u673A Magpie \u5DF2\u5B58\u5728 Provider ${site.id}`, undefined, headers);
        }
        const health = await getHealth(ctx, id);
        let models = health.models?.length ? health.models : [];
        await store.withKey(id, async (key) => {
          if (!models.length)
            models = await listModels(ctx, site, key);
          await magpie.add(site, key, models);
        });
        logger.info("magpie.add", `\u7AD9\u70B9 ${id} \u5DF2\u52A0\u5165\u672C\u673A Magpie`, id);
        return jsonResponse({ ok: true, id }, headers);
      }
      if (action === undefined && method === "DELETE") {
        const live = await magpie.providers();
        if (!live.providers.some((p) => p.id === site.id)) {
          return jsonError(404, "magpie_not_found", `\u672C\u673A Magpie \u6CA1\u6709 Provider ${site.id}`, undefined, headers);
        }
        await magpie.remove(site.id);
        logger.info("magpie.remove", `\u7AD9\u70B9 ${id} \u5DF2\u4ECE\u672C\u673A Magpie \u79FB\u9664`, id);
        return jsonResponse({ ok: true, id }, headers);
      }
    }
    if (parts[1] === "remote" && parts[2] === "sync" && parts[3] && method === "POST") {
      await refreshCtxSettings();
      const id = decodeURIComponent(parts[3]);
      const site = await store.require(id);
      if (site.deployTarget !== "remote_only" && site.deployTarget !== "both") {
        return jsonError(409, "remote_not_allowed", "\u8BE5\u7AD9\u70B9 deployTarget \u4E0D\u542B\u8FDC\u7AEF\uFF0C\u672A\u63A8\u9001", undefined, headers);
      }
      const target = parseHttpUrl(site.baseUrl, { requireHttps: true });
      if (target.issue || !target.url) {
        return jsonError(400, "remote_base_url_invalid", `\u8FDC\u7AEF\u63A8\u9001\u8981\u6C42 https \u516C\u7F51\u5730\u5740\uFF1A${target.issue}`, undefined, headers);
      }
      const health = await getHealth(ctx, id);
      if (!health.healthy) {
        return jsonError(409, "remote_unhealthy", "\u6700\u8FD1 24 \u5C0F\u65F6\u6CA1\u6709\u6210\u529F\u7684\u6A21\u578B\u5217\u8868/\u63A2\u6D3B\u8BB0\u5F55\uFF0C\u6216\u5DF2\u6807\u8BB0\u5F52\u96F6\uFF0C\u672A\u63A8\u9001", undefined, headers);
      }
      const models = health.models ?? [];
      if (!models.length) {
        return jsonError(409, "remote_no_models", "\u6CA1\u6709\u6A21\u578B\u5217\u8868\uFF0C\u672A\u63A8\u9001", undefined, headers);
      }
      const creds = await store.readVault((d) => ({
        key: d.siteKeys[id] ?? "",
        token: d.remoteToken ?? ""
      }));
      if (!creds.token)
        return jsonError(400, "remote_token_missing", "\u672A\u914D\u7F6E X-Welfare-Token", undefined, headers);
      if (!creds.key)
        return jsonError(400, "missing_key", `\u7AD9\u70B9 ${id} \u672A\u4FDD\u5B58 API Key`, undefined, headers);
      const result = await syncSite({ logger, fetchImpl, settings: ctx.settings, openTunnel: opts.openTunnel }, site, creds.key, models, creds.token);
      return jsonResponse({ result }, headers);
    }
    if (parts[1] === "remote" && parts[2] === "sites" && parts[3] && method === "DELETE") {
      await refreshCtxSettings();
      const id = decodeURIComponent(parts[3]);
      const site = await store.require(id);
      const tokenValue = await store.readVault((d) => d.remoteToken ?? "");
      if (!tokenValue)
        return jsonError(400, "remote_token_missing", "\u672A\u914D\u7F6E X-Welfare-Token", undefined, headers);
      const result = await removeRemote({ logger, fetchImpl, settings: ctx.settings, openTunnel: opts.openTunnel }, site.remoteId, tokenValue);
      return jsonResponse({ result }, headers);
    }
    if (path === "/api/logs" && method === "GET") {
      const raw = Number(url.searchParams.get("limit") ?? 100);
      const limit = Number.isFinite(raw) ? Math.min(500, Math.max(1, Math.floor(raw))) : 100;
      return jsonResponse({ logs: logger.recent(limit) }, headers);
    }
    if (path === "/api/env" && method === "GET") {
      return jsonResponse({
        dataDir,
        platform: process.platform,
        bun: process.versions.bun ?? null,
        node: process.versions.node ?? null,
        detectedBun: await detectBun(),
        magpieVersion: "0.1.5085",
        plugin: { name: "magpie-welfare-hub", version: "0.1.0" }
      }, headers);
    }
    return jsonError(404, "not_found", `\u672A\u77E5\u63A5\u53E3 ${method} ${path}`, undefined, headers);
  }
  async function asset(name, type, headers) {
    const file = join3(pageRoot, name);
    try {
      const data = await readFile5(file);
      return new Response(data, { status: 200, headers: { ...headers, "Content-Type": type } });
    } catch {
      return jsonError(404, "asset_missing", `${name} \u7F3A\u5931`, undefined, headers);
    }
  }
  return app;
}
function noteOf(body) {
  return typeof body.note === "string" ? body.note.slice(0, 500) : undefined;
}
function round62(n) {
  return Math.round(n * 1e6) / 1e6;
}
async function ensureUiToken(vault, logger) {
  let token = "";
  await vault.with(async (data) => {
    if (!data.uiToken || data.uiToken.length < 24) {
      data.uiToken = randomBytes(32).toString("base64url");
      await vault.write(data);
      logger.info("service.token", "\u5DF2\u751F\u6210\u65B0\u7684 Service \u4EE4\u724C");
    }
    token = data.uiToken;
  });
  return token;
}
function baseHeaders() {
  return {
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store"
  };
}
function corsHeaders(origin) {
  if (!origin)
    return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Plugin-Token",
    "Access-Control-Max-Age": "600",
    Vary: "Origin"
  };
}
function jsonResponse(data, headers, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" }
  });
}
function jsonError(status, code, message, detail, headers = baseHeaders()) {
  return jsonResponse({ error: { code, message, ...detail !== undefined ? { detail } : {} } }, headers, status);
}
function hostAllowed(hostHeader) {
  if (!hostHeader)
    return false;
  const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}
function originAllowed(origin, request) {
  if (!origin || origin === "null")
    return true;
  try {
    const o = new URL(origin);
    if (o.protocol !== "http:" && o.protocol !== "https:")
      return false;
    const reqUrl = new URL(request.url);
    if (o.origin === reqUrl.origin)
      return true;
    return isLoopbackHost(o.hostname);
  } catch {
    return false;
  }
}
function tokensEqual(supplied, expected) {
  if (!supplied || !expected)
    return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
    return false;
  }
  return timingSafeEqual(a, b);
}
function cspFor(port, url) {
  const allowed = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const uiOrigin = url.searchParams.get("uiOrigin");
  if (uiOrigin) {
    try {
      const u = new URL(uiOrigin);
      if ((u.protocol === "http:" || u.protocol === "https:") && u.pathname === "/" && !u.username && !u.password && !u.search && !u.hash) {
        allowed.add(u.origin);
      }
    } catch {}
  }
  const list = ["'self'", ...allowed].join(" ");
  return [
    `default-src ${list}`,
    `script-src ${list}`,
    `style-src ${list}`,
    `img-src 'self' data:`,
    `connect-src ${list}`,
    `form-action 'none'`,
    `base-uri 'none'`,
    `object-src 'none'`
  ].join("; ");
}
async function renderAppHtml(pageRoot, nonce) {
  const file = join3(pageRoot, "app.html");
  const raw = await readFile5(file, "utf8");
  return raw.replaceAll("__PLUGIN_NONCE__", escapeHtml(nonce));
}
function escapeHtml(s) {
  const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return s.replace(/[&<>"']/g, (c) => map[c] ?? c);
}
async function findPageDir() {
  const candidates = [
    join3(import.meta.dir, "..", "page"),
    join3(import.meta.dir, "..", "..", "page"),
    join3(process.cwd(), "page")
  ];
  for (const dir of candidates) {
    try {
      await access3(join3(dir, "app.html"));
      return dir;
    } catch {}
  }
  return candidates[0];
}
async function readBody(request) {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > 256 * 1024)
    throw new ApiError(413, "body_too_large", "\u8BF7\u6C42\u4F53\u8FC7\u5927");
  const text = await request.text();
  if (!text.trim())
    return {};
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed))
      throw new Error("not object");
    return parsed;
  } catch {
    throw new ApiError(400, "body_invalid", "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
  }
}

// src/service/index.ts
var starting = null;
async function startService(options = {}) {
  if (!starting) {
    const port = Number(options.port ?? process.env.MAGPIE_WELFARE_HUB_PORT ?? 4391);
    starting = createApp({ port: Number.isInteger(port) ? port : 4391 }).catch((err) => {
      starting = null;
      throw err;
    });
  }
  return starting;
}
var plugin = {
  id: "magpie-welfare-hub",
  async server(_input, options) {
    try {
      await startService(options ?? {});
      return {};
    } catch (err) {
      const port = Number(options?.port ?? process.env.MAGPIE_WELFARE_HUB_PORT ?? 4391);
      if (await attachIfRunning(port)) {
        console.warn(`[welfare-hub] attaching to the existing Service on 127.0.0.1:${port}`);
        return {};
      }
      console.error(`[welfare-hub] service start failed: ${redact(String(err?.stack ?? err))}`);
      throw err;
    }
  }
};
async function attachIfRunning(port) {
  if (!Number.isInteger(port) || port < 1)
    return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
      redirect: "error"
    });
    if (!res.ok)
      return false;
    const data = await res.json();
    return data?.app === "magpie-welfare-hub" && data?.protocol === 1;
  } catch {
    return false;
  }
}
var service_default = plugin;
export {
  service_default as default,
  startService
};
