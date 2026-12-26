// test/run-lifecycle/runAttention.test.js
//
// 第 164 批续修（Owner 用 916 次真实运行回放校准后）：
//   - 命令重复不再叫醒；summary 里 command / exit 仍保留；
//   - 只剩 read_only_write_observed、outside_declared_paths（git 忽略过滤后）；
//   - 摘要降级、旧快照 null、attentionId 稳定。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  projectRunAttention,
  projectLiveActivityPhase,
  makeAttentionId,
  outsideDeclaredPathCandidates,
  LIVE_ACTIVITY_PHASES,
  RUN_ATTENTION_REASONS,
  RUN_ATTENTION_SUMMARY_MAX_BYTES,
} from "../../src/application/runAttention.js";
import { readRunIgnoredPaths } from "../../src/application/runIgnoredPaths.js";

const RUN = "run_attention_164";
const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const MIN = 60_000;

function at(minutes) {
  return new Date(BASE + minutes * MIN).toISOString();
}

function started(over = {}) {
  return { type: "run.started", runId: RUN, ts: at(-1), backend: "claude-code", ...over };
}

function running(seq = 99, minutes = 60) {
  return { type: "run.state_change", runId: RUN, to: "running", reason: "started", seq, ts: at(minutes) };
}

function command(seq, minutes, cmd, { exitCode } = {}) {
  return {
    type: "run.event", kind: "command", command: cmd, runId: RUN, seq, ts: at(minutes),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

function file(seq, minutes, path) {
  return { type: "run.event", kind: "file_written", path, runId: RUN, seq, ts: at(minutes) };
}

function session(backend = "claude-code") {
  return { type: "session.created", runId: RUN, backend, backendSessionId: "s1" };
}

function project(events, nowMinutes = 60, { acknowledgedAttentionIds = [], ignoredPaths = null } = {}) {
  return projectRunAttention(events, {
    runId: RUN,
    nowMs: BASE + nowMinutes * MIN,
    acknowledgedAttentionIds,
    ignoredPaths,
    env: {},
  });
}

// =====================================================================
// Command repetition no longer wakes
// =====================================================================

test("A-01: repeated commands never wake; recent still carries command text and exit", () => {
  const events = [
    started({ backend: "deepseek-acp" }), session("deepseek-acp"),
    ...[0, 2, 4, 6, 8].map((m, i) => command(i + 1, m, "npm test")),
    running(),
  ];
  const { summary, attention } = project(events, 10);
  assert.equal(attention, null);
  assert.deepEqual(summary.signals, []);
  assert.equal(summary.counts.commands, 5);
  assert.equal(summary.recent.at(-1).kind, "command");
  assert.equal(summary.recent.at(-1).text, "npm test");
  assert.equal(summary.recent.at(-1).exit, "unknown");
});

test("A-02: failed exit codes are rendered in recent but do not count as a reason", () => {
  const events = [
    started(), session(),
    command(1, 0, "npm test", { exitCode: 1 }),
    command(2, 5, "npm test", { exitCode: 1 }),
    command(3, 6, "npm test", { exitCode: 1 }),
    running(),
  ];
  const { summary, attention } = project(events, 10);
  assert.equal(attention, null);
  assert.deepEqual(summary.signals, []);
  assert.equal(summary.recent.at(-1).exit, "failed");
});

// =====================================================================
// Write signals + git-ignore filtering
// =====================================================================

test("A-03: read-only write is one signal; outside writes are one signal filtered by ignoredPaths", () => {
  const events = [
    started({
      worktreePath: "D:/wt",
      delivery: { allowedPaths: ["src"] },
    }),
    session(),
    { type: "run.read_only_declared", runId: RUN, readOnly: true, seq: 1, ts: at(0) },
    file(2, 1, "D:/wt/docs/a.md"),
    file(3, 2, "D:/wt/tmp/b.sh"),
    running(4, 3),
  ];
  const candidates = outsideDeclaredPathCandidates(events, { runId: RUN });
  assert.deepEqual(candidates.writes.map((w) => w.path), ["docs/a.md", "tmp/b.sh"]);

  const ignored = project(events, 3, { ignoredPaths: new Set(["tmp/b.sh"]) });
  assert.deepEqual(ignored.summary.signals.map((s) => s.reason),
    ["read_only_write_observed", "outside_declared_paths"]);
  const outside = ignored.summary.signals[1];
  assert.equal(outside.count, 1);
  assert.deepEqual(outside.paths, ["docs/a.md"]);
  assert.equal(outside.anchorSeq, 2);
  assert.equal(outside.lastSeq, 2);

  const unknown = project(events, 3, { ignoredPaths: null });
  assert.deepEqual(unknown.summary.signals.map((s) => s.reason), ["read_only_write_observed"],
    "git probe unavailable → outside signal stays silent");
  assert.equal(unknown.summary.counts.filesWritten, 2, "facts still count");
});

test("A-03b: one unevaluable write does not silence the evaluable read-only / outside signals", () => {
  const events = [
    started({ worktreePath: "D:/wt", delivery: { allowedPaths: ["src"] } }),
    session(),
    { type: "run.read_only_declared", runId: RUN, readOnly: true, seq: 1, ts: at(0) },
    file(2, 1, "D:/wt/src/a.js"),
    file(3, 2, "D:/wt/docs/a.md"),
    file(4, 3, "E:/outside/elsewhere.txt"),
    running(5, 4),
  ];
  const { summary } = project(events, 4, { ignoredPaths: new Set() });
  assert.deepEqual(summary.signals.map((s) => s.reason),
    ["read_only_write_observed", "outside_declared_paths"]);
  const readOnly = summary.signals[0];
  const outside = summary.signals[1];
  assert.deepEqual(readOnly.paths, ["src/a.js", "docs/a.md"]);
  assert.equal(readOnly.anchorSeq, 2, "anchor skips the unevaluable write");
  assert.deepEqual(outside.paths, ["docs/a.md"]);
  assert.equal(outside.anchorSeq, 3);
  assert.equal(summary.counts.filesWritten, 3, "summary still counts every written path");
});

test("A-04: git-ignore helper filters a temporary real repo; unavailable git returns null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-att-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, ".gitignore"), "tmp/\n", "utf8");
    mkdirSync(join(dir, "tmp"), { recursive: true });
    writeFileSync(join(dir, "tmp", "probe.sh"), "echo probe\n", "utf8");
    const events = [
      started({ worktreePath: dir, delivery: { allowedPaths: ["src"] } }),
      session(),
      file(1, 0, "tmp/probe.sh"),
      file(2, 1, "tmp/probe.sh"),
      file(3, 2, "docs/outside.md"),
      running(4, 3),
    ];
    const ignored = await readRunIgnoredPaths({ events, runId: RUN });
    assert.ok(ignored instanceof Set);
    assert.deepEqual([...ignored], ["tmp/probe.sh"]);
    const filtered = project(events, 3, { ignoredPaths: ignored }).summary.signals;
    assert.deepEqual(filtered.map((s) => s.reason), ["outside_declared_paths"]);
    assert.deepEqual(filtered[0].paths, ["docs/outside.md"], "non-ignored outside write is reported");
    assert.deepEqual(project(events, 3, { ignoredPaths: new Set() }).summary.signals.map((s) => s.reason),
      ["outside_declared_paths"]);

    // zero ignored candidates: git check-ignore exits 1; that must be an empty
    // known set (not a probe failure), so the outside write still wakes.
    const onlyOutside = [
      started({ worktreePath: dir, delivery: { allowedPaths: ["src"] } }),
      session(),
      file(1, 0, "docs/outside-only.md"),
      running(2, 1),
    ];
    const noneIgnored = await readRunIgnoredPaths({ events: onlyOutside, runId: RUN });
    assert.ok(noneIgnored instanceof Set);
    assert.equal(noneIgnored.size, 0);
    assert.deepEqual(project(onlyOutside, 1, { ignoredPaths: noneIgnored }).summary.signals
      .map((s) => s.reason), ["outside_declared_paths"]);

    const missing = [
      started({ worktreePath: join(dir, "not-a-worktree"), delivery: { allowedPaths: ["src"] } }),
      session(),
      file(1, 0, "tmp/probe.sh"),
      running(2, 1),
    ];
    assert.equal(await readRunIgnoredPaths({ events: missing, runId: RUN }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A-04b: UTF-8 ignored paths survive core.quotePath=true; a git timeout returns null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-att-git-utf8-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "core.quotePath", "true"], { cwd: dir });
    writeFileSync(join(dir, ".gitignore"), "中文目录/\n", "utf8");
    mkdirSync(join(dir, "中文目录"), { recursive: true });
    writeFileSync(join(dir, "中文目录", "脚本.sh"), "echo probe\n", "utf8");
    const events = [
      started({ worktreePath: dir, delivery: { allowedPaths: ["src"] } }),
      session(),
      file(1, 0, "中文目录/脚本.sh"),
      running(2, 1),
    ];
    const ignored = await readRunIgnoredPaths({ events, runId: RUN });
    assert.deepEqual([...ignored], ["中文目录/脚本.sh"]);
    assert.deepEqual(project(events, 2, { ignoredPaths: ignored }).summary.signals, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const outside = [
    started({ worktreePath: "D:/fake/timeout-wt", delivery: { allowedPaths: ["src"] } }),
    session(),
    file(1, 0, "tmp/a.sh"),
    running(2, 1),
  ];
  const timedOut = await readRunIgnoredPaths({
    events: outside,
    runId: RUN,
    execFn: async () => {
      const error = new Error("git timed out");
      error.code = "ETIMEDOUT";
      throw error;
    },
  });
  assert.equal(timedOut, null);
});

// =====================================================================
// Legacy shape, summary facts, redaction, degradation
// =====================================================================

test("A-05: a pre-envelope legacy snapshot returns summary=null and attention=null", () => {
  const legacy = [
    { type: "run.event", kind: "command", command: "npm test", seq: 1, ts: at(0) },
    { type: "run.state_change", to: "running", seq: 2, ts: at(1) },
  ];
  assert.deepEqual(projectRunAttention(legacy, { runId: RUN, nowMs: BASE + MIN, env: {} }),
    { summary: null, attention: null });
});

test("A-06: summary counts, recent order, relative filesWrittenPaths and redaction", () => {
  const secret = `sk-live-${"B".repeat(24)}`;
  const events = [
    started({ worktreePath: "D:/wt" }), session(),
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: `hello ${secret}` }], runId: RUN, seq: 1, ts: at(0) },
    command(2, 1, "echo done"),
    file(3, 2, "D:/wt/src/a.js"),
    { type: "run.event", kind: "tool_result", tool: "x", isError: true, runId: RUN, seq: 4, ts: at(9) },
    { type: "run.event", kind: "runtime_activity", status: "provider_retry", runId: RUN, seq: 5, ts: at(9) },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: `tail ${secret}` }], runId: RUN, seq: 6, ts: at(10) },
    running(7, 10),
  ];
  const { summary } = project(events, 10);
  assert.deepEqual(summary.counts, { commands: 1, toolErrorResults: 1, providerRetries: 1, filesWritten: 1 });
  assert.deepEqual(summary.filesWrittenPaths, ["src/a.js"]);
  assert.equal(summary.recent.length, 3);
  assert.equal(summary.recent[0].kind, "message", "newest activity first");
  const dumped = JSON.stringify(summary);
  assert.ok(!dumped.includes(secret), "credential-shaped summary text is redacted");
  assert.ok(dumped.includes("[REDACTED]"));
});

