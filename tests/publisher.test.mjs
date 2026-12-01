import assert from "node:assert/strict";
import test from "node:test";
import { uploadArchive } from "../src/publisher.ts";

test("an interrupted upload verifies the same file and only sends missing parts on retry", async context => {
  const parts = new Map([[1, 4]]);
  const attempts = [];
  const updates = [];
  const selected = { provider: "parallels", architecture: "arm64", file: new File(["abcdefghijkl"], "example.box") };
  const identity = { box: "bento/ubuntu-24.04", version: "202510.26.0" };
  const onProgress = (label, bytes) => updates.push([label, bytes]);
  const json = (body, status = 200) => Response.json(body, { status });
  let refused = false;
  let completed = false;

  context.mock.method(globalThis, "fetch", async (path, options) => {
    const request = new Request(new URL(path, "https://boxes.example"), options);
    const { pathname, searchParams } = new URL(request.url);
    assert.equal(request.headers.get("Authorization"), "Bearer fixture");

    if (pathname === "/api/publish/uploads") {
      assert.equal(request.method, "POST");
      assert.equal(searchParams.get("box"), identity.box);
      assert.equal(searchParams.get("version"), identity.version);
      assert.deepEqual(await request.json(), {
        provider: "parallels", architecture: "arm64", bytes: 12,
        sha256: "d682ed4ca4d989c134ec94f1551e1ec580dd6d5a6ecde9f3d35e6e4a717fbde4",
      });
      return json({ id: "fixture-id", state: "open", partSize: 4, parts: [...parts].map(([partNumber, bytes]) => ({ partNumber, bytes })) });
    }

    const part = /^\/api\/publish\/uploads\/fixture-id\/parts\/(\d+)$/.exec(pathname);
    if (part) {
      assert.equal(request.method, "PUT");
      assert.equal(request.headers.get("Content-Type"), "application/octet-stream");
      const partNumber = Number(part[1]);
      attempts.push(partNumber);
      assert.equal(await request.text(), { 2: "efgh", 3: "ijkl" }[partNumber]);
      if (partNumber === 3 && !refused) {
        refused = true;
        return json({ error: "temporarily unavailable" }, 503);
      }
      parts.set(partNumber, 4);
      return new Response(null, { status: 204 });
    }

    assert.equal(pathname, "/api/publish/uploads/fixture-id/complete");
    assert.equal(request.method, "POST");
    assert.equal(parts.size, 3);
    completed = true;
    return json({ sha256: "verified" });
  });

  await assert.rejects(uploadArchive("fixture", identity, selected, onProgress), /temporarily unavailable/);
  assert.equal(completed, false);
  await uploadArchive("fixture", identity, selected, onProgress);
  assert.equal(completed, true);
  assert.deepEqual(attempts, [2, 3, 3]);
  assert.ok(updates.some(([label, bytes]) => label === "Uploading archive" && bytes === 12));
});

test("a resumed finalisation retries verification without sending the archive parts again", async context => {
  const selected = { provider: "parallels", architecture: "arm64", file: new File(["box"], "example.box") };
  const identity = { box: "bento/ubuntu-24.04", version: "202510.26.0" };
  const requests = [];
  context.mock.method(globalThis, "fetch", async (path, options) => {
    const url = new URL(path, "https://boxes.example");
    requests.push(`${options.method} ${url.pathname}`);
    return url.pathname === "/api/publish/uploads"
      ? Response.json({ id: "fixture-id", state: "completing" })
      : Response.json({ id: "fixture-id", state: "completed" });
  });
  await uploadArchive("fixture", identity, selected, () => {});
  assert.deepEqual(requests, ["POST /api/publish/uploads", "POST /api/publish/uploads/fixture-id/complete"]);
});

test("a malformed upload session is rejected before sending any parts", async context => {
  const archive = new File(["box"], "example.box");
  const fetch = context.mock.method(globalThis, "fetch", async () =>
    Response.json({ id: "fixture-id", state: "open", partSize: 4, parts: [{ partNumber: "1", bytes: 4 }] }),
  );
  await assert.rejects(
    uploadArchive("fixture", { box: "bento/ubuntu-24.04", version: "1.0.0" },
      { provider: "parallels", architecture: "arm64", file: archive }, () => {}),
    /invalid upload session/,
  );
  assert.equal(fetch.mock.callCount(), 1);
});
