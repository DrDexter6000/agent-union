// test/isolation-infra/ownerDashboardV2Policy.test.js
// Dashboard v2 dispatch policy: declarative drafts, real-preview payloads and DOM views.
// Deterministic and dependency-free: no network, browser, runtime or Git.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as policy from "../../src/owner-dashboard/v2/policy.js";
import { getPolicy, previewPolicy, savePolicy } from "../../src/owner-dashboard/v2/api.js";
import { STRINGS } from "../../src/owner-dashboard/v2/i18n.js";
import { ESCALATE_WHEN_VALUES, ROUTE_PURPOSES } from "../../src/registry.js";

class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = text; this.parent = null; }
  get parentNode() { return this.parent; }
}

class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attrs = new Map();
    this.listeners = new Map();
    this.parent = null;
    this.className = "";
    this.ownText = null;
    this.nodeType = 1;
    this.value = "";
  }
  get parentNode() { return this.parent; }
  get textContent() { return this.ownText !== null ? this.ownText : this.children.map((child) => child.textContent).join(""); }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  append(...nodes) {
    for (const node of nodes) {
      assert.ok(node instanceof FakeNode || node instanceof FakeText);
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) { this.children = []; this.ownText = null; this.append(...nodes); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  removeAttribute(name) { this.attrs.delete(name); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  hasAttribute(name) { return this.attrs.has(name); }
  addEventListener(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]); }
  click() { for (const fn of this.listeners.get("click") ?? []) fn({ type: "click", target: this }); }
  contains(node) { for (let at = node; at; at = at.parent) if (at === this) return true; return false; }
  focus() { fakeDocument.activeElement = this; }
  walk(visit) { for (const child of this.children) if (child instanceof FakeNode) { visit(child); child.walk(visit); } }
  querySelectorAll(selector) {
    const attr = /^\[([a-z-]+)\]$/.exec(selector)?.[1];
    assert.ok(attr, `unsupported selector ${selector}`);
    const out = [];
    this.walk((node) => { if (node.attrs.has(attr)) out.push(node); });
    return out;
  }
}

const fakeDocument = {
  activeElement: null,
  createElement: (tag) => new FakeNode(tag),
  createElementNS: (_ns, tag) => new FakeNode(tag),
  createTextNode: (text) => new FakeText(text),
};
globalThis.document = fakeDocument;
globalThis.window = { getSelection: () => null };
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderPolicyView, renderPolicyTopbar, renderPolicyLeaveDialog, renderPolicyCriteriaDialog } = await import("../../src/owner-dashboard/v2/policyview.js");

const PURPOSES = ["worker", "frontend-design", "image", "plan-review", "delivery-review"];
const route = (order, extra = {}) => ({ mode: "first", order, lock: null, escalateRules: [], fallback: null, ...extra });
const lane = (id, extra = {}) => ({
  id, brand: "codex", modelId: `model-${id}`, cost: null, quotaPool: "main", peak: null,
  held: false, dispatchHold: null, hideOnDashboard: false,
  quota: { state: "ok", brief: "80% left", leftPct: 80, reason: null }, ...extra,
});

function bodyFixture() {
  const purposes = Object.fromEntries(PURPOSES.map((purpose) => [purpose, route([["sol"], ["astra"]])]));
  purposes.worker = route([["sol", "astra"], ["extra"]], {
    lock: { lane: "sol", level: "until-tight" },
    escalateRules: [{ lane: "image", when: ["surplus"], note: null, legacy: false }],
  });
  return {
    configured: true, writable: true, version: "a".repeat(64),
    lanes: [lane("sol"), lane("astra"), lane("extra", { held: true, dispatchHold: "custom" }), lane("image")],
    policy: {
      routes: { purposes, notes: ["Be careful"], hasQuota: true },
      lanePolicy: Object.fromEntries(["sol", "astra", "extra", "image"].map((id) => [id, {
        held: id === "extra", dispatchHold: id === "extra" ? "custom" : null, hideOnDashboard: false,
      }])),
    },
    preview: { purposes: Object.fromEntries(PURPOSES.map((purpose) => [purpose, {
      pick: "sol", baseReason: `${purpose} reason`, reason: `${purpose} reason`, lockState: { status: "active" },
    }])) },
    complexCriteria: { worker: ["w1", "w2", "w3"], consult: ["c1", "c2", "c3"] },
    purposesOrder: [...PURPOSES].reverse(), lockLevels: ["until-tight", "until-exhausted"],
    escalateWhenValues: ["surplus", "complex", "note"],
    limits: { escalateNoteMax: 100, routeNotesMax: 5, routeNoteMax: 200, dispatchHoldMax: 200 }, issues: [],
  };
}

const find = (root, pred) => { const out = []; root.walk((node) => { if (pred(node)) out.push(node); }); return out; };
const byClass = (root, name) => find(root, (node) => node.className.split(" ").includes(name));
const byTag = (root, tag) => find(root, (node) => node.tag === tag);
const byFk = (root, key) => find(root, (node) => node.getAttribute("data-fk") === key)[0];
const region = () => { fakeDocument.activeElement = null; return new FakeNode("div"); };

