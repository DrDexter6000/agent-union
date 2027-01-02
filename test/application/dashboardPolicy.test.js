import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDashboardPolicy, DEFAULT_DASHBOARD_HOLD, EMPTY_DASHBOARD_POLICY } from "../../src/application/dashboardPolicy.js";
import { acquireRegistryWriteLock, releaseRegistryWriteLock, sha256OfRaw } from "../../src/registryFileWrite.js";
import { readRegistryAttempt, ROUTE_PURPOSES } from "../../src/registry.js";

const NOW = Date.UTC(2026, 11, 22, 8);
const LANES = {
  ok: true,
  sha256: "c".repeat(64),
  lanes: ["sol", "astra", "extra"].map((id) => ({ id, backend: "codex", model: { id: "gpt-test" } })),
  issues: [],
};
const tight = {
  status: "ok", balances: [], limits: [{ limitName: null, windows: [{
    windowMins: 300, usedPercent: 85, resetsAt: null, nextRegen: null,
  }] }],
};

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-dashboard-policy-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const registryPath = join(dir, "agents.json");
  const routeStatePath = join(dir, "route-state.json");
  const snapshotPath = join(dir, "snapshot.json");
  const doc = {
    agents: { private: { backend: "codex", cwd: "/home/fixture/project", model: { id: "gpt-private" } } },
    laneOverrides: { sol: {}, astra: {}, extra: {} },
    routes: {
      quota: { regen: { tightAtPct: 17 } },
      worker: { mode: "first", order: [["sol", "astra"], "extra"], lock: { lane: "sol", level: "until-exhausted" } },
      image: { mode: "first", order: [["private", "astra"]] },
      notes: ["选择准则"],
    },
    lanePolicy: { sol: { use: "作主力" }, extra: { dispatchHold: "休息", hideOnDashboard: true } },
    futureSetting: { keep: [1, true] },
  };
  const raw = JSON.stringify(doc, null, 4) + "\r\n";
  writeFileSync(registryPath, raw);
  writeFileSync(routeStatePath, '{"rotation":{},"regenTight":{}}\n');
  writeFileSync(snapshotPath, '{}\n');
  const service = createDashboardPolicy({
    registryPath, routeStatePath, snapshotPath, lanesDoc: LANES, now: () => NOW,
    peekFn: async (input) => {
      assert.equal(input.snapshotPath, snapshotPath);
      assert.equal(input.now(), NOW);
      return { readings: new Map([["sol", tight]]), cacheKeys: new Map([["sol", "test-pool"]]) };
    },
    brandFor: (agent) => agent?.id === "private" ? "outside-closed-set" : "codex",
    ...options,
  });
  return { service, doc, raw, dir, registryPath, routeStatePath, snapshotPath };
}

test("reads a versioned policy, lane facts and the live route plan", async (t) => {
  const { service, raw } = fixture(t);
  const result = await service.read({ writable: true });
  assert.equal(result.configured, true);
  assert.equal(result.writable, true);
  assert.equal(result.version, sha256OfRaw(raw));
  assert.deepEqual(result.purposesOrder, ROUTE_PURPOSES);
  assert.deepEqual(result.lanes.map(({ id, brand, held, hasUse, hideOnDashboard, quota }) =>
    [id, brand, held, hasUse, hideOnDashboard, quota.state]), [
    ["sol", "codex", false, true, false, "tight"],
    ["astra", "codex", false, false, false, "untracked"],
    ["extra", "codex", true, false, true, "untracked"],
    ["private", null, false, false, false, "untracked"],
  ]);
  assert.deepEqual(result.policy.routes.purposes.worker.order, [["sol", "astra"], ["extra"]]);
  assert.equal(result.policy.routes.hasQuota, true);
  assert.deepEqual(Object.keys(result.policy.lanePolicy), ["sol", "astra", "extra"]);
  assert.equal(result.preview.purposes.worker.pick, "sol");
  assert.equal(result.preview.purposes.worker.lockState.status, "active_tight");
  assert.equal(JSON.stringify(result).includes("/home/fixture/project"), false);
});

