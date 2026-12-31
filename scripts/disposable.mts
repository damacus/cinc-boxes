import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";

export const project = "restore-" + randomUUID();
export const composeEnv = {
  ...process.env,
  DRILL_DATABASE_PASSWORD: randomBytes(24).toString("hex"),
  DRILL_ACCESS_KEY: randomBytes(10).toString("hex"),
  DRILL_SECRET_KEY: randomBytes(24).toString("hex"),
};
export function compose(...args: string[]) {
  return execFileSync("docker", ["compose", "-p", project, "-f", "scripts/restore.yaml", ...args],
    { env:composeEnv, encoding: "utf8" }).trim();
}

function endpoint(service: string, port: string) {
  const address = compose("port", service, port);
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  return address;
}

export function startServices() {
  compose("up","-d","--wait");
  const connection = "postgresql://cinc_boxes:"+composeEnv.DRILL_DATABASE_PASSWORD+"@" + endpoint("postgres","5432");
  const env = {
    DATABASE_URL: connection + "/cinc_boxes", BOX_REQUIRE_AUTH: "true",
    BOX_S3_ENDPOINT: "http://" + endpoint("rustfs","9000"), BOX_S3_BUCKET: "restore",
    AWS_ACCESS_KEY_ID: composeEnv.DRILL_ACCESS_KEY, AWS_SECRET_ACCESS_KEY: composeEnv.DRILL_SECRET_KEY,
  };
  return {env,connection};
}

export async function createBucket(env:NodeJS.ProcessEnv) {
  const client = new S3Client({
    endpoint: env.BOX_S3_ENDPOINT, region: "us-east-1", forcePathStyle: true,
    credentials: { accessKeyId: String(env.AWS_ACCESS_KEY_ID), secretAccessKey: String(env.AWS_SECRET_ACCESS_KEY) },
  });
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await client.send(new CreateBucketCommand({ Bucket: env.BOX_S3_BUCKET }));
        break;
      } catch (error) {
        if (attempt >= 10) throw error;
        await delay(1000);
      }
    }
  } finally {
    client.destroy();
  }
}
