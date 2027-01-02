// src/owner-dashboard/v2/policyview.js
// DOM views for dispatch policy. Recommendations are server results; policy.js owns drafts.

import { h, mount, brandMarkNode, laneNameNode, overflowMenuNode, chevron } from "./views.js";
import { t } from "./i18n.js";
import {
  ESCALATE_CONDITIONS, PEAK_DAYS, PEAK_TIMEZONES, POLICY_PURPOSES, fallbackOptions, isPeaksDefault, isQuotaDefault,
  summarizePolicyDiff,
} from "./policy.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const laneMap = (body) => Object.fromEntries((body?.lanes ?? []).map((lane) => [lane.id, lane]));
const brandsOf = (body) => Object.fromEntries((body?.lanes ?? []).map((lane) => [lane.id, lane.brand]).filter(([, brand]) => typeof brand === "string"));
const writableOf = (vm) => vm.body?.writable === true;
const editableOf = (vm) => writableOf(vm) && vm.saving !== true;
const write = (vm, fk) => ({ "data-write": "true", "data-fk": fk, disabled: !editableOf(vm) });
const purposeName = (lang, purpose, short = false) => t(lang, `policy.purpose.${purpose}${short ? ".short" : ""}`);
let imeComposing = false;

function policyTopRow(vm, lang, actions, menuOpen, dirty, update) {
  const hasUpdate = update?.status === "update_available" && typeof update.latestVersion === "string" && /^\d+\.\d+\.\d+$/.test(update.latestVersion);
  return h("div", { class: "top policy-top" },
    h("button", {
      type: "button", class: "btn policy-back", "data-fk": "policy:back", text: t(lang, "policy.back"),
      on: { click: () => actions.closePolicy() },
    }),
    h("span", { class: "policy-title", text: t(lang, "policy.title") }),
    h("span", { class: "policy-top-space" }),
    writableOf(vm) ? h("button", {
      type: "button", class: dirty ? "btn policy-save policy-save-dirty" : "btn policy-save",
      ...write(vm, "policy:save"), disabled: !dirty || vm.saving === true,
      on: { click: () => actions.savePolicy() }, text: t(lang, vm.saving === true ? "policy.saving" : dirty ? "policy.saveDirty" : "policy.save"),
    }) : null,
    h("button", {
      type: "button", class: hasUpdate ? "icon-btn menu-btn has-update" : "icon-btn menu-btn",
      "aria-label": hasUpdate ? t(lang, "upd.menuAvailable", { name: `v${update.latestVersion}` }) : t(lang, "top.menu"),
      "aria-expanded": menuOpen ? "true" : "false",
      "data-fk": "menu", on: { click: () => actions.toggleMenu(!menuOpen) }, text: "⋯",
    }));
}

export function renderPolicyTopbar(root, vm, lang, actions, theme = "dark", menuOpen = false, update = null) {
  const dirty = vm.dirty === true;
  const open = menuOpen === true;
  const updateKey = update
    ? [update.currentVersion, update.status, update.latestVersion, open ? update.busy : null, open ? update.canCheck : null, open ? update.copy : null]
    : null;
  return mount(root, JSON.stringify(["policy-top", lang, open, open ? theme : null, dirty, writableOf(vm), vm.saving === true, vm.status, updateKey]), () => [
    policyTopRow(vm, lang, actions, open, dirty, update),
    open ? overflowMenuNode(lang, actions, theme, { showPolicy: false, extraClass: "policy-menu", update }) : null,
  ]);
}

function lockGlyph(level) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "policy-lock-svg");
  svg.setAttribute("viewBox", "0 0 14 14");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", level === null ? "M4 6V4a3 3 0 0 1 5.6-1.5M3 6h8v6H3z" : "M4 6V4a3 3 0 0 1 6 0v2M3 6h8v6H3z");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  svg.append(path);
  return svg;
}

function lockButton(vm, purpose, lane, lang, actions) {
  const lock = vm.draft.routes.purposes[purpose].lock;
  const level = lock?.lane === lane ? lock.level : null;
  const key = level === "until-tight" ? "policy.lock.tight" : level === "until-exhausted" ? "policy.lock.exhausted" : "policy.lock.none";
  return h("button", {
    type: "button", class: `policy-lock policy-lock-${level ?? "none"}`, ...write(vm, `lock:${purpose}`),
    "aria-pressed": level === null ? "false" : "true", "aria-label": t(lang, key), title: t(lang, key),
    on: { click: () => actions.cycleRegularLock(purpose, lane) },
  }, lockGlyph(level));
}

function laneQuota(lane, lang) {
  if (lane === undefined) return null;
  const pieces = [];
  if (typeof lane.quota?.leftPct === "number") pieces.push(`${Math.floor(lane.quota.leftPct + 1e-9)}%`);
  else if (typeof lane.quota?.brief === "string") pieces.push(lane.quota.brief);
  if (lane.held === true) pieces.push(t(lang, "policy.held"));
  if (lane.peak?.state === "peak") pieces.push(t(lang, "policy.peak"));
  return pieces.length === 0 ? null : h("span", { class: "policy-quota", text: pieces.join(" · ") });
}

function costBadge(cost) {
  if (typeof cost !== "string") return null;
  const trimmed = cost.trim();
  if (trimmed === "") return null;
  const mult = /(?<![A-Za-z0-9])(\d+(?:\.\d+)?)\s*(?:倍|×|x(?![A-Za-z]))/i.exec(trimmed);
  if (mult !== null) return `${mult[1]}×`;
  return trimmed.length <= 12 ? trimmed : null;
}

function textInputHandlers(onCommit) {
  return {
    compositionstart: () => { imeComposing = true; },
    input: (event) => {
      if (event.isComposing === true || imeComposing) return;
      onCommit(event.target.value);
    },
    compositionend: (event) => {
      imeComposing = false;
      onCommit(event.target.value);
    },
  };
}

function laneCell(ids, lanes, brands, lang) {
  return h("span", { class: "policy-lane-cell" }, ids.map((id) => h("span", { class: "policy-lane-meta" },
    laneNameNode(id, brands), laneQuota(lanes[id], lang))));
}

function regularStatus(vm, purpose, lang) {
  const route = vm.draft.routes.purposes[purpose];
  const lockState = vm.preview?.purposes?.[purpose]?.lockState?.status ?? "";
  if (route.lock !== null && lockState.startsWith("yielded")) return t(lang, "policy.regular.yielded");
  if (route.lock?.level === "until-tight") return t(lang, "policy.regular.tight");
  if (route.lock?.level === "until-exhausted") return t(lang, "policy.regular.exhausted");
  return t(lang, "policy.regular.default");
}

