// test/delivery/deliveryLand.test.js
//
// Explicit CLI-only `wao runs delivery land <runId>` — real-Git end-to-end:
//   - default (--no-commit) staging via read-tree: HEAD unchanged, zero
//     MERGE_MSG / CHERRY_PICK_HEAD residue;
//   - -m / --message-file commits via commit-tree + CAS update-ref with
//     automatic WAO-Adopted-From / WAO-Original-Delivery trailers (query finds);
//   - merge-tree dry-run conflict/empty safety leaves target 100% clean;
//   - reverify-passed and verificationUnavailable accepted deliveries land;
//   - precondition refusals (pending/unsettled/rejected/failed, aborted
//     terminal, dirty/detached/in-progress incl. sequencer, ignored collision,
//     tampered artifact);
//   - continuation-parent guard: incremental vs cumulative;
//   - filesystem-aware ignored ancestor / dir-swap / Win32 case-alias collision;
//   - inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE cannot hijack landing;
//   - commit-msg hook cannot strip trailers (commit-tree plumbing);
//   - strict CLI flag/message hardening + --format json.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { baseRepoFixture, copyGitRepo } from "../_gitRepoFixture.mjs";
import { runsDeliveryCommand } from "../../src/commands/runs.js";
import { queryRunAdoption, messageDeclaresAdoption } from "../../src/application/adoptionQuery.js";
import {
  appendAdoptionTrailers,
  commitMessageProblem,
  messageDeclaresOriginalDelivery,
  proveLandingWorkspaceRoot,
} from "../../src/application/deliveryLand.js";
import { proveWorkspaceRoot } from "../../src/application/workspaceBinding.js";

// ===== fixture helpers =====

const WAO_ENV = Object.freeze({
  GIT_AUTHOR_NAME: "WAO Delivery",
  GIT_AUTHOR_EMAIL: "wao-delivery@local",
  GIT_COMMITTER_NAME: "WAO Delivery",
  GIT_COMMITTER_EMAIL: "wao-delivery@local",
});

const base = await baseRepoFixture("delivery-land", async (dir) => {
  writeFileSync(join(dir, "README.md"), "# base\n", "utf8");
  writeFileSync(join(dir, "conflict.txt"), "base\n", "utf8");
  writeFileSync(join(dir, ".gitignore"), "*.ignored\nignored-dir/\nparent\n", "utf8");
  git(dir, ["add", "README.md", "conflict.txt", ".gitignore"]);
  git(dir, ["commit", "-m", "base"]);
  return { baseCommit: git(dir, ["rev-parse", "HEAD"]) };
});

const scratchDirs = [];

function cleanupDir(dir) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Windows transient file locks: retry.
    }
  }
}

