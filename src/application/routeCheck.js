// src/application/routeCheck.js
//
// 派工路线的派发时核对（第 346 批）：派发那一刻按注册表路线表与暂停说明核对所选
// 车道/会审席位，产出 typed 拒派（lane_off_route）、核对事实（run.started.route
// 与回执的 route 字段共用一份）与 advisory 行。
//
// 本模块是 modelFamily 的**唯一门控消费方**（Owner 2026-12-21 路线重做批准，
// 取代会审处"族系只陈列不拦截"的旧铁律）：会审席位的族系核对在这里做，会审
// 服务与派发服务调用它、不直接 import modelFamily。其余消费面仍是展示闭集
// （test/isolation-infra/modelFamily.test.js 的消费面守卫钉住）。
//
// 核对规则（静态资格先于动态推荐；worker 与会审同一套）：
//   - 静态硬门禁：车道被暂停（dispatchHold），或不在允许池里（实际采纳链上的 order
//     格 ∪ 进了候选的富余加码格 ∪ 本用途 escalate）。普通 why、路线不 firm 都不
//     放行；唯一豁免是当轮用户明文指定（why 以"用户指定："开头），照派记
//     off_route_why、不记轮换。暂停门禁不依赖路线表：没写路线表、只读派发、闭集
//     外的用途都生效。
//   - 环 1（免理由）：所选车道在 pick 所在的那一格里（同组未暂停成员都算——格成员
//     由 routePlan 的"实际采纳的格"内部派生给出，多跳 fallback 也一路带下来；公共
//     lanePlan 形状不带内部派生字段）；pick 是富余加码提上来的时，常规首选格里的
//     车道同样免理由。
//   - 环 2（池内偏离）：带任意 why 照派；没带 why 时路线不 firm 且不是非富余加码
//     车道则照派 unsure；否则拒派。
//   - 会审席位（plan-review/delivery-review）：静态硬门禁同上。本用途 escalate 里
//     此刻不富余的席位要 why（与单席派发同一规矩；进了候选的富余加码席位免理由）。
//     delivery-review 另核族系——席位与被审作者同族系、或席位之间同族系，没带
//     why：拒；任一侧族系未知（UNKNOWN 或读不出）不拦，回执行提示"族系未知，未核对"。
//     轮换顺序只提示不拒。
//   - 降级：路线表没写（或表在场但该用途没写）→ 只核暂停（其余无行、无事实、不记
//     轮换）。路线表结构损坏（顶层 routes 不是对象 / 当前用途或 fallback 链上用途
//     被作废；只看 routes().meta 的结构化结果，不解析中文文案）→ 允许池无法确定，
//     拒派。路线表读得出、只是算路/额度备料失败 → 暂停与池外照样硬拒；不依赖算路
//     的规矩照样核（路线表 escalate 里的加码车道证明不了富余、要 why；delivery-review
//     的同族系），其余池内车道记 unsure + "路线不可用，未核对"、一律不记轮换。当前
//     用途（或采纳链上）只有非结构
//     issue（车道被剔出格、escalate 被去掉、fallback 边被切断）→ 照常核对剩下的
//     路线，仅加一行"路线有剔除项，已按剩余路线核对"；拒派错误里也带同一条。顶层
//     notes/quota 的 issue 与别的用途的 issue 不影响核对。
//
// 备料一律走 preflightLanePlan（与 lead_preflight / wao lanes 同一个入口）：
// 额度只借快照（不真读、总预算内）、路线状态文件只读不写。轮换记录（
// recordRotation）由调用方在新派受理后经 recordRouteRotation 记——失败吞掉，
// 不影响派发、回执不提。
//
// routeFact 的形状 SSOT 在 core（runManager.normalizeRouteFact——本模块经下向
// import 使用）；why 在这里先过脱敏再按既有 DISPATCH_LABEL_MAX_CHARS 截断。

import { normalizeRouteFact, ROUTE_FACT_EXPECTED_MAX } from "../runManager.js";
import { normalizeAgent } from "../registry.js";
import { laneDispatchHold } from "../dispatchResolution.js";
import { modelFamilyOf, UNKNOWN_FAMILY } from "./modelFamily.js";
import { preflightLanePlan } from "./lanePlan.js";
import { complexCriteriaForPurpose, ESCALATE_REASON_SEPARATOR } from "./routePlan.js";
import { tightWordOf } from "./quotaState.js";
import { recordRotation, defaultRouteStatePath } from "./routeState.js";
import { DISPATCH_LABEL_MAX_CHARS } from "./dispatchLabel.js";

/** worker 类用途闭集（会审两用途由会审路径自带，不进 run/run_dispatch 的旗标）。 */
export const WORKER_ROUTE_PURPOSES = Object.freeze(["worker", "frontend-design", "image"]);
/** 会审用途闭集（派发侧由 --reviewed-run 推导，不接受旗标）。 */
export const CONSULT_ROUTE_PURPOSES = Object.freeze(["plan-review", "delivery-review"]);
/** 具名拒派码（CLI/MCP 的固定文案都带它）。 */
export const LANE_OFF_ROUTE_CODE = "lane_off_route";
/** 缺省用途（调用方没写 purpose）拒派的补充说明：CLI 与 MCP 各用自己的词。 */
export const DEFAULTED_PURPOSE_NOTE_CLI = "（没写 --purpose，按 worker 算；会审请用 wao consult run，其他用途写 --purpose）";
export const DEFAULTED_PURPOSE_NOTE_MCP = "（没写 purpose，按 worker 算；会审请用 run_consult，其他用途写 purpose）";

/** 当轮用户明文指定：闭集前缀 + 冒号后有实质内容。只做前缀与非空字符的形状校验，
 *  不校验语义真实性（用户是否真的说过，归 Lead；控制面不读对话）。 */
export const USER_DIRECTIVE_PREFIX_RE = /^(?:用户指定|user[- ]?(?:specified|override))\s*[:：]\s*\S/i;

/** why 是否是当轮用户明文指定（暂停/池外的唯一留痕豁免）。 */
export function isUserExplicitDirective(why) {
  return typeof why === "string" && USER_DIRECTIVE_PREFIX_RE.test(why.trim());
}

/** 拒派文案里两个出口各自的参数写法。 */
const FACE_HINTS = Object.freeze({
  cli: Object.freeze({ why: "附 --why \"<理由>\"", directive: "附 --why \"用户指定：<用户原话/依据>\"" }),
  mcp: Object.freeze({ why: "pass why: \"<理由>\"", directive: "附 why: \"用户指定：<用户原话/依据>\"" }),
});

function numberedLadder(ids, causes = {}) {
  return ids
    .map((id, i) => `${i + 1}. ${id}${Object.hasOwn(causes, id) ? `（${causes[id]}）` : ""}`)
    .join(" → ");
}

