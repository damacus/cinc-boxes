import test from "node:test";
import assert from "node:assert/strict";
import { compareVariants, configuration, readWatchlist, hasUpdate } from "../src/releases.ts";

const base = { provider: "virtualbox", architecture: "amd64", bytes: 100, sha256: "a".repeat(64) };
const arm = { ...base, architecture: "arm64" };

test("comparison matches provider and architecture across reordered releases", () => {
  const from = { artifacts: [base, arm, { ...arm, provider: "parallels" }] };
  const to = { artifacts: [arm, { ...base, bytes: 80, sha256: "b".repeat(64) }, { ...arm, provider: "qemu" }] };
  assert.deepEqual(compareVariants(from, to).map(({ key, delta, status }) => [key, delta, status]), [
    ["virtualbox/amd64", -20, "Changed"], ["virtualbox/arm64", 0, "Same checksum"],
    ["parallels/arm64", null, "Removed"], ["qemu/arm64", null, "Added"],
  ]);
});

test("unknown data does not imply matching checksums or zero size", () => {
  const demo = { artifacts: [{ provider: base.provider, architecture: base.architecture }] };
  const [row] = compareVariants(demo, { artifacts: [base] });
  assert.equal(row.status, "Checksum unavailable");
  assert.equal(row.delta, null);
  assert.equal(compareVariants({ artifacts: [base] }, { artifacts: [{ ...base, sha256: "c".repeat(64) }] })[0].status, "Changed");
});

test("watchlist skips malformed data and detects releases by publication time", () => {
  const item = { name: "bento/ubuntu-24.04", seen: "2026-12-11T09:00:00Z" };
  assert.deepEqual(readWatchlist("{"), []);
  assert.deepEqual(readWatchlist(JSON.stringify([null, item, { ...item, name: "../bad" }, item])), [item]);
  assert.equal(hasUpdate(item, { releasedAt: item.seen }), false);
  assert.equal(hasUpdate(item, { releasedAt: "2026-12-10T09:00:00Z" }), false);
  assert.equal(hasUpdate(item, { releasedAt: "2026-12-11T09:00:01Z" }), true);
});

test("generated files pin the selected variant and validate editable names", () => {
  const args = ["bento/ubuntu", "https://example.test/metadata/bento/ubuntu.json", "1.0.1", arm];
  const { vagrant, kitchen } = configuration(...args, "test-vm", "smoke");
  for (const text of [vagrant, kitchen]) {
    for (const value of [...args.slice(0, 3), arm.provider, arm.architecture]) assert.ok(text.includes(value));
  }
  assert.match(vagrant, /config.vm.provider "virtualbox"/);
  assert.match(vagrant, /config.vm.hostname = "test-vm"/);
  assert.match(kitchen, /suites:\n  - name: "smoke"/);
  assert.doesNotMatch(configuration(...args, "", "default").vagrant, /hostname/);
  assert.equal(configuration(...args, "test#", "default"), null);
  assert.equal(configuration(...args, "", "a\nb"), null);
  assert.equal(configuration(...args, "", ""), null);
});
