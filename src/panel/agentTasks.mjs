/**
 * 任务执行进度 —— 把「豆包把任务拆成了哪几步、每步跑到哪」变成面板上能看的东西。
 *
 * 为什么要有：在此之前拆解只存在于对话里，用户要滚聊天记录才知道做到哪了。
 * 派单会话（sessions）记的是「派给成员的任务」，这里是「豆包自己的执行步骤」，两回事，
 * 所以单独存，不塞进 session，避免把两种进度混成一张表。
 *
 * 设计取舍：
 *  - 一个批次(run) = 用户的一次需求；批次内是有序子任务；
 *  - 状态机只认五种，且**时间戳由状态迁移推导**，不信调用方传的时间：
 *    首次进 in_progress 记 startedAt，进 completed 记 endedAt，回退不清空（留痕）；
 *  - 合并而不是覆盖：sync 只带 id/subject/status 也能保住已有时间戳，
 *    否则每次同步都把耗时抹平，进度条看着在动、耗时永远是 0；
 *  - 原子写 + .bak，与 presets 一致。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const RUN_TASK_STATUS = ['pending', 'in_progress', 'completed', 'blocked', 'deleted'];
const DONE = new Set(['completed', 'deleted']);

export class AgentTaskError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'AgentTaskError';
    this.field = field ?? 'root';
    this.status = 400;
  }
}

const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const now = () => new Date().toISOString();

function normalizeStatus(s) {
  const v = str(s, 20);
  if (!v) return 'pending';
  if (!RUN_TASK_STATUS.includes(v)) {
    throw new AgentTaskError(`未知状态：${v}（可用：${RUN_TASK_STATUS.join('/')}）`, 'status');
  }
  return v;
}

/** 进度：deleted 计入分母但不算完成，避免「删掉一半任务=进度100%」的假象。 */
export function progressOf(run) {
  const tasks = run?.tasks ?? [];
  const total = tasks.length;
  const completed = tasks.filter((t) => t.status === 'completed').length;
  const deleted = tasks.filter((t) => t.status === 'deleted').length;
  const running = tasks.filter((t) => t.status === 'in_progress').length;
  const blocked = tasks.filter((t) => t.status === 'blocked').length;
  const pending = tasks.filter((t) => t.status === 'pending').length;
  const effective = total - deleted;
  const percent = effective > 0 ? Math.round((completed / effective) * 100) : 0;
  return { total, completed, deleted, running, blocked, pending, effective, percent, allDone: effective > 0 && completed === effective };
}

export class AgentTaskStore {
  /**
   * @param {string} path 落盘路径
   * @param {{log?: Function, onChange?: Function, maxRuns?: number}} [opts]
   */
  constructor(path, opts = {}) {
    this.path = path;
    this.log = opts.log ?? (() => {});
    this.onChange = opts.onChange ?? (() => {});
    this.maxRuns = opts.maxRuns ?? 30;
    this.data = { version: 1, runs: [] };
    this.load();
  }

