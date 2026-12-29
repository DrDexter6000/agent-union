// test/isolation-infra/installSh.test.js
//
// install.sh（Linux/macOS 薄壳安装器）的静态不变量 + 参数解析冒烟测试。不真装：
//   1. 静态不变量（三平台均跑）：存在、LF 换行、`#!/usr/bin/env bash` + `set -euo
//      pipefail`、无 sudo、无 shell rc 文件字面量（.bashrc/.zshrc/.profile 一刀切
//      absence，帮助文案也不点名）、可执行行不出现 npm link、卸载删仓前先
//      skill unlink --all --apply、origin 新旧两个仓名都认。
//   2. 有真 bash 时（Linux/macOS 原生；Windows 先双探针——System32\bash.exe 可能是
//      无发行版的 WSL 壳，`bash -c "echo ok"` 确认真可用、且 `bash -n` 读得到仓库
//      文件，两者都过才跑）：bash -n 语法检查、--help exit 0、--purge 单用拒绝、
//      未知参数拒绝、--dry-run 冒烟（预检照跑、落盘动作只打印、目标目录不创建）。
//
// 归组说明：本文件 spawn 真实 bash 子进程（读仓库文件 + 前置探测），按 canonical
// 分波语义归 process 组（与 installPs1.test.js 同波）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

import { rmrfRetry } from "../_rmrfHelper.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const SH = join(REPO_ROOT, "install.sh");
// MSYS/WSL bash 处理不了反斜杠路径形态，统一给正斜杠。
const SH_POSIX = SH.replaceAll("\\", "/");

// Windows 的 System32\bash.exe 可能是无发行版的 WSL 壳：`bash -c "echo ok"` 会失败，
// 或探测通过却读不到 Windows 路径。双探针都过才认"真可用"。
function probeBash() {
  try {
    const ok = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
    if (ok.status !== 0 || !(ok.stdout || "").includes("ok")) return false;
    const syn = spawnSync("bash", ["-n", SH_POSIX], { encoding: "utf8", timeout: 30_000, windowsHide: true });
    return syn.status === 0;
  } catch {
    return false;
  }
}

const HAS_BASH = probeBash();
const WITH_BASH = { skip: !HAS_BASH && "本机没有可用的 POSIX bash（Linux/macOS 原生，或 Git Bash）" };

// 可执行行提取：先剥离 heredoc 块（usage() 的 cat <<'EOF' 正文是文案），
// 再去掉 # 注释行与 echo/printf/info/warn/step/die 输出行（引号内文案不算执行体）。
function executableLines(raw) {
  const out = [];
  let inHeredoc = false;
  for (const line of raw.split("\n")) {
    if (inHeredoc) {
      if (line.trim() === "EOF") inHeredoc = false;
      continue;
    }
    if (/<<-?'?EOF'?\s*$/.test(line)) {
      inHeredoc = true;
      continue;
    }
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (/^(echo|printf|info|warn|step|die)\b/.test(t)) continue;
    out.push(t);
  }
  return out;
}

function runInstallSh(args, env, timeout = 120_000) {
  return spawnSync("bash", [SH_POSIX, ...args], { encoding: "utf8", timeout, windowsHide: true, env });
}

// ===== 1. 静态不变量（三平台均跑）=====
test("install.sh 静态不变量：存在 / LF 换行 / bash 头 / set -euo pipefail", () => {
  assert.ok(existsSync(SH), "install.sh 不存在");
  const raw = readFileSync(SH, "utf8");
  assert.ok(!raw.includes("\r"), "install.sh 必须是 LF 换行（不得混入 CR）");
  assert.ok(raw.startsWith("#!/usr/bin/env bash\n"), "第一行必须是 #!/usr/bin/env bash");
  assert.match(raw, /^set -euo pipefail$/m, "必须 set -euo pipefail");
});

