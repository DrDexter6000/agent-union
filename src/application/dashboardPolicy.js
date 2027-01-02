import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import {
  DEFAULT_PEAK_EFFECT, DEFAULT_PEAK_TZ, ESCALATE_NOTE_MAX_CHARS, ESCALATE_WHEN_VALUES, KNOWN_BACKENDS,
  PEAK_DAYS, PEAK_TIMEZONES, ROUTE_LOCK_LEVELS, ROUTE_NOTE_MAX_CHARS, ROUTE_NOTES_MAX, ROUTE_PURPOSES,
  normalizeAgent, normalizePeak, privacyFromDoc, readRegistryAttempt, registryFromDoc, routesFromDoc,
  validPeak, validUse,
} from "../registry.js";
import { DISPATCH_HOLD_MAX_CHARS, validDispatchHold } from "../dispatchResolution.js";
import {
  acquireRegistryWriteLock, atomicReplaceRegistryFileSync, releaseRegistryWriteLock,
  rewritesLosslessly, sha256OfRaw, sidecarIgnoreVerdicts, writeBackupExclusive,
} from "../registryFileWrite.js";
import { quotaBrandFor, telemetryOptOutBackends } from "../backends/factory.js";
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
import { createSecretRedactor, redactSecretShapes } from "../secretRedaction.js";
import { safeJsonParse } from "../safeText.js";
import { computeLanePlan } from "./lanePlan.js";
import { laneFamilyLabelOfAxes } from "./laneProfile.js";
import { peekLaneQuotaFromSnapshot } from "./laneQuota.js";
import { buildLanesView, peakNowAt } from "./lanesView.js";
import { foldAbsolutePaths } from "./ownerReadModel.js";
import { QUOTA_BRANDS } from "./quotaBoard.js";
import { DEFAULT_QUOTA_RULES } from "./quotaState.js";
import { getRegistryInventoryWithIssues } from "./registryInventory.js";
import { COMPLEX_ESCALATE_CRITERIA } from "./routePlan.js";

export const POLICY_BODY_MAX_BYTES = 65536;
export const DEFAULT_DASHBOARD_HOLD = "看板手动暂停";

const DEFAULT_QUOTA_TEMPLATE = Object.freeze({
  subscription: Object.freeze({
    surplusRatio: DEFAULT_QUOTA_RULES.surplusRatio,
    tightRatio: DEFAULT_QUOTA_RULES.tightRatio,
    longLowPct: DEFAULT_QUOTA_RULES.longLowPct,
    shortLowPct: DEFAULT_QUOTA_RULES.shortLowPct,
  }),
  regen: Object.freeze({
    tightAtPct: DEFAULT_QUOTA_RULES.tightAtPct,
    clearAtPct: DEFAULT_QUOTA_RULES.clearAtPct,
    surplusClearAtPct: DEFAULT_QUOTA_RULES.surplusClearAtPct,
    surplusAbovePct: DEFAULT_QUOTA_RULES.surplusAbovePct,
  }),
  balanceStopBelow: Object.freeze({ CNY: DEFAULT_QUOTA_RULES.balanceStopBelow.CNY }),
  usdToCny: DEFAULT_QUOTA_RULES.usdToCny,
});
const NO_ITEMS = Object.freeze([]);
const EMPTY_PURPOSES = Object.freeze({});
const TELEMETRY_BACKENDS = Object.freeze(telemetryOptOutBackends(KNOWN_BACKENDS));
const TELEMETRY_BACKEND_BRANDS = Object.freeze(Object.fromEntries(
  TELEMETRY_BACKENDS.map((backend) => {
    const brand = quotaBrandFor({ backend });
    return [backend, QUOTA_BRANDS.includes(brand) ? brand : null];
  }),
));
export const EMPTY_DASHBOARD_POLICY = Object.freeze({
  configured: false, writable: false, version: null, lanes: NO_ITEMS,
  policy: Object.freeze({
    routes: Object.freeze({ purposes: EMPTY_PURPOSES, notes: NO_ITEMS, hasQuota: false, quota: DEFAULT_QUOTA_TEMPLATE }),
    lanePolicy: Object.freeze({}),
    privacy: Object.freeze({ allowTelemetry: NO_ITEMS }),
  }),
  preview: null,
  complexCriteria: COMPLEX_ESCALATE_CRITERIA,
  quotaDefaults: DEFAULT_QUOTA_TEMPLATE,
  peakDays: PEAK_DAYS,
  peakTimezones: PEAK_TIMEZONES,
  defaultPeaks: Object.freeze({}),
  telemetryBackends: TELEMETRY_BACKENDS,
  telemetryBackendBrands: TELEMETRY_BACKEND_BRANDS,
  purposesOrder: ROUTE_PURPOSES,
  lockLevels: ROUTE_LOCK_LEVELS,
  escalateWhenValues: ESCALATE_WHEN_VALUES,
  limits: Object.freeze({
    escalateNoteMax: ESCALATE_NOTE_MAX_CHARS, routeNotesMax: ROUTE_NOTES_MAX,
    routeNoteMax: ROUTE_NOTE_MAX_CHARS, dispatchHoldMax: DISPATCH_HOLD_MAX_CHARS,
  }),
  issues: NO_ITEMS,
});