function gitRaw(cwd, args, { input, env } = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    env: env === undefined ? process.env : { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function git(cwd, args, opts = {}) {
  return gitRaw(cwd, args, opts).trim();
}

function makeRepo() {
  const repo = copyGitRepo(base.dir, "wao-land-repo-");
  const runDir = mkdtempSync(join(tmpdir(), "wao-land-runs-"));
  scratchDirs.push(repo, runDir);
  return { repo, runDir, baseCommit: base.value.baseCommit };
}

test.after(() => {
  for (const dir of scratchDirs) cleanupDir(dir);
});

function makeDeliveryCommit(repo, {
  runId,
  branch = `wao/${runId}`,
  baseRef = "HEAD",
  write,
  message = `wao-delivery: ${runId}`,
  forceAdd = [],
}) {
  const baseSha = git(repo, ["rev-parse", baseRef]);
  git(repo, ["checkout", "-b", branch, baseSha]);
  write(repo);
  git(repo, ["add", "-A"]);
  if (forceAdd.length > 0) git(repo, ["add", "-f", "--", ...forceAdd]);
  git(repo, ["commit", "-m", message], { env: WAO_ENV });
  const sha = git(repo, ["rev-parse", "HEAD"]);
  const changedFiles = gitRaw(repo, ["diff", "--no-renames", "--name-only", "-r", "-z", baseSha, sha])
    .split("\0")
    .filter((p) => p.length > 0)
    .sort();
  git(repo, ["checkout", "main"]);
  return { sha, changedFiles };
}

function deliveryRef({
  runId,
  baseCommit,
  deliveryCommit,
  changedFiles,
  verificationStatus = "passed",
  acceptanceStatus = "pending",
  commands = ["echo ok"],
  unavailableReason = undefined,
}) {
  return {
    schemaVersion: 1,
    kind: "git_commit",
    runId,
    baseCommit,
    deliveryCommit,
    branch: `wao/${runId}`,
    worktreePath: "/fake/wt",
    changedFiles,
    verification: {
      status: verificationStatus,
      commands,
      ...(unavailableReason !== undefined ? { unavailableReason } : {}),
      verifiedCommit: deliveryCommit,
      results: [],
    },
    acceptance: { status: acceptanceStatus, reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
  };
}

function writeTranscript(runDir, runId, events, { agentId = "coder_test" } = {}) {
  const lines = events.map((event, index) => JSON.stringify({
    ts: "2026-12-01T00:00:00.000Z",
    seq: index + 1,
    runId,
    agentId,
    ...event,
  }));
  writeFileSync(join(runDir, `${runId}.jsonl`), `${lines.join("\n")}\n`, "utf8");
}

function deliveryEvents({
  runId,
  repo,
  baseCommit,
  deliveryCommit,
  changedFiles,
  verification = "passed",
  decision = "accepted",
  terminal = "completed",
  terminalReason = defaultTerminalReason(terminal),
  prefix = [],
}) {
  const status = verification;
  const unavailableReason = verification === "unavailable" ? "docs-only delivery" : undefined;
  const commands = verification === "unavailable" || verification === "pending" ? [] : ["echo ok"];
  const ref = deliveryRef({
    runId,
    baseCommit,
    deliveryCommit,
    changedFiles,
    verificationStatus: status,
    commands,
    unavailableReason,
  });
  const events = [
    ...prefix,
    {
      type: "run.started",
      backend: "test",
      cwd: repo,
      delivery: { mode: "git_commit_v1", baseCommit, allowedPaths: ["."] },
      worktreePath: "/fake/wt",
      worktreeBranch: `wao/${runId}`,
    },
    { type: "run.delivery_created", delivery: ref },
  ];
  if (verification !== "pending") {
    events.push({
      type: `run.delivery_verification_${verification}`,
      delivery: { ...ref, verification: { ...ref.verification, status } },
    });
  }
  events.push({ type: "run.state_change", from: "running", to: terminal, reason: terminalReason });
  if (decision === "accepted" || decision === "rejected") {
    events.push({
      type: decision === "accepted" ? "run.delivery_accepted" : "run.delivery_rejected",
      delivery: {
        ...ref,
        verification: { ...ref.verification, status },
        acceptance: { status: decision, reviewerType: "lead_agent" },
      },
      deliveryCommit,
      reason: decision === "accepted" ? "ok" : "not suitable",
    });
  }
  return events;
}

function defaultTerminalReason(terminal) {
  if (terminal === "completed") return "done";
  if (terminal === "aborted") return "user";
  return "failed";
}

function reverifyPassedEvents({ runId, repo, baseCommit, deliveryCommit, changedFiles }) {
  const failedRef = deliveryRef({
    runId,
    baseCommit,
    deliveryCommit,
    changedFiles,
    verificationStatus: "failed",
  });
  const passedRef = {
    ...failedRef,
    verification: { ...failedRef.verification, status: "passed" },
  };
  return [
    {
      type: "run.started",
      backend: "test",
      cwd: repo,
      delivery: { mode: "git_commit_v1", baseCommit, allowedPaths: ["."] },
      worktreePath: "/fake/wt",
      worktreeBranch: `wao/${runId}`,
    },
    { type: "run.delivery_created", delivery: failedRef },
    { type: "run.delivery_verification_failed", delivery: failedRef },
    {
      type: "run.delivery_reverification_requested",
      delivery: failedRef,
      deliveryCommit,
      reason: "tooling_invalid",
    },
    {
      type: "run.delivery_reverification_passed",
      delivery: passedRef,
      deliveryCommit,
    },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    {
      type: "run.delivery_accepted",
      delivery: {
        ...passedRef,
        acceptance: { status: "accepted", reviewerType: "lead_agent" },
      },
      deliveryCommit,
      reason: "ok",
    },
  ];
}

function continuationPrefix(parentRunId, repo) {
  return [
    {
      type: "run.background_submitted",
      background: true,
      cwd: repo,
      continuation: true,
      parentRunId,
      rootRunId: parentRunId,
    },
    { type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: parentRunId },
  ];
}

function rootLineagePrefix(runId) {
  return [{ type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: runId }];
}

async function runCli(fn) {
  const out = [];
  const origLog = console.log;
  const origError = console.error;
  const prevExit = process.exitCode;
  console.log = (...args) => { out.push(args.map(String).join(" ")); };
  console.error = (...args) => { out.push(args.map(String).join(" ")); };
  let error = null;
  try {
    await fn();
  } catch (err) {
    error = err;
  } finally {
    console.log = origLog;
    console.error = origError;
  }
  const exitCode = error !== null ? null : (process.exitCode ?? 0);
  process.exitCode = prevExit;
  return { out: out.join("\n"), error, exitCode };
}

async function withProcessEnv(overrides, fn) {
  const saved = new Map();
  for (const key of Object.keys(overrides)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function statusPorcelain(repo) {
  return gitRaw(repo, [
    "--no-optional-locks", "status", "--porcelain=v1", "-z",
    "--untracked-files=all", "--ignore-submodules=none",
  ]);
}

function stagedFiles(repo) {
  return gitRaw(repo, ["diff", "--cached", "--name-only", "-z"])
    .split("\0")
    .filter((p) => p.length > 0)
    .sort();
}

function gitPath(repo, name) {
  const p = git(repo, ["rev-parse", "--git-path", name]);
  return /^[A-Za-z]:[\\/]|^\//.test(p) ? p : resolve(repo, p);
}

function gitPathExists(repo, name) {
  return existsSync(gitPath(repo, name));
}

function worktreeCount(repo) {
  return git(repo, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
}

function assertNoTargetResidue(repo) {
  assert.equal(gitPathExists(repo, "MERGE_MSG"), false, "no MERGE_MSG residue");
  assert.equal(gitPathExists(repo, "CHERRY_PICK_HEAD"), false, "no CHERRY_PICK_HEAD residue");
  assert.equal(gitPathExists(repo, "MERGE_HEAD"), false, "no MERGE_HEAD residue");
  assert.equal(worktreeCount(repo), 1, "no orphan worktree");
}

function stubService(result) {
  const calls = [];
  const fn = async (input) => {
    calls.push(input);
    return typeof result === "function" ? result(input) : result;
  };
  fn.calls = calls;
  return fn;
}

// ===== pure trailer helpers =====

test("trailers: appendAdoptionTrailers normalizes CRLF, trims trailing blank lines, appends and skips existing", () => {
  const runId = "run_trailer_pure";
  const commit = "a".repeat(40);
  const formatted = appendAdoptionTrailers("Land it\r\n\r\nBody\r\n\r\n\r\n", {
    runId,
    deliveryCommit: commit,
  });
  assert.equal(
    formatted,
    `Land it\n\nBody\n\nWAO-Adopted-From: ${runId}\nWAO-Original-Delivery: ${commit}`,
  );
  assert.equal(messageDeclaresAdoption(formatted, runId), true);
  assert.equal(messageDeclaresOriginalDelivery(formatted, commit), true);

  const existingAdopted = appendAdoptionTrailers(
    `Land it\n\nWAO-Adopted-From: ${runId}\n`,
    { runId, deliveryCommit: commit },
  );
  assert.equal(
    existingAdopted,
    `Land it\n\nWAO-Adopted-From: ${runId}\nWAO-Original-Delivery: ${commit}`,
  );
  const bothAlready = `Land it\n\nWAO-Adopted-From: ${runId}\nWAO-Original-Delivery: ${commit}\n\n`;
  assert.equal(
    appendAdoptionTrailers(bothAlready, { runId, deliveryCommit: commit }),
    `Land it\n\nWAO-Adopted-From: ${runId}\nWAO-Original-Delivery: ${commit}`,
  );
  // Single-line Conventional Commit subject (`feat: ...` / `preflight: ...`)
  // matches Key: value, yet starts at line 0 and MUST get a blank line before trailers.
  const conventional = appendAdoptionTrailers("preflight: slim default output", {
    runId,
    deliveryCommit: commit,
  });
  assert.equal(
    conventional,
    `preflight: slim default output\n\nWAO-Adopted-From: ${runId}\nWAO-Original-Delivery: ${commit}`,
  );
  const glued = appendAdoptionTrailers(`Land it\nWAO-Adopted-From: ${runId}\n`, {
    runId,
    deliveryCommit: commit,
  });
  assert.equal(messageDeclaresAdoption(glued, runId), true);
  assert.equal(glued.endsWith(`\n\nWAO-Adopted-From: ${runId}\nWAO-Original-Delivery: ${commit}`), true);

  // commitMessageProblem: same trailers / prose mentions are fine; foreign
  // trailers and NUL are rejected.
  const runB = "run_trailer_other";
  const commitB = "b".repeat(40);
  assert.equal(commitMessageProblem("Land it", { runId, deliveryCommit: commit }), null);
  assert.equal(
    commitMessageProblem(`Land it\n\nWAO-Adopted-From: ${runId}\nWAO-Original-Delivery: ${commit}`, {
      runId, deliveryCommit: commit,
    }),
    null,
  );
  assert.match(
    commitMessageProblem(`Land it\n\nWAO-Adopted-From: ${runB}`, { runId, deliveryCommit: commit }) ?? "",
    /foreign WAO-Adopted-From/,
  );
  assert.match(
    commitMessageProblem(`Land it\n\nWAO-Original-Delivery: ${commitB}`, { runId, deliveryCommit: commit }) ?? "",
    /foreign WAO-Original-Delivery/,
  );
  assert.match(commitMessageProblem("Land\0it", { runId }) ?? "", /NUL/);
  // A body line glued into prose is still rejected as a foreign trailer; an
  // inline prose mention that is not a trailer line is fine.
  assert.match(
    commitMessageProblem(`Land it\nWAO-Adopted-From: ${runB}`, { runId }) ?? "",
    /foreign WAO-Adopted-From/,
  );
  assert.equal(commitMessageProblem(`Mention WAO-Adopted-From: ${runB} in prose\nmore`, { runId }), null);
});

// ===== 1. default --no-commit stages only, zero residue =====

test("land default (--no-commit): stages exact changes via read-tree, HEAD unchanged, zero MERGE_MSG/CHERRY_PICK_HEAD", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_stage";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => {
      writeFileSync(join(r, "README.md"), "# base\ndelivery\n", "utf8");
      mkdirSync(join(r, "src"), { recursive: true });
      writeFileSync(join(r, "src", "new.txt"), "new\n", "utf8");
    },
  });
  assert.equal(git(repo, ["rev-parse", "HEAD"]), baseCommit);
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));
  const transcriptBefore = readFileSync(join(runDir, `${runId}.jsonl`), "utf8");

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0, "staged exits 0");
  assert.deepEqual(JSON.parse(r.out), {
    status: "staged",
    runId,
    deliveryCommit: delivery.sha,
    branch: "main",
    headCommit: baseCommit,
    changedFiles: ["README.md", "src/new.txt"],
  });

  assert.equal(git(repo, ["rev-parse", "HEAD"]), baseCommit, "HEAD unchanged");
  assert.deepEqual(stagedFiles(repo), ["README.md", "src/new.txt"], "exact changes staged");
  assert.equal(gitRaw(repo, ["diff", "--name-only"]).trim(), "", "no unstaged tracked diff");
  assert.match(gitRaw(repo, ["status", "--porcelain=v1", "--untracked-files=all"]), /^[MA] /m);
  assertNoTargetResidue(repo);
  assert.equal(readFileSync(join(runDir, `${runId}.jsonl`), "utf8"), transcriptBefore, "transcript untouched");
});

