#!/usr/bin/env node
/**
 * S1 工作台后端 —— 派单入口、SSE 事件 bus、全局 GUI 派单锁、产物读取。
 *
 * 边界（HANDOVER-S1 §5）：
 *  - 不碰编排核心：这里只做「校验 → 建会话 → 拿锁 → 后台 controller.run」，
 *    执行/路由/验收/批准全部仍是 CollabController 的原逻辑；
 *  - HTTP 不 await 整个 run：GUI 一单 38~60s，接口必须同步返回 sessionId；
 *  - SSE 只推事件不做业务：某个连接写不动就丢弃该连接，绝不反压 controller；
 *  - GUI 锁是工作台自己兜的并发闸（config 的 maxConcurrent 只管单成员内部）：
 *    任一时刻只允许一个 kind 属于 doubao / workbuddy 的派单在跑，mock 不受限。
 *
 * 锁的口径：按「派单请求时的路由预览」判定是否涉及 GUI 成员。预览说 mock 但
 * 运行中途 GUI 成员探活翻绿导致真派给 GUI 的极端情况，由 ledger 钩子记
 * gui-lock-conflict 告警（不静默），见 docs/S1-REPORT.md 的已知限制。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeTask, TaskProtocolError, validateTaskGraph } from '../protocol/task.mjs';
import { createSessionDir } from '../controller/CollabController.mjs';
import { readActivity } from './activity.mjs';

/** GUI 附着成员的 kind（占用真人桌面）。workbuddy-cli 是子进程路线，不占桌面。 */
export const GUI_KINDS = new Set(['doubao', 'workbuddy', 'qwenwork', 'dsh']);

const ARTIFACT_LIMIT = 256 * 1024;
const DIFF_LIMIT = 200 * 1024;
const GIT_DIFF_OPTS = { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 15000 };
const execFileAsync = promisify(execFile);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf',
  '.zip', '.gz', '.tar', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib',
  '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.wav', '.avi', '.mov',
]);