const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const object = (value) => value !== null && typeof value === "object"
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const allows = (value, keys) => object(value) && Object.keys(value).every((key) => keys.includes(key));
const own = (value, key) => Object.hasOwn(value, key) ? value[key] : undefined;

class PolicyValidation extends Error {
  constructor(field, message, purpose = null) {
    super(message);
    this.detail = { purpose, field, message };
  }
}

const failure = (status, error) => ({ ok: false, status, error });
const invalid = (detail) => ({ ...failure(400, "validation_failed"), errors: [detail] });

function policyText(value, max, field, purpose = null) {
  if (typeof value !== "string" || CONTROL.test(value) || value.trim().length < 1
    || value.trim().length > max) {
    throw new PolicyValidation(field, "须为长度合规且无控制字符的非空文字", purpose);
  }
  return value.trim();
}

function normalizeRoute(entry, purpose) {
  if (!allows(entry, ["order", "mode", "lock", "escalate", "fallback"])) {
    throw new PolicyValidation("entry", "用途设置须为白名单对象或 null", purpose);
  }
  if (!["first", "rotate"].includes(entry.mode)) {
    throw new PolicyValidation("mode", "模式须为 first 或 rotate", purpose);
  }
  if (!Array.isArray(entry.order) || entry.order.length === 0) {
    throw new PolicyValidation("order", "至少需要一格车道", purpose);
  }
  const cells = entry.order.map((cell) => {
    const ids = Array.isArray(cell) ? cell : [cell];
    if (ids.length === 0 || new Set(ids).size !== ids.length || !ids.every(isValidCanonicalAgentId)) {
      throw new PolicyValidation("order", "每格须为车道或无重复的车道组", purpose);
    }
    return ids;
  });
  const route = { mode: entry.mode, order: cells.map((ids) => ids.length === 1 ? ids[0] : ids) };
  if (entry.lock != null) {
    const { lock } = entry;
    if (!allows(lock, ["lane", "level"]) || !cells[0].includes(lock.lane)
      || !ROUTE_LOCK_LEVELS.includes(lock.level)) {
      throw new PolicyValidation("lock", "须锁定首格车道并选择有效的锁档", purpose);
    }
    route.lock = { lane: lock.lane, level: lock.level };
  }
  if (entry.escalate !== undefined) {
    if (!Array.isArray(entry.escalate)) {
      throw new PolicyValidation("escalate", "加码须为规则数组", purpose);
    }
    const seen = new Set();
    route.escalate = entry.escalate.map((value) => {
      const rule = typeof value === "string" ? { lane: value, when: ["surplus", "complex"] } : value;
      if (!allows(rule, ["lane", "when", "note"]) || !isValidCanonicalAgentId(rule.lane)
        || seen.has(rule.lane) || !Array.isArray(rule.when) || rule.when.length === 0
        || !rule.when.every((condition) => ESCALATE_WHEN_VALUES.includes(condition))
        || (rule.note != null && typeof rule.note !== "string")) {
        throw new PolicyValidation("escalate", "须填写有效的加码条件，且车道不得重复", purpose);
      }
      seen.add(rule.lane);
      const when = [...new Set(rule.when)];
      const normalized = { lane: rule.lane, when };
      if (when.includes("note")) {
        normalized.note = policyText(rule.note, ESCALATE_NOTE_MAX_CHARS, "escalate.note", purpose);
      }
      return normalized;
    });
  }
  if (entry.fallback != null) {
    if (!ROUTE_PURPOSES.includes(entry.fallback) || purpose === entry.fallback) {
      throw new PolicyValidation("fallback", "兜底须指向另一用途", purpose);
    }
    route.fallback = entry.fallback;
  }
  return route;
}

function projectPeakRule(peak) {
  if (!peak || typeof peak !== "object") return null;
  return {
    days: peak.days,
    tz: peak.tz ?? DEFAULT_PEAK_TZ,
    hours: [...peak.hours],
    effect: peak.effect,
  };
}

function samePeakRule(left, right) {
  if (left == null && right == null) return true;
  if (left == null || right == null) return false;
  return left.days === right.days
    && (left.tz ?? DEFAULT_PEAK_TZ) === (right.tz ?? DEFAULT_PEAK_TZ)
    && left.effect === right.effect
    && JSON.stringify(left.hours) === JSON.stringify(right.hours);
}

function normalizePeakInput(value) {
  if (value === null) return null;
  if (!allows(value, ["days", "hours", "effect", "tz"])) {
    throw new PolicyValidation("peak", "高峰时段须为白名单对象或 null");
  }
  const effect = typeof value.effect === "string" && value.effect.trim() !== ""
    ? value.effect.trim()
    : DEFAULT_PEAK_EFFECT;
  const candidate = {
    days: value.days,
    hours: value.hours,
    effect,
    ...(value.tz !== undefined && value.tz !== DEFAULT_PEAK_TZ ? { tz: value.tz } : {}),
  };
  if (!validPeak(candidate)) {
    throw new PolicyValidation("peak", "高峰时段须填写合法生效日、时区和不重叠的 HH:MM-HH:MM 时段");
  }
  return normalizePeak(candidate);
}

