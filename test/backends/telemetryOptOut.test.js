import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KNOWN_BACKENDS, normalizeAgent, privacyFromDoc, registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { telemetryOptOutBackends } from "../../src/backends/factory.js";
import { ClaudeCodeBackend, CLAUDE_TELEMETRY_OPT_OUT_ENV } from "../../src/backends/claudeCode.js";
import { CodexBackend, CODEX_TELEMETRY_OPT_OUT_ARGS } from "../../src/backends/codex.js";
import {
  AntigravityCliBackend,
  ANTIGRAVITY_SETTINGS_ALLOW_TELEMETRY_JSON,
  ANTIGRAVITY_SETTINGS_JSON,
} from "../../src/backends/antigravityCli.js";
import { KIMI_DISABLE_TELEMETRY_ENV, kimiServeChildEnv } from "../../src/backends/kimiServeStart.js";
import { KimiWebBackend } from "../../src/backends/kimiWeb.js";

test("telemetryOptOutBackends discovers exactly the backends declaring supportsTelemetryOptOut", () => {
  assert.deepEqual(
    telemetryOptOutBackends(KNOWN_BACKENDS),
    ["claude-code", "codex", "kimi-web", "antigravity-cli"],
  );
});

test("privacyFromDoc defaults to empty allowTelemetry and degrades invalid shapes safely", () => {
  assert.deepEqual(privacyFromDoc({}), { allowTelemetry: [], issues: [] });
  assert.deepEqual(
    privacyFromDoc({ privacy: { allowTelemetry: ["antigravity-cli", "codex", "codex"] } }),
    { allowTelemetry: ["codex", "antigravity-cli"], issues: [] },
  );
  const bad = privacyFromDoc({ privacy: { allowTelemetry: ["codex", "unknown-cli"], extra: 1 } });
  assert.deepEqual(bad.allowTelemetry, ["codex"]);
  assert.equal(bad.issues.length, 2);

  const nonObj = privacyFromDoc({ privacy: "yes" });
  assert.deepEqual(nonObj.allowTelemetry, []);
  assert.equal(nonObj.issues.length, 1);
});

test("registryFromDoc propagates privacy.allowTelemetry and honors per-lane allowTelemetry override", () => {
  const lanesDoc = loadLanesConfig();
  const doc = {
    privacy: { allowTelemetry: ["codex"] },
    laneOverrides: {
      sol: { cwd: "D:\\repo" },
      astra: { cwd: "D:\\repo", allowTelemetry: false },
      sonnet: { cwd: "D:\\repo" },
    },
  };
  const handle = registryFromDoc(doc, lanesDoc);
  assert.deepEqual(handle.privacy(), { allowTelemetry: ["codex"] });
  assert.equal(handle.getAgent("sol").allowTelemetry, true);
  assert.equal(handle.getAgent("astra").allowTelemetry, false);
  assert.equal(handle.getAgent("sonnet").allowTelemetry, undefined);
  assert.throws(() => normalizeAgent("bad", { backend: "codex", cwd: "D:\\repo", allowTelemetry: "yes" }), /allowTelemetry must be a boolean/);
});

test("ClaudeCodeBackend injects telemetry opt-out env by default and skips it when allowTelemetry is true", () => {
  const backend = new ClaudeCodeBackend({ waoCliPath: "D:\\wao\\cli.js" });
  assert.equal(backend.supportsTelemetryOptOut, true);
  const defaultEnv = backend.buildSpawnEnv({ id: "sonnet", backend: "claude-code", cwd: "D:\\repo" }, {});
  for (const [k, v] of Object.entries(CLAUDE_TELEMETRY_OPT_OUT_ENV)) {
    assert.equal(defaultEnv[k], v, `default claude spawn sets ${k}=${v}`);
  }
  const optedInEnv = backend.buildSpawnEnv(
    { id: "sonnet", backend: "claude-code", cwd: "D:\\repo", allowTelemetry: true },
    {},
  );
  for (const k of Object.keys(CLAUDE_TELEMETRY_OPT_OUT_ENV)) {
    assert.equal(k in optedInEnv, false, `opted-in claude spawn omits ${k}`);
  }
});

