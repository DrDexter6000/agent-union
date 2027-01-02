// src/application/dashboardUpdate.js
//
// 看板手动检查 GitHub 最新稳定版的轻量服务端代理（仅驻留内存，零后台定时器，零落盘）。
// 隐私与安全合同：
//   - 默认不主动联网：只在真本机用户点击「检查更新」经 POST /api/update 触发时请求一次；
//   - 固定目标 HTTPS 地址，不读任何 GitHub 令牌/凭据，通用 User-Agent（不带 AU 版本或系统信息）；
//   - redirect: "error" 拒绝跳转，总超时覆盖响应头与正文，严格限制响应体字节上限；
//   - 只取 tag_name 并按 ^v(\d+)\.(\d+)\.(\d+)$ 严格校验，忽略 draft / prerelease；
//   - 远端标题、正文、html_url 与报错原文一律丢弃，发行页链接由本地固定前缀 + 已校验 tag 拼出；
//   - 测试安全：fetchFn 缺省为 null（fail-closed 不联网），仅在生产入口 dashboardServe.js 注入 globalThis.fetch。

import { WAO_VERSION } from "../version.js";

export const GITHUB_RELEASE_API_URL = "https://api.github.com/repos/DrDexter6000/agent-union/releases/latest";
export const GITHUB_RELEASES_PAGE_URL = "https://github.com/DrDexter6000/agent-union/releases";
export const GITHUB_RELEASE_TAG_BASE_URL = "https://github.com/DrDexter6000/agent-union/releases/tag/";

export const UPDATE_CHECK_TIMEOUT_MS = 5_000;
export const UPDATE_CHECK_MAX_BYTES = 65_536;
export const UPDATE_CHECK_COOLDOWN_MS = 15_000;

const STABLE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const STABLE_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** 严格解析稳定版三段数字（仅 X.Y.Z 或 vX.Y.Z；拒绝预发布、构建元信息、空白与任意多余字符）。 */
export function parseStableSemver(raw, { requireLeadingV = false } = {}) {
  if (typeof raw !== "string") return null;
  const match = (requireLeadingV ? STABLE_TAG_RE : STABLE_VERSION_RE).exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const version = `${major}.${minor}.${patch}`;
  return { major, minor, patch, version, tag: `v${version}` };
}

/** 数值段比较两个已解析的稳定版：a > b 返回 1，a < b 返回 -1，相等返回 0。 */
export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  return 0;
}

export const EMPTY_DASHBOARD_UPDATE = Object.freeze({
  currentVersion: WAO_VERSION,
  status: "idle",
  latestVersion: null,
  releaseUrl: GITHUB_RELEASES_PAGE_URL,
  checkedAt: null,
  canCheck: false,
});

async function readBoundedText(response, maxBytes) {
  const contentLength = typeof response.headers?.get === "function" ? response.headers.get("content-length") : null;
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    return null;
  }
  const reader = typeof response.body?.getReader === "function" ? response.body.getReader() : null;
  if (reader === null) {
    if (typeof response.text !== "function") return null;
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return null;
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
}

/**
 * 构造仅驻留内存的看板版本检查服务。
 * @param {object} [opts]
 * @param {string} [opts.currentVersion]
 * @param {Function|null} [opts.fetchFn] — 缺省 null（测试永不触网）；生产注入 globalThis.fetch
 * @param {Function} [opts.nowFn]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.cooldownMs]
 */
export function createDashboardUpdateService({
  currentVersion = WAO_VERSION,
  fetchFn = null,
  nowFn = Date.now,
  timeoutMs = UPDATE_CHECK_TIMEOUT_MS,
  maxBytes = UPDATE_CHECK_MAX_BYTES,
  cooldownMs = UPDATE_CHECK_COOLDOWN_MS,
} = {}) {
  const currentParsed = parseStableSemver(currentVersion);
  const currentText = currentParsed ? currentParsed.version : WAO_VERSION;
  const state = {
    status: "idle",
    latestVersion: null,
    releaseUrl: GITHUB_RELEASES_PAGE_URL,
    checkedAt: null,
    checkedMs: null,
  };
  let inflight = null;

  const snapshot = (canCheck = false) => ({
    currentVersion: currentText,
    status: state.status,
    latestVersion: state.latestVersion,
    releaseUrl: state.releaseUrl,
    checkedAt: state.checkedAt,
    canCheck: canCheck === true,
  });

  const recordUnknown = (now) => {
    state.status = "unknown";
    state.latestVersion = null;
    state.releaseUrl = GITHUB_RELEASES_PAGE_URL;
    state.checkedAt = new Date(now).toISOString();
    state.checkedMs = now;
  };

  async function runCheck() {
    const now = nowFn();
    if (typeof fetchFn !== "function" || currentParsed === null) {
      recordUnknown(now);
      return snapshot(true);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const response = await fetchFn(GITHUB_RELEASE_API_URL, {
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "node-fetch",
        },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response || response.ok !== true) {
        recordUnknown(nowFn());
        return snapshot(true);
      }
      const rawText = await readBoundedText(response, maxBytes);
      if (rawText === null) {
        recordUnknown(nowFn());
        return snapshot(true);
      }
      let payload;
      try {
        payload = JSON.parse(rawText);
      } catch {
        recordUnknown(nowFn());
        return snapshot(true);
      }
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)
        || payload.draft === true || payload.prerelease === true) {
        recordUnknown(nowFn());
        return snapshot(true);
      }
      const latest = parseStableSemver(payload.tag_name, { requireLeadingV: true });
      if (latest === null) {
        recordUnknown(nowFn());
        return snapshot(true);
      }
      const doneMs = nowFn();
      state.status = compareSemver(latest, currentParsed) > 0 ? "update_available" : "up_to_date";
      state.latestVersion = latest.version;
      state.releaseUrl = `${GITHUB_RELEASE_TAG_BASE_URL}${latest.tag}`;
      state.checkedAt = new Date(doneMs).toISOString();
      state.checkedMs = doneMs;
      return snapshot(true);
    } catch {
      recordUnknown(nowFn());
      return snapshot(true);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    read({ canCheck = false } = {}) {
      return snapshot(canCheck);
    },
    async check() {
      const now = nowFn();
      if (state.checkedMs !== null
        && (state.status === "up_to_date" || state.status === "update_available")
        && now >= state.checkedMs
        && now - state.checkedMs < cooldownMs) {
        return snapshot(true);
      }
      if (inflight !== null) return inflight;
      inflight = runCheck().finally(() => {
        inflight = null;
      });
      return inflight;
    },
  };
}