test("A-06b: recent folds C:/D: paths, drops user messages, and caps every text at 160", () => {
  const longRel = `src/${"目录/".repeat(60)}deep.js`;
  const events = [
    started({ worktreePath: "D:/wt" }), session(),
    command(1, 0, "node C:\\tools\\run.js --input=/home/x/private/file.txt D:\\data\\input.txt"),
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "see C:\\secret\\thing.txt and file:///home/x/private/file.txt" }], runId: RUN, seq: 2, ts: at(1) },
    { type: "run.event", kind: "message", role: "user", parts: [{ type: "text", text: "USER-ORIGINAL-DO-NOT-SHOW D:\\private\\prompt" }], runId: RUN, seq: 3, ts: at(2) },
    file(4, 3, `D:/wt/${longRel}`),
    running(5, 4),
  ];
  const { summary } = project(events, 5);
  const dumped = JSON.stringify(summary);
  assert.ok(!/[Cc]:[\\/]|[Dd]:[\\/]/.test(dumped), "no C:/D: absolute path survives");
  assert.ok(!dumped.includes("C:\\\\") && !dumped.includes("D:\\\\"));
  assert.ok(!dumped.includes("/home/x/private"), "POSIX file URL path is folded");
  assert.ok(!dumped.includes("USER-ORIGINAL-DO-NOT-SHOW"), "user message is not recent activity");
  assert.ok(dumped.includes("…/run.js"), "command path folded to its last segment");
  assert.ok(dumped.includes("…/thing.txt"), "message path folded to its last segment");
  assert.ok(dumped.includes("…/file.txt"), "file:// path folded to its last segment");
  for (const row of summary.recent) {
    assert.ok(row.text.length <= 160, `${row.kind} recent text is ≤160`);
  }
  const fileRow = summary.recent.find((r) => r.kind === "file_written");
  assert.ok(fileRow && fileRow.text.length === 160,
    "file_written recent text is capped at 160, not the old 256");
});

