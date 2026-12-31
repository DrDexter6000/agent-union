// test/application/routeCheck.test.js
//
// 第 346 批：派工路线的派发时核对（src/application/routeCheck.js）契约测试。
//
// 钉住（任务书断言逐条对应）：
//   - 静态硬门禁先于动态推荐：暂停车道与池外车道，普通 why、路线不 firm 都拒；
//     唯一豁免是 why 以"用户指定："开头，照派且不记轮换；暂停门禁不依赖路线表；
//   - 环 1 免理由：pick 所在格（同组未暂停成员都算）与富余加码时的常规首选格；
//   - 环 2 池内偏离：带任意 why 照派；不带时 firm 或非富余加码拒派、否则 unsure；
//   - 降级：路线表结构损坏 → 拒派（blockKind=route_invalid）；表读得出只是算路
//     失败 → 池外/暂停照拒、池内 unsure + "路线不可用，未核对"；没写路线表 →
//     skipped（无行、无事实、不记轮换——老用户完全不变）；
//   - 会审：暂停席位 / 不在 order∪escalate 硬拒；与作者同族系 / 席位之间同族系
//     带 why 可过；族系未知不拦（"族系未知，未核对"）；轮换顺序只提示不拒；
//     plan-review 不核族系；
//   - 会审加码席位（TD-499）：本用途 escalate 里非富余的席位没带 why 拒派
//     （消息点名加码席与常规替代）、带 why 照派 off_route_why；富余进候选的
//     免理由照派 ok（与单席派发同一条富余规则）；
//   - 轮换：受理后记录（recordRouteRotation 写临时路线状态文件）；失败照派。
//
// 测试纪律：路线表/车道表走夹具注册表文件（tmpdir），额度只借快照（peekFn
// 注入空读数——全部车道 untracked=可用且 firm 成立），路线状态文件一律注入
// 临时路径——绝不碰本机真实文件。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { readRegistryAttempt, readRegistry } from "../../src/registry.js";
import { defaultRouteStatePath } from "../../src/application/routeState.js";
import {
  checkWorkerDispatchRoute,
  checkConsultSeats,
  resolveDispatchPurpose,
  buildRouteFact,
  routeReceiptValue,
  recordRouteRotation,
  LaneOffRouteError,
  WORKER_ROUTE_PURPOSES,
  CONSULT_ROUTE_PURPOSES,
  LANE_OFF_ROUTE_CODE,
  ROUTE_PRUNED_LINE,
  DispatchPurposeConflictError,
  USER_DIRECTIVE_PREFIX_RE,
  isUserExplicitDirective,
  laneOffRouteBody,
} from "../../src/application/routeCheck.js";
import { normalizeRouteFact, ROUTE_FACT_VERDICTS } from "../../src/runManager.js";
import { quotaReadingOk, quotaWindow as w } from "../../src/backends/quotaRead.js";
import { complexCriteriaForPurpose } from "../../src/application/routePlan.js";

// ── 夹具 ─────────────────────────────────────────────────────────────────────

const LANES = {
  ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
  lanes: [
    { id: "glm-a", backend: "zcode", model: { id: "bigmodel-api/GLM-5" }, reasoning: {}, aliases: {} },
    { id: "glm-b", backend: "zcode", model: { id: "bigmodel-api/glm-4-air" }, reasoning: {}, aliases: {} },
    { id: "kimi-c", backend: "kimi-web", model: { id: "kimi-k3" }, reasoning: {}, aliases: {} },
    { id: "exp-z", backend: "claude-code", model: { id: "claude-opus-5" }, reasoning: {}, aliases: {} },
    { id: "rev-1", backend: "zcode", model: { id: "bigmodel-api/GLM-5" }, reasoning: {}, aliases: {} },
    { id: "rev-2", backend: "codex", model: { id: "gpt-5.6" }, reasoning: {}, aliases: {} },
    { id: "rev-3", backend: "zcode", model: { id: "bigmodel-api/glm-4-air" }, reasoning: {}, aliases: {} },
  ],
};

const ROUTES_RAW = {
  worker: { order: [["glm-a", "glm-b"], ["kimi-c"]], mode: "first", escalate: ["exp-z"] },
  "frontend-design": { order: ["glm-a"], mode: "first", escalate: [] },
  image: { order: ["kimi-c"], mode: "first", escalate: [] },
  "plan-review": { order: [["rev-1"], ["rev-2"]], mode: "rotate", escalate: [] },
  "delivery-review": { order: [["rev-1"], ["rev-2"], ["rev-3"]], mode: "rotate", escalate: [] },
};

/** 空额度借读：全部车道 no_source → untracked（可用、非 unknown → firm 成立）。 */
const peekEmpty = async () => ({ readings: new Map(), cacheKeys: new Map() });

/** 表结构损坏的拒派判据：硬拒、不可按理由放行。 */
const isRouteInvalid = (error) => error instanceof LaneOffRouteError
  && error.hardBlock === true && error.blockKind === "route_invalid"
  && error.message.includes("路线表结构损坏") && error.message.includes("wao registry validate");

/** 额度借读抛错：表读得出、算路备料失败。 */
const peekBroken = async () => { throw new Error("peek exploded"); };

/** 核对基座（每次夹具一个）：额度借读注入空读数；路线状态文件注入夹具目录下
 * 的临时路径——缺省路径的兜底在 routeCheck 一处，但单测绝不碰真实文件。 */
const checkBase = (dir) => ({
  peekFn: peekEmpty,
  nowMs: 1700000000000,
  routeStatePath: join(dir, "route-state.json"),
});

async function makeHandle({ routes = ROUTES_RAW, holds = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-routecheck-"));
  const registryPath = join(dir, "agents.json");
  const laneOverrides = {};
  // 每条都给到能归一的最小接线（未接线车道不参与路线挑选）。
  const wiring = {
    zcode: { binary: join(dir, "zcode.cjs") },
    "kimi-web": { serveUrl: "http://127.0.0.1:1", tokenEnv: "WAO_FIXTURE_TOKEN" },
  };
  for (const lane of LANES.lanes) laneOverrides[lane.id] = { cwd: dir, ...wiring[lane.backend] };
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides,
    ...(holds && Object.keys(holds).length > 0 ? { lanePolicy: holds } : {}),
    ...(routes ? { routes } : {}),
  }), "utf8");
  const attempt = await readRegistryAttempt(registryPath, LANES, {}, readRegistry);
  if (attempt.error) throw attempt.error;
  return {
    handle: attempt.registry,
    lanesDoc: attempt.lanesDoc,
    dir,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } },
  };
}



// ── worker 类核对 ────────────────────────────────────────────────────────────

test("用途缺省推导：普通派发与带交付都按 worker 算；只读派发不核对；显式 --purpose 优先", () => {
  assert.deepEqual(resolveDispatchPurpose({}), { purpose: "worker", defaulted: true });
  assert.deepEqual(resolveDispatchPurpose({ readOnly: false }), { purpose: "worker", defaulted: true });
  assert.equal(resolveDispatchPurpose({ readOnly: true }), null);
  assert.deepEqual(resolveDispatchPurpose({ purposeFlag: "image", readOnly: true }), { purpose: "image", defaulted: false }, "显式用途压过只读缺省");
  assert.deepEqual(resolveDispatchPurpose({ purposeFlag: "worker" }), { purpose: "worker", defaulted: false }, "显式写 worker 不是缺省");
  assert.equal(resolveDispatchPurpose({ purposeFlag: "no-such" }), null, "闭集外 → 不核对（边界另有拒绝面）");
  assert.deepEqual(WORKER_ROUTE_PURPOSES, ["worker", "frontend-design", "image"]);
  assert.deepEqual(CONSULT_ROUTE_PURPOSES, ["plan-review", "delivery-review"]);
});

test("lane_off_route 缺省用途说明：仅 worker 缺省用途带 purposeDefaulted；显式用途与会审席位不带", async () => {
  const CLI_NOTE = "（没写 --purpose，按 worker 算；会审请用 wao consult run，其他用途写 --purpose）";
  const h = await makeHandle();
  try {
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", purposeDefaulted: true,
        lane: "exp-z", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.ok(error instanceof LaneOffRouteError);
        assert.equal(error.purposeDefaulted, true);
        assert.ok(error.message.endsWith(CLI_NOTE), `缺省用途拒派末尾带说明：${error.message}`);
        return true;
      },
    );
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker",
        lane: "exp-z", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.equal(error.purposeDefaulted, false);
        assert.ok(!error.message.includes(CLI_NOTE), "未标缺省时不带说明");
        return true;
      },
    );
  } finally { h.cleanup(); }

  const consultErr = new LaneOffRouteError({
    purpose: "plan-review", lane: "glm-a", expected: ["rev-1"], reason: "r",
    seats: ["glm-a 不在 plan-review 路线的 order/escalate 里"], purposeDefaulted: true,
  });
  assert.equal(consultErr.purposeDefaulted, false, "会审席位拒派不标缺省用途");
  assert.ok(!consultErr.message.includes(CLI_NOTE), "会审席位拒派文案不变");
});

test("符合路线：pick 本身照派（verdict ok、回执值为字符串 \"ok\"、无提示行）", async () => {
  const h = await makeHandle();
  try {
    // worker mode=first，第一格 [glm-a, glm-b] 都可用且 untracked → pick=glm-a。
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "checked");
    assert.equal(r.fact.verdict, "ok");
    assert.deepEqual(r.fact.expected, ["glm-a", "glm-b"], "expected = pick 所在格的成员");
    assert.equal(r.fact.purpose, "worker");
    assert.equal(r.line, null, "符合路线不加行");
    assert.equal(routeReceiptValue(r.fact), "ok");
    assert.equal(r.rotationEligible, true);
  } finally { h.cleanup(); }
});

test("同组成员也算符合：pick=glm-a 时派同格的 glm-b 照派（cell 派生字段）", async () => {
  const h = await makeHandle();
  try {
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "glm-b", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.fact.verdict, "ok");
    assert.deepEqual(r.fact.expected, ["glm-a", "glm-b"]);
    assert.equal(r.line, null);
  } finally { h.cleanup(); }
});

