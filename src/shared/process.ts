import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

export interface RunOptions {
  stdin?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  cwd?: string;
}

const isBun = typeof (globalThis as any).Bun !== "undefined";

/**
 * Run a program with array arguments only. Never uses a shell. Enforces a
 * hard timeout and always returns a result instead of throwing.
 */
export async function runProcess(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  if (isBun) return runBun(cmd, args, opts, timeoutMs);
  return runNode(cmd, args, opts, timeoutMs);
}

async function runBun(cmd: string, args: string[], opts: RunOptions, timeoutMs: number): Promise<RunResult> {
  const Bun = (globalThis as any).Bun;
  let proc: any;
  try {
    proc = Bun.spawn({
      cmd: [cmd, ...args],
      stdin: opts.stdin !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...(opts.env ?? {}) },
      cwd: opts.cwd,
      windowsHide: true,
    });
  } catch (err: any) {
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
  (timer as any).unref?.();

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: Number(code ?? -1), stdout, stderr, timedOut };
  } catch (err: any) {
    return { code: -1, stdout: "", stderr: "", timedOut, spawnError: String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}

function runNode(cmd: string, args: string[], opts: RunOptions, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        env: { ...process.env, ...(opts.env ?? {}) },
        cwd: opts.cwd,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err: any) {
      resolve({ code: -1, stdout: "", stderr: "", timedOut: false, spawnError: String(err?.message ?? err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    timer.unref?.();
    if (opts.stdin !== undefined) child.stdin?.end(opts.stdin);
    else child.stdin?.end();
    child.on("error", (err: any) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr, timedOut, spawnError: String(err?.message ?? err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: Number(code ?? -1), stdout, stderr, timedOut });
    });
  });
}