test("A-06c: signal paths are redacted against credential shapes", () => {
  const token = `sk-live-${"C".repeat(24)}`;
  const events = [
    started({ worktreePath: "D:/wt", delivery: { allowedPaths: ["src"] } }),
    session(),
    { type: "run.read_only_declared", runId: RUN, readOnly: true, seq: 1, ts: at(0) },
    file(2, 1, `D:/wt/tmp/${token}/probe.sh`),
    running(3, 2),
  ];
  const { summary } = project(events, 3, { ignoredPaths: new Set() });
  const readOnlySignal = summary.signals.find((s) => s.reason === "read_only_write_observed");
  const outsideSignal = summary.signals.find((s) => s.reason === "outside_declared_paths");
  assert.ok(readOnlySignal && outsideSignal);
  for (const signal of [readOnlySignal, outsideSignal]) {
    assert.ok(signal.paths.length > 0);
    for (const path of signal.paths) {
      assert.ok(!path.includes(token), `${signal.reason} path redacted`);
      assert.ok(path.includes("[REDACTED]"));
    }
  }
});

test("A-06d: content-free tail items (thinking/tool_result/shell tool_use/runtime) are skipped; command+file remain", () => {
  const events = [
    started({ worktreePath: "D:/wt", delivery: { allowedPaths: ["src"] } }), session(),
    command(1, 0, "npm test", { exitCode: 0 }),
    { type: "run.event", kind: "thinking", text: "reasoning", runId: RUN, seq: 2, ts: at(1) },
    file(3, 2, "D:/wt/src/a.js"),
    { type: "run.event", kind: "tool_result", tool: "x", isError: false, output: "noise", runId: RUN, seq: 4, ts: at(3) },
    { type: "run.event", kind: "tool_use", tool: "Bash", input: { command: "npm test" }, runId: RUN, seq: 5, ts: at(4) },
    { type: "run.event", kind: "runtime_activity", status: "process_active", runId: RUN, seq: 6, ts: at(5) },
    running(7, 6),
  ];
  assert.deepEqual(project(events, 6).summary.recent, [
    { kind: "file_written", text: "src/a.js" },
    { kind: "command", text: "npm test", exit: "ok" },
  ]);
});

