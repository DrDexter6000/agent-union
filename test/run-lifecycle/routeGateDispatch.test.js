// test/run-lifecycle/routeGateDispatch.test.js
//
// 第 346 批：派工路线核对——CLI `wao run` 入口的端到端钉（前台 --format json、
// 后台 dispatchRunFn 缝）+ run.started.route 事实 + 受理后轮换记录。
//
// 断言对应任务书：
//   - 符合路线照派：回执 route="ok"、run.started 带_route 事实、轮换已记；
//   - 不符合且 firm、没带 --why：typed 拒派（lane_off_route），消息含该派谁与
//     --why，零副作用（backend 未 spawn）、不记轮换；
//   - 带 --why：照派，run.started.route.why 在场（原文脱敏后）；
//   - escalate 车道要 --why；
//   - --read-only 不核对；没写路线表完全不变（无 route 键/无行/无轮换文件）；
//   - 路线表写坏（允许池无法确定）：拒派、零副作用；
//   - 池外车道普通 --why 拒派；"用户指定："照派且不记轮换；
//   - --purpose 闭集外具名拒绝；
//   - 后台派发：routeFact 穿线 dispatchRun，受理后记轮换；
//   - CLI retry 同样过暂停与池外门禁（拒派零 spawn；用户指定放行）。
//
// 夹具与 dispatchHold.test.js 同款：车道表/路线表走 tmpdir 注册表文件（私有层
// routes 键），额度借读注入空读数（全部 untracked=可用），backend 全注入——零
// 真实派发、零真实路线状态文件。嵌套派发门显式豁免（同 dispatchHold）。
process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

import { readRegistry, readRegistryAttempt } from "../../src/registry.js";
import { runCommand } from "../../src/commands/run.js";
import { retryCommand } from "../../src/commands/lifecycle.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import { readTranscript, JsonlTranscript } from "../../src/transcript.js";
import { LANE_OFF_ROUTE_CODE, DispatchPurposeConflictError } from "../../src/application/routeCheck.js";
import { continueRun } from "../../src/application/runContinue.js";
import { quotaReadingOk, quotaWindow } from "../../src/backends/quotaRead.js";

// ── 夹具 ─────────────────────────────────────────────────────────────────────

const LANES = {
  ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
  lanes: [
    { id: "glm-a", backend: "claude-code", model: { id: "bigmodel-api/GLM-5" }, reasoning: {}, aliases: {} },
    { id: "glm-b", backend: "claude-code", model: { id: "glm-4-air" }, reasoning: {}, aliases: {} },
    { id: "exp-z", backend: "claude-code", model: { id: "claude-opus-5" }, reasoning: {}, aliases: {} },
  ],
};

const ROUTES_RAW = {
  worker: { order: [["glm-a", "glm-b"]], mode: "first", escalate: ["exp-z"] },
};

const peekEmpty = async () => ({ readings: new Map(), cacheKeys: new Map() });

test("CLI run 拒派结构化加码时直接显示命中条件，worker 尚未启动", async () => {
  const h = await makeEnv({
    routes: { worker: { order: ["glm-a"], mode: "first", escalate: [
      { lane: "exp-z", when: ["complex", "note"], note: "验证跨模块影响" },
    ] } },
  });
  try {
    await assert.rejects(
      () => runCommand(["exp-z", "--prompt", "t"], h.cfg),
      (error) => {
        assert.equal(error.name, "LaneOffRouteError");
        assert.match(error.message, /跨模块大改动（涉及 ≥10 个文件/);
        assert.match(error.message, /自定义条件：验证跨模块影响。满足任一项即启用，请在 --why 中写明命中项。可替代常规席：glm-a$/);
        return true;
      },
    );
    assert.equal(h.capture.spawned, 0);
  } finally { h.cleanup(); }
});

