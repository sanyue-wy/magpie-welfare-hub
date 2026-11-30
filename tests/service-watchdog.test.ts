import { afterEach, describe, expect, test } from "bun:test";
import type { WelfareApp } from "../src/service/app.ts";
import {
  healthyService,
  stopActiveWatchdog,
  watchAttachedService,
} from "../src/service/index.ts";

/** A fake Service health endpoint that can be turned on and off. */
function healthFetch(state: { up: boolean; probes: number }) {
  return (async () => {
    state.probes += 1;
    if (!state.up) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ ok: true, app: "magpie-welfare-hub", protocol: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

function fakeApp(port: number, onClose?: () => void): WelfareApp {
  return {
    server: {},
    token: "t",
    port,
    paths: {} as any,
    ctx: {} as any,
    store: {} as any,
    logger: {} as any,
    async close() {
      onClose?.();
    },
    async runCatchup() {
      return { skipped: true, checked: 0, ok: 0, failed: 0 };
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    await sleep(20);
  }
  return check();
}

afterEach(() => {
  stopActiveWatchdog();
});

describe("healthyService", () => {
  test("rejects a listener that is not Welfare Hub", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: true, app: "something-else", protocol: 1 }), {
        status: 200,
      })) as unknown as typeof fetch;
    expect(await healthyService(4391, fetchImpl, 200)).toBe(false);
  });

  test("rejects an invalid port without probing", async () => {
    let probes = 0;
    const fetchImpl = (async () => {
      probes += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    expect(await healthyService(0, fetchImpl, 200)).toBe(false);
    expect(probes).toBe(0);
  });
});

describe("watchAttachedService", () => {
  test("keeps waiting while the attached Service stays healthy", async () => {
    const state = { up: true, probes: 0 };
    let created = 0;
    const stop = watchAttachedService(4391, {
      intervalMs: 25,
      fetchImpl: healthFetch(state),
      create: async (port) => {
        created += 1;
        return fakeApp(port);
      },
    });
    await sleep(200);
    stop();
    expect(created).toBe(0);
    expect(state.probes).toBeGreaterThan(0);
  });

  test("takes over the port once the attached Service disappears", async () => {
    // This is the 16:28:40 case: the new host attached to the old host's
    // Service, the old host exited, and nothing was listening on 4391.
    const state = { up: true, probes: 0 };
    const bound: number[] = [];
    watchAttachedService(4391, {
      intervalMs: 25,
      fetchImpl: healthFetch(state),
      create: async (port) => {
        bound.push(port);
        return fakeApp(port);
      },
    });
    await sleep(80);
    state.up = false;
    const ok = await until(() => bound.length === 1, 1_500);
    expect(ok).toBe(true);
    expect(bound[0]).toBe(4391);
  });

  test("does not take over on a single missed probe", async () => {
    const state = { up: true, probes: 0 };
    let created = 0;
    let n = 0;
    const flaky = (async () => {
      n += 1;
      if (n === 2) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ ok: true, app: "magpie-welfare-hub", protocol: 1 }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const stop = watchAttachedService(4391, {
      intervalMs: 25,
      fetchImpl: flaky,
      create: async (port) => {
        created += 1;
        return fakeApp(port);
      },
    });
    await sleep(200);
    stop();
    expect(created).toBe(0);
    expect(state.probes).toBe(0);
  });

  test("keeps retrying when the port is still held by another process", async () => {
    const state = { up: false, probes: 0 };
    let attempts = 0;
    watchAttachedService(4391, {
      intervalMs: 25,
      fetchImpl: healthFetch(state),
      create: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error("EADDRINUSE");
        return fakeApp(4391);
      },
    });
    const ok = await until(() => attempts >= 3, 2_000);
    expect(ok).toBe(true);
  });

  test("closes an app that binds after the watchdog was stopped", async () => {
    const state = { up: false, probes: 0 };
    let closed = false;
    let attempts = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stop = watchAttachedService(4391, {
      intervalMs: 20,
      fetchImpl: healthFetch(state),
      create: async (port) => {
        attempts += 1;
        await gate;
        return fakeApp(port, () => {
          closed = true;
        });
      },
    });
    // Wait until create() is actually in flight (the watchdog needs two
    // consecutive missed probes first), then stop and let it resolve.
    const inFlight = await until(() => attempts > 0, 1_500);
    expect(inFlight).toBe(true);
    stop();
    release();
    const ok = await until(() => closed, 1_000);
    expect(ok).toBe(true);
  });
});