/**
 * 拒派正文（CLI 报错与 MCP 两个出口共用；face 只决定参数写法）。只用路线表与
 * 注册表派生的事实，绝不回显调用方传入的 why。硬拒（暂停/池外/表坏）不给任何
 * "补个理由就能过"的提示。
 */
export function laneOffRouteBody(error, face = "cli") {
  const hint = FACE_HINTS[face] ?? FACE_HINTS.cli;
  const expected = Array.isArray(error.expected) ? error.expected : [];
  const expectedText = expected.length > 0 ? expected.join("、") : "路线此刻没有可用 pick";
  const ladder = error.regularLadder ?? null;
  const escalate = Array.isArray(error.escalateLanes) ? error.escalateLanes : [];
  const use = error.laneUse ? `（用途说明：${error.laneUse}）` : "";
  const seats = Array.isArray(error.seats) ? error.seats.join("；") : null;
  if (error.blockKind === "route_invalid") {
    return `路线表结构损坏，${error.purpose} 路线无法确定允许池——先运行 wao registry validate 修复`;
  }
  if (error.hardBlock === true) {
    const cause = seats !== null
      ? `${error.purpose} 会审席位不合格——${seats}`
      : error.blockKind === "paused"
        ? `${error.lane} 暂停：${error.holdReason}${use}`
        : `${error.lane} 不在 ${error.purpose} 路线的允许池里${use}`;
    const usable = ladder === null ? ""
      : `。当前可用常规顺位：${ladder.usable.length > 0 ? numberedLadder(ladder.usable) : "无"}`
        + (escalate.length > 0 ? `；合法加码：${escalate.join("、")}` : "");
    return `${cause}${usable}。普通理由无法跨池或解禁；若本轮对话中用户未明文指定，严禁冒充用户指定，`
      + `请改派上述合法车道或向用户确认。仅当用户本轮明文点名时，方可${hint.directive} 留痕豁免`;
  }
  if (seats !== null) {
    return `${error.purpose} 会审席位不合格——${seats}。按路线该用这些席位：${expectedText}。`
      + `本次席位确有理由时${hint.why} 即可`;
  }
  const regularPick = Array.isArray(error.regularPick) ? error.regularPick : [];
  const free = [...expected, ...regularPick];
  const freeNote = regularPick.length > 0 ? `（常规首选 ${regularPick.join("、")} 同样免理由）` : "";
  const role = error.inEscalate === true ? "加码车道（escalate）" : "常规替补";
  const ladderText = ladder !== null && ladder.all.length > 0
    ? `。常规顺位：${numberedLadder(ladder.all, ladder.causes)}`
    : "";
  const escalateText = escalate.length > 0 ? `；加码：${escalate.join("、")}` : "";
  const nextFree = free.find((id) => !Object.hasOwn(ladder?.causes ?? {}, id));
  const nextUsable = ladder?.usable.find((id) => id !== error.lane);
  const next = nextFree !== undefined ? `可改派首选 ${nextFree}（免理由）；`
    : nextUsable !== undefined ? `首选此刻不可用，可顺延到 ${nextUsable}（同样附理由）；`
      : "";
  return `按 ${error.purpose} 路线此刻该派 ${expectedText}${freeNote}——${error.reason ?? "路线给的理由缺席"}。`
    + `${error.lane} 是本用途的合法${role}，偏离首选要附理由${use}${ladderText}${escalateText}。`
    + `${next}确要派 ${error.lane}，${hint.why} 即可`;
}

/**
 * typed 拒派。零副作用（任何转录写入与 fork 之前抛出）。字段只含路线表与注册表
 * 派生的安全事实——MCP 文案据此构造（laneOffRouteBody）。CLI 直接把 message 打给
 * 操作者（含 CLI 版缺省用途说明；MCP 用 purposeDefaulted 字段拼自己的版本）。
 *
 * hardBlock=true：暂停 / 池外 / 路线表坏（blockKind）——普通理由不放行。
 * regularLadder={all, usable, causes}：常规顺位全量、此刻可用的、不可用原因。
 */
export class LaneOffRouteError extends Error {
  constructor({
    purpose, lane, expected = [], reason = null, inEscalate = false, seats = null, pruned = false,
    purposeDefaulted = false, escalateDetail = null, hardBlock = false, blockKind = null,
    holdReason = null, laneUse = null, regularLadder = null, escalateLanes = [], regularPick = [],
  }) {
    const facts = {
      purpose,
      lane,
      expected: [...expected],
      reason,
      inEscalate,
      seats,
      pruned: pruned === true,
      purposeDefaulted: seats === null && purposeDefaulted === true,
      escalateDetail: typeof escalateDetail === "string" ? escalateDetail : null,
      hardBlock,
      blockKind,
      holdReason,
      laneUse,
      regularLadder,
      escalateLanes: [...escalateLanes],
      regularPick: [...regularPick],
    };
    const prunedText = facts.pruned ? `。${ROUTE_PRUNED_LINE}` : "";
    const defaultedText = facts.purposeDefaulted ? DEFAULTED_PURPOSE_NOTE_CLI : "";
    const detailText = facts.escalateDetail === null ? "" : `。${facts.escalateDetail}`;
    super(`拒派（${LANE_OFF_ROUTE_CODE}）：${laneOffRouteBody(facts)}${prunedText}${defaultedText}${detailText}`);
    this.name = "LaneOffRouteError";
    this.reasonCode = LANE_OFF_ROUTE_CODE;
    Object.assign(this, facts);
  }
}

/** typed 用途冲突：生图任务与别的用途、或生图用途与代码交付写在一起。 */
export class DispatchPurposeConflictError extends Error {
  constructor(message) {
    super(`拒派（dispatch_purpose_conflict）：${message}`);
    this.name = "DispatchPurposeConflictError";
    this.reasonCode = "dispatch_purpose_conflict";
  }
}

/**
 * 用途的缺省推导（第 346 批口径）：显式 --purpose 优先（闭集校验在这里做——
 * CLI/MCP 边界各自还有自己的拒绝面）；不写时生图任务（taskType=image）按 image，
 * 带交付与普通派发按 worker 算，只读派发（--read-only）不核对路线（null；暂停
 * 门禁仍核）。defaulted 标出用途是不是缺省推出来的（调用方没写），供拒派文案
 * 说明。taskType=image 配别的用途、或生图（taskType 或 purpose 为 image）配代码
 * 交付 → DispatchPurposeConflictError。
 * @returns {{purpose: string, defaulted: boolean}|null} 推导结果，或 null=不核对
 */
