import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";
import { Vault } from "../src/shared/vault.ts";

const exec = promisify(execFile);

function runNode(cmd: string, args: string[], env: Record<string, string>) {
  return exec(cmd, args, {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, ...env },
    timeout: 90_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e) => ({ code: Number(e.code ?? 1), stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") }),
  );
}

describe("independent CLI entry", () => {
  test("src/cli/checkin.ts runs with an empty data dir and exits 0", async () => {
    const dir = await tempDir("wh-cli-");
    const r = await runNode(process.execPath, ["src/cli/checkin.ts", "--dry-run"], {
      MAGPIE_WELFARE_HUB_DATA_DIR: dir,
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("dryRun");
    const log = await readFile(join(dir, "checkin-task.log"), "utf8");
    expect(log).toContain("dryRun");
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
  }, 90_000);

  test("default (non-dry) CLI run also exits 0 with no sites", async () => {
    const dir = await tempDir("wh-cli-");
    const r = await runNode(process.execPath, ["src/cli/checkin.ts"], {
      MAGPIE_WELFARE_HUB_DATA_DIR: dir,
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("自动补签");
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
  }, 90_000);

  test("a v1 vault makes the CLI exit 3 read-only without migrating", async () => {
    const dir = await tempDir("wh-cli-v1-");
    const vaultPath = join(dir, "vault.bin");
    const legacy = new Vault(vaultPath, join(dir, "vault.bin.bak"));
    await (legacy as any).writeData({
      version: 1,
      siteKeys: { old: "sk-old-cli-secret" },
      remoteToken: "remote-old",
    });
    const before = await readFile(vaultPath, "utf8");
    try {
      const r = await runNode(process.execPath, ["src/cli/checkin.ts"], {
        MAGPIE_WELFARE_HUB_DATA_DIR: dir,
      });
      expect(r.code).toBe(3);
      expect(r.stderr).toContain("v1");
      expect(await readFile(vaultPath, "utf8")).toBe(before);
      expect(await stat(join(dir, "vault.v1.bak")).catch(() => null)).toBeNull();
      const taskLog = await readFile(join(dir, "checkin-task.log"), "utf8");
      expect(taskLog).toContain("只读退出");
      expect(taskLog).not.toContain("sk-old-cli-secret");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);

  test("PowerShell wrapper finds Magpie's bundled bun and writes the task log", async () => {
    const dir = await tempDir("wh-ps-");
    const r = await runNode(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(import.meta.dir, "..", "scripts", "run-checkin.ps1"),
        "-DryRun",
      ],
      {
        APPDATA: dir,
        MAGPIE_WELFARE_HUB_DATA_DIR: dir,
      },
    );
    expect(r.code).toBe(0);
    const log = await readFile(join(dir, "checkin-task.log"), "utf8");
    expect(log).toContain("magpie-bun.exe");
    expect(log).toContain("dryRun");
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
  }, 120_000);
});
