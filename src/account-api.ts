import { useEffect, useState } from "react";
import { z } from "zod/mini";
import { decodeResponse } from "./api.ts";

const person = z.object({ id: z.string(), login: z.string() });
const tokens = z.array(z.object({
  id: z.string(), userId: z.string(), name: z.string(), scope: z.string(), createdAt: z.string(),
  lastUsedAt: z.nullable(z.string()), revokedAt: z.nullable(z.string()),
}));

const provider = z.enum(["github", "gitlab"]);
export const accountSchema = z.object({
  providers: z.array(provider), protected: z.boolean(),
  recentProof: z.optional(z.boolean()),
  identities: z.optional(z.array(z.object({
    id: z.string(), provider, login: z.string(), current: z.boolean(), canUnlink: z.boolean(),
  }))),
  user: z.nullable(z.extend(person, { admin: z.boolean() })),
  namespaces: z.array(z.string()), tokens,
  drafts: z.array(z.object({ box: z.string(), version: z.string(), status: z.string() })),
  uploads: z.array(z.object({
    box: z.string(), version: z.string(), provider: z.string(), architecture: z.string(),
    status: z.string(), lastActivity: z.string(), bytes: z.number(), uploaded: z.number(),
    stockUpload: z.boolean(), resumable: z.boolean(),
  })),
});

export type Account = z.infer<typeof accountSchema>;

export const accessSchema = z.object({
  users: z.array(z.extend(person, { identities: z.array(person) })), tokens,
  legacyGrants: z.array(z.object({ id: z.string(), namespace: z.string(), grantedAt: z.string() })),
  grants: z.array(z.object({ userId: z.string(), namespace: z.string(), grantedAt: z.string() })),
});
export const auditSchema = z.object({
  page: z.int(), limit: z.int(), total: z.int(),
  events: z.array(z.object({
    actor: z.string(), action: z.string(), target: z.string(), reason: z.nullable(z.string()), createdAt: z.string(),
  })),
});
export const releasesSchema = z.object({
  releases: z.array(z.object({
    name: z.string(), version: z.string(), revoked: z.boolean(), reason: z.nullable(z.string()),
    variants: z.array(z.object({ provider: z.string(), architecture: z.string(), sha256: z.string() })),
  })),
});

export async function request(path: string, body?: object, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(path, {
    cache: "no-store", signal,
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = z.safeParse(z.object({ error: z.string() }), payload);
    throw new Error(error.success ? error.data.error : "Request failed. Please try again.");
  }
  return payload;
}

export function useResource<T>(path: string | null, schema: z.ZodMiniType<T>) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    request(path, undefined, controller.signal)
      .then(value => decodeResponse(schema, value, "Unexpected response from the registry."))
      .then(data => {
        if (!controller.signal.aborted) setResult({ path, data });
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setResult({ path, error: failure instanceof Error ? failure.message : "Request failed." });
      });
    return () => controller.abort();
  }, [path, revision, schema]);
  return {
    ...(result?.path === path ? result : {}),
    refresh: () => setRevision(n => n + 1),
  };
}

export const statusSchema = z.object({
  checkedAt: z.string(), message: z.string(),
  notices: z.array(z.object({
    name: z.string(), lifecycle: z.enum(["deprecated", "retired"]), replacement: z.nullable(z.string()),
  })),
});