test("pick 所在格由 routePlan 给出：多跳 fallback 实际采纳的格（同组成员也算符合）", async () => {
  const h = await makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", fallback: "plan-review" },
      "plan-review": { order: [["rev-1"]], mode: "rotate", fallback: "image" },
      image: { order: [["kimi-c", "glm-b"]], mode: "first", escalate: [] },
    },
    holds: {
      "glm-a": { dispatchHold: "夹具：暂停" },
      "rev-1": { dispatchHold: "夹具：暂停" },
    },
  });
  try {
    // worker → plan-review → image 两跳 fallback；image 的首格 [kimi-c, glm-b] 被采纳。
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "kimi-c", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.fact.verdict, "ok");
    assert.deepEqual(r.fact.expected, ["kimi-c", "glm-b"], "多跳 fallback 实际采纳的格（不是单跳反推的 [kimi-c]）");
    const peer = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "glm-b", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(peer.fact.verdict, "ok", "同组成员照派（旧实现会取错格拒派）");
    assert.deepEqual(peer.fact.expected, ["kimi-c", "glm-b"]);
  } finally { h.cleanup(); }
});

test("不符合且 firm、没带 why → 拒派：消息含该派谁与 --why 说法，码 lane_off_route", async () => {
  const h = await makeHandle();
  try {
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", lane: "exp-z", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.ok(error instanceof LaneOffRouteError);
        assert.equal(error.name, "LaneOffRouteError");
        assert.equal(error.reasonCode, LANE_OFF_ROUTE_CODE);
        assert.ok(error.message.includes("--why"), "消息写明怎么坚持");
        assert.ok(error.message.includes("glm-a"), "消息写明该派谁（期望格成员）");
        assert.ok(error.message.includes("worker"), "消息点名用途");
        assert.ok(error.message.length > 0);
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("escalate 车道按不符合处理：没带 why 拒派（消息注明 escalate），带了照派 off_route_why", async () => {
  const h = await makeHandle();
  try {
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", lane: "exp-z", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.equal(error.inEscalate, true, "escalate 车道标记在场");
        return true;
      },
    );
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "exp-z", why: "用户指定", redactString: (s) => s,
      laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.fact.verdict, "off_route_why");
    assert.equal(r.fact.why, "用户指定");
    assert.ok(r.line.includes("路线偏离"));
  } finally { h.cleanup(); }
});

test("富余加码车道进了实际采纳的格：worker 派它不用 why 照派 ok；不富余时派加码车道照拒", async () => {
  const h = await makeHandle();
  const nowMs = 1700000000000;
  const DAY = 86_400_000;
  const expzReading = (usedPercent, daysLeft) => quotaReadingOk(
    { limits: [{ limitId: null, limitName: null, windows: [w(10080, usedPercent, nowMs + daysLeft * DAY)] }], balances: [] },
    new Date(nowMs).toISOString(),
    "fake-source",
  );
  const peekOf = (reading) => async () => ({ readings: new Map([["exp-z", reading]]), cacheKeys: new Map([["exp-z", "K-exp-z"]]) });
  try {
    // 周窗口剩 98%、离重置 2.5 天 → 富余：routePlan 把 exp-z 作为单格排进候选并选中。
    const surplus = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), nowMs, peekFn: peekOf(expzReading(2, 2.5)),
      purpose: "worker", lane: "exp-z", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(surplus.status, "checked");
    assert.equal(surplus.fact.verdict, "ok", "派富余加码车道就在实际采纳的格里，不用 --why");
    assert.deepEqual(surplus.fact.expected, ["exp-z"]);
    assert.equal(surplus.line, null);
    // 不富余（剩 80%、离重置 5 天 → 正常）：order 选 glm-a，exp-z 只是在 escalate 里，照旧要理由。
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), nowMs, peekFn: peekOf(expzReading(20, 5)),
        purpose: "worker", lane: "exp-z", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.ok(error instanceof LaneOffRouteError);
        assert.equal(error.inEscalate, true, "不富余时 escalate 车道仍按不符合处理");
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("worker 非首选的富余加码车道与 order 非首选格同口径：firm 时照拒、文案不提 escalate", async () => {
  const h = await makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", escalate: ["exp-z", "rev-2"] },
      "frontend-design": { order: [["glm-a"]], mode: "first", escalate: [] },
      image: { order: [["kimi-c"]], mode: "first", escalate: [] },
      "plan-review": { order: [["rev-1"]], mode: "rotate", escalate: [] },
      "delivery-review": { order: [["rev-1"]], mode: "rotate", escalate: [] },
    },
  });
  const nowMs = 1700000000000;
  const DAY = 86_400_000;
  const reading = quotaReadingOk(
    { limits: [{ limitId: null, limitName: null, windows: [w(10080, 2, nowMs + 2.5 * DAY)] }], balances: [] },
    new Date(nowMs).toISOString(),
    "fake-source",
  );
  const peekFn = async () => ({
    readings: new Map([["exp-z", reading], ["rev-2", reading]]),
    cacheKeys: new Map([["exp-z", "K-exp-z"], ["rev-2", "K-rev-2"]]),
  });
  try {
    const picked = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), nowMs, peekFn, purpose: "worker", lane: "exp-z",
      laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(picked.fact.verdict, "ok");
    assert.deepEqual(picked.fact.expected, ["exp-z"]);
    // rev-2 也是进了候选的富余加码格，但不是首选格：按普通非首选格办。
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), nowMs, peekFn, purpose: "worker", lane: "rev-2",
        laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.ok(error instanceof LaneOffRouteError);
        assert.equal(error.inEscalate, false, "不再按 escalate 特殊车道标记");
        assert.ok(error.message.includes("按 worker 路线此刻该派 exp-z"), "与普通非首选格同样的拒派文案");
        assert.ok(!error.message.includes("在路线的 escalate 里"), "不写 escalate 同样要理由的旧注记");
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("会审借 fallback：备用用途进了候选的富余加码车道在允许集里；备用用途其他 escalate 不放进", async () => {
  const h = await makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", escalate: ["exp-z", "kimi-c"] },
      "plan-review": { order: [["rev-1"]], mode: "first", escalate: [], fallback: "worker" },
      "delivery-review": { order: [["rev-1"]], mode: "rotate", escalate: [] },
    },
    holds: { "rev-1": { dispatchHold: "夹具：暂停" } },
  });
  const nowMs = 1700000000000;
  const DAY = 86_400_000;
  const okReading = (usedPercent, daysLeft) => quotaReadingOk(
    { limits: [{ limitId: null, limitName: null, windows: [w(10080, usedPercent, nowMs + daysLeft * DAY)] }], balances: [] },
    new Date(nowMs).toISOString(),
    "fake-source",
  );
  const peekFn = async () => ({
    readings: new Map([["exp-z", okReading(2, 2.5)], ["kimi-c", okReading(20, 5)]]),
    cacheKeys: new Map([["exp-z", "K-exp-z"], ["kimi-c", "K-kimi-c"]]),
  });
  try {
    const ok = await checkConsultSeats({
      ...checkBase(h.dir), nowMs, peekFn, purpose: "plan-review", seats: ["exp-z"],
      laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(ok.status, "checked");
    assert.equal(ok.fact.verdict, "ok", "借来的富余加码车道在允许集里：无理由照派");
    assert.ok(ok.fact.expected.includes("exp-z"));
    // kimi-c 是备用用途 worker 的非富余 escalate：没进链格，不在允许集里。
    await assert.rejects(
      () => checkConsultSeats({
        ...checkBase(h.dir), nowMs, peekFn, purpose: "plan-review", seats: ["kimi-c"],
        laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.ok(error instanceof LaneOffRouteError);
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("不 firm 时照派 unsure + 提示行（额度 unknown → firm=false）", async () => {
  const h = await makeHandle();
  try {
    // 一条额度读数失败（timeout）→ unknown → firm=false；偏离路线照派。
    const readings = new Map([["glm-a", { status: "read_failed", reasonCode: "timeout", observedAt: "2026-01-01T00:00:00Z", source: null }]]);
    const peekFn = async () => ({ readings, cacheKeys: new Map() });
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), peekFn,
      purpose: "worker", lane: "kimi-c", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "checked");
    assert.equal(r.fact.verdict, "unsure", "不 firm → unsure（不拒）");
    assert.ok(r.line.includes("不 firm"), "提示行写明照派原因");
    assert.equal(r.fact.why, undefined);
    // escalate 车道不论 firm 都要理由。
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), peekFn,
        purpose: "worker", lane: "exp-z", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => error.inEscalate === true,
    );
  } finally { h.cleanup(); }
});

test("带 why 照派 off_route_why；why 过脱敏链与既有长度帽（80，截断加省略号）", async () => {
  const h = await makeHandle();
  try {
    const longWhy = "机密:supersecret-value " + "x".repeat(120);
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "exp-z", why: longWhy,
      redactString: (s) => s.replaceAll("supersecret-value", "***"),
      laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.fact.verdict, "off_route_why");
    assert.ok(r.fact.why.includes("***"), "why 先过脱敏");
    assert.ok(!r.fact.why.includes("supersecret"), "原文不进事实");
    assert.ok(r.fact.why.length <= 80, "why ≤ 既有 DISPATCH_LABEL_MAX_CHARS 帽");
  } finally { h.cleanup(); }
});

test("当前用途结构坏（格形不对）→ 该用途作废 → 拒派（允许池无法确定，用户指定也不放行）", async () => {
  const h = await makeHandle({ routes: { worker: { order: "not-a-cell" } } });
  try {
    for (const why of [undefined, "有理由", "用户指定：本轮点名 glm-a"]) {
      await assert.rejects(
        () => checkWorkerDispatchRoute({
          ...checkBase(h.dir), purpose: "worker", lane: "glm-a", why, laneHandle: h.handle, lanesDoc: h.lanesDoc,
        }),
        isRouteInvalid,
      );
    }
  } finally { h.cleanup(); }
});

test("降级口径：整表读坏 → 拒派且不写轮换；用途没写 → skipped 无行无事实；没写路线表 → skipped 完全不变", async () => {
  const h = await makeHandle({ routes: { worker: { order: "not-a-cell" } } });
  try {
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      isRouteInvalid,
    );
    assert.ok(!existsSync(join(h.dir, "route-state.json")), "坏表不写路线状态文件");
  } finally { h.cleanup(); }

  // 表正常但该用途没写：当作没写——skipped（无行、无事实、不记轮换），
  // 与"没写路线表完全不变"同口径。
  const h1 = await makeHandle({ routes: { worker: ROUTES_RAW.worker } });
  try {
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h1.dir), purpose: "image", lane: "glm-a", laneHandle: h1.handle, lanesDoc: h1.lanesDoc,
    });
    assert.equal(r.status, "skipped", "用途没写 → skipped（不再当降级）");
    assert.equal(r.fact, null);
    assert.equal(r.line, null);
    assert.equal(r.rotationEligible, false);
    assert.ok(!existsSync(join(h1.dir, "route-state.json")));
  } finally { h1.cleanup(); }

  const h2 = await makeHandle({ routes: null });
  try {
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h2.dir), purpose: "worker", lane: "exp-z", laneHandle: h2.handle, lanesDoc: h2.lanesDoc,
    });
    assert.equal(r.status, "skipped", "没写路线表 → 完全不变");
    assert.equal(r.fact, null);
    assert.equal(r.line, null);
    assert.equal(r.rotationEligible, false);
    assert.ok(!existsSync(join(h2.dir, "route-state.json")));
  } finally { h2.cleanup(); }
});