function normalizeLanePolicy(id, entry) {
  if (!isValidCanonicalAgentId(id) || !allows(entry, ["held", "dispatchHold", "hideOnDashboard", "peak"])) {
    throw new PolicyValidation("lanePolicy", "车道设置须使用有效车道 id 和白名单字段");
  }
  const { held, hideOnDashboard, dispatchHold } = entry;
  if (held !== undefined && typeof held !== "boolean") {
    throw new PolicyValidation("held", "暂停开关须为布尔值");
  }
  if (hideOnDashboard !== undefined && typeof hideOnDashboard !== "boolean") {
    throw new PolicyValidation("hideOnDashboard", "隐藏开关须为布尔值");
  }
  let hold;
  if (dispatchHold != null) {
    if (typeof dispatchHold !== "string" || CONTROL.test(dispatchHold)) {
      throw new PolicyValidation("dispatchHold", "暂停原因须为无控制字符的文字或 null");
    }
    if (dispatchHold.trim() !== "") hold = policyText(dispatchHold, DISPATCH_HOLD_MAX_CHARS, "dispatchHold");
  }
  const hasPeak = Object.hasOwn(entry, "peak");
  return {
    dispatchHold: held === false ? null : (hold ?? (held === true ? DEFAULT_DASHBOARD_HOLD : undefined)),
    hideOnDashboard,
    ...(hasPeak ? { peak: normalizePeakInput(entry.peak) } : {}),
  };
}

const SUBSCRIPTION_QUOTA_KEYS = ["surplusRatio", "tightRatio", "longLowPct", "shortLowPct"];
const REGEN_QUOTA_KEYS = ["tightAtPct", "clearAtPct", "surplusClearAtPct", "surplusAbovePct"];

function projectQuota(quotaConfig) {
  const raw = object(quotaConfig) ? quotaConfig : {};
  const sub = object(raw.subscription) ? raw.subscription : {};
  const regen = object(raw.regen) ? raw.regen : {};
  const stop = object(raw.balanceStopBelow) ? raw.balanceStopBelow : {};
  return {
    subscription: {
      surplusRatio: typeof sub.surplusRatio === "number" && Number.isFinite(sub.surplusRatio) && sub.surplusRatio > 0 ? sub.surplusRatio : DEFAULT_QUOTA_RULES.surplusRatio,
      tightRatio: typeof sub.tightRatio === "number" && Number.isFinite(sub.tightRatio) && sub.tightRatio > 0 ? sub.tightRatio : DEFAULT_QUOTA_RULES.tightRatio,
      longLowPct: typeof sub.longLowPct === "number" && Number.isFinite(sub.longLowPct) ? sub.longLowPct : DEFAULT_QUOTA_RULES.longLowPct,
      shortLowPct: typeof sub.shortLowPct === "number" && Number.isFinite(sub.shortLowPct) ? sub.shortLowPct : DEFAULT_QUOTA_RULES.shortLowPct,
    },
    regen: {
      tightAtPct: typeof regen.tightAtPct === "number" && Number.isFinite(regen.tightAtPct) ? regen.tightAtPct : DEFAULT_QUOTA_RULES.tightAtPct,
      clearAtPct: typeof regen.clearAtPct === "number" && Number.isFinite(regen.clearAtPct) ? regen.clearAtPct : DEFAULT_QUOTA_RULES.clearAtPct,
      surplusClearAtPct: typeof regen.surplusClearAtPct === "number" && Number.isFinite(regen.surplusClearAtPct) ? regen.surplusClearAtPct : DEFAULT_QUOTA_RULES.surplusClearAtPct,
      surplusAbovePct: typeof regen.surplusAbovePct === "number" && Number.isFinite(regen.surplusAbovePct) ? regen.surplusAbovePct : DEFAULT_QUOTA_RULES.surplusAbovePct,
    },
    balanceStopBelow: {
      CNY: typeof stop.CNY === "number" && Number.isFinite(stop.CNY) ? stop.CNY : DEFAULT_QUOTA_RULES.balanceStopBelow.CNY,
    },
    usdToCny: typeof raw.usdToCny === "number" && Number.isFinite(raw.usdToCny) ? raw.usdToCny : DEFAULT_QUOTA_RULES.usdToCny,
  };
}