function actionRecorder() {
  const calls = [];
  const names = [
    "toggleMenu", "setLang", "setTheme", "closePolicy", "savePolicy", "selectPurpose", "openAdvanced",
    "togglePolicySection", "moveRegularCell", "removeRegularCell", "addRegularLane", "cycleRegularLock", "addEscalateLane",
    "removeEscalateLane", "toggleEscalateWhen", "setEscalateNote", "openCriteria", "toggleAdvanced",
    "setLaneHeld", "setLaneReason", "setLaneGroupHeld", "setLaneHidden", "setLanePeakEnabled", "setLanePeakField",
    "addLanePeak", "removeLanePeak", "resetPeakDefaults", "setFallback", "addRouteNote",
    "setRouteNote", "removeRouteNote", "setBackendTelemetry", "setQuotaSubscription", "setQuotaRegen", "setQuotaBalanceCny",
    "setQuotaUsdToCny", "resetQuotaDefaults", "continueEditing", "discardPolicy", "saveAndClose", "closeCriteria",
    "reloadPolicy",
  ];
  return { calls, ...Object.fromEntries(names.map((name) => [name, (...args) => calls.push([name, ...args])])) };
}

function viewFixture(over = {}) {
  const body = bodyFixture();
  const draft = policy.createPolicyDraft(body);
  const allOpen = over.sections ?? {
    regular: true,
    escalate: true,
    tidal: over.quotaOpen === true || over.tidalOpen === true,
    prefs: over.advancedOpen === true || over.prefsOpen === true,
    lanes: over.advancedOpen === true || over.lanesOpen === true,
  };
  return {
    body, draft, baseline: policy.clonePolicyDraft(draft), selected: "worker", preview: body.preview,
    errors: [], dirty: false, sections: allOpen, advancedOpen: allOpen.lanes, saving: false, previewing: false, status: null, ...over,
  };
}

// ===== pure drafts =====

test("draft initialization preserves grouped cells, lock, route notes and lane switches", () => {
  const body = bodyFixture();
  const draft = policy.createPolicyDraft(body);
  assert.deepEqual(draft.routes.purposes.worker.order, [["sol", "astra"], ["extra"]]);
  assert.deepEqual(draft.routes.purposes.worker.lock, { lane: "sol", level: "until-tight" });
  assert.deepEqual(draft.routes.notes, ["Be careful"]);
  assert.deepEqual(draft.lanePolicy.extra, { held: true, dispatchHold: "custom", hideOnDashboard: false, peak: null });
  assert.deepEqual(policy.POLICY_PURPOSES, PURPOSES);
  assert.notEqual(draft, policy.clonePolicyDraft(draft));
  assert.deepEqual(draft, policy.clonePolicyDraft(draft));
});

test("an unconfigured purpose stays null in payloads until it is actually edited", () => {
  const body = bodyFixture();
  delete body.policy.routes.purposes.image;
  const draft = policy.createPolicyDraft(body);
  assert.equal(draft.routes.purposes.image.present, false);
  assert.equal(policy.buildPreviewPayload(draft).routes.purposes.image, null);
  assert.ok(!policy.fallbackOptions(draft, "worker").includes("image"));
  const edited = policy.addRegularLane(draft, "image", "extra");
  assert.equal(edited.routes.purposes.image.present, true);
  assert.equal(policy.buildPreviewPayload(edited).routes.purposes.image.mode, "first");
});

test("regular cells move, add and remove without losing groups; changing the first cell clears its old lock", () => {
  let draft = policy.createPolicyDraft(bodyFixture());
  draft = policy.moveRegularCell(draft, "worker", 1, -1);
  assert.deepEqual(draft.routes.purposes.worker.order, [["extra"], ["sol", "astra"]]);
  assert.equal(draft.routes.purposes.worker.lock, null);
  draft = policy.cycleRegularLock(draft, "worker", "extra");
  draft = policy.moveRegularCell(draft, "worker", 0, 1);
  assert.equal(draft.routes.purposes.worker.lock, null);
  draft = policy.addRegularLane(draft, "worker", "image");
  assert.deepEqual(draft.routes.purposes.worker.order.at(-1), ["image"]);
  assert.deepEqual(policy.addRegularLane(draft, "worker", "image"), draft, "no duplicate cell");
  draft = policy.removeRegularCell(draft, "worker", 0);
  assert.deepEqual(draft.routes.purposes.worker.order[0], ["extra"]);
  assert.equal(draft.routes.purposes.worker.lock, null);
});

test("the lock cycles none -> until-tight -> until-exhausted -> none and stays bound to the first-cell lane", () => {
  let draft = policy.createPolicyDraft(bodyFixture());
  draft.routes.purposes.worker.lock = null;
  draft = policy.cycleRegularLock(draft, "worker", "sol");
  assert.deepEqual(draft.routes.purposes.worker.lock, { lane: "sol", level: "until-tight" });
  draft = policy.cycleRegularLock(draft, "worker", "sol");
  assert.deepEqual(draft.routes.purposes.worker.lock, { lane: "sol", level: "until-exhausted" });
  draft = policy.cycleRegularLock(draft, "worker", "sol");
  assert.equal(draft.routes.purposes.worker.lock, null);
  assert.equal(policy.cycleRegularLock(draft, "worker", "extra"), draft, "a non-first lane cannot take the lock");
});

