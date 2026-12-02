import type { Paths } from "../shared/paths.ts";
import type { DraftCredential, SiteDraft, SiteDraftField, SiteType } from "../shared/types.ts";
import type { Vault } from "../shared/vault.ts";
import { readJson, writeJsonAtomic } from "../shared/json.ts";

/**
 * Pending-capture drafts.
 *
 * A capture of an unknown origin no longer creates a site: it becomes a draft
 * (locked contract). Draft *metadata* (origin / name / fields / provenance)
 * lives in `drafts.json`; the captured credential *values* live in the vault
 * (`VaultData.drafts`), never on disk in the clear. Only `confirm` turns a
 * draft into a real site (via the normal `store.create` path).
 */
interface DraftsFile {
  drafts: SiteDraft[];
}

export interface DraftStoreDeps {
  paths: Paths;
  vault: Vault;
}

export interface DraftInput {
  id: string;
  origin: string;
  name: string;
  siteType: SiteType;
  createdAt: string;
  fields: SiteDraftField[];
  credential: DraftCredential;
}

export class DraftStore {
  constructor(private readonly deps: DraftStoreDeps) {}

  private async read(): Promise<SiteDraft[]> {
    const file = await readJson<DraftsFile>(this.deps.paths.drafts, { drafts: [] });
    const raw = Array.isArray(file.drafts) ? file.drafts : [];
    return raw.filter((d) => d && typeof d === "object" && typeof d.id === "string");
  }

  async list(): Promise<SiteDraft[]> {
    return this.read();
  }

  async get(id: string): Promise<SiteDraft | null> {
    return (await this.read()).find((d) => d.id === id) ?? null;
  }

  /** Upsert one draft: metadata to `drafts.json`, credential to the vault. */
  async put(input: DraftInput): Promise<SiteDraft> {
    const draft: SiteDraft = {
      id: input.id,
      origin: input.origin,
      name: input.name,
      siteType: input.siteType,
      createdAt: input.createdAt,
      fields: input.fields,
    };
    const drafts = (await this.read()).filter((d) => d.id !== draft.id);
    drafts.push(draft);
    await writeJsonAtomic(this.deps.paths.drafts, { drafts });
    await this.deps.vault.update((data) => {
      data.drafts = { ...(data.drafts ?? {}), [draft.id]: input.credential };
      return data;
    });
    return draft;
  }

  async credential(id: string): Promise<DraftCredential> {
    return this.deps.vault.with((data) => data.drafts?.[id] ?? {});
  }

  /** Remove a draft (metadata + credential); true when it existed. */
  async remove(id: string): Promise<boolean> {
    const drafts = await this.read();
    const next = drafts.filter((d) => d.id !== id);
    if (next.length === drafts.length) return false;
    await writeJsonAtomic(this.deps.paths.drafts, { drafts: next });
    await this.deps.vault.update((data) => {
      if (data.drafts) delete data.drafts[id];
      return data;
    });
    return true;
  }
}