// ===== 2. -m and --message-file commit with automatic trailers =====

test("land -m: commits via plumbing, appends trailers, queryRunAdoption finds it", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_commit_msg";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nlanded by -m\n", "utf8"),
  });
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "-m", "Land delivery", "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0, "committed exits 0");
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.status, "committed");
  assert.equal(parsed.runId, runId);
  assert.equal(parsed.deliveryCommit, delivery.sha);
  assert.equal(parsed.branch, "main");
  assert.deepEqual(parsed.changedFiles, ["README.md"]);
  assert.notEqual(parsed.landedCommit, baseCommit);
  assert.notEqual(parsed.landedCommit, delivery.sha, "new target commit, not the delivery commit");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), parsed.landedCommit);
  assert.equal(statusPorcelain(repo).length, 0, "clean after commit");
  assert.equal(gitRaw(repo, ["diff", "--cached", "--name-only"]).trim(), "", "index clean after commit");
  assertNoTargetResidue(repo);

  const message = gitRaw(repo, ["log", "-1", "--format=%B"]);
  assert.match(message, /^Land delivery/);
  assert.ok(message.includes(`WAO-Adopted-From: ${runId}`), "adoption trailer present");
  assert.ok(message.includes(`WAO-Original-Delivery: ${delivery.sha}`), "original delivery trailer present");
  assert.equal(messageDeclaresAdoption(message, runId), true);
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "# base\nlanded by -m\n");

  const adoption = await queryRunAdoption({ repoRoot: repo, runId });
  assert.equal(adoption.status, "found", "adoption query finds the landing commit");
  assert.deepEqual(adoption.commits, [parsed.landedCommit]);
  assert.equal(adoption.branch, "main");
});

test("land --message-file: strict UTF-8 message file normalized + trailers + query finds it", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_commit_file";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nlanded by file\n", "utf8"),
  });
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));
  const messageFile = join(runDir, "land-message.txt");
  writeFileSync(messageFile, "Land from file\r\n\r\nBody line\r\n\r\n", "utf8");

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--message-file", messageFile, "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0);
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.status, "committed");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), parsed.landedCommit);
  assert.equal(statusPorcelain(repo).length, 0);

  const message = gitRaw(repo, ["log", "-1", "--format=%B"]);
  assert.ok(message.includes("Land from file"));
  assert.ok(message.includes("Body line"));
  assert.ok(message.includes(`WAO-Adopted-From: ${runId}`));
  assert.ok(message.includes(`WAO-Original-Delivery: ${delivery.sha}`));
  assert.equal(message.includes("\r"), false, "CRLF normalized to LF");
  const adoption = await queryRunAdoption({ repoRoot: repo, runId });
  assert.equal(adoption.status, "found");
  assert.deepEqual(adoption.commits, [parsed.landedCommit]);
});

// ===== 3. reverify-passed / verificationUnavailable accepted deliveries =====

test("land accepts reverify-passed delivery (original failed, effective passed, Lead accepted)", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_reverify_passed";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nreverify landed\n", "utf8"),
  });
  writeTranscript(runDir, runId, reverifyPassedEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "-m", "Land after reverify", "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0, "reverify-passed accepted delivery lands");
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.status, "committed");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), parsed.landedCommit);
  assert.equal(statusPorcelain(repo).length, 0);
  const message = gitRaw(repo, ["log", "-1", "--format=%B"]);
  assert.equal(messageDeclaresAdoption(message, runId), true);
  assert.equal(messageDeclaresOriginalDelivery(message, delivery.sha), true);
  assert.equal((await queryRunAdoption({ repoRoot: repo, runId })).status, "found");
});

test("land accepts legitimate verificationUnavailable delivery accepted by the Lead", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_unavailable";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nunavailable landed\n", "utf8"),
  });
  writeTranscript(runDir, runId, deliveryEvents({
    runId,
    repo,
    baseCommit,
    deliveryCommit: delivery.sha,
    changedFiles: delivery.changedFiles,
    verification: "unavailable",
  }));

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0, "accepted unavailable delivery lands");
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.status, "staged");
  assert.deepEqual(stagedFiles(repo), ["README.md"]);
  assertNoTargetResidue(repo);
});

// ===== 4. idempotency =====