test("the real engine yields to tight quota and a draft hold without changing any file", async (t) => {
  const { service, dir } = fixture(t);
  const snapshot = () => readdirSync(dir).map((name) => [name, readFileSync(join(dir, name))]);
  const before = snapshot();
  const draft = { routes: { purposes: { worker: {
    mode: "first", order: [["sol", "astra"], "private"], lock: { lane: "sol", level: "until-tight" },
    escalate: [{ lane: "extra", when: ["complex", "note"], note: "  独立核对  " }],
  } } } };
  const preview = await service.preview(draft);
  assert.equal(preview.ok, true);
  assert.equal(preview.preview.purposes.worker.pick, "astra");
  assert.equal(preview.preview.purposes.worker.lockState.status, "yielded_tight");
  assert.deepEqual(preview.preview.purposes.worker.escalateRules, [
    { lane: "extra", when: ["complex", "note"], note: "独立核对", legacy: false },
  ]);
  const paused = await service.preview({ ...draft, lanePolicy: { sol: { held: true, dispatchHold: null } } });
  assert.equal(paused.preview.purposes.worker.lockState.status, "yielded_paused");
  assert.deepEqual(snapshot(), before);
});

test("saves only the edited policy, backs up exact bytes and removes the lock and temp file", async (t) => {
  const { service, doc, dir, raw, registryPath } = fixture(t);
  const result = await service.save({
    expectedVersion: sha256OfRaw(raw),
    routes: { purposes: { worker: {
      mode: "rotate", order: [["astra"], ["sol", "private"]], lock: null,
      escalate: ["extra"], fallback: "image",
    } } },
    lanePolicy: { sol: { held: true, dispatchHold: "  ", hideOnDashboard: true } },
  });
  assert.equal(result.ok, true);
  assert.equal(result.writable, true);
  assert.match(result.backupFile, /^agents\.json\.bak-/);
  assert.deepEqual(readFileSync(join(dir, result.backupFile)), Buffer.from(raw));
  assert.deepEqual(readdirSync(dir).sort(), ["agents.json", result.backupFile, "route-state.json", "snapshot.json"].sort());
  assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")), {
    ...doc,
    routes: { ...doc.routes, worker: {
      mode: "rotate", order: ["astra", ["sol", "private"]],
      escalate: [{ lane: "extra", when: ["surplus", "complex"] }], fallback: "image",
    } },
    lanePolicy: { ...doc.lanePolicy, sol: { use: "作主力", dispatchHold: DEFAULT_DASHBOARD_HOLD, hideOnDashboard: true } },
  });
  const resumed = await service.save({
    expectedVersion: result.version,
    lanePolicy: { sol: { held: false, dispatchHold: "旧原因", hideOnDashboard: false } },
  });
  assert.equal(resumed.ok, true);
  assert.notEqual(resumed.backupFile, result.backupFile);
  assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")).lanePolicy.sol, { use: "作主力" });
});

test("rejects unknown fields and invalid declarative edits without writing", async (t) => {
  const { service, registryPath, raw, dir } = fixture(t);
  const worker = (entry) => ({ routes: { purposes: { worker: { mode: "first", order: ["sol"], ...entry } } } });
  for (const draft of [
    {}, { agents: {} }, { laneOverrides: {} }, { routes: { quota: {} } },
    { routes: { purposes: { unexpected: null } } },
    { lanePolicy: JSON.parse('{"__proto__":{"held":true}}') },
    ...["binary", "args", "env", "cwd", "credentialEnv", "use"].map((key) => ({ lanePolicy: { sol: { [key]: "x" } } })),
    worker({ order: [] }), worker({ order: [["sol", "sol"]] }), worker({ order: ["missing"] }),
    worker({ mode: "other" }), worker({ lock: { lane: "astra", level: "until-tight" } }),
    worker({ lock: { lane: "sol", level: "forever" } }),
    worker({ escalate: ["sol", "sol"] }), worker({ escalate: [{ lane: "sol", when: ["unsupported"] }] }),
    worker({ escalate: [{ lane: "sol", when: ["note"] }] }), worker({ fallback: "worker" }),
    worker({ fallback: "delivery-review" }),
    { routes: { notes: ["\u0001bad"] } }, { routes: { notes: Array(6).fill("note") } },
    { lanePolicy: { missing: { held: true } } }, { lanePolicy: { sol: { held: "true" } } },
    { lanePolicy: { sol: { dispatchHold: "a".repeat(201) } } },
    { lanePolicy: { sol: { hideOnDashboard: 0 } } },
  ]) {
    for (const result of [await service.preview(draft), await service.save({ expectedVersion: sha256OfRaw(raw), ...draft })]) {
      assert.deepEqual([result.ok, result.status, result.error, result.errors.length], [false, 400, "validation_failed", 1]);
    }
  }
  assert.equal((await service.save({ expectedVersion: "A".repeat(64), routes: { notes: [] } })).status, 400);
  assert.equal(readFileSync(registryPath, "utf8"), raw);
  assert.deepEqual(readdirSync(dir).sort(), ["agents.json", "route-state.json", "snapshot.json"]);
});