test("new escalation rules start with every condition off; OR and custom-note validation are exact", () => {
  let draft = policy.createPolicyDraft(bodyFixture());
  draft = policy.addEscalateLane(draft, "worker", "astra");
  assert.deepEqual(draft.routes.purposes.worker.escalate.at(-1), { lane: "astra", when: [], note: "" });
  assert.ok(policy.validatePolicyDraft(draft).some((error) => error.purpose === "worker" && error.field === "escalate.when"));
  draft = policy.toggleEscalateWhen(draft, "worker", "astra", "complex", true);
  assert.ok(!policy.validatePolicyDraft(draft).some((error) => error.lane === "astra" && error.field === "escalate.when"));
  draft = policy.toggleEscalateWhen(draft, "worker", "astra", "note", true);
  draft = policy.setEscalateNote(draft, "worker", "astra", "   ");
  assert.ok(policy.validatePolicyDraft(draft).some((error) => error.field === "escalate.note"));
  for (const note of ["x".repeat(101), "bad\u0001note"]) {
    const next = policy.setEscalateNote(draft, "worker", "astra", note);
    assert.ok(policy.validatePolicyDraft(next).some((error) => error.field === "escalate.note"));
  }
  draft = policy.setEscalateNote(draft, "worker", "astra", " independent check ");
  assert.ok(!policy.validatePolicyDraft(draft).some((error) => error.field === "escalate.note"));
});

test("pause switches are independent of empty reasons; group pause keeps each custom reason", () => {
  let draft = policy.createPolicyDraft(bodyFixture());
  draft = policy.setLaneHeld(draft, "sol", true);
  draft = policy.setLaneReason(draft, "sol", "");
  assert.equal(draft.lanePolicy.sol.held, true);
  assert.equal(draft.lanePolicy.sol.dispatchHold, "");
  draft = policy.setLaneReason(draft, "extra", "");
  assert.equal(draft.lanePolicy.extra.held, true, "clearing a reason never resumes a lane");
  draft = policy.setLaneReason(draft, "sol", "mine");
  draft = policy.setLaneGroupHeld(draft, ["sol", "astra", "extra"], false);
  draft = policy.setLaneGroupHeld(draft, ["sol", "astra", "extra"], true);
  assert.equal(draft.lanePolicy.sol.dispatchHold, "mine");
  assert.equal(draft.lanePolicy.extra.dispatchHold, "");
  assert.equal(draft.lanePolicy.astra.dispatchHold, null);
  draft = policy.setLaneHidden(draft, "sol", true);
  assert.equal(draft.lanePolicy.sol.hideOnDashboard, true);
});

test("fallback choices exclude self and every direct or indirect cycle", () => {
  let draft = policy.createPolicyDraft(bodyFixture());
  draft = policy.setFallback(draft, "frontend-design", "worker");
  draft = policy.setFallback(draft, "image", "frontend-design");
  assert.deepEqual(policy.fallbackOptions(draft, "worker"), ["plan-review", "delivery-review"]);
  draft = policy.setFallback(draft, "worker", "image");
  assert.ok(!policy.fallbackOptions(draft, "image").includes("worker"));
  assert.ok(!policy.fallbackOptions(draft, "worker").includes("frontend-design"));
});

test("route notes have bounded count, length and control-character validation", () => {
  let draft = policy.createPolicyDraft(bodyFixture());
  draft = policy.addRouteNote(draft);
  draft = policy.setRouteNote(draft, 1, " second ");
  assert.deepEqual(draft.routes.notes, ["Be careful", " second "]);
  assert.ok(!policy.validatePolicyDraft(draft).some((error) => error.field === "notes"));
  for (const value of ["", "x".repeat(201), "bad\nnote"]) {
    assert.ok(policy.validatePolicyDraft(policy.setRouteNote(draft, 1, value)).some((error) => error.field === "notes"));
  }
  draft = policy.removeRouteNote(draft, 0);
  assert.deepEqual(draft.routes.notes, [" second "]);
});

test("diff summaries name the exact purpose fields, pause count, hidden count and global notes", () => {
  const baseline = policy.createPolicyDraft(bodyFixture());
  let draft = policy.cycleRegularLock(baseline, "worker", "sol");
  draft = policy.moveRegularCell(draft, "worker", 0, 1);
  draft = policy.setLaneHeld(draft, "sol", true);
  draft = policy.setLaneHidden(draft, "astra", true);
  draft = policy.setRouteNote(draft, 0, "changed");
  assert.deepEqual(policy.summarizePolicyDiff(baseline, draft), [
    { purpose: "worker", changes: ["regular", "lock"] },
    { purpose: null, changes: ["held:1", "hidden:1", "notes"] },
  ]);
  assert.deepEqual(policy.summarizePolicyDiff(baseline, baseline), []);
});

test("preview and save payloads are whitelist-only, preserve groups and map empty pause reasons to server defaults", () => {
  let draft = policy.createPolicyDraft(bodyFixture());
  draft = policy.setLaneHeld(draft, "sol", true);
  draft.extra = { agents: { secret: true } };
  const preview = policy.buildPreviewPayload(draft);
  assert.deepEqual(Object.keys(preview), ["routes", "lanePolicy", "privacy"]);
  assert.deepEqual(preview.routes.purposes.worker.order, [["sol", "astra"], "extra"]);
  assert.deepEqual(preview.lanePolicy.sol, { held: true, dispatchHold: null, hideOnDashboard: false });
  assert.deepEqual(preview.routes.purposes.worker.escalate, [{ lane: "image", when: ["surplus"] }]);
  assert.equal(JSON.stringify(preview).includes("secret"), false);
  assert.deepEqual(policy.buildSavePayload(draft, "b".repeat(64)), { expectedVersion: "b".repeat(64), ...preview });
});

// ===== API's one network entry =====