function normalizeQuota(entry) {
  if (entry === null) return null;
  if (!allows(entry, ["subscription", "regen", "balanceStopBelow", "usdToCny"]) || Object.keys(entry).length === 0) {
    throw new PolicyValidation("quota", "额度阈值须为非空白名单对象或 null");
  }
  const normalized = {};
  if (Object.hasOwn(entry, "subscription")) {
    if (!allows(entry.subscription, SUBSCRIPTION_QUOTA_KEYS) || Object.keys(entry.subscription).length === 0) {
      throw new PolicyValidation("quota", "订阅系数须为有效字段");
    }
    const sub = {};
    for (const [key, value] of Object.entries(entry.subscription)) {
      const isRatio = key === "surplusRatio" || key === "tightRatio";
      if (typeof value !== "number" || !Number.isFinite(value) || (isRatio ? value <= 0 : value < 0 || value > 100)) {
        throw new PolicyValidation("quota", isRatio ? "比值系数须大于 0" : "底线百分比须为 0–100 之间的数字");
      }
      sub[key] = value;
    }
    const effTightRatio = sub.tightRatio ?? DEFAULT_QUOTA_RULES.tightRatio;
    const effSurplusRatio = sub.surplusRatio ?? DEFAULT_QUOTA_RULES.surplusRatio;
    if (effTightRatio > effSurplusRatio) {
      throw new PolicyValidation("quota", "紧张比值系数不得高于富余比值系数");
    }
    normalized.subscription = sub;
  }
  if (Object.hasOwn(entry, "regen")) {
    if (!allows(entry.regen, REGEN_QUOTA_KEYS) || Object.keys(entry.regen).length === 0) {
      throw new PolicyValidation("quota", "滚动回补阈值须为有效百分比字段");
    }
    const regen = {};
    for (const [key, value] of Object.entries(entry.regen)) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
        throw new PolicyValidation("quota", "滚动回补阈值须为 0–100 之间的数字");
      }
      regen[key] = value;
    }
    const effTight = regen.tightAtPct ?? DEFAULT_QUOTA_RULES.tightAtPct;
    const effClear = regen.clearAtPct ?? DEFAULT_QUOTA_RULES.clearAtPct;
    const effSurplusClear = regen.surplusClearAtPct ?? DEFAULT_QUOTA_RULES.surplusClearAtPct;
    const effSurplusAbove = regen.surplusAbovePct ?? DEFAULT_QUOTA_RULES.surplusAbovePct;
    if (effTight > effClear || effSurplusClear > effSurplusAbove) {
      throw new PolicyValidation("quota", "紧张线不得高于解除紧张线，取消富余线不得高于点亮富余线");
    }
    normalized.regen = regen;
  }
  if (Object.hasOwn(entry, "balanceStopBelow")) {
    if (!object(entry.balanceStopBelow) || Object.keys(entry.balanceStopBelow).length === 0) {
      throw new PolicyValidation("quota", "余额停用线须为非空币种对象");
    }
    const stop = {};
    for (const [currency, value] of Object.entries(entry.balanceStopBelow)) {
      if (typeof currency !== "string" || !/^[A-Z]{2,8}$/.test(currency)
        || typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        throw new PolicyValidation("quota", "余额停用线须使用合法币种代码和大于 0 的数");
      }
      stop[currency] = value;
    }
    normalized.balanceStopBelow = stop;
  }
  if (Object.hasOwn(entry, "usdToCny")) {
    if (typeof entry.usdToCny !== "number" || !Number.isFinite(entry.usdToCny) || entry.usdToCny <= 0) {
      throw new PolicyValidation("quota", "汇率须为大于 0 的数");
    }
    normalized.usdToCny = entry.usdToCny;
  }
  return normalized;
}

function normalizePrivacy(entry) {
  if (!allows(entry, ["allowTelemetry"]) || !Array.isArray(entry.allowTelemetry)) {
    throw new PolicyValidation("privacy", "隐私设置须提供 allowTelemetry 后端数组");
  }
  const seen = new Set();
  for (const backend of entry.allowTelemetry) {
    if (typeof backend !== "string" || !TELEMETRY_BACKENDS.includes(backend)) {
      throw new PolicyValidation("privacy", "allowTelemetry 仅接受支持遥测控制的运行时后端");
    }
    seen.add(backend);
  }
  return { allowTelemetry: TELEMETRY_BACKENDS.filter((backend) => seen.has(backend)) };
}

function normalizePayload(payload, saving) {
  const keys = saving ? ["expectedVersion", "routes", "lanePolicy", "privacy"] : ["routes", "lanePolicy", "privacy"];
  if (!allows(payload, keys)
    || (!Object.hasOwn(payload, "routes") && !Object.hasOwn(payload, "lanePolicy") && !Object.hasOwn(payload, "privacy"))) {
    throw new PolicyValidation("payload", "须提供 routes、lanePolicy 或 privacy，且只允许声明式字段");
  }
  if (saving && (typeof payload.expectedVersion !== "string" || payload.expectedVersion.length !== 64
    || !/^[0-9a-f]+$/.test(payload.expectedVersion))) {
    throw new PolicyValidation("expectedVersion", "须为 64 位小写十六进制版本号");
  }
  const result = { expectedVersion: payload.expectedVersion };
  if (Object.hasOwn(payload, "routes")) {
    const { routes } = payload;
    if (!allows(routes, ["purposes", "notes", "quota"])) {
      throw new PolicyValidation("routes", "路线设置须使用白名单字段");
    }
    result.routes = {};
    if (Object.hasOwn(routes, "purposes")) {
      if (!allows(routes.purposes, ROUTE_PURPOSES)) {
        throw new PolicyValidation("purposes", "用途须来自派工用途清单");
      }
      result.routes.purposes = Object.fromEntries(Object.entries(routes.purposes).map(([purpose, entry]) =>
        [purpose, entry === null ? null : normalizeRoute(entry, purpose)]));
    }
    if (Object.hasOwn(routes, "notes")) {
      if (!Array.isArray(routes.notes) || routes.notes.length > ROUTE_NOTES_MAX) {
        throw new PolicyValidation("notes", "准则条数超限或格式不对");
      }
      result.routes.notes = routes.notes.map((note) => policyText(note, ROUTE_NOTE_MAX_CHARS, "notes"));
    }
    if (Object.hasOwn(routes, "quota")) {
      result.routes.quota = normalizeQuota(routes.quota);
    }
  }
  if (Object.hasOwn(payload, "lanePolicy")) {
    if (!object(payload.lanePolicy)) throw new PolicyValidation("lanePolicy", "车道设置须为对象");
    result.lanePolicy = Object.fromEntries(Object.entries(payload.lanePolicy).map(([id, entry]) =>
      [id, normalizeLanePolicy(id, entry)]));
  }
  if (Object.hasOwn(payload, "privacy")) {
    result.privacy = normalizePrivacy(payload.privacy);
  }
  return result;
}

