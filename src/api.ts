import { z } from "zod/mini";

const artifactSchema = z.object({
  provider: z.string(),
  architecture: z.string(),
  path: z.optional(z.string()),
  bytes: z.optional(z.number()),
  checksumOrigin: z.optional(z.string()),
  declared: z.optional(z.object({
    source:z.optional(z.string()), commit:z.optional(z.string()), run:z.optional(z.string()),
    attestation:z.optional(z.string()), manifest:z.optional(z.string()), bundleSha256:z.optional(z.string()),
    signerFingerprint:z.optional(z.string()),
  })),
  integrity:z.optional(z.object({ok:z.boolean(),checkedAt:z.string()})),
  sha256: z.optional(z.string()),
});

export const publishedReleaseSchema = z.object({
  version: z.string(),
  releasedAt: z.string(),
  notes: z.optional(z.string()),
  artifacts: z.array(artifactSchema),
});

export const publishedBoxSchema = z.object({
  name: z.string(),
  description: z.string(),
  lifecycle: z.optional(z.string()),
  support:z.nullish(z.object({policy:z.string(),until:z.string(),minimum:z.boolean(),source:z.string(),reviewed:z.string()})),
  replacement: z.nullish(z.string()),
  example: z.optional(z.boolean()),
  versions: z.tuple([publishedReleaseSchema], publishedReleaseSchema),
});

export const catalogueSchema = z.object({
  boxes: z.array(publishedBoxSchema),
  total: z.number(),
  page: z.number(),
  limit: z.number(),
});

export const publishingReleaseSchema = z.extend(publishedReleaseSchema, {
  releasedAt: z.nullish(z.string()),
  revoked: z.optional(z.boolean()),
  state: z.optional(z.enum(["draft", "publishing", "published"])),
});

export const publishingBoxSchema = z.extend(publishedBoxSchema, {
  versions: z.array(publishingReleaseSchema),
});

export const publishingBoxesSchema = z.array(publishingBoxSchema);
export const uploadSessionSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("completed") }),
  z.object({ state: z.literal("completing"), id: z.string() }),
  z.object({
    state: z.literal("open"),
    id: z.string(),
    partSize: z.int().check(z.positive()),
    parts: z.array(z.object({ partNumber: z.number(), bytes: z.number() })),
  }),
]);

export type PublishedBox = z.infer<typeof publishedBoxSchema>;
export type PublishingBox = z.infer<typeof publishingBoxSchema>;
export type PublishingRelease = z.infer<typeof publishingReleaseSchema>;

export function decodeResponse<T>(schema: z.ZodMiniType<T>, value: unknown, message: string): T {
  const result = z.safeParse(schema, value);
  if (!result.success) throw new Error(message);
  return result.data;
}