test("install.sh 静态不变量：无 sudo / 无 shell rc 字面量 / 无 sort -V / 卸载先摘技能链接 / origin 新旧仓名都认", () => {
  const raw = readFileSync(SH, "utf8");
  // 一刀切 absence：注释与帮助文案也不点名（脚本没有任何理由出现这些字面量）。
  assert.ok(!raw.includes("sudo"), "install.sh 不得出现 sudo（含注释与帮助文案）");
  for (const rc of [".bashrc", ".zshrc", ".profile"]) {
    assert.ok(!raw.includes(rc), `install.sh 不得出现 ${rc}（含注释与帮助文案）`);
  }
  // macOS 自带 BSD sort 不支持 GNU 扩展 -V：tag 排序必须走 NODE_EXE 数值比较。
  assert.ok(!raw.includes("sort -V"), "install.sh 不得使用 sort -V（BSD sort 不兼容，会静默回退 main）");
  assert.match(raw, /skill unlink --all --apply/, "卸载删仓前必须先 skill unlink --all --apply");
  assert.match(raw, /DrDexter6000\/agent-union/, "origin 应接受新仓名 agent-union");
  assert.match(raw, /DrDexter6000\/windows-agent-orchestrator(?!-poc)/, "origin 应接受改名前旧仓名 windows-agent-orchestrator");
  assert.match(raw, /DrDexter6000\/windows-agent-orchestrator-poc/, "origin 应接受历史仓名 windows-agent-orchestrator-poc");
  // macOS 自带 Bash 3.2 在 set -u 下会把 $VAR 后紧跟的非 ASCII 字节（如全角括号/逗号）
  // 吞进变量名导致 unbound variable；必须统一写成 ${VAR}。跳过注释与单引号 heredoc 正文。
  const unbracedNonAscii = [];
  let inQuotedHeredoc = false;
  for (const [idx, line] of raw.split("\n").entries()) {
    if (inQuotedHeredoc) {
      if (line.trim() === "EOF") inQuotedHeredoc = false;
      continue;
    }
    if (/<<'EOF'\s*$/.test(line)) {
      inQuotedHeredoc = true;
      continue;
    }
    if (line.trim().startsWith("#")) continue;
    if (/(?<!\\)\$[A-Za-z0-9_@*#?!-]+[^\x00-\x7F]/.test(line)) {
      unbracedNonAscii.push(`line ${idx + 1}: ${line.trim()}`);
    }
  }
  assert.deepEqual(unbracedNonAscii, [], `install.sh 不得出现紧贴非 ASCII 字符的裸 $VAR（macOS Bash 3.2 会报 unbound variable）：${unbracedNonAscii.join(" | ")}`);
});

test("install.sh 静态不变量：可执行行不出现 npm link（结尾提示与帮助文案不算执行体）", () => {
  const raw = readFileSync(SH, "utf8");
  const offenders = executableLines(raw).filter((l) => /npm\s+link/.test(l));
  assert.deepEqual(offenders, [], `install.sh 不得执行 npm link：${offenders.join(" | ")}`);
});

// ===== 2. bash 运行时冒烟（有真 bash 才跑）=====
test("bash -n 语法检查通过（探测真可用后才跑）", WITH_BASH, () => {
  // probeBash 已含 bash -n；这里对同一实现再断言一次，失败时给出可读信息。
  const r = spawnSync("bash", ["-n", SH_POSIX], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  assert.equal(r.status, 0, `bash -n 失败：${r.stderr || r.stdout}`);
});

test("--help：exit 0 并打印用法与安全边界", WITH_BASH, () => {
  const r = runInstallSh(["--help"], process.env);
  assert.equal(r.status, 0, `--help 应 exit 0：${r.stderr || r.stdout}`);
  assert.match(r.stdout, /用法/, "应打印用法");
  assert.match(r.stdout, /--uninstall/, "用法应列出 --uninstall");
  assert.match(r.stdout, /skill unlink/, "安全边界应说明卸载先摘技能链接");
});

test("--purge 不带 --uninstall：非零退出并说明仅配合 --uninstall", WITH_BASH, () => {
  const r = runInstallSh(["--purge"], process.env);
  assert.notEqual(r.status, 0, "--purge 单独使用必须非零退出");
  assert.match((r.stdout || "") + (r.stderr || ""), /--purge 仅在与 --uninstall 配合时有效/);
});

test("未知参数：非零退出并点名参数", WITH_BASH, () => {
  const r = runInstallSh(["--bogus-flag"], process.env);
  assert.notEqual(r.status, 0, "未知参数必须非零退出");
  assert.match((r.stdout || "") + (r.stderr || ""), /未知参数/, "错误输出应点名未知参数");
});

test("--dest 护栏：拒绝 / 与用户主目录（非零退出）", WITH_BASH, () => {
  // $HOME 拒绝用真实目录做 HOME：--dest 值要取 bash 眼里的 $HOME 形态（MSYS 会把
  // C:/... 归一成 /c/...，与真实用户 shell 展开的结果一致），同值才能触发护栏。
  const tmp = mkdtempSync(join(tmpdir(), "wao-sh-home-"));
  try {
    const env = { ...process.env, HOME: tmp.replaceAll("\\", "/") };
    const probe = spawnSync("bash", ["-c", "printf %s \"$HOME\""], { encoding: "utf8", env, windowsHide: true, timeout: 30_000 });
    const homeInBash = (probe.stdout || "").trim();
    assert.ok(homeInBash, `无法从 bash 读取 $HOME：${probe.stderr || probe.stdout}`);
    const root = runInstallSh(["--dest", "/", "--dry-run"], env);
    assert.notEqual(root.status, 0, "--dest / 必须非零退出");
    assert.match((root.stdout || "") + (root.stderr || ""), /拒绝把 \/ 作为/, "--dest / 应点名拒绝");
    const home = runInstallSh(["--dest", homeInBash, "--dry-run"], env);
    assert.notEqual(home.status, 0, "--dest $HOME 必须非零退出");
    assert.match((home.stdout || "") + (home.stderr || ""), /拒绝把用户主目录/, "--dest $HOME 应点名拒绝");
    assert.ok(!existsSync(join(tmp, "wao")), "拒绝护栏不得创建任何目录");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== 3. --dry-run 冒烟（显式 --ref，不联网）=====
// 前置：子进程 PATH 需有受支持的 Node（22 全部 / 24 >= 24.23.0）——把当前测试运行
// node 的目录放到 PATH 最前（canonical 套件经 wao-node.cjs 执行，process.execPath
// 即受支持版本）；拿不到受支持版本就跳过（任务书口径：在可用 Node 22/24 环境下）。
function selfNodeSupported() {
  const r = spawnSync(process.execPath, ["--version"], { encoding: "utf8" });
  const m = /^v?(\d+)\.(\d+)/.exec((r.stdout || "").trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major === 22 || (major === 24 && minor >= 23);
}

test("--dry-run --ref main：预检照跑、落盘动作只打印 [dry-run]、目标目录不创建", WITH_BASH, (t) => {
  if (!selfNodeSupported()) {
    t.skip("当前测试运行 node 不在支持区间（22 / 24 >= 24.23.0），跳过 dry-run 冒烟");
    return;
  }
  const tmp = mkdtempSync(join(tmpdir(), "wao-sh-dryrun-"));
  try {
    const dest = join(tmp, "never-created").replaceAll("\\", "/");
    const env = {
      ...process.env,
      PATH: dirname(process.execPath) + delimiter + (process.env.PATH || ""),
    };
    const r = runInstallSh(["--dest", dest, "--ref", "main", "--dry-run"], env);
    assert.equal(r.status, 0, `dry-run 应 exit 0：\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.match(r.stdout, /前置检查/, "预检应照跑（只读）");
    assert.match(r.stdout, /\[dry-run\]/, "clone/npm ci 等落盘动作应只打印 [dry-run]");
    assert.match(r.stdout, /\[dry-run\].*git clone/, "clone 应被 dry-run 跳过");
    assert.ok(!existsSync(dest), "--dry-run 不得创建目标目录");
  } finally {
    rmrfRetry(tmp);
  }
});