test("A-06e: non-shell tool_use with a file path is contentful; shell tool_use is skipped", () => {
  const events = [
    started({ worktreePath: "D:/wt", delivery: { allowedPaths: ["src"] } }), session(),
    { type: "run.event", kind: "tool_use", tool: "Read", input: { file_path: "D:/wt/src/c.js" }, runId: RUN, seq: 1, ts: at(0) },
    { type: "run.event", kind: "tool_use", tool: "Bash", input: { command: "echo hi" }, runId: RUN, seq: 2, ts: at(1) },
    { type: "run.event", kind: "tool_use", tool: "Edit", input: { command: "not-a-shell-input" }, runId: RUN, seq: 3, ts: at(2) },
    running(4, 3),
  ];
  assert.deepEqual(project(events, 3).summary.recent, [
    { kind: "tool_use", text: "Read src/c.js" },
  ]);
});

test("A-07: long Chinese paths degrade to a valid object at ≤2048 bytes; signals stay", () => {
  const long = () => "中文目录".repeat(30);
  const events = [
    started({
      worktreePath: "D:/wt",
      delivery: { allowedPaths: ["src"] },
    }),
    session(),
    { type: "run.read_only_declared", runId: RUN, readOnly: true, seq: 1, ts: at(0) },
    file(2, 1, `D:/wt/outside-a-${long(1)}.js`),
    file(3, 1, `D:/wt/outside-b-${long(2)}.js`),
    file(4, 1, `D:/wt/outside-c-${long(3)}.js`),
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: long(4) }], runId: RUN, seq: 5, ts: at(2) },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: long(5) }], runId: RUN, seq: 6, ts: at(3) },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: long(6) }], runId: RUN, seq: 7, ts: at(4) },
    running(8, 5),
  ];
  const { summary } = project(events, 6, { ignoredPaths: new Set() });
  assert.equal(summary.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(summary), "utf8") <= RUN_ATTENTION_SUMMARY_MAX_BYTES);
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), summary, "still a valid object");
  assert.equal(summary.signals.length, 2);
  assert.ok(summary.recent.length <= 1);
  assert.ok(summary.signals.every((signal) => Array.isArray(signal.paths)), "path lists preserved as arrays");
  assert.ok(summary.signals.every((signal) => Number.isInteger(signal.count) && signal.count > 0),
    "signal entries and counts remain after degradation");
});

