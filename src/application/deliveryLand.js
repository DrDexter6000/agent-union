// src/application/deliveryLand.js
//
// Explicit, Lead-invoked landing of an accepted WAO delivery commit onto the
// authorized target checkout (`wao runs delivery land <runId>`).
//
// CLI-only; no MCP surface. Pure Git SSOT: never pushes, never amends, never
// appends a transcript event.
//
// Pure Git plumbing pipeline (no temp worktree, no target re-cherry-pick):
//   1. prove workspace root + transcript ownership + delivery facts under a
//      stripped Git location env (GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE etc.);
//   2. verify the delivery artifact through assertDeliveryCommitInRepository;
//   3. prove target branch/head/tree pinned, no in-progress Git operation
//      (including sequencer), clean worktree/index including submodules;
//   4. idempotency (ancestry OR adoption/original-delivery trailers on HEAD),
//      proven continuation-parent guard (incremental vs cumulative), and a
//      filesystem-aware ignored-file/case/ancestor/dir-swap collision guard;
//   5. zero-side-effect dry-run with `git merge-tree --write-tree` (rerere off);
//   6. commit mode: build commit via `git commit-tree` BEFORE targets writes,
//      then CAS `git update-ref`; stage mode: leave HEAD pinned;
//   7. both modes update working tree + index via `git read-tree -m -u`
//      (zero MERGE_MSG / CHERRY_PICK_HEAD).
//
// Architectural contract:
//   - No argv parsing, no console.log, no process.exit.
//   - Does not import src/commands/*, src/mcp/*, MCP SDK, or zod.
//   - Structured Git argv only (execFileSync, never a shell command string).

import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";

import { readTranscript, validateDeliveryFacts, findState } from "../transcript.js";
import { resolveTranscriptPathDetailed } from "../projectBuckets.js";
import {
  gitProbeEnv,
  isValidRunId,
  isCanonicalCommitId,
  assertDeliveryCommitInRepository,
} from "../delivery.js";
import { messageDeclaresAdoption } from "./adoptionQuery.js";
import { determineRunSettlement } from "./runSettlement.js";
import { verifyRunWorkspaceOwnership } from "./runWorkspaceOwnership.js";
import { proveWorkspaceRoot } from "./workspaceBinding.js";
import {
  continuationFactCandidates,
  resolveContinuationParentEdge,
  SINCE_PARENT_NO_PARENT_TEXT,
  SINCE_PARENT_AMBIGUOUS_TEXT,
  SINCE_PARENT_WORKSPACE_TEXT,
  SINCE_PARENT_LINEAGE_TEXT,
} from "./continuationParentEdge.js";
import { fileNameKey } from "../platform/sameDirectory.js";

// ===== Closed sets =====

export const DELIVERY_LAND_STATUSES = Object.freeze([
  "staged",
  "committed",
  "already_landed",
  "conflict",
  "empty",
  "refused",
]);

export const DELIVERY_LAND_REFUSAL_CODES = Object.freeze([
  "workspace_not_authorized",
  "run_not_found",
  "transcript_conflict",
  "transcript_unreadable",
  "delivery_not_settled",
  "delivery_facts_invalid",
  "delivery_rejected",
  "delivery_verification_failed",
  "delivery_not_accepted",
  "terminal_not_eligible",
  "delivery_commit_invalid",
  "detached_head",
  "git_operation_in_progress",
  "dirty_worktree",
  "ignored_path_collision",
  "parent_transcript_unavailable",
  "parent_lineage_invalid",
  "parent_already_landed",
  "parent_not_landed",
  "merge_tree_failed",
  "concurrent_mutation",
]);

const ADOPTED_FROM_KEY = "WAO-Adopted-From";
const ORIGINAL_DELIVERY_KEY = "WAO-Original-Delivery";

// Same trailer paragraph convention as adoptionQuery.messageDeclaresAdoption:
// every line of the paragraph must be `Key: value` (after trailing-space trim).
const KEY_VALUE_LINE = /^[A-Za-z0-9-]+: \S/;

const IN_PROGRESS_GIT_MARKERS = Object.freeze([
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REBASE_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "sequencer",
  "rebase-merge",
  "rebase-apply",
]);

const MAX_PARENT_CHAIN_DEPTH = 64;

const TARGET_STATUS_ARGS = Object.freeze([
  "--no-optional-locks",
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
  "--ignore-submodules=none",
]);

// Mirror of delivery.js GIT_LOCATION_ENV (not exported there): the shared
// modules that call gitChildEnv() internally (proveWorkspaceRoot,
// verifyRunWorkspaceOwnership, assertDeliveryCommitInRepository,
// resolveContinuationParentEdge) cannot take an env override, so we strip these
// keys around those synchronous/awaited calls.
const GIT_LOCATION_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

// ===== Git execution (structured argv only, gitProbeEnv everywhere) =====

function gitRun(args, cwd, { input } = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitProbeEnv(),
    input,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  });
}