test("policy API wrappers use GET, preview POST and versioned PUT without reflecting server error text", async (t) => {
  const original = globalThis.fetch;
  const calls = [];
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (path, options) => {
    calls.push([path, options]);
    return { ok: true, status: 200, json: async () => ({ configured: false }) };
  };
  assert.deepEqual(await getPolicy(), { ok: true, body: { configured: false } });
  await previewPolicy({ routes: { notes: [] } });
  await savePolicy({ expectedVersion: "a".repeat(64), routes: { notes: [] } });
  assert.deepEqual(calls.map(([path, options]) => [path, options.method]), [
    ["/api/policy", "GET"], ["/api/policy/preview", "POST"], ["/api/policy", "PUT"],
  ]);
  assert.equal(calls[2][1].headers["content-type"], "application/json");
  globalThis.fetch = async () => ({
    ok: false, status: 409, json: async () => ({ error: "conflict", message: "private raw detail" }),
  });
  assert.deepEqual(await savePolicy({ expectedVersion: "a".repeat(64), routes: { notes: [] } }), { ok: false, reason: "conflict" });
  globalThis.fetch = async () => ({
    ok: false, status: 400,
    json: async () => ({ errors: [{ purpose: "worker", field: "order", message: "private raw detail" }] }),
  });
  assert.deepEqual(await previewPolicy({ routes: {} }), {
    ok: false, reason: "validation", errors: [{ purpose: "worker", field: "order" }],
  });
});

// ===== DOM views =====

test("the five-purpose strip uses the required order, laneNameNode and error dots", () => {
  const vm = viewFixture({ errors: [{ purpose: "image", field: "order" }] });
  const root = region();
  renderPolicyView(root, vm, "zh", actionRecorder());
  const tabs = byClass(root, "policy-purpose");
  assert.equal(tabs.length, 5);
  assert.deepEqual(tabs.map((tab) => tab.getAttribute("data-purpose")), PURPOSES);
  assert.equal(byClass(root, "policy-error-dot").length, 1);
  assert.ok(byClass(root, "lane-name").length > 5);
  assert.equal(tabs[0].getAttribute("aria-pressed"), "true");
});

test("the first regular row has one 14x14 stroke-2 SVG lock with three states and accessible names", () => {
  const actions = actionRecorder();
  const root = region();
  renderPolicyView(root, viewFixture(), "en", actions);
  const lock = byClass(root, "policy-lock")[0];
  assert.equal(lock.getAttribute("aria-pressed"), "true");
  assert.equal(lock.getAttribute("aria-label"), STRINGS.en["policy.lock.tight"]);
  const svg = byTag(lock, "svg")[0];
  assert.equal(svg.getAttribute("viewBox"), "0 0 14 14");
  assert.ok(byTag(svg, "path").every((path) => path.getAttribute("stroke-width") === "2"));
  lock.click();
  assert.deepEqual(actions.calls.at(-1), ["cycleRegularLock", "worker", "sol"]);
  const vm = viewFixture();
  vm.draft = policy.cycleRegularLock(vm.draft, "worker", "sol");
  renderPolicyView(root, vm, "en", actions);
  assert.equal(byClass(root, "policy-lock")[0].getAttribute("aria-label"), STRINGS.en["policy.lock.exhausted"]);
  vm.draft = policy.cycleRegularLock(vm.draft, "worker", "sol");
  renderPolicyView(root, vm, "en", actions);
  assert.equal(byClass(root, "policy-lock")[0].getAttribute("aria-pressed"), "false");
});

test("escalation conditions, note input and the native criteria dialog are wired", () => {
  const actions = actionRecorder();
  const vm = viewFixture();
  vm.draft = policy.addEscalateLane(vm.draft, "worker", "astra");
  const root = region();
  renderPolicyView(root, vm, "zh", actions);
  const checks = byClass(root, "policy-when");
  assert.ok(checks.length >= 6);
  const complex = checks.find((node) => node.getAttribute("data-lane") === "astra" && node.getAttribute("data-when") === "complex");
  for (const fn of complex.listeners.get("change")) fn({ target: { checked: true } });
  assert.deepEqual(actions.calls.at(-1), ["toggleEscalateWhen", "worker", "astra", "complex", true]);
  const scale = find(root, (node) => node.getAttribute("data-fk") === "criteria:worker:astra")[0];
  scale.click();
  assert.deepEqual(actions.calls.at(-1), ["openCriteria", "worker", "astra"]);
  const dialog = region();
  renderPolicyCriteriaDialog(dialog, { criteria: { purpose: "worker", lane: "astra" }, body: vm.body }, "zh", actions);
  assert.equal(dialog.children[0].tag, "dialog");
  assert.match(dialog.textContent, /w1/);
  assert.match(dialog.textContent, /w2/);
  assert.match(dialog.textContent, /w3/);
});

test("LAN read-only mode shows the banner, hides save and disables every declared write control", () => {
  const body = { ...bodyFixture(), writable: false };
  const vm = viewFixture({ body, draft: policy.createPolicyDraft(body), advancedOpen: true });
  const top = region();
  renderPolicyTopbar(top, vm, "zh", actionRecorder(), "dark", false);
  assert.equal(byClass(top, "policy-save").length, 0);
  const root = region();
  renderPolicyView(root, vm, "zh", actionRecorder());
  assert.equal(byClass(root, "policy-readonly").length, 1);
  const writes = find(root, (node) => node.getAttribute("data-write") === "true");
  assert.ok(writes.length > 10);
  for (const node of writes) assert.ok(node.hasAttribute("disabled"), node.getAttribute("data-fk") ?? node.tag);
});