test("land idempotency: second call after commit returns already_landed with zero mutation (trailer match)", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_idem_trailer";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nidem trailer\n", "utf8"),
  });
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));

  const first = await runCli(() => runsDeliveryCommand(
    ["land", runId, "-m", "First landing", "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(first.error, null);
  assert.equal(first.exitCode, 0);
  const firstParsed = JSON.parse(first.out);
  assert.equal(firstParsed.status, "committed");
  const headAfterFirst = firstParsed.landedCommit;
  const transcriptBefore = readFileSync(join(runDir, `${runId}.jsonl`), "utf8");

  const second = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(second.error, null);
  assert.equal(second.exitCode, 0, "already_landed exits 0");
  assert.deepEqual(JSON.parse(second.out), {
    status: "already_landed",
    runId,
    deliveryCommit: delivery.sha,
    branch: "main",
    landedCommit: headAfterFirst,
  });
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headAfterFirst, "HEAD unchanged");
  assert.equal(statusPorcelain(repo).length, 0, "no staging residue");
  assert.equal(readFileSync(join(runDir, `${runId}.jsonl`), "utf8"), transcriptBefore);

  const third = await runCli(() => runsDeliveryCommand(
    ["land", runId, "-m", "Should not commit again", "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(third.error, null);
  assert.equal(third.exitCode, 0);
  assert.equal(JSON.parse(third.out).status, "already_landed");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headAfterFirst, "still no new commit");
});

test("land idempotency: commit ancestry and WAO-Original-Delivery trailer detection", async () => {
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const runId = "run_land_idem_ancestry";
    const delivery = makeDeliveryCommit(repo, {
      runId,
      write: (r) => writeFileSync(join(r, "README.md"), "# base\nancestry\n", "utf8"),
    });
    git(repo, ["merge", "--ff-only", `wao/${runId}`]);
    writeTranscript(runDir, runId, deliveryEvents({
      runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
    }));
    const r = await runCli(() => runsDeliveryCommand(
      ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"],
      {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 0);
    assert.deepEqual(JSON.parse(r.out), {
      status: "already_landed",
      runId,
      deliveryCommit: delivery.sha,
      branch: "main",
      landedCommit: delivery.sha,
    });
    assert.equal(git(repo, ["rev-parse", "HEAD"]), delivery.sha);
    assert.equal(statusPorcelain(repo).length, 0);
  }

  {
    const { repo, runDir, baseCommit } = makeRepo();
    const runId = "run_land_idem_original";
    const delivery = makeDeliveryCommit(repo, {
      runId,
      write: (r) => writeFileSync(join(r, "README.md"), "# base\noriginal trailer\n", "utf8"),
    });
    git(repo, ["commit", "--allow-empty", "-m", "Adopt elsewhere", "-m", `WAO-Original-Delivery: ${delivery.sha}`]);
    const trailerCommit = git(repo, ["rev-parse", "HEAD"]);
    writeTranscript(runDir, runId, deliveryEvents({
      runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
    }));
    const r = await runCli(() => runsDeliveryCommand(
      ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"],
      {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 0);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.status, "already_landed");
    assert.equal(parsed.landedCommit, trailerCommit);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), trailerCommit);
    assert.equal(statusPorcelain(repo).length, 0);
  }
});

// ===== 5. zero-residue conflict safety (merge-tree dry-run) =====

test("land conflict: merge-tree dry-run returns cherry_pick_conflict and leaves target 100% clean", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_conflict";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "conflict.txt"), "delivery\n", "utf8"),
  });
  writeFileSync(join(repo, "conflict.txt"), "target\n", "utf8");
  git(repo, ["commit", "-am", "target conflicting change"]);
  const targetHead = git(repo, ["rev-parse", "HEAD"]);
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));
  const transcriptBefore = readFileSync(join(runDir, `${runId}.jsonl`), "utf8");

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 1, "conflict exits non-zero");
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.status, "conflict");
  assert.equal(parsed.code, "cherry_pick_conflict");
  assert.equal(parsed.runId, runId);
  assert.equal(parsed.deliveryCommit, delivery.sha);
  assert.equal(parsed.branch, "main");
  assert.deepEqual(parsed.conflictFiles, ["conflict.txt"]);

  assert.equal(git(repo, ["rev-parse", "HEAD"]), targetHead, "HEAD unchanged");
  assert.equal(statusPorcelain(repo).length, 0, "target working tree + index 100% clean");
  assert.deepEqual(stagedFiles(repo), [], "nothing staged");
  assertNoTargetResidue(repo);
  assert.equal(readFileSync(join(repo, "conflict.txt"), "utf8"), "target\n", "no conflict markers written");
  assert.equal(readFileSync(join(runDir, `${runId}.jsonl`), "utf8"), transcriptBefore);
});

// ===== 6. precondition refusals =====

test("land preconditions: pending / unsettled / rejected / failed deliveries are refused without mutation", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const specs = [
    { runId: "run_land_pending_accept", options: { decision: null }, code: "delivery_not_accepted" },
    { runId: "run_land_rejected", options: { decision: "rejected" }, code: "delivery_rejected" },
    {
      runId: "run_land_verify_failed",
      options: { verification: "failed", decision: null },
      code: "delivery_verification_failed",
    },
    {
      runId: "run_land_verification_pending",
      options: { verification: "pending", decision: null },
      code: "delivery_not_settled",
    },
    { runId: "run_land_aborted", options: { terminal: "aborted" }, code: "terminal_not_eligible" },
  ];
  const headBefore = git(repo, ["rev-parse", "HEAD"]);

  for (const spec of specs) {
    const delivery = makeDeliveryCommit(repo, {
      runId: spec.runId,
      write: (r) => writeFileSync(join(r, "README.md"), `# base\n${spec.runId}\n`, "utf8"),
    });
    writeTranscript(runDir, spec.runId, deliveryEvents({
      runId: spec.runId,
      repo,
      baseCommit,
      deliveryCommit: delivery.sha,
      changedFiles: delivery.changedFiles,
      ...spec.options,
    }));
    const r = await runCli(() => runsDeliveryCommand(
      ["land", spec.runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"],
      {},
    ));
    assert.equal(r.error, null, `${spec.runId}: structured refusal, not throw`);
    assert.equal(r.exitCode, 1, `${spec.runId}: refused exits 1`);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.status, "refused", spec.runId);
    assert.equal(parsed.runId, spec.runId);
    assert.equal(parsed.code, spec.code, `${spec.runId} refusal code`);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore, `${spec.runId}: HEAD unchanged`);
    assert.equal(statusPorcelain(repo).length, 0, `${spec.runId}: target clean`);
    assertNoTargetResidue(repo);
  }
});