function gitRead(args, cwd) {
  return gitRun(["--no-optional-locks", ...args], cwd);
}

function stripGitLocationEnv() {
  const saved = [];
  for (const key of Object.keys(process.env)) {
    if (GIT_LOCATION_ENV_KEYS.has(key.toUpperCase())) {
      saved.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  return () => {
    for (const [key, value] of saved) process.env[key] = value;
  };
}

function withProbedGitEnv(fn) {
  const restore = stripGitLocationEnv();
  try {
    return fn();
  } finally {
    restore();
  }
}

async function withProbedGitEnvAsync(fn) {
  const restore = stripGitLocationEnv();
  try {
    return await fn();
  } finally {
    restore();
  }
}

/**
 * Prove the authorized landing workspace root as a Git top-level under the
 * stripped Git location env (GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE cannot
 * hijack the proof). Shared by the service and the CLI adapter.
 * @param {string} authorizedWorkspaceRoot
 * @returns {string} canonical root
 */
export function proveLandingWorkspaceRoot(authorizedWorkspaceRoot) {
  return withProbedGitEnv(() => proveWorkspaceRoot(authorizedWorkspaceRoot).root);
}

function readHead(cwd) {
  return gitRead(["rev-parse", "HEAD"], cwd).trim();
}

function readTreeOf(cwd, commitish) {
  return gitRead(["rev-parse", "--verify", "--end-of-options", `${commitish}^{tree}`], cwd).trim();
}

function isAncestor(cwd, commit, ref) {
  try {
    gitRun(
      ["--no-optional-locks", "merge-base", "--is-ancestor", "--end-of-options", commit, ref],
      cwd,
    );
    return true;
  } catch (err) {
    if (err && err.status === 1) return false;
    throw err;
  }
}

// ===== Trailer matching / formatting =====

const rtrimLine = (line) => line.replace(/[ \t]+$/, "");
const isBlankLine = (line) => rtrimLine(line).length === 0;

/** True when `wantedLine` appears verbatim in a valid Key: value paragraph. */
function messageHasTrailerLine(message, wantedLine) {
  if (typeof message !== "string" || typeof wantedLine !== "string" || wantedLine.length === 0) return false;
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (rtrimLine(lines[i]) !== wantedLine) continue;
    let start = i;
    while (start > 0 && !isBlankLine(lines[start - 1])) start -= 1;
    let end = i;
    while (end + 1 < lines.length && !isBlankLine(lines[end + 1])) end += 1;
    let allKeyValue = true;
    for (let j = start; j <= end; j += 1) {
      if (!KEY_VALUE_LINE.test(rtrimLine(lines[j]))) {
        allKeyValue = false;
        break;
      }
    }
    if (allKeyValue) return true;
  }
  return false;
}

/**
 * Whether the commit message carries a valid `WAO-Original-Delivery: <sha>`
 * trailer paragraph. Pure helper; same paragraph rule as adoptionQuery.
 * @param {string} message
 * @param {string} deliveryCommit
 * @returns {boolean}
 */
export function messageDeclaresOriginalDelivery(message, deliveryCommit) {
  if (typeof deliveryCommit !== "string" || deliveryCommit.length === 0) return false;
  return messageHasTrailerLine(message, `${ORIGINAL_DELIVERY_KEY}: ${deliveryCommit}`);
}

/**
 * Validate a landing commit message before any Git work.
 * Rejects empty/whitespace-only text, NUL bytes, and any valid trailer
 * paragraph carrying a foreign WAO-Adopted-From / WAO-Original-Delivery
 * value. When deliveryCommit is null only WAO-Adopted-From values are checked.
 * Pure; returns a diagnostic string or null.
 * @param {string} message
 * @param {{ runId: string, deliveryCommit?: string|null }} facts
 * @returns {string|null}
 */
export function commitMessageProblem(message, { runId, deliveryCommit = null } = {}) {
  if (typeof message !== "string") return "commit message must be a string";
  if (message.includes("\0")) return "commit message must not contain NUL bytes";
  if (message.trim().length === 0) return "commit message must be non-empty";
  for (const raw of message.replace(/\r\n/g, "\n").split("\n")) {
    const line = rtrimLine(raw);
    const sep = line.indexOf(": ");
    if (sep === -1) continue;
    const key = line.slice(0, sep);
    if (key !== ADOPTED_FROM_KEY && key !== ORIGINAL_DELIVERY_KEY) continue;
    const value = line.slice(sep + 2);
    if (value.length === 0) continue;
    if (key === ADOPTED_FROM_KEY && value !== runId) {
      return "commit message contains a foreign WAO-Adopted-From trailer";
    }
    if (deliveryCommit !== null && key === ORIGINAL_DELIVERY_KEY && value !== deliveryCommit) {
      return "commit message contains a foreign WAO-Original-Delivery trailer";
    }
  }
  return null;
}

/**
 * Format a landing commit message with automatic adoption trailers.
 *
 * Normalizes CRLF to LF, trims trailing blank lines, and appends the missing
 * `WAO-Adopted-From: <runId>` / `WAO-Original-Delivery: <deliveryCommit>`
 * lines in a valid trailer paragraph (lines already present verbatim in a
 * valid trailer paragraph are skipped). Compatible with
 * adoptionQuery.messageDeclaresAdoption.
 *
 * @param {string} message
 * @param {{ runId: string, deliveryCommit: string }} facts
 * @returns {string}
 */
export function appendAdoptionTrailers(message, { runId, deliveryCommit }) {
  if (typeof message !== "string") {
    throw new TypeError("appendAdoptionTrailers: message must be a string");
  }
  if (!isValidRunId(runId)) {
    throw new Error("appendAdoptionTrailers: invalid runId");
  }
  if (!isCanonicalCommitId(deliveryCommit)) {
    throw new Error("appendAdoptionTrailers: invalid deliveryCommit");
  }
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && isBlankLine(lines[lines.length - 1])) lines.pop();
  const body = lines.join("\n");

  const missing = [];
  if (!messageDeclaresAdoption(body, runId)) missing.push(`${ADOPTED_FROM_KEY}: ${runId}`);
  if (!messageDeclaresOriginalDelivery(body, deliveryCommit)) {
    missing.push(`${ORIGINAL_DELIVERY_KEY}: ${deliveryCommit}`);
  }
  if (missing.length === 0) return body;

  let lastParagraphStart = lines.length;
  while (lastParagraphStart > 0 && !isBlankLine(lines[lastParagraphStart - 1])) {
    lastParagraphStart -= 1;
  }
  const lastParagraph = lines.slice(lastParagraphStart);
  // A single-paragraph subject line (starting at line 0) is NEVER a trailer
  // paragraph — Conventional Commit subjects like `feat: ...` match Key: value
  // and must still get a blank line before the trailer paragraph.
  const lastIsValidTrailer = lastParagraphStart > 0
    && lastParagraph.length > 0
    && lastParagraph.every((line) => !isBlankLine(line) && KEY_VALUE_LINE.test(rtrimLine(line)));

  let outLines;
  if (body.length === 0) {
    outLines = [...missing];
  } else if (lastIsValidTrailer) {
    outLines = [...lines, ...missing];
  } else {
    outLines = [...lines, "", ...missing];
  }
  return outLines.join("\n");
}

