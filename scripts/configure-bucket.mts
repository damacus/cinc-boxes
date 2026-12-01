import {
  GetBucketLifecycleConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
  S3Client,
  type LifecycleRule,
} from "@aws-sdk/client-s3";

const env = process.env;
if (!env.BOX_S3_BUCKET || !env.BOX_S3_ENDPOINT) throw new Error("Set BOX_S3_BUCKET and BOX_S3_ENDPOINT.");
const prefix = (env.BOX_S3_PREFIX || "").replace(/^\/+|\/+$/g, "");
const artifactPrefix = prefix ? `${prefix}/artifacts/` : "artifacts/";
const client = new S3Client({
  endpoint: env.BOX_S3_ENDPOINT,
  region: env.BOX_S3_REGION || "us-east-1",
  forcePathStyle: true,
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});
const Bucket = env.BOX_S3_BUCKET;

try {
  let rules: LifecycleRule[] = [];
  try {
    const existing = await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket }));
    rules = existing.Rules || [];
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "NoSuchLifecycleConfiguration") throw error;
  }
  const managed: LifecycleRule[] = [
    {
      ID: `cinc-boxes-promotions-${prefix}`, Status: "Enabled", Filter: { Prefix: artifactPrefix },
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
    },
  ];
  await client.send(new PutBucketLifecycleConfigurationCommand({
    Bucket, LifecycleConfiguration: { Rules: [...rules.filter(rule => !managed.some(item => item.ID === rule.ID)), ...managed] },
  }));
  console.log("Configured incomplete multipart cleanup for this Cinc Boxes prefix.");
} finally {
  client.destroy();
}