test("conflicts, a held lock and lossy input leave the source intact", async (t) => {
  const { service, raw, registryPath, dir } = fixture(t);
  const change = { expectedVersion: sha256OfRaw(raw), routes: { notes: [] } };
  assert.deepEqual(await service.save({ ...change, expectedVersion: "0".repeat(64) }), { ok: false, status: 409, error: "conflict" });
  const lock = acquireRegistryWriteLock(registryPath);
  try {
    assert.deepEqual(await service.save(change), { ok: false, status: 409, error: "locked" });
  } finally {
    releaseRegistryWriteLock(lock);
  }
  const lossy = '{"key":1,"key":2}';
  writeFileSync(registryPath, lossy);
  assert.deepEqual(await service.save({ ...change, expectedVersion: sha256OfRaw(lossy) }), { ok: false, status: 409, error: "lossy_source" });
  assert.equal(readFileSync(registryPath, "utf8"), lossy);
  assert.deepEqual(readdirSync(dir).sort(), ["agents.json", "route-state.json", "snapshot.json"]);
});

test("beforeRename detects an external edit made after the first version check", async (t) => {
  const externalRaw = '{"routes":{"notes":["external change"]}}';
  const { service, raw, registryPath, dir } = fixture(t, {
    async readRegistryAttemptFn(...args) {
      const attempt = await readRegistryAttempt(...args);
      writeFileSync(args[0], externalRaw);
      return attempt;
    },
  });
  const result = await service.save({ expectedVersion: sha256OfRaw(raw), routes: { notes: ["draft"] } });
  assert.deepEqual(result, { ok: false, status: 409, error: "conflict" });
  assert.equal(readFileSync(registryPath, "utf8"), externalRaw);
  const files = readdirSync(dir);
  const backups = files.filter((name) => name.startsWith("agents.json.bak-"));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(dir, backups[0]), "utf8"), raw);
  assert.deepEqual(files.sort(), ["agents.json", backups[0], "route-state.json", "snapshot.json"].sort());
});

test("a Git worktree rejects unignored sidecars and checks the actual backup name", async (t) => {
  const { service, dir, registryPath, raw } = fixture(t);
  execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  const request = { expectedVersion: sha256OfRaw(raw), routes: { notes: ["draft"] } };
  const conflict = { ok: false, status: 409, error: "sidecar_not_ignored" };
  assert.deepEqual(await service.save(request), conflict);
  const stamp = new Date(NOW).toISOString().replace(/:/g, "");
  const backupName = "agents.json.bak-" + stamp;
  const ignorePath = join(dir, ".gitignore");
  const patterns = "agents.json.wao-migrate.lock\nagents.json.wao-tmp-*\n";
  writeFileSync(ignorePath, patterns + backupName + "\n");
  writeFileSync(join(dir, backupName), "existing backup");
  assert.deepEqual(await service.save(request), conflict);
  assert.equal(readFileSync(registryPath, "utf8"), raw);
  assert.equal(readFileSync(join(dir, backupName), "utf8"), "existing backup");
  assert.deepEqual(readdirSync(dir).sort(), [".git", ".gitignore", "agents.json", backupName, "route-state.json", "snapshot.json"].sort());
  writeFileSync(ignorePath, patterns + "agents.json.bak-*\n");
  const result = await service.save(request);
  assert.equal(result.ok, true);
  assert.equal(result.backupFile, backupName + "-1");
  assert.equal(readFileSync(join(dir, result.backupFile), "utf8"), raw);
});