// ===== Landing probes =====

function refused(runId, code, message, extra = {}) {
  return { status: "refused", code, runId, message, ...extra };
}

function findTrailerMatch(cwd, runId, deliveryCommit) {
  const out = gitRead(
    [
      "log",
      "--fixed-strings",
      `--grep=${ADOPTED_FROM_KEY}: ${runId}`,
      `--grep=${ORIGINAL_DELIVERY_KEY}: ${deliveryCommit}`,
      "--format=%H",
      "--end-of-options",
      "HEAD",
      "--",
    ],
    cwd,
  );
  const candidates = String(out)
    .split("\n")
    .map((line) => line.trim())
    .filter(isCanonicalCommitId);
  for (const sha of candidates) {
    const message = gitRead(["log", "-1", "--format=%B", "--end-of-options", sha], cwd);
    if (
      messageDeclaresAdoption(String(message), runId)
      || messageDeclaresOriginalDelivery(String(message), deliveryCommit)
    ) {
      return sha;
    }
  }
  return null;
}

function findLandedCommit(cwd, runId, deliveryCommit) {
  const ancestor = isAncestor(cwd, deliveryCommit, "HEAD");
  const trailerCommit = findTrailerMatch(cwd, runId, deliveryCommit);
  if (trailerCommit !== null) return trailerCommit;
  return ancestor ? deliveryCommit : null;
}

function extractRunDeliveryInfo(events, runId) {
  if (!Array.isArray(events)) return { deliveryCommit: null, baseCommit: null };
  const facts = validateDeliveryFacts(events, {
    expectedRunId: runId,
    allowVerificationPending: true,
  });
  let deliveryCommit = isCanonicalCommitId(facts?.deliveryCommit) ? facts.deliveryCommit : null;
  let baseCommit = facts?.latestRef?.baseCommit ?? facts?.createdRef?.baseCommit ?? null;
  if (!isCanonicalCommitId(baseCommit)) baseCommit = null;
  for (const event of events) {
    if (!event || event.runId !== runId) continue;
    for (const candidate of [event.delivery?.deliveryCommit, event.deliveryCommit]) {
      if (isCanonicalCommitId(candidate)) deliveryCommit = candidate;
    }
    if (baseCommit === null) {
      for (const candidate of [event.delivery?.baseCommit]) {
        if (isCanonicalCommitId(candidate)) baseCommit = candidate;
      }
    }
  }
  return { deliveryCommit, baseCommit };
}