test("无关用途结构坏不影响当前用途；当前用途自己的结构 issue → 拒派（不是顶层 issue）", async () => {
  const h = await makeHandle({
    routes: {
      worker: ROUTES_RAW.worker,
      // 无关用途结构坏（mode 非法）：只作废 image，worker 照常核对。
      image: { order: [["glm-a"]], mode: "最快" },
    },
  });
  try {
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "checked", "无关用途结构坏不连累 worker");
    assert.equal(r.fact.verdict, "ok");
    assert.equal(r.line, null);
    // 作废的用途自己 → 拒派（与"没写"的 skipped 分开）。
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "image", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      isRouteInvalid,
    );
  } finally { h.cleanup(); }

  // 仅当前用途写坏（别的用途没有路线）：同样拒派，不是 skipped。
  const h2 = await makeHandle({ routes: { worker: { order: [["glm-a"]], mode: "最快" } } });
  try {
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h2.dir), purpose: "worker", lane: "glm-a", laneHandle: h2.handle, lanesDoc: h2.lanesDoc,
      }),
      isRouteInvalid,
    );
  } finally { h2.cleanup(); }
});

test("当前用途结构坏 → 作废 → 拒派：mode 非法 / order 为空 / 格形不对 / fallback 不合法 / 条目不是对象", async () => {
  const cases = [
    { name: "mode 非法", routes: { worker: { order: [["glm-a"]], mode: "最快" } } },
    { name: "order 为空", routes: { worker: { order: [], mode: "first" } } },
    { name: "格形不对", routes: { worker: { order: [42], mode: "first" } } },
    { name: "fallback 指向不存在用途", routes: { worker: { order: [["glm-a"]], mode: "first", fallback: "nope" } } },
    { name: "条目不是对象", routes: { worker: "not-an-object" } },
  ];
  for (const { name, routes } of cases) {
    const h = await makeHandle({ routes });
    try {
      // 指向不存在用途的 fallback 只切断那条边（非结构 issue），不作废本用途。
      const run = () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      });
      await assert.rejects(run, isRouteInvalid, name);
      assert.ok(!existsSync(join(h.dir, "route-state.json")), `${name}: 不写路线状态文件`);
    } finally { h.cleanup(); }
  }
});

test("当前用途只有非结构 issue（车道被剔出格 / escalate 形状不对 / 空串）→ 照常核对剩下的路线，只加一行剔除提示", async () => {
  const cases = [
    { name: "车道被剔出格", routes: { worker: { order: [["retired-x", "glm-a"]], mode: "first" } } },
    { name: "escalate 形状不合法", routes: { worker: { order: [["glm-a"]], mode: "first", escalate: "glm-b" } } },
    { name: "格里有空串", routes: { worker: { order: [["", "glm-a"]], mode: "first" } } },
    { name: "escalate 有退役车道", routes: { worker: { order: [["glm-a"]], mode: "first", escalate: ["retired-x"] } } },
  ];
  for (const { name, routes } of cases) {
    const h = await makeHandle({ routes });
    try {
      const r = await checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      });
      assert.equal(r.status, "checked", `${name} → 照常核对（不整用途降级）`);
      assert.equal(r.fact.verdict, "ok", `${name}: 剩余路线仍符合 → ok`);
      assert.deepEqual(r.fact.expected, ["glm-a"], `${name}: 用剩下的路线格`);
      assert.equal(r.line, "路线有剔除项，已按剩余路线核对", `${name}: 恰一行剔除提示`);
      assert.ok(!r.line.includes("\n"), `${name}: 一行`);
      assert.equal(r.rotationEligible, true, `${name}: 真核对过 → 记轮换`);
    } finally { h.cleanup(); }
  }
});

test("只坏 escalate 一条：核对照常（本用途 escalate 被去掉，选中的首选车道 ok + 一行提示）", async () => {
  const h = await makeHandle({
    routes: { worker: { order: [["glm-a", "glm-b"]], mode: "first", escalate: 42 } },
  });
  try {
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "glm-b", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "checked");
    assert.equal(r.fact.verdict, "ok");
    assert.deepEqual(r.fact.expected, ["glm-a", "glm-b"]);
    assert.equal(r.line, "路线有剔除项，已按剩余路线核对");
  } finally { h.cleanup(); }
});

test("fallback 指向作废用途：只切断 fallback 边，按自身路线核对；偏离仍拒派", async () => {
  const h = await makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", escalate: ["exp-z"], fallback: "plan-review" },
      "plan-review": { order: [["rev-1"]], mode: "最快" },
    },
  });
  try {
    // fallback 边被切断（非结构 issue），worker 按自身 order 核对 → 首选 glm-a ok + 剔除提示。
    const ok = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(ok.status, "checked", "依赖者不作废：按自身路线核对");
    assert.equal(ok.fact.verdict, "ok");
    assert.deepEqual(ok.fact.expected, ["glm-a"], "自身 order 格");
    assert.equal(ok.line, ROUTE_PRUNED_LINE);
    // 偏离且 firm 没带 why → 照拒（不再被 unchecked 放行）。
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", lane: "glm-b", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => error.reasonCode === LANE_OFF_ROUTE_CODE,
    );
    // 自身 escalate 仍保留（不用 fallback 也能加用）。
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", lane: "exp-z", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => error.inEscalate === true,
    );
  } finally { h.cleanup(); }
});

test("fallback 成环只作废环上用途：环外依赖者照常核对、偏离照拒，环上用途拒派", async () => {
  const h = await makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", fallback: "image" },
      image: { order: [["kimi-c"]], mode: "first", fallback: "worker" },
      // 环外依赖者：fallback 指向环上的 worker → 只切断边，保留自己的 order/escalate。
      "frontend-design": { order: [["glm-b"]], mode: "first", escalate: [], fallback: "worker" },
    },
  });
  try {
    const ok = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "frontend-design", lane: "glm-b", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(ok.status, "checked", "环外依赖者照常核对");
    assert.equal(ok.fact.verdict, "ok");
    assert.deepEqual(ok.fact.expected, ["glm-b"], "按自身 order 核对");
    assert.equal(ok.line, ROUTE_PRUNED_LINE);
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "frontend-design", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => error.reasonCode === LANE_OFF_ROUTE_CODE,
      "环外依赖者偏离且 firm → 照拒",
    );
    for (const purpose of ["worker", "image"]) {
      await assert.rejects(
        () => checkWorkerDispatchRoute({
          ...checkBase(h.dir), purpose, lane: purpose === "worker" ? "glm-a" : "kimi-c",
          laneHandle: h.handle, lanesDoc: h.lanesDoc,
        }),
        isRouteInvalid,
        `${purpose} 在环上 → 拒派`,
      );
    }
  } finally { h.cleanup(); }
});

test("拒派也带剔除提示：worker 与会审的 lane_off_route 都含同一条（错误码/零副作用不变）", async () => {
  const h = await makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", escalate: "not-an-array" },
      "plan-review": { order: [["rev-1"]], mode: "rotate", escalate: "not-an-array" },
    },
  });
  try {
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), purpose: "worker", lane: "glm-b", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.equal(error.reasonCode, LANE_OFF_ROUTE_CODE);
        assert.equal(error.pruned, true);
        assert.ok(error.message.includes(ROUTE_PRUNED_LINE), `worker 拒派带剔除提示：${error.message}`);
        return true;
      },
    );
    await assert.rejects(
      () => checkConsultSeats({
        ...checkBase(h.dir), purpose: "plan-review", seats: ["exp-z"],
        laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
      }),
      (error) => {
        assert.equal(error.reasonCode, LANE_OFF_ROUTE_CODE);
        assert.equal(error.pruned, true);
        assert.ok(error.message.includes(ROUTE_PRUNED_LINE), `会审拒派带剔除提示：${error.message}`);
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("采纳链上有非结构 issue（fallback 用途有车道被剔出）→ 照常核对 + 一行剔除提示", async () => {
  const h = await makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", fallback: "plan-review" },
      "plan-review": { order: [["retired-x", "rev-1"]], mode: "rotate", escalate: [] },
    },
    holds: { "glm-a": { dispatchHold: "夹具：暂停" } },
  });
  try {
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "rev-1", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "checked", "非结构 issue 不整用途降级");
    assert.equal(r.fact.verdict, "ok");
    assert.deepEqual(r.fact.expected, ["rev-1"], "采纳 fallback 路线剩下的格");
    assert.equal(r.line, "路线有剔除项，已按剩余路线核对");
  } finally { h.cleanup(); }
});

test("算路线抛错（注入缝抛出）→ 池内车道 unsure 照派 + 一行、不记轮换", async () => {
  const h = await makeHandle();
  try {
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir),
      peekFn: peekBroken,
      purpose: "worker", lane: "glm-a", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "unchecked");
    assert.equal(r.fact.verdict, "unsure");
    assert.equal(r.line, "路线不可用，未核对");
    assert.equal(r.rotationEligible, false);
    // 静态池照样硬核对：算路失败不等于全池放开。
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), peekFn: peekBroken,
        purpose: "worker", lane: "rev-2", why: "有理由", laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => error.blockKind === "out_of_pool" && error.hardBlock === true,
    );
  } finally { h.cleanup(); }
});

