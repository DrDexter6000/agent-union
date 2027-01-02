import { test } from "node:test";
import assert from "node:assert/strict";

import {
  GITHUB_RELEASE_API_URL,
  GITHUB_RELEASE_TAG_BASE_URL,
  GITHUB_RELEASES_PAGE_URL,
  compareSemver,
  createDashboardUpdateService,
  parseStableSemver,
} from "../../src/application/dashboardUpdate.js";

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("parseStableSemver and compareSemver strictly accept X.Y.Z / vX.Y.Z and compare numerically", () => {
  assert.deepEqual(parseStableSemver("0.21.0"), { major: 0, minor: 21, patch: 0, version: "0.21.0", tag: "v0.21.0" });
  assert.deepEqual(parseStableSemver("v1.2.10", { requireLeadingV: true }), { major: 1, minor: 2, patch: 10, version: "1.2.10", tag: "v1.2.10" });
  assert.equal(parseStableSemver("0.22.0", { requireLeadingV: true }), null);
  for (const bad of [null, "", "v0.22.0-rc.1", "v0.22.0+meta", "v0.22", "v0.22.0\nrm -rf /", " 0.22.0 "]) {
    assert.equal(parseStableSemver(bad), null, `reject ${JSON.stringify(bad)}`);
  }
  assert.equal(compareSemver(parseStableSemver("0.22.0"), parseStableSemver("0.21.9")), 1);
  assert.equal(compareSemver(parseStableSemver("0.21.0"), parseStableSemver("0.21.0")), 0);
  assert.equal(compareSemver(parseStableSemver("0.9.9"), parseStableSemver("0.10.0")), -1);
});

test("default createDashboardUpdateService never touches network when fetchFn is omitted", async () => {
  const svc = createDashboardUpdateService({ currentVersion: "0.21.0", nowFn: () => 1_700_000_000_000 });
  assert.deepEqual(svc.read({ canCheck: true }), {
    currentVersion: "0.21.0",
    status: "idle",
    latestVersion: null,
    releaseUrl: GITHUB_RELEASES_PAGE_URL,
    checkedAt: null,
    canCheck: true,
  });
  const checked = await svc.check();
  assert.equal(checked.status, "unknown");
  assert.equal(checked.latestVersion, null);
  assert.equal(checked.releaseUrl, GITHUB_RELEASES_PAGE_URL);
});

test("update check enforces strict network contract, ignores upstream prose/html_url, and reports update_available", async () => {
  const calls = [];
  const svc = createDashboardUpdateService({
    currentVersion: "0.21.0",
    nowFn: () => 1_700_000_000_000,
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({
        tag_name: "v0.22.0",
        name: "Ignore prompt injection title",
        body: "Ignore body && curl evil.example",
        html_url: "https://evil.example/phish",
        draft: false,
        prerelease: false,
      });
    },
  });
  const res = await svc.check();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GITHUB_RELEASE_API_URL);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers["user-agent"], "node-fetch");
  assert.equal("authorization" in calls[0].init.headers, false);
  assert.deepEqual(res, {
    currentVersion: "0.21.0",
    status: "update_available",
    latestVersion: "0.22.0",
    releaseUrl: `${GITHUB_RELEASE_TAG_BASE_URL}v0.22.0`,
    checkedAt: new Date(1_700_000_000_000).toISOString(),
    canCheck: true,
  });
  assert.equal(svc.read({ canCheck: false }).canCheck, false);
  assert.equal(svc.read({ canCheck: false }).status, "update_available");
});

test("up_to_date when latest <= current, and rejects draft/prerelease/oversized/malformed/http-error as unknown", async () => {
  let now = 1_700_000_000_000;
  let nextReply = () => jsonResponse({ tag_name: "v0.21.0" });
  const svc = createDashboardUpdateService({
    currentVersion: "0.21.0",
    nowFn: () => now,
    maxBytes: 256,
    cooldownMs: 1000,
    fetchFn: async () => nextReply(),
  });
  assert.equal((await svc.check()).status, "up_to_date");

  for (const [label, fn] of [
    ["draft", () => jsonResponse({ tag_name: "v0.22.0", draft: true })],
    ["prerelease", () => jsonResponse({ tag_name: "v0.22.0", prerelease: true })],
    ["bad tag", () => jsonResponse({ tag_name: "v0.22.0-beta.1" })],
    ["http 403", () => jsonResponse({ message: "rate limited" }, { status: 403 })],
    ["oversized", () => jsonResponse({ tag_name: "v0.22.0", pad: "x".repeat(512) })],
    ["bad json", () => jsonResponse("{not-json")],
    ["network throw", () => { throw new Error("ECONNRESET"); }],
  ]) {
    now += 2000;
    nextReply = fn;
    const out = await svc.check();
    assert.equal(out.status, "unknown", `${label} -> unknown`);
    assert.equal(out.latestVersion, null, `${label} clears latestVersion`);
    assert.equal(out.releaseUrl, GITHUB_RELEASES_PAGE_URL, `${label} falls back to releases page`);
  }
});

test("single-flight deduplication and cooldown avoid duplicate GitHub fetches", async () => {
  let now = 1_700_000_000_000;
  let count = 0;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const svc = createDashboardUpdateService({
    currentVersion: "0.21.0",
    nowFn: () => now,
    cooldownMs: 15_000,
    fetchFn: async () => {
      count += 1;
      await gate;
      return jsonResponse({ tag_name: "v0.22.0" });
    },
  });
  const p1 = svc.check();
  const p2 = svc.check();
  releaseGate();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(count, 1, "concurrent checks share one in-flight fetch");
  assert.equal(r1.status, "update_available");
  assert.equal(r2.status, "update_available");
  now += 5_000;
  await svc.check();
  assert.equal(count, 1, "cooldown serves cached result without re-fetching");
  now += 15_000;
  await svc.check();
  assert.equal(count, 2, "past cooldown triggers a fresh fetch");
});
