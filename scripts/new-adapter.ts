#!/usr/bin/env bun
/**
 * adapter:new <id> — scaffold a new adapter plugin.
 *
 * Creates the three-piece plugin (`index.ts` / `fixture.json` / `adapter.test.ts`)
 * under `src/service/adapters/plugins/<id>/` and registers it inside the marker
 * block of `registry.ts`. The generated plugin is a New-API-compatible
 * placeholder (unverified on both axes) plus a passing unit test, so `bun test` stays
 * green immediately after scaffolding.
 *
 * Idempotent and safe: it refuses to overwrite an existing plugin or a
 * duplicate registration, validates `id` against `ID_RE`, and rolls the plugin
 * directory back if the registry patch fails.
 *
 * Usage: bun run adapter:new <id>
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ID_RE } from "../src/shared/validate.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADAPTERS_DIR = join(ROOT, "src", "service", "adapters");
const PLUGINS_DIR = join(ADAPTERS_DIR, "plugins");
const REGISTRY = join(ADAPTERS_DIR, "registry.ts");

const START = "/* adapter:registry:start */";
const END = "/* adapter:registry:end */";

function fail(message: string): never {
  console.error(`[adapter:new] ${message}`);
  process.exit(1);
  throw new Error(message); // unreachable; keeps the `never` return type exact.
}

const id = (process.argv[2] ?? "").trim();
if (!id) fail(`用法：bun run adapter:new <id>（id 需匹配 ${ID_RE.source}）`);
if (!ID_RE.test(id)) fail(`id 非法：${id}（需匹配 ${ID_RE.source}）`);
// A JS-safe identifier for the exported constant (ids may contain hyphens).
const ident = id.replace(/[^a-z0-9_]/g, "_");
const varName = `${ident}Adapter`;

const pluginDir = join(PLUGINS_DIR, id);
const importLine = `import { ${varName} } from "./plugins/${id}/index.ts";`;

const registrySrc = await readFile(REGISTRY, "utf8");

if (existsSync(pluginDir)) fail(`plugins/${id} 已存在，拒绝覆盖`);
if (registrySrc.includes(importLine) || new RegExp(`\\b${varName}\\b`).test(registrySrc)) {
  fail(`适配器 ${id} 已在 registry.ts 注册，拒绝重复`);
}

const indexSrc = `import type { SiteAdapter } from "../../types.ts";
import { deriveFamily } from "../../families/new-api/index.ts";

/**
 * \`${id}\` adapter — scaffolded by \`bun run adapter:new ${id}\`.
 *
 * This starts as a New-API-compatible placeholder
 * (\`verified: { balance: false, checkin: "pending" }\`). Replace the body with
 * this backend's verified wire contract and add a sanitized fixture before
 * flipping each axis to verified. See docs/ADAPTER_SOP.md §6.
 */
export const ${varName}: SiteAdapter = deriveFamily("${id}", {
  explicitIds: ["${id}"],
  match(snapshot) {
    const data = snapshot.data;
    return !!data && data["${id}"] === true;
  },
});
`;

const fixtureSrc = `${JSON.stringify(
  {
    note: `Sanitized fixture for the ${id} adapter. Replace with a real captured payload (secrets removed) before marking the adapter verified.`,
    origin: "https://example.com",
    capturedAt: null,
    status: {},
  },
  null,
  2,
)}\n`;

const testSrc = `import { describe, expect, test } from "bun:test";
import type { Site } from "../../../../shared/types.ts";
import { ${varName} } from "./index.ts";

function site(overrides: Partial<Site> = {}): Site {
  return {
    id: "s1",
    remoteId: "s1",
    name: "S",
    origin: "https://example.com",
    baseUrl: "https://example.com",
    siteType: "${id}",
    proto: "openai",
    checkinMode: "manual_link",
    deployTarget: "local_only",
    quotaPerUsd: 500000,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("${id} adapter", () => {
  test("is registered under its id and not yet verified", () => {
    expect(${varName}.id).toBe("${id}");
    expect(${varName}.verified).toEqual({ balance: false, checkin: "pending" });
  });

  test("keeps the New-API-compatible placeholder contract", () => {
    expect(${varName}.selfUrl(site())).toBe("https://example.com/api/user/self");
  });

  test("claims its marker from a discovery snapshot", () => {
    const snapshot = {
      origin: "https://example.com",
      status: "ok" as const,
      httpStatus: 200,
      data: { ["${id}"]: true },
      setup: null,
    };
    expect(${varName}.match?.(snapshot)).toBe(true);
  });
});
`;

/** Insert the plugin import + array entry into the registry marker block. */
function register(source: string): string {
  const startIdx = source.indexOf(START);
  const endIdx = source.indexOf(END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error("registry.ts 缺少 adapter:registry 标记块");
  }
  const head = source.slice(0, startIdx + START.length);
  const body = source.slice(startIdx + START.length, endIdx);
  const tail = source.slice(endIdx);
  const patchedBody = body.replace(
    /const PLUGIN_ADAPTERS: SiteAdapter\[\] = \[([\s\S]*?)\];/,
    (_match, inner: string) => {
      const entries = inner
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      entries.push(varName);
      return `const PLUGIN_ADAPTERS: SiteAdapter[] = [${entries.join(", ")}];`;
    },
  );
  if (patchedBody === body) throw new Error("registry.ts 缺少 PLUGIN_ADAPTERS 数组");
  return `${head}\n${importLine}${patchedBody}${tail}`;
}

const patchedRegistry = register(registrySrc);

try {
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "index.ts"), indexSrc, "utf8");
  await writeFile(join(pluginDir, "fixture.json"), fixtureSrc, "utf8");
  await writeFile(join(pluginDir, "adapter.test.ts"), testSrc, "utf8");
  await writeFile(REGISTRY, patchedRegistry, "utf8");
} catch (err: any) {
  await rm(pluginDir, { recursive: true, force: true }).catch(() => {});
  fail(`生成失败，已回滚：${err?.message ?? err}`);
}

console.log(`[adapter:new] 已生成 plugins/${id}/（index.ts, fixture.json, adapter.test.ts）并登记到 registry.ts`);
console.log(`[adapter:new] 运行 bun test 验证；完成后用 bun run adapter:remove ${id} 可一键拔除`);
