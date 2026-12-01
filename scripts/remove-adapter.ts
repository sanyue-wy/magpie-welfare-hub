#!/usr/bin/env bun
/**
 * adapter:remove <id> — remove a scaffolded adapter plugin.
 *
 * Reverses `adapter:new`: takes the plugin out of the marker block of
 * `registry.ts` and deletes `src/service/adapters/plugins/<id>/`. Idempotent —
 * running it twice leaves the tree clean and exits 0, and it also heals the
 * case where the directory is already gone but the registration remains.
 *
 * Usage: bun run adapter:remove <id>
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ID_RE } from "../src/shared/validate.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ADAPTERS_DIR = join(ROOT, "src", "service", "adapters");
const PLUGINS_DIR = join(ADAPTERS_DIR, "plugins");
const REGISTRY = join(ADAPTERS_DIR, "registry.ts");

const START = "/* adapter:registry:start */";
const END = "/* adapter:registry:end */";

function fail(message: string): never {
  console.error(`[adapter:remove] ${message}`);
  process.exit(1);
  throw new Error(message); // unreachable; keeps the `never` return type exact.
}

const id = (process.argv[2] ?? "").trim();
if (!id) fail(`用法：bun run adapter:remove <id>`);
if (!ID_RE.test(id)) fail(`id 非法：${id}`);

const ident = id.replace(/[^a-z0-9_]/g, "_");
const varName = `${ident}Adapter`;
const pluginDir = join(PLUGINS_DIR, id);

const registrySrc = await readFile(REGISTRY, "utf8");
const hadDir = existsSync(pluginDir);
const hadImport = new RegExp(`\\b${varName}\\b`).test(registrySrc);

if (!hadDir && !hadImport) {
  console.log(`[adapter:remove] 未发现 ${id}（可能已移除），无需处理`);
  process.exit(0);
}

/** Build the de-registered registry source (import line + array entry removed). */
function deregister(source: string): string {
  const startIdx = source.indexOf(START);
  const endIdx = source.indexOf(END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    fail("registry.ts 缺少 adapter:registry 标记块");
  }
  const head = source.slice(0, startIdx + START.length);
  const body = source.slice(startIdx + START.length, endIdx);
  const tail = source.slice(endIdx);

  const withoutImport = body
    .split("\n")
    .filter((line) => !(line.includes(`./plugins/${id}/index.ts`) && line.includes(varName)))
    .join("\n");

  const patched = withoutImport.replace(
    /const PLUGIN_ADAPTERS: SiteAdapter\[\] = \[([\s\S]*?)\];/,
    (_match, inner: string) => {
      const entries = inner
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s && s !== varName);
      return `const PLUGIN_ADAPTERS: SiteAdapter[] = [${entries.join(", ")}];`;
    },
  );
  return `${head}${patched}${tail}`;
}

// Write the de-registered registry first, then delete files, so a failure never
// leaves a dangling import.
const resolved = deregister(registrySrc);
await writeFile(REGISTRY, resolved, "utf8");
await rm(pluginDir, { recursive: true, force: true });

console.log(`[adapter:remove] 已反登记并删除 plugins/${id}/`);
console.log(`[adapter:remove] 运行 bun test 验证无悬空 import`);