export function resolveDispatchPurpose({ purposeFlag, readOnly = false, taskType, hasDelivery = false } = {}) {
  const flagged = typeof purposeFlag === "string" && purposeFlag.length > 0;
  if (taskType === "image" && flagged && purposeFlag !== "image") {
    throw new DispatchPurposeConflictError("taskType=image 只能配 image 用途——去掉 purpose 或去掉 taskType");
  }
  if ((purposeFlag === "image" || taskType === "image") && hasDelivery === true) {
    throw new DispatchPurposeConflictError("image 用途不接代码交付——写代码换别的用途，生图去掉 delivery");
  }
  if (flagged) {
    return WORKER_ROUTE_PURPOSES.includes(purposeFlag) ? { purpose: purposeFlag, defaulted: false } : null;
  }
  if (taskType === "image") return { purpose: "image", defaulted: true };
  return readOnly ? null : { purpose: "worker", defaulted: true };
}

/**
 * 核对事实的构造：why 先过脱敏再按既有 DISPATCH_LABEL_MAX_CHARS 截断（与派发
 * label 同一条脱敏链语义），expected 截到形状上限；末尾过 core 的形状门——
 * 返回 null = 形状不对（调用方丢键，不失败派发）。
 */
export function buildRouteFact({ verdict, purpose, expected, why, redactString }) {
  const fact = {
    purpose: typeof purpose === "string" ? purpose : "",
    verdict,
    expected: (Array.isArray(expected) ? expected : [])
      .filter((id) => typeof id === "string" && id.length > 0)
      .slice(0, ROUTE_FACT_EXPECTED_MAX),
  };
  if (typeof why === "string" && why.length > 0) {
    const redacted = typeof redactString === "function" ? redactString(why) : why;
    fact.why = redacted.length > DISPATCH_LABEL_MAX_CHARS
      ? `${redacted.slice(0, DISPATCH_LABEL_MAX_CHARS - 1)}…`
      : redacted;
    if (fact.why.length === 0) delete fact.why;
  }
  return normalizeRouteFact(fact);
}

/** 回执的 route 字段值：符合路线只给字符串 "ok"，其余给事实对象。 */
export function routeReceiptValue(fact) {
  return fact?.verdict === "ok" ? "ok" : fact;
}

/**
 * 路线表解析的结构化视图（routes().meta）：缺省空（对象注入缝/旧形状句柄没有
 * meta 时不猜中文文案，按无结构化 issue 处理）。
 */
function routeMetaOf(routesResult) {
  const meta = routesResult && typeof routesResult === "object" ? routesResult.meta : null;
  const issues = Array.isArray(meta?.issues)
    ? meta.issues.filter((issue) => issue && typeof issue === "object" && !Array.isArray(issue))
    : [];
  const invalidPurposes = Array.isArray(meta?.invalidPurposes)
    ? meta.invalidPurposes.filter((purpose) => typeof purpose === "string")
    : [];
  return { issues, invalidPurposes };
}

/** 句柄没有路线表视图时的读取结果。 */
const NO_ROUTES = Object.freeze({ routes: null, issues: [], meta: Object.freeze({ issues: [], invalidPurposes: [] }) });

/**
 * 一次路线计算的备料 + 降级口径（worker 与会审共用）：
 *   - { status: "skipped" }       —— 没写路线表，或表正常但**该用途没写**；
 *   - { status: "route_invalid" } —— 路线表结构损坏，允许池无法确定：顶层 routes
 *                                    不是对象、handle.routes() 抛错、当前用途或
 *                                    fallback 链上用途被作废（meta.invalidPurposes）；
 *   - { status: "unchecked", route, routeTable, adoptedChain, pruned } —— 表读得出
 *     但算路/备料失败：adoptedChain=声明的 fallback 链（静态允许池照样硬核对）；
 *   - { status: "checked", plan, purposePlan, route, routeTable, adoptedCell,
 *     regularPickCell, adoptedChain, adoptedChainCells, pruned, quotaStates } ——
 *     真核对；pruned=当前用途或采纳链上有非结构 issue（车道被剔出格 / escalate 被
 *     去掉）→ 照常核对剩下的路线，只加一行剔除提示。
 *
 * 路线状态文件的缺省路径兜底在 routeCheck 一处（所有调用面共用）；缺省根可由
 * packageRoot 注入（测试用，仍走 defaultRouteStatePath() 同一实现）；测试一律
 * 注入临时路径/临时根，绝不碰真实仓库文件。registryAgents 用生效条目的廉价归一
 * （凭据/认证面不进核对）；inventory 缺席——清单 issue 只影响展示，不影响路线
 * 数学。route = 该用途的路线表原始条目（order/escalate/fallback 原文——escalate
 * 判定与会审 allowed 都读它，不用已按车道行过滤过的 plan 投影）。
 * handle.routes() 只读一次：第一次的结果带下来复用（routeTable/meta 判定与
 * preflightLanePlan 算出路线共用同一份）。
 */