  load() {
    if (!existsSync(this.path)) return this.data;
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      this.data = { version: 1, runs: Array.isArray(raw.runs) ? raw.runs : [] };
    } catch (error) {
      try { copyFileSync(this.path, `${this.path}.corrupt-${Date.now()}`); } catch { /* 备份失败不阻断 */ }
      this.log({ at: now(), action: 'agent-tasks-load-failed', error: error.message });
      this.data = { version: 1, runs: [] };
    }
    return this.data;
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    if (existsSync(this.path)) {
      try { copyFileSync(this.path, `${this.path}.bak`); } catch { /* 不阻断 */ }
    }
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  #emit(run) {
    this.save();
    try { this.onChange(this.decorate(run)); } catch (e) { this.log({ at: now(), action: 'agent-tasks-notify-failed', error: e.message }); }
  }

  decorate(run) { return { ...run, progress: progressOf(run) }; }
  listRuns() { return this.data.runs.map((r) => this.decorate(r)); }
  getRun(id) {
    const r = this.data.runs.find((x) => x.id === id);
    return r ? this.decorate(r) : null;
  }
  currentRun() {
    const r = this.data.runs[0];
    return r ? this.decorate(r) : null;
  }

  /** 新建批次（同 id 视为重置该批次的任务清单）。 */
  startRun({ id, title, note = '', tasks = [] }) {
    const rid = str(id, 80);
    // 批次 id 是 `dispatch-<sessionId>`，sessionId 带中文时这里必须放行，否则派单直接 400。
    // 首字符仍要求字母数字（避免以 - 或 _ 开头被当成命令行参数）；路径穿越不依赖这条正则。
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u.test(rid)) throw new AgentTaskError(`批次 id 非法：${rid}`, 'id');
    const t = str(title, 200);
    if (!t) throw new AgentTaskError('批次缺少标题', 'title');
    const run = { id: rid, title: t, note: str(note, 1000), createdAt: now(), updatedAt: now(), tasks: [] };
    const i = this.data.runs.findIndex((x) => x.id === rid);
    if (i >= 0) this.data.runs.splice(i, 1);
    this.data.runs.unshift(run);
    if (this.data.runs.length > this.maxRuns) this.data.runs.length = this.maxRuns;
    if (tasks.length) this.#merge(run, tasks);
    this.#emit(run);
    return this.decorate(run);
  }

  /** 按 id 合并任务：保住时间戳与顺序，只更新传入的字段。 */
  #merge(run, incoming) {
    if (!Array.isArray(incoming)) throw new AgentTaskError('tasks 必须是数组', 'tasks');
    incoming.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') throw new AgentTaskError(`tasks[${idx}] 必须是对象`, `tasks[${idx}]`);
      const tid = str(raw.id, 80);
      if (!tid) throw new AgentTaskError(`tasks[${idx}] 缺少 id`, `tasks[${idx}].id`);
      const status = normalizeStatus(raw.status);
      let t = run.tasks.find((x) => x.id === tid);
      if (!t) {
        t = { id: tid, subject: '', status: 'pending', detail: '', activeForm: '', createdAt: now(), startedAt: null, endedAt: null };
        run.tasks.push(t);
      }
      if (raw.subject != null) t.subject = str(raw.subject, 300);
      if (raw.detail != null) t.detail = str(raw.detail, 2000);
      if (raw.activeForm != null) t.activeForm = str(raw.activeForm, 120);
      if (!t.subject) t.subject = tid;
      this.#transition(t, status);
    });
    run.updatedAt = now();
  }

  /** 状态迁移：时间戳由迁移推导，不信调用方传的时间。 */
  #transition(t, status) {
    if (status === t.status) return;
    if (status === 'in_progress' && !t.startedAt) t.startedAt = now();
    if (status === 'completed') {
      if (!t.startedAt) t.startedAt = now();
      t.endedAt = now();
    }
    // 从完成回退到进行中：保留 startedAt，清 endedAt，否则耗时会算成负数或停滞
    if (status !== 'completed' && status !== 'deleted') t.endedAt = null;
    t.status = status;
  }

  syncTasks(runId, tasks) {
    const run = this.data.runs.find((x) => x.id === runId);
    if (!run) throw new AgentTaskError(`批次不存在：${runId}`, 'id');
    this.#merge(run, tasks);
    this.#emit(run);
    return this.decorate(run);
  }

  setStatus(runId, taskId, status, detail) {
    return this.syncTasks(runId, [{ id: taskId, status, ...(detail != null ? { detail } : {}) }]);
  }

  /** 便捷入口：没有批次就按标题建一个，有就合并。供脚本一条命令推送。 */
  push({ id, title, note, tasks }) {
    const existing = this.data.runs.find((x) => x.id === id);
    if (!existing) return this.startRun({ id, title: title ?? id, note, tasks: tasks ?? [] });
    if (title) existing.title = str(title, 200);
    if (note != null) existing.note = str(note, 1000);
    this.#merge(existing, tasks ?? []);
    this.#emit(existing);
    return this.decorate(existing);
  }
}

/** 耗时（毫秒）：没开始返回 null，进行中算到当前。 */
export function elapsedMs(task, at = Date.now()) {
  if (!task?.startedAt) return null;
  const start = Date.parse(task.startedAt);
  if (Number.isNaN(start)) return null;
  const end = task.endedAt ? Date.parse(task.endedAt) : at;
  if (Number.isNaN(end)) return null;
  return Math.max(0, end - start);
}

export { DONE as DONE_STATUSES };