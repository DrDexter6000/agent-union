// test/run-lifecycle/doctorReadinessCoherence.test.js
//
// doctor 与派发、registry_list 说同一种话（就绪口径一致性）：
// 1. key 检查——名字只在 Windows User 作用域有值时，派发经凭据桥注入（不依赖进程
//    继承，RunManager 对全部继承变量做 User 作用域回退）、registry_list 同判
//    available——doctor 不得 WARN"重启终端"（虚警，MCP 宿主里无从执行），
//    改 INFO；进程 env 命中与缺失两支不变（缺失支由 cli.test.js 的 scoped-key
//    用例钉住，此处不复测）。
// 2. backend 映射——zcode（binary 字段即 spawn 目标）与 kimi-web（token 文件 +
//    派发时 serve 探测）有 doctor 自己的就绪检查（BACKEND_OWN_READINESS），不是
//    "无法映射"；真未知 backend（mystery）的 WARN 由 cli.test.js 钉住，此处不复制。
// 3. 会审修复批（2026-10-28）——已知 backend 的坏条目（normalizeAgent 会拒）出
//    registry_entry_<id> FAIL，不得判 HEALTHY（派发 readRegistry().getAgent 在解析
//    阶段就会失败）；zcode binary 的坏形状（字段缺失/相对路径/指向目录/文件不在）
//    FAIL、不带盘符的根路径 WARN；kimi-web 声明的 tokenEnv 仍在 key_* 检查面；
//    BACKEND_OWN_READINESS 成员绊线（扩员必须带 doctor 自有检查与用例）。
// 4. 复核席第三轮（2026-10-28）——非法 id 键名分流：doctor 绝不回显非法键名
//    （换行键名能在文本输出里伪造一行检查），只出一条只报个数的
//    registry_entry_invalid_id FAIL；非法 id 条目不进任何逐 worker 检查，合法
//    worker 照常。附带：退役说法反证（"身份探针"/"新开终端生效"）、binary 正
//    斜杠根路径 WARN、backend_map 的 hasOwn 守卫绊线（constructor/__proto__
//    名字的 backend 不静默）。
//
// 断言纪律：只钉 name/pass/level/status/verdict 字段与退役措辞的反证，不钉 detail
// 原句（文案演进不红）。
//
// 隔离：fixture 全部在 os.tmpdir() 临时目录（结束清理）；process.env 的保存/改写
// 与 makeRoot 全在 try 内（任何异常路径都恢复环境变量）；环境变量用测试专用名；
// User/Machine 作用域读取经 config 注入 stub（同 kimiTokenFile/doctorPanelHold 的
// 隔离纪律——真读只在真 doctor 跑）。值不回显进断言。
// 5. 本批（技能缺口升级）——absent 槽位 + 探测确认读它的宿主已注册 WAO MCP →
//    WARN 点名宿主并给 skill link fix（真缺口：MCP 工具在、SKILL.md 手册不在）；
//    未注册/unknown/抛错维持 INFO；linked-current 不变；探测只对 absent 槽位的
//    宿主做。注册探测经 config.hostRegistrationProbe 注入 stub（本文件所有 doctor
//    调用的缺省 stub=未注册——测试绝不读真实主目录/不真起 codex 子进程）。

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

import { waoDoctorCommand, inspectGlobalShim, GLOBAL_CLI_COMMANDS } from "../../src/commands/doctor.js";
import { BACKEND_OWN_READINESS } from "../../src/application/backendCliMap.js";
import { WAO_VERSION } from "../../src/version.js";

// 捕获 console.log 原始行（doctorRun 的解析面 + 本文件第 4 组"整段输出不回显"
// 断言的原文面——敏感串可能藏在任何 string 字段里，必须对着未解析的全文断言）。
async function doctorRunLines(root, args = ["--format", "json"], { userEnvReader, skillSlotInventory, hostRegistrationProbe, inspectGlobalShim: globalShimProbe, homeDir, stateDir, platform } = {}) {
  const lines = [];
  const original = console.log;
  console.log = (...args2) => { lines.push(args2.map(String).join(" ")); };
  const savedExitCode = process.exitCode;
  try {
    await waoDoctorCommand(args, {
      registry: join(root, "agents.json"),
      // 相对 ".wao"（可覆盖）：随 --cwd 解析到夹具根的 .wao，wao_init 判"已初始化"。
      stateDir: stateDir ?? ".wao",
      runDir: join(root, "runs"),
      userEnvReader: userEnvReader ?? (async () => undefined),
      scopedEnvReader: async () => ({ status: "absent" }),
      // 缺省 stub=未注册：测试不真探测宿主注册（不读真实主目录、不起 codex 子进程）；
      // 槽位升级用例经同名参数喂固定四态。
      hostRegistrationProbe: hostRegistrationProbe ?? (async () => "not_registered"),
      ...(skillSlotInventory ? { skillSlotInventory } : {}),
      ...(globalShimProbe ? { inspectGlobalShim: globalShimProbe } : {}),
      ...(homeDir ? { homeDir } : {}),
      ...(platform ? { platform } : {}),
    });
  } finally {
    console.log = original;
    process.exitCode = savedExitCode;
  }
  return lines;
}

async function doctorRun(root, options = {}) {
  const lines = await doctorRunLines(root, options.args ?? ["--format", "json"], options);
  const jsonLine = lines.find((l) => l.trimStart().startsWith("{"));
  assert.ok(jsonLine, "doctor json 输出在场");
  return JSON.parse(jsonLine);
}

function makeRoot(makeAgents) {
  const root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-"));
  writeFileSync(join(root, "agents.json"), JSON.stringify({ agents: makeAgents(root) }), "utf8");
  return root;
}

// zcode 夹具特化：agent 覆盖块叠在可通过 normalizeAgent 的基形上（cwd=root 固定）。
function writeZcodeRegistry(root, agent) {
  writeFileSync(join(root, "agents.json"), JSON.stringify({
    agents: { zc: { backend: "zcode", cwd: root, model: { id: "bigmodel-api/GLM-5.3" }, ...agent } },
  }), "utf8");
}

const checkNamed = (report, prefix) => report.checks.find((c) => c.name.startsWith(prefix));

