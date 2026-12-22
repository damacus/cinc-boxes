import { useEffect, useState } from "react";
import type { z } from "zod/mini";
import { decodeResponse } from "./api.ts";

type Resource<T> = { url: string; attempt: number } & (
  { data: T | null; failed?: false } | { failed: true; data?: never }
);

export function useCatalogueResource<T>(url: string | null, schema: z.ZodMiniType<T>, delay = 0) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<Resource<T> | null>(null);

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    async function read(url: string) {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok && response.status !== 404) throw new Error("Could not load boxes.");
        const payload: unknown = response.ok ? await response.json() : null;
        const data = response.ok ? decodeResponse(schema, payload, "Could not load boxes.") : null;
        if (!controller.signal.aborted) setResult({ url, attempt, data });
      } catch {
        if (!controller.signal.aborted) setResult({ url, attempt, failed: true });
      }
    }
    const timer = setTimeout(() => void read(url), delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, schema, delay, attempt]);

  return {
    result: result?.url === url && result.attempt === attempt ? result : null,
    retry: () => retry(value => value + 1),
  };
}