test("land preconditions: dirty worktree, detached HEAD, in-progress Git operation (incl. sequencer) fail closed", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_dirty_detached";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nnot landed\n", "utf8"),
  });
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));
  const headBefore = git(repo, ["rev-parse", "HEAD"]);

  writeFileSync(join(repo, "dirty.txt"), "keep me\n", "utf8");
  let r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 1);
  assert.equal(JSON.parse(r.out).code, "dirty_worktree");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.deepEqual(stagedFiles(repo), []);
  assert.equal(readFileSync(join(repo, "dirty.txt"), "utf8"), "keep me\n");
  rmSync(join(repo, "dirty.txt"));

  git(repo, ["checkout", "--detach", "HEAD"]);
  r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 1);
  assert.equal(JSON.parse(r.out).code, "detached_head");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(statusPorcelain(repo).length, 0);
  git(repo, ["checkout", "main"]);

  const mergeHeadPath = gitPath(repo, "MERGE_HEAD");
  writeFileSync(mergeHeadPath, `${baseCommit}\n`, "utf8");
  r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 1);
  let parsed = JSON.parse(r.out);
  assert.equal(parsed.code, "git_operation_in_progress");
  assert.equal(parsed.operation, "MERGE_HEAD");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.deepEqual(stagedFiles(repo), []);
  rmSync(mergeHeadPath);

  const sequencerPath = gitPath(repo, "sequencer");
  mkdirSync(sequencerPath, { recursive: true });
  r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 1);
  parsed = JSON.parse(r.out);
  assert.equal(parsed.code, "git_operation_in_progress");
  assert.equal(parsed.operation, "sequencer");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
  rmSync(sequencerPath, { recursive: true, force: true });
});

test("land artifact proof: tampered commit message / mismatched changedFiles are refused", async () => {
  // Wrong commit message.
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const runId = "run_land_bad_message";
    const delivery = makeDeliveryCommit(repo, {
      runId,
      message: "wrong delivery message",
      write: (r) => writeFileSync(join(r, "README.md"), "# base\nbad message\n", "utf8"),
    });
    writeTranscript(runDir, runId, deliveryEvents({
      runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
    }));
    const headBefore = git(repo, ["rev-parse", "HEAD"]);
    const r = await runCli(() => runsDeliveryCommand(
      ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.status, "refused");
    assert.equal(parsed.code, "delivery_commit_invalid");
    assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(statusPorcelain(repo).length, 0);
    assertNoTargetResidue(repo);
  }
  // changedFiles mismatch (extra file committed but not listed).
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const runId = "run_land_bad_files";
    const delivery = makeDeliveryCommit(repo, {
      runId,
      write: (r) => {
        writeFileSync(join(r, "README.md"), "# base\nbad files\n", "utf8");
        writeFileSync(join(r, "conflict.txt"), "extra\n", "utf8");
      },
    });
    writeTranscript(runDir, runId, deliveryEvents({
      runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: ["README.md"],
    }));
    const headBefore = git(repo, ["rev-parse", "HEAD"]);
    const r = await runCli(() => runsDeliveryCommand(
      ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1);
    assert.equal(JSON.parse(r.out).code, "delivery_commit_invalid");
    assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(statusPorcelain(repo).length, 0);
    assertNoTargetResidue(repo);
  }
});

// ===== 7. ignored-file / ancestor / dir-swap / case-alias collisions =====

test("land ignored collision: exact ignored file refuses", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_ignored";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    forceAdd: ["secret.ignored"],
    write: (r) => writeFileSync(join(r, "secret.ignored"), "delivery content\n", "utf8"),
  });
  writeFileSync(join(repo, "secret.ignored"), "local ignored content\n", "utf8");
  assert.equal(statusPorcelain(repo).length, 0, "ignored file is not shown by status");
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 1);
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.status, "refused");
  assert.equal(parsed.code, "ignored_path_collision");
  assert.deepEqual(parsed.paths, ["secret.ignored"]);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), baseCommit);
  assert.equal(readFileSync(join(repo, "secret.ignored"), "utf8"), "local ignored content\n");
  assert.equal(statusPorcelain(repo).length, 0);
  assert.deepEqual(stagedFiles(repo), []);
});

test("land ignored collision: ignored ancestor file refuses (parent ignored, result adds parent/new.txt)", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_ignored_ancestor";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    forceAdd: ["parent/new.txt"],
    write: (r) => {
      mkdirSync(join(r, "parent"), { recursive: true });
      writeFileSync(join(r, "parent", "new.txt"), "delivery child\n", "utf8");
    },
  });
  writeFileSync(join(repo, "parent"), "local ignored parent file\n", "utf8");
  assert.equal(statusPorcelain(repo).length, 0, "ignored parent file hidden from status");
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 1);
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.code, "ignored_path_collision");
  assert.deepEqual(parsed.paths, ["parent/new.txt"]);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), baseCommit);
  assert.equal(readFileSync(join(repo, "parent"), "utf8"), "local ignored parent file\n");
  assert.equal(statusPorcelain(repo).length, 0);
  assert.deepEqual(stagedFiles(repo), []);
});

test("land ignored collision: file-vs-ignored-directory swap refuses, new leaf inside ignored dir allowed", async () => {
  // File-vs-directory swap: result writes file `ignored-dir` while ignored
  // directory `ignored-dir/` exists on disk.
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const runId = "run_land_ignored_dirswap";
    const delivery = makeDeliveryCommit(repo, {
      runId,
      forceAdd: ["ignored-dir"],
      write: (r) => writeFileSync(join(r, "ignored-dir"), "delivery file\n", "utf8"),
    });
    mkdirSync(join(repo, "ignored-dir"), { recursive: true });
    writeFileSync(join(repo, "ignored-dir", "old.txt"), "local ignored child\n", "utf8");
    assert.equal(statusPorcelain(repo).length, 0);
    writeTranscript(runDir, runId, deliveryEvents({
      runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
    }));
    const r = await runCli(() => runsDeliveryCommand(
      ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.code, "ignored_path_collision");
    assert.deepEqual(parsed.paths, ["ignored-dir"]);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), baseCommit);
    assert.equal(readFileSync(join(repo, "ignored-dir", "old.txt"), "utf8"), "local ignored child\n");
    assert.equal(statusPorcelain(repo).length, 0);
  }
  // New leaf inside an existing ignored directory where the leaf does not exist
  // on disk is allowed.
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const runId = "run_land_ignored_leaf_ok";
    const delivery = makeDeliveryCommit(repo, {
      runId,
      forceAdd: ["ignored-dir/new.txt"],
      write: (r) => {
        mkdirSync(join(r, "ignored-dir"), { recursive: true });
        writeFileSync(join(r, "ignored-dir", "new.txt"), "new leaf\n", "utf8");
      },
    });
    mkdirSync(join(repo, "ignored-dir"), { recursive: true });
    writeFileSync(join(repo, "ignored-dir", "other.txt"), "local ignored other\n", "utf8");
    writeTranscript(runDir, runId, deliveryEvents({
      runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
    }));
    const r = await runCli(() => runsDeliveryCommand(
      ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 0, "new leaf inside ignored dir is allowed");
    assert.equal(JSON.parse(r.out).status, "staged");
    assert.deepEqual(stagedFiles(repo), ["ignored-dir/new.txt"]);
    assert.equal(readFileSync(join(repo, "ignored-dir", "other.txt"), "utf8"), "local ignored other\n");
  }
});