async function computePlanForCheck({
  purpose, laneHandle, lanesDoc, nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
}) {
  const handle = laneHandle ?? null;
  const broken = { status: "route_invalid", purpose };
  let routesResult;
  try {
    routesResult = typeof handle?.routes === "function" ? handle.routes() : NO_ROUTES;
  } catch {
    return broken;
  }
  if (routesResult === null || typeof routesResult !== "object") routesResult = NO_ROUTES;
  const routeTable = routesResult.routes ?? null;
  const routeIssues = Array.isArray(routesResult.issues) ? routesResult.issues : [];
  const routeMeta = routeMetaOf(routesResult);
  if (routeTable === null) {
    // 没写路线表 → skipped；顶层 routes 不是对象（结构化 issue：purpose=null,
    // field="routes"）→ 坏表。旧形状句柄没有 meta 但带 routeIssues 时按有 issue
    // 处理（不解析文案）。
    const topLevelBad = routeMeta.issues.some(
      (issue) => issue.purpose == null && issue.field === "routes" && issue.structural === true,
    ) || (routeMeta.issues.length === 0 && routeIssues.length > 0);
    return topLevelBad ? broken : { status: "skipped", purpose };
  }
  const invalidPurposes = new Set(routeMeta.invalidPurposes);
  // 当前用途被作废（结构坏 / 成环）区别于"没写"：作废是坏表，没写是 skipped。
  if (invalidPurposes.has(purpose)) return broken;
  const route = routeTable.purposes?.[purpose] ?? null;
  if (route === null) return { status: "skipped", purpose };
  // 声明的 fallback 链（防御：解析已切断指向作废用途的 fallback 边）。
  const declaredChain = [];
  for (let at = purpose; typeof at === "string" && at.length > 0 && !declaredChain.includes(at);
    at = routeTable.purposes?.[at]?.fallback) {
    if (invalidPurposes.has(at)) return broken;
    declaredChain.push(at);
  }
  // 非结构 issue（车道被剔出格 / escalate 被去掉）：只提示剔除项，不整用途降级。
  const prunedIn = (chain) => routeMeta.issues.some((issue) => typeof issue.purpose === "string"
    && issue.purpose.length > 0 && issue.structural === false && chain.includes(issue.purpose));
  const unchecked = {
    status: "unchecked", purpose, route, routeTable,
    adoptedChain: declaredChain, adoptedChainCells: null, pruned: prunedIn(declaredChain),
  };
  try {
    const registryAgents = {};
    if (handle && typeof handle.effectiveEntries === "function") {
      for (const [id, raw] of handle.effectiveEntries()) {
        try { registryAgents[id] = normalizeAgent(id, raw); } catch { /* 坏条目不接线 */ }
      }
    }
    const plan = await preflightLanePlan({
      laneHandle: handle,
      ...(lanesDoc !== undefined ? { lanesDoc } : {}),
      inventory: { agents: [], issues: [], issuesTruncated: false },
      registryAgents,
      ...(Number.isFinite(nowMs) ? { nowMs } : { nowMs: Date.now() }),
      routeStatePath: resolveRouteStatePath({ routeStatePath, packageRoot }),
      ...(typeof peekFn === "function" ? { peekFn } : {}),
      ...(snapshotPath !== undefined ? { snapshotPath } : {}),
      ...(userEnvReader !== undefined ? { userEnvReader } : {}),
      routesResult,
      includeAdoptedCells: true,
    });
    // 车道视图等备料失败（plan null）或该用途没算出来 → 只能按静态池核。
    const purposePlan = plan?.purposes?.[purpose] ?? null;
    if (purposePlan === null || typeof purposePlan !== "object") return unchecked;
    const adoptedChain = Array.isArray(plan.adoptedChains?.[purpose]) && plan.adoptedChains[purpose].length > 0
      ? plan.adoptedChains[purpose]
      : [purpose];
    if (adoptedChain.some((name) => invalidPurposes.has(name))) return broken;
    return {
      status: "checked", plan, purposePlan, route, routeTable, purpose, adoptedChain,
      adoptedCell: Array.isArray(plan.adoptedCells?.[purpose]) ? plan.adoptedCells[purpose] : [],
      regularPickCell: Array.isArray(plan.regularPickCells?.[purpose]) ? plan.regularPickCells[purpose] : [],
      adoptedChainCells: Array.isArray(plan.adoptedChainCells?.[purpose])
        ? plan.adoptedChainCells[purpose]
        : null,
      pruned: prunedIn([purpose, ...adoptedChain]),
      quotaStates: plan.quotaStates,
    };
  } catch {
    return unchecked;
  }
}

/** 路线状态文件路径：显式 routeStatePath 优先；缺省仍走 defaultRouteStatePath()
 *  （packageRoot 仅测试注入根，缺省生产检出根）。 */
function resolveRouteStatePath({ routeStatePath, packageRoot }) {
  if (routeStatePath !== undefined) return routeStatePath;
  return defaultRouteStatePath(packageRoot !== undefined ? { packageRoot } : undefined);
}

/** 降级行（算路/备料失败）：恰一行。 */
const UNCHECKED_LINE = "路线不可用，未核对";
/** 剔除项提示行（当前用途/采纳链上只有非结构 issue）：照常核对剩下的路线，恰一行。 */
export const ROUTE_PRUNED_LINE = "路线有剔除项，已按剩余路线核对";

/** 把剔除项提示并进文本行（恰一行；原本没有行就用它自己）。 */
function withPrunedLine(line, pruned) {
  if (!pruned) return line;
  return typeof line === "string" && line.length > 0 ? `${line}；${ROUTE_PRUNED_LINE}` : ROUTE_PRUNED_LINE;
}

/** 额度提醒（只告知）：所选车道此刻紧张或用尽时恰一行，多席用顿号并起来；
 *  都不是=null。 */
function quotaReminderOf(lanes, quotaStates) {
  const notes = [...new Set(lanes)].flatMap((lane) => {
    const quota = quotaStates?.[lane];
    if (quota?.state === "exhausted") return [`${lane} 用尽`];
    return quota?.state === "tight" ? [`${lane} ${tightWordOf(quota)}`] : [];
  });
  return notes.length > 0 ? `额度提醒：${notes.join("、")}` : null;
}

const LOCK_PULSE_PREFIX = "锁定主力 ";
const SURPLUS_PULSE_PREFIX = "加码车道 ";

/** 已受理回执的 nextStep 缺席或装不下时，补发尚未显示的增量提示。 */
export function unreportedRoutePulses(lines, nextStep) {
  return lines.filter((line) => typeof line === "string"
    && (line.startsWith(LOCK_PULSE_PREFIX) || line.startsWith(SURPLUS_PULSE_PREFIX))
    && !nextStep?.includes(line));
}

function routePulsesOf(checked, lanes) {
  const { plan, adoptedChain } = checked;
  const lines = [];
  const seen = new Set();
  const push = (line) => {
    if (!seen.has(line)) { seen.add(line); lines.push(line); }
  };
  const laneSet = new Set(lanes);
  for (const name of adoptedChain) {
    const lock = plan.lockStates?.[name];
    if (!lock?.status.startsWith("yielded_")) continue;
    const tip = lock.status === "yielded_tight" ? "（如需继续用至耗尽可在看板强锁）" : "";
    push(laneSet.has(lock.lane)
      ? `${LOCK_PULSE_PREFIX}${lock.lane} ${lock.cause}，已让位但轮替仍选中该车道${tip}`
      : `${LOCK_PULSE_PREFIX}${lock.lane} ${lock.cause}，本次暂回轮替${tip}`);
  }
  for (const lane of laneSet) {
    const automatic = adoptedChain.some((name) => {
      const adoptedLock = plan.lockStates?.[name];
      if (adoptedLock?.lane === lane && adoptedLock.cause === null) return false;
      return plan.purposes[name]?.escalateSurplus.includes(lane)
        && plan.escalateRulesByPurpose?.[name]?.some((rule) => rule.lane === lane && rule.legacy === false);
    });
    if (automatic) push(`${SURPLUS_PULSE_PREFIX}${lane} 当前富余且已启用富余自动用，本次免理由提前`);
  }
  return lines;
}

function escalateDetailOf({ purpose, rule, quotaState, automatic, regular }) {
  if (rule?.legacy !== false) return null;
  const conditions = [];
  if (rule.when.includes("surplus")) {
    const status = automatic ? "已进富余候选"
      : quotaState === "surplus" ? "此刻未自动提前" : "当前不富余";
    const onlySurplus = rule.when.length === 1 ? "仅配置" : "";
    conditions.push(`${onlySurplus}「额度富余时自动用」，${status}`);
  }
  if (rule.when.includes("complex")) {
    conditions.push(`疑难标尺：${complexCriteriaForPurpose(purpose).map((text, i) => `${i + 1}. ${text}`).join("｜")}`);
  }
  if (rule.when.includes("note")) conditions.push(`自定义条件：${rule.note}`);
  const alternatives = regular.length > 0 ? `可替代常规席：${regular.join("、")}` : "当前无可替代常规席";
  return `加码车道 ${rule.lane}：${conditions.join("；")}。满足任一项即启用，请在 --why 中写明命中项。${alternatives}`;
}

