import { describe, expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Vault } from "../src/shared/vault.ts";
import { tempDir } from "./helpers.ts";

describe("DPAPI vault", () => {
  test("round-trips through real PowerShell DPAPI without plaintext on disk", async () => {
    const dir = await tempDir("wh-vault-");
    const vault = new Vault(join(dir, "vault.bin"), join(dir, "vault.bin.bak"));
    try {
      const secret = "sk-live-test-9f8e7d6c5b4a3210";
      await vault.write({ siteKeys: { alpha: secret }, remoteToken: "remote-token-xyz", uiToken: "ui-token-abc" });

      const raw = await readFile(join(dir, "vault.bin"), "utf8");
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain("remote-token-xyz");
      expect(raw.length).toBeGreaterThan(20);

      const back = await vault.read();
      expect(back.siteKeys.alpha).toBe(secret);
      expect(back.remoteToken).toBe("remote-token-xyz");
      expect(back.uiToken).toBe("ui-token-abc");

      await vault.write({ siteKeys: { alpha: secret, beta: "second" } });
      const bak = await stat(join(dir, "vault.bin.bak"));
      expect(bak.size).toBeGreaterThan(0);
      const second = await vault.read();
      expect(second.siteKeys.beta).toBe("second");
    } finally {
      const { rm } = await import("node:fs/promises");
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("with() scopes a single decryption and clears its local copy", async () => {
    const dir = await tempDir("wh-vault-");
    const vault = new Vault(join(dir, "vault.bin"), join(dir, "vault.bin.bak"));
    try {
      await vault.write({ siteKeys: { a: "sk-scope-test-123456" } });
      let seen = "";
      const result = await vault.with((data) => {
        seen = data.siteKeys.a;
        return data.siteKeys.a.length;
      });
      expect(result).toBe(20);
      expect(seen.startsWith("sk-")).toBe(true);
    } finally {
      const { rm } = await import("node:fs/promises");
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
