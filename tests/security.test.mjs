import assert from "node:assert/strict";
import test from "node:test";
import { requestBudget, securityLimits } from "../server/security.mts";

test("admission isolates peers and auth traffic, refills gradually and rejects unsafe settings", () => {
  const limits = securityLimits({ BOX_LOGIN_PER_MINUTE: "2", BOX_TOKEN_PER_MINUTE: "1", BOX_API_PER_MINUTE: "1" });
  const admit = requestBudget(limits);
  const check = path => admit("gateway", path, 0);
  check("/auth/github");
  check("/auth/github/callback");
  assert.throws(() => check("/api/account/link"), { status: 429 });
  admit("other", "/auth/gitlab", 0);
  admit("gateway", "/auth/gitlab", 30000);
  assert.throws(() => admit("gateway", "/auth/gitlab", 30001), { status: 429 });
  check("/api/v1/authenticate");
  for (const path of ["/api/account/tokens", "/api/account/code", "/api/v2/authenticate", "/api/admin/services"]) {
    assert.throws(() => check(path), { status: 429 });
  }
  check("/api/catalogue");
  for (const feed of ["/feeds/releases.atom", "/feeds/releases.rss"]) {
    assert.throws(() => check(feed), { status: 429 });
  }
  assert.throws(() => check("/artifacts/example"), { status: 429 });
  check("/health");
  for (const value of ["-1", "NaN", "0", "1.1", "9007199254740992"]) {
    assert.throws(() => securityLimits({ BOX_NAMESPACE_BYTES: value }), /BOX_NAMESPACE_BYTES/);
  }
});
