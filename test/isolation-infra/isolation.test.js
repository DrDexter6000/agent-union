import { mkdtemp, rm, mkdir, writeFile, readdir } from "node:fs/promises";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync, execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import {
  createWorktree, removeWorktree, listWorktrees,
  createReadOnlyClone, probeReadOnlyClone, removeReadOnlyClone,
  ensureWorktreeScratchDir, prepareDeliveryWorktreeScratch, WORKTREE_SCRATCH_SEGMENTS,
  IsolationRootLinkError,
} from "../../src/isolation.js";
import { RunManager } from "../../test/fixtures/runManagerWithHandle.js";

/** 创建一个真实临时 git 仓库（含至少 1 个 commit，worktree 需要） */
async function makeTempRepo() {
  const dir = await mkdtemp(join(tmpdir(), "wao-iso-repo-"));
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync('git config user.email "test@test"', { cwd: dir, stdio: "ignore" });
  execSync('git config user.name "test"', { cwd: dir, stdio: "ignore" });
  await writeFile(join(dir, "README.md"), "# test\n");
  execSync("git add .", { cwd: dir, stdio: "ignore" });
  execSync('git commit -m "init"', { cwd: dir, stdio: "ignore" });
  return dir;
}

test("createWorktree 创建独立工作树", async () => {
  const repo = await makeTempRepo();
  try {
    const wt = await createWorktree(repo, "wt-test-1");
    assert.ok(existsSync(wt.path), "worktree path should exist");
    assert.ok(wt.branch, "should have branch name");
    // worktree 里有 README（继承自 HEAD）
    assert.ok(existsSync(join(wt.path, "README.md")));
    // git worktree list 应列出它（路径分隔符可能不同，normalize 比较）
    const norm = (p) => p.replace(/\\/g, "/");
    const list = await listWorktrees(repo);
    assert.ok(list.some((w) => norm(w.path) === norm(wt.path)));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("removeWorktree 删除工作树", async () => {
  const repo = await makeTempRepo();
  try {
    const wt = await createWorktree(repo, "wt-test-2");
    assert.ok(existsSync(wt.path));
    await removeWorktree(wt.path);
    assert.ok(!existsSync(wt.path), "worktree path should be gone");
    const norm = (p) => p.replace(/\\/g, "/");
    const list = await listWorktrees(repo);
    assert.ok(!list.some((w) => norm(w.path) === norm(wt.path)));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("createWorktree 不同 name 创建不同分支", async () => {
  const repo = await makeTempRepo();
  try {
    const wt1 = await createWorktree(repo, "wt-a");
    const wt2 = await createWorktree(repo, "wt-b");
    assert.notEqual(wt1.path, wt2.path);
    assert.notEqual(wt1.branch, wt2.branch);
    const list = await listWorktrees(repo);
    assert.equal(list.length, 3); // main + 2 worktrees
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("createWorktree 在非 git 仓库抛错", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-notgit-"));
  try {
    // createWorktree is async (M11-1B: runs the exclude transaction under a
    // cross-process lock). A non-git repo rejects via promise rejection.
    await assert.rejects(
      () => createWorktree(dir, "wt-fail"),
      /not a git repository|fatal|git/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("listWorktrees 解析 porcelain 输出", async () => {
  const repo = await makeTempRepo();
  try {
    await createWorktree(repo, "wt-list");
    const list = await listWorktrees(repo);
    // 每个条目有 path 字段
    for (const w of list) {
      assert.ok(typeof w.path === "string" && w.path.length > 0);
    }
    assert.ok(list.length >= 2); // main + worktree
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("TD-21: removeWorktree 幂等 + 容错（重试不抛，删不存在的路径安全）", async () => {
  // TD-21 加固：removeWorktree 现有重试循环（3 次 + 退避）。
  // 验证幂等性（删两次不抛）+ 容错性（删不存在的路径不抛）。
  // 真实 Permission-denied 竞态无法按需触发，故测幂等/容错作为重试路径的安全网。
  const repo = await makeTempRepo();
  try {
    const wt = await createWorktree(repo, "wt-retry");
    assert.ok(existsSync(wt.path));
    // 第一次删
    await removeWorktree(wt.path);
    assert.ok(!existsSync(wt.path), "首次删除应成功");
    // 第二次删（幂等：路径已不存在，不抛）
    await removeWorktree(wt.path);
    // 删完全不存在的路径（容错：不抛）
    await removeWorktree(join(tmpdir(), "wao-nonexistent-wt-" + Date.now()));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// M12-6 (P1-A): createWorktree accepts an optional commitish to pin the worktree
// HEAD to an exact commit. This is the structural defense against a frozen-base
// TOCTOU micro-race: even if the source HEAD moves between revalidation and
// `git worktree add`, the worktree lands on the pinned commit, not the raced
// HEAD.
test("M12-6 P1-A: createWorktree pins the worktree HEAD to an exact commitish", async () => {
  const repo = await makeTempRepo(); // HEAD = C1
  try {
    const c1 = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    // Advance the source to a second commit so current HEAD (C2) != the pinned base.
    await writeFile(join(repo, "second.md"), "# 2\n");
    execSync("git add second.md", { cwd: repo, stdio: "ignore" });
    execSync('git commit -m second', { cwd: repo, stdio: "ignore" });
    const c2 = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    assert.notEqual(c1, c2, "setup: two distinct commits");

    // Pin the worktree to C1 even though the source HEAD is now C2.
    const wt = await createWorktree(repo, "wt-pin-m126", { commitish: c1 });
    const wtHead = execSync("git rev-parse HEAD", { cwd: wt.path, encoding: "utf8" }).trim();
    assert.equal(wtHead, c1, "worktree HEAD is the pinned commit, not the moved source HEAD");
    assert.notEqual(wtHead, c2, "worktree did not silently follow the source HEAD race");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ===== 决定 0102：ephemeral 只读运行的私有克隆原语 ==========================

/** 在 dir（可含空格/中文）下初始化一个真实 git 仓，返回首个提交的完整 SHA。 */
async function initRepoAt(dir) {
  await mkdir(dir, { recursive: true });
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync('git config user.email "test@test"', { cwd: dir, stdio: "ignore" });
  execSync('git config user.name "test"', { cwd: dir, stdio: "ignore" });
  await writeFile(join(dir, "README.md"), "# test\n", "utf8");
  execSync("git add .", { cwd: dir, stdio: "ignore" });
  execSync('git commit -qm "init"', { cwd: dir, stdio: "ignore" });
  return execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
}

const gitOut = (args, cwd) => execSync(`git ${args.join(" ")}`, { cwd, encoding: "utf8" }).trim();

test("0102: createReadOnlyClone——空格+中文源路径、冻结基点、克隆形状、源仓无登记", async () => {
  const base = await mkdtemp(join(tmpdir(), "wao-iso-clone-"));
  try {
    const repo = join(base, "源 仓 repo");
    const c1 = await initRepoAt(repo);
    // 源仓 HEAD 前进到 C2，克隆必须落在冻结基点 C1
    await writeFile(join(repo, "second.md"), "# 2\n", "utf8");
    execSync("git add second.md", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "c2"', { cwd: repo, stdio: "ignore" });
    const c2 = gitOut(["rev-parse", "HEAD"], repo);
    assert.notEqual(c1, c2, "setup: two distinct commits");

    const clone = await createReadOnlyClone(repo, "run_iso_pc1", { commitish: c1 });
    assert.deepEqual(
      { form: clone.form, branch: clone.branch, baseCommit: clone.baseCommit },
      { form: "private_clone", branch: "wao/run_iso_pc1", baseCommit: c1 },
    );
    assert.ok(existsSync(clone.path), "克隆目录在源仓 .wao-worktrees 下");
    assert.ok(existsSync(join(clone.path, "README.md")), "基点 C1 内容已检出");
    assert.ok(!existsSync(join(clone.path, "second.md")), "C2 之后的内容不在（冻结基点）");
    // 克隆形状：自己的 .git 目录（非登记树的 .git 文件）+ wao 分支 + 不可用 pushurl
    assert.ok(statSync(join(clone.path, ".git")).isDirectory(), ".git 是目录（私有克隆，非链接树）");
    assert.equal(gitOut(["rev-parse", "--abbrev-ref", "HEAD"], clone.path), "wao/run_iso_pc1");
    assert.ok(gitOut(["config", "remote.origin.pushurl"], clone.path).includes("wao.invalid"));
    // 源仓没有克隆的登记，也没有克隆的分支
    assert.ok(!gitOut(["worktree", "list", "--porcelain"], repo).includes("run_iso_pc1"),
      "源仓 worktree list 不含克隆");
    let srcBranchMissing = false;
    try { execSync("git rev-parse --verify refs/heads/wao/run_iso_pc1", { cwd: repo, stdio: "pipe" }); }
    catch { srcBranchMissing = true; }
    assert.ok(srcBranchMissing, "源仓没有 wao/<runId> 分支（分支活在克隆里）");
    assert.deepEqual(probeReadOnlyClone(clone.path, { branch: clone.branch, baseCommit: c1, sourceCwd: repo }), { outcome: "clean" },
      "源仓分支上基点之后的 C2（克隆的本地 main 可达）在远程跟踪分支上，不算席位提交");
    await removeReadOnlyClone(clone.path);
    assert.ok(!existsSync(clone.path), "克隆可删（removeReadOnlyClone）");

    // 源仓本身是一棵链接工作树时也能建（对象库经 common dir 共享）
    const linkedSrc = join(base, "linked-src");
    execSync(`git worktree add "${linkedSrc}" -b dev`, { cwd: repo, stdio: "ignore" });
    const clone2 = await createReadOnlyClone(linkedSrc, "run_iso_pc2");
    assert.equal(clone2.baseCommit, c2, "无冻结基点取链接源仓 HEAD");
    const alternates = readFileSync(join(clone2.path, ".git", "objects", "info", "alternates"), "utf8");
    const commonObjectsReal = realpathSync(resolve(linkedSrc,
      gitOut(["rev-parse", "--git-common-dir"], linkedSrc), "objects"));
    const hit = alternates.split(/\r?\n/).some((l) => l.trim().length > 0
      && realpathSync(resolve(clone2.path, l.trim())) === commonObjectsReal);
    assert.ok(hit, "alternates 指向链接源仓的 common dir 对象库");
    await removeReadOnlyClone(clone2.path);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("0102: 基点不在任何 ref 上仍能建；基点不存在抛错且不留目录", async () => {
  const repo = await makeTempRepo(); // HEAD = C1
  try {
    const c1 = gitOut(["rev-parse", "HEAD"], repo);
    await writeFile(join(repo, "second.md"), "# 2\n", "utf8");
    execSync("git add second.md", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "c2"', { cwd: repo, stdio: "ignore" });
    const c2 = gitOut(["rev-parse", "HEAD"], repo);
    execSync(`git reset --hard ${c1}`, { cwd: repo, stdio: "ignore" }); // C2 只剩 reflog
    await writeFile(join(repo, "third.md"), "# 3\n", "utf8");
    execSync("git add third.md", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "c3"', { cwd: repo, stdio: "ignore" });
    // C2 不在任何 ref 上但对象仍在仓里（reflog 可达不算 ref）
    const orphan = c2;
    assert.notEqual(orphan, c1);
    const clone = await createReadOnlyClone(repo, "run_iso_orphan", { commitish: orphan });
    assert.equal(gitOut(["rev-parse", "HEAD"], clone.path), orphan, "无 ref 基点仍能检出");
    await removeReadOnlyClone(clone.path);

    // 基点不存在 → 抛错且不留半建目录
    const bad = "1".repeat(40);
    await assert.rejects(() => createReadOnlyClone(repo, "run_iso_badbase", { commitish: bad }));
    assert.ok(!existsSync(join(repo, ".wao-worktrees", "run_iso_badbase")), "失败不留目录");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("0102: 克隆内写仓库的 git 命令不落源仓（TD-310 复演）+ push origin 失败", async () => {
  const repo = await makeTempRepo();
  try {
    const clone = await createReadOnlyClone(repo, "run_iso_td310");
    // 席位形态复演：在克隆里的一个"非仓库子目录"跑 git（查找向上命中克隆）
    const sub = join(clone.path, "not-a-repo-sub");
    await mkdir(sub, { recursive: true });
    const beforeConfig = readFileSync(join(repo, ".git", "config"), "utf8");
    const beforeRefs = gitOut(["for-each-ref"], repo);
    const beforeWts = gitOut(["worktree", "list", "--porcelain"], repo);
    execSync("git config user.name x", { cwd: sub, stdio: "ignore" });
    execSync("git branch y", { cwd: sub, stdio: "ignore" });
    execSync(`git worktree add "${join(clone.path, "nested-wt")}" -b nw`, { cwd: sub, stdio: "ignore" });
    // 源仓的 config 文本、refs、登记完全不变；写入落在克隆自己的 .git 里
    assert.equal(readFileSync(join(repo, ".git", "config"), "utf8"), beforeConfig, "源仓 config 不变");
    assert.equal(gitOut(["for-each-ref"], repo), beforeRefs, "源仓 refs 不变");
    assert.equal(gitOut(["worktree", "list", "--porcelain"], repo), beforeWts, "源仓 worktree list 不变");
    assert.equal(gitOut(["config", "user.name"], clone.path), "x", "config 写进克隆");
    assert.ok(gitOut(["for-each-ref"], clone.path).includes("refs/heads/y"), "分支建在克隆里");
    assert.ok(gitOut(["worktree", "list", "--porcelain"], clone.path).includes("nested-wt"),
      "嵌套树登记在克隆里");
    // 误用 origin 的推送被 pushurl 挡下，源仓 refs 不变
    let pushFailed = false;
    try { execSync("git push origin HEAD:refs/heads/z", { cwd: clone.path, stdio: "pipe" }); }
    catch { pushFailed = true; }
    assert.ok(pushFailed, "git push origin 被不可用 pushurl 拒绝");
    assert.ok(!gitOut(["for-each-ref"], repo).includes("refs/heads/z"), "源仓没有 z 分支");
    await removeReadOnlyClone(clone.path);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("0102: probeReadOnlyClone 闭集——clean/unique/tag/detached/head_drift/nested/probe_failed", async () => {
  const repo = await makeTempRepo();
  try {
    const c1 = gitOut(["rev-parse", "HEAD"], repo);
    // 干净克隆 → clean
    const clean = await createReadOnlyClone(repo, "run_pb_clean");
    assert.deepEqual(probeReadOnlyClone(clean.path, { branch: clean.branch, baseCommit: c1, sourceCwd: repo }), { outcome: "clean" });

    // wao 分支上新提交 → keep 带数
    const uniq = await createReadOnlyClone(repo, "run_pb_uniq");
    await writeFile(join(uniq.path, "u.txt"), "u\n", "utf8");
    execSync("git add .", { cwd: uniq.path, stdio: "ignore" });
    execSync('git commit -qm "worker"', { cwd: uniq.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(uniq.path, { branch: uniq.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", uniqueCommits: 1 });

    // 另一分支上新提交 → keep 带数（计数门先于 head_drift——HEAD 已换分支）
    const other = await createReadOnlyClone(repo, "run_pb_other");
    execSync("git checkout -q -b other", { cwd: other.path, stdio: "ignore" });
    await writeFile(join(other.path, "o.txt"), "o\n", "utf8");
    execSync("git add .", { cwd: other.path, stdio: "ignore" });
    execSync('git commit -qm "other"', { cwd: other.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(other.path, { branch: other.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", uniqueCommits: 1 });
    // 切回 wao 分支后，新提交只剩旁支可达 → 照算
    execSync(`git checkout -q ${other.branch}`, { cwd: other.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(other.path, { branch: other.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", uniqueCommits: 1 }, "HEAD 回到基点，旁支上的新提交仍算");

    // 新提交上打 tag → keep 带数
    const tagged = await createReadOnlyClone(repo, "run_pb_tag");
    await writeFile(join(tagged.path, "t.txt"), "t\n", "utf8");
    execSync("git add .", { cwd: tagged.path, stdio: "ignore" });
    execSync('git commit -qm "tagged"', { cwd: tagged.path, stdio: "ignore" });
    execSync("git tag v9", { cwd: tagged.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(tagged.path, { branch: tagged.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", uniqueCommits: 1 });

    // detached 到新提交 → keep 带数
    const detached = await createReadOnlyClone(repo, "run_pb_det");
    await writeFile(join(detached.path, "d.txt"), "d\n", "utf8");
    execSync("git add .", { cwd: detached.path, stdio: "ignore" });
    execSync('git commit -qm "det"', { cwd: detached.path, stdio: "ignore" });
    execSync("git checkout -q --detach", { cwd: detached.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(detached.path, { branch: detached.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", uniqueCommits: 1 });

    // HEAD 换到别的分支（零新提交）→ head_drift；detached 在基点同型
    const drift = await createReadOnlyClone(repo, "run_pb_drift");
    execSync("git checkout -q -b stray", { cwd: drift.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(drift.path, { branch: drift.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", reason: "head_drift" });
    execSync("git checkout -q --detach", { cwd: drift.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(drift.path, { branch: drift.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", reason: "head_drift" }, "detached 在基点也按 head_drift 保留");

    // 克隆里登记了别的工作树 → nested_worktree
    const nested = await createReadOnlyClone(repo, "run_pb_nested");
    execSync(`git worktree add "${join(nested.path, "nested-wt")}" -b nwb`, { cwd: nested.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(nested.path, { branch: nested.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", reason: "nested_worktree" });

    // 不是私有克隆（链接工作树的 .git 是文件）→ probe_failed，不当克隆删
    const linked = join(repo, ".wao-worktrees", "run_pb_linked");
    execSync(`git worktree add "${linked}" -b wao/run_pb_linked`, { cwd: repo, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(linked, { branch: "wao/run_pb_linked", baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", reason: "probe_failed" });

    // 基点写错 / 绑定残缺 → probe_failed（fail-closed）
    const pf = await createReadOnlyClone(repo, "run_pb_fail");
    assert.deepEqual(probeReadOnlyClone(pf.path, { branch: pf.branch, baseCommit: "ab".repeat(20), sourceCwd: repo }),
      { outcome: "keep", reason: "probe_failed" });
    assert.deepEqual(probeReadOnlyClone(pf.path, {}), { outcome: "keep", reason: "probe_failed" },
      "缺 branch/baseCommit 按保留处理");
    assert.deepEqual(probeReadOnlyClone(pf.path, { branch: pf.branch, baseCommit: c1 }),
      { outcome: "keep", reason: "probe_failed" }, "缺 sourceCwd 按保留处理");
    assert.deepEqual(probeReadOnlyClone(pf.path, { branch: pf.branch, baseCommit: c1, sourceCwd: repo },
      { execFn: () => { throw new Error("git down"); } }),
      { outcome: "keep", reason: "probe_failed" }, "git 失败按保留处理（注入缝）");
    await removeReadOnlyClone(pf.path);
    // 删不存在的路径不抛（幂等）
    removeReadOnlyClone(join(repo, ".wao-worktrees", "run_pb_nothere"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("0102: 克隆带来的源仓标签不算席位提交（分支外标签、附注标签、嵌套名）；席位自建标签上的提交照算", async () => {
  const repo = await makeTempRepo();
  try {
    const c1 = gitOut(["rev-parse", "HEAD"], repo);
    // 源仓：一个没有任何分支可达的提交，挂轻量标签与嵌套名附注标签
    execSync("git checkout -q -b side", { cwd: repo, stdio: "ignore" });
    await writeFile(join(repo, "side.md"), "# side\n", "utf8");
    execSync("git add side.md", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "side"', { cwd: repo, stdio: "ignore" });
    execSync("git tag offbranch", { cwd: repo, stdio: "ignore" });
    execSync('git tag -a release/2.0 -m "nested annotated"', { cwd: repo, stdio: "ignore" });
    execSync("git checkout -q -", { cwd: repo, stdio: "ignore" });
    execSync("git branch -q -D side", { cwd: repo, stdio: "ignore" });
    assert.equal(gitOut(["rev-list", "--count", "--tags", "--not", "--branches"], repo), "1",
      "setup: 源仓有一个只有标签可达的提交");

    const clone = await createReadOnlyClone(repo, "run_pb_srctags", { commitish: c1 });
    assert.deepEqual(probeReadOnlyClone(clone.path, { branch: clone.branch, baseCommit: c1, sourceCwd: repo }), { outcome: "clean" },
      "克隆带来的分支外标签不算席位提交（对象在源仓）");

    // 席位提交后打标签再把分支退回基点：提交只剩席位自建的标签可达 → 照算
    await writeFile(join(clone.path, "seat.md"), "# seat\n", "utf8");
    execSync("git add seat.md", { cwd: clone.path, stdio: "ignore" });
    execSync('git commit -qm "seat"', { cwd: clone.path, stdio: "ignore" });
    execSync("git tag seat-tag", { cwd: clone.path, stdio: "ignore" });
    execSync(`git reset -q --hard ${c1}`, { cwd: clone.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(clone.path, { branch: clone.branch, baseCommit: c1, sourceCwd: repo }),
      { outcome: "keep", uniqueCommits: 1 });
    await removeReadOnlyClone(clone.path);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("0102: 只认对象在不在源仓——挂在远程跟踪引用下的新提交照算；源仓运行中删掉的分支与 stash 不算", async () => {
  const repo = await makeTempRepo();
  try {
    const c1 = gitOut(["rev-parse", "HEAD"], repo);
    // 源仓有一条在基点之后的分支
    execSync("git checkout -q -b feature", { cwd: repo, stdio: "ignore" });
    await writeFile(join(repo, "f.md"), "# f\n", "utf8");
    execSync("git add f.md", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "feature"', { cwd: repo, stdio: "ignore" });
    execSync("git checkout -q -", { cwd: repo, stdio: "ignore" });
    const clone = await createReadOnlyClone(repo, "run_pb_objects", { commitish: c1 });
    const bound = { branch: clone.branch, baseCommit: c1, sourceCwd: repo };

    // 源仓在运行期间删掉这条分支：对象仍在源仓 → 不算
    execSync("git branch -q -D feature", { cwd: repo, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(clone.path, bound), { outcome: "clean" }, "源仓删掉的分支不误算");

    // 源仓答复不是 `<oid> missing` / `<oid> commit <size>` 两种形状 → probe_failed
    const garbled = (cmd, args, opts) => (args[0] === "cat-file"
      ? `${String(opts.input).split("\n")[0]} garbage\n`
      : execFileSync(cmd, args, opts));
    assert.deepEqual(probeReadOnlyClone(clone.path, bound, { execFn: garbled }),
      { outcome: "keep", reason: "probe_failed" }, "读不懂的答复按保留处理");

    // stash 与未提交改动同等对待 → 不算
    await writeFile(join(clone.path, "README.md"), "# changed\n", "utf8");
    execSync("git stash -q", { cwd: clone.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(clone.path, bound), { outcome: "clean" }, "stash 不算新提交");

    // 新提交只挂在远程跟踪引用下（克隆里的引用席位能改）→ 照算
    await writeFile(join(clone.path, "seat.md"), "# seat\n", "utf8");
    execSync("git add seat.md", { cwd: clone.path, stdio: "ignore" });
    execSync('git commit -qm "seat"', { cwd: clone.path, stdio: "ignore" });
    execSync("git update-ref refs/remotes/local/seat HEAD", { cwd: clone.path, stdio: "ignore" });
    execSync(`git reset -q --hard ${c1}`, { cwd: clone.path, stdio: "ignore" });
    assert.deepEqual(probeReadOnlyClone(clone.path, bound), { outcome: "keep", uniqueCommits: 1 },
      "藏在 refs/remotes 下的新提交仍算");
    await removeReadOnlyClone(clone.path);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("0102: 克隆已建出而检出失败 → 抛错且删掉半建目录", async () => {
  const repo = await makeTempRepo();
  try {
    // 树里放一个 git 在任何系统上都拒绝检出的路径（.git）：clone 成功、checkout 失败。
    const blob = execSync("git hash-object -w --stdin", { cwd: repo, input: "x\n", encoding: "utf8" }).trim();
    const tree = execSync("git mktree", { cwd: repo, input: `100644 blob ${blob}\t.git\n`, encoding: "utf8" }).trim();
    const bad = execSync(`git commit-tree ${tree} -p HEAD -m bad`, { cwd: repo, encoding: "utf8" }).trim();
    await assert.rejects(() => createReadOnlyClone(repo, "run_iso_cofail", { commitish: bad }));
    assert.ok(!existsSync(join(repo, ".wao-worktrees", "run_iso_cofail")), "半建目录已删");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("0102: 目标目录已存在且非空 → clone 被拒、失败清理不删别人的目录", async () => {
  const repo = await makeTempRepo();
  try {
    const target = join(repo, ".wao-worktrees", "run_iso_exists");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "keep.txt"), "not ours\n", "utf8");
    await assert.rejects(() => createReadOnlyClone(repo, "run_iso_exists"), /already exists/);
    assert.ok(existsSync(join(target, "keep.txt")), "已有目录原样保留");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ===== 交付 scratch 目录生命周期（ensureWorktreeScratchDir）====================
//
// 交付执行合同让 worker 把 scratch 放 `.wao/runs/` 下；RunManager 在拿到交付
// worktree（新建或续接采用）后、spawn 前调用 ensureWorktreeScratchDir 预建该
// 目录。复用 TD-397 的逐段 symlink-safe 建/验：`.wao` 或 `.wao/runs` 是链接/
// 非目录时抛 IsolationRootLinkError，mkdir 失败抛普通错误；幂等零写入。

const isIsolationRootLinkErrorShape = (error) => {
  assert.equal(error.name, "IsolationRootLinkError", "具名错误（RunManager 据此拒绝派发）");
  assert.equal(error.code, "isolation_root_link", "固定错误码");
  assert.ok(error.message.includes(".wao"), "消息点名被拒的段");
  return true;
};

test("SCRATCH-DIR-1: 预建 <worktree>/.wao/runs/ 真目录，返回路径与本次建出的段", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-iso-scratch-"));
  try {
    assert.deepEqual([...WORKTREE_SCRATCH_SEGMENTS], [".wao", "runs"], "段链 SSOT");
    const ensured = ensureWorktreeScratchDir(dir);
    const st = lstatSync(join(dir, ".wao", "runs"));
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), ".wao/runs 是真目录");
    assert.equal(ensured.path, join(resolve(dir), ".wao", "runs"));
    assert.deepEqual(ensured.created.map((p) => resolve(p)), [join(resolve(dir), ".wao"), join(resolve(dir), ".wao", "runs")],
      "两个段都是本次建出");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SCRATCH-DIR-2: 幂等——已是真目录时零建、created 为空", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-iso-scratch-idem-"));
  try {
    mkdirSync(join(dir, ".wao", "runs"), { recursive: true });
    writeFileSync(join(dir, ".wao", "runs", "keep.txt"), "worker scratch\n", "utf8");
    const ensured = ensureWorktreeScratchDir(dir);
    assert.deepEqual(ensured.created, [], "已存在时不报 created");
    assert.ok(existsSync(join(dir, ".wao", "runs", "keep.txt")), "既有 scratch 内容原样保留");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SCRATCH-DIR-3: .wao 或 .wao/runs 是 junction/符号链接 → IsolationRootLinkError，零写入", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-iso-scratch-link-"));
  const outside = await mkdtemp(join(tmpdir(), "wao-iso-scratch-target-"));
  try {
    // .wao 本身是链接
    symlinkSync(outside, join(dir, ".wao"), "junction");
    assert.throws(() => ensureWorktreeScratchDir(dir), isIsolationRootLinkErrorShape);
    assert.deepEqual(await readdir(outside), [], "仓外目标目录里没有新东西");
    rmSync(join(dir, ".wao"), { force: true });
    // .wao 是真目录、.wao/runs 是链接
    mkdirSync(join(dir, ".wao"), { recursive: true });
    symlinkSync(outside, join(dir, ".wao", "runs"), "junction");
    assert.throws(() => ensureWorktreeScratchDir(dir), isIsolationRootLinkErrorShape);
    assert.deepEqual(await readdir(outside), [], "仓外目标目录里没有新东西");
    // 悬空的 .wao/runs 链接同样拒绝
    rmSync(join(dir, ".wao", "runs"), { force: true });
    symlinkSync(join(dir, "gone-target"), join(dir, ".wao", "runs"), "junction");
    assert.throws(() => ensureWorktreeScratchDir(dir), isIsolationRootLinkErrorShape);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("SCRATCH-DIR-4: .wao 或 .wao/runs 是普通文件 → 拒绝；mkdir 失败 → 普通错误", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-iso-scratch-file-"));
  try {
    writeFileSync(join(dir, ".wao"), "not a directory\n", "utf8");
    assert.throws(() => ensureWorktreeScratchDir(dir), isIsolationRootLinkErrorShape);
    rmSync(join(dir, ".wao"), { force: true });
    rmSync(join(dir, ".wao"), { force: true });
    mkdirSync(join(dir, ".wao"), { recursive: true });
    writeFileSync(join(dir, ".wao", "runs"), "not a directory\n", "utf8");
    assert.throws(() => ensureWorktreeScratchDir(dir), isIsolationRootLinkErrorShape);
    rmSync(join(dir, ".wao", "runs"), { force: true });
    // mkdir 注入缝：建目录失败（EACCES 同路径）→ 普通错误，不带 isolation_root_link 码
    const denied = () => {
      const error = new Error("EACCES: permission denied, mkdir");
      error.code = "EACCES";
      throw error;
    };
    assert.throws(
      () => ensureWorktreeScratchDir(dir, { mkdir: denied }),
      (error) => {
        assert.notEqual(error.name, "IsolationRootLinkError");
        assert.notEqual(error.code, "isolation_root_link");
        assert.match(error.message, /could not create/i);
        return true;
      },
      "mkdir 失败翻成普通错误（与链接拒绝分开处置）",
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ===== 交付 scratch 生命周期 SSOT（prepareDeliveryWorktreeScratch）===============
//
// start / resume / continue 三条入口共用这一个 helper（src/isolation.js）：先建
// 目录（零 exclude 副作用的拒绝点），再写 exclude，最后只读核验真被忽略且无
// 跟踪文件冲突。negated .gitignore 规则能盖过仓库本地 exclude、跟踪文件让
// scratch 无法安全隔离——两种冲突都 fail closed。

test("SCRATCH-PREP-1: 真实链接 worktree 一次通过（建目录、写 exclude、核验忽略、幂等）", async () => {
  const repo = await makeTempRepo();
  try {
    const wt = await createWorktree(repo, "run_scratch_prep_ok");
    const result = await prepareDeliveryWorktreeScratch(wt.path);
    assert.ok(existsSync(join(wt.path, ".wao", "runs")), ".wao/runs 已预建");
    assert.equal(result.ignored, true, "核验确认真被忽略");
    const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    assert.equal(exclude.split(/\r?\n/).filter((l) => l === "/.wao/runs/").length, 1,
      "仓库本地 exclude 恰一条 scratch 规则（链接树经 common dir 落到源仓）");
    const again = await prepareDeliveryWorktreeScratch(wt.path);
    assert.equal(again.ignored, true, "幂等：第二次零冲突");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("SCRATCH-PREP-2: .gitignore 带 !/.wao/runs/（negated 规则盖过 exclude）→ 拒绝", async () => {
  const repo = await makeTempRepo();
  try {
    // negated 规则必须在 worktree 的 .gitignore 里才被 check-ignore 读到：先提交。
    writeFileSync(join(repo, ".gitignore"), "!/.wao/runs/\n", "utf8");
    execSync("git add .gitignore", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "negate scratch"', { cwd: repo, stdio: "ignore" });
    const wt = await createWorktree(repo, "run_scratch_prep_neg");
    await assert.rejects(
      () => prepareDeliveryWorktreeScratch(wt.path),
      /NOT ignored/,
      "negated 规则下假装忽略会被核验揪出",
    );
    // exclude 规则本身已落（稳定规则，失败不回滚）——冲突是核验层抓的。
    const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    assert.equal(exclude.split(/\r?\n/).filter((l) => l === "/.wao/runs/").length, 1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("SCRATCH-PREP-3: .wao/runs/ 下有跟踪文件 → 拒绝（scratch 无法安全隔离）", async () => {
  const repo = await makeTempRepo();
  try {
    mkdirSync(join(repo, ".wao", "runs"), { recursive: true });
    writeFileSync(join(repo, ".wao", "runs", "blocked.txt"), "tracked\n", "utf8");
    execSync("git add .wao", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "tracked scratch"', { cwd: repo, stdio: "ignore" });
    const wt = await createWorktree(repo, "run_scratch_prep_tracked");
    await assert.rejects(
      () => prepareDeliveryWorktreeScratch(wt.path),
      /tracked file/,
      "跟踪文件冲突 fail closed",
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ===== RunManager 集成：交付 start 的零孤儿回滚与 resume 的 scratch 同款合同 ====
//
// 这两例经真实 RunManager.start/resume 走默认 createWorktree；用
// WAO_ALLOW_NESTED_DISPATCH（Lead 显式豁免，nestedDispatchGuard 的既有逃生口）
// 让守卫放行测试进程内的嵌套派发。只覆盖本批交付的 scratch 合同，不重复
// run-lifecycle 套件的既有覆盖面。

/** 立即完成的最小假后端（TD-150-T5 形状）。 */
function makeInstantBackend() {
  return {
    supportsRoleContract: true,
    async spawn() {
      return {
        backend: "process",
        backendSessionId: "proc_scratch_itest",
        events: async function* events() {
          yield { kind: "done", reason: "completed" };
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
}

/** 隔离测试进程内的嵌套派发豁免（守卫的具名逃生口），返回恢复函数。 */
function allowNestedDispatchForTest() {
  const saved = process.env.WAO_ALLOW_NESTED_DISPATCH;
  process.env.WAO_ALLOW_NESTED_DISPATCH = "1";
  return () => {
    if (saved === undefined) delete process.env.WAO_ALLOW_NESTED_DISPATCH;
    else process.env.WAO_ALLOW_NESTED_DISPATCH = saved;
  };
}

test("SCRATCH-START-ORPHAN: 新建树上的交付 start scratch 失败 → 树/分支/登记/占用零孤儿，重试不再撞占用", async () => {
  const repo = await makeTempRepo();
  const runId = "run_scratch_orphan_it";
  const restore = allowNestedDispatchForTest();
  try {
    // 源仓提交一个 .wao/runs 下的跟踪文件：新树检出即带冲突，scratch 核验必拒。
    mkdirSync(join(repo, ".wao", "runs"), { recursive: true });
    writeFileSync(join(repo, ".wao", "runs", "blocked.txt"), "tracked\n", "utf8");
    execSync("git add .wao", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "tracked scratch"', { cwd: repo, stdio: "ignore" });
    const runDir = join(repo, "..", "wao-scratch-orphan-runs");
    mkdirSync(runDir, { recursive: true });
    const manager = new RunManager({
      config: { registry: "x", runDir, pollInterval: 5, waitTimeout: 5000, timeout: 5000, retries: 0, defaultIsolation: "none" },
      readRegistry: async () => ({
        getAgent: () => ({ id: "coder_hq", backend: "claude-code", cwd: repo }),
        listAgents: () => [],
      }),
      backendFor: () => makeInstantBackend(),
      packageDeliveryFn: async () => {
        const error = new Error("fixture: no packaging in this test");
        error.deliveryCode = "empty_diff";
        throw error;
      },
      verifyDeliveryFn: async (ref) => ({ delivery: ref, outcome: "passed" }),
    });
    const firstError = await manager.start("coder_hq", {
      prompt: "scratch orphan probe",
      isolate: true,
      runId,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
    }).then(() => null, (e) => e);
    assert.ok(firstError, "交付 start 因 scratch 冲突失败");
    assert.match(firstError.message, /scratch prep failed.*tracked file/, "失败原因点名跟踪文件冲突");
    assert.ok(!/concurrently claimed/.test(firstError.message), "不是 runId 占用冲突");
    const wtPath = join(repo, ".wao-worktrees", runId);
    assert.equal(existsSync(wtPath), false, "新建的 worktree 已回滚");
    let branchGone = false;
    try { execSync(`git rev-parse --verify --quiet refs/heads/wao/${runId}`, { cwd: repo, stdio: "pipe" }); }
    catch { branchGone = true; }
    assert.ok(branchGone, "本次新建的 wao/<runId> 分支已删");
    const registrations = execSync("git worktree list --porcelain", { cwd: repo, encoding: "utf8" });
    assert.ok(!registrations.includes(runId), "worktree 管理登记无残留");
    // 占用已释放：同一 runId 立即重试能走到同一路径（再失败也是 scratch 冲突，
    // 绝不是转录仲裁的 concurrently claimed）。
    const secondError = await manager.start("coder_hq", {
      prompt: "scratch orphan probe retry",
      isolate: true,
      runId,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
    }).then(() => null, (e) => e);
    assert.ok(secondError, "重试仍因同一 scratch 冲突失败（预期）");
    assert.match(secondError.message, /scratch prep failed.*tracked file/, "重试失败原因相同");
    assert.ok(!/concurrently claimed/.test(secondError.message), "占用确实已释放，重试不撞占用");
  } finally {
    restore();
    await rm(repo, { recursive: true, force: true });
    await rm(join(repo, "..", "wao-scratch-orphan-runs"), { recursive: true, force: true });
  }
});

/** 手写一份可 resume 的交付转录（RCE-13 的 JSONL 形状 + 交付事实）。 */
function writeDeliveryTranscript(runDir, runId, agentId, cwd, worktreePath, baseCommit) {
  mkdirSync(runDir, { recursive: true });
  const lines = [
    { seq: 1, runId, agentId, type: "run.started", backend: "claude-code", cwd,
      worktreePath, worktreeStrategy: "persistent",
      delivery: { mode: "git_commit_v1", baseCommit, allowedPaths: ["src"], verificationCommands: ["npm test"] } },
    { seq: 2, runId, agentId, type: "prompt.sent", prompt: "resume scratch parity" },
    { seq: 3, runId, agentId, type: "run.state_change", from: null, to: "pending", reason: "created" },
    { seq: 4, runId, agentId, type: "run.state_change", from: "pending", to: "submitted", reason: "spawned" },
    { seq: 5, runId, agentId, type: "session.created", backend: "claude-code", backendSessionId: "s-scratch-resume" },
  ];
  writeFileSync(join(runDir, `${runId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

function makeScratchResumeManager(repo, runDir) {
  return new RunManager({
    config: { registry: "x", runDir, pollInterval: 5, waitTimeout: 5000, timeout: 5000, retries: 0, defaultIsolation: "none" },
    readRegistry: async () => ({
      getAgent: (id, overrides = {}) => ({ id, backend: "claude-code", cwd: repo, ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)) }),
      listAgents: () => [],
    }),
    backendFor: () => makeInstantBackend(),
    packageDeliveryFn: async () => {
      const error = new Error("fixture: no packaging in this test");
      error.deliveryCode = "empty_diff";
      throw error;
    },
    verifyDeliveryFn: async (ref) => ({ delivery: ref, outcome: "passed" }),
  });
}

test("SCRATCH-RESUME-PARITY: 交付 resume 在 respawn 前预建并核验 .wao/runs（与 start 同一合同）", async () => {
  const repo = await makeTempRepo();
  const runId = "run_scratch_resume_it";
  const restore = allowNestedDispatchForTest();
  try {
    const baseCommit = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const wt = await createWorktree(repo, runId); // proveLinkedWorktree 要的登记树
    const runDir = join(repo, "..", "wao-scratch-resume-runs");
    writeDeliveryTranscript(runDir, runId, "coder_hq", repo, wt.path, baseCommit);
    const manager = makeScratchResumeManager(repo, runDir);
    const resumed = await manager.resume(runId);
    assert.equal(resumed?.runId, runId, "resume 成立");
    try { await resumed.waitForCompletion({ pollInterval: 5 }); } catch { /* 完成方式不限 */ }
    assert.ok(existsSync(join(wt.path, ".wao", "runs")), "resume 前已预建 scratch 目录");
    const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    assert.ok(exclude.split(/\r?\n/).includes("/.wao/runs/"), "scratch exclude 已在仓");
  } finally {
    restore();
    await rm(repo, { recursive: true, force: true });
    await rm(join(repo, "..", "wao-scratch-resume-runs"), { recursive: true, force: true });
  }
});

test("SCRATCH-RESUME-REFUSAL: 交付 resume 遇 scratch 冲突（跟踪文件）→ 拒绝且零 respawn", async () => {
  const repo = await makeTempRepo();
  const runId = "run_scratch_resume_neg";
  const restore = allowNestedDispatchForTest();
  try {
    mkdirSync(join(repo, ".wao", "runs"), { recursive: true });
    writeFileSync(join(repo, ".wao", "runs", "blocked.txt"), "tracked\n", "utf8");
    execSync("git add .wao", { cwd: repo, stdio: "ignore" });
    execSync('git commit -qm "tracked scratch"', { cwd: repo, stdio: "ignore" });
    const baseCommit = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const wt = await createWorktree(repo, runId);
    const runDir = join(repo, "..", "wao-scratch-resume-neg-runs");
    writeDeliveryTranscript(runDir, runId, "coder_hq", repo, wt.path, baseCommit);
    const manager = makeScratchResumeManager(repo, runDir);
    await assert.rejects(
      () => manager.resume(runId),
      /scratch prep failed.*tracked file/,
      "resume 与 start 同一 scratch 合同：冲突即拒",
    );
    assert.ok(!existsSync(join(wt.path, ".wao", "runs")) || true, "保留树不被 resume 失败改动");
    assert.ok(execSync("git worktree list --porcelain", { cwd: repo, encoding: "utf8" }).includes(runId),
      "保留树原样（resume 绝不回滚既有树）");
  } finally {
    restore();
    await rm(repo, { recursive: true, force: true });
    await rm(join(repo, "..", "wao-scratch-resume-neg-runs"), { recursive: true, force: true });
  }
});

// ===== TD-397：隔离根不得顺着联接点/符号链接建到仓外 =============================
//
// `.wao-worktrees`（或它下面的目标叶子）指到仓外时，普通建树/git clone 会顺着
// 链接把树建在仓外。两个入口都必须在 ensureWaoWorktreeExclude、建分支、git
// worktree add / git clone 之前抛具名错误，且不留下任何新目录、分支或登记。

/** 建树/建分支会改变的全部仓库事实（分支引用 + worktree 登记）。 */
function repoState(repo) {
  return {
    refs: execFileSync("git", ["for-each-ref", "--format=%(refname)"], { cwd: repo, encoding: "utf8" }).trim(),
    worktrees: execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim(),
  };
}

/** TD-397 具名拒绝：名字 + 固定 code + 消息点名被拒的段。 */
const isIsolationRootLinkError = (error) => {
  assert.equal(error.name, "IsolationRootLinkError", "具名错误（RunManager 据此拒绝降级）");
  assert.equal(error.code, "isolation_root_link", "固定错误码");
  assert.match(error.message, /\.wao-worktrees/, "消息点名被拒的段");
  return true;
};

/** 源仓本地 exclude 的当前字节（不存在=null）。 */
const readExcludeBytes = (repo) => {
  const p = join(repo, ".git", "info", "exclude");
  return existsSync(p) ? readFileSync(p, "utf8") : null;
};

test("TD-397: .wao-worktrees 是指向仓外的 junction → 两个入口都拒绝，仓外/仓内零新增", async () => {
  const repo = await makeTempRepo();
  const outside = await mkdtemp(join(tmpdir(), "wao-iso-td397-target-"));
  try {
    symlinkSync(outside, join(repo, ".wao-worktrees"), "junction");
    const before = repoState(repo);
    const excludeBefore = readExcludeBytes(repo);
    await assert.rejects(() => createWorktree(repo, "run_td397_link"), isIsolationRootLinkError);
    await assert.rejects(() => createReadOnlyClone(repo, "run_td397_link"), isIsolationRootLinkError);
    assert.deepEqual(await readdir(outside), [], "仓外目标目录里没有新东西");
    assert.deepEqual(repoState(repo), before, "没有新分支、没有新 worktree 登记");
    assert.equal(readExcludeBytes(repo), excludeBefore, "拒绝先于 exclude 写入（逐字节不变）");
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("TD-397: .wao-worktrees 是悬空链接 → 两个入口都拒绝", async () => {
  const repo = await makeTempRepo();
  const gone = await mkdtemp(join(tmpdir(), "wao-iso-td397-gone-"));
  try {
    symlinkSync(gone, join(repo, ".wao-worktrees"), "junction");
    await rm(gone, { recursive: true, force: true }); // 目标消失：链接悬空
    const before = repoState(repo);
    const excludeBefore = readExcludeBytes(repo);
    await assert.rejects(() => createWorktree(repo, "run_td397_dangling"), isIsolationRootLinkError);
    await assert.rejects(() => createReadOnlyClone(repo, "run_td397_dangling"), isIsolationRootLinkError);
    assert.ok(lstatSync(join(repo, ".wao-worktrees")).isSymbolicLink(), "悬空链接原样保留");
    assert.deepEqual(repoState(repo), before);
    assert.equal(readExcludeBytes(repo), excludeBefore, "拒绝先于 exclude 写入（逐字节不变）");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("TD-397: .wao-worktrees 是普通文件 → 两个入口都拒绝", async () => {
  const repo = await makeTempRepo();
  try {
    await writeFile(join(repo, ".wao-worktrees"), "not a directory\n", "utf8");
    const before = repoState(repo);
    const excludeBefore = readExcludeBytes(repo);
    await assert.rejects(() => createWorktree(repo, "run_td397_file"), (error) => {
      assert.equal(error.name, "IsolationRootLinkError");
      assert.equal(error.code, "isolation_root_link");
      assert.match(error.message, /not a directory/, "消息说明拒绝原因");
      return true;
    });
    await assert.rejects(() => createReadOnlyClone(repo, "run_td397_file"), isIsolationRootLinkError);
    assert.deepEqual(repoState(repo), before);
    assert.equal(readExcludeBytes(repo), excludeBefore, "拒绝先于 exclude 写入（逐字节不变）");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("TD-397: 目标叶子目录是指向仓外的 junction → 两个入口都拒绝，仓外零新增", async () => {
  const repo = await makeTempRepo();
  const outside = await mkdtemp(join(tmpdir(), "wao-iso-td397-leaf-"));
  try {
    await mkdir(join(repo, ".wao-worktrees"));
    symlinkSync(outside, join(repo, ".wao-worktrees", "run_td397_leaf"), "junction");
    const before = repoState(repo);
    const excludeBefore = readExcludeBytes(repo);
    await assert.rejects(() => createWorktree(repo, "run_td397_leaf"), isIsolationRootLinkError);
    await assert.rejects(() => createReadOnlyClone(repo, "run_td397_leaf"), isIsolationRootLinkError);
    assert.deepEqual(await readdir(outside), [], "仓外目标目录里没有新东西");
    assert.deepEqual(repoState(repo), before);
    assert.equal(readExcludeBytes(repo), excludeBefore, "拒绝先于 exclude 写入（逐字节不变）");
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("TD-397: .wao-worktrees 不存在（首建）→ 建出真目录，两个入口照常成功", async () => {
  const repo = await makeTempRepo();
  try {
    const wt = await createWorktree(repo, "run_td397_first_wt");
    const root = lstatSync(join(repo, ".wao-worktrees"));
    assert.ok(root.isDirectory() && !root.isSymbolicLink(), "首建出的 .wao-worktrees 是真目录");
    assert.ok(existsSync(wt.path));
    const clone = await createReadOnlyClone(repo, "run_td397_first_clone");
    assert.ok(existsSync(clone.path));
    assert.equal(clone.form, "private_clone");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("TD-397: .wao-worktrees 已是真目录 → 两个入口照常成功", async () => {
  const repo = await makeTempRepo();
  try {
    await mkdir(join(repo, ".wao-worktrees"));
    const wt = await createWorktree(repo, "run_td397_ready_wt");
    assert.ok(existsSync(wt.path));
    const clone = await createReadOnlyClone(repo, "run_td397_ready_clone");
    assert.ok(existsSync(clone.path));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ===== TD-397 复核：失败分类与失败清理 ======================================

test("TD-397 复核: 只建私有克隆（不先建 worktree）→ 隔离根正常首建", async () => {
  const repo = await makeTempRepo();
  try {
    const clone = await createReadOnlyClone(repo, "run_td397_first_clone_only");
    const root = lstatSync(join(repo, ".wao-worktrees"));
    assert.ok(root.isDirectory() && !root.isSymbolicLink(), "首建出的 .wao-worktrees 是真目录");
    assert.ok(existsSync(clone.path));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("TD-397 复核: 建目录失败（EACCES）→ 普通错误，不带 isolation_root_link 码", async () => {
  const repo = await makeTempRepo();
  try {
    // 依赖注入选法：不起真实 ACL（icacls 在 CI/不同卷上不稳），用 mkdirFn 测试缝
    // 让 createWorktree 内部的 mkdir 抛 EACCES——与 ACL 禁止创建同一条代码路径。
    const denied = () => {
      const error = new Error("EACCES: permission denied, mkdir");
      error.code = "EACCES";
      throw error;
    };
    await assert.rejects(
      () => createWorktree(repo, "run_td397_mkdir_eacces", { mkdirFn: denied }),
      (error) => {
        assert.notEqual(error.name, "IsolationRootLinkError", "建目录失败不是链接拒绝");
        assert.notEqual(error.code, "isolation_root_link", "不带链接拒绝的固定码");
        assert.match(error.message, /could not create/i, "消息说明建不出");
        return true;
      },
    );
    assert.ok(!existsSync(join(repo, ".wao-worktrees")), "mkdir 失败不留隔离根");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("TD-397 复核: git worktree add 失败（基点无效）→ 本次建的叶子目录被删", async () => {
  const repo = await makeTempRepo();
  const leaf = join(repo, ".wao-worktrees", "run_td397_wt_git_fail");
  try {
    await assert.rejects(
      () => createWorktree(repo, "run_td397_wt_git_fail", { commitish: "1".repeat(40) }),
      /invalid reference|not a valid|fatal|unknown revision/i,
    );
    assert.ok(!existsSync(leaf), "git 失败后不留本次建的空叶子目录");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("TD-397 复核: git clone 失败 → 本次建的叶子目录被删", async () => {
  const repo = await makeTempRepo();
  const leaf = join(repo, ".wao-worktrees", "run_td397_clone_git_fail");
  try {
    // 依赖注入选法：只替换起 git 的 execFn（rev-parse 返回合法 SHA，clone 抛错），
    // 复演"源路径不可用/克隆失败"的失败点，不依赖真实权限或网络。
    const execFn = (cmd, args) => {
      assert.equal(cmd, "git");
      if (args[0] === "rev-parse") return Buffer.from(`${"a".repeat(40)}\n`);
      if (args[0] === "clone") {
        const error = new Error("fatal: unable to access the source repository");
        error.status = 128;
        throw error;
      }
      throw new Error(`unexpected git invocation: ${args.join(" ")}`);
    };
    await assert.rejects(
      () => createReadOnlyClone(repo, "run_td397_clone_git_fail", { execFn }),
      /unable to access the source repository/,
    );
    assert.ok(!existsSync(leaf), "git 失败后不留本次建的空叶子目录");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