function preserveRawText(incoming, existingRaw, redactText) {
  if (typeof redactText !== "function" || typeof incoming !== "string" || typeof existingRaw !== "string") return incoming;
  return incoming === redactText(existingRaw)?.trim() ? existingRaw : incoming;
}

function restoreRedactedRoute(entry, priorRoute, redactText) {
  if (typeof redactText !== "function" || !object(priorRoute) || !Array.isArray(priorRoute.escalate) || !Array.isArray(entry.escalate)) {
    return entry;
  }
  const priorNoteByLane = new Map();
  for (const rule of priorRoute.escalate) {
    if (object(rule) && typeof rule.lane === "string" && typeof rule.note === "string") {
      priorNoteByLane.set(rule.lane, rule.note);
    }
  }
  if (priorNoteByLane.size === 0) return entry;
  return {
    ...entry,
    escalate: entry.escalate.map((rule) => typeof rule.note === "string" && priorNoteByLane.has(rule.lane)
      ? { ...rule, note: preserveRawText(rule.note, priorNoteByLane.get(rule.lane), redactText) }
      : rule),
  };
}

function restoreRedactedNotes(incomingNotes, priorNotes, redactText) {
  if (typeof redactText !== "function" || !Array.isArray(priorNotes)) return incomingNotes;
  const rawList = priorNotes.filter((item) => typeof item === "string");
  if (rawList.length === 0) return incomingNotes;
  return incomingNotes.map((note, index) => {
    if (typeof rawList[index] === "string" && preserveRawText(note, rawList[index], redactText) === rawList[index]) {
      return rawList[index];
    }
    const matched = rawList.find((raw) => preserveRawText(note, raw, redactText) === raw);
    return matched ?? note;
  });
}

function mergeQuotaIntoRoutes(routesDoc, incomingQuota) {
  if (incomingQuota === null) {
    delete routesDoc.quota;
    return;
  }
  const prior = object(routesDoc.quota) ? routesDoc.quota : {};
  const next = { ...prior };
  if (incomingQuota.subscription !== undefined) {
    const mergedSub = { ...(object(prior.subscription) ? prior.subscription : {}), ...incomingQuota.subscription };
    const nonDefaultSub = Object.fromEntries(
      Object.entries(mergedSub).filter(([key, value]) => !SUBSCRIPTION_QUOTA_KEYS.includes(key) || value !== DEFAULT_QUOTA_RULES[key]),
    );
    if (Object.keys(nonDefaultSub).length > 0) next.subscription = nonDefaultSub;
    else delete next.subscription;
  }
  if (incomingQuota.regen !== undefined) {
    const mergedRegen = { ...(object(prior.regen) ? prior.regen : {}), ...incomingQuota.regen };
    const nonDefaultRegen = Object.fromEntries(
      Object.entries(mergedRegen).filter(([key, value]) => !REGEN_QUOTA_KEYS.includes(key) || value !== DEFAULT_QUOTA_RULES[key]),
    );
    if (Object.keys(nonDefaultRegen).length > 0) next.regen = nonDefaultRegen;
    else delete next.regen;
  }
  if (incomingQuota.balanceStopBelow !== undefined) {
    const mergedStop = { ...(object(prior.balanceStopBelow) ? prior.balanceStopBelow : {}), ...incomingQuota.balanceStopBelow };
    const nonDefaultStop = Object.fromEntries(
      Object.entries(mergedStop).filter(([currency, value]) => !(currency === "CNY" && value === DEFAULT_QUOTA_RULES.balanceStopBelow.CNY)),
    );
    if (Object.keys(nonDefaultStop).length > 0) next.balanceStopBelow = nonDefaultStop;
    else delete next.balanceStopBelow;
  }
  if (incomingQuota.usdToCny !== undefined) {
    if (incomingQuota.usdToCny === DEFAULT_QUOTA_RULES.usdToCny) delete next.usdToCny;
    else next.usdToCny = incomingQuota.usdToCny;
  }
  if (Object.keys(next).length > 0) routesDoc.quota = next;
  else delete routesDoc.quota;
}

