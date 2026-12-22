import type { IncomingMessage } from "node:http";
import { z } from "zod/mini";
import type { Database } from "./database.mts";

export type DatabaseProvider = () => Promise<Database>;
export type ReadJson = (request: IncomingMessage) => Promise<Record<string, unknown>>;
export type AllowArchive = () => void;

export const releaseStatus = z.enum(["draft", "publishing", "published"]);
export const releaseRowSchema = z.object({
  revoked_at: z.optional(z.nullable(z.date())),
  version: z.string(), notes: z.string(), status: releaseStatus, created_at: z.date(), released_at: z.nullable(z.date()),
});
export type ReleaseRow = z.infer<typeof releaseRowSchema>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