test("unsaved return confirmation lists concrete changes and defaults focus to Continue editing", () => {
  const vm = viewFixture({ dirty: true, confirmBack: true });
  vm.draft = policy.cycleRegularLock(vm.draft, "worker", "sol");
  vm.draft = policy.setLaneHeld(vm.draft, "sol", true);
  const root = region();
  renderPolicyLeaveDialog(root, vm, "zh", actionRecorder());
  const dialog = byTag(root, "dialog")[0];
  assert.ok(dialog.hasAttribute("open"));
  assert.match(dialog.textContent, /写代码/);
  assert.match(dialog.textContent, /锁定/);
  assert.match(dialog.textContent, /暂停：1 条车道/);
  const safe = byClass(root, "policy-continue")[0];
  assert.ok(safe.hasAttribute("autofocus"));
  assert.equal(byClass(root, "policy-discard").length, 1);
  assert.equal(byClass(root, "policy-save-return").length, 1);
});

test("all policy controls are native buttons or inputs with unique focus keys and no tabindex; both languages render", () => {
  for (const lang of ["en", "zh"]) {
    const roots = [region(), region(), region()];
    const vm = viewFixture({ advancedOpen: true, confirmBack: true, criteria: { purpose: "worker", lane: "image" } });
    renderPolicyTopbar(roots[0], vm, lang, actionRecorder(), lang === "en" ? "dark" : "light", true);
    renderPolicyView(roots[1], vm, lang, actionRecorder());
    renderPolicyLeaveDialog(roots[2], vm, lang, actionRecorder());
    for (const root of roots) {
      for (const button of byTag(root, "button")) {
        assert.equal(button.getAttribute("type"), "button");
        assert.ok(button.getAttribute("data-fk"));
      }
      const keys = byTag(root, "button").map((button) => button.getAttribute("data-fk"));
      assert.equal(new Set(keys).size, keys.length);
      assert.equal(find(root, (node) => node.hasAttribute("tabindex")).length, 0);
      for (const node of find(root, (item) => item.listeners.has("click"))) assert.equal(node.tag, "button");
    }
  }
});