function mergePolicyIntoDoc(rawDoc, draft, declaredIds, redactText = null, builtinPeaksById = null) {
  const doc = structuredClone(rawDoc);
  if (doc.routes !== undefined && !object(doc.routes)) {
    throw new PolicyValidation("routes", "原路线表须为对象");
  }
  if (draft.routes !== undefined) {
    const purposeEntries = Object.entries(draft.routes.purposes ?? {});
    const hasNotes = draft.routes.notes !== undefined;
    const hasQuota = Object.hasOwn(draft.routes, "quota");
    if (purposeEntries.length > 0 || hasNotes || hasQuota) {
      doc.routes ??= {};
      for (const [purpose, entry] of purposeEntries) {
        if (entry === null) delete doc.routes[purpose];
        else doc.routes[purpose] = restoreRedactedRoute(entry, own(rawDoc.routes ?? {}, purpose), redactText);
      }
      if (hasNotes) doc.routes.notes = restoreRedactedNotes(draft.routes.notes, rawDoc.routes?.notes, redactText);
      if (hasQuota) mergeQuotaIntoRoutes(doc.routes, draft.routes.quota);
    }
  }
  if (doc.lanePolicy !== undefined && (!object(doc.lanePolicy) || !Object.values(doc.lanePolicy).every(object))) {
    throw new PolicyValidation("lanePolicy", "原车道设置须为按车道索引的对象");
  }
  for (const [id, entry] of Object.entries(draft.lanePolicy ?? {})) {
    if (!declaredIds.has(id)) {
      throw new PolicyValidation("lanePolicy", "车道设置须指向车道表中的车道");
    }
    doc.lanePolicy ??= {};
    const prior = own(doc.lanePolicy, id);
    const next = { ...prior };
    if (entry.dispatchHold === null) delete next.dispatchHold;
    else if (entry.dispatchHold !== undefined) next.dispatchHold = preserveRawText(entry.dispatchHold, prior?.dispatchHold, redactText);
    if (entry.hideOnDashboard === false) delete next.hideOnDashboard;
    else if (entry.hideOnDashboard === true) next.hideOnDashboard = true;
    if (Object.hasOwn(entry, "peak")) {
      const builtin = builtinPeaksById?.get(id) ?? null;
      if (samePeakRule(entry.peak, builtin)) delete next.peak;
      else if (entry.peak === null) next.peak = null;
      else next.peak = normalizePeak(entry.peak);
    }
    if ((next.use !== undefined && !validUse(next.use))
      || (next.dispatchHold !== undefined && validDispatchHold(next.dispatchHold) === null)
      || (next.hideOnDashboard !== undefined && next.hideOnDashboard !== true)
      || (next.peak !== undefined && next.peak !== null && !validPeak(next.peak))) {
      throw new PolicyValidation("lanePolicy", "编辑后的车道设置含无效值");
    }
    if (Object.keys(next).length === 0) delete doc.lanePolicy[id];
    else Object.defineProperty(doc.lanePolicy, id, { value: next, enumerable: true, writable: true, configurable: true });
  }
  if (draft.privacy !== undefined) {
    if (doc.privacy !== undefined && !object(doc.privacy)) {
      throw new PolicyValidation("privacy", "原隐私设置须为对象");
    }
    const nextPrivacy = { ...(object(doc.privacy) ? doc.privacy : {}) };
    if (draft.privacy.allowTelemetry.length === 0) delete nextPrivacy.allowTelemetry;
    else nextPrivacy.allowTelemetry = [...draft.privacy.allowTelemetry];
    if (Object.keys(nextPrivacy).length === 0) delete doc.privacy;
    else doc.privacy = nextPrivacy;
  }
  return doc;
}

function knownRouteLaneIds(doc, declaredIds) {
  return new Set([...declaredIds, ...Object.keys(doc.agents ?? {})].filter(isValidCanonicalAgentId));
}

function validateCandidate(rawDoc, draft, lanesDoc, redactText = null, builtinPeaksById = null) {
  const declaredIds = new Set(lanesDoc?.lanes?.map(({ id }) => id) ?? []);
  const mergedDoc = mergePolicyIntoDoc(rawDoc, draft, declaredIds, redactText, builtinPeaksById);
  const routesResult = routesFromDoc(mergedDoc.routes, { laneIds: knownRouteLaneIds(mergedDoc, declaredIds) });
  for (const { purpose, field, structural } of routesResult.meta.issues) {
    if (structural || (purpose !== null && Object.hasOwn(draft.routes?.purposes ?? {}, purpose))
      || (field === "notes" && draft.routes?.notes !== undefined)) {
      throw new PolicyValidation(field, "合并后的路线设置无效，请检查车道、选路条件或兜底关系", purpose);
    }
  }
  let handle;
  try {
    handle = registryFromDoc(mergedDoc, lanesDoc);
  } catch {
    throw new PolicyValidation("registry", "合并后的注册表结构无效");
  }
  if (!Object.values(mergedDoc.agents ?? {}).every(object) || handle.certificationMatrixIssues().length > 0) {
    throw new PolicyValidation("registry", "注册表私有车道或认证矩阵结构无效");
  }
  return { mergedDoc, handle, routesResult };
}

function projectRules(rules, text) {
  return rules.map(({ lane, when, note, legacy }) => ({ lane, when, note: text(note), legacy }));
}

function displayRoutes(routesResult, text) {
  const { routes } = routesResult;
  if (routes === null) return routesResult;
  const purposes = Object.fromEntries(Object.entries(routes.purposes).map(([purpose, entry]) =>
    [purpose, { ...entry, escalateRules: projectRules(entry.escalateRules, text) }]));
  return { ...routesResult, routes: { ...routes, purposes, notes: routes.notes.map(text) } };
}