test("A-08: attentionId is deterministic from runId | reason | anchorSeq", () => {
  const a = makeAttentionId({ runId: RUN, reason: "outside_declared_paths", anchorSeq: 7 });
  assert.equal(a, makeAttentionId({ runId: RUN, reason: "outside_declared_paths", anchorSeq: 7 }));
  assert.match(a, /^att_[0-9a-f]{16}$/);
  assert.notEqual(a, makeAttentionId({ runId: RUN, reason: "outside_declared_paths", anchorSeq: 8 }));
});

test("A-09: wake reason closed set is the three current reasons", () => {
  assert.deepEqual([...RUN_ATTENTION_REASONS],
    ["read_only_write_observed", "outside_declared_paths", "check_in_due"]);
});

// =====================================================================
// Batch 4: evidence-based live activity phase projection
// =====================================================================

function activity(kind, over = {}) {
  return { type: "run.event", runId: RUN, kind, ts: at(0), ...over };
}

test("L-01: LIVE_ACTIVITY_PHASES is the frozen closed set; unbound/invalid snapshots return null", () => {
  assert.deepEqual([...LIVE_ACTIVITY_PHASES], [
    "write_in_flight",
    "command_in_flight",
    "last_write",
    "last_command",
    "last_read",
    "last_message",
    "thinking",
    "starting",
  ]);
  assert.equal(Object.isFrozen(LIVE_ACTIVITY_PHASES), true);
  assert.equal(projectLiveActivityPhase(null, { runId: RUN }), null);
  assert.equal(projectLiveActivityPhase("not-an-array", { runId: RUN }), null);
  assert.equal(projectLiveActivityPhase([], { runId: RUN }), null, "zero bound events");
  assert.equal(projectLiveActivityPhase(
    [{ type: "run.event", kind: "message", role: "assistant" }],
    { runId: RUN },
  ), null, "unbound events are not this run");
  assert.equal(projectLiveActivityPhase([started()], {}), null, "missing runId");
  assert.equal(projectLiveActivityPhase([started()], { runId: "" }), null, "empty runId");
  assert.equal(projectLiveActivityPhase([started()], { runId: RUN }), "starting",
    "bound run with no run.event yet");
  assert.equal(projectLiveActivityPhase([started(), session()], { runId: RUN }), "starting");
});