function classifyParentEdgeFailure(err, { runDir, currentEvents, currentRunId, factEvent }) {
  const message = String(err?.message ?? "");
  if (
    message === SINCE_PARENT_AMBIGUOUS_TEXT
    || message === SINCE_PARENT_LINEAGE_TEXT
    || message === SINCE_PARENT_WORKSPACE_TEXT
  ) {
    return { code: "parent_lineage_invalid", message };
  }
  if (message === SINCE_PARENT_NO_PARENT_TEXT) {
    const parentRunId = factEvent?.parentRunId;
    const shapeOk = currentEvents?.[0] === factEvent
      && typeof parentRunId === "string"
      && isValidRunId(parentRunId)
      && parentRunId !== currentRunId
      && typeof factEvent.rootRunId === "string"
      && isValidRunId(factEvent.rootRunId);
    if (shapeOk) {
      try {
        const resolved = resolveTranscriptPathDetailed(runDir, parentRunId);
        if (!resolved.found || resolved.conflict || resolved.unreadable || resolved.incomplete) {
          return {
            code: "parent_transcript_unavailable",
            message: `parent run ${parentRunId} transcript is unavailable`,
            parentRunId,
          };
        }
      } catch {
        return {
          code: "parent_transcript_unavailable",
          message: `parent run ${parentRunId} transcript is unavailable`,
          parentRunId,
        };
      }
    }
    return { code: "parent_lineage_invalid", message };
  }
  return { code: "parent_lineage_invalid", message: message || "continuation lineage proof failed" };
}

async function checkContinuationParents({
  events,
  runId,
  runDir,
  repoRoot,
  baseCommit,
  deliveryCommit,
  branch,
}) {
  if (continuationFactCandidates(events, runId).length === 0) return null;

  let currentRunId = runId;
  let currentEvents = events;
  let currentBaseCommit = baseCommit;
  const visited = new Set([runId]);
  let depth = 0;

  for (;;) {
    const candidates = continuationFactCandidates(currentEvents, currentRunId);
    if (candidates.length === 0) return null;
    const invalid = (message, extra = {}) => refused(
      runId,
      "parent_lineage_invalid",
      message,
      { deliveryCommit, branch, ...extra },
    );
    if (candidates.length > 1) {
      return invalid(`ambiguous continuation facts for run ${currentRunId} (expected exactly one bound continuation fact)`);
    }
    if (depth >= MAX_PARENT_CHAIN_DEPTH) {
      return invalid(`continuation parent chain exceeds ${MAX_PARENT_CHAIN_DEPTH} hops`);
    }
    depth += 1;
    const factEvent = candidates[0];

    let parentEdge;
    try {
      parentEdge = await withProbedGitEnvAsync(() => resolveContinuationParentEdge({
        runId: currentRunId,
        events: currentEvents,
        runDir,
        authorizedWorkspaceRoot: repoRoot,
      }));
    } catch (err) {
      const failure = classifyParentEdgeFailure(err, {
        runDir,
        currentEvents,
        currentRunId,
        factEvent,
      });
      return refused(runId, failure.code, failure.message, {
        deliveryCommit,
        branch,
        ...(failure.parentRunId ? { parentRunId: failure.parentRunId } : {}),
      });
    }

    const { parentRunId, parentEvents } = parentEdge;
    if (visited.has(parentRunId)) {
      return invalid(`continuation parent chain contains a cycle at run ${parentRunId}`, { parentRunId });
    }
    visited.add(parentRunId);
    const parentInfo = extractRunDeliveryInfo(parentEvents, parentRunId);

    if (parentInfo.deliveryCommit !== null) {
      const landedCommit = findLandedCommit(repoRoot, parentRunId, parentInfo.deliveryCommit);
      if (currentBaseCommit === parentInfo.deliveryCommit) {
        // Incremental child: parent already accepted/landed, child branches off
        // the parent delivery commit.
        if (landedCommit === null) {
          return refused(
            runId,
            "parent_not_landed",
            `parent run ${parentRunId} delivery ${parentInfo.deliveryCommit} is not landed in ${branch};`
            + " land the parent run first so its files are not missed",
            {
              deliveryCommit,
              branch,
              parentRunId,
              parentDeliveryCommit: parentInfo.deliveryCommit,
            },
          );
        }
        return null;
      }
      // Cumulative child: same lineage base, parent's changes are contained in
      // this child's diff.
      if (landedCommit !== null) {
        return {
          status: "refused",
          code: "parent_already_landed",
          runId,
          deliveryCommit,
          branch,
          parentRunId,
          parentDeliveryCommit: parentInfo.deliveryCommit,
          landedCommit,
          message:
            `parent run ${parentRunId} delivery ${parentInfo.deliveryCommit} is already landed in ${branch}`
            + ` (${landedCommit}); continuation deliveries are cumulative candidates —`
            + " apply only the incremental diff:"
            + ` git diff --binary ${parentInfo.deliveryCommit} ${deliveryCommit} | git apply --index`,
        };
      }
      currentBaseCommit = parentInfo.baseCommit;
    } else {
      currentBaseCommit = null;
    }

    currentRunId = parentRunId;
    currentEvents = parentEvents;
  }
}

