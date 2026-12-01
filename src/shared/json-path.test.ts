import { describe, expect, test } from "bun:test";
import { readPath } from "./json-path.ts";

describe("readPath", () => {
  test("top-level key", () => {
    expect(readPath({ auth_token: "abc" }, "auth_token")).toBe("abc");
  });

  test("nested dot path", () => {
    expect(readPath({ auth: { tokens: { refresh: "r" } } }, "auth.tokens.refresh")).toBe("r");
  });

  test("array index", () => {
    expect(readPath({ tokens: [{ value: "a" }, { value: "b" }] }, "tokens[1].value")).toBe("b");
  });

  test("[*] takes the first non-empty match", () => {
    expect(readPath({ tokens: [{ value: "" }, { value: "b" }] }, "tokens[*].value")).toBe("b");
  });

  test("decodes a JSON-string segment before descending", () => {
    expect(readPath({ auth: JSON.stringify({ tokens: { refresh: "r" } }) }, "auth.tokens.refresh")).toBe("r");
  });

  test("missing keys and empty paths are undefined", () => {
    expect(readPath({ a: 1 }, "a.b.c")).toBeUndefined();
    expect(readPath({}, "x")).toBeUndefined();
    expect(readPath({ a: 1 }, "")).toBeUndefined();
  });

  test("[*] on a non-array is undefined", () => {
    expect(readPath({ a: [1, 2] }, "a[*]")).toBe(1);
    expect(readPath({ a: "x" }, "a[*]")).toBeUndefined();
  });
});