test("land ignored collision: Win32 case-alias collision refuses", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_case_alias";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    forceAdd: ["Abc.ignored"],
    write: (r) => writeFileSync(join(r, "Abc.ignored"), "delivery upper\n", "utf8"),
  });
  writeFileSync(join(repo, "abc.ignored"), "local lower\n", "utf8");
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
  ));
  assert.equal(r.error, null);
  if (process.platform === "win32") {
    assert.equal(r.exitCode, 1);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.code, "ignored_path_collision");
    assert.deepEqual(parsed.paths, ["Abc.ignored"]);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), baseCommit);
    assert.equal(readFileSync(join(repo, "abc.ignored"), "utf8"), "local lower\n");
    assert.equal(statusPorcelain(repo).length, 0);
  } else {
    // Case-sensitive filesystem: no alias collision (fileNameKey does not fold).
    assert.equal(r.exitCode, 0);
    assert.equal(JSON.parse(r.out).status, "staged");
  }
});

// ===== 8. continuation-parent guard: incremental vs cumulative =====

test("land incremental continuation child: parent landed succeeds; parent not landed refuses parent_not_landed", async () => {
  const parentRunId = "run_land_parent_inc";
  const childRunId = "run_land_child_inc";

  // Parent NOT landed → parent_not_landed.
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const parentDelivery = makeDeliveryCommit(repo, {
      runId: parentRunId,
      write: (r) => {
        mkdirSync(join(r, "src"), { recursive: true });
        writeFileSync(join(r, "src", "parent.txt"), "parent\n", "utf8");
      },
    });
    const childDelivery = makeDeliveryCommit(repo, {
      runId: childRunId,
      baseRef: parentDelivery.sha,
      write: (r) => {
        mkdirSync(join(r, "src"), { recursive: true });
        writeFileSync(join(r, "src", "child.txt"), "child\n", "utf8");
      },
    });
    writeTranscript(runDir, parentRunId, deliveryEvents({
      runId: parentRunId,
      repo,
      baseCommit,
      deliveryCommit: parentDelivery.sha,
      changedFiles: parentDelivery.changedFiles,
      prefix: rootLineagePrefix(parentRunId),
    }));
    writeTranscript(runDir, childRunId, deliveryEvents({
      runId: childRunId,
      repo,
      baseCommit: parentDelivery.sha,
      deliveryCommit: childDelivery.sha,
      changedFiles: childDelivery.changedFiles,
      prefix: continuationPrefix(parentRunId, repo),
    }));

    const r = await runCli(() => runsDeliveryCommand(
      ["land", childRunId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.status, "refused");
    assert.equal(parsed.code, "parent_not_landed");
    assert.equal(parsed.parentRunId, parentRunId);
    assert.equal(parsed.parentDeliveryCommit, parentDelivery.sha);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), baseCommit);
    assert.equal(statusPorcelain(repo).length, 0);
    assertNoTargetResidue(repo);
  }

  // Parent landed (ancestry) → incremental child lands cleanly (only child diff).
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const parentDelivery = makeDeliveryCommit(repo, {
      runId: parentRunId,
      write: (r) => {
        mkdirSync(join(r, "src"), { recursive: true });
        writeFileSync(join(r, "src", "parent.txt"), "parent\n", "utf8");
      },
    });
    const childDelivery = makeDeliveryCommit(repo, {
      runId: childRunId,
      baseRef: parentDelivery.sha,
      write: (r) => {
        mkdirSync(join(r, "src"), { recursive: true });
        writeFileSync(join(r, "src", "child.txt"), "child\n", "utf8");
      },
    });
    assert.deepEqual(childDelivery.changedFiles, ["src/child.txt"]);
    git(repo, ["merge", "--ff-only", `wao/${parentRunId}`]);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), parentDelivery.sha);
    writeTranscript(runDir, parentRunId, deliveryEvents({
      runId: parentRunId,
      repo,
      baseCommit,
      deliveryCommit: parentDelivery.sha,
      changedFiles: parentDelivery.changedFiles,
      prefix: rootLineagePrefix(parentRunId),
    }));
    writeTranscript(runDir, childRunId, deliveryEvents({
      runId: childRunId,
      repo,
      baseCommit: parentDelivery.sha,
      deliveryCommit: childDelivery.sha,
      changedFiles: childDelivery.changedFiles,
      prefix: continuationPrefix(parentRunId, repo),
    }));

    const r = await runCli(() => runsDeliveryCommand(
      ["land", childRunId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 0, "incremental child lands when parent is landed");
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.status, "staged");
    assert.deepEqual(parsed.changedFiles, ["src/child.txt"]);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), parentDelivery.sha, "HEAD stays at landed parent");
    assert.deepEqual(stagedFiles(repo), ["src/child.txt"], "only incremental child diff staged");
    assert.equal(readFileSync(join(repo, "src", "parent.txt"), "utf8"), "parent\n");
    assert.equal(readFileSync(join(repo, "src", "child.txt"), "utf8"), "child\n");
    assertNoTargetResidue(repo);
  }
});