function projectPreview(plan, text) {
  if (plan === null) return null;
  const purposes = Object.fromEntries(Object.entries(plan.purposes).map(([purpose, entry]) => {
    if (entry === null) return [purpose, null];
    const { pick, candidates, reason, skipped, escalate, escalateSurplus, firm } = entry;
    return [purpose, {
      pick, candidates, reason: text(reason), baseReason: text(plan.baseReasons[purpose]),
      skipped: skipped.map(({ lane, reason: skippedReason }) => ({ lane, reason: text(skippedReason) })),
      escalate, escalateSurplus, firm,
      lockState: plan.lockStates[purpose],
      escalateRules: projectRules(plan.escalateRulesByPurpose[purpose], text),
    }];
  }));
  return { purposes, notes: plan.notes.map(text), issues: plan.issues.map(text) };
}

export function createDashboardPolicy({
  registryPath, runDir, now = Date.now, snapshotPath, routeStatePath, peekFn,
  readRegistryAttemptFn = readRegistryAttempt, brandFor = quotaBrandFor, lanesDoc,
  checkSidecarIgnore = true,
}) {
  const readAttempt = (rawDoc) => readRegistryAttemptFn(registryPath, lanesDoc, {},
    (_path, resolvedLanesDoc, options) => registryFromDoc(rawDoc, resolvedLanesDoc, options));
  const registryUnavailable = () => ({ ...EMPTY_DASHBOARD_POLICY, issues: ["registry_unavailable"] });

  async function calculate(handle, routesResult) {
    const inventory = await getRegistryInventoryWithIssues({ registry: handle, runDir });
    const entries = [];
    for (const [id, raw] of handle.effectiveEntries()) {
      try { entries.push([id, normalizeAgent(id, raw)]); } catch { /* Inventory already marks invalid entries. */ }
    }
    const registryAgents = Object.assign(Object.create(null), Object.fromEntries(entries));
    const view = buildLanesView({ handle, inventory, registryAgents, readyRows: [] });
    const byId = new Map();
    for (const row of [...view.lanes, ...view.registryLanes]) {
      if (isValidCanonicalAgentId(row.id) && !byId.has(row.id)) byId.set(row.id, row);
    }
    const rows = [...byId.values()];
    const nowMs = now();
    const { readings, cacheKeys } = await (peekFn ?? peekLaneQuotaFromSnapshot)({
      lanes: rows, agents: registryAgents, snapshotPath, now: () => nowMs,
    });
    const redact = createSecretRedactor().redactString;
    const text = (value) => typeof value === "string" ? foldAbsolutePaths(redactSecretShapes(redact(value))) : null;
    // The engine interpolates rule notes into reasons and can truncate the result.
    // Redact the notes before they become part of those reasons.
    const { plan, quotaStates } = await computeLanePlan({
      view, routesResult: displayRoutes(routesResult, text), quotaById: readings, quotaCacheKeys: cacheKeys,
      quotaObservedAt: new Date(nowMs).toISOString(), nowMs, routeStatePath,
      persist: false, includeAdoptedCells: true,
    });
    return { rows, view, registryAgents, nowMs, quotaStates, preview: projectPreview(plan, text), text };
  }

  async function read({ writable = false } = {}) {
    let raw, rawDoc, attempt;
    try {
      raw = await readFile(registryPath);
      rawDoc = safeJsonParse(raw.toString("utf8"), "注册表");
      attempt = await readAttempt(rawDoc);
      if (!attempt.registry) return registryUnavailable();
    } catch {
      return registryUnavailable();
    }
    const handle = attempt.registry;
    const declaredIds = new Set(attempt.lanesDoc?.lanes?.map(({ id }) => id) ?? []);
    const routesResult = routesFromDoc(rawDoc.routes, { laneIds: knownRouteLaneIds(rawDoc, declaredIds) });
    const { rows, view, registryAgents, nowMs, quotaStates, preview, text } = await calculate(handle, routesResult);
    const hidden = handle.dashboardHiddenLanes();
    const laneViewById = new Map((handle.laneView().rows ?? []).map((row) => [row.id, row]));
    const lanes = rows.map((row) => {
      const brand = brandFor(registryAgents[row.id] ?? {
        id: row.id, backend: row.backend, model: { id: row.modelId, providerID: row.providerID },
      });
      const dispatchHold = text(row.dispatchHold);
      const { state, brief, leftPct, reason } = quotaStates[row.id];
      const lv = laneViewById.get(row.id);
      const effectivePeak = lv?.effectivePeak !== undefined ? lv.effectivePeak : (row.traits?.peak ?? null);
      return {
        id: row.id, brand: QUOTA_BRANDS.includes(brand) ? brand : null, backend: text(row.backend),
        modelId: text(row.modelId), effort: text(row.effort), family: text(row.family ?? laneFamilyLabelOfAxes(row)),
        wiring: row.wiring, certification: text(row.certification), cost: text(row.traits?.cost),
        quotaPool: text(row.traits?.quotaPool), peak: peakNowAt(effectivePeak, nowMs),
        held: dispatchHold !== null, dispatchHold, hideOnDashboard: hidden.has(row.id), hasUse: row.use != null,
        quota: { state, brief: text(brief), leftPct, reason: text(reason) },
      };
    });
    const defaultPeaks = Object.fromEntries(rows
      .filter((row) => declaredIds.has(row.id) && laneViewById.get(row.id)?.builtinPeak != null)
      .map((row) => [row.id, projectPeakRule(laneViewById.get(row.id).builtinPeak)]));
    const purposes = Object.fromEntries(Object.entries(routesResult.routes?.purposes ?? {}).map(
      ([purpose, { order, mode, lock, escalateRules, fallback }]) =>
        [purpose, { order, mode, lock, escalateRules: projectRules(escalateRules, text), fallback }],
    ));
    const privacy = privacyFromDoc(rawDoc);
    return {
      ...EMPTY_DASHBOARD_POLICY, configured: true, writable, version: sha256OfRaw(raw), lanes, preview,
      defaultPeaks,
      policy: {
        routes: {
          purposes,
          notes: (routesResult.routes?.notes ?? []).map(text),
          hasQuota: Object.hasOwn(rawDoc.routes ?? {}, "quota"),
          quota: projectQuota(routesResult.routes?.quota),
        },
        lanePolicy: Object.fromEntries(lanes.filter(({ id }) => declaredIds.has(id))
          .map(({ id, held, dispatchHold, hideOnDashboard }) => {
            const lv = laneViewById.get(id);
            const eff = lv?.effectivePeak !== undefined ? lv.effectivePeak : null;
            return [id, { held, dispatchHold, hideOnDashboard, peak: projectPeakRule(eff) }];
          })),
        privacy: {
          allowTelemetry: TELEMETRY_BACKENDS.filter((backend) => privacy.allowTelemetry.includes(backend)),
        },
      },
      issues: [...view.issues, ...routesResult.issues].map(text),
    };
  }

  async function preview(payload) {
    try {
      const draft = normalizePayload(payload, false);
      let rawDoc, attempt;
      try {
        rawDoc = safeJsonParse(await readFile(registryPath, "utf8"), "注册表");
        attempt = await readAttempt(rawDoc);
      } catch {
        return failure(503, "unavailable");
      }
      if (!attempt.registry) return failure(503, "unavailable");
      const redact = createSecretRedactor().redactString;
      const redactText = (value) => typeof value === "string" ? foldAbsolutePaths(redactSecretShapes(redact(value))) : null;
      const builtinPeaksById = new Map((attempt.registry.laneView().rows ?? [])
        .map((row) => [row.id, row.builtinPeak ?? null]));
      const { handle, routesResult } = validateCandidate(rawDoc, draft, attempt.lanesDoc, redactText, builtinPeaksById);
      const computed = await calculate(handle, routesResult);
      return {
        ok: true, preview: computed.preview, issues: [...computed.view.issues, ...routesResult.issues].map(computed.text),
      };
    } catch (error) {
      if (error instanceof PolicyValidation) return invalid(error.detail);
      throw error;
    }
  }

  async function save(payload) {
    let lockPath;
    try {
      const draft = normalizePayload(payload, true);
      lockPath = acquireRegistryWriteLock(registryPath);
      const raw = readFileSync(registryPath);
      if (sha256OfRaw(raw) !== draft.expectedVersion) return failure(409, "conflict");
      const source = raw.toString("utf8");
      let rawDoc;
      try { rawDoc = safeJsonParse(source, "注册表"); } catch { return failure(409, "lossy_source"); }
      if (!raw.equals(Buffer.from(source, "utf8")) || !rewritesLosslessly(source, rawDoc)) {
        return failure(409, "lossy_source");
      }
      const stamp = new Date(now()).toISOString().replace(/:/g, "");
      const checkIgnore = (index) => {
        if (checkSidecarIgnore !== false && !sidecarIgnoreVerdicts(registryPath, stamp, index).ok) {
          throw new SaveConflict("sidecar_not_ignored");
        }
      };
      checkIgnore(0);
      const attempt = await readAttempt(rawDoc);
      if (!attempt.registry) throw new PolicyValidation("registry", "原注册表结构无效");
      const redact = createSecretRedactor().redactString;
      const redactText = (value) => typeof value === "string" ? foldAbsolutePaths(redactSecretShapes(redact(value))) : null;
      const builtinPeaksById = new Map((attempt.registry.laneView().rows ?? [])
        .map((row) => [row.id, row.builtinPeak ?? null]));
      const { mergedDoc } = validateCandidate(rawDoc, draft, attempt.lanesDoc, redactText, builtinPeaksById);
      const backupPath = writeBackupExclusive(registryPath, stamp, raw, {
        onCandidate: (_path, index) => { if (index > 0) checkIgnore(index); },
      });
      atomicReplaceRegistryFileSync(registryPath, JSON.stringify(mergedDoc, null, 2) + "\n", {
        beforeRename: () => {
          let current;
          try { current = readFileSync(registryPath); } catch (error) {
            if (error?.code !== "ENOENT") throw error;
            throw new SaveConflict("conflict");
          }
          if (sha256OfRaw(current) !== draft.expectedVersion) throw new SaveConflict("conflict");
        },
      });
      return { ok: true, backupFile: basename(backupPath), ...(await read({ writable: true })) };
    } catch (error) {
      if (error instanceof PolicyValidation) return invalid(error.detail);
      if (error instanceof SaveConflict) return failure(409, error.message);
      if (error?.code === "ELOCKED") return failure(409, "locked");
      if (error?.code === "ENOENT") return failure(409, "conflict");
      throw error;
    } finally {
      releaseRegistryWriteLock(lockPath);
    }
  }

  return { read, preview, save };
}

class SaveConflict extends Error {}
