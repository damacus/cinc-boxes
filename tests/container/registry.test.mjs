import assert from "node:assert/strict";
import test from "node:test";

const origin = process.env.BOX_TEST_ORIGIN;
if (!origin) throw new Error("Set BOX_TEST_ORIGIN to the assembled registry.");

function request(path, options) {
  return fetch(new URL(path, origin), { signal: AbortSignal.timeout(10_000), ...options });
}

test("the packaged registry starts with an empty catalogue and serves the browser routes", async () => {
  const health = await request("/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const catalogue = await request("/api/catalogue");
  assert.equal(catalogue.status, 200);
  const body = await catalogue.json();
  assert.equal(body.total, 0);
  assert.deepEqual(body.boxes, []);

  const home = await request("/");
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-type"), /^text\/html/);
  const shell = await home.text();
  const script = shell.match(/<script\b[^>]*\bsrc="([^"]+)"/)?.[1];
  assert.ok(script, "the app shell links to its built JavaScript");
  const asset = await request(script);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type"), /javascript/);
  await asset.arrayBuffer();

  for (const path of ["/publish", "/boxes/bento/ubuntu"]) {
    const page = await request(path);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), shell);
  }
});

test("the packaged registry returns JSON for unknown registry routes", async () => {
  const response = await request("/api/missing");
  assert.equal(response.status, 404);
  assert.match(response.headers.get("content-type"), /^application\/json/);
  assert.deepEqual(await response.json(), { error: "API route not found." });
});

test("legacy documentation URLs preserve paths and queries on the published site", async () => {
  const paths = [
    ["/docs", ""],
    ["/docs/", ""],
    ["/docs/quickstart?source=ci", "quickstart/?source=ci"],
    ["/docs/quickstart/?source=ci", "quickstart/?source=ci"],
    ["/docs/assets/cinc/theme.css?v=123", "assets/cinc/theme.css?v=123"],
    ["/docs//external.test/path", "external.test/path/"],
  ];
  for (const [path, destination] of paths) {
    for (const method of ["GET", "HEAD"]) {
      const response = await request(path, { method, redirect: "manual" });
      assert.equal(response.status, 308, `${method} ${path}`);
      assert.equal(response.headers.get("location"), `https://damacus.github.io/cinc-boxes/${destination}`);
    }
  }
});
