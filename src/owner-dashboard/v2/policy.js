// src/owner-dashboard/v2/policy.js
// Declarative dispatch-policy drafts. This module edits data only; every recommendation
// comes from the server's policy preview endpoint.

export const POLICY_PURPOSES = Object.freeze(["worker", "frontend-design", "image", "plan-review", "delivery-review"]);
export const POLICY_SECTIONS = Object.freeze(["regular", "escalate", "tidal", "prefs", "lanes"]);
export const ESCALATE_CONDITIONS = Object.freeze(["surplus", "complex", "note"]);
export const PEAK_DAYS = Object.freeze(["weekdays", "daily"]);
export const PEAK_TIMEZONES = Object.freeze(["UTC+8", "UTC", "UTC-5", "UTC-8", "UTC+9", "UTC+1"]);
export const DEFAULT_PEAK_TZ = "UTC+8";
export const DEFAULT_PEAK_EFFECT = "自定义高峰";

export function emptyPolicySections() {
  return { regular: false, escalate: false, tidal: false, prefs: false, lanes: false };
}

export function togglePolicySectionState(current, key) {
  const next = emptyPolicySections();
  if (POLICY_SECTIONS.includes(key) && current?.[key] !== true) next[key] = true;
  return next;
}
export const SUBSCRIPTION_QUOTA_FIELDS = Object.freeze(["surplusRatio", "tightRatio", "longLowPct", "shortLowPct"]);
export const REGEN_QUOTA_FIELDS = Object.freeze(["tightAtPct", "clearAtPct", "surplusClearAtPct", "surplusAbovePct"]);
export const DEFAULT_POLICY_QUOTA = Object.freeze({
  subscription: Object.freeze({ surplusRatio: 1.2, tightRatio: 0.8, longLowPct: 5, shortLowPct: 20 }),
  regen: Object.freeze({ tightAtPct: 40, clearAtPct: 60, surplusClearAtPct: 60, surplusAbovePct: 80 }),
  balanceStopBelow: Object.freeze({ CNY: 10 }),
  usdToCny: 6.8,
});

const CONTROL_RE = /[\p{Cc}\u2028\u2029]/u;
const asObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
const asText = (value) => typeof value === "string" ? value : null;

export function parsePeakHoursText(text) {
  if (typeof text !== "string") return null;
  const parts = text.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
  if (parts.length < 1 || parts.length > 4) return null;
  let prevEnd = -1;
  for (const seg of parts) {
    const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(seg);
    if (m === null) return null;
    const start = Number(m[1]) * 60 + Number(m[2]);
    const end = Number(m[3]) * 60 + Number(m[4]);
    if (start >= end || start < prevEnd) return null;
    prevEnd = end;
  }
  return parts;
}

function peakDraftOf(rawPeak, defaultPeak) {
  const src = rawPeak && typeof rawPeak === "object" ? rawPeak : null;
  const def = defaultPeak && typeof defaultPeak === "object" ? defaultPeak : null;
  if (src !== null) {
    return {
      enabled: true,
      days: PEAK_DAYS.includes(src.days) ? src.days : "weekdays",
      tz: PEAK_TIMEZONES.includes(src.tz) ? src.tz : DEFAULT_PEAK_TZ,
      hoursText: Array.isArray(src.hours) ? src.hours.join(", ") : "",
      effect: typeof src.effect === "string" && src.effect.trim() !== "" ? src.effect : DEFAULT_PEAK_EFFECT,
    };
  }
  if (def !== null) {
    return {
      enabled: false,
      days: PEAK_DAYS.includes(def.days) ? def.days : "weekdays",
      tz: PEAK_TIMEZONES.includes(def.tz) ? def.tz : DEFAULT_PEAK_TZ,
      hoursText: Array.isArray(def.hours) ? def.hours.join(", ") : "",
      effect: typeof def.effect === "string" && def.effect.trim() !== "" ? def.effect : DEFAULT_PEAK_EFFECT,
    };
  }
  return null;
}

