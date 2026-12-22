import assert from "node:assert/strict";
import test from "node:test";
import { changes, readiness, scheduleTime, totals, uploadQueue } from "../src/publisher-workspace.ts";

const amd = { provider: "qemu", architecture: "amd64" };
const arm = { provider: "qemu", architecture: "arm64" };
const draft = { version: "2.0.0", artifacts: [amd] };
const previous = { version: "1.0.0", releasedAt: "2026-12-05", artifacts: [arm, amd] };
const box = {
  name: "team/box", description: "Old", versions: [
    draft, { ...previous, version: "1.0.1", releasedAt: "2026-12-06", revoked: true }, previous,
    { ...previous, version: "0.9.0", releasedAt: "2026-12-01" },
  ],
};

test("missing variants from the latest visible release are advisory", () => {
  assert.deepEqual(readiness(box, draft, 0, false), { previous, missing: [arm], ready: true });
});

test("active, unknown and queued uploads block publication, as do empty drafts", () => {
  assert.equal(readiness(box, draft, 1, false).ready, false);
  assert.equal(readiness(box, draft, undefined, false).ready, false);
  assert.equal(readiness(box, draft, 0, true).ready, false);
  assert.equal(readiness(box, { ...draft, artifacts: [] }, 0, false).ready, false);
});

test("preview retains previous text and skips unchanged and empty edits", () => {
  assert.deepEqual(changes([box], { "team/box": " New " }), [{ name: box.name, previous: "Old", description: "New" }]);
  for (const value of [" Old", "", " ", undefined]) assert.deepEqual(changes([box], { "team/box": value }), []);
});

test("schedule uses the browser's local date and rejects expired and invalid dates", () => {
  assert.equal(scheduleTime("2090-07-15T10:30"), new Date(2090, 6, 15, 10, 30).toISOString());
  assert.throws(() => scheduleTime("2001-01-01T00:00"), /future/);
  assert.throws(() => scheduleTime(""), /future/);
  assert.throws(() => scheduleTime("2090-02-30T11:30"), /valid local time/);
});

test("totals keep stored and transferred bytes separate", () => {
  assert.deepEqual(totals([
    { ...amd, storage: 120, downloads: 2, transferred: 240 },
    { ...arm, storage: 200, downloads: 0, transferred: 0 },
  ]), { storage: 320, downloads: 2, transferred: 240 });
});

test("the queue continues after failure and only retries unfinished archives", async context => {
  const requests = [];
  context.mock.method(globalThis, "fetch", async (_url, options) => {
    requests.push(JSON.parse(options.body).architecture);
    return requests.length === 1 ? Response.json({ error: "Interrupted" }, { status: 503 })
      : Response.json({ state: "completed" });
  });
  const items = [amd, arm].map((variant, id) => ({
    ...variant, id, file: new File(["archive"], variant.architecture + ".box"),
  }));
  const run = () => uploadQueue("fixture", { box: box.name, version: draft.version }, items,
    (id, patch) => Object.assign(items[id], patch));
  await run();
  assert.equal(items[0].error, "Interrupted");
  assert.equal(items[1].complete, true);
  await run();
  assert.equal(items[0].error, undefined);
  assert.equal(items[0].complete, true);
  assert.deepEqual(requests, ["amd64", "arm64", "amd64"]);
});