function fieldError(vm, purpose, field, lane = null, index = null) {
  return (vm.errors ?? []).find((error) => error.purpose === purpose && error.field === field
    && (lane === null || error.lane === undefined || error.lane === lane)
    && (index === null || error.index === undefined || error.index === index));
}

function errorText(lang, field) {
  const key = {
    order: "policy.error.order", lock: "policy.error.lock", escalate: "policy.error.escalate",
    "escalate.when": "policy.error.when", "escalate.note": "policy.error.note", fallback: "policy.error.fallback",
    notes: "policy.error.notes", dispatchHold: "policy.error.hold", quota: "policy.error.quota",
    peak: "policy.error.peak", privacy: "policy.error.privacy", mode: "policy.error.order",
  }[field] ?? "policy.error.generic";
  return t(lang, key);
}

/** 自绘按钮下拉框（全看板统一无原生 <select>，彻底规避各端浏览器原生小三角错位）。 */
function policyDropdown({
  vm, ddKey, fk, label, disabled, options, selectedValue, renderLabel, onSelect, full = false, actions,
}) {
  const open = !disabled && vm.dd === ddKey;
  const activeOption = options.find((opt) => opt.value === selectedValue) ?? options[0] ?? null;
  const walk = (event) => {
    const key = event.key;
    if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
    const menu = event.currentTarget;
    if (typeof menu?.querySelectorAll !== "function") return;
    const items = [...menu.querySelectorAll("button")].filter((btn) => !btn.disabled);
    if (items.length === 0) return;
    const idx = items.indexOf(event.target);
    const next = key === "Home"
      ? 0
      : key === "End"
        ? items.length - 1
        : idx < 0
          ? 0
          : (idx + (key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    event.preventDefault();
    items[next]?.focus?.();
  };
  return h("div", { class: full ? "policy-dd policy-dd-full" : "policy-dd", "data-open": open ? "true" : null },
    h("button", {
      type: "button",
      class: "policy-dd-trigger",
      ...write(vm, fk),
      disabled: disabled === true,
      "aria-haspopup": "listbox",
      "aria-expanded": open ? "true" : "false",
      "aria-label": label,
      on: { click: () => actions.togglePolicyDd?.(ddKey) },
    },
      h("span", { class: "policy-dd-val" }, activeOption === null ? h("span", { class: "policy-dd-empty", text: "—" }) : renderLabel(activeOption)),
      chevron(open)),
    open ? h("div", { class: "policy-dd-menu", role: "listbox", "aria-label": label, on: { keydown: walk } },
      options.map((opt) => h("button", {
        type: "button",
        class: "policy-dd-opt",
        role: "option",
        "aria-selected": activeOption !== null && opt.value === activeOption.value ? "true" : "false",
        "data-fk": `${fk}:opt:${opt.value === "" ? "none" : opt.value}`,
        on: { click: () => onSelect(opt.value) },
      }, renderLabel(opt)))) : null);
}

function sectionOpen(vm, key) {
  if (vm.sections && Object.hasOwn(vm.sections, key)) return vm.sections[key] === true;
  if (key === "lanes" && vm.advancedOpen === true) return true;
  if (key === "prefs" && vm.advancedOpen === true) return true;
  return false;
}

function policyAccordion({ key, number, title, subtitle, open, hasError = false, onToggle, body }) {
  return h("section", { class: open ? "policy-acc policy-acc-open" : "policy-acc", "data-section": key },
    h("button", {
      type: "button", class: "policy-acc-toggle", "data-fk": `section:${key}`,
      "aria-expanded": open ? "true" : "false",
      on: { click: onToggle },
    },
      h("span", { class: "policy-acc-head" },
        h("span", { class: "policy-acc-title-row" },
          h("em", { class: "policy-acc-no", text: number }),
          h("span", { class: "policy-acc-title", text: title }),
          hasError ? h("span", { class: "policy-acc-err-dot", "aria-hidden": "true" }) : null),
        subtitle ? h("span", { class: "policy-acc-sub", title: subtitle, text: subtitle }) : null),
      chevron(open)),
    open ? h("div", { class: "policy-acc-body", "data-k": `policy:sec:${key}` }, body()) : null);
}

function regularPool(vm, purpose, lang, actions, lanes, brands) {
  const route = vm.draft.routes.purposes[purpose];
  const open = sectionOpen(vm, "regular");
  const statusText = regularStatus(vm, purpose, lang);
  const hasError = (vm.errors ?? []).some((e) => e.purpose === purpose && (e.field === "order" || e.field === "lock"));
  return policyAccordion({
    key: "regular",
    number: "01",
    title: t(lang, "policy.regular.title"),
    subtitle: statusText,
    open,
    hasError,
    onToggle: () => (actions.togglePolicySection ? actions.togglePolicySection("regular") : null),
    body: () => {
      const used = new Set(route.order.flat());
      const available = vm.body.lanes.map((lane) => lane.id).filter((id) => !used.has(id));
      const pickKey = `regular:${purpose}`;
      const picked = available.includes(vm.picks?.[pickKey]) ? vm.picks[pickKey] : (available[0] ?? null);
      const picker = policyDropdown({
        vm,
        ddKey: pickKey,
        fk: `regular:select:${purpose}`,
        label: t(lang, "policy.addRegular"),
        disabled: !editableOf(vm) || available.length === 0,
        options: available.map((id) => ({ value: id })),
        selectedValue: picked,
        renderLabel: (opt) => laneNameNode(opt.value, brands),
        onSelect: (value) => actions.pickPolicyOption?.(pickKey, value),
        actions,
      });
      return [
        h("div", { class: "policy-regular-list" }, route.order.map((cell, index) => {
          const lockTarget = index === 0 && route.lock !== null && cell.includes(route.lock.lane) ? route.lock.lane : cell[0];
          return h("div", { class: "policy-regular-row" },
            h("span", { class: "policy-index", text: String(index + 1).padStart(2, "0") }),
            laneCell(cell, lanes, brands, lang),
            h("span", { class: "policy-row-actions" },
              index === 0 ? lockButton(vm, purpose, lockTarget, lang, actions) : null,
              h("button", {
                type: "button", class: "policy-square", ...write(vm, `up:${purpose}:${index}`), disabled: !editableOf(vm) || index === 0,
                "aria-label": t(lang, "policy.up"), title: t(lang, "policy.up"), text: "↑",
                on: { click: () => actions.moveRegularCell(purpose, index, -1) },
              }),
              h("button", {
                type: "button", class: "policy-square", ...write(vm, `down:${purpose}:${index}`), disabled: !editableOf(vm) || index === route.order.length - 1,
                "aria-label": t(lang, "policy.down"), title: t(lang, "policy.down"), text: "↓",
                on: { click: () => actions.moveRegularCell(purpose, index, 1) },
              }),
              h("button", {
                type: "button", class: "policy-square", ...write(vm, `remove:${purpose}:${index}`), disabled: !editableOf(vm) || route.order.length === 1,
                "aria-label": t(lang, "policy.remove"), title: t(lang, "policy.remove"), text: "×",
                on: { click: () => actions.removeRegularCell(purpose, index) },
              })));
        })),
        fieldError(vm, purpose, "order") ? h("p", { class: "policy-error", text: errorText(lang, "order") }) : null,
        fieldError(vm, purpose, "lock") ? h("p", { class: "policy-error", text: errorText(lang, "lock") }) : null,
        h("div", { class: "policy-add-row" },
          picker,
          h("button", {
            type: "button", class: "btn", ...write(vm, `add:${purpose}`), disabled: !editableOf(vm) || picked === null,
            text: t(lang, "policy.addRegular"), on: { click: () => { if (picked !== null) actions.addRegularLane(purpose, picked); } },
          })),
      ];
    },
  });
}

function escalateRule(vm, purpose, rule, lang, actions, lanes, brands) {
  const labels = { surplus: "policy.when.surplus", complex: "policy.when.complex", note: "policy.when.note" };
  const whenError = fieldError(vm, purpose, "escalate.when", rule.lane);
  const noteError = fieldError(vm, purpose, "escalate.note", rule.lane);
  const cost = lanes[rule.lane]?.cost;
  const badge = costBadge(cost);
  return h("article", { class: "policy-escalate-card", "data-k": `esc:${purpose}:${rule.lane}` },
    h("div", { class: "policy-escalate-head" },
      h("span", { class: "policy-lane-meta" },
        laneNameNode(rule.lane, brands),
        badge !== null ? h("span", { class: "policy-cost", title: cost, text: badge }) : null,
        laneQuota(lanes[rule.lane], lang)),
      h("button", {
        type: "button", class: "policy-square", ...write(vm, `escalate:remove:${purpose}:${rule.lane}`),
        "aria-label": t(lang, "policy.remove"), title: t(lang, "policy.remove"), text: "×",
        on: { click: () => actions.removeEscalateLane(purpose, rule.lane) },
      })),
    h("div", { class: "policy-when-list" }, ESCALATE_CONDITIONS.map((condition) => {
      const id = `when-${purpose}-${rule.lane}-${condition}`;
      return h("div", { class: "policy-when-row" },
        h("span", { class: "policy-check-wrap" },
          h("input", {
            id, type: "checkbox", class: "policy-when", checked: rule.when.includes(condition),
            ...write(vm, `when:${purpose}:${rule.lane}:${condition}`),
            "data-lane": rule.lane, "data-when": condition,
            on: { change: (event) => actions.toggleEscalateWhen(purpose, rule.lane, condition, event.target.checked === true) },
          }),
          h("label", { for: id, text: t(lang, labels[condition]) })),
        condition === "complex" ? h("button", {
          type: "button", class: "btn policy-scale u-link", "data-fk": `criteria:${purpose}:${rule.lane}`, text: t(lang, "policy.scale"),
          on: { click: () => actions.openCriteria(purpose, rule.lane) },
        }) : condition === "note" ? h("span", { class: "policy-count", text: `${rule.note.length}/100` }) : h("span", { class: "policy-hint", text: t(lang, "policy.noReason") }));
    })),
    rule.when.includes("note") ? h("input", {
      type: "text", class: "policy-note-input", value: rule.note, maxlength: "100",
      ...write(vm, `note:${purpose}:${rule.lane}`),
      "aria-label": t(lang, "policy.when.note"),
      on: textInputHandlers((value) => actions.setEscalateNote(purpose, rule.lane, value)),
    }) : null,
    whenError || noteError ? h("p", { class: "policy-error", text: errorText(lang, whenError ? "escalate.when" : "escalate.note") }) : null);
}

function escalatePool(vm, purpose, lang, actions, lanes, brands) {
  const route = vm.draft.routes.purposes[purpose];
  const open = sectionOpen(vm, "escalate");
  const fallbackText = route.fallback
    ? t(lang, "policy.escalate.subFallback", { name: purposeName(lang, route.fallback, true) })
    : t(lang, "policy.escalate.subNoFallback");
  const subText = t(lang, "policy.escalate.sub", { n: route.escalate.length, state: fallbackText });
  const hasError = (vm.errors ?? []).some((e) => e.purpose === purpose && (e.field === "escalate" || e.field === "escalate.when" || e.field === "escalate.note" || e.field === "fallback"));
  return policyAccordion({
    key: "escalate",
    number: "02",
    title: t(lang, "policy.escalate.title"),
    subtitle: subText,
    open,
    hasError,
    onToggle: () => (actions.togglePolicySection ? actions.togglePolicySection("escalate") : null),
    body: () => {
      const used = new Set(route.escalate.map((rule) => rule.lane));
      const available = vm.body.lanes.map((lane) => lane.id).filter((id) => !used.has(id));
      const pickKey = `escalate:${purpose}`;
      const picked = available.includes(vm.picks?.[pickKey]) ? vm.picks[pickKey] : (available[0] ?? null);
      const picker = policyDropdown({
        vm,
        ddKey: pickKey,
        fk: `escalate:select:${purpose}`,
        label: t(lang, "policy.addEscalate"),
        disabled: !editableOf(vm) || available.length === 0,
        options: available.map((id) => ({ value: id })),
        selectedValue: picked,
        renderLabel: (opt) => laneNameNode(opt.value, brands),
        onSelect: (value) => actions.pickPolicyOption?.(pickKey, value),
        actions,
      });
      return [
        h("section", { class: "policy-advanced-section" },
          h("div", { class: "policy-sub-head" },
            h("h3", { text: t(lang, "policy.escalate.section") }),
            h("span", { class: "policy-sub-note", text: t(lang, "policy.escalate.hint") })),
          route.escalate.length > 0 ? h("div", { class: "policy-escalate-list" }, route.escalate.map((rule) => escalateRule(vm, purpose, rule, lang, actions, lanes, brands))) : null,
          fieldError(vm, purpose, "escalate") ? h("p", { class: "policy-error", text: errorText(lang, "escalate") }) : null,
          h("div", { class: "policy-add-row" },
            picker,
            h("button", {
              type: "button", class: "btn", ...write(vm, `escalate:add:${purpose}`), disabled: !editableOf(vm) || picked === null,
              text: t(lang, "policy.addEscalate"), on: { click: () => { if (picked !== null) actions.addEscalateLane(purpose, picked); } },
            }))),
        fallbackSettings(vm, purpose, lang, actions),
      ];
    },
  });
}

function switchButton(vm, fk, pressed, label, action) {
  return h("button", {
    type: "button", class: pressed ? "policy-switch policy-switch-on" : "policy-switch", ...write(vm, fk),
    "aria-pressed": pressed ? "true" : "false", "aria-label": label, title: label, on: { click: action },
  }, h("span", { class: "policy-switch-block", "aria-hidden": "true" }));
}

function laneSettings(vm, lang, actions, brands) {
  const groups = new Map();
  for (const lane of vm.body.lanes) {
    if (!Object.hasOwn(vm.draft.lanePolicy, lane.id)) continue;
    const key = lane.brand ?? lane.quotaPool ?? "other";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(lane);
  }
  return h("section", { class: "policy-advanced-section" },
    h("h3", { text: t(lang, "policy.lanes.title") }),
    [...groups.entries()].map(([group, lanes], groupIndex) => h("div", { class: "policy-lane-group", "data-k": `grp:${group}` },
      h("div", { class: "policy-group-head" },
        h("span", { class: "policy-group-name" },
          group === "other" ? null : brandMarkNode(group),
          h("span", { text: group === "other" ? t(lang, "policy.group.other") : group }),
          h("small", { class: "policy-group-count", text: String(lanes.length) })),
        h("button", {
          type: "button", class: "btn", ...write(vm, `group:pause:${groupIndex}`), text: t(lang, "policy.group.pause"),
          on: { click: () => actions.setLaneGroupHeld(lanes.map((lane) => lane.id), true) },
        }),
        h("button", {
          type: "button", class: "btn", ...write(vm, `group:resume:${groupIndex}`), text: t(lang, "policy.group.resume"),
          on: { click: () => actions.setLaneGroupHeld(lanes.map((lane) => lane.id), false) },
        })),
      lanes.map((lane) => {
        const entry = vm.draft.lanePolicy[lane.id];
        return h("div", { class: "policy-lane-setting", "data-held": entry.held === true ? "true" : null },
          h("span", { class: "policy-lane-meta" }, laneNameNode(lane.id, brands), h("span", { class: "policy-model", text: lane.modelId ?? "" })),
          h("span", { class: "policy-setting-control policy-pause-control" },
            h("span", { class: "policy-setting-label", text: t(lang, "policy.pause") }),
            switchButton(vm, `held:${lane.id}`, entry.held, t(lang, "policy.pause"), () => actions.setLaneHeld(lane.id, !entry.held))),
          h("input", {
            type: "text", class: "policy-hold-input", value: entry.dispatchHold ?? "", maxlength: "200",
            ...write(vm, `hold:${lane.id}`),
            placeholder: t(lang, "policy.holdPlaceholder"), "aria-label": t(lang, "policy.holdPlaceholder"),
            on: textInputHandlers((value) => actions.setLaneReason(lane.id, value)),
          }),
          h("span", { class: "policy-setting-control policy-hide-control" },
            h("span", { class: "policy-setting-label", text: t(lang, "policy.hide") }),
            switchButton(vm, `hidden:${lane.id}`, entry.hideOnDashboard, t(lang, "policy.hide"), () => actions.setLaneHidden(lane.id, !entry.hideOnDashboard))),
          fieldError(vm, null, "dispatchHold", lane.id) ? h("p", { class: "policy-error policy-lane-error", text: errorText(lang, "dispatchHold") }) : null);
      }))),
    fieldError(vm, null, "lanePolicy") ? h("p", { class: "policy-error", text: errorText(lang, "lanePolicy") }) : null);
}

function fallbackSettings(vm, purpose, lang, actions) {
  const route = vm.draft.routes.purposes[purpose];
  const options = [
    { value: "", label: t(lang, "policy.fallback.none") },
    ...fallbackOptions(vm.draft, purpose).map((candidate) => ({ value: candidate, label: purposeName(lang, candidate) })),
  ];
  return h("section", { class: "policy-advanced-section" },
    h("h3", { text: t(lang, "policy.fallback.title") }),
    h("div", { class: "policy-advanced-pad" },
      h("p", { class: "policy-description", text: t(lang, "policy.fallback.description") }),
      policyDropdown({
        vm,
        ddKey: `fallback:${purpose}`,
        fk: `fallback:${purpose}`,
        label: t(lang, "policy.fallback.title"),
        disabled: !editableOf(vm),
        options,
        selectedValue: route.fallback ?? "",
        renderLabel: (opt) => h("span", { text: opt.label }),
        onSelect: (value) => actions.setFallback(purpose, value || null),
        full: true,
        actions,
      }),
      fieldError(vm, purpose, "fallback") ? h("p", { class: "policy-error", text: errorText(lang, "fallback") }) : null));
}

function notesSettings(vm, lang, actions) {
  return h("section", { class: "policy-advanced-section" },
    h("h3", { text: t(lang, "policy.notes.title") }),
    vm.draft.routes.notes.map((note, index) => h("div", { class: "policy-route-note" },
      h("textarea", {
        class: "policy-route-input", maxlength: "200", ...write(vm, `route-note:${index}`),
        "aria-label": t(lang, "policy.notes.title"),
        on: textInputHandlers((value) => actions.setRouteNote(index, value)),
      }, note),
      h("span", { class: "policy-count", text: `${note.length}/200` }),
      h("button", {
        type: "button", class: "policy-square", ...write(vm, `note:remove:${index}`),
        "aria-label": t(lang, "policy.remove"), text: "×", on: { click: () => actions.removeRouteNote(index) },
      }),
      fieldError(vm, null, "notes", null, index) ? h("p", { class: "policy-error", text: errorText(lang, "notes") }) : null)),
    h("div", { class: "policy-add-row" }, h("button", {
      type: "button", class: "btn", ...write(vm, "note:add"), disabled: !editableOf(vm) || vm.draft.routes.notes.length >= 5,
      text: t(lang, "policy.notes.add"), on: { click: () => actions.addRouteNote() },
    })));
}

function quotaField(vm, fk, label, unit, value, onCommit) {
  return h("label", { class: "policy-quota-field" },
    h("span", { class: "policy-quota-label", text: label }),
    h("span", { class: "policy-quota-input-wrap" },
      h("input", {
        type: "text", inputmode: "decimal", class: "policy-quota-input", value: value ?? "",
        ...write(vm, fk), "aria-label": label,
        on: textInputHandlers(onCommit),
      }),
      unit ? h("span", { class: "policy-quota-unit", text: unit }) : null));
}

function peakSettings(vm, lang, actions, lanes, brands) {
  const defaultPeaks = vm.body?.defaultPeaks ?? {};
  const peakDays = Array.isArray(vm.body?.peakDays) && vm.body.peakDays.length > 0 ? vm.body.peakDays : PEAK_DAYS;
  const peakTzs = Array.isArray(vm.body?.peakTimezones) && vm.body.peakTimezones.length > 0 ? vm.body.peakTimezones : PEAK_TIMEZONES;
  const entries = Object.entries(vm.draft.lanePolicy).filter(([, entry]) => entry.peak !== null && entry.peak !== undefined);
  const configuredIds = new Set(entries.map(([id]) => id));
  const addable = Object.keys(vm.draft.lanePolicy).filter((id) => !configuredIds.has(id));
  const pickKey = "peak:add";
  const picked = addable.includes(vm.picks?.[pickKey]) ? vm.picks[pickKey] : (addable[0] ?? null);
  const atDefault = isPeaksDefault(vm.draft, defaultPeaks);
  return h("section", { class: "policy-advanced-section" },
    h("div", { class: "policy-sub-head" },
      h("h3", { text: t(lang, "policy.peak.title") }),
      h("span", { class: atDefault ? "policy-sub-pill" : "policy-sub-pill policy-sub-pill-custom", text: t(lang, atDefault ? "policy.peak.badgeDefault" : "policy.peak.badgeCustom") })),
    h("div", { class: "policy-advanced-pad policy-peak-pad" },
      h("p", { class: "policy-description", text: t(lang, "policy.peak.description") }),
      entries.length === 0 ? h("p", { class: "policy-description", text: t(lang, "policy.peak.empty") }) : h("div", { class: "policy-peak-list" }, entries.map(([id, entry]) => {
        const rule = entry.peak;
        const isBuiltin = Object.hasOwn(defaultPeaks, id);
        const live = lanes[id]?.peak ?? null;
        const liveState = rule.enabled !== true
          ? { cls: "policy-peak-pill", text: t(lang, "policy.peak.disabled") }
          : live?.state === "peak"
            ? { cls: "policy-peak-pill policy-peak-pill-live", text: t(lang, "policy.peak.livePeak", { time: live.untilLocal ?? "" }) }
            : { cls: "policy-peak-pill policy-peak-pill-ok", text: t(lang, "policy.peak.liveOff") };
        const dayOptions = peakDays.map((day) => ({ value: day, label: t(lang, `policy.peak.days.${day}`) }));
        const tzOptions = peakTzs.map((tz) => ({ value: tz, label: tz }));
        const peakErr = fieldError(vm, null, "peak", id);
        return h("div", {
          class: "policy-peak-card",
          "data-k": `peak:${id}`,
          "data-live": rule.enabled === true && live?.state === "peak" ? "peak" : null,
          "data-off": rule.enabled !== true ? "true" : null,
        },
          h("div", { class: "policy-peak-head" },
            h("span", { class: "policy-peak-head-left" },
              laneNameNode(id, brands),
              h("span", { class: liveState.cls, text: liveState.text }),
              h("span", { class: "policy-peak-pill", text: t(lang, isBuiltin ? "policy.peak.builtin" : "policy.peak.custom") })),
            h("span", { class: "policy-setting-control" },
              switchButton(vm, `peak:on:${id}`, rule.enabled === true, `${id} · ${t(lang, "policy.peak.title")}`, () => actions.setLanePeakEnabled(id, rule.enabled !== true)),
              !isBuiltin ? h("button", {
                type: "button", class: "policy-square", ...write(vm, `peak:remove:${id}`),
                "aria-label": t(lang, "policy.remove"), title: t(lang, "policy.remove"), text: "×",
                on: { click: () => actions.removeLanePeak(id) },
              }) : null)),
          rule.enabled === true ? h("div", { class: "policy-peak-fields" },
            h("div", { class: "policy-peak-field" },
              h("span", { class: "policy-quota-label", text: t(lang, "policy.peak.daysLabel") }),
              policyDropdown({
                vm,
                ddKey: `peak:days:${id}`,
                fk: `peak:days:${id}`,
                label: t(lang, "policy.peak.daysLabel"),
                disabled: !editableOf(vm),
                options: dayOptions,
                selectedValue: rule.days,
                renderLabel: (opt) => h("span", { text: opt.label }),
                onSelect: (value) => actions.setLanePeakField(id, "days", value),
                full: true,
                actions,
              })),
            h("div", { class: "policy-peak-field" },
              h("span", { class: "policy-quota-label", text: t(lang, "policy.peak.tzLabel") }),
              policyDropdown({
                vm,
                ddKey: `peak:tz:${id}`,
                fk: `peak:tz:${id}`,
                label: t(lang, "policy.peak.tzLabel"),
                disabled: !editableOf(vm),
                options: tzOptions,
                selectedValue: rule.tz,
                renderLabel: (opt) => h("span", { class: "policy-peak-tz-val", text: opt.label }),
                onSelect: (value) => actions.setLanePeakField(id, "tz", value),
                full: true,
                actions,
              })),
            h("label", { class: "policy-peak-field policy-peak-field-full" },
              h("span", { class: "policy-quota-label", text: t(lang, "policy.peak.hoursLabel") }),
              h("input", {
                type: "text", class: "policy-note-input policy-peak-hours-input", value: rule.hoursText ?? "",
                ...write(vm, `peak:hours:${id}`),
                placeholder: t(lang, "policy.peak.hoursPlaceholder"),
                "aria-label": t(lang, "policy.peak.hoursLabel"),
                on: textInputHandlers((value) => actions.setLanePeakField(id, "hoursText", value)),
              }))) : null,
          peakErr ? h("p", { class: "policy-error", text: errorText(lang, "peak") }) : null);
      })),
      addable.length > 0 ? h("div", { class: "policy-add-row policy-add-row-flush" },
        policyDropdown({
          vm,
          ddKey: pickKey,
          fk: "peak:select",
          label: t(lang, "policy.peak.add"),
          disabled: !editableOf(vm),
          options: addable.map((id) => ({ value: id })),
          selectedValue: picked,
          renderLabel: (opt) => laneNameNode(opt.value, brands),
          onSelect: (value) => actions.pickPolicyOption?.(pickKey, value),
          actions,
        }),
        h("button", {
          type: "button", class: "btn", ...write(vm, "peak:add"), disabled: !editableOf(vm) || picked === null,
          text: t(lang, "policy.peak.add"), on: { click: () => { if (picked !== null) actions.addLanePeak(picked); } },
        })) : null,
      h("div", { class: "policy-quota-actions" },
        h("button", {
          type: "button",
          class: !atDefault && editableOf(vm) ? "btn policy-quota-reset policy-quota-reset-active" : "btn policy-quota-reset",
          ...write(vm, "peak:reset"),
          disabled: !editableOf(vm) || atDefault,
          text: t(lang, "policy.peak.reset"),
          on: { click: () => actions.resetPeakDefaults() },
        }))));
}

function quotaSettings(vm, lang, actions) {
  const quota = vm.draft.routes.quota;
  if (!quota) return null;
  const atDefault = isQuotaDefault(vm.draft, vm.body?.quotaDefaults);
  return h("section", { class: "policy-advanced-section" },
    h("div", { class: "policy-sub-head" },
      h("h3", { text: t(lang, "policy.quota.title") }),
      h("span", { class: atDefault ? "policy-sub-pill" : "policy-sub-pill policy-sub-pill-custom", text: t(lang, atDefault ? "policy.peak.badgeDefault" : "policy.peak.badgeCustom") })),
    h("div", { class: "policy-advanced-pad policy-quota-pad" },
      h("div", { class: "policy-quota-block" },
        h("span", { class: "policy-quota-block-title", text: t(lang, "policy.quota.subTitle") }),
        h("p", { class: "policy-description policy-quota-hint", text: t(lang, "policy.quota.subDesc") }),
        h("div", { class: "policy-quota-grid" },
          quotaField(vm, "quota:sub:surplusRatio", t(lang, "policy.quota.surplusRatio"), "×", quota.subscription?.surplusRatio, (v) => actions.setQuotaSubscription("surplusRatio", v)),
          quotaField(vm, "quota:sub:tightRatio", t(lang, "policy.quota.tightRatio"), "×", quota.subscription?.tightRatio, (v) => actions.setQuotaSubscription("tightRatio", v)),
          quotaField(vm, "quota:sub:longLowPct", t(lang, "policy.quota.longLowPct"), "%", quota.subscription?.longLowPct, (v) => actions.setQuotaSubscription("longLowPct", v)),
          quotaField(vm, "quota:sub:shortLowPct", t(lang, "policy.quota.shortLowPct"), "%", quota.subscription?.shortLowPct, (v) => actions.setQuotaSubscription("shortLowPct", v)))),
      h("div", { class: "policy-quota-block" },
        h("span", { class: "policy-quota-block-title", text: t(lang, "policy.quota.regenTitle") }),
        h("div", { class: "policy-quota-grid" },
          quotaField(vm, "quota:regen:tightAtPct", t(lang, "policy.quota.tightAt"), "%", quota.regen.tightAtPct, (v) => actions.setQuotaRegen("tightAtPct", v)),
          quotaField(vm, "quota:regen:clearAtPct", t(lang, "policy.quota.clearAt"), "%", quota.regen.clearAtPct, (v) => actions.setQuotaRegen("clearAtPct", v)),
          quotaField(vm, "quota:regen:surplusClearAtPct", t(lang, "policy.quota.surplusClearAt"), "%", quota.regen.surplusClearAtPct, (v) => actions.setQuotaRegen("surplusClearAtPct", v)),
          quotaField(vm, "quota:regen:surplusAbovePct", t(lang, "policy.quota.surplusAbove"), "%", quota.regen.surplusAbovePct, (v) => actions.setQuotaRegen("surplusAbovePct", v)))),
      h("div", { class: "policy-quota-block" },
        h("span", { class: "policy-quota-block-title", text: t(lang, "policy.quota.balanceTitle") }),
        h("div", { class: "policy-quota-grid" },
          quotaField(vm, "quota:balance:CNY", t(lang, "policy.quota.balanceCny"), "¥", quota.balanceStopBelow.CNY, (v) => actions.setQuotaBalanceCny(v)),
          quotaField(vm, "quota:usdToCny", t(lang, "policy.quota.usdToCny"), "", quota.usdToCny, (v) => actions.setQuotaUsdToCny(v)))),
      fieldError(vm, null, "quota") ? h("p", { class: "policy-error", text: errorText(lang, "quota") }) : null,
      h("div", { class: "policy-quota-actions" },
        h("button", {
          type: "button",
          class: !atDefault && editableOf(vm) ? "btn policy-quota-reset policy-quota-reset-active" : "btn policy-quota-reset",
          ...write(vm, "quota:reset"),
          disabled: !editableOf(vm) || atDefault,
          text: t(lang, "policy.quota.reset"),
          on: { click: () => actions.resetQuotaDefaults() },
        }))));
}

function tidalSection(vm, lang, actions, lanes, brands) {
  const open = sectionOpen(vm, "tidal");
  const peakCustom = !isPeaksDefault(vm.draft, vm.body?.defaultPeaks);
  const quotaCustom = !isQuotaDefault(vm.draft, vm.body?.quotaDefaults);
  const hasError = (vm.errors ?? []).some((e) => e.field === "quota" || e.field === "peak");
  const activePeaks = Object.values(vm.draft.lanePolicy).filter((entry) => entry.peak?.enabled === true).length;
  const subText = peakCustom || quotaCustom
    ? t(lang, "policy.tidal.subCustom", { n: activePeaks })
    : t(lang, "policy.tidal.sub", { n: activePeaks });
  return policyAccordion({
    key: "tidal",
    number: "03",
    title: t(lang, "policy.tidal.title"),
    subtitle: subText,
    open,
    hasError,
    onToggle: () => (actions.togglePolicySection ? actions.togglePolicySection("tidal") : null),
    body: () => [
      peakSettings(vm, lang, actions, lanes, brands),
      quotaSettings(vm, lang, actions),
    ],
  });
}

function prefsSection(vm, lang, actions) {
  const open = sectionOpen(vm, "prefs");
  const hasError = (vm.errors ?? []).some((e) => e.field === "notes" || e.field === "privacy");
  const allowedCount = (vm.draft.privacy?.allowTelemetry ?? []).length;
  const subText = allowedCount === 0
    ? t(lang, "policy.prefs.subAllBlocked", { n: vm.draft.routes.notes.length })
    : t(lang, "policy.prefs.subAllowed", { n: vm.draft.routes.notes.length, m: allowedCount });
  return policyAccordion({
    key: "prefs",
    number: "04",
    title: t(lang, "policy.prefs.title"),
    subtitle: subText,
    open,
    hasError,
    onToggle: () => (actions.togglePolicySection ? actions.togglePolicySection("prefs") : null),
    body: () => [
      notesSettings(vm, lang, actions),
      privacySettings(vm, lang, actions),
    ],
  });
}

function lanesSection(vm, lang, actions, brands) {
  const open = sectionOpen(vm, "lanes");
  const hasError = (vm.errors ?? []).some((e) => e.field === "lanePolicy" || e.field === "dispatchHold");
  const total = Object.keys(vm.draft.lanePolicy).length;
  const paused = Object.values(vm.draft.lanePolicy).filter((entry) => entry.held).length;
  const subText = paused > 0
    ? t(lang, "policy.lanesSection.subPaused", { total, n: paused })
    : t(lang, "policy.lanesSection.sub", { total });
  return policyAccordion({
    key: "lanes",
    number: "05",
    title: t(lang, "policy.lanesSection.title"),
    subtitle: subText,
    open,
    hasError,
    onToggle: () => (actions.togglePolicySection ? actions.togglePolicySection("lanes") : actions.toggleAdvanced?.()),
    body: () => [laneSettings(vm, lang, actions, brands)],
  });
}

function privacySettings(vm, lang, actions) {
  const backends = Array.isArray(vm.body?.telemetryBackends) ? vm.body.telemetryBackends : [];
  if (backends.length === 0) return null;
  const brandByBackend = vm.body?.telemetryBackendBrands ?? {};
  const laneBrandByBackend = Object.fromEntries((vm.body?.lanes ?? [])
    .filter((lane) => typeof lane?.backend === "string" && typeof lane?.brand === "string")
    .map((lane) => [lane.backend, lane.brand]));
  const allowedSet = new Set(Array.isArray(vm.draft.privacy?.allowTelemetry) ? vm.draft.privacy.allowTelemetry : []);
  return h("section", { class: "policy-advanced-section" },
    h("h3", { text: t(lang, "policy.privacy.title") }),
    h("div", { class: "policy-advanced-pad" },
      h("p", { class: "policy-description", text: t(lang, "policy.privacy.description") }),
      h("div", { class: "policy-privacy-grid" }, backends.map((backend) => {
        const brand = brandByBackend[backend] ?? laneBrandByBackend[backend] ?? null;
        const label = (brand ?? backend).toUpperCase();
        const allowed = allowedSet.has(backend);
        const stateText = t(lang, allowed ? "policy.privacy.on" : "policy.privacy.off");
        return h("div", { class: "policy-privacy-row", "data-backend": backend, "data-allowed": allowed ? "true" : null },
          h("span", { class: "policy-privacy-name" },
            brand !== null ? brandMarkNode(brand) : null,
            h("span", { text: label })),
          h("span", { class: "policy-setting-control" },
            h("span", { class: "policy-privacy-state", text: stateText }),
            switchButton(vm, `telemetry:${backend}`, allowed, `${label} · ${stateText}`,
              () => actions.setBackendTelemetry(backend, !allowed))));
      })),
      fieldError(vm, null, "privacy") ? h("p", { class: "policy-error", text: errorText(lang, "privacy") }) : null));
}

function statusNode(vm, lang, actions) {
  if (vm.status === null || vm.status === undefined) return null;
  if (vm.status.kind === "saved") return h("p", { class: "policy-status policy-status-ok", role: "status", text: t(lang, "policy.saved", { name: vm.status.backupFile }) });
  if (vm.status.kind === "conflict") return h("div", { class: "policy-status policy-status-bad", role: "alert" },
    h("span", { text: t(lang, `policy.conflict.${vm.status.reason}`) }),
    vm.status.reason === "conflict" ? h("button", {
      type: "button", class: "btn", "data-fk": "policy:reload", text: t(lang, "policy.reload"), on: { click: () => actions.reloadPolicy() },
    }) : null);
  return h("p", { class: "policy-status policy-status-bad", role: "alert", text: t(lang, vm.status.kind === "previewFailed" ? "policy.previewFailed" : "policy.saveFailed") });
}

function issuesNode(vm, lang) {
  const issues = Array.isArray(vm.body?.issues) ? vm.body.issues.filter((item) => typeof item === "string" && item.trim() !== "") : [];
  if (issues.length === 0) return null;
  return h("div", { class: "policy-issues", role: "status" },
    h("p", { class: "policy-issues-title", text: t(lang, "policy.issues", { n: issues.length }) }),
    h("ul", { class: "policy-issues-list" }, issues.map((issue) => h("li", { text: issue }))));
}

export function renderPolicyView(root, vm, lang, actions) {
  if (vm.loading === true || vm.body === null) imeComposing = false;
  if (imeComposing) return false;
  const active = document.activeElement;
  const keepSelection = active !== null && active !== undefined && root.contains(active)
    && typeof active.getAttribute === "function" && active.getAttribute("data-fk") !== null
    && typeof active.selectionStart === "number" && typeof active.selectionEnd === "number"
    ? { fk: active.getAttribute("data-fk"), start: active.selectionStart, end: active.selectionEnd }
    : null;
  const purpose = POLICY_PURPOSES.includes(vm.selected) ? vm.selected : POLICY_PURPOSES[0];
  const purposeIdx = POLICY_PURPOSES.indexOf(purpose);
  const signature = JSON.stringify([
    vm.loading === true, vm.body, vm.draft, vm.preview, vm.errors,
    vm.dirty === true, vm.saving === true, vm.status, lang, purpose,
    sectionOpen(vm, "regular"), sectionOpen(vm, "escalate"), sectionOpen(vm, "tidal"), sectionOpen(vm, "prefs"), sectionOpen(vm, "lanes"),
    vm.dd ?? null, vm.picks ?? null,
  ]);
  const redrawn = mount(root, signature, () => {
    if (vm.loading === true || vm.body === null) return [h("div", { class: "policy-shell" }, h("p", { class: "policy-loading", text: t(lang, "state.loading") }))];
    if (vm.body.configured !== true) return [h("div", { class: "policy-shell" }, h("p", { class: "policy-loading", text: t(lang, "policy.unavailable") }))];
    const brands = brandsOf(vm.body);
    const lanes = laneMap(vm.body);
    const selectedPreview = vm.preview?.purposes?.[purpose] ?? null;
    const paused = Object.values(vm.draft.lanePolicy).filter((entry) => entry.held).length;
    return [h("div", { class: writableOf(vm) ? "policy-shell" : "policy-shell policy-readonly-mode" },
      !writableOf(vm) ? h("p", { class: "policy-readonly", role: "status", text: t(lang, "policy.readonly") }) : null,
      statusNode(vm, lang, actions),
      issuesNode(vm, lang),
      paused > 0 ? h("button", {
        type: "button", class: "btn policy-paused-jump", "data-fk": "paused:jump", text: t(lang, "policy.paused", { n: paused }),
        on: { click: () => actions.openAdvanced() },
      }) : null,
      h("div", { class: "policy-purposes", role: "group", "data-idx": String(purposeIdx), "aria-label": t(lang, "policy.title") },
        h("span", { class: "policy-purpose-hl", "aria-hidden": "true" }),
        ...POLICY_PURPOSES.map((id) => {
          const hasError = (vm.errors ?? []).some((error) => error.purpose === id);
          return h("button", {
            type: "button", class: "policy-purpose", "data-fk": `purpose:${id}`, "data-purpose": id,
            "aria-pressed": purpose === id ? "true" : "false", on: { click: () => actions.selectPurpose(id) },
          },
            h("span", { class: "policy-purpose-short", text: purposeName(lang, id, true) }),
            h("span", { class: "policy-purpose-pick" }, laneNameNode(vm.preview?.purposes?.[id]?.pick ?? "", brands)),
            hasError ? h("span", { class: "policy-error-dot", role: "img", "aria-label": t(lang, "policy.hasError") }) : null);
        })),
      h("section", { class: "policy-purpose-card" },
        h("div", { class: "policy-purpose-head" },
          h("h2", { text: purposeName(lang, purpose) }),
          h("span", { class: vm.dirty ? "policy-draft-mark policy-draft" : "policy-draft-mark", text: t(lang, vm.dirty ? "policy.afterSave" : "policy.nowRecommend") })),
        h("div", { class: "policy-recommend" },
          selectedPreview?.pick ? laneNameNode(selectedPreview.pick, brands) : h("span", { text: t(lang, "policy.noPick") }),
          h("span", { class: "policy-reason", text: selectedPreview?.baseReason ?? "" }))),
      regularPool(vm, purpose, lang, actions, lanes, brands),
      escalatePool(vm, purpose, lang, actions, lanes, brands),
      h("div", { class: "policy-scope-divider", role: "separator" },
        h("span", { class: "policy-scope-pill", text: t(lang, "policy.globalDivider") })),
      tidalSection(vm, lang, actions, lanes, brands),
      prefsSection(vm, lang, actions),
      lanesSection(vm, lang, actions, brands),
    )];
  });
  if (redrawn && keepSelection !== null) {
    const restored = document.activeElement;
    if (restored !== null && restored !== undefined && typeof restored.getAttribute === "function"
      && restored.getAttribute("data-fk") === keepSelection.fk
      && typeof restored.setSelectionRange === "function") {
      try { restored.setSelectionRange(keepSelection.start, keepSelection.end); } catch { /* unsupported input type */ }
    }
  }
  return redrawn;
}

function diffNodes(vm, lang) {
  return summarizePolicyDiff(vm.baseline, vm.draft).map((entry) => {
    if (entry.purpose !== null) {
      const fields = entry.changes.map((field) => t(lang, `policy.diff.${field}`)).join(t(lang, "policy.diff.join"));
      return h("li", { text: `${purposeName(lang, entry.purpose)}${t(lang, "policy.diff.colon")}${fields}` });
    }
    return h("li", { text: entry.changes.map((change) => {
      const [field, count] = change.split(":");
      return count === undefined ? t(lang, `policy.diff.${field}`) : t(lang, `policy.diff.${field}`, { n: Number(count) });
    }).join(t(lang, "policy.diff.join")) });
  });
}

export function renderPolicyLeaveDialog(root, vm, lang, actions) {
  const saving = vm.saving === true;
  return mount(root, JSON.stringify([vm.confirmBack === true, vm.baseline, vm.draft, lang, saving]), () => vm.confirmBack !== true ? [] : [
    h("dialog", { class: "policy-dialog", open: true, closedby: "closerequest", "aria-labelledby": "policy-leave-title" },
      h("h2", { id: "policy-leave-title", text: t(lang, "policy.unsavedTitle") }),
      h("p", { text: t(lang, "policy.unsavedNote") }),
      h("ul", { class: "policy-diff-list" }, diffNodes(vm, lang)),
      h("div", { class: "policy-dialog-actions" },
        h("button", {
          type: "button", class: "btn policy-continue", autofocus: true, disabled: saving, "data-fk": "leave:continue", text: t(lang, "policy.continue"),
          on: { click: () => actions.continueEditing() },
        }),
        h("button", {
          type: "button", class: "btn policy-discard", disabled: saving, "data-fk": "leave:discard", text: t(lang, "policy.discard"),
          on: { click: () => actions.discardPolicy() },
        }),
        writableOf(vm) ? h("button", {
          type: "button", class: "btn policy-save-return", disabled: saving, "data-fk": "leave:save",
          text: t(lang, saving ? "policy.saving" : "policy.saveReturn"),
          on: { click: () => actions.saveAndClose() },
        }) : null)),
  ]);
}

export function renderPolicyCriteriaDialog(root, vm, lang, actions) {
  const open = vm.criteria !== null && vm.criteria !== undefined;
  return mount(root, JSON.stringify([open, vm.criteria, lang]), () => !open ? [] : [
    h("dialog", { class: "policy-dialog policy-criteria-dialog", open: true, closedby: "any", "aria-labelledby": "policy-criteria-title" },
      h("h2", { id: "policy-criteria-title", text: t(lang, "policy.criteriaTitle") }),
      h("p", { class: "policy-description", text: `${purposeName(lang, vm.criteria.purpose)} · ${vm.criteria.lane}` }),
      h("ol", { class: "policy-criteria-list" },
        (["plan-review", "delivery-review"].includes(vm.criteria.purpose) ? vm.body.complexCriteria.consult : vm.body.complexCriteria.worker)
          .map((criterion) => h("li", { text: criterion }))),
      h("div", { class: "policy-dialog-actions" }, h("button", {
        type: "button", class: "btn", autofocus: true, "data-fk": "criteria:close", text: t(lang, "policy.close"),
        on: { click: () => actions.closeCriteria() },
      }))),
  ]);
}
