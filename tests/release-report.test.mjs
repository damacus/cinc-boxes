import test from "node:test";
import assert from "node:assert/strict";
import {checkVersions,summary} from "../scripts/release-report.mts";

test("Release Please notes agree with both versions in the lockfile",()=>{
  const pkg={version:"0.2.0"};
  const lock={...pkg,packages:{"":pkg}};
  const manifest={".":pkg.version};
  const notes="# Changelog\n\n## [0.2.0](https://example.org/compare) (2026-12-22)";
  assert.equal(checkVersions(pkg,lock,manifest,notes),pkg.version);
  assert.throws(()=>checkVersions(pkg,{...lock,packages:{"":{version:"0.1.0"}}},manifest,notes));
  assert.throws(()=>checkVersions(pkg,lock,manifest,"## 0.1.0 (2026-12-10)"));
  assert.throws(()=>checkVersions(pkg,lock,{".":"0.1.0"},notes));
});

test("verification evidence separates omitted acceptance from failures",()=>{
  const report=summary("fixture",[{name:"CI",result:"failed",seconds:1},{name:"Clients",result:"skipped",seconds:0}]);
  assert.match(report,/CI \| failed/);
  assert.match(report,/Clients \| skipped/);
  assert.doesNotMatch(report,/passed/);
});