function peakValueOf(peakDraft) {
  if (!peakDraft || peakDraft.enabled !== true) return null;
  const hours = parsePeakHoursText(peakDraft.hoursText);
  if (hours === null || !PEAK_DAYS.includes(peakDraft.days) || !PEAK_TIMEZONES.includes(peakDraft.tz)) return null;
  const effect = typeof peakDraft.effect === "string" && peakDraft.effect.trim() !== ""
    ? peakDraft.effect.trim()
    : DEFAULT_PEAK_EFFECT;
  return {
    days: peakDraft.days,
    tz: peakDraft.tz,
    hours,
    effect,
  };
}

function samePeakValue(left, right) {
  if (left === null && right === null) return true;
  if (left === null || right === null) return false;
  return left.days === right.days
    && (left.tz ?? DEFAULT_PEAK_TZ) === (right.tz ?? DEFAULT_PEAK_TZ)
    && left.effect === right.effect
    && JSON.stringify(left.hours) === JSON.stringify(right.hours);
}
const numStr = (value, fallback) => String(typeof value === "number" && Number.isFinite(value) ? value : fallback);
const parseDecimal = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value !== "string") return NaN;
  const trimmed = value.trim();
  return trimmed === "" ? NaN : Number(trimmed);
};

function quotaDefaultsOf(rawDefaults) {
  const src = asObject(rawDefaults);
  const sub = asObject(src.subscription);
  const regen = asObject(src.regen);
  const stop = asObject(src.balanceStopBelow);
  return {
    subscription: Object.fromEntries(SUBSCRIPTION_QUOTA_FIELDS.map((key) => [
      key,
      typeof sub[key] === "number" && Number.isFinite(sub[key]) ? sub[key] : DEFAULT_POLICY_QUOTA.subscription[key],
    ])),
    regen: Object.fromEntries(REGEN_QUOTA_FIELDS.map((key) => [
      key,
      typeof regen[key] === "number" && Number.isFinite(regen[key]) ? regen[key] : DEFAULT_POLICY_QUOTA.regen[key],
    ])),
    balanceStopBelow: {
      CNY: typeof stop.CNY === "number" && Number.isFinite(stop.CNY) ? stop.CNY : DEFAULT_POLICY_QUOTA.balanceStopBelow.CNY,
    },
    usdToCny: typeof src.usdToCny === "number" && Number.isFinite(src.usdToCny) ? src.usdToCny : DEFAULT_POLICY_QUOTA.usdToCny,
  };
}

function quotaOf(rawQuota, rawDefaults) {
  const defaults = quotaDefaultsOf(rawDefaults);
  const src = asObject(rawQuota);
  const sub = asObject(src.subscription);
  const regen = asObject(src.regen);
  const stop = asObject(src.balanceStopBelow);
  return {
    subscription: Object.fromEntries(SUBSCRIPTION_QUOTA_FIELDS.map((key) => [key, numStr(sub[key], defaults.subscription[key])])),
    regen: Object.fromEntries(REGEN_QUOTA_FIELDS.map((key) => [key, numStr(regen[key], defaults.regen[key])])),
    balanceStopBelow: { CNY: numStr(stop.CNY, defaults.balanceStopBelow.CNY) },
    usdToCny: numStr(src.usdToCny, defaults.usdToCny),
  };
}

export function clonePolicyDraft(draft) {
  return JSON.parse(JSON.stringify(draft));
}

function routeOf(entry, present) {
  const source = asObject(entry);
  const order = Array.isArray(source.order)
    ? source.order.map((cell) => Array.isArray(cell) ? cell.filter((id) => typeof id === "string") : [cell]).filter((cell) => cell.length > 0 && cell.every((id) => typeof id === "string"))
    : [];
  const escalateSource = Array.isArray(source.escalateRules) ? source.escalateRules : Array.isArray(source.escalate) ? source.escalate : [];
  const lock = source.lock !== null && typeof source.lock === "object"
    && typeof source.lock.lane === "string" && ["until-tight", "until-exhausted"].includes(source.lock.level)
    ? { lane: source.lock.lane, level: source.lock.level }
    : null;
  return {
    present,
    mode: source.mode === "rotate" ? "rotate" : "first",
    order,
    lock,
    escalate: escalateSource.filter((rule) => rule !== null && typeof rule === "object" && typeof rule.lane === "string").map((rule) => ({
      lane: rule.lane,
      when: Array.isArray(rule.when) ? rule.when.filter((condition) => ESCALATE_CONDITIONS.includes(condition)) : [],
      note: typeof rule.note === "string" ? rule.note : "",
    })),
    fallback: typeof source.fallback === "string" ? source.fallback : null,
  };
}