test("L-02: every phase is directly backed by structured transcript events (no text guessing)", () => {
  const cases = [
    ["last_write", [started(), activity("file_written", { path: "D:/wt/a.js" })]],
    ["last_command", [started(), activity("command", { command: "npm test", exitCode: 0 })]],
    ["last_read", [started(), activity("tool_use", { tool: "Read", input: { file_path: "D:/wt/a.js" } })]],
    ["last_message", [started(), activity("message", { role: "assistant", parts: [{ type: "text", text: "done" }] })]],
    ["thinking", [started(), activity("thinking")]],
    ["thinking", [started(), activity("thinking", { text: "reasoning" })]],
    ["thinking", [started(), activity("runtime_activity", { status: "streaming" })]],
    ["thinking", [started(), activity("runtime_activity", { status: "thinking" })]],
    ["starting", [started(), activity("runtime_activity", { status: "initialized" })]],
    ["write_in_flight", [
      started(),
      activity("write_intent", { path: "D:/wt/a.js", toolCallId: "w1", correlationStatus: "tracked" }),
    ]],
    ["command_in_flight", [
      started(),
      activity("tool_use", { tool: "Bash", input: { command: "npm test" }, toolCallId: "c1" }),
    ]],
    ["command_in_flight", [
      started(),
      activity("tool_use", { name: "Bash", toolCallId: "c2" }),
    ]],
  ];
  for (const [expected, events] of cases) {
    assert.equal(projectLiveActivityPhase(events, { runId: RUN }), expected, JSON.stringify(events));
  }
  // Command strings and assistant prose never guess "testing" / "coding" / "editing":
  // the closed set has no such states and the projection only reads event kinds.
  const proseOnly = [
    started(),
    activity("message", { role: "assistant", parts: [{ type: "text", text: "running npm test and editing src/a.js" }] }),
  ];
  assert.equal(projectLiveActivityPhase(proseOnly, { runId: RUN }), "last_message");
  assert.ok(proseOnly.every((e) => e.kind !== "tool_use" && e.kind !== "command"));
});

test("L-03: write_in_flight takes precedence and clears on file_written / error tool_result", () => {
  const intent = activity("write_intent", { path: "D:/wt/a.js", toolCallId: "w1", correlationStatus: "tracked" });
  const open = [
    started(),
    intent,
    activity("message", { role: "assistant", parts: [{ type: "text", text: "writing now" }] }),
  ];
  assert.equal(projectLiveActivityPhase(open, { runId: RUN }), "write_in_flight",
    "an open write intent outranks later message/thinking activity");

  assert.equal(projectLiveActivityPhase([
    ...open,
    activity("file_written", { path: "D:/wt/a.js", toolCallId: "w1" }),
  ], { runId: RUN }), "last_write", "matching file_written closes the intent");

  // A file_written without the matching id cannot close another call's intent.
  assert.equal(projectLiveActivityPhase([
    ...open,
    activity("file_written", { path: "D:/wt/b.js" }),
  ], { runId: RUN }), "write_in_flight");

  assert.equal(projectLiveActivityPhase([
    ...open,
    activity("tool_result", { tool: "w1", isError: true }),
  ], { runId: RUN }), "last_message", "error tool_result (tool = toolCallId) closes the intent");

  assert.equal(projectLiveActivityPhase([
    started(),
    intent,
    activity("tool_result", { toolCallId: "w1", isError: false }),
  ], { runId: RUN }), "starting", "toolCallId on tool_result also closes the intent");

  assert.equal(projectLiveActivityPhase([
    ...open,
    activity("tool_result", { tool: "someone-else", isError: true }),
  ], { runId: RUN }), "write_in_flight", "unrelated tool_result does not close the intent");
});

