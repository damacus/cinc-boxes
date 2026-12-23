import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mirror } from "../scripts/mirror.mts";

const source = "http://127.0.0.1:4500";
const target = "http://127.0.0.1:4501";
const env = { VAGRANT_SERVER_URL: source, VAGRANT_CLOUD_TOKEN: "reader", BOX_IMPORT_TOKEN: "writer" };
const name = "bento/example";
const args = ["--origin", target, "--box", name];
const sync = () => mirror([...args, "--publish"], env);
const version = "1.10.0";
const notes = "Mirrored from " + source + "/api/v1/catalogue/" + name;
const sha256 = createHash("sha256").update("box").digest("hex");

function fixture(t) {
  const variants = ["amd64", "arm64"].map(architecture => ({ architecture, provider: "qemu", bytes: 3, sha256 }));
  const feed = { schemaVersion: 1, name, lifecycle: "active", releases: [{ version: "1.9.0", variants }, { version, variants }] };
  const local = { name, lifecycle: "active", versions: [] };
  const writes = [], downloads = [];
  const state = { feed, variants, local, writes, downloads, archive: "box" };
  let active;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { pathname, origin } = new URL(url);
    assert.equal(options.redirect, "error");
    if (origin === source) {
      assert.equal(options.headers.Authorization, "Bearer reader");
      if (pathname === "/api/v1/catalogue/" + name) return Response.json(state.feed, { status: state.status ?? 200 });
      downloads.push(pathname);
      state.onDownload?.();
      return new Response(pathname.includes("/arm64/") ? state.archive : "box");
    }
    assert.equal(origin, target);
    assert.equal(options.headers.Authorization, "Bearer writer");
    if (!options.method) {
      assert.equal(pathname, "/api/publish/boxes");
      return Response.json([local]);
    }
    writes.push(pathname);
    switch (pathname) {
      case "/api/publish/boxes": break;
      case "/api/publish/versions":
        if (!local.versions.some(v => v.version === version)) local.versions.unshift({ ...JSON.parse(options.body), artifacts: [], state: "draft" });
        break;
      case "/api/publish/uploads":
        active = JSON.parse(options.body);
        assert.equal(active.checksumOrigin, "upstream");
        assert.equal(active.sourceUrl, source + downloads[local.versions[0].artifacts.length]);
        return Response.json({ state: "open", id: "session", parts: [], partSize: 100 });
      case "/api/publish/uploads/session/parts/1":
        assert.equal(await new Response(options.body).text(), "box");
        break;
      case "/api/publish/uploads/session/complete":
        local.versions[0].artifacts.push(active);
        return Response.json({ state: "completed" });
      case "/api/publish/release":
        local.versions[0].state = "published";
        break;
      default: assert.fail(pathname);
    }
    return Response.json({});
  });
  return state;
}

test("only selected latest variants are verified and published once", async t => {
  const { downloads, writes, local, variants } = fixture(t);
  await mirror(args, env);
  assert.deepEqual([downloads, writes], [[], []]);
  await sync();
  assert.deepEqual(downloads, variants.map(v => "/artifacts/" + name + "/" + version + "/qemu/" + v.architecture + "/" + sha256 + ".box"));
  assert.equal(local.versions[0].state, "published");
  const count = writes.length;
  await sync();
  assert.equal(writes.length, count);
  assert.equal(downloads.length, 2);
});

test("reject malformed records, unexpected names and unrelated drafts", async t => {
  const { feed, variants, local, downloads, writes } = fixture(t);
  await assert.rejects(mirror([...args, "--box", "../invalid"], env), /namespace/);
  feed.name = "other/example";
  await assert.rejects(sync(), /identity/);
  feed.name = name;
  variants[0].sha256 = "bad";
  await assert.rejects(sync());
  variants[0].sha256 = sha256;
  local.versions.push({ version, state: "draft", notes: "Manual", artifacts: [] });
  await assert.rejects(sync(), /unrelated/);
  assert.deepEqual([downloads, writes], [[], []]);
});

test("retired destinations cannot report an unchanged mirror", async t => {
  const {local, downloads, writes} = fixture(t);
  await sync();
  local.lifecycle = "retired";
  downloads.length = writes.length = 0;
  await assert.rejects(sync(), /retired at the destination/);
  assert.deepEqual([downloads,writes],[[],[]]);
});

test("reject a corrupt second archive before uploading the first", async t => {
  const state = fixture(t);
  state.archive = "bad";
  await assert.rejects(sync(), /SHA-256/);
  state.archive = "oversize";
  await assert.rejects(sync(), /size/);
  assert.deepEqual(state.writes, []);
});

test("missing mirrored versions and removed boxes require operator revocation", async t => {
  const state = fixture(t);
  await sync();
  state.writes.length = 0;
  state.feed.releases.pop();
  await assert.rejects(sync(), /1\.10\.0.*revoke/);
  state.status = 404;
  await assert.rejects(sync(), /1\.10\.0.*revoke/);
  assert.deepEqual(state.writes, []);
});

test("withdrawal during staging stops an append before any writes", async t => {
  const state = fixture(t);
  state.local.versions.push({ version, notes, state: "published", artifacts: [state.variants[0]] });
  state.onDownload = () => state.feed.releases.pop();
  await assert.rejects(sync(), /revoke/);
  assert.equal(state.downloads.length, 1);
  assert.deepEqual(state.writes, []);
});

for (const change of [{ sha256: "0".repeat(64) }, { bytes: 4 }]) {
  test("changed " + Object.keys(change)[0] + " after download prevents uploads", async t => {
    const state = fixture(t);
    state.onDownload = () => Object.assign(state.variants[1], change);
    await assert.rejects(sync(), /changed while staging/);
    assert.deepEqual(state.writes, []);
  });
}

test("stale drafts warn without blocking newer releases, current conflicts stop writes", async t => {
  const { local, variants, writes } = fixture(t);
  const warn = t.mock.method(console, "warn", () => {});
  const draft = { version, notes, state: "draft", artifacts: [{ ...variants[0], bytes: 4 }] };
  local.versions.push(draft);
  await assert.rejects(sync(), /draft conflicts/);
  assert.deepEqual(writes, []);
  draft.version = "1.8.0";
  await sync();
  assert.match(warn.mock.calls[0].arguments.join(" "), /1\.8\.0 stale draft left unpublished/);
  assert.equal(draft.state, "draft");
  assert.equal(local.versions[0].state, "published");
  assert.equal(local.versions[0].version, version);
});