function rejectedEscalateDetail(checked, lane, regular) {
  return escalateDetailOf({
    purpose: checked.purpose,
    rule: checked.plan.escalateRulesByPurpose?.[checked.purpose]?.find((rule) => rule.lane === lane),
    quotaState: checked.quotaStates?.[lane]?.state,
    automatic: checked.purposePlan.escalateSurplus.includes(lane),
    regular: regular.filter((id) => !checked.route.escalate?.includes(id)),
  });
}

/** 拒派文案里的车道用途说明（lanePolicy.<车道>.use；只展示，绝不参与判定）。 */
function laneUseOf(laneHandle, lane) {
  return laneHandle?.laneUsages?.()?.[lane]?.use ?? null;
}

/** 拒派错误带的顺位与加码名单：常规顺位全量与此刻可用的；加码去掉暂停/未接线的。 */
function ladderFactsOf(checked, holdOf) {
  if (checked.status !== "checked" && checked.status !== "unchecked") return {};
  const purposes = checked.routeTable.purposes;
  const all = checked.status === "checked"
    ? checked.plan.regularLadders?.[checked.purpose] ?? []
    : [...new Set(checked.adoptedChain.flatMap((name) => (purposes[name]?.order ?? []).flat()))];
  const escalate = Array.isArray(checked.route.escalate) ? checked.route.escalate : [];
  const causes = { ...(checked.plan?.ladderCauses?.[checked.purpose] ?? {}) };
  for (const id of [...all, ...escalate]) if (holdOf(id)) causes[id] = "暂停";
  return {
    regularLadder: { all: [...all], usable: all.filter((id) => !Object.hasOwn(causes, id)), causes },
    escalateLanes: escalate.filter((id) => causes[id] !== "暂停" && causes[id] !== "未接线"),
  };
}

/**
 * worker 类用途的派发核对（CLI run/retry 与 MCP run_dispatch 共用同一函数）。
 * 拒派抛 LaneOffRouteError（零副作用）；其余返回核对结果。
 *
 * @param {object} input
 * @param {string|null} input.purpose 用途（worker/frontend-design/image；null=不核对
 *   路线、只核暂停——只读派发；其余 → skipped）
 * @param {boolean} [input.purposeDefaulted] 用途是否由缺省推导得出（调用方没写 purpose）
 * @param {string} input.lane 所选车道（解析后的车道键）
 * @param {string} [input.why] --why 原文（脱敏后进事实）
 * @param {Function} [input.redactString] 脱敏链（缺省原样透传——嵌入调用方自管）
 * @param {object} [input.laneHandle] 注册表句柄（routes()/effectiveEntries()/dispatchHolds()）
 * @param {object} [input.lanesDoc] 本次请求的车道表
 * @param {number} [input.nowMs] 此刻
 * @param {string} [input.routeStatePath] 路线状态文件路径（测试缝）
 * @param {string} [input.packageRoot] 缺省路线状态文件根（测试缝；不传走
 *   defaultRouteStatePath() 的生产根——与 routeStatePath 二选一，前者优先）
 * @param {Function} [input.peekFn] 额度快照借读缝（测试）
 * @param {string} [input.snapshotPath] 快照文件路径（测试缝）
 * @param {Function} [input.userEnvReader] 用户环境按名只读读器（透传 peek）
 * @returns {Promise<{status: "skipped"|"unchecked"|"checked", fact: object|null,
 *   line: string|null, rotationEligible: boolean}>}
 *   fact=核对事实（没有可记的事实时 null；只读派发的豁免记 purpose=worker）；
 *   line=文本出口的提示行（含额度提醒；没有可说的时 null）；rotationEligible=真核对
 *   过且不是豁免放行（受理后该记轮换）。
 */
