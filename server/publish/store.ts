import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { RootIdentity } from "../cloud-upload/root-identity.ts";

const manifestEntrySchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  version: z.string().optional(),
});

const targetRecordSchema = z.object({
  account: z.string().min(1),
  root: z.string().min(1),
  canonical: z.string().min(1),
  physical: z.string().min(1),
  publicationId: z.string().uuid(),
  slug: z.string().min(1),
  url: z.string().url(),
  title: z.string().min(1),
  releaseId: z.string().uuid(),
  releaseNumber: z.number().int().positive(),
  fileCount: z.number().int().nonnegative(),
  storageBytes: z.number().int().nonnegative(),
  publishedAt: z.string().datetime(),
  manifest: z.array(manifestEntrySchema),
});

const storeFileSchema = z.object({
  version: z.literal(1),
  targets: z.array(targetRecordSchema),
});

export type PublishedManifestEntry = z.infer<typeof manifestEntrySchema>;
export type PublishTargetRecord = z.infer<typeof targetRecordSchema>;

// A reused path or a directory moved into a different project is not an
// authorization to update the original link.
function sameProject(record: PublishTargetRecord, identity: Pick<RootIdentity, "canonical" | "physical">) {
  return record.canonical === identity.canonical && record.physical === identity.physical;
}

export class PublishStore {
  private readonly filePath: string;
  private cache: PublishTargetRecord[] | null = null;

  constructor(private readonly directory: string) {
    this.filePath = path.join(directory, "targets.json");
  }

  private load(): PublishTargetRecord[] {
    if (this.cache) return this.cache;
    if (!fs.existsSync(this.filePath)) {
      this.cache = [];
      return this.cache;
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    const parsed = storeFileSchema.parse(JSON.parse(raw));
    this.cache = parsed.targets;
    return this.cache;
  }

  private save(targets: PublishTargetRecord[]): void {
    fs.mkdirSync(this.directory, { recursive: true });
    const temp = path.join(this.directory, `.targets-${randomUUID().slice(0, 8)}.tmp`);
    const payload = JSON.stringify({ version: 1, targets }, null, 2) + "\n";
    fs.writeFileSync(temp, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, this.filePath);
    this.cache = targets;
  }

  findByRoot(
    account: string,
    identity: Pick<RootIdentity, "canonical" | "physical">,
  ): PublishTargetRecord | undefined {
    return this.load().find(
      (record) => record.account === account && sameProject(record, identity),
    );
  }

  findByPublication(account: string, publicationId: string): PublishTargetRecord | undefined {
    return this.load().find(
      (record) => record.account === account && record.publicationId === publicationId,
    );
  }

  findBySlug(slug: string): PublishTargetRecord | undefined {
    return this.load().find((record) => record.slug === slug);
  }

  listForAccount(account: string): PublishTargetRecord[] {
    return this.load().filter((record) => record.account === account);
  }

  upsert(record: PublishTargetRecord): void {
    const remaining = this.load().filter(
      (existing) =>
        !(
          existing.account === record.account &&
          (sameProject(existing, record) || existing.publicationId === record.publicationId)
        ),
    );
    this.save([...remaining, record]);
  }

  removeByPublication(account: string, publicationId: string): boolean {
    const existing = this.load();
    const next = existing.filter(
      (record) => !(record.account === account && record.publicationId === publicationId),
    );
    if (next.length === existing.length) return false;
    this.save(next);
    return true;
  }
}