export function createPolicyDraft(body) {
  const source = asObject(body);
  const lanes = Array.isArray(source.lanes) ? source.lanes.filter((lane) => lane !== null && typeof lane === "object" && typeof lane.id === "string") : [];
  const laneIds = lanes.map((lane) => lane.id);
  const policyObj = asObject(source.policy);
  const routes = asObject(policyObj.routes);
  const purposes = asObject(routes.purposes);
  const hasLanePolicy = Object.hasOwn(policyObj, "lanePolicy")
    && policyObj.lanePolicy !== null && typeof policyObj.lanePolicy === "object" && !Array.isArray(policyObj.lanePolicy);
  const lanePolicySource = hasLanePolicy ? policyObj.lanePolicy : {};
  const laneById = Object.fromEntries(lanes.map((lane) => [lane.id, lane]));
  const policyLaneIds = hasLanePolicy ? Object.keys(lanePolicySource) : laneIds;
  const telemetryBackends = Array.isArray(source.telemetryBackends)
    ? source.telemetryBackends.filter((backend) => typeof backend === "string")
    : [];
  const rawAllowTelemetry = Array.isArray(policyObj.privacy?.allowTelemetry)
    ? policyObj.privacy.allowTelemetry.filter((backend) => typeof backend === "string")
    : [];
  const defaultPeaks = asObject(source.defaultPeaks);
  return {
    routes: {
      purposes: Object.fromEntries(POLICY_PURPOSES.map((purpose) => [purpose, routeOf(purposes[purpose], Object.hasOwn(purposes, purpose))])),
      notes: Array.isArray(routes.notes) ? routes.notes.filter((note) => typeof note === "string") : [],
      quota: quotaOf(routes.quota, source.quotaDefaults),
    },
    lanePolicy: Object.fromEntries(policyLaneIds.map((id) => {
      const lane = laneById[id] ?? {};
      const prior = asObject(lanePolicySource[id]);
      return [id, {
        held: prior.held === true || lane.held === true,
        dispatchHold: typeof prior.dispatchHold === "string" ? prior.dispatchHold : asText(lane.dispatchHold),
        hideOnDashboard: prior.hideOnDashboard === true || lane.hideOnDashboard === true,
        peak: peakDraftOf(prior.peak, defaultPeaks[id]),
      }];
    })),
    privacy: {
      allowTelemetry: telemetryBackends.length > 0
        ? telemetryBackends.filter((backend) => rawAllowTelemetry.includes(backend))
        : [...new Set(rawAllowTelemetry)],
    },
  };
}

function edit(draft, purpose, change) {
  const next = clonePolicyDraft(draft);
  next.routes.purposes[purpose].present = true;
  change(next.routes.purposes[purpose]);
  return next;
}

function repairLock(route) {
  const first = route.order[0] ?? [];
  if (route.lock !== null && !first.includes(route.lock.lane)) route.lock = null;
}

export function moveRegularCell(draft, purpose, index, delta) {
  return edit(draft, purpose, (route) => {
    const target = index + delta;
    if (!Number.isInteger(index) || !Number.isInteger(delta) || index < 0 || target < 0 || index >= route.order.length || target >= route.order.length) return;
    const [cell] = route.order.splice(index, 1);
    route.order.splice(target, 0, cell);
    repairLock(route);
  });
}

export function removeRegularCell(draft, purpose, index) {
  return edit(draft, purpose, (route) => {
    if (!Number.isInteger(index) || index < 0 || index >= route.order.length) return;
    route.order.splice(index, 1);
    repairLock(route);
  });
}

export function addRegularLane(draft, purpose, lane) {
  return edit(draft, purpose, (route) => {
    if (typeof lane !== "string" || lane === "" || route.order.some((cell) => cell.includes(lane))) return;
    route.order.push([lane]);
  });
}