export async function checkWorkerDispatchRoute({
  purpose = null, lane, why, redactString, laneHandle, lanesDoc, purposeDefaulted = false,
  nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
} = {}) {
  const routed = WORKER_ROUTE_PURPOSES.includes(purpose);
  const skipped = { status: "skipped", fact: null, line: null, rotationEligible: false, purpose, lane };
  const holdOf = (id) => laneDispatchHold(laneHandle, id);
  const hold = holdOf(lane);
  const directive = isUserExplicitDirective(why);
  const checked = routed
    ? await computePlanForCheck({
      purpose, laneHandle, lanesDoc, nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
    })
    : { status: "skipped" };
  const refusal = (fields) => new LaneOffRouteError({
    purpose,
    lane,
    purposeDefaulted,
    expected: checked.adoptedCell ?? [],
    pruned: checked.pruned === true,
    laneUse: laneUseOf(laneHandle, lane),
    ...ladderFactsOf(checked, holdOf),
    ...fields,
  });
  // 暂停门禁先于一切路线判定：路线表在场与否、用途合法与否（只读派发 purpose=null、
  // 闭集外的用途）都挡住暂停车道——不借 skipped 跳过。
  if (hold && !directive) throw refusal({ hardBlock: true, blockKind: "paused", holdReason: hold });
  if (checked.status === "route_invalid") throw refusal({ hardBlock: true, blockKind: "route_invalid" });
  const outOfPool = checked.status !== "skipped" && !consultSeatRules({
    purpose,
    routes: checked.routeTable,
    chain: checked.adoptedChain,
    chainCells: checked.adoptedChainCells,
  }).allowed.includes(lane);
  if (outOfPool && !directive) throw refusal({ hardBlock: true, blockKind: "out_of_pool" });

  const pruned = checked.pruned === true;
  const expected = checked.adoptedCell ?? [];
  const reminder = quotaReminderOf([lane], checked.quotaStates);
  const withReminder = (line) => [line, reminder].filter(Boolean).join("；") || null;
  const result = (verdict, line, {
    status = checked.status, rotationEligible = checked.status === "checked", factWhy,
  } = {}) => ({
    status,
    fact: buildRouteFact({ verdict, purpose: purpose ?? "worker", expected, why: factWhy, redactString }),
    line: withReminder(line),
    rotationEligible,
    purpose,
    lane,
  });

  // 豁免放行：绝不让池外/暂停的派发推进轮换指针。
  if (hold || outOfPool) {
    const kinds = [outOfPool ? "池外" : null, hold ? "暂停" : null].filter(Boolean).join("/");
    const line = [
      `用户指定豁免（${kinds}）：${lane}${hold ? ` 暂停派发（${hold}）` : ""}`,
      checked.status === "unchecked" ? UNCHECKED_LINE : null,
    ].filter(Boolean).join("；");
    return result("off_route_why", withPrunedLine(line, pruned), { rotationEligible: false, factWhy: why });
  }
  if (checked.status === "skipped") return skipped;
  if (checked.status === "unchecked") {
    // 算路失败证明不了加码车道富余：路线表原文 escalate 里的车道一律要理由（与真核对
    // 下"不富余的 escalate 不论 firm 都要理由"同一口径）；常规车道照旧 unsure 放行。
    if (!(Array.isArray(checked.route.escalate) && checked.route.escalate.includes(lane))) {
      return result("unsure", UNCHECKED_LINE);
    }
    const note = `算路不可用，无法确认加码车道 ${lane} 是否富余`;
    if (typeof why === "string" && why.length > 0) {
      return result("off_route_why", `${withPrunedLine(`${note}，带理由照派`, pruned)}；${UNCHECKED_LINE}`, { factWhy: why });
    }
    // 文案里的"该派谁"给路线表第一格常规格（去掉暂停/未接线的）——静态顺位，不是算
    // 出来的 pick（reason 里写明算路不可用）。
    const firstCell = Array.isArray(checked.route.order?.[0]) ? checked.route.order[0] : [];
    throw refusal({
      expected: firstCell.filter((id) => !holdOf(id)),
      reason: `${note}，按路线表静态常规顺位核对`,
      inEscalate: true,
    });
  }

  const purposePlan = checked.purposePlan;
  const regularPick = checked.regularPickCell;
  if (expected.includes(lane) || regularPick.includes(lane)) {
    return result("ok", [
      pruned ? ROUTE_PRUNED_LINE : null,
      ...routePulsesOf(checked, [lane]),
    ].filter(Boolean).join("；"));
  }
  // escalate 判定读路线表原文（plan 投影的 escalate 已按车道行过滤过，会漏
  // "车道行缺失"的 escalate 车道——原文才是 Owner 写下的清单）。进了候选的富余
  // 加码车道是路线的唯一格之一，不当 escalate 特殊处理：不是首选格时按普通非
  // 首选格办（firm 才拒、拒派文案不带 escalate 注记）。
  const inSurplusEscalateCell = Array.isArray(purposePlan.escalateSurplus)
    && purposePlan.escalateSurplus.includes(lane);
  const inEscalate = !inSurplusEscalateCell
    && Array.isArray(checked.route.escalate) && checked.route.escalate.includes(lane);
  if (typeof why === "string" && why.length > 0) {
    return result("off_route_why", withPrunedLine(
      `路线偏离（带理由照派）：按 ${purpose} 路线该派 ${expectedTextOf(expected)}；所选 ${lane}`,
      pruned,
    ), { factWhy: why });
  }
  // 不富余的 escalate 车道不论 firm 都要理由（任务书："按不符合处理，要 --why"）；
  // 富余加码车道与 order 里的格同等对待（firm 时才拒）。
  if (purposePlan.firm !== true && !inEscalate) {
    return result("unsure", withPrunedLine(
      `路线偏离照派（路线不 firm）：按 ${purpose} 路线该派 ${expectedTextOf(expected)}；所选 ${lane}`,
      pruned,
    ));
  }
  const rules = checked.plan.escalateRulesByPurpose[purpose];
  const reason = checked.plan.baseReasons?.[purpose]
    || (rules.some((rule) => rule.legacy === false)
      ? purposePlan.reason.split(ESCALATE_REASON_SEPARATOR, 1)[0]
      : purposePlan.reason);
  throw refusal({
    reason: reason || "路线给的理由缺席",
    inEscalate,
    regularPick,
    escalateDetail: rejectedEscalateDetail(checked, lane, [...expected, ...regularPick]),
  });
}

function expectedTextOf(expected) {
  return expected.length > 0 ? expected.join("、") : "路线此刻没有可用 pick";
}

/**
 * 允许池与资格判据（单席派发核对、会审核对与 `wao lanes` 一屏"多席依次"共用同一
 * 份，不另抄一套）：
 *   - chain：routePlan 给出的实际采纳链（含本用途；未采纳 fallback 时只有本用途；
 *     缺省按 [purpose]）；
 *   - chainCells：routePlan 给出的采纳链上的唯一格（含进候选的富余加码单格）；
 *     传入时允许集从这些格出（不再从原始 routes 的 order 反推）；不传时退回按
 *     chain 各用途原始 order 格（算路失败时的静态池）；
 *   - allowed：这些格的成员（按链序）+ 本用途 escalate，按出现顺序去重——fallback
 *     借来的车道与实际进了候选的富余加码车道都在允许集里（一屏首选与席位核对
 *     同一判据）；备用用途的整个 escalate 不进来；
 *   - check(seat, holdOf)：未被暂停且在 allowed 里才算 accepted；本用途 escalate
 *     里的席位带 requiresWhy（一屏据此标加码；非富余的加码席位与会审偏离一样要
 *     --why，富余进候选的免——调用侧按 escalateSurplus 免标/放行）。
 * @param {object} input
 * @param {string} input.purpose 本用途名
 * @param {{purposes?: object}|null|undefined} input.routes 解析后的路线表
 * @param {string[]} [input.chain] 实际采纳链（含本用途）
 * @param {string[][]|null} [input.chainCells] 采纳链上的唯一格（routePlan 内部派生）
 */
export function consultSeatRules({ purpose, routes, chain, chainCells = null } = {}) {
  const purposes = routes && typeof routes === "object" ? routes.purposes : null;
  const chainNames = Array.isArray(chain) && chain.length > 0
    ? chain.filter((name) => typeof name === "string" && name.length > 0)
    : (typeof purpose === "string" && purpose.length > 0 ? [purpose] : []);
  const orderIds = [];
  const escalateIds = [];
  const allowed = [];
  const seen = new Set();
  const push = (list, id) => {
    if (typeof id !== "string" || id.length === 0) return;
    list.push(id);
    if (!seen.has(id)) { seen.add(id); allowed.push(id); }
  };
  if (Array.isArray(chainCells)) {
    for (const ids of chainCells) {
      if (Array.isArray(ids)) for (const id of ids) push(orderIds, id);
    }
  } else {
    for (const name of chainNames) {
      const route = purposes?.[name];
      for (const ids of (Array.isArray(route?.order) ? route.order : [])) {
        if (Array.isArray(ids)) for (const id of ids) push(orderIds, id);
      }
    }
  }
  const ownRoute = purpose !== undefined ? purposes?.[purpose] : null;
  for (const id of (Array.isArray(ownRoute?.escalate) ? ownRoute.escalate : [])) push(escalateIds, id);
  const allowedSet = new Set(allowed);
  const escalateSet = new Set(escalateIds);
  return {
    allowed,
    check(seat, holdOf) {
      const hold = typeof holdOf === "function" ? holdOf(seat) : null;
      if (hold) return { accepted: false, kind: "paused", hold, requiresWhy: false };
      if (!allowedSet.has(seat)) return { accepted: false, kind: "not_allowed", hold: null, requiresWhy: false };
      return { accepted: true, kind: null, hold: null, requiresWhy: escalateSet.has(seat) };
    },
  };
}

