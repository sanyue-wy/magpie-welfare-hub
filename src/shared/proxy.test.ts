import { describe, expect, test } from "bun:test";
import {
  buildProxyUrl,
  effectiveProxy,
  envProxy,
  isDirectHost,
  proxyLabel,
  splitProxy,
} from "./proxy.ts";

describe("splitProxy", () => {
  test("separates credentials from host:port", () => {
    expect(splitProxy("http://u:p@host.example:8080")).toEqual({
      sanitized: "http://host.example:8080",
      credentials: "u:p",
    });
  });

  test("accepts a bare host:port", () => {
    expect(splitProxy("10.0.0.1:3128")).toEqual({ sanitized: "http://10.0.0.1:3128" });
  });

  test("defaults the port by scheme", () => {
    expect(splitProxy("http://proxy.example").sanitized).toBe("http://proxy.example:80");
    expect(splitProxy("https://proxy.example").sanitized).toBe("https://proxy.example:443");
  });

  test("flags a non-http scheme", () => {
    expect(splitProxy("socks5://h:1").issue).toBeTruthy();
  });
});

describe("proxyLabel / buildProxyUrl", () => {
  test("label never contains credentials", () => {
    expect(proxyLabel("http://u:p@h.example:8080")).toBe("h.example:8080");
  });

  test("rebuilds a credential-bearing URL", () => {
    expect(buildProxyUrl("h.example:8080", "u:p")).toBe("http://u:p@h.example:8080/");
    expect(buildProxyUrl("h.example:8080")).toBe("http://h.example:8080/");
  });
});

describe("isDirectHost", () => {
  test("loopback and Magpie local interface are direct", () => {
    for (const h of ["127.0.0.1", "localhost", "::1", "127.5.6.7"]) {
      expect(isDirectHost(h)).toBe(true);
    }
  });

  test("a public host is not direct", () => {
    expect(isDirectHost("example.com")).toBe(false);
  });
});

describe("effectiveProxy", () => {
  test("direct target never proxied even with a global configured", () => {
    expect(
      effectiveProxy({ targetHost: "127.0.0.1", globalHostPort: "h:8080" }),
    ).toBeNull();
  });

  test("per-site override wins over global", () => {
    const t = effectiveProxy({
      targetHost: "example.com",
      siteHostPort: "site:1111",
      siteCredentials: "su:sp",
      globalHostPort: "global:2222",
      globalCredentials: "gu:gp",
    });
    expect(t?.label).toBe("site:1111");
    expect(t?.url).toContain("su:sp@");
  });

  test("global applies when no per-site override", () => {
    const t = effectiveProxy({
      targetHost: "example.com",
      globalHostPort: "global:2222",
      globalCredentials: "gu:gp",
    });
    expect(t?.label).toBe("global:2222");
    expect(t?.url).toContain("gu:gp@");
  });

  test("env fallback when nothing is configured", () => {
    const t = effectiveProxy({ targetHost: "example.com", env: { HTTPS_PROXY: "http://e:p@env:9000" } });
    expect(t?.label).toBe("env:9000");
  });

  test("no proxy when nothing configured and no env", () => {
    expect(effectiveProxy({ targetHost: "example.com", env: {} })).toBeNull();
  });

  test("envProxy prefers HTTPS_PROXY", () => {
    expect(envProxy({ HTTPS_PROXY: "a", HTTP_PROXY: "b" })).toBe("a");
    expect(envProxy({ http_proxy: "c" })).toBe("c");
  });
});