export function cycleRegularLock(draft, purpose, lane) {
  const first = draft.routes.purposes[purpose]?.order[0] ?? [];
  if (!first.includes(lane)) return draft;
  return edit(draft, purpose, (route) => {
    if (route.lock === null || route.lock.lane !== lane) route.lock = { lane, level: "until-tight" };
    else if (route.lock.level === "until-tight") route.lock = { lane, level: "until-exhausted" };
    else route.lock = null;
  });
}

export function addEscalateLane(draft, purpose, lane) {
  return edit(draft, purpose, (route) => {
    if (typeof lane !== "string" || lane === "" || route.escalate.some((rule) => rule.lane === lane)) return;
    route.escalate.push({ lane, when: [], note: "" });
  });
}

export function removeEscalateLane(draft, purpose, lane) {
  return edit(draft, purpose, (route) => {
    route.escalate = route.escalate.filter((rule) => rule.lane !== lane);
  });
}

function editEscalate(draft, purpose, lane, change) {
  return edit(draft, purpose, (route) => {
    const rule = route.escalate.find((item) => item.lane === lane);
    if (rule !== undefined) change(rule);
  });
}

export function toggleEscalateWhen(draft, purpose, lane, condition, enabled) {
  return editEscalate(draft, purpose, lane, (rule) => {
    if (!ESCALATE_CONDITIONS.includes(condition)) return;
    const when = new Set(rule.when);
    if (enabled === true) when.add(condition);
    else when.delete(condition);
    rule.when = ESCALATE_CONDITIONS.filter((item) => when.has(item));
  });
}

export function setEscalateNote(draft, purpose, lane, note) {
  return editEscalate(draft, purpose, lane, (rule) => { rule.note = typeof note === "string" ? note : ""; });
}

function editLane(draft, lane, change) {
  if (!Object.hasOwn(draft.lanePolicy, lane)) return draft;
  const next = clonePolicyDraft(draft);
  change(next.lanePolicy[lane]);
  return next;
}

export function setLaneHeld(draft, lane, held) {
  return editLane(draft, lane, (entry) => { entry.held = held === true; });
}

export function setLaneReason(draft, lane, reason) {
  return editLane(draft, lane, (entry) => { entry.dispatchHold = typeof reason === "string" ? reason : ""; });
}

export function setLaneGroupHeld(draft, lanes, held) {
  const next = clonePolicyDraft(draft);
  for (const lane of lanes) if (Object.hasOwn(next.lanePolicy, lane)) next.lanePolicy[lane].held = held === true;
  return next;
}

export function setLaneHidden(draft, lane, hidden) {
  return editLane(draft, lane, (entry) => { entry.hideOnDashboard = hidden === true; });
}

export function setLanePeakEnabled(draft, lane, enabled, defaultPeaks = null) {
  return editLane(draft, lane, (entry) => {
    const def = asObject(defaultPeaks)[lane] ?? null;
    if (entry.peak === null || entry.peak === undefined) {
      if (enabled !== true) return;
      entry.peak = peakDraftOf(def ?? { days: "weekdays", tz: DEFAULT_PEAK_TZ, hours: ["14:00-18:00"], effect: DEFAULT_PEAK_EFFECT }, def);
      return;
    }
    entry.peak = { ...entry.peak, enabled: enabled === true };
  });
}

export function setLanePeakField(draft, lane, field, value) {
  if (!["days", "tz", "hoursText"].includes(field)) return draft;
  return editLane(draft, lane, (entry) => {
    if (!entry.peak) return;
    entry.peak = { ...entry.peak, [field]: typeof value === "string" ? value : "" };
  });
}

export function addLanePeak(draft, lane, defaultPeaks = null) {
  return editLane(draft, lane, (entry) => {
    if (entry.peak !== null && entry.peak !== undefined) {
      entry.peak = { ...entry.peak, enabled: true };
      return;
    }
    const def = asObject(defaultPeaks)[lane] ?? null;
    entry.peak = peakDraftOf(def ?? { days: "weekdays", tz: DEFAULT_PEAK_TZ, hours: ["14:00-18:00"], effect: DEFAULT_PEAK_EFFECT }, def);
  });
}