/**
 * 会审席位的核对（consultService 在扇出前调一次；拒派在**任何席位派出之前**抛出）。
 * delivery-review 才核族系；任一侧族系未知不拦，给一行提示。轮换顺序只提示。
 *
 * @param {object} input
 * @param {string} input.purpose 用途（plan-review/delivery-review；其余 → skipped）
 * @param {string[]} input.seats 席位车道键清单（派发顺序；别名解析后的键）
 * @param {string} [input.why] --why 原文
 * @param {Function} [input.holdOf] 车道 → 暂停说明（truthy=被暂停；缺省从 laneHandle 取）
 * @param {object} [input.agentsById] 车道键 → 归一条目（族系从 model.id/backend 算）
 * @param {{backend?: string|null, modelId?: string|null}} [input.authorIdentity]
 *   被审 run 的 run.started 身份事实（读不出 → 族系未知，不拦）
 * @param {Function} [input.redactString] 脱敏链
 * @param {string} [input.packageRoot] 缺省路线状态文件根（测试缝，同 worker 核对）
 * （其余备料缝与 checkWorkerDispatchRoute 同名同义）
 * @returns {Promise<{status: "skipped"|"unchecked"|"checked", fact: object|null,
 *   lines: string[], rotationEligible: boolean}>}
 */
