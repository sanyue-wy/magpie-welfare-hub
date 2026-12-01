import { describe, expect, test } from "bun:test";
import { redact, redactDeep } from "./redact.ts";

describe("redaction covers snake_case tokens", () => {
  test("bare refresh_token= is masked", () => {
    const out = redact("GET /auth/refresh?refresh_token=SECRETVALUE&x=1");
    expect(out).not.toContain("SECRETVALUE");
    expect(out).toContain("refresh_token=***");
  });

  test("bare access_token: is masked", () => {
    const out = redact("access_token: SECRETVALUE");
    expect(out).not.toContain("SECRETVALUE");
  });

  test("JSON refresh_token value is masked", () => {
    const out = redact('{"refresh_token":"SECRETVALUE"}');
    expect(out).not.toContain("SECRETVALUE");
  });
});

describe("redactDeep masks snake_case keys", () => {
  test("top-level and nested keys become ***", () => {
    const out = redactDeep({
      refresh_token: "SECRETVALUE",
      nested: { access_token: "SECRET2", auth_token: "SECRET3" },
    }) as any;
    expect(out.refresh_token).toBe("***");
    expect(out.nested.access_token).toBe("***");
    expect(out.nested.auth_token).toBe("***");
  });
});