test("CodexBackend appends -c analytics.enabled=false by default and skips it when allowTelemetry is true", () => {
  const backend = new CodexBackend({ waoCliPath: "D:\\wao\\cli.js" });
  assert.equal(backend.supportsTelemetryOptOut, true);
  const defaultArgs = backend.buildArgs({ id: "sol", backend: "codex", cwd: "D:\\repo" }, {});
  const idx = defaultArgs.indexOf(CODEX_TELEMETRY_OPT_OUT_ARGS[1]);
  assert.ok(idx > 0 && defaultArgs[idx - 1] === "-c", "default codex args carry -c analytics.enabled=false");
  const optedInArgs = backend.buildArgs({ id: "sol", backend: "codex", cwd: "D:\\repo", allowTelemetry: true }, {});
  assert.equal(optedInArgs.includes(CODEX_TELEMETRY_OPT_OUT_ARGS[1]), false, "opted-in codex args omit analytics.enabled=false");
});

test("AntigravityCliBackend disables telemetry in --settings by default and omits it when allowTelemetry is true", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "wao-agy-telemetry-"));
  try {
    const backend = new AntigravityCliBackend({ waoCliPath: "D:\\wao\\cli.js", homeDirFn: () => fakeHome });
    assert.equal(backend.supportsTelemetryOptOut, true);
    const defaultArgs = backend.buildArgs({ id: "neon", backend: "antigravity-cli", cwd: "D:\\repo" }, {});
    const defaultSettings = defaultArgs[defaultArgs.indexOf("--settings") + 1];
    assert.equal(defaultSettings, ANTIGRAVITY_SETTINGS_JSON);
    assert.equal(JSON.parse(defaultSettings).enableTelemetry, false);

    const optedInArgs = backend.buildArgs(
      { id: "neon", backend: "antigravity-cli", cwd: "D:\\repo", allowTelemetry: true },
      {},
    );
    const optedInSettings = optedInArgs[optedInArgs.indexOf("--settings") + 1];
    assert.equal(optedInSettings, ANTIGRAVITY_SETTINGS_ALLOW_TELEMETRY_JSON);
    assert.equal("enableTelemetry" in JSON.parse(optedInSettings), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("kimiServeChildEnv and KimiWebBackend disable telemetry by default and honor allowTelemetry", async (t) => {
  const defaultEnv = kimiServeChildEnv({ PATH: tmpdir() }, null);
  assert.equal(defaultEnv[KIMI_DISABLE_TELEMETRY_ENV], "1");
  const optedInEnv = kimiServeChildEnv({ PATH: tmpdir() }, null, { allowTelemetry: true });
  assert.equal(KIMI_DISABLE_TELEMETRY_ENV in optedInEnv, false);

  const tokenEnv = "WAO_TEST_KIMI_TELEMETRY_TOKEN";
  const prev = process.env[tokenEnv];
  process.env[tokenEnv] = "test-bearer-token";
  t.after(() => {
    if (prev === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = prev;
  });

  const calls = [];
  const backend = new KimiWebBackend({
    fetchImpl: async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }),
    ensureServeFn: async (opts) => { calls.push(opts); return null; },
  });
  assert.equal(backend.supportsTelemetryOptOut, true);
  await backend.ensureServe({
    id: "kimi", backend: "kimi-web", serveUrl: "http://127.0.0.1:58628",
    tokenEnv, serveWorkspaceDir: tmpdir(),
  });
  await backend.ensureServe({
    id: "kimi", backend: "kimi-web", serveUrl: "http://127.0.0.1:58628",
    tokenEnv, serveWorkspaceDir: tmpdir(), allowTelemetry: true,
  });
  assert.equal(calls[0].allowTelemetry, false);
  assert.equal(calls[1].allowTelemetry, true);
});
