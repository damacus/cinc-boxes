import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

const output = new URL("../output/", import.meta.url);
const base = (process.env.DOCS_BASE_PATH ?? "").replace(/\/$/, "");
const previewOrigin = "https://docs.example.test";

function readPage(path) {
  return readFile(new URL(`${path}index.html`, output), "utf8");
}

test("the home page links to the quickstart and shows the catalogue screenshot", async () => {
  const [home, quickstart, screenshot] = await Promise.all([
    readPage(""),
    readPage("quickstart/"),
    readFile(new URL("assets/catalogue.png", output)),
  ]);
  assert.match(home, /Cinc Boxes/);
  assert.ok(home.includes(`href="${base}/quickstart/"`));
  assert.ok(quickstart.includes(`href="${base}/quickstart/" aria-current="page"`));
  assert.ok(home.includes(`src="${base}/assets/catalogue.png"`));
  assert.ok(screenshot.length > 0);
});

test("the ADR index links to the superseded decision and its replacement", async () => {
  const superseded = "adr/0010-serve-the-public-registry-under-boxes/";
  const index = await readPage("adr/");
  assert.ok(index.includes(`href="${base}/${superseded}"`));
  assert.ok(index.includes('<th scope="col">Status</th>'));
  assert.ok(index.includes('data-status="accepted">Accepted</span>'));

  const decision = await readPage(superseded);
  const replacement = "../0016-propose-hosting-bento-boxes-at-cinc/";
  assert.ok(decision.includes('data-status="superseded">Superseded</span>'));
  assert.ok(decision.includes("by ADR 0016"));
  assert.ok(!decision.includes(`href="${base}/adr/" aria-current="page"`));
  assert.ok(decision.includes(`href="${replacement}"`));
  const replacementPage = new URL(replacement, new URL(superseded, output));
  assert.match(await readFile(new URL("index.html", replacementPage), "utf8"), /Bento/);
});

test("the theme stylesheet URL carries the digest of the generated stylesheet", async () => {
  const index = await readPage("adr/");
  const href = index.match(/href="([^"]*\/assets\/cinc\/theme\.css\?v=[a-f0-9]{64})"/)?.[1];
  assert.ok(href, "the ADR page links to its versioned stylesheet");
  const url = new URL(href, previewOrigin);
  assert.equal(url.origin, previewOrigin);
  assert.equal(url.pathname, `${base}/assets/cinc/theme.css`);
  const css = await readFile(new URL("assets/cinc/theme.css", output));
  assert.equal(url.searchParams.get("v"), createHash("sha256").update(css).digest("hex"));
});

test("the handbook identifies its version and links to every operational guide", async () => {
  const home = await readPage("");
  assert.ok(home.includes("Documentation for " + (process.env.DOCS_VERSION || "the development branch")));
  for (const route of ["migration","api","recovery","troubleshooting","releases"]) {
    const html = await readPage(route+"/");
    assert.ok(html.includes(`href="${base}/${route}/" aria-current="page"`),route);
    assert.match(html,/<title>[^<]+ · Cinc Boxes<\/title>/);
    assert.doesNotMatch(html,/{%|Liquid error/);
  }
});

test("every published operation has a unique navigable entry in the API reference",async()=>{
  const page = await readPage("api/");
  const spec = JSON.parse(await readFile(new URL("openapi.json",output),"utf8"));
  assert.equal(spec.openapi,"3.0.3");
  const pkg = JSON.parse(await readFile(new URL("../../../package.json",import.meta.url),"utf8"));
  assert.equal(spec.info.version,pkg.version);
  assert.ok(page.includes(`href="${base}/openapi.json"`));
  const ids = new Set();
  for (const [path,methods] of Object.entries(spec.paths)) {
    for (const [method,op] of Object.entries(methods)) {
      assert.ok(!ids.has(op.operationId),op.operationId);
      ids.add(op.operationId);
      assert.ok(page.includes(`id="${op.operationId}"`),op.operationId);
      assert.ok(page.includes(method.toUpperCase()+" "+path),path);
      for (const [,key] of path.matchAll(/{(\w+)}/g)) {
        assert.ok(op.parameters.some(p=>p.in==="path" && p.name===key && p.required),key);
      }
      for (const security of op.security) {
        for (const key of Object.keys(security)) assert.ok(spec.components.securitySchemes[key]);
      }
    }
  }
  assert.ok(spec.paths["/api/publish/uploads/{id}/parts/{part}"].put);
  assert.ok(spec.paths["/api/admin/services"].post);
  assert.ok(spec.paths["/api/v2/vagrant/{namespace}/{box}"].get);
});

test("archive range support and publisher responses match the registry", async () => {
  const { paths, components } = JSON.parse(await readFile(new URL("openapi.json", output), "utf8"));
  for (const path of Object.keys(paths).filter(key => key.startsWith("/artifacts/"))) {
    const { head, get } = paths[path];
    assert.ok(get.responses["206"] && get.responses["416"]);
    assert.equal(head.responses["206"], undefined);
    assert.ok(!head.parameters.some(param => param.name.toLowerCase() === "range"));
  }
  for (const path of ["/api/publish/boxes", "/api/publish/versions"]) {
    const { responses } = paths[path].post;
    assert.ok(responses["201"] && responses["409"]);
    assert.equal(responses["200"], undefined);
  }
  assert.equal(components.schemas.Upload.properties.sha256.nullable, true);
});

test("binary requests declare their length and download access depends on configuration", async () => {
  const { paths } = JSON.parse(await readFile(new URL("openapi.json", output), "utf8"));
  for (const methods of Object.values(paths)) {
    for (const operation of Object.values(methods)) {
      if (operation.requestBody?.content["application/octet-stream"]) {
        assert.ok(operation.parameters.some(p => p.name === "Content-Length" && p.in === "header" && p.required));
      }
      if (operation["x-access"] === "Download") {
        assert.deepEqual(operation.security, [{Token: []}, {Session: []}, {}]);
        assert.match(operation.description, /BOX_REQUIRE_AUTH=false/);
      }
    }
  }
});