export async function checkConsultSeats({
  purpose, seats, why, holdOf, agentsById, authorIdentity, redactString,
  laneHandle, lanesDoc, nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
} = {}) {
  const seatList = (Array.isArray(seats) ? seats : []).filter((id) => typeof id === "string" && id.length > 0);
  const skipped = { status: "skipped", fact: null, lines: [], rotationEligible: false, purpose, seats: seatList };
  if (!CONSULT_ROUTE_PURPOSES.includes(purpose) || seatList.length === 0) return skipped;
  const holdLookup = typeof holdOf === "function" ? holdOf : (seat) => laneDispatchHold(laneHandle, seat);
  const directive = isUserExplicitDirective(why);
  const checked = await computePlanForCheck({
    purpose, laneHandle, lanesDoc, nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
  });
  const poolKnown = checked.status === "checked" || checked.status === "unchecked";
  // 允许的席位集与资格判据——与单席派发、一屏"多席依次"同一个共享函数。
  const seatRules = poolKnown
    ? consultSeatRules({
      purpose,
      routes: checked.routeTable,
      chain: checked.adoptedChain,
      chainCells: checked.adoptedChainCells,
    })
    : null;
  const held = seatList.filter((seat) => holdLookup(seat));
  const outOfPool = seatRules === null ? [] : seatList.filter((seat) => !seatRules.allowed.includes(seat));
  const hardSeats = seatList.filter((seat) => held.includes(seat) || outOfPool.includes(seat));
  // 每个硬违规席位独立核"暂停"与"池外"两因，同时命中就合并写清（不因先命中一项
  // 漏掉另一项）；车道带 use 时一律附用途说明（只展示，不参与判定）。
  const holdText = (seat) => {
    const hold = holdLookup(seat);
    return `被暂停（${typeof hold === "string" ? hold : "dispatchHold"}）`;
  };
  const offText = `不在 ${purpose} 路线的 order/escalate 里`;
  const hardOffenders = hardSeats.map((seat) => {
    const use = laneUseOf(laneHandle, seat);
    const useText = use ? `（用途说明：${use}）` : "";
    const isHeld = held.includes(seat);
    if (isHeld && outOfPool.includes(seat)) return `${seat} ${holdText(seat)}且${offText}${useText}`;
    if (isHeld) return `${seat} ${holdText(seat)}${useText}`;
    return `${seat} ${offText}${useText}`;
  });
  const expected = seatRules === null ? [] : seatRules.allowed.filter((seat) => !holdLookup(seat));
  const refusal = (offenders, fields) => new LaneOffRouteError({
    purpose,
    lane: seatList.join("、"),
    expected,
    reason: offenders.join("；"),
    seats: offenders,
    pruned: checked.pruned === true,
    ...ladderFactsOf(checked, holdLookup),
    ...fields,
  });
  const hardFields = () => ({
    hardBlock: true,
    blockKind: held.length > 0 ? "paused" : "out_of_pool",
    holdReason: held.length > 0 ? holdLookup(held[0]) : null,
    laneUse: laneUseOf(laneHandle, hardSeats[0]),
  });
  // 豁免类别按实际命中的两因拼出：单席同时暂停又池外时两样都标（不能靠"硬违规席位数
  // 多于暂停席位数"反推池外——同一个席位同时命中两因时位数相等）。
  const exemption = () => `用户指定豁免（${[
    outOfPool.length > 0 ? "池外" : null,
    held.length > 0 ? "暂停" : null,
  ].filter(Boolean).join("/")}）：${hardOffenders.join("；")}`;
  const factOf = (verdict, factWhy) => buildRouteFact({
    verdict, purpose, expected, why: factWhy, redactString,
  });

  if (checked.status === "route_invalid") {
    if (held.length > 0 && !directive) throw refusal(hardOffenders, hardFields());
    throw refusal([], { seats: null, hardBlock: true, blockKind: "route_invalid" });
  }
  if (checked.status === "skipped") {
    if (held.length === 0) return skipped;
    if (!directive) throw refusal(hardOffenders, hardFields());
    return { ...skipped, fact: factOf("off_route_why", why), lines: [exemption()] };
  }

  // 加码席位的理由规矩与单席派发（checkWorkerDispatchRoute）同一套：本用途
  // escalate 里此刻**不富余**的席位要 --why；进了候选的富余加码席位免（TD-499——
  // 常规席够用时误选高成本加码席要有理由，不再零摩擦放行）。算路失败
  // （unchecked）证明不了富余：静态 escalate 里的席位都要理由——不因算路失败放行。
  const purposePlan = checked.status === "checked" ? checked.purposePlan : null;
  const surplusEscalateSet = new Set(Array.isArray(purposePlan?.escalateSurplus) ? purposePlan.escalateSurplus : []);
  const needsWhyOf = (seat) => seatRules.check(seat, holdLookup).requiresWhy && !surplusEscalateSet.has(seat);
  // 常规候选 = 候选里非"要理由的加码席"的席位（富余加码席位免理由，算常规）；
  // unchecked 没有候选，按静态允许池（order 在前）给可替代的常规席。
  const regularCandidates = (purposePlan !== null
    ? (Array.isArray(purposePlan.candidates) ? purposePlan.candidates : [])
    : seatRules.allowed.filter((id) => !holdLookup(id)))
    .filter((id) => !needsWhyOf(id));
  const uncheckedNote = checked.status === "unchecked" ? "；算路不可用，无法确认富余" : "";

  // 环 2 的偏离（带理由可过）。有硬拒时不写"附 --why"，免得像是补理由就能过。
  const offenders = [];
  const rejectedSeats = new Set(hardSeats);
  for (const seat of seatList) {
    if (needsWhyOf(seat)) {
      const alternative = regularCandidates.length > 0
        ? `，常规席 ${regularCandidates.join("、")} 可替代`
        : "";
      offenders.push(`${seat} 是 ${purpose} 路线的加码席（escalate${alternative}${uncheckedNote}）${hardSeats.length > 0 ? "" : "，需附 --why"}`);
      rejectedSeats.add(seat);
    }
  }

  // 族系（只有 delivery-review 核）：同族才拒，未知不拦。
  let familyUnknown = false;
  if (purpose === "delivery-review") {
    const seatFamilies = seatList.map((seat) => {
      const agent = agentsById?.[seat] ?? null;
      const family = modelFamilyOf({
        modelId: agent?.model?.id ?? null,
        backend: agent?.backend ?? null,
      });
      return { seat, family };
    });
    const authorFamily = modelFamilyOf({
      modelId: authorIdentity?.modelId ?? null,
      backend: authorIdentity?.backend ?? null,
    });
    const known = (f) => f !== UNKNOWN_FAMILY;
    const sameFamilySeats = [];
    for (let i = 0; i < seatFamilies.length; i += 1) {
      for (let j = i + 1; j < seatFamilies.length; j += 1) {
        const a = seatFamilies[i];
        const b = seatFamilies[j];
        if (known(a.family) && a.family === b.family) {
          sameFamilySeats.push(`${a.seat} 与 ${b.seat} 同族系（${a.family}）`);
          rejectedSeats.add(a.seat);
          rejectedSeats.add(b.seat);
        }
      }
    }
    const authorMatches = seatFamilies
      .filter((s) => known(s.family) && known(authorFamily) && s.family === authorFamily)
      .map((s) => {
        rejectedSeats.add(s.seat);
        return `${s.seat} 与被审作者同族系（${s.family}）`;
      });
    if (seatFamilies.some((s) => !known(s.family)) || !known(authorFamily)) familyUnknown = true;
    offenders.push(...sameFamilySeats, ...authorMatches);
  }

  // 算路失败（unchecked）：硬拒（暂停/池外）与环 2（加码席要理由、同族系）照核——
  // 静态表与族系都不依赖算路；没有偏离才按 unsure 放行。一律不记轮换。
  if (checked.status === "unchecked") {
    if (hardSeats.length > 0 && !directive) throw refusal([...hardOffenders, ...offenders], hardFields());
    if (offenders.length > 0 && !(typeof why === "string" && why.length > 0)) throw refusal(offenders, {});
    const deviated = hardSeats.length > 0 || offenders.length > 0;
    return {
      status: "unchecked",
      fact: factOf(deviated ? "off_route_why" : "unsure", deviated ? why : undefined),
      lines: [
        ...(hardSeats.length > 0 ? [exemption()] : []),
        ...(offenders.length > 0 ? [`路线偏离（带理由照派）：${offenders.join("；")}`] : []),
        UNCHECKED_LINE,
      ],
      rotationEligible: false,
      purpose,
      seats: seatList,
    };
  }

  if (hardSeats.length > 0 && !directive) throw refusal([...hardOffenders, ...offenders], hardFields());
  if (hardSeats.length === 0 && offenders.length > 0 && !(typeof why === "string" && why.length > 0)) {
    const regular = regularCandidates.filter((id) => !rejectedSeats.has(id) && seatRules.check(id, holdLookup).accepted);
    throw refusal(offenders, {
      escalateDetail: [...rejectedSeats].map((id) => rejectedEscalateDetail(checked, id, regular))
        .filter(Boolean).join("；") || null,
    });
  }

  // 轮换顺序只提示：席位顺序与路线候选顺序不一致时一行（不拒）。
  const lines = [];
  const candidates = Array.isArray(purposePlan.candidates) ? purposePlan.candidates : [];
  const n = Math.min(seatList.length, candidates.length);
  const rotationOff = candidates.length > 0
    && seatList.slice(0, n).some((seat, i) => seat !== candidates[i]);
  if (rotationOff) {
    lines.push(`轮换提示：按 ${purpose} 路线候选顺序 ${candidates.join("、")}；本次 ${seatList.join("、")}`);
  }
  if (familyUnknown) lines.push("族系未知，未核对");
  if (checked.pruned === true) lines.push(ROUTE_PRUNED_LINE);
  if (hardSeats.length > 0) lines.push(exemption());
  if (offenders.length > 0) {
    lines.push(`路线偏离（带理由照派）：${offenders.join("；")}`);
  }
  // 族系未知也是"没核全"：verdict 用 unsure（不拦、照派），回执看得出没核完整；
  // 轮换顺序提示仍只是提示行，不影响 verdict。
  const deviated = hardSeats.length > 0 || offenders.length > 0;
  const verdict = deviated ? "off_route_why" : (familyUnknown ? "unsure" : "ok");
  if (verdict === "ok") lines.push(...routePulsesOf(checked, seatList));
  const reminder = quotaReminderOf(seatList, checked.quotaStates);
  if (reminder !== null) lines.push(reminder);
  return {
    status: "checked",
    fact: factOf(verdict, deviated ? why : undefined),
    lines,
    // 绝不让池外/暂停的豁免会审推进轮换指针。
    rotationEligible: hardSeats.length === 0,
    purpose,
    seats: seatList,
  };
}

/**
 * 受理后的轮换记录（quiet 包装）：新派真的起了运行才调；任何失败吞掉——
 * 记录不影响派发，回执里也不提。
 * @param {object} [input]
 * @param {string} [input.routeStatePath] 路线状态文件路径（测试缝）
 * @param {string} [input.packageRoot] 缺省路径根（测试缝；缺省仍走 defaultRouteStatePath()）
 * @returns {Promise<boolean>} 是否记成了（仅供测试观察；生产调用方不看）
 */
export async function recordRouteRotation({ purpose, lane, runId, at, routeStatePath, packageRoot } = {}) {
  try {
    const result = await recordRotation(
      // 缺省路径兜底在 routeCheck 一处（与核对备料同一个缺省）；测试一律注入。
      resolveRouteStatePath({ routeStatePath, packageRoot }),
      purpose,
      { lane, runId, at },
      // 锁等待的 now 必须是会走的时钟：给毫秒数由 recordRotation 转 ISO，锁时钟
      // 缺省走库内缺省（withExclusiveFileLock 的 now 缺省），这里不传冻结值。
      {},
    );
    return result?.wrote === true;
  } catch {
    return false; // 记录失败不影响派发，回执不提
  }
}
