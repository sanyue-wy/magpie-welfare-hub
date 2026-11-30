import { describe, expect, test } from "bun:test";
import { dayDiff, dayKey, previousDay } from "../src/shared/time.ts";
import { maskKey, redact, redactDeep } from "../src/shared/redact.ts";
import { isPrivateHost, normalizeOrigin, parseHttpUrl, validateSiteId } from "../src/shared/validate.ts";
import { mergeSettings, DEFAULT_SETTINGS } from "../src/shared/settings.ts";
import { compareVersionsDesc } from "../src/service/env.ts";
import { parseProviders } from "../src/service/magpie.ts";
import { configuredPort } from "../src/service/index.ts";

describe("UTC+8 time", () => {
  test("day boundary is +08:00, not system time zone", () => {
    expect(dayKey(Date.parse("2026-01-01T00:00:00+08:00"))).toBe("2026-01-01");
    expect(dayKey(Date.parse("2025-12-31T23:59:59+08:00"))).toBe("2025-12-31");
    expect(dayKey(Date.parse("2025-12-31T16:00:00Z"))).toBe("2026-01-01");
  });

  test("previousDay and dayDiff cross month", () => {
    expect(previousDay("2026-03-01")).toBe("2026-02-28");
    expect(previousDay("2024-03-01")).toBe("2024-02-29");
    expect(dayDiff("2026-01-31", "2026-02-01")).toBe(1);
    expect(dayDiff("2026-01-01", "2026-01-04")).toBe(3);
    expect(dayDiff("2026-01-04", "2026-01-04")).toBe(0);
  });
});

describe("redaction", () => {
  test("masks keys, headers and cookies", () => {
    const raw =
      'Authorization: Bearer sk-abcdef1234567890 Cookie: session=abc New-Api-User: 42 X-Welfare-Token: tok123 {"apiKey":"sk-zzzzzzzzzzzz"}';
    const out = redact(raw);
    expect(out).not.toContain("abcdef1234567890");
    expect(out).not.toContain("session=abc");
    expect(out).not.toContain("tok123");
    expect(out).not.toContain("sk-zzzzzzzzzzzz");
    expect(out).toContain("Authorization: ***");
  });

  test("maskKey keeps prefix and last 4 only", () => {
    expect(maskKey("sk-1234567890abcdef")).toBe("sk-12…cdef");
    expect(maskKey("short")).toBe("sh***");
    expect(maskKey("")).toBe("");
  });

  test("redactDeep removes secret object fields", () => {
    const out = redactDeep({ apiKey: "sk-aaaaaaaaaaaa", nested: { token: "bbb", ok: 1 } }) as any;
    expect(out.apiKey).toBe("***");
    expect(out.nested.token).toBe("***");
    expect(out.nested.ok).toBe(1);
  });
});

describe("URL and id validation", () => {
  test("private and link-local hosts are rejected for remote targets", () => {
    for (const h of ["127.0.0.1", "localhost", "10.1.2.3", "172.20.0.1", "192.168.1.2", "169.254.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "foo.local"]) {
      expect(isPrivateHost(h)).toBe(true);
    }
    for (const h of ["example.com", "8.8.8.8", "api.example.org", "2001:4860:4860::8888"]) {
      expect(isPrivateHost(h)).toBe(false);
    }
  });

  test("https/public required for remote baseUrl", () => {
    expect(parseHttpUrl("http://example.com", { requireHttps: true }).issue).toBeTruthy();
    expect(parseHttpUrl("https://127.0.0.1", { requireHttps: true }).issue).toBeTruthy();
    expect(parseHttpUrl("https://example.com", { requireHttps: true }).url?.origin).toBe("https://example.com");
    expect(parseHttpUrl("https://user:pass@example.com").issue).toBeTruthy();
    expect(parseHttpUrl("https://example.com/?q=1").issue).toBeTruthy();
  });

  test("normalizeOrigin strips paths and trailing slash", () => {
    expect(normalizeOrigin("https://example.com/api/").origin).toBe("https://example.com");
    expect(normalizeOrigin("ftp://example.com").issue).toBeTruthy();
  });

  test("site origins are https-only except loopback debugging", () => {
    expect(normalizeOrigin("http://example.com").issue).toContain("https");
    expect(normalizeOrigin("http://127.0.0.1:8787").origin).toBe("http://127.0.0.1:8787");
    expect(normalizeOrigin("http://localhost:8787").origin).toBe("http://localhost:8787");
  });

  test("site id regex", () => {
    expect(validateSiteId("codex-relay")).toBeNull();
    expect(validateSiteId("A")?.field).toBe("id");
    expect(validateSiteId("a")).not.toBeNull();
    expect(validateSiteId("bad id")).not.toBeNull();
  });
});

describe("settings merge", () => {
  test("clamps v2 settings and ignores unknown keys", () => {
    const s = mergeSettings(DEFAULT_SETTINGS, {
      probeLimitPerHour: 999,
      loginTimeoutMs: 9_999_999,
      browser: { kind: "firefox", executablePath: "C:\\Edge\\msedge.exe", evil: "x" },
      remote: { localPort: 70000, sshHost: "Other", connect: false, evil: "x" },
    });
    expect((s as any).probeLimitPerHour).toBeUndefined();
    expect((s as any).loginTimeoutMs).toBeUndefined();
    expect(s.browser.kind).toBe("auto");
    expect(s.browser.executablePath).toContain("msedge");
    expect((s.browser as any).evil).toBeUndefined();
    expect(s.remote.localPort).toBe(65535);
    expect(s.remote.sshHost).toBe("Other");
    expect(s.remote.connect).toBe(false);
    expect((s as any).evil).toBeUndefined();
  });
});

describe("bun version ordering", () => {
  test("1.4.10 sorts before 1.4.5", () => {
    expect(["1.4.5", "1.4.10", "1.4.4"].sort(compareVersionsDesc)).toEqual(["1.4.10", "1.4.5", "1.4.4"]);
  });
});

describe("service port selection", () => {
  test("port 0 / invalid values fall back to the fixed default", () => {
    expect(configuredPort({ port: 0 })).toBe(4391);
    expect(configuredPort({ port: -1 })).toBe(4391);
    expect(configuredPort({ port: 70_000 })).toBe(4391);
    expect(configuredPort({ port: Number.NaN })).toBe(4391);
    expect(configuredPort({ port: 5000 })).toBe(5000);
  });
});

describe("private host literals", () => {
  test("IPv4-mapped/compatible IPv6 and trailing-dot localhost are private", () => {
    for (const host of ["localhost.", "[::ffff:7f00:1]", "[::7f00:1]", "::ffff:127.0.0.1", "fe80::1", "fd00::1"]) {
      expect(isPrivateHost(host)).toBe(true);
    }
    expect(isPrivateHost("example.com")).toBe(false);
  });
});

describe("magpie providers parsing", () => {
  test("parses real-format rows and ignores noise", () => {
    const text = [
      "  Claude Official custom    claude-official      sub2api.example.com    ● sk-9…7157   0 models",
      "  Kimi                      moonshot-cn          api.moonshot.cn        ● sk-c…m8IA   2 of 5 models",
      "  DeepSeek                  deepseek             api.deepseek.com       ○ switched off   1 of 2 models   magpie provider on deepseek",
    ].join("\n");
    const rows = parseProviders(text);
    expect(rows.map((r) => r.id)).toEqual(["claude-official", "moonshot-cn", "deepseek"]);
    expect(rows[0].name).toBe("Claude Official");
    expect(rows[1].name).toBe("Kimi");
    expect(rows[2].enabled).toBe(false);
  });
});