test("a rotation preview borrows the persisted record and calculates each configured purpose", async (t) => {
  const { service, routeStatePath } = fixture(t);
  const purposes = Object.fromEntries(ROUTE_PURPOSES.map((purpose) =>
    [purpose, { mode: "rotate", order: ["astra", "private"] }]));
  const stored = JSON.stringify({
    version: 1, rotation: { worker: { lane: "astra", runId: "run_test", at: NOW } }, regenTight: {},
  });
  writeFileSync(routeStatePath, stored);
  const result = await service.preview({ routes: { purposes } });
  assert.deepEqual(Object.keys(result.preview.purposes), ROUTE_PURPOSES);
  assert.equal(result.preview.purposes.worker.pick, "private");
  assert.equal(result.preview.purposes["plan-review"].pick, "astra");
  assert.equal(readFileSync(routeStatePath, "utf8"), stored);
  for (const content of [null, "{invalid"]) {
    if (content === null) rmSync(routeStatePath);
    else writeFileSync(routeStatePath, content);
    const fallback = await service.preview({ routes: { purposes } });
    assert.equal(fallback.preview.purposes.worker.pick, "astra");
  }
});

test("reads certification from the trusted run directory and degrades when its ledger disappears", async (t) => {
  const { dir, registryPath, routeStatePath, snapshotPath } = fixture(t);
  const service = createDashboardPolicy({
    registryPath, runDir: dir, routeStatePath, snapshotPath, lanesDoc: LANES,
    peekFn: async () => ({ readings: new Map(), cacheKeys: new Map() }),
  });
  const ledger = join(dir, "reliability-summary.json");
  writeFileSync(ledger, JSON.stringify({ workers: { sol: { status: "certified", backend: "codex", modelId: "gpt-test" } } }));
  assert.deepEqual((await service.read()).lanes.map(({ certification }) => certification), ["certified", null, null, null]);
  rmSync(ledger);
  assert.deepEqual((await service.read()).lanes.map(({ certification }) => certification), [null, null, null, null]);
});

test("malformed lane IDs and free-text paths in the registry stay off the wire", async (t) => {
  const { doc, registryPath, service } = fixture(t);
  const path = "/home/fixture/private-model";
  doc.agents[path] = doc.agents.private;
  doc.routes.worker = {
    mode: "first", order: [[path, "sol"]], lock: { lane: path, level: "until-tight" },
    escalate: [{ lane: "astra", when: ["note"], note: path }],
  };
  doc.routes.notes = [path];
  writeFileSync(registryPath, JSON.stringify(doc));
  const result = await service.read();
  assert.equal(result.configured, true);
  assert.equal(result.preview.purposes.worker.pick, "sol");
  assert.deepEqual(result.policy.routes.purposes.worker.order, [["sol"]]);
  assert.equal(JSON.stringify(result).includes(path), false);
});

test("a missing or malformed registry is read-only and raw parse errors are withheld", async (t) => {
  const { registryPath, service } = fixture(t);
  for (const content of [null, '{"secret":"do-not-reflect",broken}']) {
    if (content === null) rmSync(registryPath);
    else writeFileSync(registryPath, content);
    assert.deepEqual(await service.read({ writable: true }), {
      ...EMPTY_DASHBOARD_POLICY, issues: ["registry_unavailable"],
    });
  }
});