export function removeLanePeak(draft, lane, defaultPeaks = null) {
  return editLane(draft, lane, (entry) => {
    const def = asObject(defaultPeaks)[lane] ?? null;
    if (def !== null) entry.peak = peakDraftOf(null, def);
    else entry.peak = null;
  });
}

export function resetPeakDefaults(draft, defaultPeaks = null) {
  const defs = asObject(defaultPeaks);
  const next = clonePolicyDraft(draft);
  for (const [id, entry] of Object.entries(next.lanePolicy)) {
    const def = defs[id] ?? null;
    entry.peak = peakDraftOf(def, def);
  }
  return next;
}

export function isPeaksDefault(draft, defaultPeaks = null) {
  const defs = asObject(defaultPeaks);
  for (const [id, entry] of Object.entries(asObject(draft?.lanePolicy))) {
    const current = entry.peak?.enabled === true
      ? (peakValueOf(entry.peak) ?? { invalid: entry.peak.hoursText })
      : null;
    const base = defs[id] ? peakValueOf(peakDraftOf(defs[id], defs[id])) : null;
    if (current?.invalid !== undefined || !samePeakValue(current, base)) return false;
  }
  return true;
}

export function setBackendTelemetry(draft, backend, allowed, supportedBackends = null) {
  if (typeof backend !== "string" || backend === "") return draft;
  const next = clonePolicyDraft(draft);
  const current = new Set(Array.isArray(next.privacy?.allowTelemetry) ? next.privacy.allowTelemetry : []);
  if (allowed === true) current.add(backend);
  else current.delete(backend);
  const ordered = Array.isArray(supportedBackends) && supportedBackends.length > 0
    ? supportedBackends.filter((item) => current.has(item))
    : [...current];
  next.privacy = { allowTelemetry: ordered };
  return next;
}

export function setFallback(draft, purpose, fallback) {
  return edit(draft, purpose, (route) => { route.fallback = typeof fallback === "string" && fallback !== "" ? fallback : null; });
}

export function fallbackOptions(draft, purpose) {
  return POLICY_PURPOSES.filter((candidate) => {
    if (candidate === purpose || draft.routes.purposes[candidate]?.present !== true) return false;
    const seen = new Set([purpose]);
    let at = candidate;
    while (at !== null) {
      if (seen.has(at)) return false;
      seen.add(at);
      at = draft.routes.purposes[at]?.fallback ?? null;
    }
    return true;
  });
}

export function addRouteNote(draft) {
  const next = clonePolicyDraft(draft);
  if (next.routes.notes.length < 5) next.routes.notes.push("");
  return next;
}

export function setRouteNote(draft, index, note) {
  const next = clonePolicyDraft(draft);
  if (Number.isInteger(index) && index >= 0 && index < next.routes.notes.length) next.routes.notes[index] = typeof note === "string" ? note : "";
  return next;
}

export function removeRouteNote(draft, index) {
  const next = clonePolicyDraft(draft);
  if (Number.isInteger(index) && index >= 0 && index < next.routes.notes.length) next.routes.notes.splice(index, 1);
  return next;
}

export function setQuotaSubscription(draft, field, value) {
  if (!SUBSCRIPTION_QUOTA_FIELDS.includes(field)) return draft;
  const next = clonePolicyDraft(draft);
  next.routes.quota ??= quotaOf(null, null);
  next.routes.quota.subscription ??= quotaOf(null, null).subscription;
  next.routes.quota.subscription[field] = typeof value === "string" ? value : String(value ?? "");
  return next;
}

export function setQuotaRegen(draft, field, value) {
  if (!REGEN_QUOTA_FIELDS.includes(field)) return draft;
  const next = clonePolicyDraft(draft);
  next.routes.quota ??= quotaOf(null, null);
  next.routes.quota.regen[field] = typeof value === "string" ? value : String(value ?? "");
  return next;
}

export function setQuotaBalanceCny(draft, value) {
  const next = clonePolicyDraft(draft);
  next.routes.quota ??= quotaOf(null, null);
  next.routes.quota.balanceStopBelow.CNY = typeof value === "string" ? value : String(value ?? "");
  return next;
}

