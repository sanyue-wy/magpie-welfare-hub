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

/** Unknown origin: the extension degrades to its default capture. */
export function emptyCaptureHints(origin: string): ResolvedCaptureHints {
  return { origin, storage: [], cookies: [] };
}