function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name T", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# t\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "pipe" });
  execSync("git commit -m i", { cwd: dir, stdio: "pipe" });
}
function cleanupDir(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

function fakeBackendFactory(capture) {
  return {
    supportsRoleContract: true, sessionOutlivesProcess: false,
    validateAgentPolicy() {},
    async spawn(agent, task) {
      capture.spawned += 1;
      capture.lastAgentId = agent.id ?? null;
      return {
        backend: "claude-code", backendSessionId: "s1", messageId: "m1", admittedSeq: 5,
        async *events() { yield { kind: "done", reason: "completed" }; },
        abort: async () => {},
      };
    },
    defaultBinary() { return "node"; }, credentialEnvNames: () => [],
  };
}

async function makeEnv({ routes = ROUTES_RAW, holds = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-routegate-"));
  makeGitRepo(dir);
  const registryPath = join(dir, "agents.json");
  const laneOverrides = {};
  for (const lane of LANES.lanes) laneOverrides[lane.id] = { cwd: dir };
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides,
    ...(routes ? { routes } : {}),
    ...(holds ? { lanePolicy: holds } : {}),
  }), "utf8");
  const routeStatePath = join(dir, "route-state.json");
  const capture = { spawned: 0 };
  const cfg = {
    registry: registryPath,
    runDir: join(dir, "runs"),
    readRegistry: async (p, lanesDoc) => readRegistry(registryPath, lanesDoc),
    backendFor: () => fakeBackendFactory(capture),
    loadLanesConfigFn: () => LANES,
    laneQuotaPeekFn: peekEmpty,
    routeStatePath,
  };
  return { dir, cfg, capture, routeStatePath, cleanup: () => cleanupDir(dir) };
}

