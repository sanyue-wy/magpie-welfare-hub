import { createConnection } from "node:net";
import type { Site, Settings } from "../shared/types.ts";
import { httpRequest, parseJsonBody, diagnostic } from "../shared/http.ts";
import { parseHttpUrl } from "../shared/validate.ts";
import { redact } from "../shared/redact.ts";
import { ApiError } from "./store.ts";
import { Logger } from "../shared/log.ts";

export interface TunnelHandle {
  baseUrl: string;
  close(): Promise<void>;
}

export interface RemoteDeps {
  logger: Logger;
  fetchImpl: typeof fetch;
  settings: Settings;
  /** Injectable for tests; defaults to a real ssh tunnel. */
  openTunnel?: (settings: Settings) => Promise<TunnelHandle>;
}

export interface SyncResult {
  ok: boolean;
  id: string;
  action?: string;
  status: number;
  message: string;
}

export async function withRemote<T>(
  deps: RemoteDeps,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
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

export async function syncSite(
  deps: RemoteDeps,
  site: Site,
  key: string,
  models: string[],
  token: string,
): Promise<SyncResult> {
  const target = parseHttpUrl(site.baseUrl, { requireHttps: true });
  if (target.issue || !target.url) {
    throw new ApiError(400, "remote_base_url_invalid", `远端推送要求 https 公网地址：${target.issue}`);
  }
  if (!models.length) {
    throw new ApiError(400, "no_models", "没有可推送的模型，请先拉取模型列表");
  }
  return withRemote(deps, async (baseUrl) => {
    const body = {
      id: site.remoteId,
      name: site.name,
      baseUrl: site.baseUrl.replace(/\/+$/, ""),
      apiKey: key,
      proto: site.proto,
      models,
      connect: deps.settings.remote.connect,
    };
    const outcome = await httpRequest(`${baseUrl}/api/channels/sync`, {
      fetchImpl: deps.fetchImpl,
      method: "POST",
      timeoutMs: deps.settings.remote.timeoutMs,
      headers: {
        "X-Welfare-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      proxyUrl: deps.settings.proxyUrl ?? "",
    });
    // Never log the request body: it carries the site key.
    const diag = describeRemoteFailure(outcome.status, outcome);
    if (!outcome.ok || diag) {
      deps.logger.warn("remote.sync.fail", `站点 ${site.id} 推送失败：HTTP ${outcome.status} ${diag ?? ""}`, site.id);
      throw new ApiError(502, "remote_sync_failed", `远端推送失败（HTTP ${outcome.status}）：${diag ?? "未知错误"}`);
    }
    const parsed = parseJsonBody(outcome.body) as any;
    const action = typeof parsed?.action === "string" ? parsed.action : undefined;
    deps.logger.info("remote.sync.ok", `站点 ${site.id} 已推送远端${action ? `（${action}）` : ""}`, site.id);
    return { ok: true, id: site.remoteId, action, status: outcome.status, message: "远端同步成功" };
  });
}

export async function removeRemote(
  deps: RemoteDeps,
  remoteId: string,
  token: string,
): Promise<SyncResult> {
  return withRemote(deps, async (baseUrl) => {
    const outcome = await httpRequest(`${baseUrl}/api/sites/${encodeURIComponent(remoteId)}`, {
      fetchImpl: deps.fetchImpl,
      method: "DELETE",
      timeoutMs: deps.settings.remote.timeoutMs,
      headers: { "X-Welfare-Token": token },
      proxyUrl: deps.settings.proxyUrl ?? "",
    });
    if (outcome.status === 404) {
      deps.logger.info("remote.remove.ok", `远端已不存在 ${remoteId}，幂等成功`);
      return { ok: true, id: remoteId, status: 404, message: "远端已不存在，视为成功" };
    }
    if (outcome.status === 409) {
      throw new ApiError(
        409,
        "remote_preset",
        "该站点是远端预设渠道，不能删除；仅支持断开或清空 Key。",
      );
    }
    const diag = describeRemoteFailure(outcome.status, outcome);
    if (!outcome.ok || diag) {
      throw new ApiError(502, "remote_remove_failed", `远端移除失败（HTTP ${outcome.status}）：${diag ?? "未知错误"}`);
    }
    deps.logger.info("remote.remove.ok", `已从远端移除 ${remoteId}`);
    return { ok: true, id: remoteId, status: outcome.status, message: "远端移除成功" };
  });
}

/** Open the ssh tunnel, wait until the local port accepts connections. */
export async function openSshTunnel(settings: Settings): Promise<TunnelHandle> {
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
    sshHost,
  ];
  const Bun = (globalThis as any).Bun;
  if (!Bun?.spawn) throw new ApiError(500, "tunnel_unsupported", "当前运行时不能启动 ssh 进程");
  let proc: any;
  try {
    proc = Bun.spawn({
      cmd: ["ssh", ...args],
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    });
  } catch (err: any) {
    throw new ApiError(502, "tunnel_spawn_failed", `无法启动 ssh：${err?.message ?? err}`);
  }
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      proc.kill();
    } catch {}
    await Promise.race([
      proc.exited,
      new Promise((r) => setTimeout(r, 3_000)),
    ]).catch(() => {});
  };

  try {
    await waitForPort(localPort, timeoutMs);
  } catch (err: any) {
    await close();
    const stderr = await new Response(proc.stderr).text().catch(() => "");
    throw new ApiError(
      502,
      "tunnel_failed",
      `ssh 隧道未就绪（${sshHost}: ${localPort}→${remotePort}）：${redact(stderr || err?.message || err).slice(0, 300)}`,
    );
  }
  return { baseUrl: `http://127.0.0.1:${localPort}`, close };
}

function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + Math.min(timeoutMs, 15_000);
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = createConnection({ host: "127.0.0.1", port });
      const done = (err?: Error) => {
        socket.destroy();
        if (!err) return resolve();
        if (Date.now() >= deadline) return reject(err);
        setTimeout(attempt, 200).unref?.();
      };
      socket.setTimeout(1_000);
      socket.once("connect", () => done());
      socket.once("timeout", () => done(new Error("连接超时")));
      socket.once("error", (err) => done(err));
    };
    attempt();
  });
}

function assertTunnelBase(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ApiError(400, "tunnel_base_invalid", "现有隧道地址不是合法 URL");
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new ApiError(400, "tunnel_base_insecure", "X-Welfare-Token 只允许发往本机 http 隧道或 https 地址");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ApiError(400, "tunnel_base_invalid", "现有隧道地址必须是不带路径/凭据的 origin");
  }
}

function describeRemoteFailure(status: number, outcome: { body?: string }): string | null {
  const diag = outcome.body ? diagnostic({
    status,
    ok: status >= 200 && status < 300,
    body: outcome.body,
    headers: {},
    redirected: false,
  }) : null;
  let message = "";
  try {
    const parsed = JSON.parse(outcome.body ?? "");
    message = typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message ?? parsed?.message ?? "";
  } catch {}
  if (status === 401 || status === 403) return `鉴权失败：X-Welfare-Token 无效或无权限${message ? `（${redact(message)}）` : ""}`;
  if (status === 409) return `远端预设渠道限制${message ? `（${redact(message)}）` : ""}`;
  if (status >= 500) return `远端内部错误${message ? `：${redact(message)}` : ""}`;
  return diag ?? (message ? redact(message) : null);
}