test("policy CSS keeps the 28px lock controls, five fixed columns, zero radius and token-only colors", () => {
  const css = readFileSync(new URL("../../src/owner-dashboard/v2/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.policy-lock\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;/s);
  assert.match(css, /\.policy-purposes\s*\{[^}]*grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(css, /\.policy-regular-row\s*\{[^}]*grid-template-columns:\s*26px\s+minmax\(0,\s*1fr\)\s+112px/s);
  assert.match(css, /html\[data-policy="open"\] #app > \.listcol\s*\{[^}]*grid-column:\s*1;[^}]*border-right:\s*0;/s);
  assert.match(css, /\.policy-back,\s*\.policy-save\s*\{[^}]*height:\s*32px;/s);
});

test("regression: private agents outside policy.lanePolicy are kept out of lanePolicy payloads and advanced switches", () => {
  const body = bodyFixture();
  body.lanes.push(lane("private-lane"));
  const draft = policy.createPolicyDraft(body);
  assert.equal(Object.hasOwn(draft.lanePolicy, "private-lane"), false);
  const payload = policy.buildPreviewPayload(draft);
  assert.equal(Object.hasOwn(payload.lanePolicy, "private-lane"), false);
  const root = region();
  renderPolicyView(root, viewFixture({ body, draft, baseline: policy.clonePolicyDraft(draft), advancedOpen: true }), "zh", actionRecorder());
  assert.equal(byFk(root, "held:private-lane"), undefined);
  assert.ok(byFk(root, "held:sol"));
});

test("regression: 409 conflict reload button invokes actions.reloadPolicy, peak object renders badge, and long cost text condenses to multiplier", () => {
  const actions = actionRecorder();
  const body = bodyFixture();
  body.lanes = body.lanes.map((item) => item.id === "sol"
    ? { ...item, peak: { state: "peak", until: "2026-12-31T10:00:00Z", untilLocal: "18:00" } }
    : item.id === "image"
      ? { ...item, cost: "codex 订阅额度（高耗加码档，API 价为 sol 的 4 倍）。API 价每百万 token 输入 $8" }
      : item.id === "astra"
        ? { ...item, cost: "codex 订阅额度，触顶后到点恢复；API 价每百万 token 输入 $2" }
        : item);
  const draft = policy.addEscalateLane(policy.createPolicyDraft(body), "worker", "astra");
  const root = region();
  renderPolicyView(root, viewFixture({ body, draft, baseline: policy.clonePolicyDraft(draft), status: { kind: "conflict", reason: "conflict" } }), "zh", actions);
  const reload = byFk(root, "policy:reload");
  assert.ok(reload);
  reload.click();
  assert.deepEqual(actions.calls.at(-1), ["reloadPolicy"]);
  assert.match(byClass(root, "policy-quota")[0].textContent, /高峰/);
  const costs = byClass(root, "policy-cost");
  assert.equal(costs.length, 1);
  assert.equal(costs[0].textContent, "4×");
  assert.match(costs[0].getAttribute("title"), /API 价为 sol 的 4 倍/);
});

test("regression: text inputs keep focus keys, ignore IME composing input until compositionend, and previewing flag avoids redundant redraws", () => {
  const actions = actionRecorder();
  const vm = viewFixture({ advancedOpen: true });
  vm.draft = policy.toggleEscalateWhen(vm.draft, "worker", "image", "note", true);
  const root = region();
  assert.equal(renderPolicyView(root, vm, "zh", actions), true);
  assert.equal(renderPolicyView(root, { ...vm, previewing: true }, "zh", actions), false, "previewing toggle does not tear down inputs");
  const noteInput = byFk(root, "note:worker:image");
  assert.ok(noteInput);
  assert.ok(byFk(root, "hold:sol"));
  assert.ok(byFk(root, "route-note:0"));
  for (const fn of noteInput.listeners.get("compositionstart") ?? []) fn({});
  assert.equal(renderPolicyView(root, { ...vm, preview: { purposes: {} } }, "zh", actions), false, "preview arrival during IME composition does not tear down inputs");
  for (const fn of noteInput.listeners.get("input") ?? []) fn({ isComposing: true, target: { value: "fa" } });
  assert.equal(actions.calls.length, 0, "IME composing input waits for compositionend");
  for (const fn of noteInput.listeners.get("compositionend") ?? []) fn({ target: { value: "发版终审" } });
  assert.deepEqual(actions.calls.at(-1), ["setEscalateNote", "worker", "image", "发版终审"]);
  assert.equal(renderPolicyView(root, { ...vm, preview: { purposes: {} } }, "zh", actions), true, "redraw resumes after compositionend");
  const criteria = region();
  renderPolicyCriteriaDialog(criteria, { criteria: { purpose: "worker", lane: "image" }, body: vm.body }, "zh", actions);
  assert.equal(byTag(criteria, "dialog")[0].getAttribute("closedby"), "any");
  const leave = region();
  renderPolicyLeaveDialog(leave, { ...vm, dirty: true, confirmBack: true, saving: true }, "zh", actions);
  assert.equal(byTag(leave, "dialog")[0].getAttribute("closedby"), "closerequest");
  assert.ok(byClass(leave, "policy-save-return")[0].hasAttribute("disabled"));
});

test("audit regressions: diff-only save payload, grouped second-lane lock, saving disables write controls, issues banner, EN colon, and SSOT parity", () => {
  assert.deepEqual([...policy.POLICY_PURPOSES].sort(), [...ROUTE_PURPOSES].sort());
  assert.deepEqual(policy.ESCALATE_CONDITIONS, ESCALATE_WHEN_VALUES);

  // 1. Diff-only save omits untouched routes, notes, and lanePolicy fields.
  const baseline = policy.createPolicyDraft(bodyFixture());
  const hiddenOnly = policy.setLaneHidden(baseline, "sol", true);
  assert.deepEqual(policy.buildSavePayload(hiddenOnly, "c".repeat(64), baseline), {
    expectedVersion: "c".repeat(64),
    lanePolicy: { sol: { hideOnDashboard: true } },
  });

  // 2. Empty lanes table keeps unconfigured purposes valid; broken configured empty order fails instead of fabricating a lane.
  const emptyBody = { ...bodyFixture(), lanes: [], policy: { routes: { purposes: { worker: route([]) }, notes: [] }, lanePolicy: {} } };
  const brokenDraft = policy.createPolicyDraft(emptyBody);
  assert.deepEqual(brokenDraft.routes.purposes.worker.order, []);
  assert.deepEqual(brokenDraft.routes.purposes.image.order, []);
  const errs = policy.validatePolicyDraft(brokenDraft);
  assert.deepEqual(errs, [{ purpose: "worker", field: "order" }]);

  // 3. Grouped first cell with lock on second lane reflects that lane and cycles it without overwriting to cell[0].
  const actions = actionRecorder();
  const body = bodyFixture();
  body.policy.routes.purposes.worker.lock = { lane: "astra", level: "until-exhausted" };
  body.issues = ["route fallback warning"];
  const vm = viewFixture({ body, draft: policy.createPolicyDraft(body), baseline: policy.createPolicyDraft(body), saving: false });
  const root = region();
  renderPolicyView(root, vm, "en", actions);
  const lock = byClass(root, "policy-lock")[0];
  assert.equal(lock.getAttribute("aria-label"), STRINGS.en["policy.lock.exhausted"]);
  lock.click();
  assert.deepEqual(actions.calls.at(-1), ["cycleRegularLock", "worker", "astra"]);
  assert.equal(byClass(root, "policy-issues").length, 1);
  assert.match(byClass(root, "policy-issues")[0].textContent, /route fallback warning/);

  // 4. Write controls disable while saving === true; EN leave dialog uses ASCII colon.
  const savingRoot = region();
  renderPolicyView(savingRoot, { ...vm, saving: true, advancedOpen: true }, "en", actions);
  for (const node of find(savingRoot, (item) => item.getAttribute("data-write") === "true")) {
    assert.ok(node.hasAttribute("disabled"), `saving disables ${node.getAttribute("data-fk") ?? node.tag}`);
  }
  const leaveEn = region();
  renderPolicyLeaveDialog(leaveEn, { ...vm, draft: policy.cycleRegularLock(vm.draft, "worker", "astra"), dirty: true, confirmBack: true }, "en", actions);
  assert.match(leaveEn.textContent, /Coding \(worker\): Lock changed/);
  assert.equal(leaveEn.textContent.includes("："), false);
});

test("all five policy sections (01 regular, 02 escalate, 03 tidal, 04 prefs, 05 lanes) default collapsed and toggle exclusively", () => {
  const actions = actionRecorder();
  const root = region();
  const collapsed = viewFixture({ sections: policy.emptyPolicySections() });
  renderPolicyView(root, collapsed, "zh", actions);
  const toggles = byClass(root, "policy-acc-toggle");
  assert.equal(toggles.length, 5);
  assert.deepEqual(toggles.map((btn) => btn.getAttribute("data-fk")), [
    "section:regular", "section:escalate", "section:tidal", "section:prefs", "section:lanes",
  ]);
  for (const btn of toggles) assert.equal(btn.getAttribute("aria-expanded"), "false");
  assert.equal(byClass(root, "policy-acc-body").length, 0);
  toggles[0].click();
  toggles[2].click();
  assert.deepEqual(actions.calls, [["togglePolicySection", "regular"], ["togglePolicySection", "tidal"]]);

  // Exclusive accordion state: opening another section collapses the previously open one; clicking the open one closes all.
  let sec = policy.emptyPolicySections();
  sec = policy.togglePolicySectionState(sec, "regular");
  assert.deepEqual(sec, { regular: true, escalate: false, tidal: false, prefs: false, lanes: false });
  sec = policy.togglePolicySectionState(sec, "tidal");
  assert.deepEqual(sec, { regular: false, escalate: false, tidal: true, prefs: false, lanes: false });
  sec = policy.togglePolicySectionState(sec, "tidal");
  assert.deepEqual(sec, { regular: false, escalate: false, tidal: false, prefs: false, lanes: false });
});

test("quota rules draft editing, subscription coefficients, validation, diff-only save payload, highlighted reset and section 04 rendering", () => {
  const baseline = policy.createPolicyDraft(bodyFixture());
  assert.equal(policy.isQuotaDefault(baseline), true);

  let draft = policy.setQuotaSubscription(baseline, "surplusRatio", "1.3");
  draft = policy.setQuotaSubscription(draft, "shortLowPct", "25");
  draft = policy.setQuotaRegen(draft, "tightAtPct", "35");
  draft = policy.setQuotaBalanceCny(draft, "12");
  draft = policy.setQuotaUsdToCny(draft, "7.2");
  assert.equal(policy.isQuotaDefault(draft), false);
  assert.deepEqual(policy.validatePolicyDraft(draft), []);
  assert.deepEqual(policy.summarizePolicyDiff(baseline, draft), [{ purpose: null, changes: ["quota"] }]);
  assert.deepEqual(policy.buildSavePayload(draft, "d".repeat(64), baseline), {
    expectedVersion: "d".repeat(64),
    routes: {
      quota: {
        subscription: { surplusRatio: 1.3, tightRatio: 0.8, longLowPct: 5, shortLowPct: 25 },
        regen: { tightAtPct: 35, clearAtPct: 60, surplusClearAtPct: 60, surplusAbovePct: 80 },
        balanceStopBelow: { CNY: 12 },
        usdToCny: 7.2,
      },
    },
  });

  // Inverted or non-positive values fail validation.
  assert.ok(policy.validatePolicyDraft(policy.setQuotaSubscription(draft, "tightRatio", "1.5")).some((e) => e.field === "quota"));
  assert.ok(policy.validatePolicyDraft(policy.setQuotaSubscription(draft, "surplusRatio", "0")).some((e) => e.field === "quota"));
  assert.ok(policy.validatePolicyDraft(policy.setQuotaRegen(draft, "tightAtPct", "70")).some((e) => e.field === "quota"));
  assert.ok(policy.validatePolicyDraft(policy.setQuotaRegen(draft, "surplusClearAtPct", "85")).some((e) => e.field === "quota"));
  assert.ok(policy.validatePolicyDraft(policy.setQuotaBalanceCny(draft, "0")).some((e) => e.field === "quota"));
  assert.ok(policy.validatePolicyDraft(policy.setQuotaUsdToCny(draft, "")).some((e) => e.field === "quota"));

  // Reset restores defaults cleanly.
  const restored = policy.resetQuotaDefaults(draft);
  assert.equal(policy.isQuotaDefault(restored), true);
  assert.deepEqual(policy.summarizePolicyDiff(baseline, restored), []);

  // Section 04 renders all 10 inputs + reset button; reset is neutral & disabled at defaults, highlighted when customized.
  const actions = actionRecorder();
  const rootDefault = region();
  renderPolicyView(rootDefault, viewFixture({ draft: baseline, baseline, quotaOpen: true }), "zh", actions);
  const fks = find(rootDefault, (node) => (node.getAttribute("data-fk") ?? "").startsWith("quota:")).map((n) => n.getAttribute("data-fk"));
  assert.deepEqual(fks, [
    "quota:sub:surplusRatio", "quota:sub:tightRatio", "quota:sub:longLowPct", "quota:sub:shortLowPct",
    "quota:regen:tightAtPct", "quota:regen:clearAtPct", "quota:regen:surplusClearAtPct", "quota:regen:surplusAbovePct",
    "quota:balance:CNY", "quota:usdToCny", "quota:reset",
  ]);
  const resetDefault = byFk(rootDefault, "quota:reset");
  assert.ok(resetDefault.hasAttribute("disabled"), "reset disabled when already at defaults");
  assert.equal(resetDefault.className.includes("policy-quota-reset-active"), false, "reset stays neutral at defaults");

  const rootCustom = region();
  renderPolicyView(rootCustom, viewFixture({ draft, baseline, quotaOpen: true }), "zh", actions);
  const resetCustom = byFk(rootCustom, "quota:reset");
  assert.equal(resetCustom.hasAttribute("disabled"), false, "reset enabled when non-default");
  assert.ok(resetCustom.className.includes("policy-quota-reset-active"), "reset highlights when non-default");
  assert.match(byFk(rootCustom, "section:tidal").textContent, /已自定义/);
});

test("peak-hour schedule draft editing, validation, reset highlight, and section 03 rendering", () => {
  const defaultPeaks = {
    sol: { days: "weekdays", tz: "UTC+8", hours: ["14:00-18:00"], effect: "非高峰半价" },
  };
  const body = {
    ...bodyFixture(),
    defaultPeaks,
    policy: {
      ...bodyFixture().policy,
      lanePolicy: {
        ...bodyFixture().policy.lanePolicy,
        sol: { ...bodyFixture().policy.lanePolicy.sol, peak: defaultPeaks.sol },
      },
    },
  };
  const baseline = policy.createPolicyDraft(body);
  assert.equal(policy.isPeaksDefault(baseline, defaultPeaks), true);

  let draft = policy.setLanePeakField(baseline, "sol", "days", "daily");
  draft = policy.setLanePeakField(draft, "sol", "tz", "UTC-5");
  draft = policy.setLanePeakField(draft, "sol", "hoursText", "09:00-12:00, 14:00-18:00");
  draft = policy.addLanePeak(draft, "astra", defaultPeaks);
  assert.equal(policy.isPeaksDefault(draft, defaultPeaks), false);
  assert.deepEqual(policy.validatePolicyDraft(draft), []);
  assert.deepEqual(policy.summarizePolicyDiff(baseline, draft), [{ purpose: null, changes: ["peak:2"] }]);
  const savePayload = policy.buildSavePayload(draft, "f".repeat(64), baseline);
  assert.deepEqual(savePayload.lanePolicy.sol.peak, {
    days: "daily", tz: "UTC-5", hours: ["09:00-12:00", "14:00-18:00"], effect: "非高峰半价",
  });
  assert.deepEqual(savePayload.lanePolicy.astra.peak, {
    days: "weekdays", tz: "UTC+8", hours: ["14:00-18:00"], effect: "自定义高峰",
  });

  // Invalid hours fail validation.
  const bad = policy.setLanePeakField(draft, "sol", "hoursText", "18:00-14:00");
  assert.ok(policy.validatePolicyDraft(bad).some((e) => e.field === "peak" && e.lane === "sol"));

  // Reset restores defaults cleanly.
  const restored = policy.resetPeakDefaults(draft, defaultPeaks);
  assert.equal(policy.isPeaksDefault(restored, defaultPeaks), true);

  const actions = actionRecorder();
  const root = region();
  renderPolicyView(root, viewFixture({ body, draft, baseline, tidalOpen: true }), "zh", actions);
  assert.ok(byFk(root, "peak:on:sol"));
  assert.ok(byFk(root, "peak:hours:sol"));
  assert.ok(byFk(root, "peak:remove:astra"));
  const peakReset = byFk(root, "peak:reset");
  assert.equal(peakReset.hasAttribute("disabled"), false);
  assert.ok(peakReset.className.includes("policy-quota-reset-active"));
  peakReset.click();
  assert.deepEqual(actions.calls.at(-1), ["resetPeakDefaults"]);
});

test("runtime telemetry opt-in draft, diff payload, and section 04 rendering with unambiguous copy", () => {
  const body = {
    ...bodyFixture(),
    telemetryBackends: ["claude-code", "codex", "kimi-web", "antigravity-cli"],
    policy: {
      ...bodyFixture().policy,
      privacy: { allowTelemetry: [] },
    },
  };
  const baseline = policy.createPolicyDraft(body);
  assert.deepEqual(baseline.privacy, { allowTelemetry: [] });

  const optedIn = policy.setBackendTelemetry(baseline, "codex", true, body.telemetryBackends);
  assert.deepEqual(optedIn.privacy, { allowTelemetry: ["codex"] });
  assert.deepEqual(policy.summarizePolicyDiff(baseline, optedIn), [{ purpose: null, changes: ["privacy"] }]);
  assert.deepEqual(policy.buildSavePayload(optedIn, "e".repeat(64), baseline), {
    expectedVersion: "e".repeat(64),
    privacy: { allowTelemetry: ["codex"] },
  });

  const actions = actionRecorder();
  const root = region();
  renderPolicyView(root, viewFixture({ body, draft: optedIn, baseline, prefsOpen: true }), "zh", actions);
  assert.match(root.textContent, /屏蔽原厂客户端遥测/);
  assert.match(root.textContent, /Agent Union 自身不做任何遥测/);
  assert.match(root.textContent, /已屏蔽/);
  const switches = find(root, (node) => (node.getAttribute("data-fk") ?? "").startsWith("telemetry:"));
  assert.deepEqual(
    switches.map((node) => [node.getAttribute("data-fk"), node.getAttribute("aria-pressed")]),
    [
      ["telemetry:claude-code", "false"],
      ["telemetry:codex", "true"],
      ["telemetry:kimi-web", "false"],
      ["telemetry:antigravity-cli", "false"],
    ],
  );
  switches[0].click();
  switches[1].click();
  assert.deepEqual(actions.calls, [
    ["setBackendTelemetry", "claude-code", true],
    ["setBackendTelemetry", "codex", false],
  ]);
});