function lstatOrNull(fullPath) {
  try {
    return lstatSync(fullPath);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

function isGitIgnoredPath(repoRoot, relPath) {
  try {
    gitRun(["--no-optional-locks", "check-ignore", "-q", "--", relPath], repoRoot);
    return true;
  } catch (err) {
    if (err && err.status === 1) return false;
    throw err;
  }
}

/**
 * Filesystem-aware collision check against the ACTUAL result tree diff paths:
 * exact ignored path, Windows/case-insensitive alias, ignored ancestor regular
 * file (parent prefix), and file-vs-ignored-directory swap.
 * @returns {string[]} colliding result paths (sorted)
 */
function findIgnoredCollisions({ repoRoot, resultPaths }) {
  if (resultPaths.length === 0) return [];
  const out = gitRun(
    ["--no-optional-locks", "ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
    repoRoot,
  );
  const ignored = out.split("\0").filter((p) => p.length > 0);
  const ignoredKeys = new Set(ignored.map((p) => fileNameKey(p)));
  const collisions = new Set();

  for (const resultPath of resultPaths) {
    const resultKey = fileNameKey(resultPath);
    if (ignoredKeys.has(resultKey)) {
      collisions.add(resultPath);
      continue;
    }
    const fullResult = resolve(repoRoot, resultPath);
    const st = lstatOrNull(fullResult);
    if (st !== null && st.isDirectory()) {
      const prefix = resultKey.endsWith("/") ? resultKey : `${resultKey}/`;
      let hasIgnoredChildren = false;
      for (const key of ignoredKeys) {
        if (key.startsWith(prefix)) {
          hasIgnoredChildren = true;
          break;
        }
      }
      if (hasIgnoredChildren || isGitIgnoredPath(repoRoot, resultPath)) {
        collisions.add(resultPath);
        continue;
      }
    }
    const parts = resultPath.split("/");
    let ancestorFileCollision = false;
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join("/");
      if (!ignoredKeys.has(fileNameKey(ancestor))) continue;
      const ancestorStat = lstatOrNull(resolve(repoRoot, ancestor));
      if (ancestorStat !== null && !ancestorStat.isDirectory()) {
        ancestorFileCollision = true;
        break;
      }
    }
    if (ancestorFileCollision) collisions.add(resultPath);
  }
  return [...collisions].sort();
}

function runMergeTreeDryRun({ repoRoot, baseCommit, headBefore, deliveryCommit, runId, branch }) {
  let out;
  try {
    out = gitRun(
      [
        "-c",
        "rerere.enabled=false",
        "merge-tree",
        "--write-tree",
        "--name-only",
        "-z",
        `--merge-base=${baseCommit}`,
        "--end-of-options",
        headBefore,
        deliveryCommit,
      ],
      repoRoot,
    );
  } catch (err) {
    if (!err || err.status !== 1) {
      const detail = err && Number.isInteger(err.status) ? `exit ${err.status}` : "git error";
      return {
        refusal: refused(
          runId,
          "merge_tree_failed",
          `git merge-tree failed without a conflict (${detail})`,
          { deliveryCommit, branch },
        ),
      };
    }
    const raw = typeof err.stdout === "string"
      ? err.stdout
      : (err.stdout ? Buffer.from(err.stdout).toString("utf8") : "");
    const tokens = raw.split("\0");
    const conflictFiles = [];
    for (const token of tokens.slice(1)) {
      if (token.length === 0) break;
      conflictFiles.push(token);
    }
    return {
      conflict: {
        status: "conflict",
        code: "cherry_pick_conflict",
        runId,
        deliveryCommit,
        branch,
        conflictFiles: conflictFiles.sort(),
      },
    };
  }
  const first = out.split("\0")[0] ?? "";
  const treeSha = first.trim();
  if (!isCanonicalCommitId(treeSha)) {
    return {
      refusal: refused(
        runId,
        "merge_tree_failed",
        "git merge-tree returned a non-canonical result tree id",
        { deliveryCommit, branch },
      ),
    };
  }
  return { treeSha };
}

function listTreeDiffPaths(cwd, oldTreeExpr, newTree) {
  const out = gitRead(
    [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      "--end-of-options",
      oldTreeExpr,
      newTree,
    ],
    cwd,
  );
  return out.split("\0").filter((p) => p.length > 0);
}

function readAttachedBranchFullRef(cwd) {
  try {
    const full = gitRead(["symbolic-ref", "HEAD"], cwd).trim();
    if (!full.startsWith("refs/heads/")) return null;
    const branch = full.slice("refs/heads/".length);
    return branch.length > 0 ? { fullBranchRef: full, branch } : null;
  } catch {
    return null;
  }
}

function findInProgressGitOperation(cwd) {
  for (const marker of IN_PROGRESS_GIT_MARKERS) {
    const raw = gitRead(["rev-parse", "--git-path", marker], cwd).trim();
    if (raw.length === 0) continue;
    const full = raw.match(/^[A-Za-z]:[\\/]|^\//) ? raw : resolve(cwd, raw);
    if (lstatOrNull(full) !== null) return marker;
  }
  return null;
}

function recheckTargetForApply({
  repoRoot,
  runId,
  deliveryCommit,
  branch,
  fullBranchRef,
  headBefore,
  resultPaths,
}) {
  const extra = { deliveryCommit, branch };
  const refInfo = readAttachedBranchFullRef(repoRoot);
  if (refInfo === null || refInfo.fullBranchRef !== fullBranchRef) {
    return refused(
      runId,
      "concurrent_mutation",
      "target branch changed during landing preflight; retry",
      extra,
    );
  }
  if (readHead(repoRoot) !== headBefore) {
    return refused(
      runId,
      "concurrent_mutation",
      "target HEAD changed during landing preflight; retry",
      extra,
    );
  }
  const operation = findInProgressGitOperation(repoRoot);
  if (operation !== null) {
    return refused(
      runId,
      "git_operation_in_progress",
      `target checkout has an in-progress Git operation (${operation})`,
      { ...extra, operation },
    );
  }
  if (gitRun(TARGET_STATUS_ARGS, repoRoot).length !== 0) {
    return refused(
      runId,
      "dirty_worktree",
      "target checkout working tree and index must be strictly clean before landing",
      extra,
    );
  }
  const collisions = findIgnoredCollisions({ repoRoot, resultPaths });
  if (collisions.length > 0) {
    return refused(
      runId,
      "ignored_path_collision",
      `delivery touches paths that collide with ignored files in the target checkout: ${collisions.join(", ")}`,
      { ...extra, paths: collisions },
    );
  }
  return null;
}

function readCommittedMessage(cwd, commit) {
  return gitRead(["log", "-1", "--format=%B", "--end-of-options", commit], cwd);
}

// ===== Public service =====

/**
 * Land an accepted WAO delivery commit onto the authorized target checkout.
 *
 * @param {object} input
 * @param {string} input.runId
 * @param {string} input.runDir
 * @param {string} input.authorizedWorkspaceRoot
 * @param {string} [input.commitMessage]
 * @param {boolean} [input.noCommit] — default true (stage only); false commits
 *   with automatic adoption trailers appended to commitMessage.
 * @returns {Promise<object>} one of DELIVERY_LAND_STATUSES result shapes
 */
export async function landRunDelivery({
  runId,
  runDir,
  authorizedWorkspaceRoot,
  commitMessage,
  noCommit = true,
}) {
  if (!isValidRunId(runId)) {
    throw new Error("landRunDelivery: invalid runId");
  }
  if (typeof runDir !== "string" || runDir.length === 0) {
    throw new Error("landRunDelivery: runDir must be a non-empty string");
  }
  if (typeof noCommit !== "boolean") {
    throw new Error("landRunDelivery: noCommit must be a boolean");
  }
  if (noCommit === false) {
    if (typeof commitMessage !== "string" || commitMessage.trim().length === 0) {
      throw new Error("landRunDelivery: commitMessage must be non-empty when noCommit is false");
    }
    const earlyProblem = commitMessageProblem(commitMessage, { runId });
    if (earlyProblem !== null) throw new Error(`landRunDelivery: ${earlyProblem}`);
  } else if (commitMessage !== undefined) {
    throw new Error("landRunDelivery: commitMessage requires noCommit === false");
  }

  // 1. Authorized workspace root proved under the stripped Git location env.
  if (typeof authorizedWorkspaceRoot !== "string" || authorizedWorkspaceRoot.length === 0) {
    return refused(runId, "workspace_not_authorized", "authorizedWorkspaceRoot is required");
  }
  let repoRoot;
  try {
    repoRoot = proveLandingWorkspaceRoot(authorizedWorkspaceRoot);
  } catch (err) {
    return refused(
      runId,
      "workspace_not_authorized",
      `authorized workspace is not a valid Git checkout (${err?.message ?? "unprovable"})`,
    );
  }

  // 2. Resolve + read the host-owned transcript.
  let resolved;
  try {
    resolved = resolveTranscriptPathDetailed(runDir, runId);
  } catch (err) {
    return refused(
      runId,
      "transcript_unreadable",
      `run transcript could not be resolved (${err?.message ?? "unreadable"})`,
    );
  }
  if (resolved.conflict) {
    return refused(runId, "transcript_conflict", "run transcript has multiple conflicting copies");
  }
  if (resolved.unreadable || resolved.incomplete) {
    return refused(runId, "transcript_unreadable", "run transcript is unreadable or incompletely enumerated");
  }
  if (!resolved.found) {
    return refused(runId, "run_not_found", "run transcript was not found");
  }
  let events;
  try {
    events = await readTranscript(resolved.path);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return refused(runId, "run_not_found", "run transcript was not found");
    }
    return refused(runId, "transcript_unreadable", "run transcript could not be read");
  }
  if (!Array.isArray(events)) {
    return refused(runId, "transcript_unreadable", "run transcript is malformed");
  }

  // 3. Workspace ownership (same authority check as repackage / review),
  //    evaluated under the stripped Git location env.
  try {
    withProbedGitEnv(() => verifyRunWorkspaceOwnership(events, repoRoot, runId));
  } catch (err) {
    return refused(
      runId,
      "workspace_not_authorized",
      `run workspace ownership does not authorize this workspace (${err?.message ?? "ownership proof failed"})`,
    );
  }

  // 4. Delivery facts + settlement + terminal eligibility + acceptance +
  //    effective verification + artifact proof.
  const facts = validateDeliveryFacts(events, { expectedRunId: runId });
  const settlement = determineRunSettlement(events, runId);
  if (facts.code === "delivery_malformed") {
    return refused(
      runId,
      "delivery_facts_invalid",
      `durable delivery facts are malformed (${facts.error ?? "malformed"})`,
    );
  }
  if (settlement.status !== "settled" || settlement.reason !== "delivery_settled") {
    return refused(
      runId,
      "delivery_not_settled",
      `delivery is not settled (${settlement.status}/${settlement.reason})`,
      { settlementStatus: settlement.status, settlementReason: settlement.reason },
    );
  }
  if (!facts.valid) {
    return refused(
      runId,
      "delivery_facts_invalid",
      `durable delivery facts are invalid (${facts.error ?? facts.code ?? "invalid"})`,
    );
  }

  const boundEvents = events.filter((event) => event && event.runId === runId);
  const terminalState = findState(boundEvents);
  const recoveryEligible = terminalState === "failed" && facts.recoveryAcceptable === true;
  if (terminalState !== "completed" && !recoveryEligible) {
    return refused(
      runId,
      "terminal_not_eligible",
      `run terminal state is ${terminalState}; landing requires completed (or a recovery-eligible failed run)`,
      { terminalState },
    );
  }

  const decision = facts.decisionEvent;
  if (decision && decision.type === "run.delivery_rejected") {
    return refused(
      runId,
      "delivery_rejected",
      "delivery was rejected by the Lead; only an accepted delivery can be landed",
    );
  }
  if (facts.effectiveVerificationStatus === "failed") {
    return refused(
      runId,
      "delivery_verification_failed",
      "delivery effective verification failed; only an accepted verified delivery can be landed",
    );
  }
  if (!decision || decision.type !== "run.delivery_accepted" || decision.runId !== runId) {
    return refused(
      runId,
      "delivery_not_accepted",
      "delivery has no bound Lead acceptance decision yet (pending)",
    );
  }

  let artifactProof;
  try {
    artifactProof = withProbedGitEnv(() => assertDeliveryCommitInRepository({
      repoRoot,
      deliveryRef: facts.createdRef,
    }));
  } catch (err) {
    return refused(
      runId,
      "delivery_commit_invalid",
      `delivery artifact proof failed (${err?.message ?? "artifact mismatch"})`,
    );
  }
  const deliveryCommit = artifactProof.deliveryCommit;
  const baseCommit = artifactProof.baseCommit;
  if (
    facts.createdRef?.deliveryCommit !== deliveryCommit
    || facts.latestRef?.deliveryCommit !== deliveryCommit
  ) {
    return refused(
      runId,
      "delivery_commit_invalid",
      "delivery facts do not agree on the canonical deliveryCommit",
      { deliveryCommit },
    );
  }

  if (noCommit === false) {
    const fullProblem = commitMessageProblem(commitMessage, { runId, deliveryCommit });
    if (fullProblem !== null) throw new Error(`landRunDelivery: ${fullProblem}`);
  }

  // 5. Pin target branch/head/tree; cleanliness & safety.
  const refEntry = readAttachedBranchFullRef(repoRoot);
  if (refEntry === null) {
    return refused(
      runId,
      "detached_head",
      "target checkout is on a detached HEAD; check out a branch before landing",
      { deliveryCommit },
    );
  }
  const { fullBranchRef, branch } = refEntry;
  const headBefore = readHead(repoRoot);
  if (!isCanonicalCommitId(headBefore)) {
    throw new Error("landRunDelivery: target HEAD is not a canonical commit id");
  }
  const headTree = readTreeOf(repoRoot, headBefore);
  if (!isCanonicalCommitId(headTree)) {
    throw new Error("landRunDelivery: target HEAD tree is not a canonical tree id");
  }
  const initialOperation = findInProgressGitOperation(repoRoot);
  if (initialOperation !== null) {
    return refused(
      runId,
      "git_operation_in_progress",
      `target checkout has an in-progress Git operation (${initialOperation})`,
      { deliveryCommit, branch, operation: initialOperation },
    );
  }
  if (gitRun(TARGET_STATUS_ARGS, repoRoot).length !== 0) {
    return refused(
      runId,
      "dirty_worktree",
      "target checkout working tree and index must be strictly clean before landing",
      { deliveryCommit, branch },
    );
  }

  // 6a. Already landed (ancestry OR trailers on current target branch history).
  const landedCommit = findLandedCommit(repoRoot, runId, deliveryCommit);
  if (landedCommit !== null) {
    return { status: "already_landed", runId, deliveryCommit, branch, landedCommit };
  }

  // 6b. Continuation-parent guard (incremental vs cumulative).
  const parentRefusal = await checkContinuationParents({
    events,
    runId,
    runDir,
    repoRoot,
    baseCommit,
    deliveryCommit,
    branch,
  });
  if (parentRefusal !== null) return parentRefusal;

  // 7. Zero-side-effect dry-run via merge-tree --write-tree (rerere disabled).
  const dryRun = runMergeTreeDryRun({
    repoRoot,
    baseCommit,
    headBefore,
    deliveryCommit,
    runId,
    branch,
  });
  if (dryRun.refusal) return dryRun.refusal;
  if (dryRun.conflict) return dryRun.conflict;
  const resultTreeSha = dryRun.treeSha;

  if (resultTreeSha === headTree) {
    return {
      status: "empty",
      code: "empty_apply",
      runId,
      deliveryCommit,
      branch,
    };
  }

  // Exact paths written/modified/deleted between head tree and result tree.
  const resultPaths = listTreeDiffPaths(repoRoot, `${headBefore}^{tree}`, resultTreeSha);
  const changedFiles = [...resultPaths].sort();

  // Filesystem-aware ignored-file / alias / ancestor / dir-swap collision check.
  const initialCollisions = findIgnoredCollisions({ repoRoot, resultPaths });
  if (initialCollisions.length > 0) {
    return refused(
      runId,
      "ignored_path_collision",
      `delivery touches paths that collide with ignored files in the target checkout: ${initialCollisions.join(", ")}`,
      { deliveryCommit, branch, paths: initialCollisions },
    );
  }

  if (noCommit === false) {
    // 8a. Commit mode: create the commit object BEFORE any target writes.
    const finalMessage = appendAdoptionTrailers(commitMessage, { runId, deliveryCommit });
    let commitOut;
    try {
      commitOut = gitRun(
        ["commit-tree", resultTreeSha, "-p", headBefore],
        repoRoot,
        { input: finalMessage },
      );
    } catch (err) {
      const detail = err && (err.stderr || err.message) ? String(err.stderr || err.message).trim() : "commit-tree failed";
      throw new Error(`landRunDelivery: git commit-tree failed (${detail})`);
    }
    const createdCommit = String(commitOut).trim();
    if (!isCanonicalCommitId(createdCommit)) {
      throw new Error("landRunDelivery: git commit-tree returned a non-canonical commit id");
    }
    const createdTree = readTreeOf(repoRoot, createdCommit);
    const createdMessage = readCommittedMessage(repoRoot, createdCommit);
    if (
      createdTree !== resultTreeSha
      || !messageDeclaresAdoption(createdMessage, runId)
      || !messageDeclaresOriginalDelivery(createdMessage, deliveryCommit)
    ) {
      throw new Error("landRunDelivery: created commit failed tree/trailer verification");
    }

    const recheck = recheckTargetForApply({
      repoRoot,
      runId,
      deliveryCommit,
      branch,
      fullBranchRef,
      headBefore,
      resultPaths,
    });
    if (recheck !== null) return recheck;

    gitRun(
      ["read-tree", "-m", "-u", "--end-of-options", headBefore, resultTreeSha],
      repoRoot,
    );
    try {
      gitRun(["update-ref", fullBranchRef, createdCommit, headBefore], repoRoot);
    } catch {
      try {
        gitRun(
          ["read-tree", "-m", "-u", "--end-of-options", resultTreeSha, headBefore],
          repoRoot,
        );
      } catch (restoreErr) {
        throw new Error(
          `landRunDelivery: branch update failed and working tree restore failed (${restoreErr?.message ?? "restore error"})`,
        );
      }
      return refused(
        runId,
        "concurrent_mutation",
        "target branch moved during landing; working tree restored, retry",
        { deliveryCommit, branch },
      );
    }
    return {
      status: "committed",
      runId,
      deliveryCommit,
      branch,
      landedCommit: createdCommit,
      changedFiles,
    };
  }

  // 8b. Stage mode: re-verify target then update index + working tree only.
  const recheck = recheckTargetForApply({
    repoRoot,
    runId,
    deliveryCommit,
    branch,
    fullBranchRef,
    headBefore,
    resultPaths,
  });
  if (recheck !== null) return recheck;
  gitRun(
    ["read-tree", "-m", "-u", "--end-of-options", headBefore, resultTreeSha],
    repoRoot,
  );
  return {
    status: "staged",
    runId,
    deliveryCommit,
    branch,
    headCommit: headBefore,
    changedFiles,
  };
}