test("saving redacted display projections preserves raw registry text and omits spurious routes", async (t) => {
  const { doc, registryPath, service } = fixture(t);
  const rawHold = "pause /home/fixture/secret-build/run";
  const rawNote = "audit /home/fixture/secret-build/notes";
  const rawEscalate = "escalate /home/fixture/secret-build/gate";
  doc.lanePolicy = { sol: { dispatchHold: rawHold } };
  doc.routes.worker = {
    mode: "first",
    order: ["sol", "astra"],
    escalate: [{ lane: "astra", when: ["note"], note: rawEscalate }],
  };
  doc.routes.notes = [rawNote];
  writeFileSync(registryPath, JSON.stringify(doc, null, 2) + "\n");
  const first = await service.read({ writable: true });
  assert.notEqual(first.policy.lanePolicy.sol.dispatchHold, rawHold);
  assert.notEqual(first.policy.routes.notes[0], rawNote);
  assert.notEqual(first.policy.routes.purposes.worker.escalateRules[0].note, rawEscalate);
  const saved = await service.save({
    expectedVersion: first.version,
    routes: {
      purposes: {
        worker: {
          mode: "first",
          order: ["sol", "astra"],
          lock: { lane: "sol", level: "until-tight" },
          escalate: [{ lane: "astra", when: ["note"], note: first.policy.routes.purposes.worker.escalateRules[0].note }],
        },
      },
      notes: [first.policy.routes.notes[0], "second note"],
    },
    lanePolicy: {
      sol: { held: true, dispatchHold: first.policy.lanePolicy.sol.dispatchHold, hideOnDashboard: true },
    },
  });
  assert.equal(saved.ok, true);
  const onDisk = JSON.parse(readFileSync(registryPath, "utf8"));
  assert.equal(onDisk.lanePolicy.sol.dispatchHold, rawHold);
  assert.equal(onDisk.lanePolicy.sol.hideOnDashboard, true);
  assert.equal(onDisk.routes.notes[0], rawNote);
  assert.equal(onDisk.routes.notes[1], "second note");
  assert.equal(onDisk.routes.worker.escalate[0].note, rawEscalate);
  assert.deepEqual(onDisk.routes.worker.lock, { lane: "sol", level: "until-tight" });

  // Editing only lanePolicy on a registry without routes must not create routes: {}
  delete doc.routes;
  writeFileSync(registryPath, JSON.stringify(doc, null, 2) + "\n");
  const noRoutes = await service.read({ writable: true });
  const laneOnly = await service.save({
    expectedVersion: noRoutes.version,
    lanePolicy: { astra: { hideOnDashboard: true } },
  });
  assert.equal(laneOnly.ok, true);
  const afterLaneOnly = JSON.parse(readFileSync(registryPath, "utf8"));
  assert.equal(Object.hasOwn(afterLaneOnly, "routes"), false);
});

test("reads, previews, saves and resets routes.quota while preserving extra currencies and rejecting invalid thresholds", async (t) => {
  const { doc, registryPath, service } = fixture(t);
  doc.routes.quota = {
    subscription: { surplusRatio: 1.3, shortLowPct: 25 },
    regen: { tightAtPct: 30 },
    balanceStopBelow: { CNY: 15, USD: 2 },
    usdToCny: 7.1,
  };
  writeFileSync(registryPath, JSON.stringify(doc, null, 2) + "\n");
  const initial = await service.read({ writable: true });
  assert.deepEqual(initial.policy.routes.quota, {
    subscription: { surplusRatio: 1.3, tightRatio: 0.8, longLowPct: 5, shortLowPct: 25 },
    regen: { tightAtPct: 30, clearAtPct: 60, surplusClearAtPct: 60, surplusAbovePct: 80 },
    balanceStopBelow: { CNY: 15 },
    usdToCny: 7.1,
  });
  assert.deepEqual(initial.quotaDefaults, {
    subscription: { surplusRatio: 1.2, tightRatio: 0.8, longLowPct: 5, shortLowPct: 20 },
    regen: { tightAtPct: 40, clearAtPct: 60, surplusClearAtPct: 60, surplusAbovePct: 80 },
    balanceStopBelow: { CNY: 10 },
    usdToCny: 6.8,
  });

  // Invalid quota shapes and inverted ranges are rejected without touching disk.
  for (const badQuota of [
    {},
    { subscription: {} },
    { subscription: { tightRatio: 1.5, surplusRatio: 1.2 } },
    { subscription: { surplusRatio: 0 } },
    { subscription: { shortLowPct: 101 } },
    { regen: {} },
    { regen: { tightAtPct: 70, clearAtPct: 60 } },
    { regen: { surplusClearAtPct: 85, surplusAbovePct: 80 } },
    { regen: { tightAtPct: 101 } },
    { balanceStopBelow: { CNY: 0 } },
    { usdToCny: -1 },
  ]) {
    const res = await service.preview({ routes: { quota: badQuota } });
    assert.deepEqual([res.ok, res.status, res.error], [false, 400, "validation_failed"]);
  }

  // Save updated quota: preserves extra USD currency, omits fields equal to defaults.
  const saved = await service.save({
    expectedVersion: initial.version,
    routes: {
      quota: {
        subscription: { surplusRatio: 1.25, tightRatio: 0.8, longLowPct: 5, shortLowPct: 20 },
        regen: { tightAtPct: 35, clearAtPct: 60, surplusClearAtPct: 60, surplusAbovePct: 85 },
        balanceStopBelow: { CNY: 10 },
        usdToCny: 6.8,
      },
    },
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")).routes.quota, {
    subscription: { surplusRatio: 1.25 },
    regen: { tightAtPct: 35, surplusAbovePct: 85 },
    balanceStopBelow: { USD: 2 },
  });

  // Resetting via quota: null removes routes.quota completely.
  const reset = await service.save({ expectedVersion: saved.version, routes: { quota: null } });
  assert.equal(reset.ok, true);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(registryPath, "utf8")).routes, "quota"), false);
  assert.equal(reset.policy.routes.hasQuota, false);
});