test("land cumulative continuation child: parent already landed (trailer or ancestry) refuses parent_already_landed", async () => {
  const parentRunId = "run_land_parent_cum";
  const childRunId = "run_land_child_cum";

  // Parent adopted via trailer on target history.
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const parentDelivery = makeDeliveryCommit(repo, {
      runId: parentRunId,
      write: (r) => {
        mkdirSync(join(r, "src"), { recursive: true });
        writeFileSync(join(r, "src", "parent.txt"), "parent\n", "utf8");
      },
    });
    const childDelivery = makeDeliveryCommit(repo, {
      runId: childRunId,
      baseRef: baseCommit,
      write: (r) => {
        mkdirSync(join(r, "src"), { recursive: true });
        writeFileSync(join(r, "src", "parent.txt"), "parent\n", "utf8");
        writeFileSync(join(r, "src", "child.txt"), "child\n", "utf8");
      },
    });
    git(repo, ["commit", "--allow-empty", "-m", "Adopt parent delivery", "-m", `WAO-Adopted-From: ${parentRunId}`]);
    const adoptedHead = git(repo, ["rev-parse", "HEAD"]);
    writeTranscript(runDir, parentRunId, deliveryEvents({
      runId: parentRunId,
      repo,
      baseCommit,
      deliveryCommit: parentDelivery.sha,
      changedFiles: parentDelivery.changedFiles,
      prefix: rootLineagePrefix(parentRunId),
    }));
    writeTranscript(runDir, childRunId, deliveryEvents({
      runId: childRunId,
      repo,
      baseCommit,
      deliveryCommit: childDelivery.sha,
      changedFiles: childDelivery.changedFiles,
      prefix: continuationPrefix(parentRunId, repo),
    }));

    const r = await runCli(() => runsDeliveryCommand(
      ["land", childRunId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1, "parent_already_landed exits 1");
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.status, "refused");
    assert.equal(parsed.code, "parent_already_landed");
    assert.equal(parsed.runId, childRunId);
    assert.equal(parsed.deliveryCommit, childDelivery.sha);
    assert.equal(parsed.parentRunId, parentRunId);
    assert.equal(parsed.parentDeliveryCommit, parentDelivery.sha);
    assert.equal(parsed.landedCommit, adoptedHead);
    assert.match(parsed.message, /cumulative candidates/);
    assert.ok(
      parsed.message.includes(`git diff --binary ${parentDelivery.sha} ${childDelivery.sha} | git apply --index`),
      "message directs the Lead to the incremental diff command",
    );
    assert.equal(git(repo, ["rev-parse", "HEAD"]), adoptedHead, "target untouched");
    assert.equal(statusPorcelain(repo).length, 0, "target clean (no double apply)");
    assertNoTargetResidue(repo);
  }

  // Parent landed by ancestry on target branch.
  {
    const { repo, runDir, baseCommit } = makeRepo();
    const parentDelivery = makeDeliveryCommit(repo, {
      runId: parentRunId,
      write: (r) => writeFileSync(join(r, "README.md"), "# base\nparent anc\n", "utf8"),
    });
    const childDelivery = makeDeliveryCommit(repo, {
      runId: childRunId,
      baseRef: baseCommit,
      write: (r) => writeFileSync(join(r, "README.md"), "# base\nparent anc\nchild\n", "utf8"),
    });
    git(repo, ["merge", "--ff-only", `wao/${parentRunId}`]);
    const parentHead = git(repo, ["rev-parse", "HEAD"]);
    writeTranscript(runDir, parentRunId, deliveryEvents({
      runId: parentRunId,
      repo,
      baseCommit,
      deliveryCommit: parentDelivery.sha,
      changedFiles: parentDelivery.changedFiles,
      prefix: rootLineagePrefix(parentRunId),
    }));
    writeTranscript(runDir, childRunId, deliveryEvents({
      runId: childRunId,
      repo,
      baseCommit,
      deliveryCommit: childDelivery.sha,
      changedFiles: childDelivery.changedFiles,
      prefix: continuationPrefix(parentRunId, repo),
    }));

    const r = await runCli(() => runsDeliveryCommand(
      ["land", childRunId, "--cwd", repo, "--run-dir", runDir, "--format", "json"], {},
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.status, "refused");
    assert.equal(parsed.code, "parent_already_landed");
    assert.equal(parsed.parentDeliveryCommit, parentDelivery.sha);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), parentHead);
    assert.equal(statusPorcelain(repo).length, 0);
  }
});

// ===== 9. inherited Git location env cannot hijack landing =====

test("land with inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE uses the authorized repo and leaves alternate index/repo untouched", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_env_hijack";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nenv hijack safe\n", "utf8"),
  });
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));

  const otherRepo = copyGitRepo(base.dir, "wao-land-other-");
  scratchDirs.push(otherRepo);
  const otherHead = git(otherRepo, ["rev-parse", "HEAD"]);

  const altIndex = join(runDir, "alternate.index");
  copyFileSync(join(repo, ".git", "index"), altIndex);
  const altIndexBefore = readFileSync(altIndex);

  const r = await withProcessEnv({
    GIT_DIR: join(otherRepo, ".git"),
    GIT_WORK_TREE: otherRepo,
    GIT_INDEX_FILE: altIndex,
  }, () => runCli(() => runsDeliveryCommand(
    ["land", runId, "-m", "Land under polluted env", "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  )));

  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0, "landing succeeds despite inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE");
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.status, "committed");
  assert.equal(git(repo, ["rev-parse", "HEAD"]), parsed.landedCommit, "authorized repo advanced");
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "# base\nenv hijack safe\n");
  assert.equal(statusPorcelain(repo).length, 0, "authorized repo clean");
  assert.equal(git(otherRepo, ["rev-parse", "HEAD"]), otherHead, "other repo HEAD untouched");
  assert.equal(gitRaw(otherRepo, ["--no-optional-locks", "status", "--porcelain=v1"]).trim(), "", "other repo clean");
  assert.equal(readFileSync(altIndex).equals(altIndexBefore), true, "alternate index not polluted");
});

// ===== 10. commit-msg hook cannot strip trailers =====

test("land ignores commit-msg hook (plumbing commit-tree) and preserves trailers", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const runId = "run_land_hook";
  const delivery = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nhook safe\n", "utf8"),
  });
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: delivery.sha, changedFiles: delivery.changedFiles,
  }));

  const hookPath = join(repo, ".git", "hooks", "commit-msg");
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  writeFileSync(
    hookPath,
    "#!/bin/sh\necho ran > .git/commit-msg-hook-ran\nexit 1\n",
    "utf8",
  );
  try { chmodSync(hookPath, 0o755); } catch { /* Windows best effort */ }
  const marker = join(repo, ".git", "commit-msg-hook-ran");

  const r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "-m", "Land despite hook", "--cwd", repo, "--run-dir", runDir, "--format", "json"],
    {},
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0, "plumbing commit-tree does not run commit-msg hook");
  assert.equal(existsSync(marker), false, "commit-msg hook was never invoked");
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.status, "committed");
  const message = gitRaw(repo, ["log", "-1", "--format=%B"]);
  assert.ok(message.includes("Land despite hook"));
  assert.ok(message.includes(`WAO-Adopted-From: ${runId}`), "adoption trailer intact");
  assert.ok(message.includes(`WAO-Original-Delivery: ${delivery.sha}`), "original delivery trailer intact");
  assert.equal(messageDeclaresAdoption(message, runId), true);
  assert.equal((await queryRunAdoption({ repoRoot: repo, runId })).status, "found");
});

// ===== 11. strict CLI flags + JSON/text output =====