test("key 只在 User 作用域 → INFO：凭据桥注入、不再建议重启终端", async () => {
  const KEY = "WAO_DOCTOR_COHERENCE_KEY_USER_SCOPE";
  let saved;
  let root;
  try {
    saved = process.env[KEY];
    delete process.env[KEY];
    root = makeRoot((dir) => ({ dsp: { backend: "deepseek-acp", cwd: dir, credentialEnv: KEY } }));
    const report = await doctorRun(root, {
      userEnvReader: async (name) => (name === KEY ? "dummy-user-scope" : undefined),
    });
    const check = report.checks.find((c) => c.name === `key_${KEY}`);
    assert.ok(check, `key_${KEY} 条目在场`);
    assert.equal(check.pass, true);
    assert.equal(check.level, "info");
    assert.equal(check.status, "info", "User 作用域命中不再 WARN（与派发/registry_list 同判 available）");
    assert.ok(!check.detail.includes("重启当前终端"), "不再给'重启当前终端'的指引");
  } finally {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("key 在进程环境 → 仍'已设置'（OK，不受影响）", async () => {
  const KEY = "WAO_DOCTOR_COHERENCE_KEY_PROCESS";
  let saved;
  let root;
  try {
    saved = process.env[KEY];
    process.env[KEY] = "dummy-process";
    root = makeRoot((dir) => ({ dsp: { backend: "deepseek-acp", cwd: dir, credentialEnv: KEY } }));
    const report = await doctorRun(root);
    const check = report.checks.find((c) => c.name === `key_${KEY}`);
    assert.ok(check, `key_${KEY} 条目在场`);
    assert.equal(check.pass, true);
    assert.equal(check.status, "ok");
    assert.equal(check.level, undefined);
  } finally {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("zcode binary 指向真实文件 → 无 backend_map、无 zcode_binary、无 registry_entry（在场零噪音）", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-zc-ok-"));
    writeFileSync(join(root, "zcode.cjs"), "/* dummy */", "utf8");
    writeZcodeRegistry(root, { binary: join(root, "zcode.cjs") });
    const report = await doctorRun(root);
    assert.equal(checkNamed(report, "backend_map_"), undefined, "zcode 有自有就绪面，不 WARN'无法映射'");
    assert.equal(checkNamed(report, "zcode_binary_"), undefined, "binary 文件在 → 不产生条目（零 OK 噪音）");
    assert.equal(checkNamed(report, "registry_entry_"), undefined, "条目可通过派发同款校验 → 无 registry_entry FAIL");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("zcode binary 指向不存在路径 → FAIL zcode_binary_<id>，仍无 backend_map", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-zc-miss-"));
    writeZcodeRegistry(root, { binary: join(root, "no-such-dir", "zcode.cjs") });
    const report = await doctorRun(root);
    const check = report.checks.find((c) => c.name === "zcode_binary_zc");
    assert.ok(check, "zcode_binary_zc 条目在场");
    assert.equal(check.pass, false);
    assert.equal(check.status, "fail", "binary 缺失=FAIL（派发时 node 加载不到 binary 口径）");
    assert.equal(checkNamed(report, "backend_map_"), undefined, "仍不 WARN'无法映射'");
    assert.equal(checkNamed(report, "registry_entry_"), undefined, "绝对路径在 normalizeAgent 是合法形状，不叠 registry_entry FAIL");
    assert.match(report.verdict, /BROKEN/, "FAIL 计入 verdict");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("zcode binary 字段缺失 → FAIL zcode_binary_<id>（且 registry_entry 同席 FAIL）", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-zc-nofield-"));
    writeZcodeRegistry(root, {});
    const report = await doctorRun(root);
    const binary = report.checks.find((c) => c.name === "zcode_binary_zc");
    assert.ok(binary, "zcode_binary_zc 条目在场");
    assert.equal(binary.pass, false);
    assert.equal(binary.status, "fail", "binary 字段缺失=FAIL");
    const entry = report.checks.find((c) => c.name === "registry_entry_zc");
    assert.ok(entry, "binary 缺失同时过不了 normalizeAgent（registry_entry FAIL 在场）");
    assert.equal(entry.pass, false);
    assert.equal(entry.status, "fail");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("zcode binary 相对路径 → FAIL zcode_binary_<id>（且 registry_entry 同席 FAIL）", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-zc-rel-"));
    writeZcodeRegistry(root, { binary: "zcode.cjs" });
    const report = await doctorRun(root);
    const binary = report.checks.find((c) => c.name === "zcode_binary_zc");
    assert.ok(binary, "zcode_binary_zc 条目在场");
    assert.equal(binary.pass, false);
    assert.equal(binary.status, "fail", "相对路径=FAIL");
    const entry = report.checks.find((c) => c.name === "registry_entry_zc");
    assert.ok(entry, "相对路径同时过不了 normalizeAgent（registry_entry FAIL 在场）");
    assert.equal(entry.status, "fail");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("zcode binary 指向已存在的目录 → FAIL zcode_binary_<id>（registry 校验不叠 FAIL）", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-zc-dir-"));
    writeZcodeRegistry(root, { binary: root });
    const report = await doctorRun(root);
    const check = report.checks.find((c) => c.name === "zcode_binary_zc");
    assert.ok(check, "zcode_binary_zc 条目在场");
    assert.equal(check.pass, false);
    assert.equal(check.status, "fail", "指向目录（非文件）=FAIL");
    assert.equal(checkNamed(report, "registry_entry_"), undefined, "绝对路径在 normalizeAgent 是合法形状");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("zcode binary 不带盘符的根路径 → WARN（pass: true）：落在哪个盘取决于派发时运行目录，doctor 无法确认", {
  skip: process.platform !== "win32" && "“有根但不带盘符”的路径只在 Windows 上存在（别的系统没有盘符，反斜杠也不是分隔符）",
}, async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-zc-rootless-"));
    // 单个反斜杠开头的根路径（源码 "\\..." = 运行期 \zcode-bin\zcode.cjs）——
    // path.parse().root 恰为 "\"；双反斜杠开头是 UNC 形状，照旧查文件。
    writeZcodeRegistry(root, { binary: "\\zcode-bin\\zcode.cjs" });
    const report = await doctorRun(root);
    const check = report.checks.find((c) => c.name === "zcode_binary_zc");
    assert.ok(check, "zcode_binary_zc 条目在场");
    assert.equal(check.pass, true, "不带盘符的根路径不判 FAIL（doctor 无从确认文件是否在）");
    assert.equal(check.level, "warn");
    assert.equal(check.status, "warn");
    assert.equal(checkNamed(report, "registry_entry_"), undefined, "isAbsolute 对该形状为真，normalizeAgent 不拒");
    assert.equal(checkNamed(report, "backend_map_"), undefined, "仍不 WARN'无法映射'");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

// 第 254 批：注册表 binary 落在 %LOCALAPPDATA% 下时给一条 INFO（MSIX 打包宿主会
// 把写进那里的程序重定向进应用包，后台 runner 看不见）——只是提示，不判失败、
// 不影响 verdict；不在其下或拿不到该环境值时不给。
test("b254: LOCALAPPDATA 下的 binary → INFO 提示 MSIX 重定向可能（不影响 verdict）；不在其下/拿不到值不给", {
  skip: process.platform !== "win32" && "%LOCALAPPDATA% 与 MSIX 重定向是 Windows 独有的（路径比较只认盘符/UNC 路径）",
}, async () => {
  const savedLocalAppData = process.env.LOCALAPPDATA;
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-b254-lad-"));
    const localAppData = join(root, "AppData", "Local");
    mkdirSync(join(localAppData, "Programs"), { recursive: true });
    writeFileSync(join(localAppData, "Programs", "zcode.cjs"), "/* dummy */", "utf8");
    writeZcodeRegistry(root, { binary: join(localAppData, "Programs", "zcode.cjs") });

    // 1) 值命中该安装目录 → 一条 INFO，文件在（zcode 自有检查照旧零噪音）。
    process.env.LOCALAPPDATA = localAppData;
    const hit = await doctorRun(root);
    const check = hit.checks.find((c) => c.name === "binary_localappdata_zc");
    assert.ok(check, "binary 在 LOCALAPPDATA 下 → 一条提示");
    assert.equal(check.pass, true, "只是提示，不判失败");
    assert.equal(check.level, "info");
    assert.equal(check.status, "info");
    assert.match(check.detail, /可能/, "只说可能是 MSIX 重定向（不是必然）");
    assert.match(check.detail, /MSIX/, "点名 MSIX 打包宿主");
    assert.match(check.detail, /spawn ENOENT 或找不到文件/, "失败形态写全（ZCode 这类经 node 加载的文件不会报 spawn ENOENT）");
    assert.match(check.detail, /可以忽略/, "普通安装器装的可忽略（避免每次都当真问题读）");
    assert.match(check.detail, /binary/, "指向注册表 binary 的写法");
    assert.equal(checkNamed(hit, "zcode_binary_"), undefined, "binary 文件在 → zcode 自有检查不产生条目");

    // 2) 值指向别处（binary 不在其下）→ 不给条目；3) 拿不到值 → 不给条目。
    //    三次 verdict 相同：INFO 不计入 verdict。
    process.env.LOCALAPPDATA = join(root, "not-the-install-root");
    const miss = await doctorRun(root);
    assert.equal(checkNamed(miss, "binary_localappdata_"), undefined, "不在 LOCALAPPDATA 下不给条目");
    delete process.env.LOCALAPPDATA;
    const noEnv = await doctorRun(root);
    assert.equal(checkNamed(noEnv, "binary_localappdata_"), undefined, "拿不到 LOCALAPPDATA 不给条目");
    assert.equal(miss.verdict, hit.verdict, "INFO 不改变 verdict");
    assert.equal(noEnv.verdict, hit.verdict, "INFO 不改变 verdict");
  } finally {
    if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = savedLocalAppData;
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("kimi-web worker → 无 backend_map；声明的 tokenEnv 仍在 key_* 检查面", async () => {
  const TOKEN_ENV = "WAO_DOCTOR_COHERENCE_KIMI_TOKEN";
  let root;
  try {
    root = makeRoot((dir) => ({
      kim: {
        backend: "kimi-web",
        serveUrl: "http://127.0.0.1:58628",
        model: { id: "kimi-code/k3-256k" },
        tokenEnv: TOKEN_ENV,
        cwd: dir,
      },
    }));
    const report = await doctorRun(root);
    assert.equal(checkNamed(report, "backend_map_"), undefined, "kimi-web 有自有就绪面，不 WARN'无法映射'");
    assert.equal(checkNamed(report, "registry_entry_"), undefined, "有效 kimi-web 条目无 registry_entry FAIL");
    const keyCheck = report.checks.find((c) => c.name === `key_${TOKEN_ENV}`);
    assert.ok(keyCheck, `声明的 tokenEnv 名 key_${TOKEN_ENV} 检查仍在`);
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("坏条目：缺 model.id 的 zcode → FAIL registry_entry_<id>，verdict 不是 HEALTHY", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-bad-zc-"));
    writeFileSync(join(root, "zcode.cjs"), "/* dummy */", "utf8");
    // model: undefined 经 JSON.stringify 落盘即字段缺席——normalizeAgent 拒缺 model.id。
    writeZcodeRegistry(root, { model: undefined, binary: join(root, "zcode.cjs") });
    const report = await doctorRun(root);
    const check = report.checks.find((c) => c.name === "registry_entry_zc");
    assert.ok(check, "registry_entry_zc 条目在场");
    assert.equal(check.pass, false);
    assert.equal(check.status, "fail", "normalizeAgent 拒缺 model.id → FAIL");
    assert.equal(checkNamed(report, "zcode_binary_"), undefined, "binary 文件在 → binary 面零噪音，FAIL 归属单一");
    assert.ok(!report.verdict.startsWith("HEALTHY"), "坏条目不得判 HEALTHY");
    assert.match(report.verdict, /BROKEN/, "FAIL 计入 verdict");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("坏条目：缺 tokenEnv 且无 kimiHome 的 kimi-web → FAIL registry_entry_<id>", async () => {
  let root;
  try {
    root = makeRoot((dir) => ({
      kim: {
        backend: "kimi-web",
        serveUrl: "http://127.0.0.1:58628",
        model: { id: "kimi-code/k3-256k" },
        cwd: dir,
      },
    }));
    const report = await doctorRun(root);
    const check = report.checks.find((c) => c.name === "registry_entry_kim");
    assert.ok(check, "registry_entry_kim 条目在场");
    assert.equal(check.pass, false);
    assert.equal(check.status, "fail", "normalizeAgent 拒缺 tokenEnv → FAIL");
    assert.match(report.verdict, /BROKEN/, "FAIL 计入 verdict");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("BACKEND_OWN_READINESS 成员绊线：恰好 zcode 与 kimi-web", () => {
  assert.deepEqual(
    Object.keys(BACKEND_OWN_READINESS).sort(),
    ["kimi-web", "zcode"],
    "新增成员必须同时在 doctor 加它的自有就绪检查并补用例",
  );
});

// ── 复核席第三轮（2026-10-28）：非法 id 键名分流 ────────────────────────────

test("非法 id 键名：恰好一条只报个数的 registry_entry_invalid_id FAIL；json 与文本整段输出都不回显键名；合法 worker 检查照常", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-badid-"));
    writeFileSync(join(root, "zcode.cjs"), "/* dummy */", "utf8");
    writeFileSync(join(root, "agents.json"), JSON.stringify({
      agents: {
        // 其余字段全部合法——问题只在键名（换行+敏感串：不回显纪律的最强反例形状，
        // 换行若被回显还能在文本输出里伪造一行 [FAIL] 检查）。
        "SECRET_SENTINEL\n[FAIL] forged": {
          backend: "zcode",
          cwd: root,
          model: { id: "bigmodel-api/GLM-5.3" },
          binary: join(root, "zcode.cjs"),
        },
        // 合法 worker：binary 指向不存在的文件 → zcode_binary_zc FAIL 应照常在场。
        zc: {
          backend: "zcode",
          cwd: root,
          model: { id: "bigmodel-api/GLM-5.3" },
          binary: join(root, "no-such.cjs"),
        },
      },
    }), "utf8");

    const jsonLines = await doctorRunLines(root, ["--format", "json"]);
    const jsonRaw = jsonLines.join("\n");
    assert.ok(!jsonRaw.includes("SECRET_SENTINEL"), "json 整段输出不得回显非法键名的任何部分");
    assert.ok(!jsonRaw.includes("forged"), "json 整段输出不得回显非法键名的任何部分");
    const report = JSON.parse(jsonLines.find((l) => l.trimStart().startsWith("{")));
    const invalid = report.checks.filter((c) => c.name === "registry_entry_invalid_id");
    assert.equal(invalid.length, 1, "恰好一条 registry_entry_invalid_id");
    assert.equal(invalid[0].pass, false);
    assert.equal(invalid[0].status, "fail");
    assert.ok(invalid[0].detail.includes("1 个"), "detail 只报个数");
    assert.ok(!invalid[0].detail.includes("SECRET_SENTINEL"), "detail 不回显键名");
    const zcBinary = report.checks.find((c) => c.name === "zcode_binary_zc");
    assert.ok(zcBinary, "合法 worker 的 zcode_binary 检查照常在场");
    assert.equal(zcBinary.pass, false, "binary 不在 → 照常 FAIL");
    assert.match(report.verdict, /BROKEN/, "FAIL 计入 verdict");

    const textLines = await doctorRunLines(root, []);
    const textRaw = textLines.join("\n");
    assert.ok(!textRaw.includes("SECRET_SENTINEL"), "文本输出不得回显非法键名的任何部分");
    assert.ok(!textRaw.includes("forged"), "文本输出不得回显非法键名的任何部分");
    assert.ok(textRaw.includes("registry_entry_invalid_id"), "文本输出仍能看到该 FAIL 的固定名字");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("退役说法反证：user_env INFO 的 detail 无'身份探针'；缺 key FAIL 的 detail/fix 无'新开终端生效'", async () => {
  const KEY_USER = "WAO_DOCTOR_COHERENCE_RETIRE_USER";
  const KEY_MISSING = "WAO_DOCTOR_COHERENCE_RETIRE_MISSING";
  let savedUser;
  let savedMissing;
  let root;
  try {
    savedUser = process.env[KEY_USER];
    delete process.env[KEY_USER];
    savedMissing = process.env[KEY_MISSING];
    delete process.env[KEY_MISSING];
    root = makeRoot((dir) => ({
      dsp_user: { backend: "deepseek-acp", cwd: dir, credentialEnv: KEY_USER },
      dsp_miss: { backend: "deepseek-acp", cwd: dir, credentialEnv: KEY_MISSING },
    }));
    const report = await doctorRun(root, {
      userEnvReader: async (name) => (name === KEY_USER ? "dummy-user-scope" : undefined),
    });
    const info = report.checks.find((c) => c.name === `key_${KEY_USER}`);
    assert.ok(info, `key_${KEY_USER} 条目在场`);
    assert.equal(info.level, "info");
    assert.equal(info.status, "info");
    assert.ok(!info.detail.includes("身份探针"), "'身份探针'说法已退役，不得回流 detail");
    const missing = report.checks.find((c) => c.name === `key_${KEY_MISSING}`);
    assert.ok(missing, `key_${KEY_MISSING} 条目在场`);
    assert.equal(missing.pass, false);
    assert.ok(!missing.detail.includes("新开终端生效"), "'新开终端生效'说法已退役，不得回流 detail");
    assert.ok(!missing.fix.includes("新开终端生效"), "'新开终端生效'说法已退役，不得回流 fix");
  } finally {
    if (savedUser === undefined) delete process.env[KEY_USER];
    else process.env[KEY_USER] = savedUser;
    if (savedMissing === undefined) delete process.env[KEY_MISSING];
    else process.env[KEY_MISSING] = savedMissing;
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

// “不带盘符”只是 Windows 的说法——下面两条注入 platform，三个系统上各测两边。
test("zcode binary 正斜杠根路径 → WARN（pass: true）：与反斜杠同判'不带盘符'", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-zc-fwd-root-"));
    writeZcodeRegistry(root, { binary: "/zcode-bin/zcode.cjs" });
    const report = await doctorRun(root, { platform: "win32" });
    const check = report.checks.find((c) => c.name === "zcode_binary_zc");
    assert.ok(check, "zcode_binary_zc 条目在场");
    assert.equal(check.pass, true, "正斜杠根路径同样无从确认文件是否在，不判 FAIL");
    assert.equal(check.level, "warn");
    assert.equal(check.status, "warn");
    assert.equal(checkNamed(report, "registry_entry_"), undefined, "isAbsolute 对该形状为真，normalizeAgent 不拒");
    assert.equal(checkNamed(report, "backend_map_"), undefined, "仍不 WARN'无法映射'");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("非 Windows：'/' 开头就是完整路径——照查文件，不在即 FAIL，不说'不带盘符'", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-zc-posix-root-"));
    writeZcodeRegistry(root, { binary: "/zcode-bin/zcode.cjs" });
    const report = await doctorRun(root, { platform: "linux" });
    const check = report.checks.find((c) => c.name === "zcode_binary_zc");
    assert.ok(check, "zcode_binary_zc 条目在场");
    assert.equal(check.pass, false);
    assert.doesNotMatch(check.detail, /不带盘符/);
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("backend_map 的 hasOwn 守卫：backend 为 constructor/__proto__ 的 worker 各出一条 WARN，不静默", async () => {
  let root;
  try {
    root = makeRoot((dir) => ({
      ctorProbe: { backend: "constructor", cwd: dir },
      protoProbe: { backend: "__proto__", cwd: dir },
    }));
    const report = await doctorRun(root);
    for (const [id, backend] of [["ctorProbe", "constructor"], ["protoProbe", "__proto__"]]) {
      const check = report.checks.find((c) => c.name === `backend_map_${id}`);
      assert.ok(check, `backend_map_${id} 条目在场（裸 [backend] 取值会静默漏检）`);
      assert.equal(check.pass, true);
      assert.equal(check.level, "warn");
      assert.equal(check.status, "warn");
      assert.ok(check.detail.includes(backend), "detail 归因到该 backend 名");
    }
    assert.equal(checkNamed(report, "registry_entry_"), undefined, "未知 backend 不做条目校验（向前兼容设计）");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

// ── TD-318（2026-10-28）：registry 解析报错与文本输出的配置内容零漏出 ──────────

test("TD-318: 坏 JSON registry——registry_loads detail 零源文本；json 与文本整段输出都不含哨兵", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-badjson-"));
    // V8 对该形状的报错自带源文本片段（..."ENTINEL": undefined}"... is not valid
    // JSON）——旧实现把 error.message 拼进 registry_loads detail，registry 原文
    // 进输出。安全解析（src/safeText.js）只给固定文案 + 行列号。
    writeFileSync(join(root, "agents.json"), `{"TD318_LEAK_SENTINEL": undefined}`, "utf8");

    const jsonLines = await doctorRunLines(root, ["--format", "json"]);
    const jsonRaw = jsonLines.join("\n");
    assert.ok(!jsonRaw.includes("TD318_LEAK_SENTINEL"), "json 整段输出不得回显源文本");
    const report = JSON.parse(jsonLines.find((l) => l.trimStart().startsWith("{")));
    const loadCheck = report.checks.find((c) => c.name === "registry_loads");
    assert.ok(loadCheck, "registry_loads 恒在场（P2-1）");
    assert.equal(loadCheck.level, "warn", "解析失败 = WARN（→ DEGRADED），既有契约不变");
    assert.ok(!loadCheck.detail.includes("TD318_LEAK_SENTINEL"), "detail 零源文本");
    assert.match(loadCheck.detail, /不是合法的 JSON/, "detail 是安全解析的固定文案");

    const textLines = await doctorRunLines(root, []);
    const textRaw = textLines.join("\n");
    assert.ok(!textRaw.includes("TD318_LEAK_SENTINEL"), "文本整段输出不得回显源文本");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("TD-318: backend 含换行——文本输出不出现被伪造的行（backend_map detail 转义）；json 原值不变", async () => {
  let root;
  try {
    root = makeRoot((dir) => ({
      evil_worker: { backend: "evil\n[FAIL] forged", cwd: dir },
    }));

    // json 契约不变：backend_map 的 detail 保留原值（含真实换行，由 JSON 转义承载）。
    const jsonLines = await doctorRunLines(root, ["--format", "json"]);
    const report = JSON.parse(jsonLines.find((l) => l.trimStart().startsWith("{")));
    const mapCheck = report.checks.find((c) => c.name === "backend_map_evil_worker");
    assert.ok(mapCheck, "backend_map_evil_worker WARN 在场");
    assert.ok(mapCheck.detail.includes("evil\n[FAIL] forged"), "json detail 保持原值（JSON 输出不变）");

    // 文本模式：detail 里的换行必须转成可见写法，不得出现被伪造的行。
    const textLines = await doctorRunLines(root, []);
    const textRaw = textLines.join("\n");
    const forged = textLines.filter((l) => l.trimStart().startsWith("[FAIL] forged"));
    assert.equal(forged.length, 0, `文本输出不得出现被伪造的行，实际: ${JSON.stringify(forged)}`);
    assert.ok(textRaw.includes("evil\\n[FAIL] forged"), "backend 值以可见转义（\\n 字面量）呈现");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

// ── TD-318 会审修（补齐转义点用例，doctor 文本模式）──────────────────────────
// 两个此前没钉住的渲染点：检查名里的换行（registry env 块键名直进 env_<id>_<名>
// 检查名）与 invocation_method 的动态值（installLines 嵌外部来源值——PATH 上的
// wao 路径、各安装根 package.json 版本等；值里自带的换行会借渲染端的 split("\n")
// 例外以真实换行回流，伪造一行检查结果。会审已用带换行的版本值复现，修复=拼行时
// 就地转义）。两条都对物理行断言"没有任何一行以伪造的那段开头"。

test("TD-318: 检查名含换行（registry env 块键名）——文本输出不被伪造；json 名保持原值", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-envnl-"));
    writeFileSync(join(root, "zcode.cjs"), "/* dummy */", "utf8");
    writeZcodeRegistry(root, {
      binary: join(root, "zcode.cjs"),
      env: { "evil\n[FAIL] forged": "1" },
    });

    // json 契约不变：检查名保留原值（含真实换行，由 JSON 转义承载）。
    const jsonLines = await doctorRunLines(root, ["--format", "json"]);
    const report = JSON.parse(jsonLines.find((l) => l.trimStart().startsWith("{")));
    const envCheck = report.checks.find((c) => c.name.startsWith("env_zc_evil"));
    assert.ok(envCheck, "env 块键名产生 env_zc_<名> 检查");
    assert.ok(envCheck.name.includes("evil\n[FAIL] forged"), "json 检查名保持原值（JSON 输出不变）");

    // 文本模式：名字里的换行必须转成可见写法，不得出现被伪造的物理行。
    const textLines = await doctorRunLines(root, []);
    const physical = textLines.join("\n").split("\n");
    const forged = physical.filter((l) => l.startsWith("[FAIL] forged"));
    assert.equal(forged.length, 0, `文本输出不得出现被伪造的行，实际: ${JSON.stringify(forged)}`);
    assert.ok(textLines.join("\n").includes("env_zc_evil\\n[FAIL] forged"), "检查名以可见转义（\\n 字面量）呈现");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("TD-318: invocation_method 动态值含换行（installer 根版本）——不被伪造；程序自己的多行排版仍是多行", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-readiness-invm-"));
    // 注入缝：config.homeDir 指到临时"主目录"，放一个版本号含换行的
    // wao/package.json，doctor 的 installer 根探测就会读到它（PATH/skills 探测
    // 照常真跑，断言只针对载荷与排版，不钉机器状态）。
    const fakeHome = join(root, "home");
    mkdirSync(join(fakeHome, "wao"), { recursive: true });
    writeFileSync(join(fakeHome, "wao", "package.json"), JSON.stringify({ version: "evil\n[FAIL] forged" }), "utf8");
    writeFileSync(join(root, "zcode.cjs"), "/* dummy */", "utf8");
    writeZcodeRegistry(root, { binary: join(root, "zcode.cjs") });

    const textLines = await doctorRunLines(root, [], { homeDir: fakeHome });
    const textRaw = textLines.join("\n");
    // 载荷以真实换行回流 = 伪造行（修复前实测：installer 行与版本漂移行各伪造一行）。
    const physical = textRaw.split("\n");
    const forged = physical.filter((l) => l.startsWith("[FAIL] forged"));
    assert.equal(forged.length, 0, `文本输出不得出现被伪造的行，实际: ${JSON.stringify(forged)}`);
    assert.ok(!textRaw.includes("evil\n[FAIL] forged"), "版本值不再以真实换行出现");
    assert.ok(textRaw.includes("evil\\n[FAIL] forged"), "版本值以可见转义（\\n 字面量）呈现");
    // 程序自己的多行排版保留：invocation_method 前缀行与后续安装形态行仍是
    // 不同的物理行（过度转义会把 join("\n") 的排版换行也吞掉）。
    const head = physical.filter((l) => l.includes("invocation_method:"));
    assert.equal(head.length, 1, "invocation_method 前缀行在场");
    const layoutLines = physical.filter((l) => l.includes("当前检出（安装权威候选之一）"));
    assert.ok(layoutLines.length >= 1, "安装形态内容行在场");
    assert.ok(!layoutLines.some((l) => l.includes("invocation_method:")), "排版换行保留：内容行与前缀行是不同物理行");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("初次安装毛刺修: 当前检出行是规范化根路径——不再带 src\\commands\\..\\.. 的未解析段", async () => {
  let root;
  try {
    root = makeRoot((dir) => ({}));
    const textLines = await doctorRunLines(root, []);
    const layoutLines = textLines.join("\n").split("\n").filter((l) => l.includes("当前检出（安装权威候选之一）"));
    assert.ok(layoutLines.length >= 1, "当前检出行在场（文本模式）");
    // 修复前的字符串拼接会把 "...\src\commands\..\.." 原样带进输出（正/反斜杠
    // 两种分隔形态都反证）；resolve 规范化后不得再出现 ".." 路径段。
    assert.ok(
      layoutLines.every((l) => !l.includes("/../") && !l.includes("\\..\\")),
      `当前检出行不得携带未解析的 ".." 路径段：${JSON.stringify(layoutLines)}`,
    );
    // 规范化后的路径仍指向本检出根（src/commands 的上两级）。
    assert.ok(
      layoutLines.some((l) => l.includes(join(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")))),
      "当前检出行是本检出的规范化根路径",
    );
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

// ── 本批（第 5 组）：absent 槽位 + 确知已注册 WAO MCP → WARN（真缺口）────────────

// 干净初态根：完整 .wao/ 六槽位 + 空 registry + 注入主目录——非槽位面全绿，
// verdict 断言只反映槽位升级的分级。
function makeCleanRoot() {
  const root = mkdtempSync(join(tmpdir(), "wao-doctor-skillgap-"));
  mkdirSync(join(root, ".wao"), { recursive: true });
  writeFileSync(join(root, ".wao", "project.md"), "", "utf8");
  for (const slot of ["decisions", "pipeline", "handoff", "runs", "migration"]) {
    mkdirSync(join(root, ".wao", slot), { recursive: true });
  }
  writeFileSync(join(root, "agents.json"), JSON.stringify({ agents: {} }), "utf8");
  return root;
}

const absentClaudeSlot = (root) => ({
  dir: ".claude/skills",
  slotPath: join(root, "fixture-claude-slot"),
  hosts: ["claude-code"],
  state: "absent",
  target: null,
});

test("本批: absent 槽位 + 宿主已注册 WAO MCP → WARN 点名宿主、fix 给 skill link（计入 verdict）", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const report = await doctorRun(root, {
      args: ["--format", "json", "--cwd", root],
      homeDir: join(root, "home"),
      skillSlotInventory: () => [absentClaudeSlot(root)],
      hostRegistrationProbe: async (host) => (host === "claude-code" ? "registered" : "not_registered"),
    });
    const check = report.checks.find((c) => c.name === "skill_slot_claude-skills");
    assert.ok(check, "缺槽位检查在场");
    assert.equal(check.pass, true, "advisory WARN 不判 fail");
    assert.equal(check.level, "warn");
    assert.equal(check.status, "warn");
    assert.match(check.detail, /claude-code/, "点名接了 MCP 的宿主");
    assert.match(check.detail, /已注册/, "写明注册状态");
    assert.match(check.detail, /SKILL\.md/, "写明 Lead 看不到操作手册");
    assert.match(check.fix, /skill link --host claude-code --apply/, "fix 给该宿主的 skill link 命令");
    assert.match(report.verdict, /DEGRADED/, "真缺口计入 verdict（唯一例外于槽位恒 INFO）");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: registered_other_target 维持 INFO（装的是别份 WAO 的技能，本检出不替它报缺口）", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const report = await doctorRun(root, {
      args: ["--format", "json", "--cwd", root],
      homeDir: join(root, "home"),
      skillSlotInventory: () => [absentClaudeSlot(root)],
      hostRegistrationProbe: async () => "registered_other_target",
    });
    const check = report.checks.find((c) => c.name === "skill_slot_claude-skills");
    assert.ok(check, "缺槽位检查在场");
    assert.equal(check.level, "info", "other_target 不升 WARN（本检出的 doctor 不替别份安装报缺口）");
    assert.equal(report.verdict, "HEALTHY（advisory，非门禁）");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: registered 但宿主自己的技能目录里已有 wao-orchestrator（任意形态）→ 不算缺，维持 INFO", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const home = join(root, "home");
    // codex 的 alsoReads 目录 ~/.codex/skills：放一个普通目录形态的 wao-orchestrator。
    mkdirSync(join(home, ".codex", "skills", "wao-orchestrator"), { recursive: true });
    const agentsSlot = {
      dir: ".agents/skills",
      slotPath: join(root, "fixture-agents-slot"),
      hosts: ["codex", "kimi-code"],
      state: "absent",
      target: null,
    };
    const report = await doctorRun(root, {
      args: ["--format", "json", "--cwd", root],
      homeDir: home,
      skillSlotInventory: () => [agentsSlot],
      hostRegistrationProbe: async (host) => (host === "codex" ? "registered" : "not_registered"),
    });
    const check = report.checks.find((c) => c.name === "skill_slot_agents-skills");
    assert.ok(check, "缺槽位检查在场");
    assert.equal(check.level, "info", "宿主自己目录里已有技能 → 不升 WARN");
    assert.equal(report.verdict, "HEALTHY（advisory，非门禁）");

    // 断链形态也算"装了"（lstat 不穿透链接；目标不可达仍不误报缺口）。
    rmSync(join(home, ".codex", "skills", "wao-orchestrator"), { recursive: true, force: true });
    symlinkSync(join(home, "no-such-target"), join(home, ".codex", "skills", "wao-orchestrator"),
      process.platform === "win32" ? "junction" : "dir");
    const brokenReport = await doctorRun(root, {
      args: ["--format", "json", "--cwd", root],
      homeDir: home,
      skillSlotInventory: () => [agentsSlot],
      hostRegistrationProbe: async (host) => (host === "codex" ? "registered" : "not_registered"),
    });
    const brokenCheck = brokenReport.checks.find((c) => c.name === "skill_slot_agents-skills");
    assert.equal(brokenCheck.level, "info", "断链的 wao-orchestrator 也算装了（不误报）");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: 未注册 / 探测 unknown / 探测抛错 → 维持 INFO，verdict HEALTHY", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const cases = [
      ["未注册", async () => "not_registered"],
      ["unknown", async () => "unknown"],
      ["抛错", async () => { throw new Error("probe boom"); }],
    ];
    for (const [label, probe] of cases) {
      const report = await doctorRun(root, {
        args: ["--format", "json", "--cwd", root],
        homeDir: join(root, "home"),
        skillSlotInventory: () => [absentClaudeSlot(root)],
        hostRegistrationProbe: probe,
      });
      const check = report.checks.find((c) => c.name === "skill_slot_claude-skills");
      assert.ok(check, `${label}：缺槽位检查在场`);
      assert.equal(check.level, "info", `${label}：探测不出注册就不报缺口`);
      assert.equal(check.status, "info");
      assert.equal(report.verdict, "HEALTHY（advisory，非门禁）", `${label}：verdict 不受影响`);
    }
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: 共享槽位只报一条，点名已注册的那家；linked-current 即使已注册也维持 INFO；非 absent 槽位零探测", async () => {
  let root;
  try {
    root = makeCleanRoot();
    // 共享槽位（codex + kimi-code）：只有 kimi-code 已注册 → 一条 WARN 点名 kimi-code。
    const sharedSlot = {
      dir: ".agents/skills",
      slotPath: join(root, "fixture-agents-slot"),
      hosts: ["codex", "kimi-code"],
      state: "absent",
      target: null,
    };
    const warnReport = await doctorRun(root, {
      args: ["--format", "json", "--cwd", root],
      homeDir: join(root, "home"),
      skillSlotInventory: () => [sharedSlot],
      hostRegistrationProbe: async (host) => (host === "kimi-code" ? "registered" : "not_registered"),
    });
    const warns = warnReport.checks.filter((c) => c.name === "skill_slot_agents-skills");
    assert.equal(warns.length, 1, "同一槽位只出一条");
    assert.equal(warns[0].level, "warn");
    assert.match(warns[0].detail, /kimi-code/, "点名已注册的宿主");
    assert.ok(!warns[0].detail.includes("codex 的 WAO MCP 已注册"), "未注册的宿主不被点名");
    assert.equal(warns[0].fix.includes("也可用"), false, "只有一个已注册宿主时 fix 不给备选");

    // linked-current 即使已注册也不升 WARN（已链接不是缺口）。
    const linkedSlot = { ...absentClaudeSlot(root), state: "linked-current", target: root };
    let linkedProbeCalls = 0;
    const linkedReport = await doctorRun(root, {
      args: ["--format", "json", "--cwd", root],
      homeDir: join(root, "home"),
      skillSlotInventory: () => [linkedSlot],
      hostRegistrationProbe: async () => { linkedProbeCalls += 1; return "registered"; },
    });
    const linkedCheck = linkedReport.checks.find((c) => c.name === "skill_slot_claude-skills");
    assert.equal(linkedCheck.level, "info", "linked-current 维持 INFO");
    assert.equal(linkedReport.verdict, "HEALTHY（advisory，非门禁）");

    // 耗时纪律：非 absent 槽位不做注册探测（linked-current 用例探测 0 次）。
    assert.equal(linkedProbeCalls, 0, "只对 absent 槽位的宿主探测");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

// ── 本批（第 6 组）：worker 纯净模式——minimax 车道的个人技能源停用核对 ──────────
// config.yaml 含使用者的 API key：用明显的假 key 字面量钉死"任何输出不含 key 的
// 任何字符"（json 与 text 两种输出面都查）；解析只取三项开关值。
// 隔离：数据目录与 config.yaml 全在临时目录；homeDir 注入——不读真实主目录。

const MINIMAX_FAKE_KEY = "MMX-FAKE-KEY-SENTINEL-42";
const minimaxPurityOf = (report) => report.checks.find((c) => c.name === "worker_purity_mm");

function writeMinimaxRegistry(root, dataDir) {
  writeFileSync(join(root, "agents.json"), JSON.stringify({
    agents: { mm: {
      backend: "minimax-code",
      cwd: root,
      credentialEnv: "TEST_DOCTOR_MINIMAX_KEY",
      env: {
        ...(dataDir ? { MINIMAX_DATA_DIR: dataDir, MCODE_REGION: "cn" } : {}),
      },
    } },
  }), "utf8");
}

async function minimaxDoctorRun(root, { configYaml = null, withDataDir = true } = {}) {
  const dataDir = join(root, "minimax-data");
  if (withDataDir) mkdirSync(dataDir, { recursive: true });
  if (configYaml !== null) writeFileSync(join(dataDir, "config.yaml"), configYaml, "utf8");
  writeMinimaxRegistry(root, withDataDir ? dataDir : null);
  const options = {
    userEnvReader: async (name) => (name === "TEST_DOCTOR_MINIMAX_KEY" ? "dummy-user-scope" : undefined),
    homeDir: join(root, "home"),
  };
  const jsonLines = await doctorRunLines(root, ["--format", "json", "--cwd", root], options);
  const jsonRaw = jsonLines.join("\n");
  const report = JSON.parse(jsonLines.find((l) => l.trimStart().startsWith("{")));
  const textLines = await doctorRunLines(root, ["--cwd", root], options);
  return { report, jsonRaw, textRaw: textLines.join("\n") };
}

test("本批: minimax 三项全停用（flow 与分行两种写法混用）→ 零条目", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-purity-mm-ok-"));
    const { report } = await minimaxDoctorRun(root, {
      configYaml: [
        "skills:",
        "  external:",
        "    sources:",
        "      user-cc: { enabled: false }",
        "      user-codex:",
        "        enabled: false",
        "      user-agents: { enabled: false }",
      ].join("\n"),
    });
    assert.equal(minimaxPurityOf(report), undefined, "三项全 enabled:false → 无 worker_purity 条目");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: minimax 缺一项（enabled: true / 没写 / 读不出都算缺）→ INFO 点名缺项、fix 给要补的行", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-purity-mm-miss-"));
    const { report } = await minimaxDoctorRun(root, {
      configYaml: [
        "skills:",
        "  external:",
        "    sources:",
        "      user-cc: { enabled: false }",
        "      user-codex: { enabled: true }",
        "      user-agents: { enabled: false ",
      ].join("\n"),
    });
    const check = minimaxPurityOf(report);
    assert.ok(check, "worker_purity_mm 条目在场");
    assert.equal(check.pass, true, "advisory INFO 不判 fail");
    assert.equal(check.level, "info");
    assert.equal(check.status, "info");
    assert.match(check.detail, /缺：user-codex、user-agents/, "恰好点名未停用的两项");
    assert.match(check.detail, /个人技能/, "写明后果");
    assert.match(check.fix, /user-codex: \{ enabled: false \}/, "fix 给要补的那行");
    assert.match(check.fix, /已有同名项/, "fix 写明改法：已有同名项改 enabled，没有再补");
    assert.ok(!check.fix.includes("user-cc: { enabled: false }"), "已停用的项不进 fix");
    assert.match(check.fix, /minimax 车道的一次性启用/, "fix 指路 lanes.md");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: minimax 文件里有 key 时零漏出——json 与 text 输出都不含 key 的任何字符；乱写法按未停用", async () => {
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-doctor-purity-mm-key-"));
    const { report, jsonRaw, textRaw } = await minimaxDoctorRun(root, {
      configYaml: [
        `api_key: "${MINIMAX_FAKE_KEY}"`,
        "skills:",
        "  external:",
        "    sources:",
        '      user-cc: { enabled: "false" }',
        "      user-codex:",
        "        path: ~/.claude/skills",
        "      user-agents: { enabled: false } trailing",
      ].join("\n"),
    });
    const check = minimaxPurityOf(report);
    assert.ok(check, "乱写法（引号值/别的键/行尾拖尾）→ 三项按未停用 → INFO");
    assert.equal(check.level, "info");
    assert.match(check.detail, /user-cc/, "引号里的 false 不算停用");
    assert.match(check.detail, /user-codex/, "下一行是别的键=没认出");
    assert.match(check.detail, /user-agents/, "拖尾的 flow 行不算");
    assert.ok(!jsonRaw.includes(MINIMAX_FAKE_KEY), "json 整段输出不含假 key 的任何字符");
    assert.ok(!textRaw.includes(MINIMAX_FAKE_KEY), "text 整段输出不含假 key 的任何字符");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

// ── 本批（批 1 `au` 启动器别名底座）：全局 CLI shim 归属探测 ─────────────────
//
// 安全契约（任务书约束 4）：`au` 在外部生态可能被第三方占用（如 Aurelia CLI）——
// inspectGlobalShim 先核验 shim 指向 Agent Union 的 bin/wao.js 入口，确认归属后
// 才读版本（版本取自目标检出 package.json），绝不对外部程序执行 --version。
// 单测形态：Windows .cmd/junction 用真实 fs + 临时目录（.cmd/junction 按系统跳过
// 的既有纪律）；symlink 形态 POSIX-only；悬空链接与归属核验边界用注入 fs 的纯
// 形态（跨平台）。命令层经 config.inspectGlobalShim 整体注入。
//
// 断言纪律沿本文件：只钉 name/state 字段与闭集，不钉文案原句以外的东西。

/** 全局 shim 探测夹具：临时 npm 前缀 + 临时"检出"（package.json + bin/wao.js）。 */
function makeShimFixture({ pkgName = "agent-union", pkgBin = { au: "bin/wao.js", wao: "bin/wao.js" }, version = "9.9.8" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wao-doctor-shim-"));
  const prefix = join(root, "npm-prefix");
  const store = join(root, "store", "checkout");
  mkdirSync(join(prefix, "node_modules"), { recursive: true });
  mkdirSync(join(store, "bin"), { recursive: true });
  writeFileSync(join(store, "package.json"), JSON.stringify({ name: pkgName, version, bin: pkgBin }), "utf8");
  writeFileSync(join(store, "bin", "wao.js"), "// bin entry\n", "utf8");
  return { root, prefix, store };
}

/** 记录全部 spawn 调用的 stub——"绝不执行 shim / --version"的取证面。 */
function shimSpawnOf(stdout) {
  const calls = [];
  return {
    calls,
    spawn: (file, args) => { calls.push([file, ...args]); return { status: 0, stdout }; },
  };
}

const winShimOnlySkip = process.platform !== "win32" && ".cmd 文本 shim 与 junction 是 Windows 形态（别的系统没有）";

test("GLOBAL_CLI_COMMANDS 闭集：恰好 au 与 wao（冻结，不设第三个名字）", () => {
  assert.deepEqual([...GLOBAL_CLI_COMMANDS], ["au", "wao"]);
  assert.ok(Object.isFrozen(GLOBAL_CLI_COMMANDS));
});

test("inspectGlobalShim: Windows .cmd shim → 当前检出（npm link 的 agent-union 布局）", { skip: winShimOnlySkip }, () => {
  const { root, prefix, store } = makeShimFixture();
  try {
    symlinkSync(store, join(prefix, "node_modules", "agent-union"), "junction");
    const auCmd = join(prefix, "au.cmd");
    writeFileSync(auCmd, [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b %errorlevel%",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '%_prog%  "%dp0%\\node_modules\\agent-union\\bin\\wao.js" %*',
    ].join("\r\n"), "utf8");
    const { calls, spawn } = shimSpawnOf([auCmd, join(prefix, "au"), join(prefix, "au.ps1")].join("\r\n"));
    const r = inspectGlobalShim("au", { platform: "win32", checkoutRoot: store, spawn });
    assert.deepEqual(calls, [["where", "au"]], "只问 where，绝不执行该命令或 --version");
    assert.equal(r.state, "owned", `真实 npm link 形状应判 owned（实得 ${JSON.stringify(r)}）`);
    assert.equal(r.sameCheckout, true, "目标检出=checkoutRoot → sameCheckout");
    assert.equal(r.version, "9.9.8", "版本取自目标检出 package.json");
    assert.equal(resolve(r.targetRoot).toLowerCase(), resolve(store).toLowerCase());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectGlobalShim: Windows .cmd shim → 当前检出（旧包名 windows-agent-orchestrator-poc，只有 bin.wao）", { skip: winShimOnlySkip }, () => {
  const { root, prefix, store } = makeShimFixture({
    pkgName: "windows-agent-orchestrator-poc",
    pkgBin: { wao: "bin/wao.js" },
  });
  try {
    symlinkSync(store, join(prefix, "node_modules", "windows-agent-orchestrator-poc"), "junction");
    writeFileSync(join(prefix, "wao.cmd"),
      '%_prog%  "%dp0%\\node_modules\\windows-agent-orchestrator-poc\\bin\\wao.js" %*\r\n', "utf8");
    const r = inspectGlobalShim("wao", {
      platform: "win32",
      checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: join(prefix, "wao.cmd") + "\r\n" }),
    });
    assert.equal(r.state, "owned", `bin.wao === "bin/wao.js" 即确认归属（实得 ${JSON.stringify(r)}）`);
    assert.equal(r.sameCheckout, true);
    assert.equal(r.version, "9.9.8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectGlobalShim: where 多行时 .cmd 优先；无 .cmd 时无扩展 sh 垫片与 .ps1（$basedir 形）都归属成功", { skip: winShimOnlySkip }, () => {
  const { root, prefix, store } = makeShimFixture();
  try {
    symlinkSync(store, join(prefix, "node_modules", "agent-union"), "junction");
    writeFileSync(join(prefix, "au.cmd"),
      `%_prog%  "%dp0%\\node_modules\\agent-union\\bin\\wao.js" %*\r\n`, "utf8");
    writeFileSync(join(prefix, "au"),
      `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec "$basedir/node"  "$basedir/node_modules/agent-union/bin/wao.js" "$@"\n`, "utf8");
    writeFileSync(join(prefix, "au.ps1"),
      `& "$basedir/node_modules/agent-union/bin/wao.js"  $args\r\n`, "utf8");
    // ① where 三行（npm 全局前缀的真实顺序）→ .cmd 优先。
    const r1 = inspectGlobalShim("au", {
      platform: "win32", checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: [join(prefix, "au"), join(prefix, "au.cmd"), join(prefix, "au.ps1")].join("\r\n") }),
    });
    assert.equal(r1.state, "owned");
    assert.equal(r1.shimPath, join(prefix, "au.cmd"), "可执行扩展优先");
    // ② 摘掉 .cmd → 无扩展 sh 垫片（$basedir/../lib 形，POSIX 前缀布局）。
    rmSync(join(prefix, "au.cmd"));
    const r2 = inspectGlobalShim("au", {
      platform: "win32", checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: [join(prefix, "au"), join(prefix, "au.ps1")].join("\r\n") }),
    });
    assert.equal(r2.state, "owned");
    assert.equal(r2.shimPath, join(prefix, "au"), "无 .cmd 时取首行（无扩展 sh 垫片）");
    // ③ 只剩 .ps1 → $basedir 前向斜杠形照常解析。
    rmSync(join(prefix, "au"));
    const r3 = inspectGlobalShim("au", {
      platform: "win32", checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: join(prefix, "au.ps1") + "\r\n" }),
    });
    assert.equal(r3.state, "owned");
    assert.equal(r3.shimPath, join(prefix, "au.ps1"));
    assert.equal(r3.version, "9.9.8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectGlobalShim: 断链 .cmd（引用 bin/wao.js 但目标检出已删）→ broken，给目标路径", { skip: winShimOnlySkip }, () => {
  const { root, prefix, store } = makeShimFixture();
  try {
    // 不建 junction：shim 引用 node_modules\agent-union\bin\wao.js 但那里不存在。
    const auCmd = join(prefix, "au.cmd");
    writeFileSync(auCmd,
      '%_prog%  "%dp0%\\node_modules\\agent-union\\bin\\wao.js" %*\r\n', "utf8");
    const r = inspectGlobalShim("au", {
      platform: "win32", checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: auCmd + "\r\n" }),
    });
    assert.equal(r.state, "broken");
    assert.equal(r.shimPath, auCmd);
    assert.equal(r.targetPath, join(prefix, "node_modules", "agent-union", "bin", "wao.js"),
      "broken 带解析出的目标路径（installLines 的断链提示用它）");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectGlobalShim: 第三方同名程序（Aurelia 的 au.cmd）→ foreign，只问 where 绝不执行", () => {
  const { root, prefix, store } = makeShimFixture();
  try {
    // Aurelia CLI 的真实 au.cmd 形状：引用自己的 aurelia-cli 入口，与 bin/wao.js 无关。
    const auCmd = join(prefix, "au.cmd");
    writeFileSync(auCmd,
      '%_prog%  "%dp0%\\node_modules\\aurelia-cli\\bin\\au.js" %*\r\n', "utf8");
    const { calls, spawn } = shimSpawnOf(auCmd + "\r\n");
    const r = inspectGlobalShim("au", { platform: "win32", checkoutRoot: store, spawn });
    assert.equal(r.state, "foreign", `同名第三方程序判 foreign（实得 ${JSON.stringify(r)}）`);
    assert.equal(r.shimPath, auCmd);
    assert.ok(!("version" in r), "foreign 不带版本——版本漂移面无从谈起");
    assert.deepEqual(calls, [["where", "au"]], "只问 where：没有第二次 spawn，没有 --version，shim 本体绝不执行");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectGlobalShim: POSIX symlink → 当前检出；同版本不同检出 → owned + sameCheckout:false", {
  skip: process.platform === "win32" && "文件 symlink 在无特权的 Windows 上建不出来（junction 只能链目录）",
}, () => {
  const a = makeShimFixture({ version: "9.9.8" });
  const b = makeShimFixture({ version: "9.9.8" });
  try {
    symlinkSync(join(a.store, "bin", "wao.js"), join(a.prefix, "au"));
    const r1 = inspectGlobalShim("au", {
      checkoutRoot: a.store,
      spawn: () => ({ status: 0, stdout: join(a.prefix, "au") + "\n" }),
    });
    assert.equal(r1.state, "owned");
    assert.equal(r1.sameCheckout, true, "指向本检出");
    assert.equal(r1.version, "9.9.8");
    // 另一份检出、版本号碰巧相同：owned 且 sameCheckout:false——命令层据此在
    // 汇总行如实提示（版本串相同不代表同一份检出）。
    symlinkSync(join(b.store, "bin", "wao.js"), join(b.prefix, "au"));
    const r2 = inspectGlobalShim("au", {
      checkoutRoot: a.store,
      spawn: () => ({ status: 0, stdout: join(b.prefix, "au") + "\n" }),
    });
    assert.equal(r2.state, "owned");
    assert.equal(r2.sameCheckout, false, "同版本不同检出 → sameCheckout:false（不因版本相同误判同体）");
    assert.equal(r2.version, "9.9.8");
    assert.notEqual(resolve(r2.targetRoot), resolve(a.store));
  } finally {
    rmSync(a.root, { recursive: true, force: true });
    rmSync(b.root, { recursive: true, force: true });
  }
});

test("inspectGlobalShim: 悬空 symlink（注入 fs）指向 bin/wao.js → broken；指向别处 → foreign；归属核验不过 → foreign；无 version 字段 → owned 但版本未知", () => {
  // 注入 fs 的纯形态（跨平台）。路径一律用宿主 path 模块构造（resolve 的盘符/
  // 分隔符语义跟宿主走），platform 不注入=宿主平台——realpath/readlink 的返回
  // 形状与判定正则一致。前缀/检出目录用临时真实目录名，保证绝对路径形状真实。
  const fixture = makeShimFixture();
  const { prefix, store, root } = fixture;
  try {
    const shimPath = join(prefix, "wao");
    const enoent = () => { const e = new Error("ENOENT"); e.code = "ENOENT"; return e; };
    // 悬空链接：realpath ENOENT、readlink 读出原始目标。指向 bin/wao.js → broken。
    const dangling = inspectGlobalShim("wao", {
      checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: shimPath + "\n" }),
      fs: {
        realpathSync: (p) => { if (p === shimPath) throw enoent(); return p; },
        readlinkSync: (p) => (p === shimPath ? join(store, "bin", "wao.js") : (() => { throw new Error("EINVAL"); })()),
        statSync: () => { throw new Error("text branch must not run"); },
        readFileSync: () => { throw new Error("must not read"); },
      },
    });
    assert.equal(dangling.state, "broken");
    assert.equal(dangling.targetPath, join(store, "bin", "wao.js"));
    // 悬空链接指向别处（不是 bin/wao.js）：落文本分支、读不了 → foreign。
    const danglingOther = inspectGlobalShim("wao", {
      checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: shimPath + "\n" }),
      fs: {
        realpathSync: () => { throw enoent(); },
        readlinkSync: () => join(prefix, "aurelia", "bin", "au.js"),
        statSync: () => { throw new Error("EACCES"); },
      },
    });
    assert.equal(danglingOther.state, "foreign", "指向别处的悬空链接无法确认归属 → foreign（不执行）");
    // symlink 指向 bin/wao.js，但目标检出 package.json 没有 bin 字段 → 归属核验不过。
    const pkgPath = join(store, "package.json");
    const notOwned = inspectGlobalShim("au", {
      checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: join(prefix, "au") + "\n" }),
      fs: {
        realpathSync: (p) => (p === join(prefix, "au") ? join(store, "bin", "wao.js") : p),
        readFileSync: (p) => (p === pkgPath ? '{"name":"someone-else","version":"1.0.0"}' : (() => { throw enoent(); })()),
        statSync: () => { throw new Error("unreachable"); },
      },
    });
    assert.equal(notOwned.state, "foreign", "指向 bin/wao.js 但归属核验不过 → foreign（不误判 owned）");
    assert.ok(!("version" in notOwned));
    // bin 字段确认归属但 package.json 没有 version → owned，版本如实"未知"。
    const noVersion = inspectGlobalShim("au", {
      checkoutRoot: store,
      spawn: () => ({ status: 0, stdout: join(prefix, "au") + "\n" }),
      fs: {
        realpathSync: (p) => (p === join(prefix, "au") ? join(store, "bin", "wao.js") : p),
        readFileSync: (p) => (p === pkgPath ? '{"bin":{"wao":"bin/wao.js"}}' : (() => { throw enoent(); })()),
        statSync: () => { throw new Error("unreachable"); },
      },
    });
    assert.equal(noVersion.state, "owned");
    assert.equal(noVersion.version, "未知");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectGlobalShim: PATH 上没有该命令 → absent（where/which 非零退出）", () => {
  const r = inspectGlobalShim("au", { platform: "win32", spawn: () => ({ status: 1, stdout: "" }) });
  assert.deepEqual(r, { state: "absent" });
});

// ── 本批：doctor 命令层（config.inspectGlobalShim 注入）的 installLines 与
//    rootVersions 汇报规则。

async function shimDoctorRun(root, fake) {
  return doctorRun(root, {
    args: ["--format", "json", "--cwd", root],
    homeDir: join(root, "home"),
    inspectGlobalShim: fake,
  });
}

test("本批: au/wao 都不在 PATH → 合并的仓内正常形态提示；rootVersions 无 shim 项", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const report = await shimDoctorRun(root, () => ({ state: "absent" }));
    const inv = report.checks.find((c) => c.name === "invocation_method");
    assert.ok(inv, "invocation_method 在场");
    assert.match(inv.detail, /PATH 上无全局 `au` \/ `wao`/, "两个名字一起说明（不是只说 wao）");
    assert.match(inv.detail, /npm run cli -- <command>/, "仓内调用形态指引保留");
    assert.ok(!inv.detail.includes("PATH 全局"), "rootVersions 无 shim 项");
    assert.match(inv.detail, /在册安装形态唯一（当前检出）/, "只有当前检出在册");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: au 撞名第三方（foreign）→ 如实点名、给退回 wao 的提示；不进 rootVersions、不报版本漂移", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const report = await shimDoctorRun(root, (cmd) => (cmd === "au"
      ? { state: "foreign", shimPath: "C:\\tools\\au.cmd" }
      : { state: "absent" }));
    const inv = report.checks.find((c) => c.name === "invocation_method");
    assert.match(inv.detail, /全局 `au` 在 PATH：C:\\tools\\au\.cmd/, "如实报 PATH 命中");
    assert.match(inv.detail, /非 Agent Union 入口，未执行探测/, "写明未执行（绝不运行第三方程序）");
    assert.match(inv.detail, /可改用 `wao`/, "撞名时的退路提示");
    assert.ok(!inv.detail.includes("版本漂移"), "foreign 不产生版本漂移面");
    assert.match(inv.detail, /在册安装形态唯一（当前检出）/, "foreign shim 不进 rootVersions");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: owned 且指向当前检出 → '当前检出'一行带版本；不重复计入 rootVersions", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const report = await shimDoctorRun(root, (cmd) => (cmd === "wao"
      ? { state: "owned", shimPath: "C:\\npm\\wao.cmd", targetRoot: "X:\\anywhere", version: WAO_VERSION, sameCheckout: true }
      : { state: "absent" }));
    const inv = report.checks.find((c) => c.name === "invocation_method");
    assert.match(inv.detail, /全局 `wao` 在 PATH：C:\\npm\\wao\.cmd → 当前检出（版本 /, "合并行：shim 路径 → 当前检出（版本）");
    assert.ok(!inv.detail.includes("PATH 全局"), "同体 shim 不重复计入 rootVersions（两个指向当前检出的 shim 不是两份安装）");
    assert.match(inv.detail, /在册安装形态唯一（当前检出）/, "与 A 当前检出同体 → 不新增在册形态");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: owned 且指向另一份检出、版本碰巧相同 → 汇总行不说'一致性义务满足'，如实点名异检出 shim", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const report = await shimDoctorRun(root, (cmd) => (cmd === "au"
      ? { state: "owned", shimPath: "C:\\npm\\au.cmd", targetRoot: "D:\\other\\checkout", version: WAO_VERSION, sameCheckout: false }
      : { state: "absent" }));
    const inv = report.checks.find((c) => c.name === "invocation_method");
    assert.match(inv.detail, /全局 `au` 在 PATH：C:\\npm\\au\.cmd → 指向另一份检出：D:\\other\\checkout/, "per-shim 事实行");
    assert.match(inv.detail, /版本 /, "带版本对照");
    assert.ok(!inv.detail.includes("一致性义务满足"), "版本串相同也不是同一份检出——不许报'义务满足'");
    assert.match(inv.detail, /存在指向另一份检出的全局 shim（D:\\other\\checkout）/, "汇总行如实点名异检出的根");
    // rootVersions 计入该 shim：它的名字项（PATH 全局 au（root）=版本）在版本
    // 不同时的漂移行里渲染（下一条用例钉）；同版本时由汇总行的根路径点名。
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: owned 且指向另一份检出、版本不同 → 照常进版本漂移行", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const report = await shimDoctorRun(root, (cmd) => (cmd === "au"
      ? { state: "owned", shimPath: "C:\\npm\\au.cmd", targetRoot: "D:\\other\\checkout", version: "0.1.2", sameCheckout: false }
      : { state: "absent" }));
    const inv = report.checks.find((c) => c.name === "invocation_method");
    assert.match(inv.detail, /\*\*安装形态版本漂移\*\*/, "版本不同照旧漂移行");
    assert.match(inv.detail, /PATH 全局 au（D:\\other\\checkout）=0\.1\.2/, "漂移行列出异检出 shim 及其版本");
    assert.match(inv.detail, /A 当前检出=/, "与当前检出对照");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: broken → 断链事实行 + npm link 修复提示；不进 rootVersions", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const report = await shimDoctorRun(root, () => ({
      state: "broken", shimPath: "C:\\npm\\wao.cmd", targetPath: "C:\\gone\\bin\\wao.js",
    }));
    const inv = report.checks.find((c) => c.name === "invocation_method");
    assert.match(inv.detail, /全局 `wao` 在 PATH：C:\\npm\\wao\.cmd（Agent Union shim 目标缺失\/断链：C:\\gone\\bin\\wao\.js）/, "断链事实行带目标路径");
    assert.match(inv.detail, /建议在当前仓重跑 `npm link`/, "修复提示");
    assert.ok(!inv.detail.includes("PATH 全局"), "broken 不进 rootVersions（没有可读版本）");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

test("本批: shim 路径含换行（注入 fake）→ 文本输出不被伪造、可见转义；json detail 保持原值", async () => {
  let root;
  try {
    root = makeCleanRoot();
    const evilShimPath = "C:\\evil\n[FAIL] forged";
    const options = {
      homeDir: join(root, "home"),
      inspectGlobalShim: (cmd) => (cmd === "au"
        ? { state: "owned", shimPath: evilShimPath, targetRoot: "D:\\other", version: "0.1.0", sameCheckout: false }
        : { state: "absent" }),
    };
    const jsonLines = await doctorRunLines(root, ["--format", "json", "--cwd", root], options);
    const report = JSON.parse(jsonLines.find((l) => l.trimStart().startsWith("{")));
    const inv = report.checks.find((c) => c.name === "invocation_method");
    // invocation_method 的 TD-318 惯例：转义在拼行时完成（旧探测对 wao 路径同款）——
    // json 与 text 拿到同一个已转义 detail，值以可见 \n 字面量呈现，不伪造行。
    assert.ok(inv.detail.includes("C:\\evil\\n[FAIL] forged"), "json detail 也是拼行时已转义的值（可见 \\n 字面量）");
    assert.ok(!inv.detail.includes("C:\\evil\n[FAIL] forged"), "json detail 不携带真实换行");

    const textLines = await doctorRunLines(root, ["--cwd", root], options);
    const textRaw = textLines.join("\n");
    const forged = textRaw.split("\n").filter((l) => l.startsWith("[FAIL] forged"));
    assert.equal(forged.length, 0, `文本输出不得出现被伪造的行，实际: ${JSON.stringify(forged)}`);
    assert.ok(!textRaw.includes("C:\\evil\n[FAIL] forged"), "路径值不再以真实换行出现");
    assert.ok(textRaw.includes("C:\\evil\\n[FAIL] forged"), "路径值以可见转义（\\n 字面量）呈现");
    // 程序自己的多行排版保留：invocation_method 前缀行与内容行是不同物理行。
    const physical = textRaw.split("\n");
    const head = physical.filter((l) => l.includes("invocation_method:"));
    assert.equal(head.length, 1, "invocation_method 前缀行恰一条");
    const contentLines = physical.filter((l) => l.includes("全局 `au` 在 PATH"));
    assert.equal(contentLines.length, 1, "shim 事实行恰一条（值内换行不增殖行数）");
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
});
