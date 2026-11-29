import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";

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