async function withCapturedConsole(fn) {
  const stderr = [];
  const stdout = [];
  const origErr = console.error;
  const origLog = console.log;
  console.error = (...a) => { stderr.push(a.join(" ")); };
  console.log = (...a) => { stdout.push(a.join(" ")); };
  try {
    await fn();
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
  return { stderr, stdout };
}

async function readStartedFact(cfg, runId) {
  const events = await readTranscript(resolveTranscriptPath(cfg.runDir, runId));
  return events.find((e) => e?.type === "run.started") ?? null;
}

// ── 前台 --format json ───────────────────────────────────────────────────────

test("符合路线：照派，回执 route=\"ok\"，run.started.route 在场，轮换已记", async () => {
  const h = await makeEnv();
  try {
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["glm-a", "--prompt", "t", "--format", "json"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route, "ok", "符合路线回执只加一个字段 route=\"ok\"");
    const started = await readStartedFact(h.cfg, parsed.runId);
    assert.deepEqual(started?.route, { purpose: "worker", verdict: "ok", expected: ["glm-a", "glm-b"] },
      "run.started 带核对事实（pick 所在格成员）");
    const doc = JSON.parse(readFileSync(h.routeStatePath, "utf8"));
    assert.equal(doc.rotation.worker.lane, "glm-a", "受理后记轮换");
    assert.equal(doc.rotation.worker.runId, parsed.runId);
  } finally { h.cleanup(); }
});

test("所选车道紧张：stderr 一行额度提醒，照派、回执 route 仍是 \"ok\"", async () => {
  const h = await makeEnv();
  // 额度借读：glm-a 周窗口剩 10%（CLI 用真实时钟，重置时刻按此刻算）。
  h.cfg.laneQuotaPeekFn = async () => ({
    readings: new Map([["glm-a", quotaReadingOk(
      { limits: [{ limitId: null, limitName: null, windows: [quotaWindow(10080, 90, Date.now() + 5 * 86_400_000)] }], balances: [] },
      new Date().toISOString(),
      "fake-source",
    )]]),
    cacheKeys: new Map([["glm-a", "K-glm-a"]]),
  });
  try {
    const { stdout, stderr } = await withCapturedConsole(async () => {
      await runCommand(["glm-a", "--prompt", "t", "--format", "json"], h.cfg);
    });
    assert.deepEqual(stderr.filter((l) => l.includes("额度提醒")), ["[wao] 额度提醒：glm-a 紧张，剩 10%"]);
    assert.equal(JSON.parse(stdout.join("\n")).route, "ok");
    assert.equal(h.capture.spawned, 1);
  } finally { h.cleanup(); }
});

test("同组成员也算符合：pick=glm-a 派 glm-b 照派（expected 含两成员）", async () => {
  const h = await makeEnv();
  try {
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["glm-b", "--prompt", "t", "--format", "json"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route, "ok");
    const started = await readStartedFact(h.cfg, parsed.runId);
    assert.deepEqual(started?.route?.expected, ["glm-a", "glm-b"]);
  } finally { h.cleanup(); }
});

test("不符合且 firm、没带 --why：typed 拒派（消息含该派谁与 --why），零副作用、不记轮换", async () => {
  const h = await makeEnv();
  try {
    await assert.rejects(
      () => runCommand(["exp-z", "--prompt", "t", "--format", "json"], h.cfg),
      (error) => {
        assert.equal(error.name, "LaneOffRouteError");
        assert.equal(error.reasonCode, LANE_OFF_ROUTE_CODE);
        assert.ok(error.message.includes("glm-a"), "该派谁");
        assert.ok(error.message.includes("--why"), "怎么坚持");
        return true;
      },
    );
    assert.equal(h.capture.spawned, 0, "零副作用（backend 未 spawn）");
    assert.ok(!existsSync(h.routeStatePath), "拒派不记轮换（文件未建）");
  } finally { h.cleanup(); }
});

test("带 --why：照派，run.started.route.why 在场（脱敏后），回执 verdict=off_route_why", async () => {
  const h = await makeEnv();
  try {
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["exp-z", "--prompt", "t", "--format", "json", "--why", "用户指定 token"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route.verdict, "off_route_why");
    assert.deepEqual(parsed.route.expected, ["glm-a", "glm-b"]);
    assert.equal(parsed.route.purpose, "worker");
    const started = await readStartedFact(h.cfg, parsed.runId);
    assert.equal(started?.route?.verdict, "off_route_why");
    assert.equal(started?.route?.why, "用户指定 token", "why 原文（无秘密时脱敏链原样）");
    assert.deepEqual(started?.route?.expected, ["glm-a", "glm-b"], "run.started.route 与回执同源");
  } finally { h.cleanup(); }
});

test("escalate 车道要 --why：没带拒派（inEscalate 语义由 routeCheck 单测钉），带了照派", async () => {
  const h = await makeEnv();
  try {
    await assert.rejects(
      () => runCommand(["exp-z", "--prompt", "t"], h.cfg),
      (error) => error.name === "LaneOffRouteError",
    );
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["exp-z", "--prompt", "t", "--format", "json", "--why", "用户指定"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route.verdict, "off_route_why");
  } finally { h.cleanup(); }
});

test("--read-only 不核对：偏离车道照派，无 route 键、无提示行", async () => {
  const h = await makeEnv();
  try {
    const { stdout, stderr } = await withCapturedConsole(async () => {
      await runCommand(["exp-z", "--prompt", "t", "--format", "json", "--read-only"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route, undefined, "只读派发不核对（键缺省）");
    assert.equal(stderr.some((l) => l.includes("路线")), false, "无路线行");
    assert.equal(h.capture.spawned, 1);
  } finally { h.cleanup(); }
});

test("没写路线表：完全不变——无 route 键、无行、偏离车道照派、无轮换文件", async () => {
  const h = await makeEnv({ routes: null });
  try {
    const { stdout, stderr } = await withCapturedConsole(async () => {
      await runCommand(["exp-z", "--prompt", "t", "--format", "json"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route, undefined);
    assert.equal(stderr.some((l) => l.includes("路线")), false);
    assert.equal(h.capture.spawned, 1);
    assert.ok(!existsSync(h.routeStatePath));
  } finally { h.cleanup(); }
});

test("路线表写坏：允许池无法确定 → 拒派，零副作用、不记轮换", async () => {
  const h = await makeEnv({ routes: { worker: { order: "not-a-cell" } } });
  try {
    await assert.rejects(
      () => runCommand(["glm-a", "--prompt", "t", "--format", "json"], h.cfg),
      (error) => {
        assert.equal(error.name, "LaneOffRouteError");
        assert.equal(error.blockKind, "route_invalid");
        assert.ok(error.message.includes("wao registry validate"), error.message);
        return true;
      },
    );
    assert.equal(h.capture.spawned, 0);
    assert.ok(!existsSync(h.routeStatePath));
  } finally { h.cleanup(); }
});

test("池外车道：普通 --why 拒派；--why 用户指定：… 照派 off_route_why、不记轮换", async () => {
  const h = await makeEnv({ routes: { worker: { order: [["glm-a"]], mode: "first", escalate: [] } } });
  try {
    await assert.rejects(
      () => runCommand(["exp-z", "--prompt", "t", "--why", "确有理由"], h.cfg),
      (error) => error.blockKind === "out_of_pool" && error.hardBlock === true,
    );
    assert.equal(h.capture.spawned, 0);
    const { stdout, stderr } = await withCapturedConsole(async () => {
      await runCommand(["exp-z", "--prompt", "t", "--format", "json", "--why", "用户指定：本轮点名 exp-z"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route.verdict, "off_route_why");
    assert.ok(stderr.includes("[wao] 用户指定豁免（池外）：exp-z"), stderr.join("\n"));
    assert.equal(h.capture.spawned, 1);
    assert.ok(!existsSync(h.routeStatePath), "豁免不记轮换");
  } finally { h.cleanup(); }
});

test("--purpose 闭集外具名拒绝；--purpose 合法成员覆盖缺省用途", async () => {
  const h = await makeEnv();
  try {
    await assert.rejects(
      () => runCommand(["glm-a", "--prompt", "t", "--purpose", "no-such"], h.cfg),
      (error) => {
        assert.ok(error.message.includes("--purpose must be one of the closed set"));
        assert.ok(error.message.includes("worker"));
        return true;
      },
    );
    // purpose=worker 是缺省；显式给出同值 → 行为一致（已由第一条用例覆盖）。
  } finally { h.cleanup(); }
});

test("--route-no-rotation：照常核对并记 run.started.route，受理后不写轮换状态（前台/后台；不带照旧记）", async () => {
  const seed = JSON.stringify({
    version: 1,
    rotation: { worker: { lane: "glm-b", runId: "run_before", at: "2023-11-14T22:13:20.000Z" } },
    regenTight: {},
  });
  const h = await makeEnv();
  try {
    writeFileSync(h.routeStatePath, seed, "utf8");
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["exp-z", "--prompt", "t", "--format", "json", "--why", "cert", "--route-no-rotation"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route.verdict, "off_route_why", "照常核对路线");
    const started = await readStartedFact(h.cfg, parsed.runId);
    assert.equal(started?.route?.verdict, "off_route_why");
    assert.equal(started?.route?.why, "cert", "run.started.route 照常记录");
    assert.equal(readFileSync(h.routeStatePath, "utf8"), seed, "带旗标时已有轮换状态文件逐字不变");
    assert.equal(h.capture.spawned, 1);

    const plainOut = await withCapturedConsole(async () => {
      await runCommand(["exp-z", "--prompt", "t", "--format", "json", "--why", "cert"], h.cfg);
    });
    const plain = JSON.parse(plainOut.stdout.join("\n"));
    const afterDoc = JSON.parse(readFileSync(h.routeStatePath, "utf8"));
    assert.equal(afterDoc.rotation.worker.lane, "exp-z", "偏离路线、不带旗标的派发照旧记轮换");
    assert.equal(afterDoc.rotation.worker.runId, plain.runId, "不带旗标时照旧记轮换");

    let bgCalled = 0;
    const bgPath = join(h.dir, "route-state-bg.json");
    const bgOut = await withCapturedConsole(async () => {
      await runCommand(["glm-a", "--prompt", "t", "--background", "--route-no-rotation"], {
        ...h.cfg,
        routeStatePath: bgPath,
        dispatchRunFn: async () => {
          bgCalled += 1;
          return { accepted: true, runId: "run_bg_norot", state: "pending", providerSessionRouting: "not_used", continuable: false };
        },
      });
    });
    assert.equal(bgCalled, 1, "后台照常受理派发");
    assert.equal(JSON.parse(bgOut.stdout.join("\n")).route, "ok");
    assert.ok(!existsSync(bgPath), "后台带旗标也不写轮换文件");

    await assert.rejects(
      () => runCommand(["glm-a", "--prompt", "t", "--route-no-rotation", "yes"], h.cfg),
      (error) => {
        assert.ok(error.message.includes("--route-no-rotation takes no value"));
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("CLI 缺省用途 lane_off_route 拒派末尾带说明；显式 --purpose worker 不带", async () => {
  const NOTE = "（没写 --purpose，按 worker 算；会审请用 wao consult run，其他用途写 --purpose）";
  const h = await makeEnv();
  try {
    await assert.rejects(
      () => runCommand(["exp-z", "--prompt", "t"], h.cfg),
      (error) => {
        assert.equal(error.name, "LaneOffRouteError");
        assert.ok(error.message.endsWith(NOTE), `缺省用途拒派带说明：${error.message}`);
        return true;
      },
    );
    await assert.rejects(
      () => runCommand(["exp-z", "--prompt", "t", "--purpose", "worker"], h.cfg),
      (error) => {
        assert.equal(error.name, "LaneOffRouteError");
        assert.ok(!error.message.includes(NOTE), "显式 --purpose worker 不带说明");
        return true;
      },
    );
  } finally { h.cleanup(); }
});

// ── CLI 读轮换状态（rotate 路线）──────────────────────────────────────────────

test("CLI rotate 路线读轮换状态：上一单是 glm-a → 选 glm-b 放行、选 glm-a 拒派", async () => {
  const h = await makeEnv({ routes: { worker: { order: [["glm-a"], ["glm-b"]], mode: "rotate", escalate: [] } } });
  try {
    mkdirSync(h.dir, { recursive: true });
    writeFileSync(h.routeStatePath, JSON.stringify({
      version: 1,
      rotation: { worker: { lane: "glm-a", runId: "run_prev", at: "2023-11-14T22:13:20.000Z" } },
      regenTight: {},
    }), "utf8");
    // 上一单 glm-a → 轮到 glm-b：选 b 放行（expected=[glm-b]）。
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["glm-b", "--prompt", "t", "--format", "json"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route, "ok");
    const started = await readStartedFact(h.cfg, parsed.runId);
    assert.deepEqual(started?.route?.expected, ["glm-b"], "pick 已按轮换记录转到下一格");
  } finally { h.cleanup(); }

  // 独立夹具（第一单受理后自己会写轮换记录）：对着种子状态选上一单那条
  // glm-a（不在 pick 的格里）→ firm 拒派。
  const h2 = await makeEnv({ routes: { worker: { order: [["glm-a"], ["glm-b"]], mode: "rotate", escalate: [] } } });
  try {
    writeFileSync(h2.routeStatePath, JSON.stringify({
      version: 1,
      rotation: { worker: { lane: "glm-a", runId: "run_prev", at: "2023-11-14T22:13:20.000Z" } },
      regenTight: {},
    }), "utf8");
    await assert.rejects(
      () => runCommand(["glm-a", "--prompt", "t"], h2.cfg),
      (error) => error.name === "LaneOffRouteError",
    );
  } finally { h2.cleanup(); }
});

test("frontend-design 借 worker 的 rotate 路线：连派两单轮到下一格，worker 轮换记录不变", async () => {
  const h = await makeEnv({
    routes: {
      "frontend-design": { order: [["frontend-only"]], mode: "rotate", escalate: [], fallback: "worker" },
      worker: { order: [["glm-a"], ["glm-b"]], mode: "rotate", escalate: [] },
    },
  });
  try {
    writeFileSync(h.routeStatePath, JSON.stringify({
      version: 1,
      rotation: { worker: { lane: "glm-b", runId: "run_worker_before", at: "2023-11-14T22:13:20.000Z" } },
      regenTight: {},
    }), "utf8");

    const firstOut = await withCapturedConsole(async () => {
      await runCommand(["glm-a", "--prompt", "first", "--purpose", "frontend-design", "--format", "json"], h.cfg);
    });
    const first = JSON.parse(firstOut.stdout.join("\n"));
    assert.equal(first.route, "ok");
    let doc = JSON.parse(readFileSync(h.routeStatePath, "utf8"));
    assert.equal(doc.rotation["frontend-design"].lane, "glm-a");
    assert.equal(doc.rotation["frontend-design"].runId, first.runId);
    assert.deepEqual(doc.rotation.worker, { lane: "glm-b", runId: "run_worker_before", at: "2023-11-14T22:13:20.000Z" });

    const secondOut = await withCapturedConsole(async () => {
      await runCommand(["glm-b", "--prompt", "second", "--purpose", "frontend-design", "--format", "json"], h.cfg);
    });
    const second = JSON.parse(secondOut.stdout.join("\n"));
    assert.equal(second.route, "ok", "第二单按 frontend-design 的上一轮 glm-a 轮到 glm-b");
    const started = await readStartedFact(h.cfg, second.runId);
    assert.deepEqual(started?.route?.expected, ["glm-b"]);
    doc = JSON.parse(readFileSync(h.routeStatePath, "utf8"));
    assert.equal(doc.rotation["frontend-design"].lane, "glm-b");
    assert.equal(doc.rotation["frontend-design"].runId, second.runId);
    assert.deepEqual(doc.rotation.worker, { lane: "glm-b", runId: "run_worker_before", at: "2023-11-14T22:13:20.000Z" });
  } finally { h.cleanup(); }
});

// ── 后台派发（dispatchRunFn 缝——不 fork 真实 runner） ────────────────────────

test("后台派发：routeFact 穿线 dispatchRun，受理后记轮换；拒派在 fork 之前", async () => {
  const h = await makeEnv();
  try {
    let captured = null;
    const cfgBg = {
      ...h.cfg,
      dispatchRunFn: async (input) => {
        captured = input;
        return { accepted: true, runId: "run_bg_1", state: "pending", providerSessionRouting: "not_used", continuable: false };
      },
    };
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["glm-a", "--prompt", "t", "--background"], cfgBg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route, "ok", "后台受理回执带 route");
    assert.deepEqual(captured?.routeFact, { purpose: "worker", verdict: "ok", expected: ["glm-a", "glm-b"] },
      "routeFact 穿线共享派发服务");
    const doc = JSON.parse(readFileSync(h.routeStatePath, "utf8"));
    assert.equal(doc.rotation.worker.runId, "run_bg_1");

    // 后台拒派：fork 之前拒绝（dispatchRunFn 未被调）。
    let dispatchCalls = 0;
    const cfgRefuse = {
      ...h.cfg,
      dispatchRunFn: async () => { dispatchCalls += 1; return { accepted: true, runId: "x", state: "pending" }; },
    };
    await assert.rejects(
      () => runCommand(["exp-z", "--prompt", "t", "--background"], cfgRefuse),
      (error) => error.name === "LaneOffRouteError",
    );
    assert.equal(dispatchCalls, 0, "拒派零 fork");
  } finally { h.cleanup(); }
});

// ── CLI retry：重派同样过门禁 ─────────────────────────────────────────────────

/** 落一份可重派的原运行转录。 */
async function writeSourceRun(h, runId, agentId, startedFields = {}) {
  const t = new JsonlTranscript(join(h.cfg.runDir, `${runId}.jsonl`), { runId, agentId });
  await t.append("run.started", { backend: "claude-code", cwd: h.dir, ...startedFields });
  await t.append("prompt.sent", { prompt: "# 原任务" });
  await t.transitionState(null, "pending", "seed");
  await t.transitionState("pending", "completed", "done");
}

test("CLI retry：暂停与池外车道不能借重派复活（零 spawn）；用户指定放行；不记轮换", async () => {
  const h = await makeEnv({
    routes: {
      worker: { order: [["glm-a", "glm-b"]], mode: "first", escalate: [] },
      image: { order: [["glm-a"]], mode: "first", escalate: [] },
    },
    holds: { "glm-b": { dispatchHold: "夹具：暂停" } },
  });
  const config = { ...h.cfg, pollInterval: 10, waitTimeout: 5000, timeout: 5000, retries: 0 };
  const retry = (runId, ...extra) => withCapturedConsole(
    () => retryCommand([runId, "--run-dir", h.cfg.runDir, ...extra], config),
  );
  try {
    await writeSourceRun(h, "run_src_held", "glm-b", { taskType: "code" });
    await writeSourceRun(h, "run_src_off", "exp-z");
    await writeSourceRun(h, "run_src_image", "glm-b", { taskType: "image" });
    await writeSourceRun(h, "run_src_ok", "glm-a");
    for (const [runId, blockKind] of [["run_src_held", "paused"], ["run_src_off", "out_of_pool"], ["run_src_image", "paused"]]) {
      for (const extra of [[], ["--why", "原来就是派它"]]) {
        await assert.rejects(() => retry(runId, ...extra), (error) => error.blockKind === blockKind, runId);
      }
    }
    assert.equal(h.capture.spawned, 0, "拒派零 spawn");
    await assert.rejects(() => retry("run_src_ok", "--purpose", "no-such"), /--purpose must be one of the closed set/);
    await assert.rejects(() => retry("run_src_ok", "--why", "  "), /--why expects a non-empty reason text/);

    const exempt = await retry("run_src_off", "--why", "用户指定：本轮点名 exp-z");
    assert.ok(exempt.stderr.includes("[wao] 用户指定豁免（池外）：exp-z"), exempt.stderr.join("\n"));
    const plain = await retry("run_src_ok");
    for (const [out, verdict, retryOf] of [[exempt, "off_route_why", "run_src_off"], [plain, "ok", "run_src_ok"]]) {
      const printed = out.stdout.join("\n");
      const parsed = JSON.parse(printed.slice(printed.indexOf("{"), printed.lastIndexOf("}") + 1));
      const started = (await readTranscript(parsed.transcript)).find((e) => e.type === "run.started");
      assert.equal(started.route.verdict, verdict);
      assert.equal(started.retryOf, retryOf);
    }
    assert.equal(h.capture.spawned, 2);
    assert.ok(!existsSync(h.routeStatePath), "retry 不记轮换");
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally { h.cleanup(); }
});

// ── CLI 生图标签：--tag type=image 按 image 用途核对（与 run.started.taskType 同源） ──

const IMAGE_ROUTES = {
  worker: { order: [["glm-a", "glm-b"]], mode: "first", escalate: [] },
  image: { order: [["glm-a"]], mode: "first", escalate: [] },
};

test("CLI run --tag type=image：按 image 路线核对（不是 worker）；配 --purpose 或代码交付是用途冲突，零 spawn", async () => {
  const h = await makeEnv({ routes: IMAGE_ROUTES });
  const isConflict = (error) => error instanceof DispatchPurposeConflictError
    && error.reasonCode === "dispatch_purpose_conflict";
  try {
    // glm-b 在 worker 的 order 里、不在 image 的 order 里：只有按 image 核对才会拒。
    await assert.rejects(
      () => runCommand(["glm-b", "--prompt", "t", "--tag", "type=image", "--format", "json"], h.cfg),
      (error) => error.name === "LaneOffRouteError" && error.blockKind === "out_of_pool" && error.hardBlock === true,
    );
    assert.equal(h.capture.spawned, 0, "拒派零 spawn");

    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["glm-a", "--prompt", "t", "--tag", "type=image", "--format", "json"], h.cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.route, "ok");
    const started = await readStartedFact(h.cfg, parsed.runId);
    assert.equal(started?.route?.purpose, "image", "核对事实按 image 用途");
    assert.equal(started?.taskType, "image", "固化的任务类型与核对用途同源");
    assert.equal(h.capture.spawned, 1);

    await assert.rejects(
      () => runCommand(["glm-a", "--prompt", "t", "--tag", "type=image", "--purpose", "worker"], h.cfg),
      isConflict,
    );
    const specPath = join(h.dir, "delivery.json");
    writeFileSync(specPath, JSON.stringify({ allowedPaths: ["src"], verificationCommands: ["node --test"] }), "utf8");
    await assert.rejects(
      () => runCommand(["glm-a", "--prompt", "t", "--tag", "type=image", "--isolate", "--delivery-spec-file", specPath], h.cfg),
      isConflict,
    );
    assert.equal(h.capture.spawned, 1, "两次用途冲突都零 spawn");
    // 受理的那一单照常记轮换（按 image 用途）；拒派与用途冲突不新增记录。
    const doc = JSON.parse(readFileSync(h.routeStatePath, "utf8"));
    assert.deepEqual(Object.keys(doc.rotation), ["image"]);
    assert.equal(doc.rotation.image.runId, parsed.runId);
  } finally { h.cleanup(); }
});

test("CLI retry --tag type=image：本次标签压过继承类型，按 image 路线核对；配别的用途是冲突", async () => {
  const h = await makeEnv({ routes: IMAGE_ROUTES });
  const config = { ...h.cfg, pollInterval: 10, waitTimeout: 5000, timeout: 5000, retries: 0 };
  const retry = async (runId, ...extra) => {
    const out = await withCapturedConsole(
      () => retryCommand([runId, "--run-dir", h.cfg.runDir, ...extra], config),
    );
    const printed = out.stdout.join("\n");
    const parsed = JSON.parse(printed.slice(printed.indexOf("{"), printed.lastIndexOf("}") + 1));
    const started = (await readTranscript(parsed.transcript)).find((e) => e.type === "run.started");
    return { parsed, started };
  };
  try {
    await writeSourceRun(h, "run_src_code_b", "glm-b", { taskType: "code" });
    await writeSourceRun(h, "run_src_code_a", "glm-a", { taskType: "code" });
    // 原运行是 code（按 worker 核对时 glm-b 在 order 里会放行）；本次 --tag type=image
    // → 按 image 核对 → glm-b 池外硬拒（普通理由不放行）。
    await assert.rejects(
      () => retry("run_src_code_b", "--tag", "type=image", "--why", "确有理由"),
      (error) => error.name === "LaneOffRouteError" && error.blockKind === "out_of_pool" && error.hardBlock === true,
    );
    await assert.rejects(
      () => retry("run_src_code_b", "--tag", "type=image", "--purpose", "worker"),
      (error) => error instanceof DispatchPurposeConflictError && error.reasonCode === "dispatch_purpose_conflict",
    );
    assert.equal(h.capture.spawned, 0, "拒派与冲突都零 spawn");

    // 放行的一单：核对事实与固化的任务类型都按本次标签（image），不按继承的 code。
    const { started } = await retry("run_src_code_a", "--tag", "type=image");
    assert.equal(started.route.purpose, "image");
    assert.equal(started.route.verdict, "ok");
    assert.equal(started.taskType, "image");
    assert.equal(h.capture.spawned, 1);
    assert.ok(!existsSync(h.routeStatePath), "retry 不记轮换");
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally { h.cleanup(); }
});

// ── 只查新派：续修行为化（纠偏见交付说明——它不产生新运行事实）──────────────

test("续修（runs continue 桩路径）：不核对、runner argv 无 --route-fact（子运行 run.started 不会有 route 键）、不写轮换", async () => {
  const git = (args, cwd) =>
    String(execSync("git " + args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
  const dir = mkdtempSync(join(tmpdir(), "wao-routegate-cont-"));
  const repo = mkdtempSync(join(tmpdir(), "wao-routegate-cont-repo-"));
  try {
    makeGitRepo(repo);
    // 带路线表的夹具注册表（worker 路线的格不含 coder_hq——若续修误核对就会拒）。
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: { coder_hq: { backend: "claude-code", cwd: repo } },
      routes: { worker: { order: [["glm-a"]], mode: "first", escalate: [] } },
    }), "utf8");

    // 父运行：交付谱系根（手写转录 + git 工作树，b157 同款夹具）。
    const runId = `run_cont_parent_${Math.random().toString(36).slice(2, 8)}`;
    const wt = join(repo, ".wao-worktrees", runId);
    git(`worktree add -b wao/${runId} "${wt}"`, repo);
    const base = git("rev-parse HEAD", repo);
    writeFileSync(join(wt, "keep.txt"), "changed\n", "utf8");
    git("add -A", wt);
    git('-c user.name="WAO Delivery" -c user.email="wao-delivery@local" commit -m "wao-delivery: x"', wt);
    const parent = { wt, base, deliveryCommit: git("rev-parse HEAD", wt), branch: `wao/${runId}` };
    const runDir = join(dir, "runs");
    const t = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "coder_hq" });
    await t.append("run.background_submitted", { background: true, cwd: repo, deliveryRequested: true });
    await t.transitionState(null, "pending", "background_spawned");
    await t.append("run.started", {
      backend: "claude-code", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch,
      delivery: { mode: "git_commit_v1", baseCommit: parent.base, allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
    });
    await t.append("run.session_reuse", { mode: "run_lineage", turn: "first", rootRunId: runId });
    await t.append("session.created", { backend: "claude-code", backendSessionId: "provider-session-1", serveUrl: null });
    await t.append("run.delivery_created", {
      deliveryCommit: parent.deliveryCommit,
      delivery: { deliveryCommit: parent.deliveryCommit, baseCommit: parent.base },
    });
    await t.transitionState("pending", "completed", "done");
    await t.append("run.cleanup_done", {});

    // 续修桩路径：spawn 全桩（不 fork 真实 runner）。
    const calls = [];
    const fakeSpawn = (cmd, args) => {
      calls.push({ cmd, args });
      return {
        unref() {},
        stdin: { once() {}, end(text, cb) { cb?.(); } },
      };
    };
    const routeStatePath = join(dir, "route-state.json");
    const registryAttempt = await readRegistryAttempt(registryPath, LANES, {}, readRegistry);
    if (registryAttempt.error) throw registryAttempt.error;
    const result = await continueRun({
      parentRunId: runId,
      prompt: "继续修",
      runDir,
      registryPath,
      registry: registryAttempt.registry,
      authorizedWorkspaceRoot: repo,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(result.accepted, true, `续修受理（${result.rejectionReason ?? "ok"}）`);
    assert.equal(calls.length, 1, "fork runner 一次");
    const argv = calls[0].args.join(" ");
    assert.ok(!argv.includes("--route-fact"), "续修 runner argv 不带路线核对事实（子运行 run.started 无 route 键）");
    assert.ok(!existsSync(routeStatePath), "续修不记轮换");
  } finally { cleanupDir(dir); cleanupDir(repo); }
});

// ── 只查新派：续修/纠偏不核对（机械钉）────────────────────────────────────────

test("续修与纠偏不核对：runContinue/runCorrection 不引用 routeFact（不核对、不写 route 事实）", async () => {
  const { readFile } = await import("node:fs/promises");
  const { resolve, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const rel of ["src/application/runContinue.js", "src/application/runCorrection.js"]) {
    const text = await readFile(resolve(root, rel), "utf8");
    assert.ok(!text.includes("routeFact"), `${rel} 不穿线 routeFact（续修/纠偏沿用根车道，不核对）`);
    assert.ok(!text.includes("checkWorkerDispatchRoute") && !text.includes("checkConsultSeats"),
      `${rel} 不调用路线核对`);
  }
});