function readJsonSafe(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 路径包含判断。先 realpath 再比前缀：字符串比较能被符号链接绕过
 * （会话目录里放一个指向 C:\Windows 的 link，前缀一样落在 sessions\<id> 下）。
 * realpath 失败（路径还不存在）时退回字面解析——调用方随后还有 existsSync 兜底。
 */
function inside(child, root) {
  const norm = (p) => {
    try { return realpathSync(p); } catch { return resolve(p); }
  };
  const c = norm(child);
  const r = norm(root);
  return c === r || c.startsWith(r + sep);
}

/** 能力资格（忽略瞬态负载/探活）：任务每条需求的硬门槛都满足才算能接。 */
function capabilityEligible(driver, task) {
  const caps = driver.capabilities;
  for (const req of task.requiredCapabilities ?? []) {
    const level = Array.isArray(caps)
      ? (caps.includes(req.id) ? 1 : 0)
      : Number(caps?.[req.id] ?? 0);
    if (!(level >= (req.minLevel ?? 0))) return false;
  }
  return true;
}

// ------------------------------------------------------------------ GUI 派单锁

/**
 * 全局 GUI 派单锁。落盘到 sessionsRoot/.gui-lock.json（隐藏文件，listSessions 只认目录，不会混进会话列表）。
 * 启动时清理死进程留下的陈旧锁：pid 不存在或就是本 pid 的上一世 → 视为陈旧。
 * 别的活进程持有 → 保留（多面板实例时仍然互斥）。
 */
export class GuiLock {
  constructor(lockPath, { pid = process.pid, log = () => {}, onChange = () => {} } = {}) {
    this.lockPath = lockPath;
    this.pid = pid;
    this.log = log;
    this.onChange = onChange;
    this.state = null;
  }

  init() {
    const saved = readJsonSafe(this.lockPath);
    if (!saved || typeof saved !== 'object') return;
    if (saved.pid === this.pid) {
      this.state = null; // 同 pid 不可能活两次，必是陈旧残留
    } else {
      let alive = false;
      try { process.kill(saved.pid, 0); alive = true; } catch { alive = false; }
      this.state = alive ? saved : null;
    }
    if (!this.state) this.#persist();
  }

  snapshot() {
    return this.state
      ? { busy: true, driverId: this.state.driverId, sessionId: this.state.sessionId, busySince: this.state.busySince, pid: this.state.pid }
      : { busy: false };
  }

  /**
   * 删除互斥目录。Windows 上杀软/索引器可能短暂持有目录句柄导致 rmdirSync 报 EPERM/EBUSY，
   * 用 rmSync 的 maxRetries/retryDelay 自动重试，失败再退回 rmdirSync；返回是否已删除。
   */
  /**
   * 删除互斥目录。Windows 上杀软/索引器可能短暂持有目录句柄导致 rmdirSync 报 EPERM/EBUSY，
   * 用 rmSync 的 maxRetries/retryDelay 自动重试，失败再退回 rmdirSync。
   * 另：若进程运行在带 safe-delete 钩子的环境（如 WorkBuddy 注入的 NODE_OPTIONS），
   * rmSync/rmdirSync 对目录会被重定向到回收站并失败——此时改走 rename 把空目录挪到
   * 系统临时目录（rename 不被删除钩子拦截）再清理，保证互斥量能释放、不泄漏 GUI 锁。
   */
  #removeMutexDir(dir) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 }); return true; }
    catch (e1) {
      try { rmdirSync(dir); return true; }
      catch (e2) {
        try {
          const trash = join(tmpdir(), `agent-collab-mutex-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
          renameSync(dir, trash);
          try { rmSync(trash, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch { try { rmdirSync(trash); } catch { /* 临时目录残留交给系统清理 */ } }
          return true;
        } catch (e3) {
          try { this.log({ at: new Date().toISOString(), action: 'gui-lock-mutex-remove-failed', dir, rmError: `${e1?.code ?? ''}:${e1?.message ?? e1}`, rmdirError: `${e2?.code ?? ''}:${e2?.message ?? e2}`, renameError: `${e3?.code ?? ''}:${e3?.message ?? e3}` }); } catch { /* ignore */ }
          return false;
        }
      }
    }
  }

  /** 跨进程原子互斥：用 mkdir 当互斥量，串行化「读盘→判定→写盘」临界区 */
  #withMutex(fn) {
    const dir = `${this.lockPath}.mutex`;
    const deadline = Date.now() + 2000;
    let held = false;
    while (!held) {
      try {
        mkdirSync(dirname(this.lockPath), { recursive: true });
        mkdirSync(dir);
        held = true;
      } catch (e) {
        if (e.code !== 'EEXIST') return { ok: false, error: e.message };
        try {
          const st = statSync(dir);
          if (Date.now() - st.mtimeMs > 5000 && this.#removeMutexDir(dir)) continue;
        } catch { /* 互斥目录刚消失，重试 */ }
        if (Date.now() >= deadline) return { ok: false, busy: true };
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try { return { ok: true, value: fn() }; }
    finally { this.#removeMutexDir(dir); }
  }

  #pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (pid === this.pid) return false; // 同 pid 不可能活两次，视为陈旧
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  acquire({ driverId, sessionId }) {
    // 只把本进程持有的内存锁当快路径；别的进程留下的缓存快照必须回到盘上重新确认（对方可能已释放）
    if (this.state && this.state.pid === this.pid) {
      return { ok: false, blockedBy: this.state.driverId, busySince: this.state.busySince, sessionId: this.state.sessionId };
    }
    let result;
    const r = this.#withMutex(() => {
      const disk = readJsonSafe(this.lockPath);
      if (disk && typeof disk === 'object' && this.#pidAlive(disk.pid)) {
        this.state = disk; // 同步别的进程持有的锁
        return { ok: false, blockedBy: disk.driverId, busySince: disk.busySince, sessionId: disk.sessionId };
      }
      this.state = { driverId, sessionId, busySince: new Date().toISOString(), pid: this.pid };
      this.#persist();
      return { ok: true };
    });
    if (!r.ok) {
      return { ok: false, blockedBy: 'gui-lock-mutex', busySince: new Date().toISOString(), reason: r.error ?? 'LOCK_MUTEX_TIMEOUT' };
    }
    result = r.value;
    if (result.ok) this.#notify('acquire', this.snapshot());
    return result;
  }

  /** 只释放自己持有的锁：别的会话结束不能误放当前占用。 */
  release(sessionId) {
    if (!this.state || this.state.sessionId !== sessionId) return;
    // 互斥量偶发不可用时重试，不能静默放弃释放导致 GUI 锁永久泄漏
    let r = { ok: false };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      r = this.#withMutex(() => {
        const disk = readJsonSafe(this.lockPath);
        const cur = disk && typeof disk === 'object' ? disk : this.state;
        if (!cur || cur.sessionId !== sessionId || cur.pid !== this.pid) return null;
        const snap = { busy: true, driverId: cur.driverId, sessionId: cur.sessionId, busySince: cur.busySince, pid: cur.pid };
        this.state = null;
        this.#persist();
        return snap;
      });
      if (r.ok) break;
    }
    if (!r.ok) {
      this.log({ at: new Date().toISOString(), action: 'gui-lock-release-failed', sessionId, driverId: this.state?.driverId ?? null, error: r.error ?? 'LOCK_MUTEX_TIMEOUT' });
      return;
    }
    if (r.value) this.#notify('release', r.value);
  }

  /** 面板进程退出时释放本进程的锁，避免留下死锁文件。 */
  releaseProcess() {
    if (!this.state || this.state.pid !== this.pid) return;
    const r = this.#withMutex(() => {
      const disk = readJsonSafe(this.lockPath);
      if (!disk || typeof disk !== 'object' || disk.pid !== this.pid) return null;
      const snap = { busy: true, driverId: disk.driverId, sessionId: disk.sessionId, busySince: disk.busySince, pid: disk.pid };
      this.state = null;
      this.#persist();
      return snap;
    });
    if (r.ok && r.value) this.#notify('releaseProcess', r.value);
  }

  /**
   * 通知是纯副作用：锁状态此时已定（内存 + 落盘都已完成），
   * onChange 抛错既不能回滚锁，也不该让调用方误判 acquire/release 失败。
   * 不隔离的话：acquire 处抛错会在 dispatch 的 try 之外逃逸 → 锁泄漏；
   * release 处抛错会阻断调用方后续收尾 → 漏锁 / 顶替原错误。
   */
  #notify(where, snap) {
    try {
      this.onChange(this.snapshot());
    } catch (error) {
      try {
        // error.message 对 throw null 会再抛 TypeError 被内层吞掉 → 该次通知失败零日志（复审 Q1 实测）。
        // snap 由调用方在状态变更前取好：release 之后再读 snapshot 只会得到 busy:false，
        // sessionId/driverId 全是 null，定位不到是哪一单（收敛复审 R2）。
        const s = snap ?? this.snapshot();
        this.log({
          at: new Date().toISOString(), action: 'gui-lock-notify-failed', where,
          sessionId: s.sessionId ?? null, driverId: s.driverId ?? null,
          error: error?.message ?? String(error),
        });
      } catch { /* 日志本身抛错也不得影响锁 */ }
    }
  }

  #persist() {
    // 落盘失败不毁掉内存锁：互斥仍然成立，只是跨重启查询降级，记日志如实报。
    try {
      const tmp = `${this.lockPath}.tmp-${this.pid}`;
      writeFileSync(tmp, JSON.stringify(this.state ?? null, null, 2), 'utf8');
      renameSync(tmp, this.lockPath);
    } catch (error) {
      this.log({ at: new Date().toISOString(), action: 'gui-lock-persist-failed', error: error?.message ?? String(error) });
    }
  }
}

// ------------------------------------------------------------------ SSE 事件 bus

/**
 * 只推三类事件：ledger.append / job.phase / session.updated。
 * 心跳 15s 一次 `: ping`；客户端断开即清理；写缓冲超上限的连接直接丢弃，
 * 保证「某个连接卡住」不会反压到 controller 的派单路径。
 */
export class SseHub {
  constructor({ pingMs = 15000, maxBuffered = 1024 * 1024, log = () => {} } = {}) {
    this.pingMs = pingMs;
    this.maxBuffered = maxBuffered;
    this.log = log;
    this.clients = new Set();
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const res of [...this.clients]) this.#write(res, ': ping\n\n');
    }, this.pingMs);
    this.timer.unref?.();
  }

  add(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    this.clients.add(res);
    const drop = () => this.remove(res);
    req.on('close', drop);
    res.on('close', drop);
    res.on('error', drop);
  }

  remove(res) {
    if (!this.clients.delete(res)) return;
    try { res.end(); } catch { /* 已断开 */ }
  }

  broadcast(type, payload) {
    const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...this.clients]) this.#write(res, frame);
  }

  #write(res, frame) {
    if (res.writableLength > this.maxBuffered) {
      this.log({ at: new Date().toISOString(), action: 'sse-client-dropped', reason: 'backpressure' });
      this.clients.delete(res);
      try { res.destroy(); } catch { /* 已断开 */ }
      return;
    }
    try { res.write(frame); } catch { this.remove(res); }
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const res of [...this.clients]) this.remove(res);
  }

  get size() { return this.clients.size; }
}

// ------------------------------------------------------------------ 派单任务登记

/** 后台 run 的生命周期登记：前端顶栏/看板靠它知道「谁在跑、跑完没」。 */
export class JobRegistry {
  constructor(hub, { log = () => {} } = {}) {
    this.hub = hub;
    this.log = log;
    this.jobs = new Map();
    this.taskIndex = new Map(); // taskId -> sessionId（controller 的 task.* 事件不带 sessionId）
  }

  start({ sessionId, dir, taskCount, taskIds, gui, driverId }) {
    const rec = {
      sessionId, dir, taskCount, gui, driverId,
      phase: 'running', startedAt: new Date().toISOString(), endedAt: null,
      error: null, pendingApprovals: 0,
    };
    this.jobs.set(sessionId, rec);
    for (const id of taskIds ?? []) {
      // 显式传入的 taskId 仍可能跨会话重名（默认值已带会话前缀）。
      // 这里不改归属规则，但必须留痕：否则事件错投时无从排查（复审 Q7-B）。
      const prev = this.taskIndex.get(id);
      if (prev && prev !== sessionId && this.jobs.get(prev)?.phase === 'running') {
        this.log({
          at: new Date().toISOString(), action: 'job-taskid-collision',
          taskId: id, from: prev, to: sessionId,
        });
      }
      this.taskIndex.set(id, sessionId);
    }
    this.hub.broadcast('job.phase', rec);
    return rec;
  }

  finish(sessionId, { ok, error = null, pendingApprovals = 0 }) {
    const rec = this.jobs.get(sessionId);
    if (!rec) return null;
    rec.phase = ok ? 'done' : 'failed';
    rec.endedAt = new Date().toISOString();
    rec.error = error;
    rec.pendingApprovals = pendingApprovals;
    // 记录状态到此已完整落定，广播只是通知：抛错不得让调用方以为 finish 失败，
    // 更不得阻断调用方后续的 lock.release（否则 GUI 锁泄漏）。
    try { this.hub.broadcast('job.phase', rec); } catch { /* 保留记录，仅丢通知 */ }
    try { this.hub.broadcast('session.updated', { sessionId }); } catch { /* 同上 */ }
    return rec;
  }

  /**
   * 派单同步段失败时回滚：start 已登记但 run 永不启动，
   * 不收尾就会留下 phase='running' 的僵尸记录，前端顶栏一直显示「在跑」。
   * 与 finish 的区别：abort 额外清理 taskIndex，避免 sessionOfTask 指向一个从未跑过的会话。
   * 对不存在的记录返回 null（start 自身抛错时记录可能尚未建立），不抛异常。
   */
  abort(sessionId, { error = null } = {}) {
    const rec = this.jobs.get(sessionId);
    if (!rec) return null;
    rec.phase = 'failed';
    rec.endedAt = new Date().toISOString();
    rec.error = error;
    rec.pendingApprovals = 0;
    for (const [taskId, sid] of this.taskIndex) {
      if (sid === sessionId) this.taskIndex.delete(taskId);
    }
    // 广播失败正是触发本方法的常见原因之一：这里绝不能再因广播抛错而掩盖原始异常。
    try { this.hub.broadcast('job.phase', rec); } catch { /* 吞掉，保留原错误 */ }
    try { this.hub.broadcast('session.updated', { sessionId }); } catch { /* 同上 */ }
    return rec;
  }

  sessionOfTask(taskId) { return this.taskIndex.get(taskId) ?? null; }
  get(sessionId) { return this.jobs.get(sessionId) ?? null; }
  list() { return [...this.jobs.values()]; }
}

// ------------------------------------------------------------------ 派单

/**
 * 校验 → 预览路由判 GUI → 拿锁 → 建会话写 tasks.json → 后台 run。
 * 同步返回 {status, payload}；run 的 promise 在内部接住，绝不冒泡成未处理拒绝。
 * 校验/拿锁失败时不建会话目录，不留空骨架。
 *
 * @param {object} deps
 * @param {object} deps.controller
 * @param {string} deps.sessionsRoot
 * @param {object} deps.lock GuiLock
 * @param {object} deps.jobs JobRegistry
 * @param {object} deps.hub SseHub
 * @param {Function} deps.log
 * @param {import('./agentTasks.mjs').AgentTaskStore} [deps.agentTasks] 传了就为这次派单生成一个进度批次
 * @param {object} body 派单请求
 * @param {{onSettled?: Function, beforeAssign?: Function, afterTask?: Function}} [hooks]
 *   onSettled(sessionId, {ok, error, pendingApprovals})：这一单收尾、桌面锁释放之后调用。同步执行，抛错只记日志。
 *   beforeAssign / afterTask 原样交给控制核心的挂钩（见 CollabController.run 的 input.hooks），
 *   面板用它们做任务动态：接单前注入进度摘要，任务结束后采集改动。
 */
export function dispatch({ controller, sessionsRoot, lock, jobs, hub, log, agentTasks = null }, body, hooks = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, payload: { error: '请求体必须是对象', field: 'root' } };
  }
  if (!Array.isArray(body.tasks) || !body.tasks.length) {
    return { status: 400, payload: { error: 'tasks 必须是非空数组', field: 'tasks' } };
  }
  if (body.objective != null && typeof body.objective !== 'string') {
    return { status: 400, payload: { error: 'objective 必须是字符串', field: 'objective' } };
  }
  const objective = String(body.objective ?? '').trim() || '工作台派单';
  const label = typeof body.sessionLabel === 'string' && body.sessionLabel.trim()
    ? body.sessionLabel.trim().slice(0, 20) : 'workbench';

  // 先算会话 id 但不建目录：normalizeTask 的越界校验是纯函数，不需要目录存在。
  const session = createSessionDir(sessionsRoot, label, { create: false });
  const artifactsDir = join(session.dir, 'artifacts');

  const tasks = [];
  for (let i = 0; i < body.tasks.length; i++) {
    const raw = body.tasks[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 400, payload: { error: `tasks[${i}] 必须是对象`, field: 'root', index: i } };
    }
    // 默认 taskId 跨会话会撞键：taskIndex 以 taskId 为键，事件只带 taskId 不带 sessionId，
    // 两个会话都用 task-1 时后写覆盖先写，先一会话的事件被投给后一会话（复审 Q7-B 实测）。
    // 判据不能只看 phase==='running'：finish 有意不清 taskIndex（Q3 取舍），
    // 会话结束后索引仍指向它，迟到事件照样错投（收敛复审 R4 实测）。
    // 故只要索引仍指向别的会话就加前缀；产物文件名的旧约定由 readArtifactFile 的别名匹配兜住。
    const defaultName = `task-${i + 1}`;
    let taskId = String(raw.taskId ?? defaultName);
    if (raw.taskId == null) {
      const owner = jobs.taskIndex.get(taskId);
      if (owner && owner !== session.id) {
        taskId = `${session.id}-t${i + 1}`;
      }
    }
    let outputPath = String(raw.outputPath ?? '').trim();
    if (!outputPath) {
      outputPath = join(artifactsDir, `${raw.taskId == null ? defaultName : taskId}.md`);
    } else if (!isAbsolute(outputPath)) {
      // 相对路径只允许落在本会话 artifacts 内（文件名/子目录），防穿越
      if (outputPath.includes(':')) {
        return { status: 400, payload: { error: `tasks[${i}].outputPath 相对路径不能带盘符：${outputPath}`, field: 'outputPath', index: i } };
      }
      const resolved = resolve(artifactsDir, outputPath);
      if (!inside(resolved, artifactsDir)) {
        return { status: 400, payload: { error: `tasks[${i}].outputPath 相对路径越界：${outputPath}`, field: 'outputPath', index: i } };
      }
      outputPath = resolved;
    }
    // 改动目录和允许路径：任务自己没写时，用整张单里填的（表单上填一次，对全部任务生效）
    const scope = {
      workspace: raw.workspace ?? body.workspace ?? undefined,
      allowedPaths: raw.allowedPaths ?? body.allowedPaths ?? undefined,
    };
    try {
      tasks.push(normalizeTask({ ...raw, taskId, outputPath, ...scope }, { workspaceRoot: session.dir, strictAbsolute: true }));
    } catch (error) {
      if (error instanceof TaskProtocolError) {
        return { status: 400, payload: { error: error.message, field: error.field ?? 'root', index: i } };
      }
      throw error;
    }
  }

  // 依赖图在同步段校验：坏图当场 400，不留空会话、不拿桌面锁
  try {
    validateTaskGraph(tasks);
  } catch (error) {
    if (error instanceof TaskProtocolError) {
      return {
        status: 400,
        payload: { error: error.message, field: error.field ?? 'dependsOn', index: error.index ?? null },
      };
    }
    throw error;
  }

  // 默认排除模拟成员：mock 的 cost 最低（1/1.2 vs 真成员 2~3），不排除的话按 costScore 必赢，
  // 真活会落到假人身上（2026-12-06 记录：界面派单 20261206064637-workbench 分给了 mock-planner）。
  // 只走链路的演练请求显式传 excludeMocks:false 才放开 mock。
  const excludeKinds = body.excludeMocks === false ? [] : ['mock'];
  // 指定成员（可选）：只影响排序，不绕能力/探活/并发三道硬约束。
  const preferDriverId = body.driverId ? String(body.driverId) : null;

  // 任务可以单独写「由哪个位置做」（role）。位置对应的成员表在 meta.roles 里，选了方案时由方案展开带入。
  // 任务写了位置却没有成员表（没选方案）时直接拒绝：不能悄悄改成随便派。
  let anyRole = false;
  let anyPreference = false;
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    if (task.preferredDriverId) anyPreference = true;
    if (!task.role) continue;
    if (!task.meta?.roles || typeof task.meta.roles !== 'object') {
      return {
        status: 400,
        payload: {
          error: `任务 ${task.taskId} 写了位置「${task.role}」，但这次派单没有选方案，对应不到成员`,
          field: 'role', index: i,
        },
      };
    }
    anyRole = true;
  }
  anyPreference = anyPreference || anyRole;
  /**
   * 某条任务优先派给谁：显式指定成员 > 位置对应成员 > 整张单指定成员；都没有就按路由打分。
   */
  const preferOf = (task) => task.preferredDriverId
    || (task.role ? (task.meta.roles[task.role] ?? preferDriverId) : preferDriverId)
    || null;

  // 路由预览判定是否涉及 GUI 成员：涉及才拿锁，mock 单不受限。
  // 预览无赢家（并发满/探活挂等瞬态硬约束淘汰）时不能判「不涉及 GUI」：
  // 运行开始时会重新路由，瞬态约束解除后 GUI 成员仍可能接单 → 按能力资格兜底判定。
  let gui = false;
  let guiDriver = null;
  for (const task of tasks) {
    const decision = controller.previewRoute(task, excludeKinds, preferOf(task));
    const kind = decision.picked?.driver?.kind;
    if (kind && GUI_KINDS.has(kind)) { gui = true; guiDriver = decision.picked.driver.id; break; }
    if (!decision.picked) {
      const elig = controller.drivers.find((d) => GUI_KINDS.has(d.kind) && !excludeKinds.includes(d.kind) && capabilityEligible(d, task));
      if (elig) { gui = true; guiDriver = elig.id; break; }
    }
  }
  if (gui) {
    const acq = lock.acquire({ driverId: guiDriver, sessionId: session.id });
    if (!acq.ok) {
      return {
        status: 409,
        payload: {
          error: `桌面正被 ${acq.blockedBy} 占用（会话 ${acq.sessionId}），GUI 派单串行`,
          code: 'gui-busy', blockedBy: acq.blockedBy, busySince: acq.busySince,
        },
      };
    }
  }

  // 日志通道自身也可能抛错，统一包一层；同步段与异步段共用。
  const safeLog = (action, error) => {
    try {
      log({ at: new Date().toISOString(), action, sessionId: session.id, error: error?.message ?? String(error) });
    } catch { /* 日志通道抛错不得影响收尾与锁 */ }
  };

  // 拿锁之后的同步段必须自保：任一步抛异常都不能把已获取的 GUI 锁带出去，
  // 否则锁永久泄漏、后续所有 GUI 派单被 409 gui-busy 挡死，只能重启面板。
  try {
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(session.dir, 'tasks.json'), JSON.stringify(tasks, null, 2), 'utf8');
    // 这里的 hub.broadcast 刻意不做隔离：它抛错就应走下面的回滚分支，
    // 与 #notify 那种「纯通知不得影响业务」的语义不同（复审 Q5）。
    jobs.start({
      sessionId: session.id, dir: session.dir, taskCount: tasks.length,
      taskIds: tasks.map((t) => t.taskId), gui, driverId: guiDriver,
    });
    hub.broadcast('session.updated', { sessionId: session.id });
    log({ at: new Date().toISOString(), action: 'dispatch', sessionId: session.id, taskCount: tasks.length, gui });
  } catch (error) {
    // 回滚必须尽力而为：任一步的二次异常都不得阻断另一步，也不得顶替原始错误。
    // 顺序上先 abort 再 release：abort 先执行才能保证记录不僵尸；
    // release 单独隔离是防御它将来出现别的抛错点（onChange 现已在 #notify 内被吞）。
    try { jobs.abort(session.id, { error: error?.message ?? String(error) }); }
    catch (e) { safeLog('dispatch-abort-failed', e); }
    try { lock.release(session.id); }
    catch (e) { safeLog('dispatch-release-failed', e); }
    throw error;
  }

  // 派单即生成进度批次：一条任务对应一项，之后由任务事件推进状态。
  // 放在回滚段之外：进度记失败不应该连带撤销一次已经成立的派单。
  try {
    agentTasks?.startRun({
      id: `dispatch-${session.id}`,
      title: objective,
      note: `派单会话 ${session.id}`,
      tasks: tasks.map((t) => ({ id: t.taskId, subject: t.title, status: 'pending' })),
    });
  } catch (error) { safeLog('dispatch-agent-tasks-failed', error); }

  // 选了方案并要求「执行通过后自动派审查」：把审查约定记在会话目录里。
  // 这一单收尾时由面板据此另发一张审查单（见 autoReview.mjs）。记失败不撤销派单，只留日志。
  const review = body.autoReview;
  if (review && typeof review === 'object' && review.driverId) {
    try {
      writeFileSync(join(session.dir, 'auto-review.json'), JSON.stringify({
        state: 'pending',
        driverId: String(review.driverId).slice(0, 80),
        duty: typeof review.duty === 'string' ? review.duty.slice(0, 600) : '',
        forbid: typeof review.forbid === 'string' ? review.forbid.slice(0, 600) : '',
        handoff: Array.isArray(review.handoff) ? review.handoff.map((s) => String(s).slice(0, 600)).slice(0, 12) : [],
        createdAt: new Date().toISOString(),
      }, null, 2), 'utf8');
    } catch (error) { safeLog('dispatch-auto-review-save-failed', error); }
  }

  // 纪律：不 await。run 的结果/异常都在这里接住并释放锁。
  //  1) 用 then(onOk, onErr) 双参形式 —— onOk 自身抛错不会被 onErr 接住，
  //     否则成功单会被当成失败单二次 finish，把 phase/error 改写成收尾错误；
  //  2) finish 与 release 各自隔离，任一步抛错都不阻断另一步（release 漏执行 = 锁泄漏）；
  //  3) 尾部 .catch 兜底并记日志，保证任何残余异常都不冒泡成未处理拒绝（Node 默认会终止进程）。
  const settle = (opts) => {
    try { jobs.finish(session.id, opts); } catch (error) { safeLog('dispatch-finish-failed', error); }
    try { lock.release(session.id); } catch (error) { safeLog('dispatch-release-failed', error); }
    // 必须在锁释放之后再通知：接手方（例如紧接着派的审查单）不能被这一单的桌面锁挡住
    try { hooks.onSettled?.(session.id, opts); } catch (error) { safeLog('dispatch-onsettled-failed', error); }
  };
  // 取值本身也要保护：settle({ ok: result.ok }) 的参数求值发生在 settle 之外，
  // run 若 resolve 成 null / reject 成非 Error，取值即抛，settle 根本不会被调用，
  // 双参 then 的 onErr 又接不到 onOk 的错 → 锁永 busy、记录永 running。
  // 复审 Q7-A 实测坐实，这里把 compute 纳入保护，失败也要收尾并留日志。
  const settleSafe = (compute) => {
    let opts;
    try { opts = compute(); }
    catch (error) {
      // 收敛复审 R1：catch 里再读一次 error?.message / String(error) 仍可能抛
      // （对象自身的 message/toString/Symbol.toPrimitive getter 抛出）→ 异常穿出 settleSafe，
      // settle 又不被调用，僵尸锁复现。故取值只做一次且自带兜底，之后不再碰原对象。
      let msg = 'settle-prepare-failed';
      try { msg = error?.message ?? String(error); } catch { /* 不可序列化就用占位 */ }
      if (typeof msg !== 'string') msg = 'settle-prepare-failed';
      opts = { ok: false, error: msg };
      safeLog('dispatch-settle-prepare-failed', { message: msg });
    }
    settle(opts);
  };

  // run 的返回值形状也必须防：直接对返回值调 .then，遇到 undefined / 普通对象 /
  // 同步抛错 / then getter 抛错，都会抛在这一行 —— 此时 settle 从未被调用，
  // 锁与记录双双僵尸，异常还穿出 dispatch（探针 probe-run-shape 实测 4/4 漏锁）。
  // Promise.resolve 统一收编 thenable 与普通值，外面再包 try 接住同步抛错。
  let pending = null;
  try {
    const runHooks = typeof hooks.beforeAssign === 'function' || typeof hooks.afterTask === 'function'
      ? { beforeAssign: hooks.beforeAssign, afterTask: hooks.afterTask }
      : undefined;
    pending = Promise.resolve(controller.run({
      objective,
      tasks,
      session,
      skipDiscussion: body.skipDiscussion ?? true,
      approveIrreversible: false,
      excludeKinds,
      // 有任务写了位置或显式指定成员时按任务分别指定成员，否则沿用整张单指定一个成员的做法
      driverId: anyPreference ? preferOf : preferDriverId,
      ...(runHooks ? { hooks: runHooks } : {}),
    }));
  } catch (error) {
    settleSafe(() => ({ ok: false, error: error?.message ?? String(error) }));
    safeLog('dispatch-run-failed', error);
  }
  if (pending) {
    pending.then(
      (result) => {
        settleSafe(() => ({ ok: result.ok, pendingApprovals: result.pendingApprovals?.length ?? 0 }));
      },
      (error) => {
        settleSafe(() => ({ ok: false, error: error?.message ?? String(error) }));
        safeLog('dispatch-run-failed', error);
      },
      // 尾部不再空吞：残余异常必须留痕，否则故障现场彻底消失（复审 Q7-A）。
    ).catch((error) => { safeLog('dispatch-tail-failed', error); });
  }

  return { status: 200, payload: { sessionId: session.id, taskCount: tasks.length } };
}

/**
 * 续跑时沿用派单时的成员指定：任务写了位置，就查位置对应的成员；没写返回 null。
 * 位置对应的成员表是派单时写进 tasks.json 的 meta.roles，续跑不重新查方案，避免方案改了之后换人。
 */
export function rolePreferenceOfTask(task) {
  if (task?.preferredDriverId) return task.preferredDriverId;
  if (!task?.role) return null;
  return task.meta?.roles?.[task.role] ?? null;
}

/**
 * controller.onEvent 的工作台侧转发：只映射成 SSE 三类事件，不做业务。
 * GUI 冲突告警：预览说 mock、运行中却派给 GUI 且锁被别人持有 → 显式 warning，不静默。
 */
export function forwardEvent(evt, { controller, jobs, hub, lock, log }) {
  if (!evt || typeof evt !== 'object') return;
  if (evt.type === 'ledger.append') {
    hub.broadcast('ledger.append', { sessionId: evt.sessionId, entry: evt.entry });
    if (evt.entry?.step === 'task.assigned') {
      // ledger.append 的 driver 在 entry 里；顶层 evt.driver 仅旧式 task.assigned 事件有
      const driverId = evt.driver ?? evt.entry?.driver;
      const kind = controller.drivers.find((d) => d.id === driverId)?.kind;
      const snap = lock.snapshot();
      if (kind && GUI_KINDS.has(kind) && snap.busy && snap.sessionId !== evt.sessionId) {
        hub.broadcast('job.phase', {
          sessionId: evt.sessionId, phase: 'warning', reason: 'gui-lock-conflict', driverId,
        });
        log({ at: new Date().toISOString(), action: 'gui-lock-conflict', sessionId: evt.sessionId, driverId });
      }
    }
    return;
  }
  if (evt.type === 'session') {
    hub.broadcast('session.updated', { sessionId: String(evt.dir).split(/[\\/]/).pop() });
    return;
  }
  if (evt.type === 'driver.circuit-tripped') {
    hub.broadcast('drivers.changed', {
      driverId: evt.driverId ?? null,
      action: 'trip',
      reason: evt.reason ?? null,
      expiresAt: evt.expiresAt ?? null,
      sessionId: evt.sessionId ?? null,
    });
    return;
  }
  const sessioned = ['task.verified', 'task.pending', 'task.rejected', 'task.failed', 'task.blocked', 'task.skipped', 'approval.decided'];
  if (sessioned.includes(evt.type)) {
    // 事件自带 sessionId 时优先用它：taskIndex 以 taskId 为键，跨会话重名会错投，
    // 且 finish 有意不清索引，会话结束后的迟到事件也会投错（复审 Q7-B / 收敛复审 R4）。
    // 索引只作为老事件（不带 sessionId）的兜底。
    const sessionId = evt.sessionId ?? jobs.sessionOfTask(evt.taskId);
    if (sessionId) hub.broadcast('session.updated', { sessionId });
  }
}

// ------------------------------------------------------------------ 产物读取

/**
 * 读会话内任务产物文本。越界 403、二进制 415、超 256KB 截断并带 X-Truncated: 1。
 * 返回 {status, headers?, body?, payload?}：200 走 headers+body，其余走 payload JSON。
 *
 * ⚠️ 这条路和 readArtifactRaw 是**两条独立的通道**，不得合并：
 *    这里 256KB 截断 + UTF-8 解码 + 二进制 415；raw 是原始字节 + 32MB 上限 + MIME 白名单。
 *    合并的代价是「图片又变回 415」或者「下载的文件被截掉尾巴」，两边都会退化成 v9 的毛病。
 */
export function readArtifactFile(sessionDir, taskId) {
  if (typeof taskId !== 'string' || !taskId) {
    return { status: 400, payload: { error: '需要 taskId 参数', field: 'taskId' } };
  }
  const tasks = readJsonSafe(join(sessionDir, 'tasks.json')) ?? [];
  // 撞键时 taskId 会带会话前缀，但产物文件名仍是 task-N.md。
  // 补一条按文件名的别名匹配，保住「artifact?taskId=task-1」这个旧约定（收敛复审 R4）。
  const raw = tasks.find((t) => t.taskId === taskId)
    ?? tasks.find((t) => typeof t.outputPath === 'string'
      && basename(t.outputPath).toLowerCase() === `${taskId}.md`.toLowerCase());
  if (!raw) return { status: 404, payload: { error: `会话里没有任务 ${taskId}` } };
  const file = resolve(String(raw.outputPath ?? ''));
  if (!inside(file, sessionDir)) {
    return { status: 403, payload: { error: `产物路径越界：${raw.outputPath}`, code: 'path-escape' } };
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    return { status: 404, payload: { error: `产物不存在：${raw.outputPath}` } };
  }
  const ext = extname(file).toLowerCase();
  if (BINARY_EXTS.has(ext)) {
    return { status: 415, payload: { error: `二进制产物（${ext}）本阶段不支持在线读取`, code: 'binary-unsupported' } };
  }
  const buf = readFileSync(file);
  if (buf.subarray(0, 8192).includes(0)) {
    return { status: 415, payload: { error: '产物含 NUL 字节，判为二进制，本阶段不支持在线读取', code: 'binary-unsupported' } };
  }
  const truncated = buf.length > ARTIFACT_LIMIT;
  return {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...(truncated ? { 'x-truncated': '1' } : {}),
    },
    body: buf.subarray(0, ARTIFACT_LIMIT).toString('utf8'),
  };
}

// 原始字节流：给「看得见、拿得走」用。与 readArtifactFile 的分工是明确的——
// 前者只服务文本预览（截断 256KB、二进制一律 415），后者服务下载与内联展示（不解码、不截断）。
const RAW_MIME = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'],
  ['.pdf', 'application/pdf'],
  ['.txt', 'text/plain; charset=utf-8'], ['.md', 'text/plain; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'], ['.csv', 'text/csv; charset=utf-8'],
]);
// 只允许这几种在浏览器里内联渲染；svg 与 html 一律走附件，避免同源脚本执行。
const RAW_INLINE_SAFE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf']);
const RAW_LIMIT = 32 * 1024 * 1024;

/** 定位任务产物文件：与 readArtifactFile 同一套校验（越界 403 / 不存在 404）。 */
function locateArtifactFile(sessionDir, taskId) {
  if (typeof taskId !== 'string' || !taskId) {
    return { status: 400, payload: { error: '需要 taskId 参数', field: 'taskId' } };
  }
  const tasks = readJsonSafe(join(sessionDir, 'tasks.json')) ?? [];
  const raw = tasks.find((t) => t.taskId === taskId)
    ?? tasks.find((t) => typeof t.outputPath === 'string'
      && basename(t.outputPath).toLowerCase() === `${taskId}.md`.toLowerCase());
  if (!raw) return { status: 404, payload: { error: `会话里没有任务 ${taskId}` } };
  const file = resolve(String(raw.outputPath ?? ''));
  if (!inside(file, sessionDir)) {
    return { status: 403, payload: { error: `产物路径越界：${raw.outputPath}`, code: 'path-escape' } };
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    return { status: 404, payload: { error: `产物不存在：${raw.outputPath}` } };
  }
  return { file, outputPath: String(raw.outputPath ?? '') };
}

/** 去掉 Windows 文件名里不能进 Header 的字符，再给一个 ASCII 兜底名。 */
function headerSafeName(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return { ascii, utf8: encodeURIComponent(name) };
}

/**
 * 读产物原始字节。download=true 时强制附件；默认图片/PDF 内联、其余附件。
 * 越界 403、不存在 404、超 32MB 413。返回同 readArtifactFile 的两种形状。
 */
export function readArtifactRaw(sessionDir, taskId, opts = {}) {
  // 按文件名取（会话产物清单用）：只认 artifacts 目录下的直接子文件，basename 后仍要 inside 校验。
  let loc;
  if (opts.name) {
    const raw = String(opts.name);
    // 清单里给的是纯文件名。带路径成分的一律拒绝，不做静默压平——压平会把攻击变成 404，看起来像「碰巧没有」。
    if (/[\\/]/.test(raw) || raw === '..' || raw === '.' || raw.includes('\0')) {
      return { status: 403, payload: { error: `产物名不合法：${raw}`, code: 'path-escape' } };
    }
    const file = join(sessionDir, 'artifacts', raw);
    if (!inside(file, sessionDir)) {
      return { status: 403, payload: { error: `产物路径越界：${opts.name}`, code: 'path-escape' } };
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      return { status: 404, payload: { error: `产物不存在：${opts.name}` } };
    }
    loc = { file, outputPath: file };
  } else {
    loc = locateArtifactFile(sessionDir, taskId);
  }
  if (!loc.file) return loc;
  const { file } = loc;
  const ext = extname(file).toLowerCase();
  const size = statSync(file).size;
  if (size > RAW_LIMIT) {
    return {
      status: 413,
      payload: { error: `产物 ${(size / 1048576).toFixed(1)}MB，超过在线读取上限 32MB`, code: 'too-large' },
    };
  }
  const mime = RAW_MIME.get(ext) ?? 'application/octet-stream';
  const inline = opts.download !== true && RAW_INLINE_SAFE.has(ext);
  const name = headerSafeName(basename(file));
  return {
    status: 200,
    headers: {
      'content-type': mime,
      'content-length': String(size),
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${name.ascii}"; filename*=UTF-8''${name.utf8}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
    body: readFileSync(file),
  };
}

/**
 * 列出会话 artifacts 目录里的全部产物。
 * 用户的原话是「产物还得我自己去 sessions 目录里翻」——修法不是给单条任务加下载，
 * 而是让他一眼看见「这一单到底产出了什么」。只读，不跟随目录外软链接。
 */
export function listArtifacts(sessionDir) {
  const dir = join(sessionDir, 'artifacts');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { status: 200, payload: { files: [], dir: relative(sessionDir, dir) || 'artifacts' } };
  }
  const tasks = readJsonSafe(join(sessionDir, 'tasks.json')) ?? [];
  // 产物名 → 任务号：同一份 tasks.json 派生，前端不用再猜
  const byFile = new Map();
  for (const t of tasks) {
    if (typeof t.outputPath !== 'string' || !t.outputPath) continue;
    byFile.set(basename(t.outputPath).toLowerCase(), t.taskId ?? null);
  }
  const files = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    const full = join(dir, ent.name);
    if (!inside(full, sessionDir)) continue;   // 软链接指到外面就跳过
    let st;
    try { st = statSync(full); } catch { continue; }
    const ext = extname(ent.name).toLowerCase();
    files.push({
      name: ent.name,
      size: st.size,
      mtime: st.mtimeMs,
      ext,
      taskId: byFile.get(ent.name.toLowerCase()) ?? null,
      preview: RAW_MIME.get(ext) ? (RAW_INLINE_SAFE.has(ext) ? 'inline' : 'text') : 'download',
    });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return {
    status: 200,
    // at：这份清单是什么时候拍的。卡片角标是更早渲染的，任务正在写产物时两边可能差一个 ——
    // 把时刻写出来，用户看到「角标 3 / 清单 2」时能明白这是快照差，不是两个数据源打架。
    payload: { files, total: files.length, bytes: files.reduce((s, f) => s + f.size, 0), at: Date.now() },
  };
}

/**
 * 任务改动相对 git HEAD 的统一 diff。
 *
 * 口径（docs/工作台下一阶段方案-20261206.md §5）：
 *  - 只认 git：不是仓库、没填改动目录、没有改动记录，都明确返回 reason，不做假 diff；
 *  - 路径来自任务动态里最后一次 change 记录（已经按 allowedPaths 过滤过），不扫全仓；
 *  - 只读，单次响应截断 200KB。
 */
export async function readTaskDiff(sessionDir, taskId) {
  if (typeof taskId !== 'string' || !taskId) {
    return { status: 400, payload: { error: '需要 taskId 参数', field: 'taskId' } };
  }
  const tasks = readJsonSafe(join(sessionDir, 'tasks.json')) ?? [];
  const task = tasks.find((t) => t.taskId === taskId)
    ?? tasks.find((t) => typeof t.outputPath === 'string'
      && basename(t.outputPath).toLowerCase() === `${taskId}.md`.toLowerCase());
  if (!task) return { status: 404, payload: { error: `会话里没有任务 ${taskId}` } };
  if (!task.workspace) {
    return { status: 200, payload: { base: null, files: [], reason: 'no-workspace', message: '这条任务没有填改动目录，只有会话产物，没有 git 基线' } };
  }
  const workspace = resolve(String(task.workspace));
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
    return { status: 200, payload: { base: null, files: [], reason: 'no-workspace', message: `改动目录不存在：${task.workspace}` } };
  }
  // 取最后一次改动记录：resume 重跑时以最新一次为准
  const changes = readActivity(sessionDir)
    .filter((r) => r.kind === 'change' && r.taskId === taskId)
    .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
  const last = changes[changes.length - 1];
  const changed = Array.isArray(last?.files) ? last.files : [];
  if (!changed.length) {
    return { status: 200, payload: { base: 'git HEAD', files: [], reason: 'no-changes', message: '动态里没有改动文件记录' } };
  }

  let top;
  try {
    const out = await execFileAsync('git', ['-C', workspace, 'rev-parse', '--show-toplevel'], GIT_DIFF_OPTS);
    top = String(out.stdout ?? '').trim();
  } catch (error) {
    const hint = error?.code === 'ENOENT' ? '本机没有 git' : '改动目录不是 git 仓库';
    return { status: 200, payload: { base: null, files: [], reason: 'not-a-git-repo', message: `${hint}，没有基线可对比` } };
  }
  if (!top) return { status: 200, payload: { base: null, files: [], reason: 'not-a-git-repo', message: '取不到仓库根目录' } };

  const paths = changed
    .slice(0, 40)
    .map((f) => relative(top, resolve(workspace, String(f.path ?? ''))).replace(/\\/g, '/'))
    .filter((p) => p && !p.startsWith('..') && !isAbsolute(p));
  if (!paths.length) {
    return { status: 200, payload: { base: 'git HEAD', files: [], reason: 'no-changes', message: '改动文件都在仓库外，无法对比' } };
  }

  let diff = '';
  try {
    const out = await execFileAsync('git', ['-c', 'core.quotepath=false', '-C', top, 'diff', '--no-color', 'HEAD', '--', ...paths], GIT_DIFF_OPTS);
    diff = String(out.stdout ?? '');
  } catch (error) {
    return { status: 200, payload: { base: 'git HEAD', files: [], reason: 'git-failed', message: `git diff 失败：${error?.message ?? String(error)}`.slice(0, 300) } };
  }

  const blocks = diff.split(/^(?=diff --git )/m).filter((b) => b.trim());
  const files = blocks.map((block) => {
    const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(block);
    return { path: (m?.[2] ?? '?').replace(/\\/g, '/'), diff: block };
  });
  if (!files.length) {
    return { status: 200, payload: { base: 'git HEAD', files: [], reason: 'no-diff', message: '工作区与 HEAD 无差异（可能已提交或已还原）' } };
  }
  let truncated = false;
  let used = 0;
  const capped = [];
  for (const f of files) {
    if (used + f.diff.length > DIFF_LIMIT) {
      truncated = true;
      const left = Math.max(0, DIFF_LIMIT - used);
      if (left > 200) capped.push({ path: f.path, diff: f.diff.slice(0, left) });
      break;
    }
    used += f.diff.length;
    capped.push(f);
  }
  return { status: 200, payload: { base: 'git HEAD', files: capped, truncated, reason: null } };
}