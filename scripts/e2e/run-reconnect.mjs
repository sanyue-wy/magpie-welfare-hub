// scripts/e2e/run-reconnect.mjs — case 16: the page must heal itself when the
// Service dies and comes back.
//
// Run with:
//   ego-browser nodejs -e "await import('file:///C:/.../scripts/e2e/run-reconnect.mjs')"
//
// The kill/restart is driven from here, but only against the isolated 14391
// instance: the PID is resolved from netstat, its command line must be
// `standalone.ts`, and the port must not be 4391. The real Service is never
// touched.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 14391;
const BASE = `http://127.0.0.1:${PORT}/`;
// ego's nodejs runner does not inherit the shell environment, so fall back to
// the marker file the shell writes when it starts the isolated instance.
const markerFile = join(tmpdir(), "wh-e2e-current.txt");
const rawDir =
  process.env.MAGPIE_WELFARE_HUB_DATA_DIR ||
  (existsSync(markerFile) ? readFileSync(markerFile, "utf8").trim() : "");
// The shell writes Git-Bash paths (`/c/Users/...`); Windows tools want `C:/...`.
const DATA_DIR = rawDir.replace(/^\/([a-zA-Z])\//, "$1:/");
const BUN = process.env.MAGPIE_BUN || "C:\\Users\\wy\\.cache\\magpie\\bun\\1.4.5\\magpie-bun.exe";
const PROJECT = "C:\\Users\\wy\\Desktop\\scripts\\mgpie-TokenHub";

if (PORT === 4391) throw new Error("refusing to run against the real Service");
if (!DATA_DIR) throw new Error("MAGPIE_WELFARE_HUB_DATA_DIR is not set; refusing to kill a Service");
if (!/wh-e2e-/.test(DATA_DIR)) throw new Error("data dir does not look like an isolated e2e dir: " + DATA_DIR);

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function listenerPid() {
  const out = execFileSync("netstat", ["-ano"], { encoding: "utf8" });
  const line = out
    .split(/\r?\n/)
    .find((l) => /LISTENING/.test(l) && new RegExp(`127\\.0\\.0\\.1:${PORT}\\s`).test(l));
  return line ? Number(line.trim().split(/\s+/).pop()) : 0;
}

function commandLine(pid) {
  const out = execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
    ],
    { encoding: "utf8" },
  );
  return out.trim();
}

async function waitConn(page, predicate, timeout) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const text = await page.evaluate(() => (document.querySelector("#conn") || {}).textContent || "");
    if (predicate(text)) return text;
    await page.waitForTimeout(300);
  }
  const text = await page.evaluate(() => (document.querySelector("#conn") || {}).textContent || "");
  throw new Error(`timed out waiting for #conn; last="${text}"`);
}

const task = await taskSpace("welfare hub reconnect");
const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));

await page.goto(BASE, { timeout: 20000 });
await waitConn(page, (t) => t === "已连接", 25000);
record("16a 连接已建立", true, "已连接");

// --- kill the isolated instance -------------------------------------------
const pid = listenerPid();
assert(pid > 0, "no listener on " + PORT);
const cmd = commandLine(pid);
assert(/standalone\.ts/.test(cmd), "PID " + pid + " is not the standalone test instance: " + cmd);
execFileSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore" });
record("16b 杀掉 14391", true, `PID ${pid}`);

const pending = await waitConn(page, (t) => /等待|重连|连接失败|不可达/.test(t), 30000);
record("16c 页面进入等待态", true, pending);

// --- restart the isolated instance ----------------------------------------
const child = spawn(BUN, ["src/service/standalone.ts"], {
  cwd: PROJECT,
  env: {
    ...process.env,
    MAGPIE_WELFARE_HUB_PORT: String(PORT),
    MAGPIE_WELFARE_HUB_DATA_DIR: DATA_DIR,
    MAGPIE_WELFARE_HUB_NO_CATCHUP: "1",
  },
  detached: true,
  stdio: "ignore",
});
child.unref();
record("16d 重启 14391", true, `PID ${child.pid}`);

const healed = await waitConn(page, (t) => t === "已连接", 45000);
const recoverAt = await page.evaluate(() => sessionStorage.getItem("welfare-recover-at") || "");
assert(recoverAt, "page reconnected without recording welfare-recover-at");
record("16e 自动重连回已连接", true, `recover-at=${recoverAt}`);

await task.finish({ keep: [] });
const failed = results.filter((r) => !r.ok);
console.log("\n" + JSON.stringify({ total: results.length, failed: failed.length, results }, null, 1));
if (failed.length) process.exitCode = 1;