export function setQuotaUsdToCny(draft, value) {
  const next = clonePolicyDraft(draft);
  next.routes.quota ??= quotaOf(null, null);
  next.routes.quota.usdToCny = typeof value === "string" ? value : String(value ?? "");
  return next;
}

export function resetQuotaDefaults(draft, defaults = DEFAULT_POLICY_QUOTA) {
  const next = clonePolicyDraft(draft);
  next.routes.quota = quotaOf(null, defaults);
  return next;
}

function quotaPayload(quota) {
  const src = asObject(quota);
  const sub = asObject(src.subscription);
  const regen = asObject(src.regen);
  const stop = asObject(src.balanceStopBelow);
  return {
    subscription: Object.fromEntries(SUBSCRIPTION_QUOTA_FIELDS.map((key) => [key, parseDecimal(sub[key])])),
    regen: Object.fromEntries(REGEN_QUOTA_FIELDS.map((key) => [key, parseDecimal(regen[key])])),
    balanceStopBelow: { CNY: parseDecimal(stop.CNY) },
    usdToCny: parseDecimal(src.usdToCny),
  };
}

export function isQuotaDefault(draft, defaults = DEFAULT_POLICY_QUOTA) {
  const current = quotaPayload(draft?.routes?.quota);
  const base = quotaDefaultsOf(defaults);
  return SUBSCRIPTION_QUOTA_FIELDS.every((key) => current.subscription[key] === base.subscription[key])
    && REGEN_QUOTA_FIELDS.every((key) => current.regen[key] === base.regen[key])
    && current.balanceStopBelow.CNY === base.balanceStopBelow.CNY
    && current.usdToCny === base.usdToCny;
}

function quotaInvalid(quota) {
  const q = quotaPayload(quota);
  if (!Number.isFinite(q.subscription.surplusRatio) || q.subscription.surplusRatio <= 0) return true;
  if (!Number.isFinite(q.subscription.tightRatio) || q.subscription.tightRatio <= 0) return true;
  if (q.subscription.tightRatio > q.subscription.surplusRatio) return true;
  for (const key of ["longLowPct", "shortLowPct"]) {
    const v = q.subscription[key];
    if (!Number.isFinite(v) || v < 0 || v > 100) return true;
  }
  for (const key of REGEN_QUOTA_FIELDS) {
    const v = q.regen[key];
    if (!Number.isFinite(v) || v < 0 || v > 100) return true;
  }
  if (q.regen.tightAtPct > q.regen.clearAtPct || q.regen.surplusClearAtPct > q.regen.surplusAbovePct) return true;
  if (!Number.isFinite(q.balanceStopBelow.CNY) || q.balanceStopBelow.CNY <= 0) return true;
  if (!Number.isFinite(q.usdToCny) || q.usdToCny <= 0) return true;
  return false;
}

function textProblem(value, max) {
  return typeof value !== "string" || CONTROL_RE.test(value) || value.trim().length < 1 || value.trim().length > max;
}

export function validatePolicyDraft(draft) {
  const errors = [];
  for (const purpose of POLICY_PURPOSES) {
    const route = draft.routes.purposes[purpose];
    if (route.present !== true) continue;
    if (route.order.length === 0 || route.order.some((cell) => cell.length === 0)) errors.push({ purpose, field: "order" });
    const flat = route.order.flat();
    if (new Set(flat).size !== flat.length) errors.push({ purpose, field: "order" });
    if (route.lock !== null && !(route.order[0] ?? []).includes(route.lock.lane)) errors.push({ purpose, field: "lock" });
    const escalationLanes = new Set();
    for (const rule of route.escalate) {
      if (escalationLanes.has(rule.lane)) errors.push({ purpose, field: "escalate", lane: rule.lane });
      escalationLanes.add(rule.lane);
      if (rule.when.length === 0) errors.push({ purpose, field: "escalate.when", lane: rule.lane });
      if (rule.when.includes("note") && textProblem(rule.note, 100)) errors.push({ purpose, field: "escalate.note", lane: rule.lane });
    }
    if (route.fallback !== null && !fallbackOptions(draft, purpose).includes(route.fallback)) errors.push({ purpose, field: "fallback" });
  }
  if (draft.routes.notes.length > 5) errors.push({ purpose: null, field: "notes" });
  draft.routes.notes.forEach((note, index) => {
    if (textProblem(note, 200)) errors.push({ purpose: null, field: "notes", index });
  });
  for (const [lane, entry] of Object.entries(draft.lanePolicy)) {
    if (entry.dispatchHold !== null && (typeof entry.dispatchHold !== "string" || CONTROL_RE.test(entry.dispatchHold) || entry.dispatchHold.trim().length > 200)) {
      errors.push({ purpose: null, field: "dispatchHold", lane });
    }
    if (entry.peak?.enabled === true && peakValueOf(entry.peak) === null) {
      errors.push({ purpose: null, field: "peak", lane });
    }
  }
  if (draft.routes.quota !== undefined && quotaInvalid(draft.routes.quota)) {
    errors.push({ purpose: null, field: "quota" });
  }
  return errors;
}

