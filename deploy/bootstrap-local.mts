import { setTimeout as delay } from "node:timers/promises";
import { CreateBucketCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";

const Bucket = process.env.BOX_S3_BUCKET;
const client = new S3Client({
  endpoint: process.env.BOX_S3_ENDPOINT,
  region: "us-east-1",
  forcePathStyle: true,
  maxAttempts: 1,
});

try {
  for (let attempt = 1; ; attempt++) {
    try {
      try {
        await client.send(new HeadBucketCommand({ Bucket }), { abortSignal: AbortSignal.timeout(3000) });
      } catch (error) {
        if (!(error instanceof Error) || !("$metadata" in error) ||
            typeof error.$metadata !== "object" || error.$metadata === null ||
            !("httpStatusCode" in error.$metadata) || error.$metadata.httpStatusCode !== 404) throw error;
        await client.send(new CreateBucketCommand({ Bucket }), { abortSignal: AbortSignal.timeout(3000) });
      }
      break;
    } catch (error) {
      if (attempt === 30) throw error;
      await delay(1000);
    }
  }
} finally {
  client.destroy();
}
