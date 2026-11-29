import { readFile } from "node:fs/promises";
import type { Site } from "../shared/types.ts";
import type { RunResult } from "../shared/process.ts";
import { runProcess } from "../shared/process.ts";
import { redact } from "../shared/redact.ts";
import { Logger } from "../shared/log.ts";
import { ApiError } from "./store.ts";

export interface ProviderRow {
  id: string;
  name: string;
  enabled: boolean;
  models: string;
}

export interface ProviderList {
  raw: string;
  providers: ProviderRow[];
}

export type CliRunner = (
  args: string[],
  opts?: { stdin?: string },
) => Promise<RunResult>;

export interface MagpieCliDeps {
  logger: Logger;
  timeoutMs: number;
  runner?: CliRunner;
  stubFixture?: string;
}

const ID_LIKE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const HOST_LIKE = /[.:]/;

export class MagpieCli {
  private readonly runner: CliRunner;

  constructor(private readonly deps: MagpieCliDeps) {
    this.runner = deps.runner ?? this.realRunner();
  }

  private realRunner(): CliRunner {
    if (this.deps.stubFixture || process.env.MAGPIE_CLI_STUB === "1") {
      return async (args) => this.stubRun(args);
    }
    return (args, opts) =>
      runProcess("magpie", args, {
        stdin: opts?.stdin,
        timeoutMs: this.deps.timeoutMs,
      });
  }

  async providers(): Promise<ProviderList> {
    const result = await this.run(["providers"]);
    const raw = redact(result.stdout);
    return { raw, providers: parseProviders(result.stdout) };
  }

  async add(site: Site, key: string, models: string[]): Promise<void> {
    const protoArg =
      site.proto === "anthropic"
        ? `anthropic=${site.baseUrl}`
        : site.proto === "gemini"
          ? `gemini=${site.baseUrl}`
          : `url=${site.baseUrl}`;
    const args = [
      "provider",
      "add",
      /^-/.test(site.name) ? site.id : site.name,
      `id=${site.id}`,
      protoArg,
      `key=${key}`,
      ...(models.length ? [`models=${models.join(",")}`] : []),
    ];
    // Keys cannot go through stdin for `provider add` in the measured CLI
    // (magpie 0.1.5085). Logs always show the redacted command only.
    const result = await this.run(args);
    if (!result || result.code !== 0) {
      throw new ApiError(502, "magpie_add_failed", `magpie provider add 失败：${this.errText(result)}`);
    }
    this.deps.logger.info("magpie.add", `已加入本机 Magpie：${site.id}`);
  }

  async remove(id: string): Promise<void> {
    const result = await this.run(["provider", "rm", id]);
    if (!result || result.code !== 0) {
      throw new ApiError(502, "magpie_rm_failed", `magpie provider rm 失败：${this.errText(result)}`);
    }
    this.deps.logger.info("magpie.remove", `已从本机 Magpie 移除：${id}`);
  }

  /** Newer key update path: key travels on stdin, not argv. */
  async setKey(id: string, key: string): Promise<void> {
    const result = await this.run(["provider", "keys", id, "add", "-"], { stdin: key });
    if (!result || result.code !== 0) {
      throw new ApiError(502, "magpie_key_failed", `magpie provider keys 失败：${this.errText(result)}`);
    }
  }

  async test(id: string): Promise<{ ok: boolean; output: string }> {
    const result = await this.run(["provider", "test", id]);
    return { ok: result.code === 0, output: redact(`${result.stdout}\n${result.stderr}`).trim() };
  }

  async models(id: string): Promise<string> {
    const result = await this.run(["provider", "models", id]);
    return redact(result.stdout).trim();
  }

  private async run(args: string[], opts?: { stdin?: string }): Promise<RunResult> {
    try {
      const result = await this.runner(args, opts);
      if (result.timedOut) {
        throw new ApiError(504, "magpie_timeout", `magpie ${redact(args[0])} 超时（${this.deps.timeoutMs}ms）`);
      }
      if (result.spawnError) {
        throw new ApiError(502, "magpie_spawn_failed", `无法启动 magpie：${result.spawnError}`);
      }
      return result;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(502, "magpie_failed", `magpie 调用失败：${redact(String((err as any)?.message ?? err))}`);
    }
  }

  private errText(result: RunResult | undefined): string {
    if (!result) return "无结果";
    return redact((result.stderr || result.stdout || `exit ${result.code}`).trim()).slice(0, 400);
  }

  private async stubRun(args: string[]): Promise<RunResult> {
    const path = this.deps.stubFixture ?? process.env.MAGPIE_CLI_STUB_FIXTURE ?? "";
    if (!path) {
      return { code: 1, stdout: "", stderr: "MAGPIE_CLI_STUB=1 但未提供 MAGPIE_CLI_STUB_FIXTURE" };
    }
    let fixture: Record<string, { code?: number; stdout?: string; stderr?: string }> = {};
    try {
      fixture = JSON.parse(await readFile(path, "utf8"));
    } catch (err: any) {
      return { code: 1, stdout: "", stderr: `桩夹具读取失败：${err?.message ?? err}` };
    }
    const key = args[0] === "provider" ? `provider:${args[1] ?? ""}` : args[0];
    const entry = fixture[key] ?? fixture["*"];
    if (!entry) {
      return { code: 1, stdout: "", stderr: `桩没有定义 ${key}；参数：${redact(args.join(" "))}` };
    }
    if (entry.code === 0 || entry.code === undefined) {
      if (args[0] === "provider" && args[1] === "add") {
        const bad = args.slice(3).filter((a) => !/^[a-z]+(\.\S+)?=/.test(a));
        if (bad.length) return { code: 1, stdout: "", stderr: `桩参数校验失败：${redact(bad.join(" "))}` };
      }
    }
    return { code: entry.code ?? 0, stdout: entry.stdout ?? "", stderr: entry.stderr ?? "", timedOut: false };
  }
}

export function parseProviders(text: string): ProviderRow[] {
  const rows: ProviderRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^usage:|^magpie:/.test(line.trim())) continue;
    const tokens = line.trim().split(/\s+/);
    let idIndex = -1;
    for (let i = 1; i < tokens.length - 1; i++) {
      if (ID_LIKE.test(tokens[i]) && HOST_LIKE.test(tokens[i + 1])) {
        idIndex = i;
        break;
      }
    }
    if (idIndex === -1) continue;
    const id = tokens[idIndex];
    const nameTokens = tokens.slice(0, idIndex);
    while (nameTokens.length && ["custom", "preset"].includes(nameTokens[nameTokens.length - 1].toLowerCase())) {
      nameTokens.pop();
    }
    const enabled = line.includes("●");
    const modelsMatch = /(\d+(?:\s+of\s+\d+)?\s+models?)/i.exec(line);
    rows.push({
      id,
      name: nameTokens.join(" ") || id,
      enabled,
      models: modelsMatch?.[1] ?? "",
    });
  }
  return rows;
}
