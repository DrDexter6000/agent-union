// src/owner-dashboard/v2/policy.js
// Declarative dispatch-policy drafts. This module edits data only; every recommendation
// comes from the server's policy preview endpoint.

export const POLICY_PURPOSES = Object.freeze(["worker", "frontend-design", "image", "plan-review", "delivery-review"]);
export const ESCALATE_CONDITIONS = Object.freeze(["surplus", "complex", "note"]);

const CONTROL_RE = /[\p{Cc}\u2028\u2029]/u;
const asObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
const asText = (value) => typeof value === "string" ? value : null;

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
  return {
    routes: {
      purposes: Object.fromEntries(POLICY_PURPOSES.map((purpose) => [purpose, routeOf(purposes[purpose], Object.hasOwn(purposes, purpose))])),
      notes: Array.isArray(routes.notes) ? routes.notes.filter((note) => typeof note === "string") : [],
    },
    lanePolicy: Object.fromEntries(policyLaneIds.map((id) => {
      const lane = laneById[id] ?? {};
      const prior = asObject(lanePolicySource[id]);
      return [id, {
        held: prior.held === true || lane.held === true,
        dispatchHold: typeof prior.dispatchHold === "string" ? prior.dispatchHold : asText(lane.dispatchHold),
        hideOnDashboard: prior.hideOnDashboard === true || lane.hideOnDashboard === true,
      }];
    })),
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
  for (const [field, label] of [["held", "held"], ["hideOnDashboard", "hidden"]]) {
    const count = Object.keys(draft.lanePolicy).filter((lane) => {
      if (field === "held") return baseline.lanePolicy[lane]?.held !== draft.lanePolicy[lane].held || baseline.lanePolicy[lane]?.dispatchHold !== draft.lanePolicy[lane].dispatchHold;
      return baseline.lanePolicy[lane]?.hideOnDashboard !== draft.lanePolicy[lane].hideOnDashboard;
    }).length;
    if (count > 0) changes.push(`${label}:${count}`);
  }
  if (JSON.stringify(baseline.routes.notes) !== JSON.stringify(draft.routes.notes)) changes.push("notes");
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
  return {
    held: entry.held === true,
    dispatchHold: entry.held === true ? (typeof entry.dispatchHold === "string" && entry.dispatchHold.trim() !== "" ? entry.dispatchHold.trim() : null) : null,
    hideOnDashboard: entry.hideOnDashboard === true,
  };
}

export function buildPreviewPayload(draft) {
  return {
    routes: {
      purposes: Object.fromEntries(POLICY_PURPOSES.map((purpose) => [purpose, routePayload(draft.routes.purposes[purpose])])),
      notes: draft.routes.notes.map((note) => note.trim()),
    },
    lanePolicy: Object.fromEntries(Object.entries(draft.lanePolicy).map(([lane, entry]) => [lane, lanePolicyPayload(entry)])),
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
  if (Object.keys(changedPurposes).length > 0 || notesChanged) {
    payload.routes = {};
    if (Object.keys(changedPurposes).length > 0) payload.routes.purposes = changedPurposes;
    if (notesChanged) payload.routes.notes = afterNotes;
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
    if (Object.keys(patch).length > 0) changedLanes[lane] = patch;
  }
  if (Object.keys(changedLanes).length > 0) payload.lanePolicy = changedLanes;
  return payload;
}

export function policyDraftsEqual(left, right) {
  return JSON.stringify(buildPreviewPayload(left)) === JSON.stringify(buildPreviewPayload(right));
}
