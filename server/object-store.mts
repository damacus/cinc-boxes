import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  ListMultipartUploadsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} from "@aws-sdk/client-s3";
import type { ListMultipartUploadsCommandInput, UploadPartCommandInput } from "@aws-sdk/client-s3";

const MiB = 1024 ** 2;
const copyChunkBytes = 256 * MiB;
const multipartCopyThreshold = 512 * MiB;
const maxParts = 10_000;

interface MultipartPart {
  partNumber: number;
  etag: string;
}

interface JsonWithEtag {
  value: unknown;
  etag: string | undefined;
}

function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name];
  if (!value) throw new Error(`Set ${name} to configure object storage.`);
  return value;
}

function errorName(error: unknown) {
  return typeof error === "object" && error !== null && "name" in error ? error.name : undefined;
}

function missingObject(error: unknown) {
  const name = errorName(error);
  return name === "NoSuchKey" || name === "NotFound";
}

export function createObjectStore(env = process.env) {
  const bucket = required(env, "BOX_S3_BUCKET");
  const prefix = (env.BOX_S3_PREFIX || "").replace(/^\/+|\/+$/g, "");
  const client = new S3Client({
    endpoint: required(env, "BOX_S3_ENDPOINT"),
    region: env.BOX_S3_REGION || "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: required(env, "AWS_ACCESS_KEY_ID"),
      secretAccessKey: required(env, "AWS_SECRET_ACCESS_KEY"),
      sessionToken: env.AWS_SESSION_TOKEN,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  function objectKey(key: string) {
    return prefix ? `${prefix}/${key}` : key;
  }

  function target(key: string) {
    return { Bucket: bucket, Key: objectKey(key) };
  }

  async function createMultipart(key: string) {
    const { UploadId } = await client.send(new CreateMultipartUploadCommand({
      ...target(key),
      ContentType: "application/octet-stream",
    }));
    if (!UploadId) throw new Error("Object storage returned no multipart upload ID.");
    return UploadId;
  }

  async function finishMultipart(key: string, id: string, parts: readonly MultipartPart[]) {
    await client.send(new CompleteMultipartUploadCommand({
      ...target(key),
      UploadId: id,
      MultipartUpload: {
        Parts: [...parts].sort((left, right) => left.partNumber - right.partNumber)
          .map(({ partNumber, etag }) => ({ PartNumber: partNumber, ETag: etag })),
      },
    }));
  }

  async function abortMultipart(key: string, id: string) {
    try {
      await client.send(new AbortMultipartUploadCommand({ ...target(key), UploadId: id }));
    } catch (error) {
      if (errorName(error) !== "NoSuchUpload" && !missingObject(error)) throw error;
    }
  }

  async function stat(key: string) {
    try {
      const { ContentLength, ETag } = await client.send(new HeadObjectCommand(target(key)));
      return { bytes: ContentLength, etag: ETag };
    } catch (error) {
      if (missingObject(error)) return null;
      throw error;
    }
  }

  async function open(key: string, range?: string) {
    const { Body, ContentLength, ContentRange, ETag } = await client.send(new GetObjectCommand({ ...target(key), Range: range }));
    if (!(Body instanceof Readable)) throw new Error("Object storage returned no readable response body.");
    return { body: Body, bytes: ContentLength, contentRange: ContentRange, etag: ETag };
  }

  async function promote(sourceKey: string, digestKey: string) {
    const [source, existing] = await Promise.all([stat(sourceKey), stat(digestKey)]);
    // All writers to a digest key must have verified the same SHA-256 beforehand.
    if (existing) {
      if (source && existing.bytes !== source.bytes) throw new Error("Existing digest key has a different size.");
      return;
    }
    if (!source) throw new Error("Staged artifact is missing.");
    if (source.bytes === undefined) throw new Error("Object storage returned no staged artifact size.");

    const copy = {
      CopySource: `${bucket}/${objectKey(sourceKey).split("/").map(encodeURIComponent).join("/")}`,
      CopySourceIfMatch: source.etag,
    };
    if (source.bytes < multipartCopyThreshold) {
      await client.send(new CopyObjectCommand({ ...target(digestKey), ...copy }));
    } else {
      const id = await createMultipart(digestKey);
      const parts: MultipartPart[] = [];
      const chunk = Math.max(copyChunkBytes, Math.ceil(source.bytes / maxParts));
      try {
        for (let start = 0; start < source.bytes; start += chunk) {
          const partNumber = parts.length + 1;
          const end = Math.min(start + chunk, source.bytes) - 1;
          const { CopyPartResult } = await client.send(new UploadPartCopyCommand({
            ...target(digestKey), ...copy, UploadId: id, PartNumber: partNumber, CopySourceRange: `bytes=${start}-${end}`,
          }));
          if (!CopyPartResult?.ETag) throw new Error("Object storage returned no copy part ETag.");
          parts.push({ partNumber, etag: CopyPartResult.ETag });
        }
        await finishMultipart(digestKey, id, parts);
      } catch (error) {
        await abortMultipart(digestKey, id).catch(() => {});
        throw error;
      }
    }

    const published = await stat(digestKey);
    if (published?.bytes !== source.bytes) throw new Error("Promoted artifact could not be verified by size.");
  }

  function readJson(key: string, options: { withEtag: true }): Promise<JsonWithEtag | null>;
  function readJson(key: string, options?: { withEtag?: boolean }): Promise<unknown>;
  async function readJson(key: string, { withEtag = false } = {}): Promise<unknown> {
    try {
      const { body, etag } = await open(key);
      const value: unknown = JSON.parse(await body.transformToString());
      return withEtag ? { value, etag } : value;
    } catch (error) {
      if (missingObject(error)) return null;
      throw error;
    }
  }

  return {
    createMultipart,
    async uploadPart(key: string, id: string, partNumber: number, body: UploadPartCommandInput["Body"], length: number) {
      const { ETag } = await client.send(new UploadPartCommand({
        ...target(key), UploadId: id, PartNumber: partNumber, Body: body, ContentLength: length,
      }));
      if (!ETag) throw new Error("Object storage returned no upload part ETag.");
      return ETag;
    },
    finishMultipart,
    abortMultipart,
    probe: (abortSignal:AbortSignal) => client.send(new HeadBucketCommand({Bucket:bucket}),{abortSignal}),
    stat,
    open,
    promote,
    async delete(key: string) {
      await client.send(new DeleteObjectCommand(target(key)));
    },
    async listMultipart(key: string) {
      const prefix = objectKey(key);
      const ids: string[] = [];
      let markers: Pick<ListMultipartUploadsCommandInput, "KeyMarker" | "UploadIdMarker"> | undefined;
      do {
        const input: ListMultipartUploadsCommandInput = { Bucket: bucket, Prefix: prefix, ...markers };
        const page = await client.send(new ListMultipartUploadsCommand(input));
        for (const upload of page.Uploads ?? []) {
          if (upload.Key === prefix && upload.UploadId) ids.push(upload.UploadId);
        }
        markers = page.IsTruncated ? { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker } : undefined;
      } while (markers?.KeyMarker);
      return ids;
    },
    readJson,
    async writeJson(key: string, value: unknown, { etag }: { etag?: string | null } = {}) {
      const body = Buffer.from(JSON.stringify(value));
      await client.send(new PutObjectCommand({
        ...target(key),
        Body: body,
        ContentLength: body.length,
        ContentType: "application/json",
        CacheControl: "no-cache",
        IfMatch: etag ?? undefined,
        IfNoneMatch: etag === null ? "*" : undefined,
      }));
    },
    close() {
      client.destroy();
    },
  };
}

export type ObjectStore = ReturnType<typeof createObjectStore>;