export function summarizePolicyDiff(baseline, draft) {
  const out = [];
  for (const purpose of POLICY_PURPOSES) {
    const before = baseline.routes.purposes[purpose];
    const after = draft.routes.purposes[purpose];
    const fields = [
      ["regular", { present: before.present, mode: before.mode, order: before.order }, { present: after.present, mode: after.mode, order: after.order }],
      ["lock", before.lock, after.lock],
      ["escalate", before.escalate, after.escalate],
      ["fallback", before.fallback, after.fallback],
    ];
    const changes = fields.filter(([, left, right]) => JSON.stringify(left) !== JSON.stringify(right)).map(([name]) => name);
    if (changes.length > 0) out.push({ purpose, changes });
  }
  const changes = [];
  for (const [field, label] of [["held", "held"], ["hideOnDashboard", "hidden"], ["peak", "peak"]]) {
    const count = Object.keys(draft.lanePolicy).filter((lane) => {
      if (field === "held") return baseline.lanePolicy[lane]?.held !== draft.lanePolicy[lane].held || baseline.lanePolicy[lane]?.dispatchHold !== draft.lanePolicy[lane].dispatchHold;
      if (field === "peak") return !samePeakValue(peakValueOf(baseline.lanePolicy[lane]?.peak), peakValueOf(draft.lanePolicy[lane]?.peak));
      return baseline.lanePolicy[lane]?.hideOnDashboard !== draft.lanePolicy[lane].hideOnDashboard;
    }).length;
    if (count > 0) changes.push(`${label}:${count}`);
  }
  if (JSON.stringify(baseline.routes.notes) !== JSON.stringify(draft.routes.notes)) changes.push("notes");
  if (JSON.stringify(quotaPayload(baseline.routes.quota)) !== JSON.stringify(quotaPayload(draft.routes.quota))) changes.push("quota");
  const beforeTelemetry = Array.isArray(baseline.privacy?.allowTelemetry) ? baseline.privacy.allowTelemetry : [];
  const afterTelemetry = Array.isArray(draft.privacy?.allowTelemetry) ? draft.privacy.allowTelemetry : [];
  if (JSON.stringify(beforeTelemetry) !== JSON.stringify(afterTelemetry)) changes.push("privacy");
  if (changes.length > 0) out.push({ purpose: null, changes });
  return out;
}

function routePayload(route) {
  if (route.present !== true) return null;
  return {
    mode: route.mode,
    order: route.order.map((cell) => cell.length === 1 ? cell[0] : [...cell]),
    lock: route.lock === null ? null : { lane: route.lock.lane, level: route.lock.level },
    escalate: route.escalate.map((rule) => ({
      lane: rule.lane,
      when: [...rule.when],
      ...(rule.when.includes("note") ? { note: rule.note.trim() } : {}),
    })),
    fallback: route.fallback,
  };
}

function lanePolicyPayload(entry) {
  const out = {
    held: entry.held === true,
    dispatchHold: entry.held === true ? (typeof entry.dispatchHold === "string" && entry.dispatchHold.trim() !== "" ? entry.dispatchHold.trim() : null) : null,
    hideOnDashboard: entry.hideOnDashboard === true,
  };
  if (entry.peak !== undefined && entry.peak !== null) {
    const peak = peakValueOf(entry.peak);
    if (entry.peak.enabled !== true || peak !== null) out.peak = peak;
  }
  return out;
}