test("reads, previews, saves and clears privacy.allowTelemetry while rejecting unsupported backends", async (t) => {
  const { registryPath, service } = fixture(t);
  const initial = await service.read({ writable: true });
  assert.deepEqual(initial.telemetryBackends, ["claude-code", "codex", "kimi-web"]);
  assert.deepEqual(initial.policy.privacy, { allowTelemetry: [] });

  // Reject unsupported backends and malformed shapes.
  for (const badPrivacy of [
    {},
    { allowTelemetry: "codex" },
    { allowTelemetry: ["zcode"] },
    { allowTelemetry: ["antigravity-cli"] },
    { allowTelemetry: ["unknown-cli"] },
    { allowTelemetry: ["codex"], extra: true },
  ]) {
    const res = await service.preview({ privacy: badPrivacy });
    assert.deepEqual([res.ok, res.status, res.error], [false, 400, "validation_failed"]);
  }

  // Save opted-in backends (canonical order, deduped).
  const saved = await service.save({
    expectedVersion: initial.version,
    privacy: { allowTelemetry: ["kimi-web", "codex", "codex"] },
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.policy.privacy, { allowTelemetry: ["codex", "kimi-web"] });
  assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")).privacy, {
    allowTelemetry: ["codex", "kimi-web"],
  });

  // Clearing back to empty deletes top-level privacy cleanly.
  const cleared = await service.save({
    expectedVersion: saved.version,
    privacy: { allowTelemetry: [] },
  });
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.policy.privacy, { allowTelemetry: [] });
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(registryPath, "utf8")), "privacy"), false);
});

test("reads, previews, saves, disables and resets lanePolicy.peak overrides", async (t) => {
  const { registryPath, service } = fixture(t);
  const initial = await service.read({ writable: true });
  assert.deepEqual(initial.peakDays, ["weekdays", "daily"]);
  assert.ok(initial.peakTimezones.includes("UTC+8") && initial.peakTimezones.includes("UTC-5"));

  // Reject malformed peak shapes without writing.
  for (const badPeak of [
    "14:00-18:00",
    { days: "weekends", hours: ["14:00-18:00"] },
    { days: "daily", hours: ["18:00-14:00"] },
    { days: "daily", hours: ["14:00-18:00"], tz: "UTC+14" },
  ]) {
    const res = await service.preview({ lanePolicy: { sol: { peak: badPeak } } });
    assert.deepEqual([res.ok, res.status, res.error], [false, 400, "validation_failed"]);
  }

  // Add a custom peak on a lane without builtin peak (sol).
  const added = await service.save({
    expectedVersion: initial.version,
    lanePolicy: {
      sol: { peak: { days: "daily", tz: "UTC-5", hours: ["09:00-12:00", "14:00-18:00"], effect: "美东高峰" } },
    },
  });
  assert.equal(added.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")).lanePolicy.sol.peak, {
    days: "daily",
    hours: ["09:00-12:00", "14:00-18:00"],
    effect: "美东高峰",
    tz: "UTC-5",
  });
  assert.deepEqual(added.policy.lanePolicy.sol.peak, {
    days: "daily",
    tz: "UTC-5",
    hours: ["09:00-12:00", "14:00-18:00"],
    effect: "美东高峰",
  });

  // Clearing back to null removes lanePolicy.sol.peak since sol has no builtin peak.
  const cleared = await service.save({
    expectedVersion: added.version,
    lanePolicy: { sol: { peak: null } },
  });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.policy.lanePolicy.sol.peak, null);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(registryPath, "utf8")).lanePolicy?.sol ?? {}, "peak"), false);
});