test("L-04: command_in_flight tracks a shell tool_use with an id and clears on its result/command", () => {
  const shellUse = activity("tool_use", { tool: "Bash", input: { command: "npm test" }, toolCallId: "c1" });
  const withMessage = [
    started(),
    shellUse,
    activity("message", { role: "assistant", parts: [{ type: "text", text: "waiting" }] }),
  ];
  assert.equal(projectLiveActivityPhase(withMessage, { runId: RUN }), "command_in_flight",
    "open command outranks later message activity");

  assert.equal(projectLiveActivityPhase([
    ...withMessage,
    activity("tool_result", { tool: "c1", isError: false }),
  ], { runId: RUN }), "last_message", "matching tool_result closes the command");

  const byId = [
    started(),
    activity("tool_use", { name: "shell", input: { command: "ls" }, id: "c2" }),
  ];
  assert.equal(projectLiveActivityPhase(byId, { runId: RUN }), "command_in_flight", "event.id is accepted");
  assert.equal(projectLiveActivityPhase([
    ...byId,
    activity("command", { command: "ls", toolCallId: "c2", exitCode: 0 }),
  ], { runId: RUN }), "last_command", "matching command closes the in-flight call");

  assert.equal(projectLiveActivityPhase([
    ...byId,
    activity("tool_result", { tool: "other", isError: false }),
  ], { runId: RUN }), "command_in_flight", "unrelated tool_result does not close the command");

  // A non-shell tool_use with an id is a read, never a command.
  assert.equal(projectLiveActivityPhase([
    started(),
    activity("tool_use", { tool: "Read", input: { file_path: "D:/wt/a.js" }, toolCallId: "r1" }),
  ], { runId: RUN }), "last_read");
});

test("L-05: owner-only telemetry, foreign runs, non-run.event envelopes, and user messages never move the phase", () => {
  const events = [
    started(),
    activity("tool_use", { tool: "Read", input: { file_path: "D:/wt/a.js" } }),
    // Owner-only telemetry is skipped (never a live activity fact).
    activity("model_request", { role: "assistant", basis: "step", outputTokens: 10, generationMs: 100 }),
    activity("message", { role: "user", parts: [{ type: "text", text: "user text" }] }),
    { type: "run.event", runId: "someone_else", kind: "file_written", path: "D:/wt/x.js" },
    // A bound envelope whose payload happens to carry `kind` is not run.event activity.
    { type: "run.completed", runId: RUN, kind: "command", command: "npm test" },
  ];
  assert.equal(projectLiveActivityPhase(events, { runId: RUN }), "last_read");
});

test("L-06: projectRunAttention summary shape is unchanged (no liveAction key; MCP schema stays strict-safe)", () => {
  const events = [
    started(),
    session(),
    activity("message", { role: "assistant", parts: [{ type: "text", text: "hello" }], seq: 1, ts: at(0) }),
    activity("command", { command: "npm test", exitCode: 0, seq: 2, ts: at(1) }),
    activity("thinking", { seq: 3, ts: at(2) }),
    running(4, 3),
  ];
  const snapshotBefore = JSON.stringify(events);
  const { summary, attention } = project(events, 3);
  assert.equal(attention, null);
  assert.deepEqual(Object.keys(summary).sort(), [
    "counts", "elapsedSeconds", "observedSeq", "quietSeconds", "recent", "signals", "truncated",
  ]);
  assert.equal("liveAction" in summary, false);
  assert.ok(!JSON.stringify(summary).includes("liveAction"));
  assert.equal(JSON.stringify(events), snapshotBefore, "projection does not mutate events");

  // The separate projection reads the same snapshot.
  assert.equal(projectLiveActivityPhase(events, { runId: RUN }), "thinking");
});
