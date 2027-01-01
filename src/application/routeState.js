// src/application/routeState.js
//
// 派工路线的状态文件（本批新增）：`<检出根>/.wao/runs/quota/route-state.json`，
// 内容 `{ version: 1, rotation: { <用途>: { lane, runId, at } }, regenState: { <额度
// 缓存键>: "tight" | "surplus" } }`。位置与额度快照同一槽（src/waoDir.js 锁死
// .wao/ 顶层槽位；检出根 = 模块所在检出，quotaSnapshot.defaultPackageRoot 同一份）。
//
//   - regenState：滚动恢复类额度的单值互斥状态标记（跨进程跨轮沿用——高位 60–80%
//     维持富余、低位 40–60% 维持紧张），按额度缓存键存；回到正常（null）即删键。
//     读旧文件里的 `regenTight: { <键>: true }` 自动迁移为 `"tight"`，写回只落新键。
//   - rotation：每个用途上一单派给谁（派工时调用，recordRotation）。
//
// 读：三态（与 quotaSnapshot.readDoc 同口径）——只有 ENOENT、坏 JSON、顶层不是
// 对象算"空"；EPERM/EBUSY 这类瞬时读错是 unreadable，**绝不拿空底稿写回**（那会
// 抹掉别的用途的轮换记录和别的缓存键的紧张标记）。写：持锁并原子写——锁与原子写
// 复用 quotaSnapshot.js 抽出的 withExclusiveFileLock / lockHolderOf（同一套有界
// 等待、过期接管、持有者核对），两个写入口都"只在有变化时写"；写回保留文件里
// 认不得的顶层键。锁等待的 now 必须是会走的时钟（调用方传 Date.now 或注入时钟）
// ——传冻住的数会让 deadline 永远不到，锁被占时挂死。路径可注入；测试绝不碰
// 真实路径（夹具目录建在仓库 scratch 槽下，用例结束即删）。

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { atomicWriteFileSync, withTransientRetry } from "../atomicWriteSync.js";
import {
  defaultPackageRoot,
  lockHolderOf,
  QUOTA_SNAPSHOT_DIR_SEGMENTS,
  withExclusiveFileLock,
} from "./quotaSnapshot.js";

export const ROUTE_STATE_VERSION = 1;
export const ROUTE_STATE_FILE = "route-state.json";
export const ROUTE_STATE_LOCK_FILE = "route-state.lock";

/** 本模块认得的顶层键（含旧键 regenTight，迁移写回时不再留）；文件里其余顶层键原样保留。 */
const STATE_KEYS = Object.freeze(["version", "rotation", "regenState", "regenTight"]);
const REGEN_STATE_VALUES = new Set(["tight", "surplus"]);

/** 路线状态文件的缺省路径：`<检出根>/.wao/runs/quota/route-state.json`（只算路径，不 IO）。 */
export function defaultRouteStatePath({ packageRoot } = {}) {
  return join(packageRoot ?? defaultPackageRoot(), ...QUOTA_SNAPSHOT_DIR_SEGMENTS, ROUTE_STATE_FILE);
}

const lockPathOf = (path) => join(dirname(resolve(path)), ROUTE_STATE_LOCK_FILE);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const emptyState = () => ({ version: ROUTE_STATE_VERSION, rotation: {}, regenState: {} });

/** 逐条校验：rotation 条目要带 lane/runId（非空字符串）与 at（字符串或有限数）；
 *  regenState 只收 "tight" | "surplus"（旧文件 regenTight: true 自动吸收为 "tight"）。 */
function normalizeState(doc) {
  const rotation = {};
  if (isPlainObject(doc.rotation)) {
    for (const [purpose, entry] of Object.entries(doc.rotation)) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry.lane !== "string" || entry.lane.length === 0) continue;
      if (typeof entry.runId !== "string" || entry.runId.length === 0) continue;
      if (typeof entry.at !== "string" && !Number.isFinite(entry.at)) continue;
      rotation[purpose] = { lane: entry.lane, runId: entry.runId, at: entry.at };
    }
  }
  const regenState = {};
  if (isPlainObject(doc.regenTight)) {
    for (const [key, value] of Object.entries(doc.regenTight)) {
      if (value === true) regenState[key] = "tight";
    }
  }
  if (isPlainObject(doc.regenState)) {
    for (const [key, value] of Object.entries(doc.regenState)) {
      if (REGEN_STATE_VALUES.has(value)) regenState[key] = value;
    }
  }
  return { version: ROUTE_STATE_VERSION, rotation, regenState };
}

/**
 * 三态读取（quotaSnapshot.readDoc 同口径）：ENOENT/坏 JSON/顶层不是对象 → empty；
 * 其余读错（EPERM/EBUSY…）→ unreadable（套瞬态重试）。
 */
function readStateDoc(path, readFileFn = (file) => readFileSync(file, "utf8")) {
  let raw;
  try {
    raw = withTransientRetry(() => readFileFn(path));
  } catch (error) {
    return error?.code === "ENOENT" ? { state: "empty" } : { state: "unreadable" };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { state: "empty" }; // 整个文件坏：当空
  }
  if (!isPlainObject(doc)) return { state: "empty" };
  return { state: "ok", doc };
}

/**
 * 读路线状态文件（给只读调用方用：unreadable 也当空——读不出就不沿用，绝不拿空
 * 底稿写回是写入侧的事）。条目逐条校验，坏的丢弃。
 * @param {string} path 文件绝对路径（可注入；缺省路径见 defaultRouteStatePath）
 * @param {object} [opts] readFileFn 读文件的缝（测试注入读错误）
 * @returns {{version: number, rotation: object, regenState: object}}
 */
