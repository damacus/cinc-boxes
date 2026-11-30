import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} from "@aws-sdk/client-s3";

const MiB = 1024 ** 2;
const copyChunkBytes = 256 * MiB;
const multipartCopyThreshold = 512 * MiB;
const maxParts = 10_000;

function required(env, name) {
  if (!env[name]) throw new Error(`Set ${name} to configure object storage.`);
  return env[name];
}

function missingObject(error) {
  return error.name === "NoSuchKey" || error.name === "NotFound";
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

  function objectKey(key) {
    return prefix ? `${prefix}/${key}` : key;
  }

  function send(Command, key, parameters = {}) {
    return client.send(new Command({ Bucket: bucket, Key: objectKey(key), ...parameters }));
  }

  async function createMultipart(key) {
    const { UploadId } = await send(CreateMultipartUploadCommand, key, {
      ContentType: "application/octet-stream",
    });
    if (!UploadId) throw new Error("Object storage returned no multipart upload ID.");
    return UploadId;
  }

  async function finishMultipart(key, id, parts) {
    await send(CompleteMultipartUploadCommand, key, {
      UploadId: id,
      MultipartUpload: {
        Parts: [...parts].sort((left, right) => left.partNumber - right.partNumber)
          .map(({ partNumber, etag }) => ({ PartNumber: partNumber, ETag: etag })),
      },
    });
  }

  async function abortMultipart(key, id) {
    try {
      await send(AbortMultipartUploadCommand, key, { UploadId: id });
    } catch (error) {
      if (error.name !== "NoSuchUpload" && !missingObject(error)) throw error;
    }
  }

  async function stat(key) {
    try {
      const { ContentLength, ETag } = await send(HeadObjectCommand, key);
      return { bytes: ContentLength, etag: ETag };
    } catch (error) {
      if (missingObject(error)) return null;
      throw error;
    }
  }

  async function open(key, range) {
    const { Body, ContentLength, ContentRange, ETag } = await send(GetObjectCommand, key, { Range: range });
    return { body: Body, bytes: ContentLength, contentRange: ContentRange, etag: ETag };
  }

  async function promote(sourceKey, digestKey) {
    const [source, existing] = await Promise.all([stat(sourceKey), stat(digestKey)]);
    // All writers to a digest key must have verified the same SHA-256 beforehand.
    if (existing) {
      if (source && existing.bytes !== source.bytes) throw new Error("Existing digest key has a different size.");
      return;
    }
    if (!source) throw new Error("Staged artifact is missing.");

    const copy = {
      CopySource: `${bucket}/${objectKey(sourceKey).split("/").map(encodeURIComponent).join("/")}`,
      CopySourceIfMatch: source.etag,
    };
    if (source.bytes < multipartCopyThreshold) {
      await send(CopyObjectCommand, digestKey, copy);
    } else {
      const id = await createMultipart(digestKey);
      const parts = [];
      const chunk = Math.max(copyChunkBytes, Math.ceil(source.bytes / maxParts));
      try {
        for (let start = 0; start < source.bytes; start += chunk) {
          const partNumber = parts.length + 1;
          const end = Math.min(start + chunk, source.bytes) - 1;
          const { CopyPartResult } = await send(UploadPartCopyCommand, digestKey, {
            ...copy, UploadId: id, PartNumber: partNumber, CopySourceRange: `bytes=${start}-${end}`,
          });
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

  return {
    createMultipart,
    async uploadPart(key, id, partNumber, body, length) {
      const { ETag } = await send(UploadPartCommand, key, {
        UploadId: id, PartNumber: partNumber, Body: body, ContentLength: length,
      });
      if (!ETag) throw new Error("Object storage returned no upload part ETag.");
      return ETag;
    },
    finishMultipart,
    abortMultipart,
    stat,
    open,
    promote,
    async delete(key) {
      await send(DeleteObjectCommand, key);
    },
    async listMultipart(key) {
      const prefix = objectKey(key);
      const ids = [];
      let markers = {};
      do {
        const page = await client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: prefix, ...markers }));
        ids.push(...(page.Uploads ?? []).filter(upload => upload.Key === prefix && upload.UploadId).map(upload => upload.UploadId));
        markers = page.IsTruncated ? { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker } : null;
      } while (markers?.KeyMarker);
      return ids;
    },
    async readJson(key, { withEtag = false } = {}) {
      try {
        const { body, etag } = await open(key);
        const value = JSON.parse(await body.transformToString());
        return withEtag ? { value, etag } : value;
      } catch (error) {
        if (missingObject(error)) return null;
        throw error;
      }
    },
    async writeJson(key, value, { etag } = {}) {
      const body = Buffer.from(JSON.stringify(value));
      await send(PutObjectCommand, key, {
        Body: body,
        ContentLength: body.length,
        ContentType: "application/json",
        CacheControl: "no-cache",
        IfMatch: etag ?? undefined,
        IfNoneMatch: etag === null ? "*" : undefined,
      });
    },
    close() {
      client.destroy();
    },
  };
}
