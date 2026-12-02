import type { Site } from "../shared/types.ts";
import { adapterFor } from "./adapters/index.ts";
import type { CaptureHints } from "./adapters/types.ts";

/**
 * Capture hints the Service hands to the MV3 extension: which storage keys and
 * cookies carry the credential for a given page origin. The extension resolves
 * the paths (see `src/shared/json-path.ts`), then re-key each value to the
 * adapter's canonical storage name so the Service's `localStorageCredential`
 * can read it without knowing the site's internal shape.
 */
export interface ResolvedCaptureHints {
  origin: string;
  storage: CaptureHints["storage"];
  cookies: CaptureHints["cookies"];
}

export function captureHintsFor(site: Site): ResolvedCaptureHints {
  const hints = adapterFor(site.siteType).captureHints?.(site) ?? { storage: [], cookies: [] };
  return { origin: site.origin, storage: hints.storage, cookies: hints.cookies };
}

/** No hints at all; the extension degrades to its own defaults. */
export function emptyCaptureHints(origin: string): ResolvedCaptureHints {
  return { origin, storage: [], cookies: [] };
}

/**
 * Narrowed generic fallback for an origin with no registered adapter (locked
 * contract). Only the canonical slots every New-API-compatible site was seen to
 * use are hinted; a bare `token` key is deliberately **never** hinted. Accepts
 * the same `path` grammar as an adapter hint, so the extension resolves it
 * identically.
 */
export function genericCaptureHints(origin: string): ResolvedCaptureHints {
  return {
    origin,
    storage: [
      { area: "local", path: "user.id", as: "userId" },
      { area: "local", path: "auth_token", as: "bearer" },
      { area: "local", path: "refresh_token", as: "refresh" },
      { area: "local", path: "refreshToken", as: "refresh" },
      { area: "local", path: "userId", as: "userId" },
    ],
    cookies: [],
  };
}
