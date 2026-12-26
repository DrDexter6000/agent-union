// test/m11-8-leadPreflightSmoke.test.js
//
// M11-8A no-model real stdio smoke.
//
// Proves over the REAL stdio MCP transport that a fresh (unconfigured) Lead can
// discover lead_preflight and complete a full preflight in ONE call:
//   unbound server → lead_preflight(expectedWorkspaceRoot, detail=inventory) →
//   bound call_target + worker inventory + empty active runs + complete=true.
// 瘦身批次：另钉缺省调用 lanes/workers 两键整个缺席（absent = 未请求）+ 席位摘要行。
// No model invoked.
// 批 119：输入改名 expectedWorkspaceRoot，source 报 call_target（无共享会话状态）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SHIM = join(REPO_ROOT, "scripts", "wao-node.cjs");
const STDIO_ENTRY = join(REPO_ROOT, "src", "mcp", "stdio.js");

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

function makeGitRepo(dir) {
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
}

async function buildUnboundStdioClient({ registryPath, runDir }) {
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const childEnv = { ...process.env, WAO_SKIP_VERSION_GUARD: "1" };
  const args = [SHIM, STDIO_ENTRY, "--registry", registryPath, "--run-dir", runDir];
  const transport = new StdioClientTransport({ command: process.execPath, args, env: childEnv });
  const client = new Client({ name: "wao-m118-smoke", version: "0.0.1" }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

test("M11-8-SMOKE: unbound → lead_preflight discovers + completes full preflight in one call", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "wao m118 smoke "));
  const workspaceDir = join(baseDir, "my project");
  const waoDir = join(baseDir, "wao");
  const runDir = join(waoDir, "runs");
  try {
    mkdirSync(workspaceDir, { recursive: true });
    makeGitRepo(workspaceDir);
    mkdirSync(waoDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    const registryPath = join(waoDir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: { w: { backend: "claude-code", cwd: workspaceDir } },
    }), "utf8");

    // Start UNBOUND stdio server (no --workspace-root).
    const { client, transport } = await buildUnboundStdioClient({ registryPath, runDir });
    try {
      // 1. lead_preflight is discoverable.
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === "lead_preflight"), "lead_preflight discoverable over stdio");

      // 2. One call: per-call target + readiness + active runs.
      // 瘦身批次：断言 worker 清单的这一趟带 detail=inventory（缺省回包两键缺席，见下）。
      const res = await client.callTool({
        name: "lead_preflight",
        arguments: { expectedWorkspaceRoot: workspaceDir, detail: "inventory" },
      });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.workspace.bound, true);
      assert.equal(parsed.workspace.source, "call_target");
      assert.ok(parsed.workspace.gitHead);
      assert.ok(Array.isArray(parsed.workers));
      assert.ok(parsed.workers.length >= 1, "worker inventory present");
      assert.ok(Array.isArray(parsed.activeRuns));
      assert.equal(parsed.complete, true, "all sections observed");
      assert.ok(Array.isArray(parsed.manualChecks) && parsed.manualChecks.length > 0);
      // No PASS/FAIL verdict.
      assert.ok(!/\bPASS\b|\bFAIL\b/i.test(JSON.stringify(parsed)));

      // 3. 瘦身批次：缺省调用 lanes/workers 两键整个缺席（absent = 未请求，≠ null），
      //    名册观测照旧（checkStatus.workers observed + 席位摘要行）。
      const plain = await client.callTool({
        name: "lead_preflight",
        arguments: { expectedWorkspaceRoot: workspaceDir },
      });
      const plainParsed = JSON.parse(plain.content.find((b) => b.type === "text").text);
      assert.equal("lanes" in plainParsed, false, "缺省回包无 lanes 键");
      assert.equal("workers" in plainParsed, false, "缺省回包无 workers 键");
      assert.equal(plainParsed.checkStatus.workers, "observed", "缺省调用名册照常观测");
      assert.ok(plainParsed.observations.some((o) => o.startsWith("1 worker(s) observed (")),
        "缺省回包带席位摘要行（指路 detail=inventory）");
    } finally {
      try { await transport.close(); } catch {}
    }
  } finally {
    cleanupDir(baseDir);
  }
});
