// @bun
// src/service/app.ts
import { createHash as createHash3, randomBytes as randomBytes3, timingSafeEqual as timingSafeEqual2 } from "crypto";
import { readFile as readFile7, access as access4, unlink as unlink4 } from "fs/promises";
import { join as join4, resolve, sep } from "path";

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
  [/\b(refresh_token|access_token|auth_token|id_token)(\s*[:=]\s*)(["']?)([^\s,;"'&}\]]+)(["']?)/gi, "$1$2***"],
  [/(["'](?:apiKey|api_key|key|token|bearerToken|accessToken|access_token|auth_token|refreshToken|refresh_token|id_token|cookie|password)["']\s*:\s*")([^"]*)(")/gi, "$1***$3"]
];
function redact(input) {
  let text = typeof input === "string" ? input : safeStringify(input);
  for (const [re, replacement] of SECRET_PATTERNS)
    text = text.replace(re, replacement);
  return text;
}
function redactDeep(value, depth = 0) {
  if (depth > 8)
    return "[depth]";
  if (typeof value === "string")
    return redact(value);
  if (Array.isArray(value))
    return value.map((v) => redactDeep(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(apiKey|api_key|key|token|bearerToken|accessToken|access_token|auth_token|refreshToken|refresh_token|id_token|cookie|password|authorization)$/i.test(k)) {
        out[k] = "***";
      } else
        out[k] = redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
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
  info(event, message, siteId, fields) {
    this.push("info", event, message, siteId, fields);
  }
  warn(event, message, siteId, fields) {
    this.push("warn", event, message, siteId, fields);
  }
  error(event, message, siteId, fields) {
    this.push("error", event, message, siteId, fields);
  }
  recent(limit = 100) {
    return this.ring.slice(-limit).reverse();
  }
  push(level, event, message, siteId, fields) {
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      message: redact(message),
      ...siteId ? { siteId } : {},
      ...fields ? { fields: redactDeep(fields) } : {}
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
    catalog: join(dataDir, "catalog.json"),
    legacyProbes: join(dataDir, "probes.json"),
    balances: join(dataDir, "balances.json"),
    logs: join(dataDir, "logs.jsonl"),
    vault: join(dataDir, "vault.bin"),
    vaultBak: join(dataDir, "vault.bin.bak"),
    vaultV1Bak: join(dataDir, "vault.v1.bak"),
    browserProfile: join(dataDir, "browser-profile"),
    lock: join(dataDir, "checkin.lock"),
    taskLog: join(dataDir, "checkin-task.log"),
    aclMarker: join(dataDir, ".acl-ok"),
    sessions: join(dataDir, "sessions.json"),
    drafts: join(dataDir, "drafts.json")
  };
}
function refreshLockPath(paths, siteId) {
  return join(paths.dataDir, "locks", `refresh-${siteId}.lock`);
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
import { access, copyFile, mkdir as mkdir3, readFile as readFile2, rename as rename2, unlink as unlink2, writeFile as writeFile2 } from "fs/promises";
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
  const Bun2 = globalThis.Bun;
  let proc;
  try {
    proc = Bun2.spawn({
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

class VaultV1Error extends Error {
  vaultPath;
  constructor(vaultPath) {
    super("vault.bin \u4ECD\u662F version 1\uFF1B\u8BF7\u5148\u542F\u52A8\u4E00\u6B21 Magpie \u63D2\u4EF6\u4EE5\u5B8C\u6210\u8FC1\u79FB\uFF0CCLI \u4E0D\u4F1A\u5199\u5165\u65E7\u5E93");
    this.vaultPath = vaultPath;
    this.name = "VaultV1Error";
  }
}
function isWindows() {
  return process.platform === "win32";
}
function cloneEmpty() {
  return { version: 2, sites: {} };
}
function looksV2(data) {
  return !!data && data.version === 2 && !!data.sites && typeof data.sites === "object" && !Array.isArray(data.sites);
}

class Vault {
  vaultPath;
  backupPath;
  opts;
  lastMigration = null;
  constructor(vaultPath, backupPath, opts = {}) {
    this.vaultPath = vaultPath;
    this.backupPath = backupPath;
    this.opts = opts;
  }
  get migrationReport() {
    return this.lastMigration;
  }
  async read() {
    const { data, cipher } = await this.readDecrypted();
    if (looksV2(data))
      return this.normalizeV2(data);
    if (!cipher)
      return cloneEmpty();
    if (this.opts.migrate === false)
      throw new VaultV1Error(this.vaultPath);
    return this.migrateV1();
  }
  async with(fn) {
    const data = await this.read();
    try {
      return await fn(data);
    } finally {
      clearSecrets(data);
    }
  }
  async update(fn) {
    await withFileLock(this.vaultPath, async () => {
      const current = await this.read();
      const next = await fn(current);
      await this.write(next);
    });
  }
  async write(data) {
    const normalized = { ...data, version: 2, sites: { ...data.sites ?? {} } };
    await this.writeData(normalized);
  }
  async writeData(data) {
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
  async readDecrypted() {
    let cipher = "";
    try {
      cipher = (await readFile2(this.vaultPath, "utf8")).trim();
    } catch (err) {
      if (err?.code === "ENOENT")
        return { data: cloneEmpty(), cipher: "" };
      throw err;
    }
    if (!cipher)
      return { data: cloneEmpty(), cipher: "" };
    const plainB64 = await this.runPowerShell(DECRYPT_PS, cipher);
    return { data: JSON.parse(Buffer.from(plainB64, "base64").toString("utf8")), cipher };
  }
  async migrateV1() {
    let result = cloneEmpty();
    await withFileLock(`${this.vaultPath}.migrate`, async () => {
      const { data } = await this.readDecrypted();
      if (looksV2(data)) {
        result = this.normalizeV2(data);
        return;
      }
      const v1 = data ?? {};
      const migrated = {
        version: 2,
        sites: {},
        remoteToken: typeof v1.remoteToken === "string" ? v1.remoteToken : undefined,
        uiToken: typeof v1.uiToken === "string" ? v1.uiToken : undefined,
        migratedAt: new Date().toISOString()
      };
      const mgmtSites = [];
      const apiKeySites = [];
      const warnings = [];
      for (const [id, raw] of Object.entries(v1.siteKeys ?? {})) {
        const key = String(raw ?? "").trim();
        if (!key)
          continue;
        if (/^sk-/i.test(key)) {
          migrated.sites[id] = { apiKey: key, updatedAt: migrated.migratedAt };
          apiKeySites.push(id);
        } else {
          const mgmt = { accessToken: key, updatedAt: migrated.migratedAt };
          migrated.sites[id] = { mgmt, updatedAt: migrated.migratedAt };
          mgmtSites.push(id);
          warnings.push(`${id}: \u65E7 Key \u4E0D\u662F sk- \u524D\u7F00\uFF0C\u5DF2\u5F52\u5165\u7BA1\u7406\u51ED\u636E\uFF1B\u8FDC\u7AEF\u540C\u6B65\u524D\u8BF7\u786E\u8BA4\u5B83\u4E0D\u662F API Key`);
        }
      }
      const v1Backup = this.opts.v1BackupPath ?? `${this.vaultPath}.v1.bak`;
      try {
        await access(v1Backup);
      } catch {
        await copyFile(this.vaultPath, v1Backup).catch(() => {});
      }
      await this.writeData(migrated);
      this.lastMigration = {
        migrated: true,
        fromVersion: Number(v1.version ?? 1),
        mgmtSites,
        apiKeySites,
        warnings
      };
      result = migrated;
    });
    return result;
  }
  normalizeV2(data) {
    const sites = {};
    for (const [id, raw] of Object.entries(data.sites ?? {})) {
      if (!raw || typeof raw !== "object")
        continue;
      const cred = {};
      if (typeof raw.apiKey === "string" && raw.apiKey.trim())
        cred.apiKey = raw.apiKey.trim();
      if (raw.mgmt && typeof raw.mgmt === "object") {
        const mgmt = {};
        if (typeof raw.mgmt.accessToken === "string" && raw.mgmt.accessToken.trim()) {
          mgmt.accessToken = raw.mgmt.accessToken.trim();
        }
        if (typeof raw.mgmt.bearerToken === "string" && raw.mgmt.bearerToken.trim()) {
          mgmt.bearerToken = raw.mgmt.bearerToken.trim();
        }
        if (typeof raw.mgmt.refreshToken === "string" && raw.mgmt.refreshToken.trim()) {
          mgmt.refreshToken = raw.mgmt.refreshToken.trim();
        }
        if (typeof raw.mgmt.expiresAt === "number" && Number.isFinite(raw.mgmt.expiresAt)) {
          mgmt.expiresAt = raw.mgmt.expiresAt;
        }
        if (typeof raw.mgmt.cookie === "string" && raw.mgmt.cookie.trim()) {
          mgmt.cookie = raw.mgmt.cookie.trim();
        }
        if (typeof raw.mgmt.userId === "string" && raw.mgmt.userId.trim()) {
          mgmt.userId = raw.mgmt.userId.trim();
        }
        if (typeof raw.mgmt.updatedAt === "string")
          mgmt.updatedAt = raw.mgmt.updatedAt;
        if (Object.keys(mgmt).length)
          cred.mgmt = mgmt;
      }
      if (typeof raw.updatedAt === "string")
        cred.updatedAt = raw.updatedAt;
      if (Object.keys(cred).length)
        sites[id] = cred;
    }
    const extensionTokens = Array.isArray(data.extensionTokens) ? data.extensionTokens.filter((t) => !!t && typeof t === "object" && typeof t.hash === "string" && /^[0-9a-f]{64}$/.test(t.hash) && typeof t.origin === "string" && typeof t.createdAt === "string").map((t) => ({
      hash: t.hash,
      origin: t.origin,
      createdAt: t.createdAt,
      ...typeof t.lastUsedAt === "string" ? { lastUsedAt: t.lastUsedAt } : {}
    })) : undefined;
    return {
      version: 2,
      sites,
      remoteToken: typeof data.remoteToken === "string" ? data.remoteToken : undefined,
      uiToken: typeof data.uiToken === "string" ? data.uiToken : undefined,
      migratedAt: data.migratedAt,
      ...extensionTokens && extensionTokens.length ? { extensionTokens } : {},
      ...data.proxyAuth && typeof data.proxyAuth === "object" ? { proxyAuth: data.proxyAuth } : {},
      ...data.drafts && typeof data.drafts === "object" ? { drafts: data.drafts } : {}
    };
  }
  async runPowerShell(script, stdin) {
    if (!isWindows()) {
      throw new Error("magpie-welfare-hub \u7684\u51ED\u636E\u5E93\u4F7F\u7528 Windows DPAPI\uFF0C\u5F53\u524D\u5E73\u53F0\u4E0D\u53D7\u652F\u6301");
    }
    let last = null;
    for (let attempt = 0;attempt < 2; attempt++) {
      const result = await runProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdin, timeoutMs: 30000 });
      if (!result.spawnError && !result.timedOut) {
        if (result.code !== 0) {
          throw new Error(`DPAPI \u8C03\u7528\u5931\u8D25\uFF08exit ${result.code}\uFF09: ${result.stderr.trim().slice(0, 300)}`);
        }
        const out = result.stdout.trim();
        if (!out)
          throw new Error("DPAPI \u8FD4\u56DE\u4E3A\u7A7A");
        return out;
      }
      last = result;
      await Bun.sleep(150);
    }
    if (last?.spawnError)
      throw new Error(`PowerShell \u542F\u52A8\u5931\u8D25: ${last.spawnError}`);
    throw new Error("PowerShell DPAPI \u8C03\u7528\u8D85\u65F6\uFF0830s\uFF09");
  }
}
function clearSecrets(data) {
  for (const cred of Object.values(data.sites ?? {})) {
    if (cred?.mgmt) {
      delete cred.mgmt.accessToken;
      delete cred.mgmt.bearerToken;
      delete cred.mgmt.refreshToken;
      delete cred.mgmt.cookie;
      delete cred.mgmt.userId;
    }
    delete cred.apiKey;
  }
  delete data.remoteToken;
  delete data.uiToken;
  delete data.proxyAuth;
  delete data.drafts;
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
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host === "::1" || host === "0.0.0.0")
    return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal"))
    return true;
  if (PRIVATE_V4.some((re) => re.test(host)))
    return true;
  if (host.includes(":")) {
    if (host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe")) {
      return true;
    }
    const mapped = mappedV4(host);
    if (mapped)
      return isPrivateHost(mapped);
    if (host.startsWith("::ffff:"))
      return isPrivateHost(host.slice(7));
  }
  return false;
}
function mappedV4(host) {
  const m = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!m)
    return null;
  const hi = Number.parseInt(m[1], 16);
  const lo = Number.parseInt(m[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}
function isPrivateAddress(address) {
  return isPrivateHost(address);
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
var SITE_TYPE_SET = new Set([
  "new-api",
  "xingchiapi",
  "one-api",
  "veloera",
  "sub2api",
  "custom"
]);
var CHECKIN_MODE_SET = new Set(["http_auto", "browser_assist", "manual_link", "none"]);
var DEPLOY_TARGET_SET = new Set(["local_only", "remote_only", "both"]);
var AUTH_FLAG_SET = new Set(["needs_relogin", "apikey_invalid"]);
function normalizeCheckinMode(raw, fallback = "manual_link") {
  const value = String(raw ?? "");
  if (value === "manual_only")
    return "manual_link";
  return CHECKIN_MODE_SET.has(value) ? value : fallback;
}

// src/shared/proxy.ts
function normalize(raw) {
  const s = raw.trim();
  if (!s)
    return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`;
}
function proxyLabel(raw) {
  const norm = normalize(raw);
  if (!norm)
    return "";
  try {
    const url = new URL(norm);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return `${url.hostname}:${port}`;
  } catch {
    return redact(String(raw));
  }
}
function splitProxy(raw) {
  const norm = normalize(raw);
  if (!norm)
    return {};
  let url;
  try {
    url = new URL(norm);
  } catch {
    return { issue: "\u4EE3\u7406 URL \u4E0D\u5408\u6CD5" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    return { issue: "\u4EE3\u7406\u53EA\u652F\u6301 http/https" };
  if (!url.hostname)
    return { issue: "\u4EE3\u7406 URL \u7F3A\u5C11\u4E3B\u673A\u540D" };
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const sanitized = `${url.protocol}//${url.hostname}:${port}`;
  const credentials = url.username || url.password ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}` : undefined;
  return { sanitized, ...credentials ? { credentials } : {} };
}
function buildProxyUrl(hostPort, credentials) {
  const norm = normalize(hostPort);
  if (!norm)
    return null;
  let url;
  try {
    url = new URL(norm);
  } catch {
    return null;
  }
  const cred = (credentials ?? "").trim();
  if (cred) {
    const idx = cred.indexOf(":");
    const user = idx >= 0 ? cred.slice(0, idx) : cred;
    const pass = idx >= 0 ? cred.slice(idx + 1) : "";
    url.username = encodeURIComponent(user);
    url.password = encodeURIComponent(pass);
  }
  return url.toString();
}
function isDirectHost(hostname) {
  return isLoopbackHost(hostname);
}
function envProxy(env = {}) {
  return (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || "").trim();
}
function effectiveProxy(opts) {
  if (!opts.targetHost || isDirectHost(opts.targetHost))
    return null;
  const site = (opts.siteHostPort ?? "").trim();
  if (site) {
    const url = buildProxyUrl(site, opts.siteCredentials);
    return url ? { url, label: proxyLabel(site) } : null;
  }
  const global = (opts.globalHostPort ?? "").trim();
  if (global) {
    const url = buildProxyUrl(global, opts.globalCredentials);
    return url ? { url, label: proxyLabel(global) } : null;
  }
  const raw = envProxy(opts.env ?? (typeof process !== "undefined" ? process.env : {}));
  if (raw)
    return { url: normalize(raw), label: proxyLabel(raw) };
  return null;
}

// src/shared/settings.ts
var DEFAULT_SETTINGS = {
  checkinTimeoutMs: 15000,
  cliTimeoutMs: 30000,
  browser: {
    kind: "auto",
    executablePath: ""
  },
  proxyUrl: "",
  remote: {
    sshHost: "LightsailUS",
    localPort: 13431,
    remotePort: 3431,
    baseUrl: "",
    connect: true,
    timeoutMs: 15000
  },
  extension: {
    allowedOrigin: ""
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
  const browser = isPlainObject(p.browser) ? p.browser : {};
  const extension = isPlainObject(p.extension) ? p.extension : {};
  const kind = String(browser.kind ?? base.browser.kind);
  return {
    checkinTimeoutMs: clampNumber(p.checkinTimeoutMs ?? base.checkinTimeoutMs, base.checkinTimeoutMs, 1000, 60000),
    cliTimeoutMs: clampNumber(p.cliTimeoutMs ?? base.cliTimeoutMs, base.cliTimeoutMs, 1000, 120000),
    browser: {
      kind: kind === "edge" || kind === "chrome" ? kind : "auto",
      executablePath: typeof browser.executablePath === "string" ? browser.executablePath.trim() : base.browser.executablePath
    },
    extension: {
      allowedOrigin: extensionOrigin(String(extension.allowedOrigin ?? base.extension.allowedOrigin))
    },
    proxyUrl: proxyUrlOr(p.proxyUrl, base.proxyUrl ?? ""),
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
function proxyUrlOr(v, fallback) {
  if (typeof v !== "string")
    return fallback;
  const trimmed = v.trim();
  if (!trimmed)
    return "";
  const split = splitProxy(trimmed);
  return split.sanitized ?? fallback;
}
function extensionOrigin(raw) {
  const value = raw.trim();
  if (!value)
    return "";
  const match = /^chrome-extension:\/\/([a-p]{32})\/?$/.exec(value);
  return match ? `chrome-extension://${match[1]}` : "";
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

// src/shared/jwt.ts
var NO_EXPIRY = { expMs: null, remainingSec: null, lifetimeSec: null };
function readJwtExpiry(token, nowMs = Date.now()) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3)
    return NO_EXPIRY;
  let payload;
  try {
    payload = JSON.parse(base64UrlDecode(parts[1]));
  } catch {
    return NO_EXPIRY;
  }
  const exp = Number(payload?.exp);
  if (!Number.isFinite(exp) || exp <= 0)
    return NO_EXPIRY;
  const expMs = exp * 1000;
  const iat = Number(payload?.iat);
  const lifetimeSec = Number.isFinite(iat) && iat > 0 && exp > iat ? Math.round(exp - iat) : null;
  return { expMs, remainingSec: Math.round((expMs - nowMs) / 1000), lifetimeSec };
}
function base64UrlDecode(input) {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - b64.length % 4) % 4);
  return new TextDecoder().decode(base64Decode(padded));
}
function base64Decode(b64) {
  return Uint8Array.from(Buffer.from(b64, "base64"));
}

// src/service/adapters/util.ts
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
function messageOf(parsed, fallback) {
  if (parsed && typeof parsed === "object") {
    const obj = parsed;
    const msg = obj.message ?? obj.msg ?? obj.data?.message;
    if (typeof msg === "string" && msg.trim())
      return msg.trim();
  }
  return fallback;
}
function maskForDisplay(raw) {
  if (raw.length <= 8)
    return raw.slice(0, 2) + "***";
  const prefix = raw.startsWith("sk-") ? raw.slice(0, 5) : raw.slice(0, 3);
  return `${prefix}\u2026${raw.slice(-4)}`;
}
function detectSelfCheckin(parsed, today) {
  const data = extractData(parsed);
  if (!data || typeof data !== "object")
    return false;
  const obj = data;
  const flags = [
    obj.checked_in_today,
    obj.check_in_today,
    obj.is_checked_in,
    obj.today_signed_in,
    obj.sign_in_today,
    obj.checkin?.checked_in_today,
    obj.checkin?.today
  ];
  if (flags.some((v) => v === true))
    return true;
  const dates = [
    obj.checkin_date,
    obj.check_in_date,
    obj.last_checkin_date,
    obj.last_sign_in_date,
    obj.checkin?.date
  ];
  return dates.some((v) => typeof v === "string" && v.slice(0, 10) === today);
}

// src/service/adapters/families/new-api/index.ts
var DEFAULT_QUOTA_PER_USD = 500000;
var NEW_API_MARKERS = [
  "quota_per_unit",
  "display_in_currency",
  "turnstile_check",
  "checkin_enabled"
];
function apiKeyHeaders(site, key) {
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${key}`
  };
  if (site.userId)
    headers["New-Api-User"] = site.userId;
  return headers;
}
function mgmtHeaders(site, mgmt) {
  const headers = { Accept: "application/json" };
  const token = mgmt.bearerToken || mgmt.accessToken;
  if (token)
    headers.Authorization = `Bearer ${token}`;
  if (mgmt.cookie)
    headers.Cookie = mgmt.cookie;
  const userId = mgmt.userId ?? site.userId;
  if (userId)
    headers["New-Api-User"] = userId;
  return headers;
}
function credentialHeaders(site, cred) {
  return cred.kind === "mgmt" ? mgmtHeaders(site, cred.mgmt) : apiKeyHeaders(site, cred.key);
}
var newApiAdapter = {
  id: "new-api",
  explicitIds: ["new-api", "new_api", "newapi"],
  verified: { balance: true, checkin: "verified" },
  bearerAuth: false,
  match(snapshot) {
    const data = snapshot.data;
    return !!data && NEW_API_MARKERS.some((key) => data[key] !== undefined);
  },
  headers: credentialHeaders,
  selfUrl: (site) => `${site.origin}/api/user/self`,
  parseBalance(site, parsed) {
    const data = extractData(parsed);
    const quota = numberField(data, "quota");
    const used = numberField(data, "used_quota");
    const perUsd = site.quotaPerUsd > 0 ? site.quotaPerUsd : DEFAULT_QUOTA_PER_USD;
    return { quota, usedQuota: used, remainingUsd: quota / perUsd, usedUsd: used / perUsd };
  },
  tokensUrl: (site) => `${site.origin}/api/token/?p=1&size=100`,
  parseTokens(_site, parsed) {
    const data = extractData(parsed);
    const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
    return items.map((item) => {
      const rawKey = String(item?.key ?? "");
      return {
        id: item?.id ?? null,
        name: String(item?.name ?? ""),
        maskedKey: rawKey ? maskForDisplay(rawKey) : "",
        remainQuota: nullableNumber(item?.remain_quota),
        usedQuota: nullableNumber(item?.used_quota),
        unlimited: item?.unlimited_quota === true
      };
    });
  },
  tokenKeyUrl: (site, tokenId) => `${site.origin}/api/token/${tokenId}`,
  parseTokenKey(parsed, tokenId) {
    const data = extractData(parsed);
    const key = String(data?.key ?? "").trim();
    return key || null;
  },
  checkinUrl: (site) => `${site.origin}${site.checkinPath ?? "/api/user/sign_in"}`,
  parseCheckin(parsed, _outcome) {
    const failure = apiSaysFailed(parsed);
    if (failure)
      return { ok: false, message: failure };
    return { ok: true, message: "\u7B7E\u5230\u6210\u529F" };
  },
  statusUrl: (site) => `${site.origin}/api/user/self`,
  checkedInToday: detectSelfCheckin,
  captureHints() {
    return {
      storage: [{ area: "local", path: "user.id", as: "userId" }],
      cookies: [{ name: "session", httpOnly: true, as: "cookie" }]
    };
  }
};
function deriveFamily(id, extra = {}) {
  const { explicitIds = [], match, ...rest } = extra;
  return {
    ...newApiAdapter,
    id,
    verified: { balance: false, checkin: "pending" },
    explicitIds,
    match,
    ...rest
  };
}
function hasOneApiMarkers(snapshot) {
  const data = snapshot.data;
  return !!data && (data.version !== undefined || data.start_time !== undefined);
}

// src/service/adapters/families/new-api-session/index.ts
function monthKey(now) {
  return dayKey(now).slice(0, 7);
}
function isJwt(value) {
  return value.split(".").length === 3;
}
var newApiSessionAdapter = {
  ...newApiAdapter,
  id: "new-api-session",
  explicitIds: ["new-api-session", "new_api_session"],
  verified: { balance: true, checkin: "pending" },
  bearerAuth: true,
  match(snapshot) {
    try {
      return ["us-3.nianhuaapi.com", "chuan.sylu.cc", "alilexiwalker.dpdns.org"].includes(new URL(snapshot.origin).hostname.toLowerCase());
    } catch {
      return false;
    }
  },
  refresh: {
    usesCookie: true,
    url: (site) => `${site.origin}/api/user/auth/refresh`,
    body: () => {
      return;
    },
    parse(parsed) {
      const data = extractData(parsed);
      const token = String(data?.access_token ?? "").trim();
      if (!token || !isJwt(token))
        return null;
      const expiresSec = Number(data?.access_expires_at);
      return {
        bearerToken: token,
        ...Number.isFinite(expiresSec) && expiresSec > 0 ? { expiresAt: expiresSec * 1000 } : {}
      };
    }
  },
  defaultCheckinPath: "/api/user/checkin",
  checkinUrl: (site) => `${site.origin}/api/user/checkin`,
  parseCheckin(parsed, _outcome) {
    const message = messageOf(parsed, "");
    if (/already checked in|already signed|\u5DF2\u7B7E\u5230|\u5DF2\u7ECF\u7B7E\u5230/i.test(message)) {
      return { ok: true, message, alreadyDone: true };
    }
    const failure = apiSaysFailed(parsed);
    if (failure)
      return { ok: false, message: failure };
    return { ok: true, message: "\u7B7E\u5230\u6210\u529F" };
  },
  checkinStatus: {
    url: (site, now) => `${site.origin}/api/user/checkin?month=${monthKey(now)}`,
    parse: (parsed) => extractData(parsed)?.stats?.checked_in_today === true
  },
  captureHints() {
    return { storage: [], cookies: [] };
  }
};

// src/service/adapters/families/sub2api/index.ts
var sub2apiAdapter = deriveFamily("sub2api", {
  explicitIds: ["sub2api"],
  match(snapshot) {
    const data = snapshot.data;
    return !!data && (data.sub2api === true || data.sub2api_oauth !== undefined);
  }
});

// src/service/adapters/plugins/toter/index.ts
function cookieHeaders(mgmt) {
  const headers = { Accept: "application/json" };
  if (mgmt.cookie)
    headers.Cookie = mgmt.cookie;
  return headers;
}
var toterAdapter = {
  id: "toter",
  explicitIds: ["toter", "xiaoen-go"],
  verified: { balance: true, checkin: "pending" },
  defaultQuotaPerUsd: 1,
  bearerAuth: false,
  match(snapshot) {
    try {
      return new URL(snapshot.origin).hostname.toLowerCase() === "go.toter.me";
    } catch {
      return false;
    }
  },
  headers(_site, cred) {
    if (cred.kind === "mgmt")
      return cookieHeaders(cred.mgmt);
    throw new Error("toter \u7AD9\u70B9\u4EC5\u652F\u6301 Cookie \u4F1A\u8BDD\uFF0C\u5F53\u524D\u6CA1\u6709\u53EF\u7528\u51ED\u636E");
  },
  selfUrl: (site) => `${site.origin}/api/auth/me`,
  parseBalance(site, parsed) {
    const data = extractData(parsed);
    const quota = numberField(data, "quota");
    const used = numberField(data, "usedQuota");
    const perUsd = site.quotaPerUsd > 0 ? site.quotaPerUsd : 1;
    return { quota, usedQuota: used, remainingUsd: quota / perUsd, usedUsd: used / perUsd };
  },
  noTokenList: true,
  tokensUrl: (site) => `${site.origin}/api/user/tokens`,
  parseTokens(_site, _parsed) {
    return [];
  },
  tokenKeyUrl: (site, tokenId) => `${site.origin}/api/user/tokens/${tokenId}`,
  parseTokenKey(_parsed, _tokenId) {
    return null;
  },
  defaultCheckinPath: "/api/user/signin",
  checkinUrl: (site) => `${site.origin}${site.checkinPath ?? "/api/user/signin"}`,
  parseCheckin(parsed, _outcome) {
    if (parsed && typeof parsed === "object" && parsed.success === true) {
      return { ok: true, message: "\u7B7E\u5230\u6210\u529F" };
    }
    const message = String(parsed?.message ?? "");
    if (/already|\u5DF2\u7B7E\u5230|\u5DF2\u7ECF\u7B7E\u5230/i.test(message))
      return { ok: true, message, alreadyDone: true };
    return { ok: false, message: message || "\u7B7E\u5230\u5931\u8D25" };
  },
  statusUrl: (site) => `${site.origin}/api/auth/me`,
  checkedInToday: (parsed) => extractData(parsed)?.hasSignedInToday === true,
  captureHints() {
    return { storage: [], cookies: [] };
  }
};

// src/service/adapters/plugins/xingchiapi/index.ts
function envelopeOk(parsed) {
  if (!parsed || typeof parsed !== "object")
    return false;
  const code = parsed.code;
  return code === 0 || code === "0";
}
function envelopeReason(parsed) {
  if (!parsed || typeof parsed !== "object")
    return "";
  const obj = parsed;
  const reason = obj.reason ?? obj.data?.reason ?? obj.error?.reason ?? "";
  return typeof reason === "string" ? reason : "";
}
function bearerHeaders(token) {
  return { Accept: "application/json", Authorization: `Bearer ${token}` };
}
function hasSetupShape(data) {
  return !!data && data.needs_setup !== undefined && data.step !== undefined;
}
var xingchiapiAdapter = {
  id: "xingchiapi",
  explicitIds: ["xingchiapi"],
  verified: { balance: true, checkin: "verified" },
  bearerAuth: true,
  match(snapshot) {
    return hasSetupShape(snapshot.setup) || hasSetupShape(snapshot.data);
  },
  headers(site, cred) {
    if (cred.kind === "mgmt") {
      const token = cred.mgmt.bearerToken || cred.mgmt.accessToken;
      if (token)
        return bearerHeaders(token);
      throw new Error("xingchiapi \u7AD9\u70B9\u9700\u8981 Bearer \u4EE4\u724C\uFF0C\u5F53\u524D\u53EA\u6709 Cookie");
    }
    return bearerHeaders(cred.key);
  },
  selfUrl: (site) => `${site.origin}/api/v1/auth/me`,
  parseBalance(_site, parsed) {
    const data = extractData(parsed);
    const balance = Number(data?.balance ?? 0);
    const usd = Number.isFinite(balance) ? balance : 0;
    return { quota: 0, usedQuota: 0, remainingUsd: usd, usedUsd: 0 };
  },
  tokensUrl: (site) => `${site.origin}/api/v1/keys`,
  parseTokens(_site, parsed) {
    const data = extractData(parsed);
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.map((item) => {
      const rawKey = String(item?.key ?? "");
      return {
        id: item?.id ?? null,
        name: String(item?.name ?? ""),
        maskedKey: rawKey ? maskForDisplay(rawKey) : "",
        remainQuota: nullableNumber(item?.quota),
        usedQuota: nullableNumber(item?.quota_used),
        unlimited: false
      };
    });
  },
  tokenKeyUrl: (site, tokenId) => `${site.origin}/api/v1/keys/${tokenId}`,
  parseTokenKey(parsed) {
    const data = extractData(parsed);
    const key = typeof data?.key === "string" ? data.key.trim() : "";
    return key || null;
  },
  checkinUrl: (site) => `${site.origin}/api/v1/user/checkin`,
  parseCheckin(parsed, outcome) {
    const reason = envelopeReason(parsed);
    if (reason === "CHECKIN_ALREADY_CLAIMED") {
      return { ok: true, message: "\u4ECA\u65E5\u5DF2\u7B7E\u5230", alreadyDone: true };
    }
    if (envelopeOk(parsed))
      return { ok: true, message: "\u7B7E\u5230\u6210\u529F" };
    return { ok: false, message: messageOf(parsed, `\u7B7E\u5230\u63A5\u53E3\u8FD4\u56DE HTTP ${outcome.status}`) };
  },
  statusUrl: (site) => `${site.origin}/api/v1/user/checkin`,
  checkedInToday(parsed, today) {
    const data = extractData(parsed);
    if (!data || typeof data !== "object")
      return false;
    if (data.claimed_today === true)
      return true;
    const last = data.last_checkin_date;
    return typeof last === "string" && last.slice(0, 10) === today;
  },
  refresh: {
    url: (site) => `${site.origin}/api/v1/auth/refresh`,
    body: (refreshToken) => JSON.stringify({ refresh_token: refreshToken }),
    parse(parsed) {
      const data = extractData(parsed);
      const bearerToken = typeof data?.access_token === "string" ? data.access_token.trim() : "";
      if (!bearerToken)
        return null;
      return {
        bearerToken,
        ...typeof data?.refresh_token === "string" && data.refresh_token.trim() ? { refreshToken: data.refresh_token.trim() } : {},
        ...Number.isFinite(Number(data?.expires_in)) ? { expiresIn: Number(data.expires_in) } : {}
      };
    }
  },
  captureHints() {
    return {
      storage: [
        { area: "local", path: "auth_token", as: "bearer" },
        { area: "local", path: "refresh_token", as: "refresh" }
      ],
      cookies: []
    };
  }
};

// src/service/adapters/sentinel.ts
var MISSING_ADAPTER_ID = "@missing";
function fail() {
  throw new ApiError(409, "adapter_missing", "\u8BE5\u7AD9\u70B9\u7684\u9002\u914D\u5668\u5DF2\u79FB\u9664\uFF0C\u65E0\u6CD5\u6267\u884C\uFF1B\u8BF7\u5B89\u88C5\u5BF9\u5E94\u63D2\u4EF6\u540E\u91CD\u8BD5");
}
var missingAdapter = {
  id: MISSING_ADAPTER_ID,
  verified: { balance: false, checkin: "pending" },
  bearerAuth: false,
  headers: fail,
  selfUrl: fail,
  parseBalance: fail,
  tokensUrl: fail,
  parseTokens: fail,
  tokenKeyUrl: fail,
  parseTokenKey: fail,
  checkinUrl: fail,
  parseCheckin: fail,
  statusUrl: fail,
  checkedInToday: fail
};
function isUnresolvedAdapter(adapter) {
  return adapter.id === MISSING_ADAPTER_ID;
}

// src/service/adapters/registry.ts
var PLUGIN_ADAPTERS = [];
var oneApiAdapter = deriveFamily("one-api", {
  explicitIds: ["one-api", "one_api", "oneapi"],
  match: hasOneApiMarkers
});
var veloeraAdapter = deriveFamily("veloera", {
  explicitIds: ["veloera"],
  match: (snapshot) => {
    const data = snapshot.data;
    return !!data && (data.veloera === true || data.veloera_checkin_enabled !== undefined);
  }
});
var BUILTINS = [
  xingchiapiAdapter,
  toterAdapter,
  ...PLUGIN_ADAPTERS,
  newApiSessionAdapter,
  veloeraAdapter,
  sub2apiAdapter,
  newApiAdapter,
  oneApiAdapter
];
var customAdapter = deriveFamily("custom");
var BY_ID = Object.fromEntries([...BUILTINS, customAdapter].map((adapter) => [adapter.id, adapter]));
function registryAdapters() {
  return BUILTINS;
}
function adapterFor(id) {
  if (id === undefined || id === "custom")
    return customAdapter;
  return Object.hasOwn(BY_ID, id) ? BY_ID[id] : missingAdapter;
}
function isAdapterMissing(id) {
  return isUnresolvedAdapter(adapterFor(id));
}
function isBearerSite(id) {
  return adapterFor(id).bearerAuth;
}
function isCheckinVerified(adapter) {
  return adapter.verified.checkin === "verified";
}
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
    const raw = Array.isArray(file.sites) ? file.sites : [];
    let changed = false;
    const sites = raw.filter((s) => s && typeof s === "object").map((s) => {
      const mode = normalizeCheckinMode(s.checkinMode);
      const authStatus = AUTH_FLAG_SET.has(String(s.authStatus)) ? s.authStatus : undefined;
      if (mode !== s.checkinMode || authStatus !== s.authStatus) {
        changed = true;
        const next = { ...s, checkinMode: mode };
        if (authStatus)
          next.authStatus = authStatus;
        else
          delete next.authStatus;
        return next;
      }
      return s;
    });
    if (changed)
      await writeJsonAtomic(this.deps.paths.sites, { sites });
    return sites;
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
      throw new ApiError(409, "multi_ip_confirm_required", "\u672C\u5730 IP \u4E0E\u7F8E\u56FD\u8FDC\u7AEF IP \u540C\u65F6\u4F7F\u7528\u540C\u4E00\u7AD9\u70B9 Key\uFF0C\u53EF\u80FD\u89E6\u53D1\u591A IP \u6EE5\u7528\u5C01\u53F7\u3002\u8BF7\u786E\u8BA4\u540E\u518D\u521B\u5EFA\u3002");
    }
    if (site.checkinMode === "http_auto") {
      throw new ApiError(409, "dry_run_required", "\u542F\u7528 http_auto \u524D\u5FC5\u987B\u5148\u4FDD\u5B58\u7AD9\u70B9\u5E76\u5B8C\u6210\u4E00\u6B21\u5F53\u65E5 dryRun \u6210\u529F\uFF1B\u8BF7\u5148\u7528 manual_link \u521B\u5EFA\u5E76\u6D4B\u8BD5\u3002");
    }
    const sites = await this.list();
    if (sites.some((s) => s.id === site.id)) {
      throw new ApiError(409, "site_exists", `\u7AD9\u70B9 id ${site.id} \u5DF2\u5B58\u5728`);
    }
    if (sites.some((s) => s.remoteId === site.remoteId)) {
      throw new ApiError(409, "remote_id_exists", `remoteId ${site.remoteId} \u5DF2\u88AB\u5360\u7528`);
    }
    const apiKey = stringValue(body.apiKey);
    const mgmt = mgmtFromBody(body);
    if (apiKey || mgmt) {
      await this.deps.vault.update((data) => {
        const cred = data.sites[site.id] ?? {};
        if (apiKey)
          cred.apiKey = apiKey;
        if (mgmt)
          cred.mgmt = { ...mgmt, updatedAt: new Date(this.deps.now()).toISOString() };
        cred.updatedAt = new Date(this.deps.now()).toISOString();
        data.sites[site.id] = cred;
        return data;
      });
    }
    await updateJson(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: [...file.sites, site]
    }));
    this.deps.logger.info("site.create", `\u65B0\u589E\u7AD9\u70B9 ${site.id}`, site.id);
    return this.view(site, { apiKey, mgmt });
  }
  async update(id, input) {
    const body = isPlainObject(input) ? input : {};
    const existing = await this.require(id);
    const patch = { ...body, id };
    const next = await this.normalizeNew(patch, existing);
    if (next.checkinMode === "http_auto" && existing.checkinMode !== "http_auto") {
      const state = await this.checkinState(id);
      const rec = state.days?.[dayKey(this.deps.now())];
      if (rec?.status !== "dry" && rec?.dryOk !== true) {
        throw new ApiError(409, "dry_run_required", "\u5207\u6362\u5230 http_auto \u524D\u5FC5\u987B\u5148\u5B8C\u6210\u4E00\u6B21\u5F53\u65E5 dryRun \u6210\u529F");
      }
    }
    if (next.deployTarget === "both" && existing.deployTarget !== "both" && body.confirmMultiIp !== true) {
      throw new ApiError(409, "multi_ip_confirm_required", "\u672C\u5730 IP \u4E0E\u7F8E\u56FD\u8FDC\u7AEF IP \u540C\u65F6\u4F7F\u7528\u540C\u4E00\u7AD9\u70B9 Key\uFF0C\u53EF\u80FD\u89E6\u53D1\u591A IP \u6EE5\u7528\u5C01\u53F7\u3002\u8BF7\u786E\u8BA4\u540E\u518D\u5207\u6362\u3002");
    }
    const sites = await this.list();
    if (sites.some((s) => s.id !== id && s.remoteId === next.remoteId)) {
      throw new ApiError(409, "remote_id_exists", `remoteId ${next.remoteId} \u5DF2\u88AB\u5360\u7528`);
    }
    const credentialPatch = hasCredentialPatch(body);
    let cred = await this.credential(id);
    if (credentialPatch) {
      await this.deps.vault.update((data) => {
        cred = data.sites[id] ?? {};
        if (typeof body.apiKey === "string") {
          const key = body.apiKey.trim();
          if (key)
            cred.apiKey = key;
          else
            delete cred.apiKey;
        }
        if (body.clearApiKey === true)
          delete cred.apiKey;
        const mgmt = mgmtFromBody(body);
        if (mgmt) {
          const merged = { ...cred.mgmt ?? {} };
          if (mgmt.accessToken !== undefined)
            merged.accessToken = mgmt.accessToken || undefined;
          if (mgmt.bearerToken !== undefined)
            merged.bearerToken = mgmt.bearerToken || undefined;
          if (mgmt.refreshToken !== undefined)
            merged.refreshToken = mgmt.refreshToken || undefined;
          if (mgmt.expiresAt !== undefined)
            merged.expiresAt = mgmt.expiresAt;
          if (mgmt.cookie !== undefined)
            merged.cookie = mgmt.cookie || undefined;
          if (mgmt.userId !== undefined)
            merged.userId = mgmt.userId || undefined;
          merged.updatedAt = new Date(this.deps.now()).toISOString();
          if (merged.accessToken || merged.bearerToken || merged.cookie || merged.userId)
            cred.mgmt = merged;
          else
            delete cred.mgmt;
        }
        if (body.clearMgmt === true)
          delete cred.mgmt;
        cred.updatedAt = new Date(this.deps.now()).toISOString();
        if (cred.apiKey || cred.mgmt)
          data.sites[id] = cred;
        else
          delete data.sites[id];
        return data;
      });
      delete next.authStatus;
    }
    await updateJson(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.map((s) => s.id === id ? next : s)
    }));
    this.deps.logger.info("site.update", `\u66F4\u65B0\u7AD9\u70B9 ${id}`, id);
    return this.view(next, cred);
  }
  async remove(id) {
    await this.require(id);
    await updateJson(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.filter((s) => s.id !== id)
    }));
    await this.deps.vault.update((data) => {
      delete data.sites[id];
      return data;
    });
    await updateJson(this.deps.paths.checkins, { sites: {} }, (file) => {
      const sites = { ...file.sites };
      delete sites[id];
      return { sites };
    });
    this.deps.logger.info("site.remove", `\u5220\u9664\u7AD9\u70B9 ${id}`, id);
  }
  async markAuth(id, flag) {
    await this.require(id);
    await updateJson(this.deps.paths.sites, { sites: [] }, (file) => ({
      sites: file.sites.map((s) => {
        if (s.id !== id)
          return s;
        const next = { ...s };
        if (flag)
          next.authStatus = flag;
        else
          delete next.authStatus;
        return next;
      })
    }));
  }
  async view(site, cred) {
    const credentials = cred ?? await this.credential(site.id);
    const state = await this.checkinState(site.id);
    const today = dayKey(this.deps.now());
    const record = state.days?.[today];
    const status = record?.status === "ok" ? "ok" : record?.status === "manual" ? "manual" : record?.status === "fail" ? "fail" : "none";
    const hasMgmt = !!(credentials.mgmt?.accessToken || credentials.mgmt?.bearerToken || credentials.mgmt?.cookie);
    const hasApiKey = !!credentials.apiKey;
    const token = tokenExpiryView(site, credentials.mgmt, this.deps.now());
    const adapter = adapterFor(site.siteType);
    const bearerAuth = adapter.bearerAuth;
    return {
      ...site,
      hasKey: hasMgmt || hasApiKey,
      hasMgmt,
      hasApiKey,
      authState: authStateOf(site, hasMgmt, hasApiKey, token),
      verify: {
        balance: adapter.verified.balance ? "verified" : "pending",
        checkin: adapter.verified.checkin
      },
      checkin: {
        today,
        status,
        streak: state.streak ?? 0,
        lastOkDay: state.lastDay ?? null,
        lastFailDay: lastFailDay(state),
        dryRunOkToday: record?.status === "dry" || record?.dryOk === true
      },
      remoteEligible: false,
      adapterId: site.siteType,
      adapterMissing: isAdapterMissing(site.siteType),
      bearerAuth,
      ...token ? { token } : {},
      ...bearerAuth && (credentials.mgmt?.refreshToken || adapter.refresh?.usesCookie && credentials.mgmt?.cookie) ? { hasRefreshToken: true } : {}
    };
  }
  async views() {
    const sites = await this.list();
    const batch = await this.readCredentialBatch();
    return Promise.all(sites.map((site) => this.view(site, batch[site.id])));
  }
  async credential(id) {
    return this.deps.vault.with((data) => cloneCredential(data.sites[id]));
  }
  async readCredentialBatch() {
    return this.deps.vault.with((data) => JSON.parse(JSON.stringify(data.sites ?? {})));
  }
  async readVault(fn) {
    return this.deps.vault.with(fn);
  }
  async withMgmt(id, fn) {
    await this.require(id);
    return this.deps.vault.with((data) => {
      const mgmt = data.sites[id]?.mgmt;
      if (!mgmt?.accessToken && !mgmt?.cookie) {
        throw new ApiError(409, "mgmt_missing", `\u7AD9\u70B9 ${id} \u6CA1\u6709\u7BA1\u7406\u51ED\u636E\uFF1B\u8BF7\u5148\u767B\u5F55\u6216\u7C98\u8D34 cURL`);
      }
      return fn(mgmt);
    });
  }
  async withApiKey(id, fn) {
    await this.require(id);
    return this.deps.vault.with((data) => {
      const key = data.sites[id]?.apiKey;
      if (!key)
        throw new ApiError(409, "api_key_missing", `\u7AD9\u70B9 ${id} \u6CA1\u6709 API Key\uFF1B\u8BF7\u5148\u83B7\u53D6`);
      return fn(key);
    });
  }
  async withSiteAuth(id, fn) {
    await this.require(id);
    return this.deps.vault.with((data) => {
      const cred = credentialOf(data.sites[id]);
      if (!cred)
        throw new ApiError(409, "credential_missing", `\u7AD9\u70B9 ${id} \u6CA1\u6709\u53EF\u7528\u51ED\u636E\uFF1B\u8BF7\u5148\u767B\u5F55\u6216\u7C98\u8D34 cURL`);
      return fn(cred);
    });
  }
  async withKey(id, fn) {
    return this.withApiKey(id, fn);
  }
  async hasKey(id) {
    const cred = await this.credential(id);
    return !!cred.apiKey || !!cred.mgmt?.accessToken || !!cred.mgmt?.cookie;
  }
  async updateVault(fn) {
    let result;
    await this.deps.vault.update(async (data) => {
      result = await fn(data);
      return data;
    });
    return result;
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
    const siteType = String(body.siteType ?? existing?.siteType ?? "new-api").trim();
    if (!ID_RE.test(siteType)) {
      throw new ApiError(400, "invalid_siteType", `siteType \u53D6\u503C\u975E\u6CD5\uFF1A${siteType}`);
    }
    const proxyRaw = body.proxyUrl ?? existing?.proxyUrl;
    const proxyUrl = proxyRaw === undefined || proxyRaw === null || String(proxyRaw).trim() === "" ? undefined : splitProxy(String(proxyRaw).trim()).sanitized;
    const checkinMode = normalizeCheckinMode(body.checkinMode ?? existing?.checkinMode ?? "manual_link");
    const deployTarget = pick(body.deployTarget ?? existing?.deployTarget ?? "local_only", DEPLOY_TARGET_SET, "deployTarget");
    const remoteIdRaw = body.remoteId ?? existing?.remoteId ?? REMOTE_ID_MAP[id] ?? id;
    const remoteId = String(remoteIdRaw);
    if (!ID_RE.test(remoteId)) {
      throw new ApiError(400, "invalid_remote_id", `remoteId \u9700\u5339\u914D ${ID_RE}`);
    }
    const defaultQuotaPerUsd = adapterFor(siteType).defaultQuotaPerUsd ?? 500000;
    const quotaPerUsd = numberOr(body.quotaPerUsd ?? existing?.quotaPerUsd, defaultQuotaPerUsd);
    if (!(quotaPerUsd > 0))
      throw new ApiError(400, "invalid_quota", "quotaPerUsd \u5FC5\u987B\u4E3A\u6B63\u6570");
    const adapterDefaultPath = (() => {
      try {
        return adapterFor(siteType).defaultCheckinPath;
      } catch {
        return;
      }
    })();
    const checkinPath = sanitizePath(body.checkinPath ?? existing?.checkinPath ?? adapterDefaultPath ?? "/api/user/sign_in");
    const checkinPage = sanitizePath(body.checkinPage ?? existing?.checkinPage ?? "/console/personal");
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
      checkinPage,
      ...userId ? { userId } : {},
      ...proxyUrl ? { proxyUrl } : {},
      ...existing?.authStatus ? { authStatus: existing.authStatus } : {},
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
      for (const [id, entry] of Object.entries(pseudo)) {
        candidates.push({ raw: { id, ...isPlainObject(entry) ? entry : {} }, pseudo: true });
        report.expandedPseudo.push(id);
      }
    }
    const known = new Set([
      "id",
      "remoteId",
      "name",
      "origin",
      "url",
      "baseUrl",
      "siteType",
      "proto",
      "checkinMode",
      "checkinPath",
      "checkinPage",
      "deployTarget",
      "quotaPerUsd",
      "userId",
      "apiKey",
      "accessToken",
      "cookie",
      "mgmt"
    ]);
    for (const { raw: rawValue, pseudo: isPseudo } of candidates) {
      const raw = isPlainObject(rawValue) ? rawValue : {};
      const id = String(raw.id ?? "").trim();
      if (!ID_RE.test(id)) {
        report.skipped.push(`${id || "(\u7A7A id)"}: id \u975E\u6CD5`);
        continue;
      }
      if (taken.has(id)) {
        report.skipped.push(`${id}: \u5DF2\u5B58\u5728\uFF0C\u4E0D\u8986\u76D6`);
        continue;
      }
      const unknown = Object.keys(raw).filter((k) => !known.has(k));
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
      const rawSiteType = String(raw.siteType ?? "").trim();
      const siteType = ID_RE.test(rawSiteType) ? rawSiteType : "new-api";
      const deployTarget = DEPLOY_TARGET_SET.has(String(raw.deployTarget)) ? String(raw.deployTarget) : "local_only";
      if (deployTarget === "both") {
        report.skipped.push(`${id}: deployTarget=both \u987B\u4EBA\u5DE5\u786E\u8BA4\uFF0C\u5BFC\u5165\u4E0D\u81EA\u52A8\u91C7\u7528`);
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
      let importedMode = isPseudo ? "none" : normalizeCheckinMode(raw.checkinMode);
      if (importedMode === "http_auto") {
        importedMode = "manual_link";
        (report.ignoredFields[id] ??= []).push("checkinMode: http_auto \u9700\u5148\u5F53\u65E5 dryRun\uFF0C\u5DF2\u5BFC\u5165\u4E3A manual_link");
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
        checkinPage: sanitizePath(raw.checkinPage ?? "/console/personal"),
        createdAt: nowIso,
        updatedAt: nowIso
      };
      if (typeof raw.userId === "string" && raw.userId.trim())
        site.userId = raw.userId.trim();
      const apiKey = stringValue(raw.apiKey);
      const mgmt = mgmtFromBody(raw);
      if (apiKey || mgmt) {
        await this.deps.vault.update((data) => {
          const cred = {};
          if (apiKey)
            cred.apiKey = apiKey;
          if (mgmt)
            cred.mgmt = { ...mgmt, updatedAt: nowIso };
          cred.updatedAt = nowIso;
          data.sites[id] = cred;
          return data;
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
function authStateOf(site, hasMgmt, hasApiKey, token) {
  if (site.authStatus === "needs_relogin")
    return "needs_relogin";
  if (site.authStatus === "apikey_invalid")
    return "apikey_invalid";
  if (token?.expired && !token.refreshable)
    return "needs_relogin";
  if (hasMgmt)
    return "ok";
  return "unauthenticated";
}
var SHORT_LIVED_SEC = 24 * 60 * 60;
var EXPIRING_SOON_SEC = 24 * 60 * 60;
function tokenExpiryView(site, mgmt, nowMs) {
  const adapter = adapterFor(site.siteType);
  if (!adapter.bearerAuth || !mgmt)
    return;
  const token = mgmt.bearerToken || mgmt.accessToken;
  if (!token)
    return;
  const parsed = readJwtExpiry(token, nowMs);
  const expMs = parsed.expMs ?? (Number.isFinite(mgmt.expiresAt) ? Number(mgmt.expiresAt) : null);
  const remainingSec = expMs === null ? parsed.remainingSec : Math.round((expMs - nowMs) / 1000);
  const lifetimeSec = parsed.lifetimeSec;
  const shortLived = lifetimeSec !== null ? lifetimeSec <= SHORT_LIVED_SEC : false;
  return {
    expiresAt: expMs === null ? null : new Date(expMs).toISOString(),
    remainingSec,
    expired: remainingSec !== null && remainingSec <= 0,
    shortLived,
    expiringSoon: !shortLived && remainingSec !== null && remainingSec > 0 && remainingSec < EXPIRING_SOON_SEC,
    refreshable: !!(adapter.refresh && (mgmt.refreshToken || adapter.refresh.usesCookie && mgmt.cookie))
  };
}
function mgmtFromBody(body) {
  const source = isPlainObject(body.mgmt) ? body.mgmt : body;
  const accessToken = stringValue(source.accessToken);
  const bearerToken = stringValue(source.bearerToken);
  const refreshToken = stringValue(source.refreshToken);
  const cookie = stringValue(source.cookie);
  const userId = stringValue(source.userId) || stringValue(body.userId);
  const expiresAt = Number(source.expiresAt);
  if (!accessToken && !bearerToken && !refreshToken && !cookie && !userId)
    return null;
  return {
    ...accessToken ? { accessToken } : {},
    ...bearerToken ? { bearerToken } : {},
    ...refreshToken ? { refreshToken } : {},
    ...Number.isFinite(expiresAt) && expiresAt > 0 ? { expiresAt } : {},
    ...cookie ? { cookie } : {},
    ...userId ? { userId } : {}
  };
}
function hasCredentialPatch(body) {
  return typeof body.apiKey === "string" || body.clearApiKey === true || body.clearMgmt === true || isPlainObject(body.mgmt) || body.accessToken !== undefined || body.bearerToken !== undefined || body.refreshToken !== undefined || body.cookie !== undefined;
}
function cloneCredential(cred) {
  return JSON.parse(JSON.stringify(cred ?? {}));
}
function credentialOf(entry) {
  if (!entry)
    return null;
  if (entry.mgmt?.accessToken || entry.mgmt?.bearerToken || entry.mgmt?.cookie) {
    return { kind: "mgmt", mgmt: entry.mgmt };
  }
  if (entry.apiKey)
    return { kind: "apiKey", key: entry.apiKey };
  return null;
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
function numberOr(value, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function cleanName(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
}
function sanitizePath(value) {
  const raw = String(value ?? "").trim();
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || raw.includes("..")) {
    return "/";
  }
  return raw.slice(0, 200);
}
function stringValue(value) {
  return typeof value === "string" ? value.trim() : "";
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
function proxyParts(label) {
  const m = /^(.+):(\d+)$/.exec(label.trim());
  if (!m)
    return;
  const port = Number(m[2]);
  return Number.isFinite(port) ? { host: m[1], port } : undefined;
}
function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
async function httpRequest(url, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const maxBodyBytes = opts.maxBodyBytes ?? 1048576;
  const host = hostOf(url);
  const proxy = host ? effectiveProxy({ targetHost: host, globalHostPort: opts.proxyUrl ?? "" }) : null;
  const viaProxy = proxy ? proxyParts(proxy.label) : undefined;
  const init = {
    method: opts.method ?? "GET",
    headers: opts.headers,
    body: opts.body,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs)
  };
  if (proxy)
    init.proxy = proxy.url;
  let res;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      status: 0,
      ok: false,
      body: "",
      headers: {},
      redirected: false,
      timedOut,
      error: timedOut ? `\u8BF7\u6C42\u8D85\u65F6\uFF08${timeoutMs}ms\uFF09` : redact(err?.message ?? String(err)),
      ...viaProxy ? { viaProxy } : {}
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
  return {
    status,
    ok: status >= 200 && status < 300,
    body,
    headers,
    setCookies: res.headers.getSetCookie(),
    redirected,
    location,
    challenge,
    error,
    ...viaProxy ? { viaProxy } : {}
  };
}
function diagnostic(outcome) {
  if (outcome.timedOut)
    return "\u8BF7\u6C42\u8D85\u65F6\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u4EE3\u7406";
  if (outcome.error && !outcome.status)
    return outcome.error;
  if (outcome.redirected) {
    return `\u7AD9\u70B9\u8FD4\u56DE ${outcome.status} \u91CD\u5B9A\u5411${outcome.location ? ` \u2192 ${outcome.location}` : ""}\uFF0C\u672A\u8DDF\u968F\uFF1B\u82E5\u4E3A\u767B\u5F55/\u98CE\u63A7\u8DF3\u8F6C\uFF0C\u8BF7\u628A\u7B7E\u5230\u6A21\u5F0F\u5207\u56DE manual_link`;
  }
  if (outcome.status === 401)
    return "401 \u9274\u6743\u5931\u8D25\uFF1AKey \u65E0\u6548\u3001\u8FC7\u671F\u6216\u8BE5\u63A5\u53E3\u9700\u8981\u7F51\u9875\u767B\u5F55\u6001";
  if (outcome.status === 403)
    return "403 \u88AB\u62D2\u7EDD\uFF1AKey \u65E0\u6743\u9650\u6216\u89E6\u53D1\u4E86\u7AD9\u70B9\u98CE\u63A7";
  if (outcome.challenge)
    return "\u68C0\u6D4B\u5230 JavaScript/WAF \u6311\u6218\uFF0C\u7EAF HTTP \u65E0\u6CD5\u5B8C\u6210\uFF1B\u8BF7\u628A\u7B7E\u5230\u6A21\u5F0F\u5207\u56DE manual_link";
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

// src/shared/cookies.ts
function mergeResponseCookies(currentCookie, setCookies, requestUrl, now = Date.now()) {
  let url;
  try {
    url = new URL(requestUrl);
  } catch {
    return currentCookie;
  }
  const cookies = new Map;
  for (const part of currentCookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0)
      continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name)
      cookies.set(name, value);
  }
  for (const raw of setCookies) {
    let cookie;
    try {
      cookie = Bun.Cookie.parse(raw);
    } catch {
      continue;
    }
    const name = String(cookie.name ?? "").trim();
    if (!name)
      continue;
    const domain = typeof cookie.domain === "string" ? cookie.domain.replace(/^\./, "").toLowerCase() : "";
    const host = url.hostname.replace(/\.$/, "").toLowerCase();
    if (domain && host !== domain && !host.endsWith(`.${domain}`))
      continue;
    if (cookie.secure === true && url.protocol !== "https:")
      continue;
    const path = typeof cookie.path === "string" && cookie.path.startsWith("/") ? cookie.path : defaultCookiePath(url.pathname);
    if (!pathMatches(url.pathname, path))
      continue;
    const maxAge = cookie.maxAge === null || cookie.maxAge === undefined ? Number.NaN : Number(cookie.maxAge);
    const expiresAt = cookie.expires instanceof Date ? cookie.expires.getTime() : typeof cookie.expires === "string" ? Date.parse(cookie.expires) : typeof cookie.expires === "number" ? cookie.expires : Number.NaN;
    const expired = Number.isFinite(maxAge) && maxAge <= 0 ? true : Number.isFinite(maxAge) && maxAge > 0 ? false : Number.isFinite(expiresAt) && expiresAt <= now;
    if (expired)
      cookies.delete(name);
    else
      cookies.set(name, String(cookie.value ?? ""));
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}
function defaultCookiePath(pathname) {
  if (!pathname.startsWith("/") || pathname === "/")
    return "/";
  const lastSlash = pathname.lastIndexOf("/");
  return lastSlash <= 0 ? "/" : pathname.slice(0, lastSlash);
}
function pathMatches(requestPath, cookiePath) {
  return requestPath === cookiePath || requestPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/");
}

// src/shared/upstream-error.ts
function classifyUpstream(outcome) {
  if (outcome.timedOut)
    return "upstream_timeout";
  if (outcome.status === 0)
    return "upstream_unreachable";
  if (outcome.status >= 500)
    return "upstream_unreachable";
  return "refresh_transient";
}
function upstreamMessage(code) {
  switch (code) {
    case "upstream_timeout":
      return "\u4E0A\u6E38\u7AD9\u70B9\u8BF7\u6C42\u8D85\u65F6";
    case "upstream_unreachable":
      return "\u4E0A\u6E38\u7AD9\u70B9\u4E0D\u53EF\u8FBE";
    default:
      return "\u4E0A\u6E38\u7AD9\u70B9\u6682\u65F6\u65E0\u6CD5\u5B8C\u6210\u8BF7\u6C42\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5";
  }
}
function upstreamDetail(outcome, url) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    host = "";
  }
  return {
    host,
    status: outcome.status,
    viaProxy: outcome.viaProxy ? `${outcome.viaProxy.host}:${outcome.viaProxy.port}` : null
  };
}
// src/service/checkin.ts
async function proxyForSite(ctx, site) {
  const auth = await ctx.store.readVault((d) => d.proxyAuth).catch(() => {
    return;
  });
  const siteHost = (site.proxyUrl ?? "").trim();
  if (siteHost)
    return buildProxyUrl(siteHost, auth?.bySite?.[site.id]) ?? "";
  const globalHost = (ctx.settings.proxyUrl ?? "").trim();
  if (globalHost)
    return buildProxyUrl(globalHost, auth?.global) ?? "";
  return "";
}
var REFRESH_BEFORE_MS = 2 * 60 * 60 * 1000;
var REFRESH_LOCK_WAIT_MS = 5000;
var REFRESH_LOCK_STALE_MS = 60000;
var refreshInFlight = new Map;
function refreshWindowMs(token, now) {
  const { lifetimeSec } = readJwtExpiry(token, now);
  if (lifetimeSec && lifetimeSec > 0)
    return Math.min(REFRESH_BEFORE_MS, lifetimeSec * 1000 / 2);
  return REFRESH_BEFORE_MS;
}
async function freshCredential(ctx, site, cred, force = false) {
  if (cred.kind !== "mgmt")
    return cred;
  const adapter = adapterFor(site.siteType);
  const refresh = adapter.refresh;
  const mgmt = cred.mgmt;
  const token = mgmt.bearerToken || mgmt.accessToken;
  if (!refresh)
    return cred;
  if (refresh.usesCookie) {
    if (!mgmt.cookie)
      return cred;
  } else if (!mgmt.refreshToken || !token) {
    return cred;
  }
  if (!force && token) {
    const now = ctx.now();
    const expiresAt = readJwtExpiry(token, now).expMs ?? mgmt.expiresAt;
    if (!Number.isFinite(expiresAt) || Number(expiresAt) - now > refreshWindowMs(token, now))
      return cred;
  }
  const key = `${ctx.paths.dataDir}::${site.id}`;
  let pending = refreshInFlight.get(key);
  if (!pending) {
    pending = doRefresh(ctx, site, refresh, mgmt).finally(() => refreshInFlight.delete(key));
    refreshInFlight.set(key, pending);
  }
  return { kind: "mgmt", mgmt: { ...await pending } };
}
async function doRefresh(ctx, site, refresh, mgmt) {
  const lock = await acquireRefreshLock(ctx, site.id);
  try {
    const reused = await reuseIfRefreshed(ctx, site, mgmt);
    if (reused)
      return reused;
    const latest = (await ctx.store.credential(site.id)).mgmt;
    if (!latest)
      throw new ApiError(409, "credential_missing", "\u7BA1\u7406\u51ED\u636E\u5DF2\u79FB\u9664\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55");
    mgmt = latest;
    const body = refresh.body?.(mgmt.refreshToken ?? "");
    const headers = { Accept: "application/json" };
    if (body !== undefined)
      headers["Content-Type"] = "application/json";
    if (refresh.usesCookie && mgmt.cookie)
      headers.Cookie = mgmt.cookie;
    const refreshUrl = refresh.url(site);
    const outcome = await httpRequest(refreshUrl, {
      fetchImpl: ctx.fetchImpl,
      method: "POST",
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers,
      ...body !== undefined ? { body } : {},
      proxyUrl: await proxyForSite(ctx, site)
    });
    const parsed = parseJsonBody(outcome.body);
    const next = outcome.ok && !diagnostic(outcome) && !outcome.error ? refresh.parse(parsed) : null;
    if (!next) {
      const status = outcome.status;
      if (status === 400 || status === 401 || status === 403) {
        const again = await reuseIfRefreshed(ctx, site, mgmt);
        if (again)
          return again;
        await ctx.store.markAuth(site.id, "needs_relogin").catch(() => {});
        ctx.logger.warn("auth.refresh", `\u7AD9\u70B9 ${site.id} \u4EE4\u724C\u5237\u65B0\u88AB\u62D2\uFF08HTTP ${status}\uFF09\uFF0C\u9700\u91CD\u65B0\u767B\u5F55`, site.id);
        throw new ApiError(401, "token_expired", "\u7AD9\u70B9\u4EE4\u724C\u5DF2\u8FC7\u671F\uFF0C\u4E14\u5237\u65B0\u5931\u8D25\uFF1B\u8BF7\u91CD\u65B0\u767B\u5F55\u6216\u7C98\u8D34\u65B0\u7684 cURL", {
          status,
          auth: "rejected"
        });
      }
      const code = classifyUpstream(outcome);
      ctx.logger.warn("auth.refresh", `\u7AD9\u70B9 ${site.id} \u4EE4\u724C\u5237\u65B0\u6682\u65F6\u5931\u8D25\uFF08HTTP ${status}\uFF09`, site.id);
      throw new ApiError(502, code, `${upstreamMessage(code)}\uFF08\u4EE4\u724C\u5237\u65B0\u5931\u8D25\uFF09`, {
        ...upstreamDetail(outcome, refresh.url(site)),
        transient: true
      });
    }
    const now = ctx.now();
    const expiresAt = next.expiresAt ?? readJwtExpiry(next.bearerToken, now).expMs ?? (Number.isFinite(next.expiresIn) && Number(next.expiresIn) > 0 ? now + Number(next.expiresIn) * 1000 : undefined);
    const refreshToken = next.refreshToken ?? mgmt.refreshToken;
    const cookie = refresh.usesCookie && mgmt.cookie ? mergeResponseCookies(mgmt.cookie, outcome.setCookies ?? [], refreshUrl, now) : mgmt.cookie;
    let saved = false;
    const stored = await ctx.store.updateVault((data) => {
      const entry = data.sites[site.id];
      if (!entry?.mgmt)
        throw new ApiError(409, "credential_missing", "\u7BA1\u7406\u51ED\u636E\u5DF2\u79FB\u9664\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55");
      if (!sameCredential(entry.mgmt, mgmt))
        return { ...entry.mgmt };
      entry.mgmt = {
        ...entry.mgmt,
        bearerToken: next.bearerToken,
        refreshToken,
        cookie: cookie || undefined,
        expiresAt: expiresAt ?? undefined,
        updatedAt: new Date(now).toISOString()
      };
      entry.updatedAt = entry.mgmt.updatedAt;
      saved = true;
      return { ...entry.mgmt };
    });
    if (saved) {
      await ctx.store.markAuth(site.id, null);
      ctx.logger.info("auth.refresh", `\u7AD9\u70B9 ${site.id} \u5DF2\u5237\u65B0 Bearer \u4EE4\u724C`, site.id);
    }
    return stored;
  } finally {
    await lock.release();
  }
}
async function reuseIfRefreshed(ctx, site, mgmt) {
  const current = await ctx.store.credential(site.id).catch(() => null);
  const fresh = current?.mgmt;
  const oldToken = mgmt.bearerToken || mgmt.accessToken;
  const newToken = fresh?.bearerToken || fresh?.accessToken;
  if (!newToken || newToken === oldToken)
    return null;
  return { ...fresh };
}
function sameCredential(current, previous) {
  return current.accessToken === previous.accessToken && current.bearerToken === previous.bearerToken && current.refreshToken === previous.refreshToken && current.cookie === previous.cookie;
}
async function authenticatedRequest(ctx, site, cred, url, opts = {}) {
  const headers = adapterFor(site.siteType).headers(site, cred);
  if (opts.body !== undefined)
    headers["Content-Type"] = "application/json";
  const outcome = await httpRequest(url, {
    ...opts,
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings.checkinTimeoutMs,
    headers,
    proxyUrl: await proxyForSite(ctx, site)
  });
  if (cred.kind === "mgmt" && headers.Cookie && outcome.ok && !diagnostic(outcome) && !outcome.error && outcome.setCookies?.length) {
    const cookie = mergeResponseCookies(headers.Cookie, outcome.setCookies, url, ctx.now());
    if (cookie !== headers.Cookie) {
      const stored = await ctx.store.updateVault((data) => {
        const entry = data.sites[site.id];
        if (!entry?.mgmt)
          return;
        if (sameCredential(entry.mgmt, cred.mgmt)) {
          entry.mgmt.cookie = cookie || undefined;
          entry.updatedAt = entry.mgmt.updatedAt = new Date(ctx.now()).toISOString();
        }
        return entry.mgmt.cookie;
      });
      cred.mgmt.cookie = stored;
    }
  }
  return outcome;
}
async function acquireRefreshLock(ctx, siteId) {
  const path = refreshLockPath(ctx.paths, siteId);
  const deadline = ctx.now() + REFRESH_LOCK_WAIT_MS;
  const maxAttempts = Math.ceil(REFRESH_LOCK_WAIT_MS / 150) + 1;
  for (let attempt = 1;; attempt++) {
    const handle = await acquireCheckinLock(path, { now: ctx.now, staleMs: REFRESH_LOCK_STALE_MS });
    if (handle)
      return handle;
    if (ctx.now() >= deadline || attempt >= maxAttempts) {
      throw new ApiError(409, "refresh_busy", "\u53E6\u4E00\u4E2A\u8FDB\u7A0B\u6B63\u5728\u5237\u65B0\u8BE5\u7AD9\u70B9\u4EE4\u724C\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5", {
        retryable: true
      });
    }
    await sleep(150);
  }
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function fetchSelf(ctx, site, cred) {
  const adapter = adapterFor(site.siteType);
  const outcome = await authenticatedRequest(ctx, site, cred, adapter.selfUrl(site));
  return { outcome, json: parseJsonBody(outcome.body) };
}
async function getBalance(ctx, site, cred) {
  cred = await freshCredential(ctx, site, cred);
  let { outcome, json } = await fetchSelf(ctx, site, cred);
  if (outcome.status === 401) {
    cred = await freshCredential(ctx, site, cred, true);
    ({ outcome, json } = await fetchSelf(ctx, site, cred));
  }
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "balance_failed", diag ?? `\u4F59\u989D\u63A5\u53E3\u8FD4\u56DE ${outcome.status}`, {
      status: outcome.status
    });
  }
  const numbers = adapterFor(site.siteType).parseBalance(site, json);
  return {
    ok: true,
    ...numbers,
    fetchedAt: new Date(ctx.now()).toISOString(),
    source: cred.kind
  };
}
async function getTokens(ctx, site, cred) {
  cred = await freshCredential(ctx, site, cred);
  const adapter = adapterFor(site.siteType);
  if (adapter.noTokenList)
    return [];
  const send = (c) => authenticatedRequest(ctx, site, c, adapter.tokensUrl(site));
  let outcome = await send(cred);
  if (outcome.status === 401) {
    cred = await freshCredential(ctx, site, cred, true);
    outcome = await send(cred);
  }
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "tokens_failed", diag ?? `Token \u63A5\u53E3\u8FD4\u56DE ${outcome.status}`, {
      status: outcome.status
    });
  }
  return adapter.parseTokens(site, parseJsonBody(outcome.body));
}
async function getTokenKey(ctx, site, cred, tokenId) {
  if (!/^\d+$/.test(tokenId))
    throw new ApiError(400, "token_id_invalid", "tokenId \u5FC5\u987B\u662F\u6570\u5B57");
  cred = await freshCredential(ctx, site, cred);
  const adapter = adapterFor(site.siteType);
  const send = (c) => authenticatedRequest(ctx, site, c, adapter.tokenKeyUrl(site, tokenId));
  let outcome = await send(cred);
  if (outcome.status === 401) {
    cred = await freshCredential(ctx, site, cred, true);
    outcome = await send(cred);
  }
  const diag = diagnostic(outcome);
  if (!outcome.ok || diag) {
    throw new ApiError(502, "token_key_failed", diag ?? `Token \u8BE6\u60C5\u63A5\u53E3\u8FD4\u56DE ${outcome.status}`, {
      status: outcome.status
    });
  }
  const key = adapter.parseTokenKey(parseJsonBody(outcome.body), tokenId);
  if (!key)
    throw new ApiError(404, "token_key_missing", "\u8BE5 Token \u6CA1\u6709\u53EF\u8BFB\u53D6\u7684 Key");
  return key;
}
async function dryRunSite(ctx, site) {
  return ctx.store.withSiteAuth(site.id, (cred) => dryRunWithCredential(ctx, site, cred));
}
async function dryRunWithCredential(ctx, site, cred) {
  cred = await freshCredential(ctx, site, cred);
  let { outcome } = await fetchSelf(ctx, site, cred);
  if (outcome.status === 401) {
    cred = await freshCredential(ctx, site, cred, true);
    ({ outcome } = await fetchSelf(ctx, site, cred));
  }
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
  const selfPath = new URL(adapterFor(site.siteType).selfUrl(site)).pathname;
  return {
    ok: true,
    siteId: site.id,
    day: today,
    status: "dry",
    streak: state.streak,
    dryRun: true,
    idempotent: false,
    message: `dryRun \u6210\u529F\uFF08\u4EC5\u8BF7\u6C42 ${selfPath}\uFF0C\u672A\u8C03\u7528\u7B7E\u5230\u63A5\u53E3\uFF09`,
    httpStatus: outcome.status
  };
}
async function httpCheckin(ctx, site, source, note) {
  if (site.checkinMode !== "http_auto") {
    throw new ApiError(409, "checkin_mode_requires_other_flow", `\u8BE5\u7AD9\u70B9 checkinMode=${site.checkinMode}\uFF0C\u4E0D\u80FD\u6267\u884C HTTP \u7B7E\u5230`);
  }
  const today = dayKey(ctx.now());
  const before = await ctx.store.checkinState(site.id);
  if (isDone(before.days?.[today]?.status)) {
    return {
      ok: true,
      siteId: site.id,
      day: today,
      status: before.days[today].status === "manual" ? "manual" : "ok",
      streak: before.streak,
      dryRun: false,
      idempotent: true,
      message: "\u4ECA\u65E5\u5DF2\u7B7E\u5230\uFF0C\u5E42\u7B49\u8DF3\u8FC7"
    };
  }
  return ctx.store.withSiteAuth(site.id, (cred) => httpCheckinWithCredential(ctx, site, cred, source, note));
}
async function httpCheckinWithCredential(ctx, site, cred, source, note) {
  const today = dayKey(ctx.now());
  const before = await ctx.store.checkinState(site.id);
  if (isDone(before.days?.[today]?.status)) {
    return {
      ok: true,
      siteId: site.id,
      day: today,
      status: before.days[today].status === "manual" ? "manual" : "ok",
      streak: before.streak,
      dryRun: false,
      idempotent: true,
      message: "\u4ECA\u65E5\u5DF2\u7B7E\u5230\uFF0C\u5E42\u7B49\u8DF3\u8FC7"
    };
  }
  cred = await freshCredential(ctx, site, cred);
  const adapter = adapterFor(site.siteType);
  if (adapter.checkinStatus) {
    const probe = await authenticatedRequest(ctx, site, cred, adapter.checkinStatus.url(site, ctx.now())).catch(() => null);
    const json = probe ? parseJsonBody(probe.body) : null;
    if (probe?.ok && !diagnostic(probe) && adapter.checkinStatus.parse(json)) {
      const status = before.days?.[today]?.status === "manual" ? "manual" : "ok";
      const state = await record(ctx, site, today, status, source, note, false);
      return {
        ok: true,
        siteId: site.id,
        day: today,
        status,
        streak: state.streak,
        dryRun: false,
        idempotent: true,
        message: "\u4ECA\u65E5\u5DF2\u7B7E\u5230\uFF0C\u5E42\u7B49\u8DF3\u8FC7",
        httpStatus: probe.status
      };
    }
  }
  const outcome = await authenticatedRequest(ctx, site, cred, adapter.checkinUrl(site), {
    method: "POST",
    body: "{}"
  });
  const diag = diagnostic(outcome);
  const verdict = adapter.parseCheckin(parseJsonBody(outcome.body), outcome);
  const ok = !diag && (verdict.alreadyDone === true || outcome.ok && verdict.ok);
  const message = ok ? verdict.message : diag ?? (verdict.message || `\u7B7E\u5230\u63A5\u53E3\u8FD4\u56DE HTTP ${outcome.status}`);
  const status = ok ? "ok" : "fail";
  const state = await record(ctx, site, today, status, source, ok ? note : message, false);
  if (ok) {
    ctx.logger.info("checkin.ok", `\u7AD9\u70B9 ${site.id} \u7B7E\u5230${verdict.alreadyDone ? "\uFF08\u7AD9\u5185\u5DF2\u7B7E\u5230\uFF09" : "\u6210\u529F"}\uFF08${source}\uFF09`, site.id);
  } else {
    ctx.logger.warn("checkin.fail", `\u7AD9\u70B9 ${site.id} \u7B7E\u5230\u5931\u8D25\uFF1A${message}`, site.id);
  }
  return {
    ok,
    siteId: site.id,
    day: today,
    status,
    streak: state.streak,
    dryRun: false,
    idempotent: verdict.alreadyDone === true,
    message,
    httpStatus: outcome.status
  };
}
async function confirmBrowserCheckin(ctx, site, note) {
  if (site.checkinMode !== "browser_assist") {
    throw new ApiError(409, "checkin_mode_not_browser", `\u8BE5\u7AD9\u70B9 checkinMode=${site.checkinMode}\uFF0C\u4E0D\u662F browser_assist`);
  }
  return ctx.store.withSiteAuth(site.id, async (cred) => {
    cred = await freshCredential(ctx, site, cred);
    const adapter = adapterFor(site.siteType);
    const statusEndpoint = adapter.checkinStatus ? adapter.checkinStatus.url(site, ctx.now()) : adapter.statusUrl(site);
    const outcome = await authenticatedRequest(ctx, site, cred, statusEndpoint);
    const json = parseJsonBody(outcome.body);
    const diag = diagnostic(outcome);
    const today = dayKey(ctx.now());
    if (!outcome.ok || diag) {
      throw new ApiError(502, "browser_confirm_failed", diag ?? `\u786E\u8BA4\u5931\u8D25\uFF1AHTTP ${outcome.status}`, {
        status: outcome.status
      });
    }
    const confirmed = adapter.checkinStatus ? adapter.checkinStatus.parse(json) : adapter.checkedInToday(json, today);
    const status = confirmed ? "ok" : "manual";
    const state = await record(ctx, site, today, status, "browser", note, false);
    ctx.logger.info("checkin.browser", `\u7AD9\u70B9 ${site.id} \u6D4F\u89C8\u5668\u7B7E\u5230\u5DF2${confirmed ? "\u81EA\u52A8\u786E\u8BA4" : "\u4EBA\u5DE5\u786E\u8BA4"}`, site.id);
    return {
      ok: true,
      siteId: site.id,
      day: today,
      status,
      streak: state.streak,
      dryRun: false,
      idempotent: false,
      message: confirmed ? "\u6D4F\u89C8\u5668\u7B7E\u5230\u5DF2\u786E\u8BA4\uFF08\u7AD9\u5185\u72B6\u6001\u663E\u793A\u4ECA\u65E5\u5DF2\u7B7E\u5230\uFF09" : "\u6D4F\u89C8\u5668\u7B7E\u5230\u5DF2\u786E\u8BA4\uFF08\u7AD9\u70B9\u672A\u66B4\u9732\u7B7E\u5230\u72B6\u6001\uFF0C\u8BB0\u4E3A\u4EBA\u5DE5\uFF09",
      httpStatus: outcome.status
    };
  });
}
async function manualPunch(ctx, site, note) {
  const today = dayKey(ctx.now());
  const state = await ctx.store.checkinState(site.id);
  const existing = state.days?.[today];
  if (isDone(existing?.status)) {
    return {
      ok: true,
      siteId: site.id,
      day: today,
      status: existing.status === "manual" ? "manual" : "ok",
      streak: state.streak,
      dryRun: false,
      idempotent: true,
      message: "\u4ECA\u65E5\u5DF2\u6253\u5361\uFF0C\u5E42\u7B49"
    };
  }
  const next = await record(ctx, site, today, "manual", "manual", note, false);
  ctx.logger.info("checkin.manual", `\u7AD9\u70B9 ${site.id} \u4EBA\u5DE5\u6253\u5361`, site.id);
  return {
    ok: true,
    siteId: site.id,
    day: today,
    status: "manual",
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
  if (status === "dry" && isDone(prev?.status)) {
    if (prev?.dryOk)
      return current;
    days[today] = { ...prev, dryOk: true };
    const verified = { ...current, days };
    await ctx.store.writeCheckinState(site.id, verified);
    return verified;
  }
  if (isDone(prev?.status) && !isDone(status))
    return current;
  const at = new Date(ctx.now()).toISOString();
  let streak = current.streak;
  let lastDay = current.lastDay;
  if (isDone(status)) {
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
    ...note ? { note: redact(note).slice(0, 500) } : {},
    ...status === "dry" ? { dryOk: true } : {}
  };
  const next = { lastDay, streak, days };
  await ctx.store.writeCheckinState(site.id, next);
  return next;
}
function isDone(status) {
  return status === "ok" || status === "manual";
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
    const targets = sites.filter((s) => s.checkinMode === "http_auto" && s.authStatus !== "needs_relogin");
    if (!targets.length)
      return { skipped: false, checked: 0, ok: 0, failed: 0 };
    const today = dayKey(ctx.now());
    const creds = await ctx.store.readCredentialBatch();
    try {
      for (const site of targets) {
        try {
          const state = await ctx.store.checkinState(site.id);
          const rec = state.days?.[today];
          if (isDone(rec?.status))
            continue;
          if (rec?.status === "fail") {
            ctx.logger.info("checkin.catchup", `\u7AD9\u70B9 ${site.id} \u4ECA\u65E5\u5DF2\u5931\u8D25\uFF0C\u81EA\u52A8\u8865\u7B7E\u4E0D\u91CD\u8BD5`, site.id);
            continue;
          }
          const cred = credentialOf2(creds[site.id]);
          if (!cred) {
            ctx.logger.warn("checkin.catchup", `\u7AD9\u70B9 ${site.id} \u65E0\u51ED\u636E\uFF0C\u8DF3\u8FC7`, site.id);
            continue;
          }
          checked++;
          const result = await httpCheckinWithCredential(ctx, site, cred, "auto");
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
      for (const entry of await ctx.store.list()) {
        if (entry.authStatus !== "needs_relogin")
          continue;
        const cred = creds[entry.id];
        if (!cred)
          continue;
        delete cred.mgmt;
        delete cred.apiKey;
      }
    }
    return { skipped: false, checked, ok, failed };
  } finally {
    await lock.release();
  }
}
function credentialOf2(entry) {
  if (!entry)
    return null;
  if (entry.mgmt?.accessToken || entry.mgmt?.bearerToken || entry.mgmt?.cookie) {
    return { kind: "mgmt", mgmt: entry.mgmt };
  }
  if (entry.apiKey)
    return { kind: "apiKey", key: entry.apiKey };
  return null;
}

// src/service/balance.ts
async function balanceFor(ctx, site, cred) {
  const current = await getBalance(ctx, site, cred);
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

// src/service/catalog.ts
import { readFile as readFile4 } from "fs/promises";
function catalogHeaders(proto, key) {
  if (proto === "anthropic") {
    return { "x-api-key": key, "anthropic-version": "2023-06-01", Accept: "application/json" };
  }
  if (proto === "gemini") {
    return { "x-goog-api-key": key, Accept: "application/json" };
  }
  return { Authorization: `Bearer ${key}`, Accept: "application/json" };
}
function modelsUrl(proto, baseUrl) {
  const base = baseUrl.replace(/\/+$/, "");
  if (proto === "gemini") {
    return base.endsWith("/v1beta") ? [`${base}/models`] : [`${base}/v1beta/models`];
  }
  return [`${base}/models`, `${base}/v1/models`];
}
async function fetchModels(ctx, site, key, opts = {}) {
  const urls = modelsUrl(site.proto, site.baseUrl);
  let lastDiag = "";
  let lastStatus = 0;
  const proxyUrl = await proxyForSite(ctx, site);
  for (const url of urls) {
    const outcome = await httpRequest(url, {
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.settings.checkinTimeoutMs,
      headers: catalogHeaders(site.proto, key),
      proxyUrl
    });
    lastStatus = outcome.status;
    const diag = diagnostic(outcome);
    if (outcome.ok && !diag) {
      const models = parseModels(parseJsonBody(outcome.body));
      const ok = models.length > 0;
      if (opts.record !== false) {
        await recordCatalog(ctx.paths.catalog, site.id, {
          ok,
          models,
          fetchedAt: new Date(ctx.now()).toISOString(),
          lastStatus: outcome.status,
          lastError: ok ? undefined : "\u6A21\u578B\u5217\u8868\u4E3A\u7A7A"
        });
      }
      if (ok)
        ctx.logger.info("catalog.models", `\u7AD9\u70B9 ${site.id} \u62C9\u53D6\u6A21\u578B ${models.length} \u4E2A`, site.id);
      return { ok, models, status: outcome.status, message: ok ? "\u6A21\u578B\u76EE\u5F55\u5DF2\u66F4\u65B0" : "\u6A21\u578B\u5217\u8868\u4E3A\u7A7A" };
    }
    lastDiag = diag ?? `HTTP ${outcome.status}`;
    if (outcome.status !== 404)
      break;
  }
  const message = lastDiag || `HTTP ${lastStatus}`;
  if (opts.record !== false) {
    await recordCatalog(ctx.paths.catalog, site.id, {
      ok: false,
      models: [],
      fetchedAt: new Date(ctx.now()).toISOString(),
      lastStatus,
      lastError: redact(message).slice(0, 300)
    });
  }
  return { ok: false, models: [], status: lastStatus, message: `\u6A21\u578B\u5217\u8868\u5931\u8D25\uFF1A${message}` };
}
async function getCatalog(ctx, siteId) {
  const file = await readCatalog(ctx.paths);
  return viewOf(file.sites[siteId]);
}
async function readCatalog(paths) {
  let raw;
  try {
    raw = await readFile4(paths.catalog, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT")
      throw err;
    const migrated = await migrateProbes(paths);
    if (migrated)
      return migrated;
    return { sites: {} };
  }
  if (!raw.trim())
    return { sites: {} };
  try {
    const parsed = JSON.parse(raw);
    return { sites: { ...parsed.sites ?? {} }, migratedFrom: parsed.migratedFrom };
  } catch {
    return { sites: {} };
  }
}
async function migrateProbes(paths) {
  let raw;
  try {
    raw = await readFile4(paths.legacyProbes, "utf8");
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const sites = {};
  for (const [id, entry] of Object.entries(parsed?.sites ?? {})) {
    const models = Array.isArray(entry?.models) ? entry.models.map((m) => String(m?.id ?? m?.name ?? m)).filter(Boolean).slice(0, 500) : [];
    const fetchedAt = typeof entry?.lastOkAt === "string" ? entry.lastOkAt : typeof entry?.fetchedAt === "string" ? entry.fetchedAt : new Date(0).toISOString();
    sites[id] = {
      ok: models.length > 0,
      models,
      fetchedAt,
      ...models.length ? {} : { lastError: "\u7531 probes.json \u8FC1\u79FB\uFF0C\u539F\u6587\u4EF6\u4E0D\u542B\u6A21\u578B\u5217\u8868" }
    };
  }
  const catalog = { sites, migratedFrom: "probes.json" };
  await writeJsonAtomic(paths.catalog, catalog);
  return catalog;
}
async function recordCatalog(path, siteId, entry) {
  await updateJson(path, { sites: {} }, (file) => ({
    ...file,
    sites: { ...file.sites, [siteId]: entry }
  }));
}
function catalogView(entry) {
  return {
    ok: !!entry?.ok,
    models: Array.isArray(entry?.models) ? entry.models : [],
    fetchedAt: entry?.fetchedAt ?? null,
    lastError: entry?.lastError,
    lastStatus: entry?.lastStatus
  };
}
function viewOf(entry) {
  return catalogView(entry);
}
function isRemoteEligible(site, opts) {
  if (site.deployTarget === "local_only")
    return false;
  if (!opts.hasApiKey)
    return false;
  if (site.authStatus === "apikey_invalid")
    return false;
  const catalog = opts.catalog;
  if (!catalog?.ok || !catalog.models?.length)
    return false;
  if (opts.balance) {
    if (!opts.balance.ok)
      return false;
    if (opts.balance.remainingUsd <= 0)
      return false;
  }
  return true;
}
function assertApiKeyFound(key, siteId) {
  if (!key)
    throw new ApiError(409, "api_key_missing", `\u7AD9\u70B9 ${siteId} \u6CA1\u6709 API Key\uFF1B\u8BF7\u5148\u767B\u5F55\u6216\u7C98\u8D34 cURL \u83B7\u53D6`);
  return key;
}
function parseModels(parsed) {
  if (!parsed || typeof parsed !== "object")
    return [];
  const obj = parsed;
  const arr = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  return arr.map((m) => String(m?.id ?? m?.name ?? "").replace(/^models\//, "")).filter(Boolean).slice(0, 500);
}

// src/service/magpie.ts
import { readFile as readFile5 } from "fs/promises";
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
      fixture = JSON.parse(await readFile5(path, "utf8"));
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
      body: JSON.stringify(body),
      proxyUrl: deps.settings.proxyUrl ?? ""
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
      headers: { "X-Welfare-Token": token },
      proxyUrl: deps.settings.proxyUrl ?? ""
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
  const Bun2 = globalThis.Bun;
  if (!Bun2?.spawn)
    throw new ApiError(500, "tunnel_unsupported", "\u5F53\u524D\u8FD0\u884C\u65F6\u4E0D\u80FD\u542F\u52A8 ssh \u8FDB\u7A0B");
  let proc;
  try {
    proc = Bun2.spawn({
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

// src/service/curl.ts
function isJwtShaped(token) {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p) && p.length > 0);
}
var WARNING = {
  unsupported: "\u65E0\u6CD5\u8BC6\u522B\u7684\u8F93\u5165\u683C\u5F0F\uFF1A\u8BF7\u7C98\u8D34 cURL \u6216 fetch(...) \u7247\u6BB5",
  noUrl: "\u672A\u627E\u5230\u7AD9\u70B9 URL\uFF08\u9700\u8981 http/https \u5730\u5740\uFF09",
  badUrl: "\u7AD9\u70B9 URL \u65E0\u6548\uFF0C\u5DF2\u5FFD\u7565",
  insecure: "\u7AD9\u70B9\u5FC5\u987B\u4F7F\u7528 https\uFF08\u4EC5\u672C\u673A\u56DE\u73AF\u5730\u5740\u5141\u8BB8 http \u8C03\u8BD5\uFF09",
  noCredentials: "\u672A\u53D1\u73B0 Cookie\u3001\u8BBF\u95EE\u4EE4\u724C\u6216 API Key",
  authMaybeMgmt: "Authorization \u53EF\u80FD\u662F\u7BA1\u7406\u4EE4\u724C",
  authOtherScheme: "Authorization \u4E0D\u662F Bearer \u4EE4\u724C\uFF0C\u5DF2\u5FFD\u7565",
  fetchUrlLiteral: "fetch \u7684 URL \u4E0D\u662F\u53EF\u89E3\u6790\u7684\u5B57\u7B26\u4E32\u5B57\u9762\u91CF",
  fetchUrlTemplate: "fetch URL \u5305\u542B\u6A21\u677F\u63D2\u503C\uFF0C\u65E0\u6CD5\u89E3\u6790",
  fetchHeaders: "\u65E0\u6CD5\u89E3\u6790 fetch \u7684 headers\uFF0C\u4EC5\u652F\u6301\u5BF9\u8C61\u3001\u6570\u7EC4\u6216 new Headers(...)",
  templateValue: "headers \u5305\u542B\u6A21\u677F\u63D2\u503C\uFF0C\u90E8\u5206\u503C\u53EF\u80FD\u65E0\u6CD5\u4F7F\u7528"
};
var KNOWN_BODY_KEYS = new Set([
  "cookie",
  "authorization",
  "x-api-key",
  "new-api-user",
  "x-user-id",
  "refresh_token",
  "refreshtoken",
  "auth_token"
]);
var BODY_KEY_ALIAS = {
  refresh_token: "refresh-token",
  refreshtoken: "refresh-token",
  auth_token: "auth-token"
};
function warn(d, message) {
  if (!d.warnings.includes(message))
    d.warnings.push(message);
}
function applyHeader(d, rawName, rawValue) {
  const name = rawName.trim().toLowerCase();
  const value = rawValue.trim();
  if (!name || name.startsWith(":"))
    return;
  if (name === "cookie") {
    if (value && !d.cookie)
      d.cookie = value;
    return;
  }
  if (name === "authorization") {
    const bearer = /^bearer\s+(.+)$/i.exec(value);
    if (bearer) {
      const token = bearer[1].trim();
      if (token) {
        if (!d.accessToken)
          d.accessToken = token;
        if (/^sk-/i.test(token))
          warn(d, WARNING.authMaybeMgmt);
      }
    } else if (value) {
      warn(d, WARNING.authOtherScheme);
    }
    return;
  }
  if (name === "refresh-token") {
    if (value && d.refreshToken === undefined)
      d.refreshToken = value;
    return;
  }
  if (name === "auth-token") {
    if (value && d.accessToken === undefined)
      d.accessToken = value;
    return;
  }
  if (name === "x-api-key") {
    if (value && d.apiKey === undefined)
      d.apiKey = value;
    return;
  }
  if (name === "new-api-user") {
    if (value && d.newApiUser === undefined)
      d.newApiUser = value;
    return;
  }
  if (name === "x-user-id") {
    if (value && d.xUserId === undefined)
      d.xUserId = value;
  }
}
function applyHeaderToken(d, raw) {
  const idx = raw.indexOf(":");
  if (idx <= 0)
    return;
  applyHeader(d, raw.slice(0, idx), raw.slice(idx + 1));
}
function setCookie(d, value) {
  if (value && !d.cookie)
    d.cookie = value;
}
function isWindowsCmd(text) {
  return /\^\r?\n/.test(text) || /\^"/.test(text);
}
function preprocessWindowsCmd(text) {
  return text.replace(/\^"/g, '"').replace(/\^[ \t]*\r?\n/g, " ").replace(/\r\n/g, `
`);
}
var ANSI_ESCAPES = {
  n: `
`,
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\x00",
  "\\": "\\",
  "'": "'",
  '"': '"'
};
function tokenizeShell(input, cmd) {
  const tokens = [];
  let cur = "";
  let has = false;
  let mode = "none";
  let i = 0;
  const push = () => {
    if (has) {
      tokens.push(cur);
      cur = "";
      has = false;
    }
  };
  while (i < input.length) {
    const ch = input[i];
    if (mode === "single") {
      if (ch === "'") {
        mode = "none";
        i++;
      } else {
        cur += ch;
        i++;
        has = true;
      }
      continue;
    }
    if (mode === "double" || mode === "ansi") {
      if (ch === "\\") {
        const next = input[i + 1];
        if (next === undefined) {
          i++;
          continue;
        }
        if (next === `
`) {
          i += 2;
          continue;
        }
        if (next === "\r") {
          i += input[i + 2] === `
` ? 3 : 2;
          continue;
        }
        if (mode === "double") {
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            cur += next;
            i += 2;
            has = true;
            continue;
          }
          cur += "\\";
          cur += next;
          i += 2;
          has = true;
          continue;
        }
        if (next in ANSI_ESCAPES) {
          cur += ANSI_ESCAPES[next];
          i += 2;
          has = true;
          continue;
        }
        if (next === "x") {
          const hex = input.slice(i + 2, i + 4);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            cur += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            has = true;
            continue;
          }
        }
        cur += next;
        i += 2;
        has = true;
        continue;
      }
      const closing = mode === "double" ? '"' : "'";
      if (ch === closing) {
        if (cmd && mode === "double" && input[i + 1] === '"') {
          cur += '"';
          i += 2;
          has = true;
          continue;
        }
        mode = "none";
        i++;
        continue;
      }
      cur += ch;
      i++;
      has = true;
      continue;
    }
    if (ch === "'") {
      mode = "single";
      i++;
      has = true;
      continue;
    }
    if (ch === '"') {
      mode = "double";
      i++;
      has = true;
      continue;
    }
    if (ch === "$" && input[i + 1] === "'") {
      mode = "ansi";
      i += 2;
      has = true;
      continue;
    }
    if (ch === "\\" && !cmd) {
      const next = input[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if (next === `
`) {
        i += 2;
        continue;
      }
      if (next === "\r") {
        i += input[i + 2] === `
` ? 3 : 2;
        continue;
      }
      cur += next;
      i += 2;
      has = true;
      continue;
    }
    if (cmd && ch === "^") {
      const next = input[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if (next === `
`) {
        i += 2;
        continue;
      }
      if (next === "\r") {
        i += input[i + 2] === `
` ? 3 : 2;
        continue;
      }
      cur += next;
      i += 2;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      i++;
      continue;
    }
    cur += ch;
    i++;
    has = true;
  }
  push();
  return tokens;
}
var VALUE_FLAGS = new Set([
  "-o",
  "--output",
  "-A",
  "--user-agent",
  "-e",
  "--referer",
  "-x",
  "--proxy",
  "--proxy-user",
  "-U",
  "-u",
  "--user",
  "-m",
  "--max-time",
  "--connect-timeout",
  "-T",
  "--upload-file",
  "-w",
  "--write-out",
  "-X",
  "--request",
  "-c",
  "--cookie-jar",
  "-E",
  "--cert",
  "--cert-type",
  "--key",
  "--key-type",
  "--pass",
  "--cacert",
  "--capath",
  "--resolve",
  "--connect-to",
  "--interface",
  "--local-port",
  "--retry",
  "--retry-delay",
  "--retry-max-time",
  "--limit-rate",
  "--max-filesize",
  "--http-version",
  "--dns-servers",
  "--tls-max",
  "--ciphers",
  "--engine",
  "--form",
  "-F",
  "--form-string",
  "--url-query",
  "--header-file",
  "--oauth2-bearer",
  "--proto",
  "--proto-redir"
]);
var DATA_FLAGS = new Set([
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--json",
  "--json-file"
]);
var DATA_FLAG_NAMES = [
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--json",
  "--json-file"
];
function scanBody(d, body) {
  const text = body.trim();
  if (!text)
    return;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      const objects = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of objects) {
        if (!item || typeof item !== "object" || Array.isArray(item))
          continue;
        for (const [key, value] of Object.entries(item)) {
          const lower = key.toLowerCase();
          if (!KNOWN_BODY_KEYS.has(lower))
            continue;
          if (typeof value === "string" || typeof value === "number") {
            applyHeader(d, BODY_KEY_ALIAS[lower] ?? key, String(value));
          }
        }
      }
      return;
    } catch {}
  }
  const re = /(?:^|[?&\s,;{])\s*["']?(cookie|authorization|x-api-key|new-api-user|x-user-id|refresh_token|refreshToken|auth_token)["']?\s*[:=]\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&,;}]+)/gi;
  for (const match of text.matchAll(re)) {
    let value = match[2];
    if (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    applyHeader(d, BODY_KEY_ALIAS[match[1].toLowerCase()] ?? match[1], value);
  }
}
function parseCurl(text) {
  const d = { warnings: [] };
  const cmd = isWindowsCmd(text);
  const tokens = tokenizeShell(cmd ? preprocessWindowsCmd(text) : text, cmd);
  let start = 0;
  const curlIndex = tokens.findIndex((t) => /^(?:.*[\\/])?curl(?:\.exe)?$/i.test(t));
  if (curlIndex >= 0)
    start = curlIndex + 1;
  for (let i = start;i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "-H" || token === "--header") {
      const value = tokens[++i];
      if (value !== undefined)
        applyHeaderToken(d, value);
      continue;
    }
    if (token.startsWith("--header=")) {
      applyHeaderToken(d, token.slice("--header=".length));
      continue;
    }
    if (!token.startsWith("--") && token.startsWith("-H") && token.length > 2) {
      applyHeaderToken(d, token.slice(2));
      continue;
    }
    if (token === "-b" || token === "--cookie") {
      setCookie(d, tokens[++i]);
      continue;
    }
    if (token.startsWith("--cookie=")) {
      setCookie(d, token.slice("--cookie=".length));
      continue;
    }
    if (!token.startsWith("--") && token.startsWith("-b") && token.length > 2) {
      setCookie(d, token.slice(2));
      continue;
    }
    if (token === "--url") {
      const value = tokens[++i];
      if (value && d.url === undefined)
        d.url = value;
      continue;
    }
    if (token.startsWith("--url=")) {
      if (d.url === undefined)
        d.url = token.slice("--url=".length);
      continue;
    }
    if (DATA_FLAGS.has(token)) {
      const value = tokens[++i];
      if (value)
        scanBody(d, value);
      continue;
    }
    let dataInline;
    for (const flag of DATA_FLAG_NAMES) {
      if (token.startsWith(flag + "=")) {
        dataInline = token.slice(flag.length + 1);
        break;
      }
    }
    if (dataInline !== undefined) {
      scanBody(d, dataInline);
      continue;
    }
    if (!token.startsWith("--") && token.startsWith("-d") && token.length > 2) {
      scanBody(d, token.slice(2));
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    if (d.url === undefined && /^https?:\/\//i.test(token))
      d.url = token;
  }
  return d;
}
var SIMPLE_ESCAPES = {
  n: `
`,
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\x00"
};
function readJsString(src, start) {
  const quote = src[start];
  if (quote !== '"' && quote !== "'" && quote !== "`")
    return null;
  let out = "";
  let interpolated = false;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      interpolated = true;
      const close = findMatching(src, i + 1, "{", "}");
      if (close === -1) {
        out += src.slice(i);
        return { value: out, end: src.length, interpolated };
      }
      out += src.slice(i, close + 1);
      i = close + 1;
      continue;
    }
    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) {
        i++;
        break;
      }
      if (next === `
`) {
        i += 2;
        continue;
      }
      if (next === "\r") {
        i += src[i + 2] === `
` ? 3 : 2;
        continue;
      }
      if (next === "x") {
        const hex = src.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          continue;
        }
      }
      if (next === "u") {
        if (src[i + 2] === "{") {
          const close = src.indexOf("}", i + 3);
          const hex = close === -1 ? "" : src.slice(i + 3, close);
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            out += String.fromCodePoint(parseInt(hex, 16));
            i = close + 1;
            continue;
          }
        } else {
          const hex = src.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 6;
            continue;
          }
        }
      }
      if (next in SIMPLE_ESCAPES) {
        out += SIMPLE_ESCAPES[next];
        i += 2;
        continue;
      }
      out += next;
      i += 2;
      continue;
    }
    if (ch === quote)
      return { value: out, end: i + 1, interpolated };
    out += ch;
    i++;
  }
  return { value: out, end: src.length, interpolated };
}
function skipSpaceAndComments(src, start) {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf(`
`, i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}
function findMatching(src, openIndex, openChar, closeChar) {
  let depth = 0;
  let i = openIndex;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = readJsString(src, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf(`
`, i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === openChar)
      depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0)
        return i;
    }
    i++;
  }
  return -1;
}
function findTopLevelComma(src) {
  let depth = 0;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = readJsString(src, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{")
      depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0)
        return -1;
      depth--;
    } else if (ch === "," && depth === 0)
      return i;
    i++;
  }
  return -1;
}
function findProperty(src, key) {
  const wanted = key.toLowerCase();
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = readJsString(src, i);
      if (!s) {
        i++;
        continue;
      }
      const after = skipSpaceAndComments(src, s.end);
      if (s.value.trim().toLowerCase() === wanted && src[after] === ":")
        return after + 1;
      i = s.end;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf(`
`, i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]))
        j++;
      const ident = src.slice(i, j);
      if (ident.toLowerCase() === wanted) {
        const after = skipSpaceAndComments(src, j);
        if (src[after] === ":")
          return after + 1;
      }
      i = j;
      continue;
    }
    i++;
  }
  return -1;
}
function skipToNextEntry(src, start) {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = readJsString(src, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(")
      depth++;
    else if (ch === "}" || ch === "]" || ch === ")") {
      if (depth === 0)
        return i;
      depth--;
    } else if (ch === "," && depth === 0)
      return i;
    i++;
  }
  return i;
}
function parseHeadersObject(src, start) {
  const pairs = [];
  let interpolated = false;
  let i = start + 1;
  while (i < src.length) {
    i = skipSpaceAndComments(src, i);
    if (i >= src.length)
      break;
    if (src[i] === "}")
      break;
    if (src[i] === ",") {
      i++;
      continue;
    }
    if (src.startsWith("...", i)) {
      i = skipToNextEntry(src, i + 3);
      if (src[i] === ",")
        i++;
      continue;
    }
    let key = "";
    if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
      const s = readJsString(src, i);
      if (!s)
        break;
      key = s.value;
      if (s.interpolated)
        interpolated = true;
      i = s.end;
    } else {
      const keyStart = i;
      while (i < src.length && !/[\s:,{}]/.test(src[i]))
        i++;
      key = src.slice(keyStart, i);
    }
    i = skipSpaceAndComments(src, i);
    if (src[i] !== ":") {
      i = skipToNextEntry(src, i);
      if (src[i] === ",")
        i++;
      continue;
    }
    i = skipSpaceAndComments(src, i + 1);
    let value = "";
    if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
      const s = readJsString(src, i);
      if (!s)
        break;
      i = s.end;
      const after = skipSpaceAndComments(src, i);
      if (s.interpolated || src[after] === "+") {
        interpolated = true;
        value = "";
      } else {
        value = s.value;
      }
    } else if (src[i] === "{" || src[i] === "[") {
      const closeChar = src[i] === "{" ? "}" : "]";
      const end = findMatching(src, i, src[i], closeChar);
      i = end === -1 ? src.length : end + 1;
      value = "";
      interpolated = true;
    } else {
      const valueStart = i;
      while (i < src.length && !/[,}]/.test(src[i]))
        i++;
      const raw = src.slice(valueStart, i).trim();
      value = /^-?\d+$/.test(raw) ? raw : "";
      if (!value)
        interpolated = true;
    }
    if (key && value)
      pairs.push([key, value]);
    i = skipSpaceAndComments(src, i);
    if (src[i] === ",") {
      i++;
      continue;
    }
    if (src[i] === "}")
      break;
    i = skipToNextEntry(src, i);
    if (src[i] === ",")
      i++;
  }
  return { pairs, interpolated };
}
function parseHeadersArray(src, start) {
  const pairs = [];
  let interpolated = false;
  let i = start + 1;
  while (i < src.length) {
    i = skipSpaceAndComments(src, i);
    if (i >= src.length)
      break;
    if (src[i] === "]")
      break;
    if (src[i] === ",") {
      i++;
      continue;
    }
    if (src[i] === "[") {
      const tupleStart = i;
      let j = skipSpaceAndComments(src, i + 1);
      const name = readJsString(src, j);
      if (name) {
        j = skipSpaceAndComments(src, name.end);
        if (src[j] === ",") {
          j = skipSpaceAndComments(src, j + 1);
          const value = readJsString(src, j);
          if (value) {
            if (name.interpolated || value.interpolated)
              interpolated = true;
            else if (name.value && value.value)
              pairs.push([name.value, value.value]);
          }
        }
      }
      const end = findMatching(src, tupleStart, "[", "]");
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    if (src[i] === "{") {
      const obj = parseHeadersObject(src, i);
      if (obj.interpolated)
        interpolated = true;
      const name = obj.pairs.find(([k]) => k.toLowerCase() === "name");
      const value = obj.pairs.find(([k]) => k.toLowerCase() === "value");
      if (name && value)
        pairs.push([name[1], value[1]]);
      const end = findMatching(src, i, "{", "}");
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    i = skipToNextEntry(src, i);
    if (src[i] === ",")
      i++;
  }
  return { pairs, interpolated };
}
function parseHeadersValue(src, position) {
  const i = skipSpaceAndComments(src, position);
  const wrapped = /^(?:new\s+)?Headers\s*\(/i.exec(src.slice(i));
  if (wrapped) {
    const openIndex = i + wrapped[0].length - 1;
    const closeIndex = findMatching(src, openIndex, "(", ")");
    if (closeIndex === -1)
      return null;
    return parseHeadersValue(src, openIndex + 1);
  }
  if (src[i] === "{")
    return parseHeadersObject(src, i);
  if (src[i] === "[")
    return parseHeadersArray(src, i);
  return null;
}
function parseFetch(text) {
  const d = { warnings: [] };
  let src = text;
  if (/fetch\s*\(\s*\\["'`]/.test(src)) {
    src = src.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\`/g, "`");
  }
  const call = /fetch\s*\(/i.exec(src);
  if (!call) {
    warn(d, WARNING.unsupported);
    return d;
  }
  const openIndex = call.index + call[0].length - 1;
  const closeIndex = findMatching(src, openIndex, "(", ")");
  const args = src.slice(openIndex + 1, closeIndex === -1 ? src.length : closeIndex);
  let i = skipSpaceAndComments(args, 0);
  let url = readJsString(args, i);
  if (!url) {
    const request = /^new\s+Request\s*\(\s*/i.exec(args.slice(i));
    if (request) {
      url = readJsString(args, i + request[0].length);
    }
  }
  if (url) {
    d.url = url.value;
    if (url.interpolated)
      warn(d, WARNING.fetchUrlTemplate);
  } else {
    warn(d, WARNING.fetchUrlLiteral);
  }
  let rest = "";
  if (url) {
    const after = skipSpaceAndComments(args, url.end);
    if (args[after] === ",")
      rest = args.slice(after + 1);
  } else {
    const comma = findTopLevelComma(args);
    if (comma >= 0)
      rest = args.slice(comma + 1);
  }
  if (rest) {
    const headersAt = findProperty(rest, "headers");
    if (headersAt >= 0) {
      const headers = parseHeadersValue(rest, headersAt);
      if (!headers) {
        warn(d, WARNING.fetchHeaders);
      } else {
        for (const [name, value] of headers.pairs)
          applyHeader(d, name, value);
        if (headers.interpolated)
          warn(d, WARNING.templateValue);
      }
    }
  }
  return d;
}
function resolveOrigin(d) {
  if (!d.url) {
    warn(d, WARNING.noUrl);
    return;
  }
  let url;
  try {
    url = new URL(d.url.trim());
  } catch {
    warn(d, WARNING.badUrl);
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    warn(d, WARNING.badUrl);
    return;
  }
  if (url.username || url.password || !url.hostname) {
    warn(d, WARNING.badUrl);
    return;
  }
  const { origin, issue } = normalizeOrigin(url.origin);
  if (!origin) {
    if (issue && issue.includes("https"))
      warn(d, WARNING.insecure);
    else
      warn(d, WARNING.badUrl);
    return;
  }
  return origin;
}
function parseCurlOrFetch(text) {
  const input = typeof text === "string" ? text : "";
  if (!input.trim())
    return { warnings: [WARNING.unsupported] };
  const trimmed = input.trimStart();
  const startsFetch = /^(?:await\s+)?fetch\s*\(/i.test(trimmed);
  const hasFetch = /\bfetch\s*\(/i.test(input);
  const hasCurl = /(?:^|[\s;])curl(?:\.exe)?(?:\s|$)/i.test(input);
  let draft;
  if (startsFetch)
    draft = parseFetch(input);
  else if (hasCurl)
    draft = parseCurl(input);
  else if (hasFetch)
    draft = parseFetch(input);
  else
    return { warnings: [WARNING.unsupported] };
  const origin = resolveOrigin(draft);
  const userId = draft.newApiUser ?? draft.xUserId;
  if (!draft.cookie && !draft.accessToken && !draft.apiKey) {
    warn(draft, WARNING.noCredentials);
  }
  const result = { warnings: draft.warnings };
  if (origin)
    result.origin = origin;
  if (draft.accessToken)
    result.accessToken = draft.accessToken;
  if (draft.refreshToken)
    result.refreshToken = draft.refreshToken;
  if (draft.cookie)
    result.cookie = draft.cookie;
  if (userId)
    result.userId = userId;
  if (draft.apiKey)
    result.apiKey = draft.apiKey;
  const hint = draft.accessToken && isJwtShaped(draft.accessToken) ? "xingchiapi" : undefined;
  if (hint)
    result.adapterHint = hint;
  return result;
}

// src/service/discover.ts
import { lookup as dnsLookup } from "dns/promises";
var DEFAULT_QUOTA_PER_USD2 = 500000;
var DEFAULT_CHECKIN_PAGE = "/console/personal";
var DEFAULT_CHECKIN_PATHS = {
  "new-api": "/api/user/sign_in",
  xingchiapi: "/api/v1/user/checkin",
  "one-api": "/api/user/sign_in",
  veloera: "/api/user/sign_in",
  sub2api: "/api/user/checkin",
  custom: "/api/user/sign_in"
};
var FALLBACK_CHECKIN_PATH = "/api/user/sign_in";
function adapterDefaultCheckinPath(siteType) {
  try {
    return adapterFor(siteType).defaultCheckinPath;
  } catch {
    return;
  }
}
var MAX_NAME_LENGTH = 80;
var MAX_PAGE_LENGTH = 200;
var MAX_BODY_BYTES = 1048576;
var DISCOVERY_BUDGET = 2;
async function discoverSite(ctx, rawOrigin) {
  const origin = validateOrigin(rawOrigin);
  await assertPublicResolution(origin, ctx.resolveHost ?? defaultResolve);
  const base = defaultDiscovery(origin);
  const warnings = base.warnings;
  const snapshot = { origin, status: "unreachable", httpStatus: 0, data: null, setup: null };
  const outcome = await httpRequest(`${origin}/api/status`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings?.checkinTimeoutMs ?? 15000,
    maxBodyBytes: MAX_BODY_BYTES,
    headers: { Accept: "application/json" },
    proxyUrl: ctx.proxyUrl ?? ""
  }).catch((err) => ({
    status: 0,
    ok: false,
    body: "",
    headers: {},
    redirected: false,
    timedOut: false,
    error: String(err?.message ?? err)
  }));
  snapshot.httpStatus = outcome.status;
  if (!outcome.ok) {
    if (outcome.status === 404) {
      snapshot.status = "missing";
      if (DISCOVERY_BUDGET >= 2)
        snapshot.setup = await probeSetupStatus(ctx, origin);
    } else if (outcome.redirected) {
      snapshot.status = "redirected";
    } else if (outcome.status !== 0) {
      snapshot.status = "unparseable";
    }
    const detected = detect(snapshot);
    if (detected === "xingchiapi") {
      warnings.push(`${origin}/api/status \u4E0D\u5B58\u5728\uFF0C\u5DF2\u6309 /setup/status \u8BC6\u522B\u4E3A xingchiapi`);
      return knownAdapterDiscovery(origin, detected, warnings);
    }
    if (detected !== "custom") {
      warnings.push(`${origin}/api/status \u672A\u63D0\u4F9B\u53EF\u8BC6\u522B\u6570\u636E\uFF0C\u5DF2\u6309\u5DF2\u786E\u8BA4\u7684\u4E3B\u673A\u540D\u8BC6\u522B\u4E3A ${detected}`);
      return knownAdapterDiscovery(origin, detected, warnings);
    }
    if (outcome.status === 0) {
      warnings.push(outcome.timedOut ? `\u8BBF\u95EE ${origin}/api/status \u8D85\u65F6\uFF0C\u5DF2\u6309 custom \u5904\u7406` : `\u65E0\u6CD5\u8BBF\u95EE ${origin}/api/status\uFF0C\u5DF2\u6309 custom \u5904\u7406`);
    } else if (outcome.redirected) {
      warnings.push(`${origin}/api/status \u8FD4\u56DE ${outcome.status} \u91CD\u5B9A\u5411\uFF08\u672A\u8DDF\u968F\uFF09\uFF0C\u5DF2\u6309 custom \u5904\u7406`);
    } else {
      warnings.push(`${origin}/api/status \u8FD4\u56DE HTTP ${outcome.status}\uFF0C\u5DF2\u6309 custom \u5904\u7406`);
    }
    return base;
  }
  const data = extractStatusData(parseJsonBody(outcome.body));
  if (!data) {
    snapshot.status = "unparseable";
    const detected = detect(snapshot);
    if (detected !== "custom") {
      warnings.push(`${origin}/api/status \u672A\u8FD4\u56DE\u53EF\u8BC6\u522B\u7684 JSON\uFF0C\u5DF2\u6309\u5DF2\u786E\u8BA4\u7684\u4E3B\u673A\u540D\u8BC6\u522B\u4E3A ${detected}`);
      return knownAdapterDiscovery(origin, detected, warnings);
    }
    warnings.push(`${origin}/api/status \u672A\u8FD4\u56DE\u53EF\u8BC6\u522B\u7684 JSON\uFF08\u53EF\u80FD\u662F HTML \u6216\u767B\u5F55\u9875\uFF09\uFF0C\u5DF2\u6309 custom \u5904\u7406`);
    return base;
  }
  snapshot.status = "ok";
  snapshot.data = data;
  const siteType = detect(snapshot);
  if (siteType === "custom") {
    warnings.push("\u672A\u80FD\u4ECE /api/status \u8BC6\u522B\u7AD9\u70B9\u7C7B\u578B\uFF0C\u5DF2\u6309 custom \u5904\u7406");
  }
  const turnstile = data.turnstile_check === true;
  const rawMode = detectCheckinMode(data.checkin_enabled, turnstile);
  const checkinMode = rawMode === "http_auto" && !isCheckinVerified(adapterFor(siteType)) ? "manual_link" : rawMode;
  const adapterQuotaPerUsd = adapterFor(siteType).defaultQuotaPerUsd ?? DEFAULT_QUOTA_PER_USD2;
  const discovery = {
    origin,
    name: cleanName2(data.system_name) || cleanName2(data.site_name) || cleanName2(data.name) || safeHost(origin),
    siteType,
    proto: detectProto(data),
    quotaPerUsd: positiveNumber(data.quota_per_unit) ?? positiveNumber(data.quota_per_usd) ?? adapterQuotaPerUsd,
    checkinMode,
    checkinPath: adapterDefaultCheckinPath(siteType) ?? DEFAULT_CHECKIN_PATHS[siteType] ?? FALLBACK_CHECKIN_PATH,
    checkinPage: siteType === "xingchiapi" ? "/dashboard" : sanitizeCheckinPage(data.checkin_page),
    loginMethods: detectLoginMethods(data),
    turnstile,
    warnings
  };
  return discovery;
}
function knownAdapterDiscovery(origin, siteType, warnings) {
  const adapter = adapterFor(siteType);
  return {
    ...defaultDiscovery(origin),
    siteType,
    quotaPerUsd: adapter.defaultQuotaPerUsd ?? DEFAULT_QUOTA_PER_USD2,
    checkinMode: isCheckinVerified(adapter) ? "http_auto" : "manual_link",
    checkinPath: adapterDefaultCheckinPath(siteType) ?? DEFAULT_CHECKIN_PATHS[siteType] ?? FALLBACK_CHECKIN_PATH,
    checkinPage: siteType === "xingchiapi" ? "/dashboard" : DEFAULT_CHECKIN_PAGE,
    warnings
  };
}
function validateOrigin(rawOrigin) {
  const raw = String(rawOrigin ?? "").trim();
  const parsed = parseHttpUrl(raw, { requireHttps: true, allowPrivate: false });
  if (parsed.url)
    return parsed.url.origin;
  const permissive = parseHttpUrl(raw, { requireHttps: true, allowPrivate: true });
  if (permissive.url && isPrivateHost(permissive.url.hostname)) {
    throw new ApiError(400, "discover_private_host", "\u7AD9\u70B9\u4E3B\u673A\u4E3A\u56DE\u73AF\u3001\u79C1\u7F51\u6216\u94FE\u8DEF\u672C\u5730\u5730\u5740\uFF0C\u5DF2\u62D2\u7EDD");
  }
  throw new ApiError(400, "discover_invalid_url", parsed.issue ?? "\u7AD9\u70B9 URL \u4E0D\u5408\u6CD5");
}
async function defaultResolve(hostname) {
  const rows = await dnsLookup(hostname, { all: true });
  return rows.map((row) => ({ address: row.address, family: row.family }));
}
async function assertPublicResolution(origin, resolveHost) {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  let rows;
  try {
    rows = await resolveHost(host);
  } catch {
    throw new ApiError(400, "discover_invalid_url", "\u65E0\u6CD5\u89E3\u6790\u7AD9\u70B9\u4E3B\u673A\uFF0C\u5DF2\u62D2\u7EDD");
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new ApiError(400, "discover_invalid_url", "\u7AD9\u70B9\u4E3B\u673A\u6CA1\u6709\u53EF\u7528\u5730\u5740\uFF0C\u5DF2\u62D2\u7EDD");
  }
  if (rows.some((row) => isPrivateAddress(String(row.address)))) {
    throw new ApiError(400, "discover_private_host", "\u7AD9\u70B9\u4E3B\u673A\u89E3\u6790\u5230\u56DE\u73AF\u3001\u79C1\u7F51\u6216\u94FE\u8DEF\u672C\u5730\u5730\u5740\uFF0C\u5DF2\u62D2\u7EDD");
  }
}
async function probeSetupStatus(ctx, origin) {
  const outcome = await httpRequest(`${origin}/setup/status`, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.settings?.checkinTimeoutMs ?? 15000,
    maxBodyBytes: MAX_BODY_BYTES,
    headers: { Accept: "application/json" },
    proxyUrl: ctx.proxyUrl ?? ""
  }).catch(() => null);
  if (!outcome || !outcome.ok)
    return null;
  const data = extractStatusData(parseJsonBody(outcome.body));
  if (!data)
    return null;
  return data.needs_setup !== undefined && data.step !== undefined ? data : null;
}
function defaultDiscovery(origin) {
  return {
    origin,
    name: safeHost(origin),
    siteType: "custom",
    proto: "openai",
    quotaPerUsd: DEFAULT_QUOTA_PER_USD2,
    checkinMode: "manual_link",
    checkinPath: DEFAULT_CHECKIN_PATHS.custom,
    checkinPage: DEFAULT_CHECKIN_PAGE,
    loginMethods: ["password"],
    turnstile: false,
    warnings: []
  };
}
function extractStatusData(parsed) {
  if (!isPlainObject(parsed))
    return null;
  if (isPlainObject(parsed.data))
    return parsed.data;
  return parsed;
}
function detect(snapshot) {
  const adapters = registryAdapters();
  const data = snapshot.data ?? {};
  for (const adapter of adapters) {
    if ((adapter.id === "new-api-session" || adapter.id === "toter") && adapter.match?.(snapshot))
      return adapter.id;
  }
  const explicit = lowerString(data.site_type ?? data.siteType ?? data.system_type ?? data.backend_type);
  if (explicit) {
    for (const adapter of adapters) {
      if (adapter.explicitIds?.includes(explicit))
        return adapter.id;
    }
  }
  for (const adapter of adapters) {
    if (adapter.match?.(snapshot))
      return adapter.id;
  }
  return "custom";
}
function detectProto(data) {
  const hasMarker = (needles) => Object.keys(data).some((key) => {
    const k = key.toLowerCase();
    if (!needles.some((n) => k.includes(n)))
      return false;
    const v = data[key];
    return v === true || v === 1 || v === "true" || typeof v === "string" && v.trim() !== "";
  });
  if (hasMarker(["anthropic", "claude"]))
    return "anthropic";
  if (hasMarker(["gemini"]))
    return "gemini";
  return "openai";
}
function detectCheckinMode(checkinEnabled, turnstile) {
  if (checkinEnabled === false)
    return "none";
  if (turnstile)
    return "browser_assist";
  return "http_auto";
}
function detectLoginMethods(data) {
  const methods = [];
  const push = (method) => {
    if (!methods.includes(method))
      methods.push(method);
  };
  const on = (v) => v === true || v === 1 || v === "true" || v === "1";
  const passwordDisabled = data.password_login === false || data.disable_password_login === true;
  if (!passwordDisabled)
    push("password");
  if (on(data.github_oauth) || on(data.github_login))
    push("github");
  if (on(data.linuxdo_oauth) || on(data.linuxdo_login))
    push("linuxdo");
  if (on(data.telegram_oauth) || on(data.telegram_login))
    push("telegram");
  if (on(data.wechat_oauth) || on(data.wechat_login))
    push("wechat");
  if (on(data.email_oauth) || on(data.email_login) || on(data.email_verification))
    push("email");
  if (on(data.oidc_oauth) || on(data.oidc_enabled) || on(data.oidc))
    push("oidc");
  if (Array.isArray(data.login_methods)) {
    for (const raw of data.login_methods) {
      if (typeof raw !== "string")
        continue;
      const method = raw.trim().toLowerCase();
      if (/^[a-z][a-z0-9_-]{0,31}$/.test(method))
        push(method);
    }
  }
  return methods;
}
function sanitizeCheckinPage(raw) {
  if (typeof raw !== "string")
    return DEFAULT_CHECKIN_PAGE;
  const page = raw.trim();
  if (!page.startsWith("/") || page.startsWith("//"))
    return DEFAULT_CHECKIN_PAGE;
  if (page.length > MAX_PAGE_LENGTH)
    return DEFAULT_CHECKIN_PAGE;
  if (/[\u0000-\u001f\u007f\s]/.test(page))
    return DEFAULT_CHECKIN_PAGE;
  if (page.includes("\\"))
    return DEFAULT_CHECKIN_PAGE;
  return page;
}
function cleanName2(raw) {
  if (typeof raw !== "string")
    return "";
  return raw.replace(/[\u0000-\u001f\u007f\u200b-\u200d\ufeff]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH).trim();
}
function positiveNumber(raw) {
  if (typeof raw !== "number" && typeof raw !== "string")
    return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function lowerString(raw) {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}
function safeHost(origin) {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

// src/service/session-store.ts
import { createHash, randomBytes } from "crypto";
var EMPTY_FILE = { version: 1, sessions: {} };
var HASH_RE = /^[0-9a-f]{64}$/;
function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

class SessionStore {
  sessions = new Map;
  path;
  opts;
  constructor(path, opts) {
    this.path = path;
    this.opts = opts;
  }
  get now() {
    return (this.opts.now ?? Date.now)();
  }
  get max() {
    return this.opts.max ?? 128;
  }
  get size() {
    return this.sessions.size;
  }
  async load() {
    const data = await readJson(this.path, EMPTY_FILE);
    const at = this.now;
    const raw = data && typeof data === "object" && data.sessions && typeof data.sessions === "object" ? data.sessions : {};
    const next = new Map;
    for (const [hash, expiresAt] of Object.entries(raw)) {
      if (HASH_RE.test(hash) && typeof expiresAt === "number" && expiresAt > at) {
        next.set(hash, expiresAt);
      }
    }
    this.sessions = next;
  }
  async issue() {
    const at = this.now;
    const token = randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const expiresAt = at + this.opts.ttlMs;
    await withFileLock(this.path, async () => {
      this.sessions.set(hash, expiresAt);
      this.prune(at);
      await this.persist();
    });
    return { token, expiresAt };
  }
  verify(token) {
    if (!token)
      return { ok: false, reason: "missing_token" };
    const hash = hashToken(token);
    const expiresAt = this.sessions.get(hash);
    if (expiresAt === undefined)
      return { ok: false, reason: "unknown_token" };
    if (expiresAt <= this.now) {
      this.sessions.delete(hash);
      return { ok: false, reason: "expired_token" };
    }
    return { ok: true };
  }
  prune(at) {
    for (const [hash, expiresAt] of this.sessions) {
      if (expiresAt <= at)
        this.sessions.delete(hash);
    }
    while (this.sessions.size > this.max) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined)
        break;
      this.sessions.delete(oldest);
    }
  }
  async persist() {
    const sessions = {};
    for (const [hash, expiresAt] of this.sessions)
      sessions[hash] = expiresAt;
    await writeJsonAtomic(this.path, { version: 1, sessions });
  }
}

// src/service/capture-hints.ts
function captureHintsFor(site) {
  const hints = adapterFor(site.siteType).captureHints?.(site) ?? { storage: [], cookies: [] };
  return { origin: site.origin, storage: hints.storage, cookies: hints.cookies };
}
function genericCaptureHints(origin) {
  return {
    origin,
    storage: [
      { area: "local", path: "user.id", as: "userId" },
      { area: "local", path: "auth_token", as: "bearer" },
      { area: "local", path: "refresh_token", as: "refresh" },
      { area: "local", path: "refreshToken", as: "refresh" },
      { area: "local", path: "userId", as: "userId" }
    ],
    cookies: []
  };
}

// src/service/draft-store.ts
class DraftStore {
  deps;
  constructor(deps) {
    this.deps = deps;
  }
  async read() {
    const file = await readJson(this.deps.paths.drafts, { drafts: [] });
    const raw = Array.isArray(file.drafts) ? file.drafts : [];
    return raw.filter((d) => d && typeof d === "object" && typeof d.id === "string");
  }
  async list() {
    return this.read();
  }
  async get(id) {
    return (await this.read()).find((d) => d.id === id) ?? null;
  }
  async put(input) {
    const draft = {
      id: input.id,
      origin: input.origin,
      name: input.name,
      siteType: input.siteType,
      createdAt: input.createdAt,
      fields: input.fields
    };
    const drafts = (await this.read()).filter((d) => d.id !== draft.id);
    drafts.push(draft);
    await writeJsonAtomic(this.deps.paths.drafts, { drafts });
    await this.deps.vault.update((data) => {
      data.drafts = { ...data.drafts ?? {}, [draft.id]: input.credential };
      return data;
    });
    return draft;
  }
  async credential(id) {
    return this.deps.vault.with((data) => data.drafts?.[id] ?? {});
  }
  async remove(id) {
    const drafts = await this.read();
    const next = drafts.filter((d) => d.id !== id);
    if (next.length === drafts.length)
      return false;
    await writeJsonAtomic(this.deps.paths.drafts, { drafts: next });
    await this.deps.vault.update((data) => {
      if (data.drafts)
        delete data.drafts[id];
      return data;
    });
    return true;
  }
}

// src/service/extension.ts
import { createHash as createHash2, randomBytes as randomBytes2, randomInt, timingSafeEqual } from "crypto";

// src/shared/json-path.ts
function readPath(root, path) {
  const tokens = tokenize(path);
  if (!tokens.length)
    return;
  return evaluate(root, tokens, 0);
}
function tokenize(path) {
  const tokens = [];
  const s = String(path ?? "");
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ".") {
      i += 1;
      continue;
    }
    if (ch === "[") {
      const end = s.indexOf("]", i);
      if (end === -1)
        return [];
      const inner = s.slice(i + 1, end).trim();
      if (inner === "*")
        tokens.push("*");
      else if (/^\d+$/.test(inner))
        tokens.push(Number(inner));
      else if (inner)
        tokens.push(inner);
      i = end + 1;
      continue;
    }
    let j = i;
    while (j < s.length && s[j] !== "." && s[j] !== "[")
      j += 1;
    const name = s.slice(i, j);
    if (name)
      tokens.push(name);
    i = j;
  }
  return tokens;
}
function evaluate(node, tokens, idx) {
  if (idx >= tokens.length)
    return node;
  let cur = node;
  if (typeof cur === "string") {
    const parsed = tryJson(cur);
    if (parsed === undefined)
      return;
    cur = parsed;
  }
  const token = tokens[idx];
  if (token === "*") {
    if (!Array.isArray(cur))
      return;
    for (const item of cur) {
      const found = evaluate(item, tokens, idx + 1);
      if (!isEmpty(found))
        return found;
    }
    return;
  }
  if (cur === null || typeof cur !== "object")
    return;
  if (typeof token === "number") {
    if (!Array.isArray(cur))
      return;
    return evaluate(cur[token], tokens, idx + 1);
  }
  return evaluate(cur[token], tokens, idx + 1);
}
function isEmpty(value) {
  return value === undefined || value === null || value === "";
}
function tryJson(value) {
  const text = value.trim();
  if (!text || text[0] !== "{" && text[0] !== "[")
    return;
  try {
    return JSON.parse(text);
  } catch {
    return;
  }
}

// src/service/extension.ts
var PAIR_CODE_TTL_MS = 5 * 60000;
var MAX_EXTENSION_TOKENS = 8;
function hashToken2(token) {
  return createHash2("sha256").update(token).digest("hex");
}
function sameHash(a, b) {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length !== right.length || left.length === 0)
    return false;
  return timingSafeEqual(left, right);
}
function newPairingCode(now) {
  return { code: String(randomInt(0, 1e6)).padStart(6, "0"), expiresAt: now + PAIR_CODE_TTL_MS };
}
async function issueExtensionToken(vault, origin, nowIso) {
  const token = randomBytes2(32).toString("base64url");
  const record = { hash: hashToken2(token), origin, createdAt: nowIso };
  await vault.update((data) => {
    const list = [...data.extensionTokens ?? []];
    const kept = list.filter((entry) => entry.origin !== origin);
    kept.push(record);
    data.extensionTokens = kept.slice(-MAX_EXTENSION_TOKENS);
    return data;
  });
  return token;
}
async function verifyExtensionToken(vault, supplied, origin) {
  if (!supplied)
    return { ok: false, reason: "missing" };
  const wanted = hashToken2(supplied);
  const found = await vault.with((data) => {
    for (const entry of data.extensionTokens ?? []) {
      if (sameHash(entry.hash, wanted))
        return { entry, matched: true };
    }
    return { entry: null, matched: false };
  });
  if (!found.matched || !found.entry)
    return { ok: false, reason: "unknown" };
  if (origin && found.entry.origin !== origin)
    return { ok: false, reason: "origin" };
  return { ok: true };
}
async function touchExtensionToken(vault, supplied, nowIso) {
  const wanted = hashToken2(supplied);
  await vault.update((data) => {
    for (const entry of data.extensionTokens ?? []) {
      if (sameHash(entry.hash, wanted))
        entry.lastUsedAt = nowIso;
    }
    return data;
  });
}
async function revokeExtensionTokens(vault) {
  let removed = 0;
  await vault.update((data) => {
    removed = data.extensionTokens?.length ?? 0;
    delete data.extensionTokens;
    return data;
  });
  return removed;
}
async function extensionTokenCount(vault) {
  return vault.with((data) => data.extensionTokens?.length ?? 0);
}
var MAX_COOKIES = 100;
var MAX_COOKIE_LEN = 4096;
var MAX_VALUE_LEN = 8192;
function asString(value, limit = MAX_VALUE_LEN) {
  return typeof value === "string" && value.length <= limit ? value : "";
}
function cookieDomainMatches(host, domain) {
  if (!domain)
    return true;
  const d = domain.replace(/^\./, "").toLowerCase();
  return host === d || host.endsWith(`.${d}`);
}
function normalizeCapture(raw) {
  const body = raw && typeof raw === "object" ? raw : {};
  const origin = asString(body.origin, 2048);
  const cookies = [];
  if (Array.isArray(body.cookies)) {
    for (const item of body.cookies.slice(0, MAX_COOKIES)) {
      if (!item || typeof item !== "object")
        continue;
      const entry = item;
      const name = asString(entry.name, 256);
      const value = asString(entry.value, MAX_COOKIE_LEN);
      if (!name || !value)
        continue;
      cookies.push({
        name,
        value,
        ...asString(entry.domain, 256) ? { domain: asString(entry.domain, 256) } : {},
        ...asString(entry.path, 256) ? { path: asString(entry.path, 256) } : {}
      });
    }
  }
  const localStorage = {};
  if (body.localStorage && typeof body.localStorage === "object") {
    for (const [key, value] of Object.entries(body.localStorage)) {
      if (typeof value !== "string" || !key || value.length > MAX_VALUE_LEN)
        continue;
      localStorage[key] = value;
    }
  }
  const sessionStorage = {};
  if (body.sessionStorage && typeof body.sessionStorage === "object") {
    for (const [key, value] of Object.entries(body.sessionStorage)) {
      if (typeof value !== "string" || !key || value.length > MAX_VALUE_LEN)
        continue;
      sessionStorage[key] = value;
    }
  }
  return { origin, cookies, localStorage, sessionStorage };
}
function cookieHeaderFor(site, cookies) {
  let host = "";
  try {
    host = new URL(site.origin).hostname.toLowerCase();
  } catch {
    return "";
  }
  const pairs = [];
  const seen = new Set;
  for (const cookie of cookies) {
    if (!cookieDomainMatches(host, cookie.domain ?? ""))
      continue;
    if (seen.has(cookie.name))
      continue;
    seen.add(cookie.name);
    pairs.push(`${cookie.name}=${cookie.value}`);
  }
  return pairs.join("; ");
}
var CANONICAL_KEYS = {
  bearer: ["auth_token"],
  refresh: ["refresh_token", "refreshToken"],
  userId: ["userId", "user_id", "new_api_user"]
};
function slotOf(as) {
  return as === "bearer" || as === "refresh" || as === "userId" ? as : null;
}
function readRule(scope, rule, slot) {
  const viaPath = readPath(scope.map, rule.path);
  if (typeof viaPath === "string" && viaPath.trim())
    return { value: viaPath.trim(), path: rule.path };
  if (typeof viaPath === "number")
    return { value: String(viaPath), path: rule.path };
  for (const key of CANONICAL_KEYS[slot]) {
    const value = scope.map[key]?.trim();
    if (value)
      return { value, path: rule.path };
  }
  return { value: "", path: rule.path };
}
function localStorageCredential(localStorage, sessionStorage = {}, rules) {
  const scopes = [
    { area: "local", map: localStorage },
    { area: "session", map: sessionStorage }
  ];
  const out = { sources: {} };
  const set = (slot, value, path, area) => {
    if (slot === "bearer") {
      if (!value || value.split(".").length !== 3)
        return;
      out.bearerToken = value;
    } else if (slot === "refresh") {
      out.refreshToken = value;
    } else {
      out.userId = value;
    }
    out.sources[slot] = { area, path };
  };
  for (const slot of ["bearer", "refresh", "userId"]) {
    const slotRules = (rules ?? []).filter((r) => slotOf(r.as) === slot);
    done:
      for (const scope of scopes) {
        for (const rule of slotRules.filter((r) => r.area === scope.area)) {
          const { value, path } = readRule(scope, rule, slot);
          if (value) {
            set(slot, value, path, scope.area);
            break done;
          }
        }
      }
    if (out.sources[slot])
      continue;
    legacy:
      for (const scope of scopes) {
        for (const key of CANONICAL_KEYS[slot]) {
          const value = scope.map[key]?.trim();
          if (value) {
            set(slot, value, key, scope.area);
            break legacy;
          }
        }
      }
  }
  return out;
}
function assertExtensionOrigin(origin) {
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin.trim());
  if (!match)
    throw new ApiError(400, "extension_origin_invalid", "\u6269\u5C55 Origin \u5FC5\u987B\u662F chrome-extension://<id>");
  return `chrome-extension://${match[1]}`;
}

// src/service/browser_login.ts
import { access as access3, copyFile as copyFile2, mkdir as mkdir4, mkdtemp, readFile as readFile6, rename as rename3, rm, stat as stat2 } from "fs/promises";
import { tmpdir } from "os";
import { join as join3 } from "path";
import { Database } from "bun:sqlite";
var sessions = new Map;
function browserCandidates(env = process.env) {
  const roots = [
    env["PROGRAMFILES(X86)"],
    env.PROGRAMFILES,
    env.LOCALAPPDATA
  ].filter((x) => Boolean(x));
  const out = [];
  for (const root of roots) {
    add(out, "edge", join3(root, "Microsoft", "Edge", "Application", "msedge.exe"));
    add(out, "chrome", join3(root, "Google", "Chrome", "Application", "chrome.exe"));
  }
  return dedupe(out);
}
function add(out, kind, path) {
  out.push({ kind, path });
}
function dedupe(list) {
  const seen = new Set;
  return list.filter((c) => {
    const key = c.path.toLowerCase();
    if (seen.has(key))
      return false;
    seen.add(key);
    return true;
  });
}
async function resolveBrowser(settings) {
  const preferred = settings.browser.executablePath;
  if (preferred) {
    try {
      await access3(preferred);
      const lower = preferred.toLowerCase();
      return { kind: lower.includes("msedge") ? "edge" : "chrome", path: preferred };
    } catch {}
  }
  const candidates = browserCandidates();
  const kind = settings.browser.kind;
  const ordered = kind === "auto" ? candidates : [
    ...candidates.filter((c) => c.kind === kind),
    ...candidates.filter((c) => c.kind !== kind)
  ];
  for (const candidate of ordered) {
    try {
      await access3(candidate.path);
      return candidate;
    } catch {}
  }
  return null;
}
async function browserStatus(paths, settings) {
  const candidates = [];
  for (const candidate of browserCandidates()) {
    try {
      await access3(candidate.path);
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
    profileLocked: await isProfileLocked(profileDir)
  };
}
async function isProfileLocked(profileDir) {
  for (const name of ["SingletonLock", "lockfile"]) {
    const lock = join3(profileDir, name);
    try {
      await access3(lock);
    } catch {
      continue;
    }
    const probe = `${lock}.${process.pid}.probe`;
    try {
      await rename3(lock, probe);
      await rename3(probe, lock);
      return false;
    } catch (err) {
      if (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES")
        return true;
      return true;
    }
  }
  return false;
}
async function launchLogin(paths, settings, url) {
  const existing = sessions.get("login");
  if (existing && await pidAlive(existing.pid)) {
    return { pid: existing.pid, profileDir: existing.profileDir, debugPort: null, attached: true };
  }
  await mkdir4(paths.browserProfile, { recursive: true });
  if (process.env.BROWSER_LOGIN_STUB === "1") {
    return { pid: null, profileDir: paths.browserProfile, debugPort: null, attached: false, kind: null, stub: true };
  }
  if (await isProfileLocked(paths.browserProfile)) {
    throw new ApiError(409, "browser_profile_locked", "\u8BF7\u5148\u5173\u95ED\u63D2\u4EF6\u6D4F\u89C8\u5668\u7A97\u53E3\uFF08\u4E13\u7528 Profile \u6B63\u88AB\u5360\u7528\uFF09");
  }
  const browser = await resolveBrowser(settings);
  if (!browser) {
    throw new ApiError(409, "browser_not_found", "\u672A\u627E\u5230 Edge \u6216 Chrome\uFF1B\u8BF7\u5B89\u88C5\u6D4F\u89C8\u5668\uFF0C\u6216\u5728\u8BBE\u7F6E\u91CC\u586B\u5199\u6D4F\u89C8\u5668\u53EF\u6267\u884C\u6587\u4EF6\u8DEF\u5F84");
  }
  const args = [
    `--user-data-dir=${paths.browserProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-background-mode",
    url || "about:blank"
  ];
  const child = spawnDetached(browser.path, args);
  if (!child)
    throw new ApiError(500, "browser_spawn_failed", "\u6D4F\u89C8\u5668\u542F\u52A8\u5931\u8D25");
  sessions.set("login", { child, pid: child.pid ?? 0, profileDir: paths.browserProfile });
  return { pid: child.pid ?? null, profileDir: paths.browserProfile, debugPort: null, attached: false, kind: browser.kind };
}
async function launchAssist(paths, settings, url) {
  return launchLogin(paths, settings, url);
}
var AUTH_COOKIE_NAMES = {
  "new-api": ["session"],
  xingchiapi: [],
  "one-api": ["session"],
  veloera: ["session"],
  sub2api: ["session", "sub2api_session"],
  custom: ["session"]
};
function authCookieNames(siteType) {
  if (siteType === undefined)
    return AUTH_COOKIE_NAMES.custom;
  return Object.hasOwn(AUTH_COOKIE_NAMES, siteType) ? AUTH_COOKIE_NAMES[siteType] : [];
}
var LOCK_GRACE_MS = 3000;
var LOCK_RETRY_MS = 300;
async function captureCredentials(paths, site, opts = {}) {
  if (process.env.BROWSER_LOGIN_STUB === "1" && process.env.BROWSER_LOGIN_STUB_COOKIES) {
    const cookies = parseStubCookies(process.env.BROWSER_LOGIN_STUB_COOKIES, hostOf2(site.origin));
    return buildCapture(site, cookies, []);
  }
  const session = sessions.get("login");
  if (session && await pidAlive(session.pid)) {
    throw new ApiError(409, "browser_still_open", "\u767B\u5F55\u7A97\u53E3\u4ECD\u5728\u8FD0\u884C\uFF1B\u8BF7\u5148\u5173\u95ED\u7A97\u53E3\uFF0C\u6216\u70B9\u300C\u7ED3\u675F\u767B\u5F55\u6D4F\u89C8\u5668\u300D\u540E\u518D\u8BFB\u53D6");
  }
  return captureFromProfile(paths.browserProfile, site, { timeoutMs: opts.timeoutMs });
}
async function captureFromProfile(profileDir, site, opts = {}) {
  if (await waitForUnlock(profileDir, opts.timeoutMs ?? LOCK_GRACE_MS)) {
    throw new ApiError(409, "browser_still_open", "\u4E13\u7528 Profile \u4ECD\u88AB\u5360\u7528\uFF08\u6D4F\u89C8\u5668\u8FD8\u6CA1\u5B8C\u5168\u9000\u51FA\uFF09\uFF1B\u8BF7\u5173\u95ED\u7A97\u53E3\uFF0C\u6216\u70B9\u300C\u7ED3\u675F\u767B\u5F55\u6D4F\u89C8\u5668\u300D\u540E\u518D\u8BFB\u53D6");
  }
  const dbPath = await waitForCookieDb(profileDir, opts.timeoutMs ?? LOCK_GRACE_MS);
  if (!dbPath) {
    throw new ApiError(422, "cookie_db_unreadable", "\u627E\u4E0D\u5230\u6216\u65E0\u6CD5\u8BFB\u53D6\u4E13\u7528 Profile \u7684 Cookies \u6570\u636E\u5E93\uFF1B\u8BF7\u5148\u6253\u5F00\u767B\u5F55\u7A97\u53E3\u5E76\u5B8C\u6210\u767B\u5F55");
  }
  const rows = await readProfileCookies(profileDir, dbPath);
  const host = hostOf2(site.origin);
  const hostRows = rows.filter((r) => hostMatches(r.hostKey, host));
  if (!hostRows.length) {
    throw new ApiError(422, "no_matching_host", `Cookie \u4E2D\u6CA1\u6709 ${host || "\u5F53\u524D\u7AD9\u70B9"} \u7684\u6761\u76EE\uFF1B\u53EF\u80FD\u672A\u767B\u5F55\u6210\u529F\uFF0C\u6216\u767B\u5F55\u843D\u5728\u4E86\u5176\u4ED6\u57DF\u540D`);
  }
  const authNames = new Set(authCookieNames(site.siteType));
  const authRows = hostRows.filter((r) => authNames.has(r.name));
  if (!authRows.length) {
    throw new ApiError(422, "session_cookie_not_persisted", `\u7AD9\u70B9\u53EA\u6709\u975E\u767B\u5F55 Cookie\uFF08\u5982 cf_clearance\uFF09\uFF0C\u7F3A\u5C11 ${[...authNames].join(" / ")}\uFF1B\u8BE5\u7AD9\u767B\u5F55\u6001\u53EF\u80FD\u662F\u7EAF\u4F1A\u8BDD Cookie\uFF0C\u5173\u7A97\u672A\u843D\u76D8\uFF0C\u8BF7\u6539\u7528 cURL \u7C98\u8D34`);
  }
  const key = opts.aesKey ?? await profileAesKeyOrThrow(profileDir);
  const warnings = [];
  const cookies = [];
  const unreadableAuth = [];
  for (const row of hostRows) {
    const value = await decryptCookieValue(key, row.hostKey, row.encrypted);
    if (value !== null)
      cookies.push({ hostKey: row.hostKey, name: row.name, value });
    else if (authNames.has(row.name))
      unreadableAuth.push(row.name);
  }
  if (unreadableAuth.length === authRows.length) {
    const allV20 = authRows.every((r) => prefixOf(r.encrypted) === "v20");
    if (allV20) {
      throw new ApiError(422, "v20_app_bound_encryption", "\u7AD9\u70B9\u767B\u5F55 Cookie \u4F7F\u7528 v20\uFF08App-Bound Encryption\uFF09\uFF0C\u65E0\u6CD5\u4ECE Profile \u79BB\u7EBF\u89E3\u5BC6\uFF1B\u8BF7\u6539\u7528 cURL \u7C98\u8D34\u6216\u6D4F\u89C8\u5668\u4F34\u4FA3\u6269\u5C55");
    }
    throw new ApiError(422, "cookie_db_unreadable", "\u767B\u5F55 Cookie \u5B58\u5728\u4F46\u65E0\u6CD5\u89E3\u5BC6\uFF08v10 \u6570\u636E\u635F\u574F\u6216\u5BC6\u94A5\u4E0D\u5339\u914D\uFF09\uFF1B\u8BF7\u91CD\u65B0\u767B\u5F55\u540E\u518D\u8BD5");
  }
  if (unreadableAuth.length) {
    warnings.push(`\u90E8\u5206 Cookie \u65E0\u6CD5\u89E3\u5BC6\uFF08${unreadableAuth.join(", ")}\uFF09\uFF0C\u5DF2\u8DF3\u8FC7`);
  }
  return buildCapture(site, cookies, warnings);
}
function buildCapture(site, cookies, warnings) {
  const cookie = cookieHeaderFor2(site.origin, cookies);
  if (!cookie && !warnings.some((w) => w.includes("Cookie"))) {
    warnings.push("\u672A\u6355\u83B7\u5230\u7AD9\u70B9 Cookie\uFF1B\u8BF7\u786E\u8BA4\u5DF2\u5728\u767B\u5F55\u7A97\u53E3\u5B8C\u6210\u767B\u5F55");
  }
  return {
    mgmt: {
      ...cookie ? { cookie } : {},
      updatedAt: new Date().toISOString()
    },
    warnings
  };
}
function parseStubCookies(raw, host) {
  const out = [];
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0)
      continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && value)
      out.push({ hostKey: host || "stub.example", name, value });
  }
  return out;
}
function hostMatches(hostKey, host) {
  if (!host)
    return false;
  const domain = hostKey.toLowerCase().replace(/^\./, "");
  return domain === host || host.endsWith(`.${domain}`);
}
async function waitForUnlock(profileDir, graceMs) {
  const limit = Date.now() + Math.max(0, graceMs);
  while (true) {
    if (!await isProfileLocked(profileDir))
      return false;
    if (Date.now() >= limit)
      return true;
    await Bun.sleep(LOCK_RETRY_MS);
  }
}
function hostOf2(origin) {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return "";
  }
}
function profileCookieDb(profileDir) {
  return join3(profileDir, "Default", "Network", "Cookies");
}
async function waitForCookieDb(profileDir, timeoutMs) {
  const dbPath = profileCookieDb(profileDir);
  const limit = Date.now() + Math.min(Math.max(timeoutMs, 1000), 20000);
  while (Date.now() < limit) {
    try {
      const info = await stat2(dbPath);
      if (info.isFile() && info.size > 0) {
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
async function tryCopy(dbPath, profileDir) {
  const scratch = await mkdtemp(join3(tmpdir(), "wh-cookie-copy-"));
  const dest = join3(scratch, "Cookies");
  try {
    await copyFile2(dbPath, dest);
    return dest;
  } catch {
    return null;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
async function readProfileCookies(profileDir, dbPath) {
  const scratch = await mkdtemp(join3(tmpdir(), "wh-cookie-"));
  try {
    let copied = false;
    for (const name of ["Cookies", "Cookies-wal", "Cookies-shm"]) {
      try {
        await copyFile2(join3(profileDir, "Default", "Network", name), join3(scratch, name));
        if (name === "Cookies")
          copied = true;
      } catch {}
    }
    if (!copied) {
      throw new ApiError(422, "cookie_db_unreadable", "\u65E0\u6CD5\u590D\u5236 Cookies \u6570\u636E\u5E93\uFF1B\u8BF7\u786E\u8BA4\u767B\u5F55\u7A97\u53E3\u5DF2\u5B8C\u5168\u9000\u51FA");
    }
    let rows;
    try {
      const db = new Database(join3(scratch, "Cookies"), { readonly: true });
      try {
        rows = db.query("select host_key, name, hex(encrypted_value) as encrypted_value from cookies").all();
      } finally {
        db.close();
      }
    } catch {
      throw new ApiError(422, "cookie_db_unreadable", "Cookies \u6570\u636E\u5E93\u65E0\u6CD5\u8BFB\u53D6\uFF08\u53EF\u80FD\u5DF2\u635F\u574F\u6216\u6B63\u88AB\u5360\u7528\uFF09");
    }
    return rows.map((row) => ({
      hostKey: String(row.host_key ?? ""),
      name: String(row.name ?? ""),
      encrypted: String(row.encrypted_value ?? "")
    }));
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
function prefixOf(hexValue) {
  try {
    return Buffer.from(hexValue, "hex").subarray(0, 3).toString();
  } catch {
    return "";
  }
}
async function profileAesKeyOrThrow(profileDir) {
  let encoded = "";
  try {
    const raw = await readFile6(join3(profileDir, "Local State"), "utf8");
    const local = JSON.parse(raw);
    encoded = typeof local?.os_crypt?.encrypted_key === "string" ? local.os_crypt.encrypted_key : "";
  } catch {
    throw new ApiError(422, "cookie_db_unreadable", "\u627E\u4E0D\u5230\u6216\u65E0\u6CD5\u8BFB\u53D6 Local State\uFF1B\u8BF7\u5148\u6253\u5F00\u767B\u5F55\u7A97\u53E3\u5E76\u5B8C\u6210\u767B\u5F55");
  }
  if (!encoded) {
    throw new ApiError(422, "cookie_db_unreadable", "Local State \u4E2D\u6CA1\u6709 os_crypt.encrypted_key");
  }
  const wrapped = Buffer.from(encoded, "base64");
  if (wrapped.subarray(0, 5).toString() !== "DPAPI") {
    throw new ApiError(422, "dpapi_failed", "Local State \u7684\u5BC6\u94A5\u4E0D\u662F DPAPI \u683C\u5F0F\uFF0C\u65E0\u6CD5\u89E3\u5BC6");
  }
  const plain = await dpapiUnprotect(wrapped.subarray(5));
  if (!plain || !plain.length) {
    throw new ApiError(422, "dpapi_failed", "Windows DPAPI \u89E3\u5305 Local State \u5BC6\u94A5\u5931\u8D25\uFF1B\u8BF7\u786E\u8BA4\u4E0E\u767B\u5F55\u65F6\u662F\u540C\u4E00 Windows \u7528\u6237");
  }
  return plain;
}
async function dpapiUnprotect(cipher) {
  if (process.platform !== "win32")
    return null;
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in=[Console]::In.ReadToEnd().Trim()",
    "$cipher=[Convert]::FromBase64String($in)",
    "$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($cipher,$null,'CurrentUser')",
    "[Console]::Out.Write([Convert]::ToBase64String($plain))"
  ].join(`
`);
  const result = await runProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdin: cipher.toString("base64"), timeoutMs: 20000 });
  if (result.spawnError || result.timedOut || result.code !== 0)
    return null;
  const out = result.stdout.trim();
  if (!out)
    return null;
  try {
    return Buffer.from(out, "base64");
  } catch {
    return null;
  }
}
async function decryptCookieValue(key, hostKey, hexValue) {
  if (!key || !hexValue)
    return null;
  let buf;
  try {
    buf = Buffer.from(hexValue, "hex");
  } catch {
    return null;
  }
  const prefix = buf.subarray(0, 3).toString();
  if (prefix !== "v10" || buf.length < 15 + 16)
    return null;
  try {
    const subtle = crypto.subtle;
    const imported = await subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
    const plain = Buffer.from(await subtle.decrypt({ name: "AES-GCM", iv: buf.subarray(3, 15) }, imported, buf.subarray(15)));
    const digest = Buffer.from(await subtle.digest("SHA-256", Buffer.from(hostKey)));
    if (plain.length >= 32 && plain.subarray(0, 32).equals(digest)) {
      return plain.subarray(32).toString("utf8");
    }
    return plain.toString("utf8");
  } catch {
    return null;
  }
}
async function closeLoginBrowser(paths) {
  const session = sessions.get("login");
  if (!session) {
    if (paths)
      await rm(join3(paths.browserProfile, "DevToolsActivePort"), { force: true }).catch(() => {});
    return;
  }
  sessions.delete("login");
  if (await pidAlive(session.pid)) {
    await runProcess("taskkill.exe", ["/PID", String(session.pid)], { timeoutMs: 5000 }).catch(() => null);
  }
  await waitExit(session.child, 5000);
  if (await pidAlive(session.pid))
    await closeChild(session.child);
}
async function openExternal(url) {
  if (process.platform !== "win32") {
    throw new ApiError(409, "open_external_unsupported", "\u5F53\u524D\u5E73\u53F0\u4E0D\u652F\u6301 explorer.exe");
  }
  const child = spawnDetached("explorer.exe", [url]);
  if (!child)
    throw new ApiError(500, "open_external_failed", "\u65E0\u6CD5\u542F\u52A8\u7CFB\u7EDF\u6D4F\u89C8\u5668");
  child.unref?.();
}
function cookieHeaderFor2(origin, cookies) {
  const host = hostOf2(origin);
  if (!host)
    return "";
  const pairs = cookies.filter((c) => {
    const domain = c.hostKey.toLowerCase().replace(/^\./, "");
    return domain === host || host.endsWith(`.${domain}`);
  }).filter((c) => c.name && c.value !== undefined).map((c) => `${c.name}=${c.value}`);
  return pairs.join("; ");
}
function spawnDetached(exe, args) {
  const bun = globalThis.Bun;
  if (!bun?.spawn)
    return null;
  try {
    return bun.spawn([exe, ...args], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: false
    });
  } catch {
    return null;
  }
}
async function pidAlive(pid) {
  if (!pid)
    return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
async function waitExit(child, timeoutMs) {
  if (!child)
    return;
  try {
    await Promise.race([child.exited, Bun.sleep(timeoutMs)]);
  } catch {}
}
async function closeChild(child) {
  try {
    child?.kill?.();
  } catch {}
}

// src/service/app.ts
var PAGE_NONCE_TTL_MS = 60000;
var SESSION_TTL_MS = 24 * 60 * 60 * 1000;
var EXTENSION_TOKEN_PATHS = new Set([
  "/api/extension/pair",
  "/api/extension/sites",
  "/api/extension/capture",
  "/api/extension/capture-hints"
]);
var MAX_PAIR_TRIES = 8;
async function createApp(opts = {}) {
  const dataDir = opts.dataDir ?? resolveDataDir();
  const paths = pathsFor(dataDir);
  await ensureDir(dataDir);
  const pageRoot = await findPageDir();
  const logger = new Logger(paths.logs);
  const now = opts.now ?? Date.now;
  const startupWarnings = [];
  if (opts.hardenAcl !== false) {
    if (!await aclAlreadyHardened(paths.aclMarker)) {
      const warning = await hardenDataDir(dataDir, currentWindowsUser());
      if (warning)
        logger.warn("security.acl", warning);
      else
        await markAclDone(paths.aclMarker).catch(() => {});
    }
  }
  const vault = new Vault(paths.vault, paths.vaultBak, { v1BackupPath: paths.vaultV1Bak });
  const token = await ensureUiToken(vault, logger);
  const store = new SiteStore({ paths, vault, logger, now });
  const draftStore = new DraftStore({ paths, vault });
  const settings = await readSettings(paths.settings);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ctx = { paths, store, logger, now, fetchImpl, settings };
  const migration = vault.migrationReport;
  if (migration?.migrated) {
    logger.warn("vault.migrate", `\u51ED\u636E\u5E93\u5DF2\u4ECE v${migration.fromVersion} \u8FC1\u79FB\u5230 v2\uFF1A\u7BA1\u7406\u51ED\u636E ${migration.mgmtSites.length} \u4E2A\uFF0CAPI Key ${migration.apiKeySites.length} \u4E2A\uFF1B\u539F\u5BC6\u6587\u5907\u4EFD\u5728 vault.v1.bak`);
    for (const warning of migration.warnings)
      logger.warn("vault.migrate", warning);
  }
  const startupViews = await store.views();
  for (const view of startupViews) {
    if (view.deployTarget !== "local_only" && view.hasMgmt && !view.hasApiKey) {
      const warning = `\u7AD9\u70B9 ${view.name || view.id} \u53EA\u6709\u7BA1\u7406\u51ED\u636E\u3001\u6CA1\u6709 API Key\uFF1B\u5DF2\u963B\u6B62\u8FDC\u7AEF\u540C\u6B65\uFF0C\u8BF7\u66F4\u65B0 API Key`;
      logger.warn("remote.pollution", warning, view.id);
      startupWarnings.push(warning);
    }
    if (migration?.migrated && migration.mgmtSites.includes(view.id) && view.deployTarget !== "local_only") {
      const warning = `\u8FC1\u79FB\u7AD9\u70B9 ${view.name || view.id} \u7684\u65E7\u51ED\u636E\u5DF2\u8FC1\u5165 mgmt \u4E14\u914D\u7F6E\u4E86\u8FDC\u7AEF\uFF1B\u8BF7\u53BB\u8FDC\u7AEF\u6838\u5BF9\u5E76\u6E05\u9664\u53EF\u80FD\u5DF2\u88AB\u65E7\u7248\u63A8\u9001\u7684\u7BA1\u7406\u4EE4\u724C`;
      logger.warn("vault.migrate.remote", warning, view.id);
      startupWarnings.push(warning);
    }
  }
  const magpie = new MagpieCli({
    logger,
    timeoutMs: settings.cliTimeoutMs,
    runner: opts.magpieRunner
  });
  const port = opts.port ?? 0;
  const hostname = opts.hostname ?? "127.0.0.1";
  const pageNonces = new Map;
  const sessions = new SessionStore(paths.sessions, { ttlMs: SESSION_TTL_MS, max: 128, now });
  await sessions.load();
  logger.info("session.loaded", `\u5DF2\u4ECE\u78C1\u76D8\u52A0\u8F7D ${sessions.size} \u4E2A\u6709\u6548 session`, undefined, {
    count: sessions.size
  });
  let pairing = null;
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
    const nonce = randomBytes3(32).toString("base64url");
    pageNonces.set(nonce, at + PAGE_NONCE_TTL_MS);
    return nonce;
  }
  async function issueSession() {
    return await sessions.issue();
  }
  function authResult(request) {
    const supplied = request.headers.get("x-plugin-token") ?? "";
    if (supplied && tokensEqual(supplied, token))
      return { ok: true };
    const res = sessions.verify(supplied);
    return res.ok ? { ok: true } : { ok: false, reason: res.reason };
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
    idleTimeout: 60,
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
  async function globalProxyUrl() {
    const host = (ctx.settings.proxyUrl ?? "").trim();
    if (!host)
      return "";
    const cred = await store.readVault((d) => d.proxyAuth?.global);
    return buildProxyUrl(host, cred) ?? "";
  }
  async function applyProxyAuth(target, body) {
    const proxyAuth = typeof body.proxyAuth === "string" ? body.proxyAuth.trim() : "";
    const clear = body.clearProxyAuth === true;
    if (!proxyAuth && !clear)
      return;
    await store.updateVault((data) => {
      const auth = data.proxyAuth ?? {};
      if ("global" in target) {
        if (clear)
          delete auth.global;
        else
          auth.global = proxyAuth;
      } else {
        const bySite = auth.bySite ?? {};
        if (clear)
          delete bySite[target.siteId];
        else
          bySite[target.siteId] = proxyAuth;
        auth.bySite = bySite;
      }
      data.proxyAuth = auth;
      return data;
    });
  }
  async function decorate(site, cache) {
    const credential = cache?.credentials[site.id] ?? await store.credential(site.id);
    const view = await store.view(site, credential);
    const proxyAuth = cache?.proxyAuth ?? await store.readVault((d) => d.proxyAuth?.bySite).catch(() => {
      return;
    }) ?? {};
    view.hasProxyAuth = !!proxyAuth[site.id];
    const catalogEntry = cache?.catalog.sites[site.id];
    view.catalog = catalogEntry ? catalogView(catalogEntry) : await getCatalog(ctx, site.id);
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
    view.remoteEligible = isRemoteEligible(site, {
      hasApiKey: view.hasApiKey,
      catalog: view.catalog,
      balance: view.balance
    });
    return view;
  }
  async function decorateAll(sites) {
    const [credentials, catalog, balances, proxyAuth] = await Promise.all([
      store.readCredentialBatch(),
      readCatalog(paths),
      readJson(paths.balances, { sites: {} }),
      store.readVault((d) => d.proxyAuth?.bySite).catch(() => {
        return;
      })
    ]);
    const cache = { credentials, catalog, balances, proxyAuth: proxyAuth ?? {} };
    return Promise.all(sites.map((s) => decorate(s, cache)));
  }
  async function markAuthFailure(siteId, err) {
    if (!(err instanceof ApiError))
      return;
    if (err.code === "refresh_transient" || err.detail?.transient === true)
      return;
    const upstream = Number(err.detail?.status ?? 0);
    if (upstream !== 401 && upstream !== 403)
      return;
    const credential = await store.credential(siteId);
    const flag = credential.mgmt?.accessToken || credential.mgmt?.bearerToken || credential.mgmt?.cookie ? "needs_relogin" : "apikey_invalid";
    await store.markAuth(siteId, flag).catch(() => {});
  }
  async function isRemoteReady(site) {
    if (site.deployTarget !== "remote_only" && site.deployTarget !== "both") {
      return { ok: false, code: "remote_not_allowed", message: "\u8BE5\u7AD9\u70B9 deployTarget \u4E0D\u542B\u8FDC\u7AEF\uFF0C\u672A\u63A8\u9001" };
    }
    const target = parseHttpUrl(site.baseUrl, { requireHttps: true, allowPrivate: false });
    if (target.issue || !target.url) {
      return { ok: false, code: "remote_base_url_invalid", message: `\u8FDC\u7AEF\u63A8\u9001\u8981\u6C42 https \u516C\u7F51\u5730\u5740\uFF1A${target.issue}` };
    }
    if (site.authStatus === "apikey_invalid") {
      return { ok: false, code: "remote_apikey_invalid", message: "API Key \u5DF2\u6807\u8BB0\u5931\u6548\uFF0C\u8BF7\u5148\u91CD\u65B0\u83B7\u53D6" };
    }
    const credential = await store.credential(site.id);
    if (!credential.apiKey) {
      return { ok: false, code: "api_key_missing", message: `\u7AD9\u70B9 ${site.id} \u6CA1\u6709 API Key\uFF1B\u8BF7\u5148\u767B\u5F55\u6216\u7C98\u8D34 cURL \u83B7\u53D6` };
    }
    const catalog = await getCatalog(ctx, site.id);
    if (!catalog.ok || !catalog.models.length) {
      return { ok: false, code: "remote_catalog_missing", message: "\u6CA1\u6709\u6210\u529F\u7684\u6A21\u578B\u76EE\u5F55\u8BB0\u5F55\uFF0C\u672A\u63A8\u9001" };
    }
    const balances = await readJson(paths.balances, { sites: {} });
    const today = dayKey(now());
    const snap = balances.sites?.[site.id]?.days?.[today];
    if (snap && snap.lastUsd <= 0) {
      return { ok: false, code: "remote_balance_zero", message: "\u7AD9\u70B9\u4F59\u989D\u4E3A 0\uFF0C\u672A\u63A8\u9001" };
    }
    return { ok: true, models: catalog.models };
  }
  function remotePollutionWarnings(sites) {
    return sites.filter((s) => s.deployTarget !== "local_only" && s.hasMgmt && !s.hasApiKey).map((s) => `\u7AD9\u70B9 ${s.name || s.id} \u53EA\u6709\u7BA1\u7406\u51ED\u636E\u3001\u6CA1\u6709 API Key\uFF1B\u8FDC\u7AEF Provider \u53EF\u80FD\u88AB\u7BA1\u7406\u4EE4\u724C\u6C61\u67D3\uFF0C\u8BF7\u66F4\u65B0 API Key`);
  }
  async function persistBrowserKind(kind) {
    if (kind !== "edge" && kind !== "chrome")
      return;
    const current = await settingsNow();
    if (current.browser.kind !== "auto")
      return;
    ctx.settings = await saveSettings(paths.settings, { browser: { kind } });
    logger.info("browser.lock", `\u5DF2\u9501\u5B9A\u9996\u9009\u6D4F\u89C8\u5668\uFF1A${kind}`);
  }
  async function handleExtension(request, path, headers) {
    const origin = request.headers.get("origin") ?? "";
    const method = request.method.toUpperCase();
    const pinned = ctx.settings.extension?.allowedOrigin ?? "";
    if (path === "/api/extension/pair" && method === "POST") {
      if (!pairing || pairing.expiresAt <= now()) {
        return jsonError(401, "pair_code_expired", "\u914D\u5BF9\u7801\u4E0D\u5B58\u5728\u6216\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u5728\u63D2\u4EF6\u9875\u91CD\u65B0\u751F\u6210", undefined, headers);
      }
      let extensionOrigin;
      try {
        extensionOrigin = assertExtensionOrigin(origin);
      } catch {
        return jsonError(400, "extension_origin_invalid", "\u914D\u5BF9\u8BF7\u6C42\u5FC5\u987B\u6765\u81EA chrome-extension:// \u6269\u5C55", undefined, headers);
      }
      if (pinned && pinned !== extensionOrigin) {
        return jsonError(403, "extension_origin_mismatch", "\u8BE5\u6269\u5C55 Origin \u4E0E\u5DF2\u56FA\u5B9A\u7684 Origin \u4E0D\u4E00\u81F4\uFF0C\u8BF7\u5728\u63D2\u4EF6\u9875\u5148\u89E3\u9664\u56FA\u5B9A", undefined, headers);
      }
      const body = await readBody(request);
      const code = String(body.code ?? "").trim();
      if (!code || code !== pairing.code) {
        pairing.tries += 1;
        if (pairing.tries >= MAX_PAIR_TRIES)
          pairing = null;
        return jsonError(401, "pair_code_invalid", "\u914D\u5BF9\u7801\u4E0D\u6B63\u786E", undefined, headers);
      }
      pairing = null;
      if (!pinned) {
        ctx.settings = await saveSettings(paths.settings, { extension: { allowedOrigin: extensionOrigin } });
      }
      const token = await issueExtensionToken(vault, extensionOrigin, new Date(now()).toISOString());
      logger.info("extension.pair", `\u6269\u5C55\u5DF2\u914D\u5BF9\uFF1A${extensionOrigin}`);
      return jsonResponse({ token, origin: extensionOrigin }, headers);
    }
    if (!pinned) {
      return jsonError(403, "extension_not_paired", "\u5C1A\u672A\u914D\u5BF9\u6269\u5C55\uFF0C\u8BF7\u5148\u5728\u63D2\u4EF6\u9875\u751F\u6210\u914D\u5BF9\u7801", undefined, headers);
    }
    const supplied = request.headers.get("x-extension-token") ?? "";
    const auth = await verifyExtensionToken(vault, supplied, origin);
    if (!auth.ok) {
      return jsonError(401, "extension_unauthorized", "\u6269\u5C55\u4EE4\u724C\u65E0\u6548\u6216\u5DF2\u540A\u9500", { reason: auth.reason }, headers);
    }
    if (path === "/api/extension/sites" && method === "GET") {
      const sites = await store.list();
      return jsonResponse({ sites: sites.map((s) => ({ id: s.id, name: s.name, origin: s.origin })) }, headers);
    }
    if (path === "/api/extension/capture-hints" && method === "GET") {
      const raw = new URL(request.url).searchParams.get("origin") ?? "";
      if (!raw) {
        return jsonError(400, "capture_origin_required", "\u7F3A\u5C11 origin \u67E5\u8BE2\u53C2\u6570", undefined, headers);
      }
      let target;
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
          throw new Error("bad");
        target = parsed.origin;
      } catch {
        return jsonError(400, "capture_origin_invalid", "origin \u67E5\u8BE2\u53C2\u6570\u65E0\u6548", undefined, headers);
      }
      const sites = await store.list();
      const known = sites.find((s) => s.origin === target);
      return jsonResponse(known ? captureHintsFor(known) : genericCaptureHints(target), headers);
    }
    if (path === "/api/extension/capture" && method === "POST") {
      const body = await readBody(request);
      const capture = normalizeCapture(body);
      if (!capture.origin) {
        return jsonError(400, "capture_origin_required", "\u6269\u5C55\u5FC5\u987B\u63D0\u4F9B\u9875\u9762 Origin", undefined, headers);
      }
      let captureOrigin;
      try {
        const parsed = new URL(capture.origin);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
          throw new Error("bad");
        captureOrigin = parsed.origin;
      } catch {
        return jsonError(400, "capture_origin_invalid", "\u9875\u9762 Origin \u65E0\u6548", undefined, headers);
      }
      const sites = await store.list();
      const existing = sites.find((s) => s.origin === captureOrigin);
      const cookie = cookieHeaderFor({ origin: captureOrigin }, capture.cookies);
      const hints = existing ? captureHintsFor(existing) : genericCaptureHints(captureOrigin);
      const rules = hints.storage.map((s) => ({ area: s.area, path: s.path, as: s.as }));
      const storage = localStorageCredential(capture.localStorage, capture.sessionStorage, rules);
      if (!existing) {
        const slug = slugFromOrigin(captureOrigin);
        const takenIds = new Set(sites.map((s) => s.id));
        const takenDrafts = new Set((await draftStore.list()).map((d) => d.id));
        const draftId = takenIds.has(slug) || takenDrafts.has(slug) ? `${slug}-${randomBytes3(2).toString("hex")}` : slug;
        const hasStorageCred = !!(storage.bearerToken || storage.refreshToken || storage.userId);
        const siteType = storage.bearerToken ? "xingchiapi" : !hasStorageCred && cookie ? "new-api-session" : "new-api";
        const fields = buildDraftFields(rules, storage.sources, !!cookie);
        const draft = await draftStore.put({
          id: draftId,
          name: new URL(captureOrigin).hostname,
          origin: captureOrigin,
          siteType,
          createdAt: new Date(now()).toISOString(),
          fields,
          credential: {
            ...cookie ? { cookie } : {},
            ...storage.bearerToken ? { bearerToken: storage.bearerToken } : {},
            ...storage.refreshToken ? { refreshToken: storage.refreshToken } : {},
            ...storage.userId ? { userId: storage.userId } : {}
          }
        });
        await touchExtensionToken(vault, supplied, new Date(now()).toISOString());
        logger.info("extension.capture", `\u6269\u5C55\u91C7\u96C6\u5230\u672A\u767B\u8BB0\u7AD9\u70B9 ${draftId}\uFF0C\u5DF2\u751F\u6210\u5F85\u786E\u8BA4\u8349\u7A3F`, draftId);
        return jsonResponse({
          created: true,
          draft,
          captured: {
            cookies: capture.cookies.length,
            hasBearer: !!storage.bearerToken,
            hasRefreshToken: !!storage.refreshToken,
            hasUserId: !!storage.userId
          }
        }, headers, 201);
      }
      const bearerSite = isBearerSite(existing.siteType);
      const patch = {};
      if (cookie || storage.userId || bearerSite && (storage.bearerToken || storage.refreshToken)) {
        patch.mgmt = {
          ...cookie ? { cookie } : {},
          ...bearerSite && storage.bearerToken ? { bearerToken: storage.bearerToken } : {},
          ...bearerSite && storage.refreshToken ? { refreshToken: storage.refreshToken } : {},
          ...storage.userId ? { userId: storage.userId } : {}
        };
      }
      const view = Object.keys(patch).length ? await store.update(existing.id, patch) : await store.view(existing);
      await touchExtensionToken(vault, supplied, new Date(now()).toISOString());
      logger.info("extension.capture", `\u6269\u5C55\u5DF2\u66F4\u65B0\u7AD9\u70B9 ${existing.id} \u7684\u51ED\u636E`, existing.id);
      return jsonResponse({
        created: false,
        site: await decorate(view),
        captured: {
          cookies: capture.cookies.length,
          hasBearer: !!storage.bearerToken,
          hasRefreshToken: !!storage.refreshToken,
          hasUserId: !!storage.userId
        }
      }, headers);
    }
    return jsonError(404, "not_found", "Not found", undefined, headers);
  }
  async function route(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const headers = baseHeaders();
    if (!hostAllowed(request.headers.get("host"))) {
      return jsonError(403, "host_not_allowed", "Host \u5FC5\u987B\u662F 127.0.0.1 / localhost / ::1", undefined, headers);
    }
    const extensionHandshake = isExtensionOrigin(request.headers.get("origin")) && path.startsWith("/api/extension/");
    if (!extensionHandshake && !originAllowed(request.headers.get("origin"), request, ctx.settings.extension?.allowedOrigin ?? "")) {
      logger.warn("auth.rejected", "\u8BF7\u6C42 Origin \u4E0D\u88AB\u5141\u8BB8", undefined, {
        stage: "origin",
        reason: "origin_not_allowed",
        origin: sanitizeOrigin(request.headers.get("origin"))
      });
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
    if (request.method === "GET" && path === "/assets/capture-errors.js") {
      return await asset("capture-errors.js", "text/javascript; charset=utf-8", headers);
    }
    if (request.method === "GET" && path === "/assets/origin-rule.js") {
      return await asset("origin-rule.js", "text/javascript; charset=utf-8", headers);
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
      return jsonResponse({ ok: true, app: "magpie-welfare-hub", version: "3.7.0", protocol: 1 }, headers);
    }
    if (path === "/api/session" && request.method === "POST") {
      const origin = sanitizeOrigin(request.headers.get("origin"));
      const body = await readBody(request);
      const nonce = typeof body.nonce === "string" ? body.nonce : "";
      const expiresAt = nonce ? pageNonces.get(nonce) : undefined;
      let nonceReason = null;
      if (!nonce)
        nonceReason = "missing_nonce";
      else if (expiresAt === undefined)
        nonceReason = "invalid_nonce";
      else if (expiresAt <= now()) {
        pageNonces.delete(nonce);
        nonceReason = "expired_nonce";
      }
      if (nonceReason) {
        logger.warn("auth.rejected", "\u9875\u9762 nonce \u63E1\u624B\u5931\u8D25", undefined, {
          stage: "nonce",
          reason: nonceReason,
          origin
        });
        return jsonError(401, "invalid_nonce", "\u9875\u9762 nonce \u65E0\u6548\u6216\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u5237\u65B0\u9875\u9762", undefined, headers);
      }
      pageNonces.delete(nonce);
      const session = await issueSession();
      logger.info("auth.session_issued", "\u5DF2\u7B7E\u53D1 session \u4EE4\u724C", undefined, { origin });
      return jsonResponse({ token: session.token, expiresAt: new Date(session.expiresAt).toISOString() }, headers);
    }
    if (EXTENSION_TOKEN_PATHS.has(path)) {
      return await handleExtension(request, path, headers);
    }
    const auth = authResult(request);
    if (!auth.ok) {
      logger.warn("auth.rejected", "\u9875\u9762\u4EE4\u724C\u63E1\u624B\u5931\u8D25", undefined, {
        stage: "token",
        reason: auth.reason ?? "unknown_token",
        origin: sanitizeOrigin(request.headers.get("origin"))
      });
      return jsonError(401, "unauthorized", "\u7F3A\u5C11\u6216\u9519\u8BEF\u7684 X-Plugin-Token", undefined, headers);
    }
    const parts = path.split("/").filter(Boolean);
    const method = request.method.toUpperCase();
    if (path === "/api/overview" && method === "GET") {
      const sites = await decorateAll(await store.list());
      const today = dayKey(now());
      const counts = {
        sites: sites.length,
        remoteEligible: sites.filter((s) => s.remoteEligible).length,
        checkedToday: sites.filter((s) => s.checkin?.status === "ok" || s.checkin?.status === "manual").length,
        failedToday: sites.filter((s) => s.checkin?.status === "fail").length,
        autoSites: sites.filter((s) => s.checkinMode === "http_auto").length,
        browserAssist: sites.filter((s) => s.checkinMode === "browser_assist").length,
        manualLink: sites.filter((s) => s.checkinMode === "manual_link").length,
        none: sites.filter((s) => s.checkinMode === "none").length,
        needsRelogin: sites.filter((s) => s.authState === "needs_relogin").length,
        apiKeyInvalid: sites.filter((s) => s.authState === "apikey_invalid").length
      };
      return jsonResponse({
        today,
        counts,
        sites,
        warnings: Array.from(new Set([...startupWarnings, ...remotePollutionWarnings(sites)])),
        logs: logger.recent(15)
      }, headers);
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
    if (path === "/api/sites/discover" && method === "POST") {
      const body = await readBody(request);
      const url = typeof body.url === "string" ? body.url : "";
      if (!url.trim())
        return jsonError(400, "url_required", "\u8BF7\u586B\u5199\u7AD9\u70B9\u7F51\u5740", undefined, headers);
      await refreshCtxSettings();
      const discovery = await discoverSite({ fetchImpl, settings: ctx.settings, proxyUrl: await globalProxyUrl() }, url);
      return jsonResponse({ discovery }, headers);
    }
    if (path === "/api/browser/status" && method === "GET") {
      await refreshCtxSettings();
      return jsonResponse({ browser: await browserStatus(paths, ctx.settings) }, headers);
    }
    if (path === "/api/extension/pair-code" && method === "POST") {
      const issued = newPairingCode(now());
      pairing = { ...issued, tries: 0 };
      const pinned = ctx.settings.extension?.allowedOrigin ?? "";
      logger.info("extension.pair", "\u5DF2\u751F\u6210\u4E00\u6B21\u6027\u914D\u5BF9\u7801\uFF085 \u5206\u949F\u6709\u6548\uFF09");
      return jsonResponse({
        code: issued.code,
        expiresAt: new Date(issued.expiresAt).toISOString(),
        pinnedOrigin: pinned || null,
        tokenCount: await extensionTokenCount(vault)
      }, headers);
    }
    if (path === "/api/extension/status" && method === "GET") {
      return jsonResponse({
        pinnedOrigin: ctx.settings.extension?.allowedOrigin || null,
        tokenCount: await extensionTokenCount(vault),
        pairingActive: !!pairing && pairing.expiresAt > now()
      }, headers);
    }
    if (path === "/api/extension/revoke" && method === "POST") {
      const removed = await revokeExtensionTokens(vault);
      pairing = null;
      logger.info("extension.revoke", `\u5DF2\u540A\u9500 ${removed} \u4E2A\u6269\u5C55\u4EE4\u724C`);
      return jsonResponse({ ok: true, removed }, headers);
    }
    if (path === "/api/extension/pin" && method === "POST") {
      const body = await readBody(request);
      const origin = assertExtensionOrigin(String(body.origin ?? ""));
      ctx.settings = await saveSettings(paths.settings, { extension: { allowedOrigin: origin } });
      logger.info("extension.pin", `\u5DF2\u56FA\u5B9A\u6269\u5C55 Origin\uFF1A${origin}`);
      return jsonResponse({ ok: true, pinnedOrigin: origin }, headers);
    }
    if (path === "/api/browser/close" && method === "POST") {
      await closeLoginBrowser(paths);
      return jsonResponse({ ok: true }, headers);
    }
    if (path === "/api/auth/browser/capture" && method === "POST") {
      const body = await readBody(request);
      const siteId = typeof body.siteId === "string" ? body.siteId : "";
      if (!siteId)
        return jsonError(400, "site_id_required", "\u8BF7\u63D0\u4F9B siteId", undefined, headers);
      const site = await store.require(siteId);
      await refreshCtxSettings();
      const captured = await captureCredentials(paths, site);
      if (!captured.mgmt.cookie && !captured.mgmt.accessToken && !captured.mgmt.userId) {
        return jsonError(422, "no_credential_captured", "\u672A\u4ECE\u6D4F\u89C8\u5668\u6355\u83B7\u5230\u53EF\u7528\u7684\u767B\u5F55\u51ED\u636E\uFF1B\u5DF2\u4FDD\u7559\u539F\u6709\u51ED\u636E", { warnings: captured.warnings }, headers);
      }
      await store.update(siteId, { mgmt: captured.mgmt });
      logger.info("credentials.browser", `\u7AD9\u70B9 ${siteId} \u5DF2\u4ECE\u6D4F\u89C8\u5668\u6355\u83B7\u7BA1\u7406\u51ED\u636E`, siteId);
      const fresh = await store.require(siteId);
      return jsonResponse({ warnings: captured.warnings, site: await decorate(fresh) }, headers);
    }
    if (path === "/api/auth/parse-curl" && method === "POST") {
      const body = await readBody(request);
      const siteId = typeof body.siteId === "string" ? body.siteId : "";
      if (!siteId)
        return jsonError(400, "site_id_required", "\u8BF7\u63D0\u4F9B siteId", undefined, headers);
      const text = typeof body.text === "string" ? body.text : "";
      if (!text.trim())
        return jsonError(400, "curl_required", "\u8BF7\u7C98\u8D34 bash / cmd / fetch \u5F62\u5F0F\u7684\u8BF7\u6C42", undefined, headers);
      const site = await store.require(siteId);
      const parsed = parseCurlOrFetch(text);
      const warnings = [...parsed.warnings];
      if (parsed.origin && parsed.origin !== site.origin) {
        return jsonError(400, "curl_origin_mismatch", `cURL \u7684\u7AD9\u70B9 ${parsed.origin} \u4E0E\u5F53\u524D\u7AD9\u70B9 ${site.origin} \u4E0D\u4E00\u81F4\uFF0C\u5DF2\u62D2\u7EDD\u5199\u5165`, undefined, headers);
      }
      const hasMgmt = !!(parsed.accessToken || parsed.cookie || parsed.userId);
      const bearerSite = isBearerSite(site.siteType);
      const refreshToken = bearerSite ? parsed.refreshToken : undefined;
      const expiresAt = bearerSite && parsed.accessToken ? readJwtExpiry(parsed.accessToken, now()).expMs : null;
      if (body.apply !== false && (hasMgmt || refreshToken || parsed.apiKey)) {
        await store.update(siteId, {
          ...hasMgmt || refreshToken ? {
            mgmt: {
              ...parsed.accessToken ? bearerSite ? { bearerToken: parsed.accessToken } : { accessToken: parsed.accessToken } : {},
              ...refreshToken ? { refreshToken } : {},
              ...expiresAt ? { expiresAt } : {},
              ...parsed.cookie ? { cookie: parsed.cookie } : {},
              ...parsed.userId ? { userId: parsed.userId } : {}
            }
          } : {},
          ...parsed.apiKey ? { apiKey: parsed.apiKey } : {}
        });
        logger.info("credentials.curl", `\u7AD9\u70B9 ${siteId} \u5DF2\u4ECE cURL \u66F4\u65B0\u51ED\u636E`, siteId);
      }
      const fresh = await store.require(siteId);
      return jsonResponse({
        parsed: {
          origin: parsed.origin ?? null,
          hasAccessToken: !!parsed.accessToken,
          hasCookie: !!parsed.cookie,
          userId: parsed.userId ?? null,
          hasApiKey: !!parsed.apiKey,
          hasRefreshToken: !!refreshToken,
          adapterHint: parsed.adapterHint ?? null,
          bearer: bearerSite,
          warnings
        },
        site: await decorate(fresh)
      }, headers);
    }
    if (parts[1] === "sites" && parts[2] === "drafts") {
      if (parts[3] === undefined) {
        if (method === "GET")
          return jsonResponse({ drafts: await draftStore.list() }, headers);
        return jsonError(405, "method_not_allowed", "\u4EC5\u652F\u6301 GET /api/sites/drafts", undefined, headers);
      }
      const draftId = decodeURIComponent(parts[3]);
      if (parts[4] === "confirm" && method === "POST") {
        const draft = await draftStore.get(draftId);
        if (!draft)
          return jsonError(404, "draft_not_found", `\u8349\u7A3F ${draftId} \u4E0D\u5B58\u5728`, undefined, headers);
        const cred = await draftStore.credential(draftId);
        const body = await readBody(request);
        const siteType = typeof body.siteType === "string" && body.siteType.trim() ? body.siteType.trim() : draft.siteType;
        if (!ID_RE.test(siteType) || isAdapterMissing(siteType)) {
          return jsonError(400, "invalid_siteType", `siteType \u53D6\u503C\u975E\u6CD5\u6216\u672A\u6CE8\u518C\uFF1A${siteType}`, undefined, headers);
        }
        const mgmt = {
          ...cred.cookie ? { cookie: cred.cookie } : {},
          ...cred.bearerToken ? { bearerToken: cred.bearerToken } : {},
          ...cred.refreshToken ? { refreshToken: cred.refreshToken } : {},
          ...cred.userId ? { userId: cred.userId } : {}
        };
        const created = await store.create({
          id: draft.id,
          name: body.name ?? draft.name,
          origin: draft.origin,
          siteType,
          deployTarget: body.deployTarget ?? "local_only",
          checkinMode: body.checkinMode ?? "manual_link",
          confirmMultiIp: body.confirmMultiIp === true,
          ...typeof body.proxyUrl === "string" ? { proxyUrl: body.proxyUrl } : {},
          ...Object.keys(mgmt).length ? { mgmt } : {}
        });
        await applyProxyAuth({ siteId: draft.id }, body);
        await draftStore.remove(draft.id);
        logger.info("draft.confirm", `\u8349\u7A3F ${draft.id} \u5DF2\u786E\u8BA4\u5E76\u5EFA\u7AD9`, draft.id);
        return jsonResponse({ created: true, site: await decorate(created) }, headers, 201);
      }
      if (parts[4] === undefined && method === "DELETE") {
        const removed = await draftStore.remove(draftId);
        if (!removed)
          return jsonError(404, "draft_not_found", `\u8349\u7A3F ${draftId} \u4E0D\u5B58\u5728`, undefined, headers);
        return jsonResponse({ removed: true, id: draftId }, headers);
      }
      return jsonError(404, "not_found", "Not found", undefined, headers);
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
        await applyProxyAuth({ siteId: id }, body);
        return jsonResponse({ site: await decorate(view) }, headers);
      }
      if (sub === undefined && method === "DELETE") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        await store.remove(id);
        await store.updateVault((data) => {
          if (data.proxyAuth?.bySite)
            delete data.proxyAuth.bySite[id];
          return data;
        });
        await unlink4(refreshLockPath(paths, id)).catch(() => {});
        return jsonResponse({ ok: true, id }, headers);
      }
      if (sub === "checkin" && parts[4] === undefined && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const dryRun = body.dryRun !== false;
        if (dryRun) {
          if (site.checkinMode === "none") {
            return jsonError(409, "checkin_disabled", "\u8BE5\u7AD9\u70B9 checkinMode=none\uFF0C\u4E0D\u6267\u884C\u7B7E\u5230", undefined, headers);
          }
          const result = await dryRunSite(ctx, site);
          return jsonResponse({ result, site: await decorate(site) }, headers);
        }
        if (site.checkinMode === "browser_assist") {
          return jsonError(409, "use_checkin_assist", "\u8BE5\u7AD9\u70B9\u4E3A\u6D4F\u89C8\u5668\u8F85\u52A9\u7B7E\u5230\uFF1B\u8BF7\u6253\u5F00\u7B7E\u5230\u9875\uFF0C\u5B8C\u6210\u540E\u70B9\u786E\u8BA4", undefined, headers);
        }
        if (site.checkinMode === "manual_link") {
          return jsonError(409, "use_manual_checkin", "\u8BE5\u7AD9\u70B9\u4E3A\u624B\u52A8\u7B7E\u5230\uFF1B\u8BF7\u6253\u5F00\u7B7E\u5230\u9875\u540E\u70B9\u4EBA\u5DE5\u6253\u5361", undefined, headers);
        }
        if (site.checkinMode === "none") {
          return jsonError(409, "checkin_disabled", "\u8BE5\u7AD9\u70B9 checkinMode=none\uFF0C\u4E0D\u6267\u884C\u7B7E\u5230", undefined, headers);
        }
        const result = await httpCheckin(ctx, site, "manual", noteOf(body));
        return jsonResponse({ result, site: await decorate(site) }, headers);
      }
      if (sub === "checkin" && parts[4] === "assist" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        if (site.checkinMode !== "browser_assist") {
          return jsonError(409, "checkin_mode_not_browser", "\u53EA\u6709 browser_assist \u7AD9\u70B9\u9700\u8981\u6D4F\u89C8\u5668\u8F85\u52A9\u7B7E\u5230", undefined, headers);
        }
        await refreshCtxSettings();
        const launch = await launchAssist(paths, ctx.settings, site.origin + (site.checkinPage ?? "/console/personal"));
        await persistBrowserKind(launch.kind);
        return jsonResponse({ launch }, headers);
      }
      if (sub === "checkin" && parts[4] === "confirm" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const result = await confirmBrowserCheckin(ctx, site, noteOf(body));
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
        try {
          const balance = await store.withSiteAuth(id, (cred) => balanceFor(ctx, site, cred));
          return jsonResponse({ balance, site: await decorate(site) }, headers);
        } catch (err) {
          await markAuthFailure(id, err);
          throw err;
        }
      }
      if (sub === "tokens" && parts[4] === undefined && method === "GET") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        try {
          const tokens = await store.withSiteAuth(id, (cred) => getTokens(ctx, site, cred));
          return jsonResponse({ tokens }, headers);
        } catch (err) {
          await markAuthFailure(id, err);
          throw err;
        }
      }
      if (sub === "tokens" && parts[4] && parts[5] === "key" && (method === "GET" || method === "POST")) {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const tokenId = decodeURIComponent(parts[4]);
        try {
          const key = await store.withSiteAuth(id, (cred) => getTokenKey(ctx, site, cred, tokenId));
          let applied = false;
          if (method === "POST" && body.apply === true) {
            await store.update(id, { apiKey: key });
            applied = true;
            logger.info("tokens.key", `\u7AD9\u70B9 ${id} \u5DF2\u5C06\u9009\u4E2D\u7684\u4EE4\u724C\u5199\u5165 apiKey`, id);
          }
          const fresh = applied ? await store.require(id) : null;
          return jsonResponse({ tokenId, key, applied, ...fresh ? { site: await decorate(fresh) } : {} }, headers);
        } catch (err) {
          await markAuthFailure(id, err);
          throw err;
        }
      }
      if (sub === "models" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        try {
          const result = await store.withApiKey(id, (key) => fetchModels(ctx, site, key));
          if (result.status === 401 || result.status === 403)
            await store.markAuth(id, "apikey_invalid");
          else if (result.ok && site.authStatus === "apikey_invalid")
            await store.markAuth(id, null);
          const fresh = await store.require(id);
          return jsonResponse({ result, catalog: await getCatalog(ctx, id), site: await decorate(fresh) }, headers);
        } catch (err) {
          await markAuthFailure(id, err);
          throw err;
        }
      }
      if (sub === "browser" && parts[4] === "login" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        await refreshCtxSettings();
        const launch = await launchLogin(paths, ctx.settings, site.origin);
        await persistBrowserKind(launch.kind);
        return jsonResponse({ launch }, headers);
      }
      if (sub === "browser" && parts[4] === "close" && method === "POST") {
        await closeLoginBrowser(paths);
        return jsonResponse({ ok: true }, headers);
      }
      if (sub === "open" && method === "POST") {
        if (!site)
          return jsonError(404, "site_not_found", `\u7AD9\u70B9 ${id} \u4E0D\u5B58\u5728`, undefined, headers);
        const target = body.target === "checkin" ? "checkin" : body.target === "site" ? "site" : "";
        if (!target)
          return jsonError(400, "open_target_invalid", "target \u5FC5\u987B\u662F checkin \u6216 site", undefined, headers);
        const base = target === "checkin" ? site.origin + (site.checkinPage ?? "/console/personal") : site.origin;
        const checked = parseHttpUrl(base, { requireHttps: true, allowPrivate: false });
        if (checked.issue || !checked.url) {
          return jsonError(400, "open_url_invalid", `\u94FE\u63A5\u4E0D\u53EF\u6253\u5F00\uFF1A${checked.issue}`, undefined, headers);
        }
        await openExternal(checked.url.toString());
        return jsonResponse({ ok: true, opened: checked.url.toString() }, headers);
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
        const raw = await readFile7(target, "utf8").catch(() => null);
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
      const hasProxyAuth = await store.readVault((d) => !!d.proxyAuth?.global);
      return jsonResponse({ settings: await settingsNow(), hasRemoteToken, hasProxyAuth }, headers);
    }
    if (path === "/api/settings" && method === "PUT") {
      const body = await readBody(request);
      const settingsBody = isPlainObject(body.settings) ? body.settings : body;
      const next = await saveSettings(paths.settings, settingsBody);
      ctx.settings = next;
      await applyProxyAuth({ global: true }, settingsBody);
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
      const hasProxyAuth = await store.readVault((d) => !!d.proxyAuth?.global);
      return jsonResponse({ settings: next, hasRemoteToken, hasProxyAuth }, headers);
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
        const catalog = await getCatalog(ctx, id);
        let models = catalog.models;
        await store.withApiKey(id, async (key) => {
          if (!models.length) {
            const result = await fetchModels(ctx, site, key);
            models = result.models;
          }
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
      const ready = await isRemoteReady(site);
      if (!ready.ok) {
        const status = ready.code === "remote_base_url_invalid" ? 400 : 409;
        return jsonError(status, ready.code ?? "remote_not_ready", ready.message ?? "\u8FDC\u7AEF\u672A\u5C31\u7EEA", undefined, headers);
      }
      const creds = await store.readVault((d) => ({
        key: d.sites[id]?.apiKey ?? "",
        token: d.remoteToken ?? ""
      }));
      if (!creds.token)
        return jsonError(400, "remote_token_missing", "\u672A\u914D\u7F6E X-Welfare-Token", undefined, headers);
      assertApiKeyFound(creds.key, id);
      const result = await syncSite({ logger, fetchImpl, settings: ctx.settings, openTunnel: opts.openTunnel }, site, creds.key, ready.models ?? [], creds.token);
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
        plugin: { name: "magpie-welfare-hub", version: "3.7.0" }
      }, headers);
    }
    return jsonError(404, "not_found", `\u672A\u77E5\u63A5\u53E3 ${method} ${path}`, undefined, headers);
  }
  async function asset(name, type, headers) {
    const file = join4(pageRoot, name);
    try {
      const data = await readFile7(file);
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
      data.uiToken = randomBytes3(32).toString("base64url");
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
    "Access-Control-Allow-Headers": "Content-Type, X-Plugin-Token, X-Extension-Token",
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
function slugFromOrigin(origin) {
  let host = "";
  try {
    host = new URL(origin).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    host = "";
  }
  let s = host.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  if (!s)
    s = "site";
  if (s.length < 2)
    s = (s + "site").slice(0, 32);
  if (!/^[a-z0-9]/.test(s))
    s = ("s" + s).slice(0, 32);
  return s;
}
function buildDraftFields(rules, sources, hasCookie) {
  const fields = [];
  const seen = new Set;
  for (const rule of rules) {
    const key = rule.as;
    const id = `${key}|${rule.area}|${rule.path}`;
    if (seen.has(id))
      continue;
    seen.add(id);
    const src = sources[key];
    fields.push({
      key,
      sourcePath: `${rule.area}:${rule.path}`,
      present: !!src && src.area === rule.area && src.path === rule.path
    });
  }
  fields.push({ key: "cookie", sourcePath: "cookie", present: hasCookie });
  return fields;
}
function hostAllowed(hostHeader) {
  if (!hostHeader)
    return false;
  const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}
function isExtensionOrigin(origin) {
  return !!origin && /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
}
function originAllowed(origin, request, extensionOrigin = "") {
  if (!origin || origin === "null")
    return true;
  try {
    const o = new URL(origin);
    if (o.protocol === "chrome-extension:" || o.protocol === "moz-extension:") {
      return !!extensionOrigin && origin === extensionOrigin;
    }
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
function sanitizeOrigin(origin) {
  if (!origin)
    return "(none)";
  const clean = origin.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120);
  return clean || "(none)";
}
function tokensEqual(supplied, expected) {
  if (!supplied || !expected)
    return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    timingSafeEqual2(createHash3("sha256").update(a).digest(), createHash3("sha256").update(b).digest());
    return false;
  }
  return timingSafeEqual2(a, b);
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
  const file = join4(pageRoot, "app.html");
  const raw = await readFile7(file, "utf8");
  return raw.replaceAll("__PLUGIN_NONCE__", escapeHtml(nonce));
}
function escapeHtml(s) {
  const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return s.replace(/[&<>"']/g, (c) => map[c] ?? c);
}
async function findPageDir() {
  const candidates = [
    join4(import.meta.dir, "..", "page"),
    join4(import.meta.dir, "..", "..", "page"),
    join4(process.cwd(), "page")
  ];
  for (const dir of candidates) {
    try {
      await access4(join4(dir, "app.html"));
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
    starting = createApp({ port: configuredPort(options) }).catch((err) => {
      starting = null;
      throw err;
    });
  }
  return starting;
}
function configuredPort(options = {}) {
  const raw = Number(options.port ?? process.env.MAGPIE_WELFARE_HUB_PORT ?? 4391);
  return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : 4391;
}
async function healthyService(port, fetchImpl = fetch, timeoutMs = 1500) {
  if (!Number.isInteger(port) || port < 1)
    return false;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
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
var activeWatchdog = null;
function watchAttachedService(port, opts = {}) {
  const intervalMs = Math.max(50, opts.intervalMs ?? 2000);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const create = opts.create ?? ((p) => createApp({ port: p }));
  let misses = 0;
  let stopped = false;
  const timer = setInterval(async () => {
    if (stopped || starting)
      return;
    if (await healthyService(port, fetchImpl)) {
      misses = 0;
      return;
    }
    misses += 1;
    if (misses < 2)
      return;
    misses = 0;
    try {
      const app = await create(port);
      if (stopped) {
        await app.close().catch(() => {});
        return;
      }
      starting = Promise.resolve(app);
      stop();
      console.warn(`[welfare-hub] took over 127.0.0.1:${port} after the previous Service exited`);
      opts.onTakeover?.(app);
    } catch {
      starting = null;
    }
  }, intervalMs);
  try {
    timer.unref?.();
  } catch {}
  function stop() {
    if (stopped)
      return;
    stopped = true;
    clearInterval(timer);
    if (activeWatchdog === stop)
      activeWatchdog = null;
  }
  activeWatchdog = stop;
  return stop;
}
function stopActiveWatchdog() {
  activeWatchdog?.();
  activeWatchdog = null;
  starting = null;
}
var plugin = {
  id: "magpie-welfare-hub",
  async server(_input, options) {
    try {
      await startService(options ?? {});
      return {};
    } catch (err) {
      const port = configuredPort(options ?? {});
      if (await healthyService(port)) {
        console.warn(`[welfare-hub] attaching to the existing Service on 127.0.0.1:${port}`);
        if (!activeWatchdog)
          watchAttachedService(port);
        return {};
      }
      console.error(`[welfare-hub] service start failed: ${redact(String(err?.stack ?? err))}`);
      throw err;
    }
  }
};
var service_default = plugin;
export {
  configuredPort,
  service_default as default,
  healthyService,
  startService,
  stopActiveWatchdog,
  watchAttachedService
};
