import { describe, expect, test } from "bun:test";
import { copyFile, readFile, stat, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Vault, VaultV1Error } from "../src/shared/vault.ts";
import { pathsFor } from "../src/shared/paths.ts";
import { api, makeApp, tempDir } from "./helpers.ts";

describe("DPAPI vault v2", () => {
  test("round-trips split mgmt/apiKey through real DPAPI without plaintext on disk", async () => {
    const dir = await tempDir("wh-vault-");
    const vault = new Vault(join(dir, "vault.bin"), join(dir, "vault.bin.bak"));
    try {
      const apiKey = "sk-live-test-9f8e7d6c5b4a3210";
      const accessToken = "mgmt-token-7c6b5a4321";
      await vault.write({
        version: 2,
        sites: {
          alpha: {
            apiKey,
            mgmt: { accessToken, cookie: "session=secret-cookie", userId: "42" },
          },
        },
        remoteToken: "remote-token-xyz",
        uiToken: "ui-token-abc",
      });

      const raw = await readFile(join(dir, "vault.bin"), "utf8");
      for (const secret of [apiKey, accessToken, "session=secret-cookie", "remote-token-xyz"]) {
        expect(raw).not.toContain(secret);
      }
      expect(raw.length).toBeGreaterThan(20);

      const back = await vault.read();
      expect(back.version).toBe(2);
      expect(back.sites.alpha.apiKey).toBe(apiKey);
      expect(back.sites.alpha.mgmt?.accessToken).toBe(accessToken);
      expect(back.sites.alpha.mgmt?.cookie).toBe("session=secret-cookie");
      expect(back.sites.alpha.mgmt?.userId).toBe("42");
      expect(back.remoteToken).toBe("remote-token-xyz");
      expect(back.uiToken).toBe("ui-token-abc");

      await vault.write({ version: 2, sites: { beta: { apiKey: "sk-second" } } });
      const bak = await stat(join(dir, "vault.bin.bak"));
      expect(bak.size).toBeGreaterThan(0);
      const second = await vault.read();
      expect(second.sites.beta.apiKey).toBe("sk-second");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("with() scopes a single decryption and clears nested secrets", async () => {
    const dir = await tempDir("wh-vault-");
    const vault = new Vault(join(dir, "vault.bin"), join(dir, "vault.bin.bak"));
    try {
      await vault.write({ version: 2, sites: { a: { apiKey: "sk-scope-test-123456" } } });
      let seen = "";
      let leaked: any = null;
      const result = await vault.with((data) => {
        seen = data.sites.a.apiKey ?? "";
        leaked = data;
        return data.sites.a.apiKey;
      });
      expect(result).toBe("sk-scope-test-123456");
      expect(seen).toBe("sk-scope-test-123456");
      expect(leaked.sites.a.apiKey).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("migrates v1 once, keeps ciphertext backup, and splits sk- keys", async () => {
    const dir = await tempDir("wh-migrate-");
    const vaultPath = join(dir, "vault.bin");
    const v1Backup = join(dir, "vault.v1.bak");
    try {
      const old = new Vault(vaultPath, join(dir, "vault.bin.bak"));
      await (old as any).writeData({
        version: 1,
        siteKeys: { apiSite: "sk-old-api-key", mgmtSite: "plain-mgmt-token" },
        remoteToken: "remote-old",
        uiToken: "ui-old",
      });
      const before = await readFile(vaultPath, "utf8");

      const vault = new Vault(vaultPath, join(dir, "vault.bin.bak"), { v1BackupPath: v1Backup });
      const data = await vault.read();
      expect(data.version).toBe(2);
      expect(data.sites.apiSite.apiKey).toBe("sk-old-api-key");
      expect(data.sites.mgmtSite.mgmt?.accessToken).toBe("plain-mgmt-token");
      expect(data.sites.mgmtSite.apiKey).toBeUndefined();
      expect(data.remoteToken).toBe("remote-old");
      expect(data.uiToken).toBe("ui-old");
      expect(await readFile(v1Backup, "utf8")).toBe(before);

      const report = vault.migrationReport;
      expect(report?.migrated).toBe(true);
      expect(report?.apiKeySites).toContain("apiSite");
      expect(report?.mgmtSites).toContain("mgmtSite");
      expect(report?.warnings.join("\n")).toContain("mgmtSite");

      // A second read is already v2 and does not migrate again.
      const again = await vault.read();
      expect(again.sites.apiSite.apiKey).toBe("sk-old-api-key");
      expect(vault.migrationReport?.migrated).toBe(true);

      // Two more writes must not overwrite the one-time v1 backup; it is still
      // decryptable as the original v1 shape.
      await vault.write({ ...again });
      await vault.write({ ...again });
      expect(await readFile(v1Backup, "utf8")).toBe(before);
      const backupCopy = join(dir, "backup-check.bin");
      await copyFile(v1Backup, backupCopy);
      const checker = new Vault(backupCopy, join(dir, "backup-check.bak"));
      const oldShape = await checker.read();
      expect(oldShape.sites.apiSite.apiKey).toBe("sk-old-api-key");
      expect(oldShape.sites.mgmtSite.mgmt?.accessToken).toBe("plain-mgmt-token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("migrate:false refuses v1 without writing anything", async () => {
    const dir = await tempDir("wh-v1-readonly-");
    const vaultPath = join(dir, "vault.bin");
    try {
      const old = new Vault(vaultPath, join(dir, "vault.bin.bak"));
      await (old as any).writeData({ version: 1, siteKeys: { a: "sk-keep" } });
      const before = await readFile(vaultPath, "utf8");

      const cli = new Vault(vaultPath, join(dir, "vault.bin.bak"), {
        migrate: false,
        v1BackupPath: join(dir, "vault.v1.bak"),
      });
      let error: unknown = null;
      try {
        await cli.with(() => {});
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(VaultV1Error);
      expect(await readFile(vaultPath, "utf8")).toBe(before);
      expect(await stat(join(dir, "vault.v1.bak")).catch(() => null)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("Service migration warns about remote sites holding migrated mgmt credentials", async () => {
    const dir = await tempDir("wh-migrate-warn-");
    const paths = pathsFor(dir);
    await mkdir(dir, { recursive: true });
    const legacy = new Vault(paths.vault, paths.vaultBak);
    await (legacy as any).writeData({
      version: 1,
      siteKeys: { oldremote: "legacy-mgmt-token" },
    });
    await writeFile(
      paths.sites,
      JSON.stringify({
        sites: [
          {
            id: "oldremote",
            remoteId: "oldremote",
            name: "Old Remote",
            origin: "https://old.example",
            baseUrl: "https://old.example",
            siteType: "new-api",
            proto: "openai",
            checkinMode: "manual_only",
            deployTarget: "remote_only",
            quotaPerUsd: 500_000,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const t = await makeApp({ dataDir: dir });
    try {
      const overview = await api(t.app, "/api/overview");
      expect(overview.status).toBe(200);
      expect(overview.json.sites[0].checkinMode).toBe("manual_link");
      expect(overview.json.sites[0].hasMgmt).toBe(true);
      expect(overview.json.sites[0].authState).toBe("ok");
      expect(overview.json.warnings.join("\n")).toContain("远端");
      expect(JSON.stringify(overview.json)).not.toContain("legacy-mgmt-token");
      expect(await readFile(paths.vaultV1Bak).then((x) => x.length)).toBeGreaterThan(20);
    } finally {
      await t.cleanup();
    }
  }, 60_000);
});
