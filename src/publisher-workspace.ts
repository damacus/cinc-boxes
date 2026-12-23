import { uploadArchive } from "./publisher.ts";
import { z } from "zod/mini";
import type { PublishingBox, PublishingRelease } from "./api.ts";

const variant = z.object({
  name: z.string(), version: z.string(), provider: z.string(), architecture: z.string(),
  storage: z.number(), downloads: z.number(), transferred: z.number(),
});

export const reportSchema = z.object({
  events: z.array(z.string()), subscribed: z.array(z.string()), variants: z.array(variant),
  releases: z.array(z.object({
    name: z.string(), version: z.string(), uploads: z.number(),
    scheduledAt: z.nullable(z.string()), failure: z.nullable(z.string()),
  })),
  history: z.array(z.object({
    id: z.string(), name: z.string(), version: z.nullable(z.string()), event: z.string(),
    attempt: z.number(), delivered: z.boolean(), attemptedAt: z.string(),
  })),
});

export type Report = z.infer<typeof reportSchema>;
export type Controls = {
  token: string;
  busy: boolean;
  act(action: () => Promise<string | void>, message?: string): Promise<void>;
  refresh(): Promise<void>;
};

export function totals(variants: Report["variants"]) {
  return variants.reduce((sum, item) => ({
    downloads: sum.downloads + item.downloads,
    storage: sum.storage + item.storage,
    transferred: sum.transferred + item.transferred,
  }), { downloads: 0, storage: 0, transferred: 0 });
}

export function readiness(box: PublishingBox, draft: PublishingRelease, uploads: number | undefined, queued: boolean) {
  const previous = box.versions.filter(item => !item.revoked && item.releasedAt && item !== draft)
    .sort((a, b) => Date.parse(b.releasedAt!) - Date.parse(a.releasedAt!))[0];
  const missing = previous?.artifacts.filter(item => !draft.artifacts.some(existing =>
    existing.provider === item.provider && existing.architecture === item.architecture)) ?? [];
  const ready = uploads === 0 && !queued && draft.artifacts.length > 0;
  return { previous, missing, ready };
}

export function scheduleTime(local: string) {
  const date = new Date(local);
  if (!(date.getTime() > Date.now())) throw new Error("Choose a future date and time.");
  const localClock = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  if (localClock.toISOString().slice(0,16) !== local) throw new Error("Choose a valid local time outside the clock change.");
  return date.toISOString();
}

export type Edit = { name: string; previous: string; description: string };

export function changes(boxes: PublishingBox[], descriptions: Record<string, string>): Edit[] {
  return boxes.flatMap(({ name, description: previous }) => {
    const description = descriptions[name]?.trim();
    return description && description !== previous ? [{ name, previous, description }] : [];
  });
}

export type Archive = {
  id: number;
  file: File;
  provider: string;
  architecture: string;
  progress?: string;
  error?: string;
  complete?: boolean;
};

export async function uploadQueue(token: string, params: Record<string, string>, items: Archive[],
  update: (id: number, patch: Partial<Archive>) => void) {
  for (const item of items) {
    if (item.complete) continue;
    update(item.id, { error: undefined, progress: "Starting…" });
    let last = "";
    try {
      await uploadArchive(token, params, item, (label, bytes) => {
        const progress = bytes === null ? label : label + " · " + Math.floor(bytes / item.file.size * 100) + "%";
        if (progress !== last) update(item.id, { progress });
        last = progress;
      });
      update(item.id, { complete: true, progress: "Verified" });
    } catch (error) {
      update(item.id, { progress: undefined, error: error instanceof Error ? error.message : "Upload failed." });
    }
  }
}