test("算路失败（unchecked）：派静态 escalate 车道无 why 拒派（环 2，要理由）；带 why 照派 off_route_why、不记轮换；常规车道照旧 unsure", async () => {
  const h = await makeHandle();
  const check = (lane, why) => checkWorkerDispatchRoute({
    ...checkBase(h.dir), peekFn: peekBroken, purpose: "worker", lane, why, redactString: (s) => s,
    laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    await assert.rejects(() => check("exp-z"), (error) => {
      assert.ok(error instanceof LaneOffRouteError);
      assert.equal(error.hardBlock, false, "环 2：带理由可过，不是硬拒");
      assert.equal(error.inEscalate, true);
      assert.ok(error.message.includes("算路不可用"), error.message);
      assert.ok(error.message.includes("无法确认加码车道"), error.message);
      assert.ok(error.message.includes("--why"), error.message);
      return true;
    });
    const deviated = await check("exp-z", "疑难需要加码席");
    assert.equal(deviated.status, "unchecked");
    assert.equal(deviated.fact.verdict, "off_route_why");
    assert.equal(deviated.fact.why, "疑难需要加码席");
    assert.equal(deviated.rotationEligible, false, "unchecked 不记轮换");
    assert.ok(deviated.line.includes("路线不可用，未核对"), deviated.line);
    // 常规车道：原有口径不变（unsure + 一行）。
    const regular = await check("glm-a");
    assert.equal(regular.fact.verdict, "unsure");
    assert.equal(regular.line, "路线不可用，未核对");
  } finally { h.cleanup(); }
});

test("算路失败（unchecked）：会审加码席无 why 拒派、带 why 照派不记轮换；常规席照旧 unsure + 一行", async () => {
  const h = await makeEscalateConsultHandle();
  const check = (seats, why) => checkConsultSeats({
    ...checkBase(h.dir), peekFn: peekBroken, purpose: "plan-review", seats, why, redactString: (s) => s,
    laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    const offender = "exp-z 是 plan-review 路线的加码席（escalate，常规席 rev-1、rev-2 可替代；算路不可用，无法确认富余）";
    await assert.rejects(() => check(["exp-z"]), (error) => {
      assert.ok(error instanceof LaneOffRouteError);
      assert.equal(error.hardBlock, false, "环 2：带理由可过");
      assert.ok(error.message.includes(`${offender}，需附 --why`), error.message);
      return true;
    });
    const deviated = await check(["exp-z"], "疑难需要加码席");
    assert.equal(deviated.status, "unchecked");
    assert.equal(deviated.fact.verdict, "off_route_why");
    assert.equal(deviated.fact.why, "疑难需要加码席");
    assert.equal(deviated.rotationEligible, false, "unchecked 不记轮换");
    assert.deepEqual(deviated.lines.filter((l) => l.includes("路线")), [
      `路线偏离（带理由照派）：${offender}，需附 --why`,
      "路线不可用，未核对",
    ]);
    const regular = await check(["rev-1"]);
    assert.equal(regular.fact.verdict, "unsure");
    assert.deepEqual(regular.lines, ["路线不可用，未核对"]);
  } finally { h.cleanup(); }
});

test("算路失败（unchecked）：delivery-review 的族系核对不依赖算路——同族席无 why 拒派、带 why 照派不记轮换；跨族照旧 unsure", async () => {
  const h = await makeHandle();
  const check = (seats, why) => checkConsultSeats({
    ...checkBase(h.dir), peekFn: peekBroken, purpose: "delivery-review", seats, why, redactString: (s) => s,
    authorIdentity: { backend: "zcode", modelId: "bigmodel-api/GLM-5" },
    laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
  });
  try {
    // rev-1（GLM）与作者同族 → 拒（算路失败不放行同族席）。
    await assert.rejects(() => check(["rev-1", "rev-2"]), (error) => {
      assert.ok(error instanceof LaneOffRouteError);
      assert.equal(error.hardBlock, false);
      assert.ok(error.message.includes("rev-1 与被审作者同族系"), error.message);
      return true;
    });
    const deviated = await check(["rev-1", "rev-2"], "确有理由");
    assert.equal(deviated.status, "unchecked");
    assert.equal(deviated.fact.verdict, "off_route_why");
    assert.equal(deviated.fact.why, "确有理由");
    assert.equal(deviated.rotationEligible, false);
    // 跨族席（rev-2 GPT，作者 GLM；rev-3 也是 GLM 族，不能拿来当跨族席）：无违规 →
    // 原有口径 unsure + 一行。
    const cross = await check(["rev-2"]);
    assert.equal(cross.fact.verdict, "unsure");
    assert.deepEqual(cross.lines, ["路线不可用，未核对"]);
  } finally { h.cleanup(); }
});

// ── 会审席位核对 ─────────────────────────────────────────────────────────────

const AGENTS_BY_ID = {
  "rev-1": { backend: "zcode", model: { id: "bigmodel-api/GLM-5" } },
  "rev-2": { backend: "codex", model: { id: "gpt-5.6" } },
  "rev-3": { backend: "zcode", model: { id: "glm-4-air" } },
};

test("会审：席位都不在 order/escalate 里 → 拒派（零副作用由调用方保证）；不在 order 的席位点名", async () => {
  const h = await makeHandle();
  try {
    await assert.rejects(
      () => checkConsultSeats({
        ...checkBase(h.dir), purpose: "plan-review", seats: ["rev-1", "exp-z"],
        laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
      }),
      (error) => {
        assert.equal(error.reasonCode, LANE_OFF_ROUTE_CODE);
        assert.ok(error.message.includes("exp-z"), "越界席位点名");
        assert.ok(error.message.includes("--why"), "消息写明怎么坚持");
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("会审：被暂停的席位拒派（holdOf truthy）；同格成员照常（order∪escalate 都算允许集）", async () => {
  const h = await makeHandle({ holds: { "rev-2": { dispatchHold: "夹具：暂停" } } });
  try {
    await assert.rejects(
      () => checkConsultSeats({
        ...checkBase(h.dir), purpose: "plan-review", seats: ["rev-1", "rev-2"],
        holdOf: (id) => (id === "rev-2" ? "夹具：暂停" : null),
        laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
      }),
      (error) => {
        assert.ok(error.message.includes("暂停"));
        assert.ok(error.message.includes("rev-2"));
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("会审 delivery-review：席位与被审作者同族系拒派；席位之间同族系拒派", async () => {
  const h = await makeHandle();
  try {
    // 作者族系=GLM（zcode + bigmodel-api/GLM-5）；rev-1 也是 GLM → 拒。
    await assert.rejects(
      () => checkConsultSeats({
        ...checkBase(h.dir), purpose: "delivery-review", seats: ["rev-1", "rev-2"],
        authorIdentity: { backend: "zcode", modelId: "bigmodel-api/GLM-5" },
        laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
      }),
      (error) => {
        assert.ok(error.message.includes("同族系"), "作者同族系点名");
        assert.ok(error.message.includes("rev-1"));
        return true;
      },
    );
    // 席位之间同族系：rev-1（GLM）与 rev-3（glm-4-air → GLM）→ 拒。
    await assert.rejects(
      () => checkConsultSeats({
        ...checkBase(h.dir), purpose: "delivery-review", seats: ["rev-1", "rev-3"],
        authorIdentity: { backend: "claude-code", modelId: "claude-opus-5" },
        laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
      }),
      (error) => {
        assert.ok(error.message.includes("rev-1") && error.message.includes("rev-3"), "席位之间同族系点名");
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("会审 delivery-review：跨族系席位照派（verdict ok）；族系未知不拦但 verdict=unsure（回执看得出没核全）", async () => {
  const h = await makeHandle();
  try {
    const r = await checkConsultSeats({
      ...checkBase(h.dir), purpose: "delivery-review", seats: ["rev-1", "rev-2"],
      authorIdentity: { backend: "claude-code", modelId: "claude-opus-5" },
      laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
    });
    assert.equal(r.fact.verdict, "ok", "族系全已知且跨族 → ok");
    assert.deepEqual(r.lines, [], "无提示行");

    // 作者族系读不出（null）→ 未知不拦（照派），verdict 用 unsure + 一行提示。
    const r2 = await checkConsultSeats({
      ...checkBase(h.dir), purpose: "delivery-review", seats: ["rev-1", "rev-2"],
      authorIdentity: null,
      laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
    });
    assert.equal(r2.fact.verdict, "unsure", "族系未知 = 没核全，不是 ok");
    assert.deepEqual(r2.lines, ["族系未知，未核对"]);
  } finally { h.cleanup(); }
});

test("会审 plan-review 不核族系（同族系席位照派）；轮换顺序只提示不拒", async () => {
  const h = await makeHandle();
  try {
    // plan-review 的 order 首格 rev-1；派 [rev-2, rev-1]（顺序偏离轮换候选）→ 照派 + 提示行。
    const r = await checkConsultSeats({
      ...checkBase(h.dir), purpose: "plan-review", seats: ["rev-2", "rev-1"],
      laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
    });
    assert.equal(r.fact.verdict, "ok");
    assert.equal(r.lines.some((l) => l.includes("轮换提示")), true, "轮换偏离恰一行提示");
    assert.equal(r.lines.some((l) => l.includes("族系")), false, "plan-review 无族系行");
  } finally { h.cleanup(); }
});

test("会审带用户指定：池外席位照派 off_route_why、不记轮换，理由进事实", async () => {
  const h = await makeHandle();
  try {
    const r = await checkConsultSeats({
      ...checkBase(h.dir), purpose: "plan-review", seats: ["rev-2", "exp-z"], why: "用户指定：本轮点名 exp-z",
      redactString: (s) => s,
      laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
    });
    assert.equal(r.fact.verdict, "off_route_why");
    assert.equal(r.fact.why, "用户指定：本轮点名 exp-z");
    assert.equal(r.rotationEligible, false);
    assert.ok(r.lines.some((l) => l.startsWith("用户指定豁免（池外）：exp-z")), JSON.stringify(r.lines));
  } finally { h.cleanup(); }
});

test("会审席位认实际采纳链的 order：首格暂停经 fallback 借车道，借来的席位无理由照派通过", async () => {
  const h = await makeHandle({
    routes: {
      "plan-review": { order: [["rev-1"]], mode: "rotate", escalate: [], fallback: "worker" },
      worker: { order: [["rev-2"], ["rev-3"]], mode: "first", escalate: [] },
    },
    holds: { "rev-1": { dispatchHold: "夹具：暂停" } },
  });
  try {
    // rev-1 暂停 → plan-review 采纳 worker 路线（pick=rev-2，采纳链 [plan-review, worker]）。
    // 席位核对允许集 = 链上各用途 order 格成员 ∪ 本用途 escalate → rev-2 允许且无需理由。
    const r = await checkConsultSeats({
      ...checkBase(h.dir), purpose: "plan-review", seats: ["rev-2"],
      holdOf: (id) => (id === "rev-1" ? "夹具：暂停" : null),
      laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
    });
    assert.equal(r.status, "checked");
    assert.equal(r.fact.verdict, "ok", "借来的车道无理由照派（旧实现会拒派）");
    assert.deepEqual(r.fact.expected, ["rev-2", "rev-3"], "允许集含采纳链上各用途的 order 格成员；暂停的不推荐");
    assert.deepEqual(r.lines, []);
  } finally { h.cleanup(); }
});

test("会审当前用途只有非结构 issue（escalate 形状不对被去掉）→ 照常核对 + 一行剔除提示", async () => {
  const h = await makeHandle({
    routes: {
      "plan-review": { order: [["rev-1"]], mode: "rotate", escalate: "not-an-array" },
    },
  });
  try {
    const r = await checkConsultSeats({
      ...checkBase(h.dir), purpose: "plan-review", seats: ["rev-1"],
      laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
    });
    assert.equal(r.status, "checked");
    assert.equal(r.fact.verdict, "ok");
    assert.ok(r.lines.includes("路线有剔除项，已按剩余路线核对"));
    assert.equal(r.lines.length, 1, "恰一行剔除提示");
  } finally { h.cleanup(); }
});

// ── 会审加码席位（TD-499：与单席派发 checkWorkerDispatchRoute 同一条富余规则）──

/** 会审加码夹具：plan-review 的本用途 escalate 写 exp-z（rev-1/rev-2 是常规席）。 */
async function makeEscalateConsultHandle() {
  return makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", escalate: [] },
      "plan-review": { order: [["rev-1"], ["rev-2"]], mode: "rotate", escalate: ["exp-z"] },
      "delivery-review": { order: [["rev-1"]], mode: "rotate", escalate: [] },
    },
  });
}

test("会审加码席位：非富余 escalate 席位没带 why → 拒派（消息点名加码席与可替代的常规席）", async () => {
  const h = await makeEscalateConsultHandle();
  try {
    // exp-z 额度 untracked（peekEmpty）→ 不富余：常规候选 rev-1、rev-2 够用时
    // 误选加码席不再零摩擦放行，拒派消息写明怎么坚持。
    await assert.rejects(
      () => checkConsultSeats({
        ...checkBase(h.dir), purpose: "plan-review", seats: ["exp-z"],
        laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => {
        assert.ok(error instanceof LaneOffRouteError);
        assert.equal(error.reasonCode, LANE_OFF_ROUTE_CODE);
        assert.ok(
          error.message.includes("exp-z 是 plan-review 路线的加码席（escalate，常规席 rev-1、rev-2 可替代），需附 --why"),
          `消息点名加码席与常规替代：${error.message}`,
        );
        return true;
      },
    );
  } finally { h.cleanup(); }
});

test("会审加码席位：非富余 escalate 席位带 why → 照派 off_route_why（偏离行点名同一条）", async () => {
  const h = await makeEscalateConsultHandle();
  try {
    const r = await checkConsultSeats({
      ...checkBase(h.dir), purpose: "plan-review", seats: ["exp-z"], why: "疑难需要加码席",
      redactString: (s) => s,
      laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "checked");
    assert.equal(r.fact.verdict, "off_route_why", "带理由照派");
    assert.equal(r.fact.why, "疑难需要加码席");
    assert.ok(
      r.lines.some((l) => l.includes("路线偏离") && l.includes("加码席")),
      `偏离行点名加码席：${JSON.stringify(r.lines)}`,
    );
  } finally { h.cleanup(); }
});

test("会审加码席位：富余 escalate 席位（在 escalateSurplus 里）没带 why → 照派 ok", async () => {
  const h = await makeEscalateConsultHandle();
  const nowMs = 1700000000000;
  const DAY = 86_400_000;
  const okReading = (usedPercent, daysLeft) => quotaReadingOk(
    { limits: [{ limitId: null, limitName: null, windows: [w(10080, usedPercent, nowMs + daysLeft * DAY)] }], balances: [] },
    new Date(nowMs).toISOString(),
    "fake-source",
  );
  // exp-z 周窗口剩 98%、离重置 2.5 天 → 富余 → 单独成格进候选（还排最前成为首选）。
  const peekFn = async () => ({
    readings: new Map([["exp-z", okReading(2, 2.5)]]),
    cacheKeys: new Map([["exp-z", "K-exp-z"]]),
  });
  try {
    const r = await checkConsultSeats({
      ...checkBase(h.dir), nowMs, peekFn, purpose: "plan-review", seats: ["exp-z"],
      laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "checked");
    assert.equal(r.fact.verdict, "ok", "富余加码席位免理由照派（与 checkWorkerDispatchRoute 同规则）");
    assert.deepEqual(r.fact.expected, ["exp-z", "rev-1", "rev-2"], "允许集 = 链上唯一格成员（富余加码单格在最前）∪ 本用途 escalate");
    assert.deepEqual(r.lines, [], "富余照派无偏离行");
  } finally { h.cleanup(); }
});

// ── 额度提醒 ─────────────────────────────────────────────────────────────────

/** 额度借读夹具：used = 车道 → 周窗口已用%（离重置 5 天）；每条车道各自一个键。
 *  计次：提醒只用核对时借到的这一份，不另读。 */
function quotaPeek(used, nowMs = 1700000000000) {
  const peek = async () => {
    peek.calls += 1;
    return {
      readings: new Map(Object.entries(used).map(([lane, usedPercent]) => [lane, quotaReadingOk(
        { limits: [{ limitId: null, limitName: null, windows: [w(10080, usedPercent, nowMs + 5 * 86_400_000)] }], balances: [] },
        new Date(nowMs).toISOString(),
        "fake-source",
      )])),
      cacheKeys: new Map(Object.keys(used).map((lane) => [lane, `K-${lane}`])),
    };
  };
  peek.calls = 0;
  return peek;
}

test("单派与会审：常态静默，锁定让位和结构化富余同时出现时各有一条提示", async () => {
  const route = {
    order: ["rev-1", "rev-2"], mode: "first", lock: { lane: "rev-1", level: "until-tight" },
    escalate: [{ lane: "exp-z", when: ["surplus"] }],
  };
  const h = await makeHandle({ routes: { worker: route, "plan-review": route } });
  try {
    const base = { ...checkBase(h.dir), laneHandle: h.handle, lanesDoc: h.lanesDoc };
    const worker = (lane, peekFn) => checkWorkerDispatchRoute({ ...base, purpose: "worker", lane, peekFn });
    const consult = (seat, peekFn) => checkConsultSeats({ ...base, purpose: "plan-review", seats: [seat], peekFn });
    assert.equal((await worker("rev-1", peekEmpty)).line, null);
    assert.deepEqual((await consult("rev-1", peekEmpty)).lines, []);
    const quotas = quotaPeek({ "rev-1": 90, "exp-z": 2 });
    const yielded = "锁定主力 rev-1 紧张，本次暂回轮替（如需继续用至耗尽可在看板强锁）";
    const automatic = "加码车道 exp-z 当前富余且已启用富余自动用，本次免理由提前";
    const dispatch = await worker("exp-z", quotas);
    assert.equal(dispatch.fact.verdict, "ok");
    assert.equal(dispatch.line, `${yielded}；${automatic}`);
    const review = await consult("exp-z", quotas);
    assert.equal(review.fact.verdict, "ok");
    assert.deepEqual(review.lines, [yielded, automatic]);
    assert.equal(quotas.calls, 2);

    const active = await consult("rev-1", quotaPeek({ "exp-z": 2 }));
    assert.equal(active.fact.verdict, "ok");
    assert.deepEqual(active.lines, [], "未选的加码席不产生脉搏");
  } finally { h.cleanup(); }
});

test("fallback 链锁让位补发 T2 提醒；锁让位但轮替仍选中原车道时措辞如实一致", async () => {
  const h = await makeHandle({
    routes: {
      worker: { order: [["glm-a"]], mode: "first", fallback: "plan-review", escalate: [] },
      "plan-review": { order: [["rev-1"], ["rev-2"]], mode: "first", lock: { lane: "rev-1", level: "until-tight" }, escalate: [] },
    },
    holds: { "glm-a": { dispatchHold: "夹具：暂停" } },
  });
  try {
    const base = { ...checkBase(h.dir), laneHandle: h.handle, lanesDoc: h.lanesDoc };
    const quotas = quotaPeek({ "rev-1": 90, "rev-2": 20 });
    const fb = await checkWorkerDispatchRoute({ ...base, purpose: "worker", lane: "rev-2", peekFn: quotas });
    assert.equal(fb.fact.verdict, "ok");
    assert.equal(fb.line, "锁定主力 rev-1 紧张，本次暂回轮替（如需继续用至耗尽可在看板强锁）");

    // 单车道路线：锁因紧张让位，但轮替仍选中 rev-1 → 如实写“已让位但轮替仍选中该车道”。
    const solo = await makeHandle({
      routes: { worker: { order: [["rev-1"]], mode: "first", lock: { lane: "rev-1", level: "until-tight" }, escalate: [] } },
    });
    try {
      const r = await checkWorkerDispatchRoute({
        ...checkBase(solo.dir), laneHandle: solo.handle, lanesDoc: solo.lanesDoc,
        purpose: "worker", lane: "rev-1", peekFn: quotaPeek({ "rev-1": 90 }),
      });
      assert.equal(r.fact.verdict, "ok");
      assert.ok(r.line.includes("锁定主力 rev-1 紧张，已让位但轮替仍选中该车道（如需继续用至耗尽可在看板强锁）"), r.line);
      assert.ok(!r.line.includes("本次暂回轮替"), r.line);
    } finally { solo.cleanup(); }
  } finally { h.cleanup(); }
});

test("单派和会审的 CLI 拒派文案逐项解释结构化加码；字符串加码没有附加说明", async () => {
  const route = { order: ["rev-1", "rev-2"], mode: "first", escalate: [
    { lane: "exp-z", when: ["surplus"] },
    { lane: "glm-a", when: ["complex", "note"], note: "需要独立交叉检查" },
    "kimi-c",
  ] };
  const h = await makeHandle({ routes: {
    worker: route, "plan-review": route,
    image: { order: ["rev-1"], mode: "first", escalate: ["kimi-c"] },
  } });
  try {
    const base = { ...checkBase(h.dir), laneHandle: h.handle, lanesDoc: h.lanesDoc };
    const worker = (lane, purpose = "worker") => checkWorkerDispatchRoute({ ...base, purpose, lane });
    const consult = (seat) => checkConsultSeats({ ...base, purpose: "plan-review", seats: [seat] });
    for (const [check, purpose, alternatives] of [
      [worker, "worker", "rev-1"], [consult, "plan-review", "rev-1、rev-2"],
    ]) {
      await assert.rejects(() => check("exp-z"), (error) => {
        assert.equal(error.escalateDetail,
          `加码车道 exp-z：仅配置「额度富余时自动用」，当前不富余。满足任一项即启用，请在 --why 中写明命中项。可替代常规席：${alternatives}`);
        assert.ok(error.message.endsWith(error.escalateDetail));
        return true;
      });
      await assert.rejects(() => check("glm-a"), (error) => {
        const criteria = complexCriteriaForPurpose(purpose).map((text, i) => `${i + 1}. ${text}`).join("｜");
        assert.equal(error.escalateDetail,
          `加码车道 glm-a：疑难标尺：${criteria}；自定义条件：需要独立交叉检查。满足任一项即启用，请在 --why 中写明命中项。可替代常规席：${alternatives}`);
        assert.ok(error.message.endsWith(error.escalateDetail));
        return true;
      });
    }
    await assert.rejects(() => worker("kimi-c", "image"), (error) => {
      assert.equal(error.escalateDetail, null);
      assert.equal(error.message,
        '拒派（lane_off_route）：按 image 路线此刻该派 rev-1——rev-1 无数据源，按首选。kimi-c 是本用途的合法加码车道（escalate），偏离首选要附理由。常规顺位：1. rev-1；加码：kimi-c。可改派首选 rev-1（免理由）；确要派 kimi-c，附 --why "<理由>" 即可');
      return true;
    });
    await assert.rejects(() => worker("kimi-c"), (error) => {
      assert.equal(error.escalateDetail, null);
      assert.equal(error.message,
        '拒派（lane_off_route）：按 worker 路线此刻该派 rev-1——rev-1 无数据源，按首选。kimi-c 是本用途的合法加码车道（escalate），偏离首选要附理由。常规顺位：1. rev-1 → 2. rev-2；加码：exp-z、glm-a、kimi-c。可改派首选 rev-1（免理由）；确要派 kimi-c，附 --why "<理由>" 即可');
      return true;
    });
    await assert.rejects(() => consult("kimi-c"), (error) => {
      assert.equal(error.escalateDetail, null);
      assert.equal(error.message,
        '拒派（lane_off_route）：plan-review 会审席位不合格——kimi-c 是 plan-review 路线的加码席（escalate，常规席 rev-1、rev-2 可替代），需附 --why。按路线该用这些席位：rev-1、rev-2、exp-z、glm-a、kimi-c。本次席位确有理由时附 --why "<理由>" 即可');
      return true;
    });
  } finally { h.cleanup(); }
});

test("worker 额度提醒：所选车道紧张/用尽时多一段，verdict 与事实不变；不紧张没有", async () => {
  const h = await makeHandle();
  const check = (lane, peekFn) => checkWorkerDispatchRoute({
    ...checkBase(h.dir), peekFn, purpose: "worker", lane, laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    // glm-a 紧张（剩 0.8%）：pick 换到同格的 glm-b，派 glm-a 仍算符合路线。
    const peek = quotaPeek({ "glm-a": 99.2, "glm-b": 10 });
    const tight = await check("glm-a", peek);
    assert.equal(tight.line, "额度提醒：glm-a 紧张，剩 0.8%");
    assert.deepEqual(tight.fact, { purpose: "worker", verdict: "ok", expected: ["glm-a", "glm-b"] });
    assert.equal(peek.calls, 1, "不另读额度");
    const used = await check("glm-a", quotaPeek({ "glm-a": 100, "glm-b": 10 }));
    assert.equal(used.line, "额度提醒：glm-a 用尽");
    assert.equal(used.fact.verdict, "ok");
    const calm = await check("glm-b", quotaPeek({ "glm-a": 99.2, "glm-b": 10 }));
    assert.equal(calm.line, null, "所选车道不紧张没有提醒（别的车道紧张不算）");
  } finally { h.cleanup(); }
});

test("worker 额度提醒与已有提示用「；」并在一行：带理由偏离、不 firm 照派、剔除项", async () => {
  const h = await makeHandle({
    routes: { worker: { order: [["retired-x", "glm-a"], ["glm-b"]], mode: "first", escalate: ["exp-z"] } },
  });
  const check = (lane, peekFn, why) => checkWorkerDispatchRoute({
    ...checkBase(h.dir), peekFn, purpose: "worker", lane, why, redactString: (s) => s,
    laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    const onRoute = await check("glm-a", quotaPeek({ "glm-a": 90, "glm-b": 90 }));
    assert.equal(onRoute.line, `${ROUTE_PRUNED_LINE}；额度提醒：glm-a 紧张，剩 10%`);
    const why = await check("exp-z", quotaPeek({ "exp-z": 90 }), "用户指定");
    assert.equal(why.fact.verdict, "off_route_why");
    assert.equal(why.line,
      `路线偏离（带理由照派）：按 worker 路线该派 glm-a；所选 exp-z；${ROUTE_PRUNED_LINE}；额度提醒：exp-z 紧张，剩 10%`);
    // glm-a 读数失败 → 不 firm；偏离的池内 glm-b 紧张。
    const unsurePeek = async () => {
      const borrowed = await quotaPeek({ "glm-b": 90 })();
      borrowed.readings.set("glm-a", { status: "read_failed", reasonCode: "timeout", observedAt: "2026-01-01T00:00:00Z", source: null });
      return borrowed;
    };
    const unsure = await check("glm-b", unsurePeek);
    assert.equal(unsure.fact.verdict, "unsure");
    assert.ok(unsure.line.endsWith("；额度提醒：glm-b 紧张，剩 10%"), unsure.line);
    assert.ok(unsure.line.includes("不 firm"), unsure.line);
  } finally { h.cleanup(); }
});

test("没有真核对（skipped / unchecked）不提醒", async () => {
  const peekFn = quotaPeek({ "glm-a": 90, "rev-1": 90 });
  const listed = await makeHandle();
  const absent = await makeHandle({ routes: null });
  try {
    const args = (h) => ({ ...checkBase(h.dir), peekFn, laneHandle: h.handle, lanesDoc: h.lanesDoc });
    const unchecked = await checkWorkerDispatchRoute({ ...args(listed), peekFn: peekBroken, purpose: "worker", lane: "glm-a" });
    assert.equal(unchecked.line, "路线不可用，未核对");
    const uncheckedSeats = await checkConsultSeats({ ...args(listed), peekFn: peekBroken, purpose: "plan-review", seats: ["rev-1"] });
    assert.deepEqual(uncheckedSeats.lines, ["路线不可用，未核对"]);
    const skipped = await checkWorkerDispatchRoute({ ...args(absent), purpose: "worker", lane: "glm-a" });
    assert.equal(skipped.line, null);
    const skippedSeats = await checkConsultSeats({ ...args(absent), purpose: "plan-review", seats: ["rev-1"] });
    assert.deepEqual(skippedSeats.lines, []);
  } finally { listed.cleanup(); absent.cleanup(); }
});

test("会审额度提醒：多席合成一行（顿号隔开），紧张写剩余、用尽写用尽；不紧张没有", async () => {
  const h = await makeHandle();
  const check = (peekFn, seats = ["rev-1", "rev-2"]) => checkConsultSeats({
    ...checkBase(h.dir), peekFn, purpose: "plan-review", seats,
    laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
  });
  try {
    const both = await check(quotaPeek({ "rev-1": 90, "rev-2": 100 }));
    assert.deepEqual(both.lines.filter((line) => line.startsWith("额度提醒")), ["额度提醒：rev-1 紧张，剩 10%、rev-2 用尽"]);
    assert.equal(both.fact.verdict, "ok", "只告知：verdict 不变");
    assert.deepEqual(Object.keys(both.fact).sort(), ["expected", "purpose", "verdict"]);
    const sameLane = await check(quotaPeek({ "rev-1": 90 }), ["rev-1", "rev-1"]);
    assert.ok(sameLane.lines.includes("额度提醒：rev-1 紧张，剩 10%"), "同一车道只提一次");
    const calm = await check(quotaPeek({ "rev-1": 10, "rev-2": 10 }));
    assert.equal(calm.lines.some((line) => line.startsWith("额度提醒")), false);
  } finally { h.cleanup(); }
});

// ── 静态硬门禁与豁免 ─────────────────────────────────────────────────────────

test("用户指定前缀是闭集：冒号后要有实质内容，其余说法都不算", () => {
  for (const why of ["用户指定：派 exp-z", "  用户指定: x ", "user override: use exp-z", "User-Specified：x", "userspecified: x"]) {
    assert.equal(isUserExplicitDirective(why), true, why);
    assert.match(why.trim(), USER_DIRECTIVE_PREFIX_RE);
  }
  for (const why of ["用户指定", "用户指定：", "用户指定：   ", "按用户指定：x", "用户说要 exp-z", "override: x", "", undefined, 7]) {
    assert.equal(isUserExplicitDirective(why), false, String(why));
  }
});

test("暂停与池外：普通理由、路线不 firm 都拒，硬拒文案不诱导补理由；只有用户指定放行且不记轮换", async () => {
  const h = await makeHandle({ holds: { "glm-b": { dispatchHold: "夹具：暂停", use: "只做会审" }, "rev-2": { use: "只做会审" } } });
  const unsurePeek = async () => ({
    readings: new Map([["glm-a", { status: "read_failed", reasonCode: "timeout", observedAt: "2026-01-01T00:00:00Z", source: null }]]),
    cacheKeys: new Map(),
  });
  const check = (lane, why, peekFn = peekEmpty) => checkWorkerDispatchRoute({
    ...checkBase(h.dir), peekFn, purpose: "worker", lane, why, redactString: (s) => s,
    laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    for (const [lane, blockKind] of [["glm-b", "paused"], ["rev-2", "out_of_pool"]]) {
      for (const [why, peekFn] of [[undefined, peekEmpty], ["确有理由", peekEmpty], [undefined, unsurePeek]]) {
        await assert.rejects(() => check(lane, why, peekFn), (error) => {
          assert.ok(error instanceof LaneOffRouteError);
          assert.equal(error.hardBlock, true);
          assert.equal(error.blockKind, blockKind);
          assert.equal(error.holdReason, blockKind === "paused" ? "夹具：暂停" : null);
          assert.equal(error.laneUse, "只做会审");
          assert.deepEqual(error.regularLadder.usable, ["glm-a", "kimi-c"], "常规顺位去掉暂停的");
          assert.deepEqual(error.escalateLanes, ["exp-z"]);
          assert.ok(error.message.includes("当前可用常规顺位：1. glm-a → 2. kimi-c；合法加码：exp-z"), error.message);
          assert.ok(error.message.includes("严禁冒充用户指定"), error.message);
          assert.ok(!error.message.includes("坚持派"), error.message);
          assert.ok(!error.message.includes("确有理由"), "不回显调用方理由");
          assert.ok(laneOffRouteBody(error, "mcp").includes("附 why: \"用户指定："), "MCP 版参数写法");
          return true;
        });
      }
      const exempt = await check(lane, "用户指定：本轮点名");
      assert.equal(exempt.fact.verdict, "off_route_why");
      assert.equal(exempt.fact.why, "用户指定：本轮点名");
      assert.equal(exempt.rotationEligible, false, "豁免不推进轮换指针");
      assert.ok(exempt.line.startsWith(`用户指定豁免（${blockKind === "paused" ? "暂停" : "池外"}）：${lane}`), exempt.line);
    }
  } finally { h.cleanup(); }
});

test("暂停门禁不依赖路线表：没写 routes、只读派发（purpose=null）也拒；没暂停的照旧 skipped", async () => {
  const holds = { "glm-a": { dispatchHold: "夹具：暂停" } };
  for (const routes of [null, ROUTES_RAW]) {
    const h = await makeHandle({ routes, holds });
    const check = (purpose, lane, why) => checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose, lane, why, redactString: (s) => s, laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    try {
      for (const purpose of routes === null ? ["worker", null] : [null]) {
        await assert.rejects(() => check(purpose, "glm-a", "有理由"), (error) => error.blockKind === "paused");
        const exempt = await check(purpose, "glm-a", "用户指定：本轮点名");
        assert.equal(exempt.fact.verdict, "off_route_why");
        assert.equal(exempt.fact.purpose, "worker");
        assert.equal(exempt.rotationEligible, false);
        const free = await check(purpose, "kimi-c");
        assert.deepEqual([free.status, free.fact, free.line], ["skipped", null, null]);
      }
      await assert.rejects(
        () => checkConsultSeats({
          ...checkBase(h.dir), purpose: "plan-review", seats: ["glm-a"], why: "有理由",
          laneHandle: h.handle, lanesDoc: h.lanesDoc,
        }),
        (error) => error.blockKind === "paused",
      );
    } finally { h.cleanup(); }
  }
});

test("非法非空 purpose 同样挡住暂停车道（不借 skipped 跳过暂停门禁）；没暂停的照旧 skipped", async () => {
  const h = await makeHandle({ holds: { "glm-a": { dispatchHold: "夹具：暂停" } } });
  const check = (lane, why) => checkWorkerDispatchRoute({
    ...checkBase(h.dir), purpose: "no-such-purpose", lane, why, redactString: (s) => s,
    laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    await assert.rejects(() => check("glm-a", "有理由"), (error) => {
      assert.equal(error.hardBlock, true);
      assert.equal(error.blockKind, "paused");
      return true;
    });
    const exempt = await check("glm-a", "用户指定：本轮点名");
    assert.equal(exempt.status, "skipped", "用途非法：路线不核对，只留暂停豁免事实");
    assert.equal(exempt.fact.verdict, "off_route_why");
    assert.equal(exempt.rotationEligible, false);
    assert.ok(exempt.line.startsWith("用户指定豁免（暂停）：glm-a"), exempt.line);
    assert.deepEqual(await check("kimi-c"), {
      status: "skipped", fact: null, line: null, rotationEligible: false, purpose: "no-such-purpose", lane: "kimi-c",
    });
  } finally { h.cleanup(); }
});

test("同组暂停成员不借格子放行：派它是暂停硬拒，expected 也不带它", async () => {
  const h = await makeHandle({ holds: { "glm-b": { dispatchHold: "夹具：暂停" } } });
  const check = (lane) => checkWorkerDispatchRoute({
    ...checkBase(h.dir), purpose: "worker", lane, laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    await assert.rejects(() => check("glm-b"), (error) => error.blockKind === "paused");
    assert.deepEqual((await check("glm-a")).fact.expected, ["glm-a"]);
  } finally { h.cleanup(); }
});

test("富余加码提前时常规首选同样免理由；其余常规车道仍要理由", async () => {
  const h = await makeHandle();
  const peekFn = async () => ({
    readings: new Map([["exp-z", quotaReadingOk(
      { limits: [{ limitId: null, limitName: null, windows: [w(10080, 2, 1700000000000 + 2.5 * 86_400_000)] }], balances: [] },
      new Date(1700000000000).toISOString(),
      "fake-source",
    )]]),
    cacheKeys: new Map([["exp-z", "K-exp-z"]]),
  });
  const check = (lane) => checkWorkerDispatchRoute({
    ...checkBase(h.dir), peekFn, purpose: "worker", lane, laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    for (const lane of ["exp-z", "glm-a", "glm-b"]) {
      const r = await check(lane);
      assert.equal(r.fact.verdict, "ok", lane);
      assert.deepEqual(r.fact.expected, ["exp-z"]);
    }
    await assert.rejects(() => check("kimi-c"), (error) => {
      assert.equal(error.hardBlock, false);
      assert.deepEqual(error.regularPick, ["glm-a", "glm-b"]);
      assert.ok(error.message.includes("常规首选 glm-a、glm-b 同样免理由"), error.message);
      assert.ok(error.message.includes("常规顺位：1. glm-a → 2. glm-b → 3. kimi-c"), error.message);
      return true;
    });
  } finally { h.cleanup(); }
});

test("富余加码车道同时也在 order 里：派 order 的下一格仍要理由（免理由的常规首选是 order 里的它，不是被剔它之后的下一格）", async () => {
  const h = await makeHandle({
    routes: { worker: { order: [["rev-1"], ["rev-2"], ["rev-3"]], mode: "first", escalate: ["rev-1"] } },
  });
  const peekFn = async () => ({
    readings: new Map([["rev-1", quotaReadingOk(
      { limits: [{ limitId: null, limitName: null, windows: [w(10080, 2, 1700000000000 + 2.5 * 86_400_000)] }], balances: [] },
      new Date(1700000000000).toISOString(),
      "fake-source",
    )]]),
    cacheKeys: new Map([["rev-1", "K-rev-1"]]),
  });
  const check = (lane, why) => checkWorkerDispatchRoute({
    ...checkBase(h.dir), peekFn, purpose: "worker", lane, why, redactString: (s) => s,
    laneHandle: h.handle, lanesDoc: h.lanesDoc,
  });
  try {
    const free = await check("rev-1");
    assert.equal(free.fact.verdict, "ok");
    assert.deepEqual(free.fact.expected, ["rev-1"]);
    await assert.rejects(() => check("rev-2"), (error) => {
      assert.ok(error instanceof LaneOffRouteError);
      assert.equal(error.hardBlock, false);
      assert.deepEqual(error.regularPick, ["rev-1"], "常规首选格是 order 里的 rev-1");
      assert.ok(error.message.includes("常规首选 rev-1 同样免理由"), error.message);
      assert.ok(error.message.includes("常规顺位：1. rev-1 → 2. rev-2 → 3. rev-3"), error.message);
      return true;
    });
    const deviated = await check("rev-2", "确有理由");
    assert.equal(deviated.fact.verdict, "off_route_why", "带理由照派");
  } finally { h.cleanup(); }
});

test("会审里池外与同族避险同时出现：按硬拒报，不提示普通 why 可放行", async () => {
  const h = await makeHandle();
  const check = (why) => checkConsultSeats({
    ...checkBase(h.dir), purpose: "delivery-review", seats: ["rev-1", "exp-z"], why, redactString: (s) => s,
    authorIdentity: { backend: "zcode", modelId: "bigmodel-api/GLM-5" },
    laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: { ...AGENTS_BY_ID, "exp-z": { backend: "claude-code", model: { id: "claude-opus-5" } } },
  });
  try {
    for (const why of [undefined, "确有理由"]) {
      await assert.rejects(() => check(why), (error) => {
        assert.equal(error.hardBlock, true);
        assert.equal(error.blockKind, "out_of_pool");
        assert.ok(error.message.includes("exp-z 不在 delivery-review 路线"), error.message);
        assert.ok(error.message.includes("与被审作者同族系"), error.message);
        assert.ok(!error.message.includes("即可"), error.message);
        assert.ok(!error.message.includes("需附"), error.message);
        return true;
      });
    }
    const exempt = await check("用户指定：本轮点名");
    assert.equal(exempt.fact.verdict, "off_route_why");
    assert.equal(exempt.rotationEligible, false);
  } finally { h.cleanup(); }
});

test("会审硬拒文案：暂停席带 use 时附用途说明；单席既暂停又池外时硬拒文案与豁免行同时写清两因", async () => {
  const h = await makeHandle({
    holds: {
      "rev-2": { dispatchHold: "夹具：暂停", use: "只做会审" },
      "exp-z": { dispatchHold: "夹具：暂停加码席", use: "只做生图" },
    },
  });
  const check = (seats, why) => checkConsultSeats({
    ...checkBase(h.dir), purpose: "plan-review", seats, why, redactString: (s) => s,
    laneHandle: h.handle, lanesDoc: h.lanesDoc, agentsById: AGENTS_BY_ID,
  });
  try {
    // ① 暂停席 rev-2（在 order 里）带 use：硬拒文案含用途说明。
    await assert.rejects(() => check(["rev-1", "rev-2"]), (error) => {
      assert.equal(error.hardBlock, true);
      assert.equal(error.blockKind, "paused");
      assert.ok(error.message.includes("rev-2 被暂停（夹具：暂停）（用途说明：只做会审）"), error.message);
      assert.ok(!error.message.includes("池外"), "只在 order 里被暂停，不误报池外");
      return true;
    });
    // ② 单席 exp-z 既暂停又不在 order/escalate 里：两因都写清（旧实现只报暂停）。
    const dual = "exp-z 被暂停（夹具：暂停加码席）且不在 plan-review 路线的 order/escalate 里（用途说明：只做生图）";
    await assert.rejects(() => check(["exp-z"]), (error) => {
      assert.equal(error.hardBlock, true);
      assert.equal(error.blockKind, "paused");
      assert.ok(error.message.includes(dual), error.message);
      return true;
    });
    // 用户指定放行：豁免行同一条两因文案，豁免类别两样都标（旧实现漏标"池外"）；不记轮换。
    const exempt = await check(["exp-z"], "用户指定：本轮点名 exp-z");
    assert.equal(exempt.fact.verdict, "off_route_why");
    assert.equal(exempt.rotationEligible, false);
    assert.deepEqual(exempt.lines.filter((l) => l.startsWith("用户指定豁免")), [`用户指定豁免（池外/暂停）：${dual}`]);
  } finally { h.cleanup(); }
});

test("生图任务按 image 用途推导；与别的用途、或 image 用途配代码交付都是用途冲突", () => {
  assert.deepEqual(resolveDispatchPurpose({ taskType: "image" }), { purpose: "image", defaulted: true });
  assert.deepEqual(resolveDispatchPurpose({ taskType: "image", readOnly: true }), { purpose: "image", defaulted: true });
  assert.deepEqual(resolveDispatchPurpose({ taskType: "image", purposeFlag: "image" }), { purpose: "image", defaulted: false });
  assert.deepEqual(resolveDispatchPurpose({ taskType: "review", hasDelivery: true }), { purpose: "worker", defaulted: true });
  for (const input of [
    { taskType: "image", purposeFlag: "worker" },
    { purposeFlag: "image", hasDelivery: true },
    // 不写 purpose 的生图任务同样不接代码交付。
    { taskType: "image", hasDelivery: true },
  ]) {
    assert.throws(() => resolveDispatchPurpose(input), (error) => error instanceof DispatchPurposeConflictError
      && error.reasonCode === "dispatch_purpose_conflict");
  }
});

// ── 轮换记录 ─────────────────────────────────────────────────────────────────

test("rotate 路线读轮换状态：上一单是 a → pick=b；派 b 照派、派 a 拒派", async () => {
  const h = await makeHandle({
    routes: { worker: { order: [["glm-a"], ["glm-b"]], mode: "rotate", escalate: [] } },
  });
  try {
    const routeStatePath = join(h.dir, "route-state.json");
    await recordRouteRotation({ purpose: "worker", lane: "glm-a", runId: "run_prev", at: 1700000000000, routeStatePath });
    // 上一单 glm-a → 轮到下一格 glm-b：pick=b，派 b 照派（expected=[glm-b]）。
    const okCase = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), routeStatePath, purpose: "worker", lane: "glm-b",
      laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(okCase.fact.verdict, "ok");
    assert.deepEqual(okCase.fact.expected, ["glm-b"]);
    // 派上一单那条（不在 pick 的格里）→ firm 拒派。
    await assert.rejects(
      () => checkWorkerDispatchRoute({
        ...checkBase(h.dir), routeStatePath, purpose: "worker", lane: "glm-a",
        laneHandle: h.handle, lanesDoc: h.lanesDoc,
      }),
      (error) => error.reasonCode === LANE_OFF_ROUTE_CODE,
    );
  } finally { h.cleanup(); }
});

test("受理后记轮换：写进临时路线状态文件；记录失败吞掉（照派）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-routecheck-rot-"));
  try {
    const routeStatePath = join(dir, "route-state.json");
    const wrote = await recordRouteRotation({ purpose: "worker", lane: "glm-a", runId: "run_r1", at: 1700000000000, routeStatePath });
    assert.equal(wrote, true);
    const doc = JSON.parse(readFileSync(routeStatePath, "utf8"));
    assert.deepEqual(doc.rotation.worker, { lane: "glm-a", runId: "run_r1", at: "2023-11-14T22:13:20.000Z" });
    // 记录失败（路径是目录 → 读不出按"没变化"放弃）不抛、返回 false。
    const failed = await recordRouteRotation({ purpose: "worker", lane: "glm-a", runId: "run_r2", at: 1700000001000, routeStatePath: dir });
    assert.equal(failed, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("缺省路线状态路径：不传 routeStatePath 时走 defaultRouteStatePath（可注入 packageRoot）——读到轮换、不该记时该目录无文件", async () => {
  const h = await makeHandle({
    routes: { worker: { order: [["glm-a"], ["glm-b"]], mode: "rotate", escalate: [] } },
  });
  const root = mkdtempSync(join(tmpdir(), "wao-routecheck-pkgroot-"));
  try {
    const defaultPath = defaultRouteStatePath({ packageRoot: root });
    mkdirSync(dirname(defaultPath), { recursive: true });
    writeFileSync(defaultPath, JSON.stringify({
      version: 1,
      rotation: { worker: { lane: "glm-a", runId: "run_prev", at: "2023-11-14T22:13:20.000Z" } },
      regenTight: {},
    }), "utf8");
    // 不传 routeStatePath，只注入 packageRoot：核对走缺省路径读到轮换（上一单 glm-a → 轮到 glm-b）。
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), routeStatePath: undefined, packageRoot: root,
      purpose: "worker", lane: "glm-b", laneHandle: h.handle, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.status, "checked");
    assert.equal(r.fact.verdict, "ok");
    assert.deepEqual(r.fact.expected, ["glm-b"], "缺省路径读到了轮换记录");
    // 记轮换同样：不传 routeStatePath，只注入 packageRoot → 写进缺省路径。
    const wrote = await recordRouteRotation({
      purpose: "worker", lane: "glm-b", runId: "run_new", at: 1700000000000, packageRoot: root,
    });
    assert.equal(wrote, true);
    assert.equal(JSON.parse(readFileSync(defaultPath, "utf8")).rotation.worker.runId, "run_new");
  } finally { h.cleanup(); rmSync(root, { recursive: true, force: true }); }

  // 不该记时（skipped / unchecked）缺省目录里不该出现路线状态文件。
  const rootSkipped = mkdtempSync(join(tmpdir(), "wao-routecheck-pkgroot-skip-"));
  const rootUnchecked = mkdtempSync(join(tmpdir(), "wao-routecheck-pkgroot-unchecked-"));
  const hs = await makeHandle({ routes: { worker: ROUTES_RAW.worker } });
  const hu = await makeHandle();
  try {
    const skipped = await checkWorkerDispatchRoute({
      ...checkBase(hs.dir), routeStatePath: undefined, packageRoot: rootSkipped,
      purpose: "image", lane: "glm-a", laneHandle: hs.handle, lanesDoc: hs.lanesDoc,
    });
    assert.equal(skipped.status, "skipped");
    assert.equal(skipped.rotationEligible, false);
    assert.ok(!existsSync(defaultRouteStatePath({ packageRoot: rootSkipped })), "skipped 不写缺省路径文件");
    const unchecked = await checkWorkerDispatchRoute({
      ...checkBase(hu.dir), peekFn: peekBroken, routeStatePath: undefined, packageRoot: rootUnchecked,
      purpose: "worker", lane: "glm-a", laneHandle: hu.handle, lanesDoc: hu.lanesDoc,
    });
    assert.equal(unchecked.status, "unchecked");
    assert.equal(unchecked.rotationEligible, false);
    assert.ok(!existsSync(defaultRouteStatePath({ packageRoot: rootUnchecked })), "unchecked 不写缺省路径文件");
  } finally {
    hs.cleanup();
    hu.cleanup();
    rmSync(rootSkipped, { recursive: true, force: true });
    rmSync(rootUnchecked, { recursive: true, force: true });
  }
});

test("handle.routes() 只读一次：核对备料与路线计算复用同一份结果", async () => {
  const h = await makeHandle();
  try {
    let calls = 0;
    const counted = new Proxy(h.handle, {
      get(target, prop) {
        if (prop === "routes") return () => { calls += 1; return target.routes(); };
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const r = await checkWorkerDispatchRoute({
      ...checkBase(h.dir), purpose: "worker", lane: "glm-a", laneHandle: counted, lanesDoc: h.lanesDoc,
    });
    assert.equal(r.fact.verdict, "ok");
    assert.equal(calls, 1, "computePlanForCheck 只调一次 handle.routes()（第一次结果带下来复用）");
  } finally { h.cleanup(); }
});

// ── 形状 SSOT（core 家在 runManager） ────────────────────────────────────────

test("routeFact 形状门：形状不对返回 null（丢键不拒派）；verdict 闭集在场", () => {
  assert.deepEqual(ROUTE_FACT_VERDICTS, ["ok", "off_route_why", "unsure", "unchecked"]);
  assert.equal(normalizeRouteFact(null), null);
  assert.equal(normalizeRouteFact("ok"), null);
  assert.equal(normalizeRouteFact({ purpose: "worker", verdict: "no-such", expected: [] }), null);
  assert.equal(normalizeRouteFact({ purpose: "", verdict: "ok", expected: [] }), null);
  assert.equal(normalizeRouteFact({ purpose: "worker", verdict: "ok", expected: "glm-a" }), null);
  assert.equal(normalizeRouteFact({ purpose: "worker", verdict: "ok", expected: [42] }), null);
  assert.equal(normalizeRouteFact({ purpose: "worker", verdict: "ok", expected: [], why: 7 }), null);
  assert.deepEqual(
    normalizeRouteFact({ purpose: "worker", verdict: "ok", expected: ["glm-a"], why: "用户指定" }),
    { purpose: "worker", verdict: "ok", expected: ["glm-a"], why: "用户指定" },
  );
  assert.deepEqual(buildRouteFact({ verdict: "ok", purpose: "worker", expected: [] }), { purpose: "worker", verdict: "ok", expected: [] });
  assert.equal(buildRouteFact({ verdict: "ok", purpose: 42, expected: [] }), null, "构造后仍过 core 形状门");
});