export function readRouteState(path, { readFileFn = (file) => readFileSync(file, "utf8") } = {}) {
  const doc = readStateDoc(path, readFileFn);
  return doc.state === "ok" ? normalizeState(doc.doc) : emptyState();
}

/**
 * 锁内改文件并原子发布的公共体：mutate(state) 收归一后的状态，给出下一版三件套
 * （version/rotation/regenState），返回 null=没有变化不写。底稿 unreadable 直接
 * 放弃——绝不把空底稿写回整文件。写回保留文件里认不得的顶层键。
 */
async function mutateRouteState(path, mutate, opts = {}) {
  const result = await withExclusiveFileLock(lockPathOf(path), {
    now: opts.now,
    lockWaitMs: opts.lockWaitMs,
    lockStaleMs: opts.lockStaleMs,
    sleepFn: opts.sleepFn,
  }, async (lock) => {
    const doc = readStateDoc(path, opts.readFileFn);
    if (doc.state === "unreadable") return { changed: false, wrote: false }; // 瞬时读错：放弃本轮，下次再试
    const next = mutate(doc.state === "ok" ? normalizeState(doc.doc) : emptyState());
    if (next === null) return { changed: false, wrote: false };
    // 写盘前核对锁还是不是自己的（锁文件的核对用真实读取，不掺状态文件的测试缝）。
    if (lockHolderOf(lock.path) !== lock.holder) return { changed: true, wrote: false };
    try {
      const unknownKeys = {};
      if (doc.state === "ok") {
        for (const [key, value] of Object.entries(doc.doc)) {
          if (!STATE_KEYS.includes(key)) unknownKeys[key] = value;
        }
      }
      atomicWriteFileSync(path, JSON.stringify({ ...unknownKeys, ...next }));
      return { changed: true, wrote: true };
    } catch {
      return { changed: true, wrote: false }; // 落盘失败不抛：下次再试
    }
  });
  return result ?? { changed: false, wrote: false }; // 抢不到锁：不改（调用方下次再试）
}

/**
 * 更新滚动恢复类的互斥状态标记：states = { <额度缓存键>: "tight" | "surplus" | null }——
 * "tight"/"surplus" 写入对应状态、null 解除（删键）。只在标记真的要变时写（锁外先查
 * 一遍，锁内再核一遍）。底稿 unreadable 时锁外就放弃（不当"没变化"），不写。
 * `opts.now` 必须是会走的时钟（Date.now 或注入时钟）——deadline 靠它推进。
 * @returns {Promise<{changed: boolean, wrote: boolean}>} changed=标记有变化；wrote=落了盘
 */
export async function updateRegenState(path, states, opts = {}) {
  const pending = Object.entries(isPlainObject(states) ? states : {})
    .filter(([key, value]) => (value === null || REGEN_STATE_VALUES.has(value)) && typeof key === "string" && key.length > 0);
  if (pending.length === 0) return { changed: false, wrote: false };
  // 锁外快查：全部已是目标状态就不进锁（常规一轮多数落在这一支）。
  const probe = readStateDoc(path, opts.readFileFn ?? ((file) => readFileSync(file, "utf8")));
  if (probe.state === "unreadable") return { changed: false, wrote: false }; // 瞬时读错：放弃本轮，下次再试
  const current = probe.state === "ok" ? normalizeState(probe.doc) : emptyState();
  const needed = pending.filter(([key, value]) => (current.regenState[key] ?? null) !== value);
  if (needed.length === 0) return { changed: false, wrote: false };
  return mutateRouteState(path, (state) => {
    const regenState = { ...state.regenState };
    let dirty = false;
    for (const [key, value] of needed) {
      if (value !== null && regenState[key] !== value) { regenState[key] = value; dirty = true; }
      if (value === null && Object.hasOwn(regenState, key)) { delete regenState[key]; dirty = true; }
    }
    if (!dirty) return null;
    return { version: ROUTE_STATE_VERSION, rotation: state.rotation, regenState };
  }, opts);
}

/**
 * 记一次轮换：用途 → { lane, runId, at }。at 给毫秒数就转 ISO；同值重复记不重写。
 * @returns {Promise<{wrote: boolean, entry: object|null}>}
 */
export async function recordRotation(path, purpose, { lane, runId, at } = {}, opts = {}) {
  if (typeof purpose !== "string" || purpose.length === 0) return { wrote: false, entry: null };
  if (typeof lane !== "string" || lane.length === 0 || typeof runId !== "string" || runId.length === 0) {
    return { wrote: false, entry: null };
  }
  const entry = { lane, runId, at: typeof at === "number" && Number.isFinite(at) ? new Date(at).toISOString() : at };
  if (typeof entry.at !== "string" || entry.at.length === 0) return { wrote: false, entry: null };
  const result = await mutateRouteState(path, (state) => {
    const prev = state.rotation[purpose];
    if (isPlainObject(prev) && prev.lane === entry.lane && prev.runId === entry.runId && prev.at === entry.at) {
      return null; // 同值重复记：不写
    }
    return {
      version: ROUTE_STATE_VERSION,
      rotation: { ...state.rotation, [purpose]: entry },
      regenState: state.regenState,
    };
  }, opts);
  return { wrote: result.wrote, entry };
}