export function buildPreviewPayload(draft) {
  const routes = {
    purposes: Object.fromEntries(POLICY_PURPOSES.map((purpose) => [purpose, routePayload(draft.routes.purposes[purpose])])),
    notes: draft.routes.notes.map((note) => note.trim()),
  };
  if (draft.routes.quota !== undefined && !quotaInvalid(draft.routes.quota)) {
    routes.quota = quotaPayload(draft.routes.quota);
  }
  return {
    routes,
    lanePolicy: Object.fromEntries(Object.entries(draft.lanePolicy).map(([lane, entry]) => [lane, lanePolicyPayload(entry)])),
    privacy: {
      allowTelemetry: Array.isArray(draft.privacy?.allowTelemetry) ? [...draft.privacy.allowTelemetry] : [],
    },
  };
}

export function buildSavePayload(draft, expectedVersion, baseline = null) {
  if (baseline === null || baseline === undefined) return { expectedVersion, ...buildPreviewPayload(draft) };
  const payload = { expectedVersion };
  const changedPurposes = {};
  for (const purpose of POLICY_PURPOSES) {
    const before = routePayload(baseline.routes.purposes[purpose]);
    const after = routePayload(draft.routes.purposes[purpose]);
    if (JSON.stringify(before) !== JSON.stringify(after)) changedPurposes[purpose] = after;
  }
  const beforeNotes = baseline.routes.notes.map((note) => note.trim());
  const afterNotes = draft.routes.notes.map((note) => note.trim());
  const notesChanged = JSON.stringify(beforeNotes) !== JSON.stringify(afterNotes);
  const beforeQuota = quotaPayload(baseline.routes.quota);
  const afterQuota = quotaPayload(draft.routes.quota);
  const quotaChanged = draft.routes.quota !== undefined && !quotaInvalid(draft.routes.quota)
    && JSON.stringify(beforeQuota) !== JSON.stringify(afterQuota);
  if (Object.keys(changedPurposes).length > 0 || notesChanged || quotaChanged) {
    payload.routes = {};
    if (Object.keys(changedPurposes).length > 0) payload.routes.purposes = changedPurposes;
    if (notesChanged) payload.routes.notes = afterNotes;
    if (quotaChanged) payload.routes.quota = afterQuota;
  }
  const changedLanes = {};
  for (const [lane, entry] of Object.entries(draft.lanePolicy)) {
    const before = baseline.lanePolicy[lane] ? lanePolicyPayload(baseline.lanePolicy[lane]) : null;
    const after = lanePolicyPayload(entry);
    if (before === null) {
      changedLanes[lane] = after;
      continue;
    }
    const patch = {};
    if (before.held !== after.held || before.dispatchHold !== after.dispatchHold) {
      patch.held = after.held;
      patch.dispatchHold = after.dispatchHold;
    }
    if (before.hideOnDashboard !== after.hideOnDashboard) patch.hideOnDashboard = after.hideOnDashboard;
    const beforePeak = peakValueOf(baseline.lanePolicy[lane]?.peak);
    const afterPeak = peakValueOf(entry.peak);
    if (!samePeakValue(beforePeak, afterPeak)) patch.peak = afterPeak;
    if (Object.keys(patch).length > 0) changedLanes[lane] = patch;
  }
  if (Object.keys(changedLanes).length > 0) payload.lanePolicy = changedLanes;
  const beforeTelemetry = Array.isArray(baseline.privacy?.allowTelemetry) ? baseline.privacy.allowTelemetry : [];
  const afterTelemetry = Array.isArray(draft.privacy?.allowTelemetry) ? draft.privacy.allowTelemetry : [];
  if (JSON.stringify(beforeTelemetry) !== JSON.stringify(afterTelemetry)) {
    payload.privacy = { allowTelemetry: [...afterTelemetry] };
  }
  return payload;
}

export function policyDraftsEqual(left, right) {
  return JSON.stringify(buildPreviewPayload(left)) === JSON.stringify(buildPreviewPayload(right));
}