test("land CLI flags: strict rejection of unknown/conflicting/malformed message args before any service call", async () => {
  const { repo, runDir } = makeRepo();
  const config = { runDir };
  const runId = "run_land_flags";
  const sha = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const okResult = {
    status: "staged", runId, deliveryCommit: sha, branch: "main", headCommit: sha2, changedFiles: ["README.md"],
  };
  const messageFile = join(runDir, "msg.txt");
  writeFileSync(messageFile, "message text\n", "utf8");
  const emptyFile = join(runDir, "empty.txt");
  writeFileSync(emptyFile, "  \n\n", "utf8");
  const badUtf8File = join(runDir, "bad-utf8.txt");
  writeFileSync(badUtf8File, Buffer.from([0xff, 0xfe, 0x80, 0x0a]));
  const nulFile = join(runDir, "nul.txt");
  writeFileSync(nulFile, Buffer.from("hello\0world", "utf8"));

  const cases = [
    [["land", runId, "--bogus", "--cwd", repo], /unknown flag/],
    [["land", runId, "-x", "--cwd", repo], /unknown flag/],
    [["land", runId, "-m", "x", "--no-commit", "--cwd", repo], /cannot be combined/],
    [["land", runId, "-m", "x", "--message-file", messageFile, "--cwd", repo], /mutually exclusive/],
    [["land", runId, "--no-commit", "--message-file", messageFile, "--cwd", repo], /cannot be combined/],
    [["land", "--cwd", repo], /exactly one <runId>/],
    [["land", "../bad", "--cwd", repo], /valid <runId>/],
    [["land", runId, "-m", "   ", "--cwd", repo], /must be non-empty/],
    [["land", runId, "-m", "--cwd", repo], /requires a value/],
    [["land", runId, "-m", "-m", "--cwd", repo], /requires a value/],
    [["land", runId, "-m", "hello\0world", "--cwd", repo], /NUL/],
    [["land", runId, "--format", "yaml", "--cwd", repo], /only supports 'json'/],
    [["land", runId, "--message-file", emptyFile, "--cwd", repo], /non-empty UTF-8/],
    [["land", runId, "--message-file", badUtf8File, "--cwd", repo], /valid UTF-8/],
    [["land", runId, "--message-file", nulFile, "--cwd", repo], /NUL/],
    [["land", runId, "--message-file", join(runDir, "missing.txt"), "--cwd", repo], /could not be read/],
    [["land", runId, "-m", `Land\n\nWAO-Adopted-From: run_other_foreign`, "--cwd", repo], /foreign WAO-Adopted-From/],
  ];
  for (const [args, pattern] of cases) {
    const svc = stubService(okResult);
    await assert.rejects(
      () => runsDeliveryCommand(args, config, { landRunDeliveryFn: svc }),
      pattern,
      `args should be rejected: ${JSON.stringify(args)}`,
    );
    assert.equal(svc.calls.length, 0, `service must not be called: ${JSON.stringify(args)}`);
  }
});

test("land CLI --format json: service args, exit codes, foreign Original-Delivery rejection, and rendering", async () => {
  const { repo, runDir, baseCommit } = makeRepo();
  const config = { runDir };
  const runId = "run_land_cli_wire";
  const deliveryCommit = "c".repeat(40);
  const headCommit = "d".repeat(40);
  const landedCommit = "e".repeat(40);
  const expectedRoot = proveWorkspaceRoot(repo).root;
  assert.equal(proveLandingWorkspaceRoot(repo), expectedRoot);

  let svc = stubService({
    status: "staged", runId, deliveryCommit, branch: "main", headCommit, changedFiles: ["README.md", "src/a.txt"],
  });
  let r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--format", "json"], config, { landRunDeliveryFn: svc },
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(JSON.parse(r.out), {
    status: "staged", runId, deliveryCommit, branch: "main", headCommit, changedFiles: ["README.md", "src/a.txt"],
  });
  assert.deepEqual(svc.calls, [{
    runId,
    runDir: resolve(runDir),
    authorizedWorkspaceRoot: expectedRoot,
    noCommit: true,
  }]);

  svc = stubService({
    status: "staged", runId, deliveryCommit, branch: "main", headCommit, changedFiles: ["README.md"],
  });
  r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--no-commit", "--cwd", repo], config, { landRunDeliveryFn: svc },
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0);
  assert.equal(svc.calls[0].noCommit, true);
  assert.equal(svc.calls[0].commitMessage, undefined);
  assert.match(r.out, /^Run: run_land_cli_wire$/m);
  assert.match(r.out, /^Status: staged$/m);
  assert.match(r.out, /^Branch: main$/m);
  assert.match(r.out, /^HEAD: d{40}$/m);

  svc = stubService({
    status: "committed", runId, deliveryCommit, branch: "main", landedCommit, changedFiles: ["README.md"],
  });
  r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "-m", "Commit message", "--cwd", repo], config, { landRunDeliveryFn: svc },
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0);
  assert.equal(svc.calls[0].noCommit, false);
  assert.equal(svc.calls[0].commitMessage, "Commit message");
  assert.match(r.out, /^Status: committed$/m);
  assert.match(r.out, /^Landed commit: e{40}$/m);

  const messageFile = join(runDir, "message.txt");
  writeFileSync(messageFile, "Message from file\n\nBody\n", "utf8");
  svc = stubService({
    status: "committed", runId, deliveryCommit, branch: "main", landedCommit, changedFiles: ["README.md"],
  });
  r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--message-file", messageFile, "--cwd", repo, "--format", "json"], config, { landRunDeliveryFn: svc },
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0);
  assert.equal(svc.calls[0].noCommit, false);
  assert.equal(svc.calls[0].commitMessage, "Message from file\n\nBody\n");
  assert.equal(JSON.parse(r.out).status, "committed");

  svc = stubService({
    status: "already_landed", runId, deliveryCommit, branch: "main", landedCommit,
  });
  r = await runCli(() => runsDeliveryCommand(
    ["land", runId, "--cwd", repo, "--format", "json"], config, { landRunDeliveryFn: svc },
  ));
  assert.equal(r.error, null);
  assert.equal(r.exitCode, 0);
  assert.equal(JSON.parse(r.out).status, "already_landed");

  for (const [result, expectedCode] of [
    [{ status: "conflict", code: "cherry_pick_conflict", runId, deliveryCommit, branch: "main", conflictFiles: ["conflict.txt"] }, /Conflicting files: 1/],
    [{ status: "empty", code: "empty_apply", runId, deliveryCommit, branch: "main" }, /Status: empty/],
    [{ status: "refused", code: "dirty_worktree", runId, message: "target checkout working tree and index must be strictly clean before landing" }, /Refused: dirty_worktree/],
  ]) {
    svc = stubService(result);
    r = await runCli(() => runsDeliveryCommand(
      ["land", runId, "--cwd", repo], config, { landRunDeliveryFn: svc },
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1, `${result.status} exits 1`);
    assert.match(r.out, expectedCode);
    if (result.status === "refused") assert.match(r.out, /^Reason: /m);

    svc = stubService(result);
    r = await runCli(() => runsDeliveryCommand(
      ["land", runId, "--cwd", repo, "--format", "json"], config, { landRunDeliveryFn: svc },
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1);
    assert.deepEqual(JSON.parse(r.out), result);
  }

  // Foreign WAO-Original-Delivery trailer: service rejects before target writes.
  const foreign = makeDeliveryCommit(repo, {
    runId,
    write: (r) => writeFileSync(join(r, "README.md"), "# base\nforeign trailer\n", "utf8"),
  });
  writeTranscript(runDir, runId, deliveryEvents({
    runId, repo, baseCommit, deliveryCommit: foreign.sha, changedFiles: foreign.changedFiles,
  }));
  const headBefore = git(repo, ["rev-parse", "HEAD"]);
  r = await runCli(() => runsDeliveryCommand(
    [
      "land",
      runId,
      "-m",
      `Land\n\nWAO-Original-Delivery: ${"f".repeat(40)}`,
      "--cwd",
      repo,
      "--run-dir",
      runDir,
      "--format",
      "json",
    ],
    {},
  ));
  assert.notEqual(r.error, null, "foreign WAO-Original-Delivery trailer rejected");
  assert.match(String(r.error?.message ?? ""), /foreign WAO-Original-Delivery/);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(statusPorcelain(repo).length, 0);
  assertNoTargetResidue(repo);
});
