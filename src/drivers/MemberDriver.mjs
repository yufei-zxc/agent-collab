/**
 * MemberDriver —— 所有执行成员必须实现的统一接口。
 *
 * 控制器只依赖这四个方法，不认识任何具体客户端。
 * 换 driver（Mock → 豆包 → 千问/WrokBuddy）不需要改编排层，这是 P1 的退出判据。
 *
 * 契约：
 *   health()            → {ok, detail, meta?}          探活，不产生副作用
 *   assign(task)        → handle                        派单，返回句柄（不等待完成）
 *   readResult(handle)  → {status, ...}                 轮询，幂等，可多次调用
 *   abort(handle)       → {ok, detail?}                 中止，失败也不抛
 *
 * status 取值：'running' | 'done' | 'failed'
 */
import { TASK_STATUS } from '../protocol/task.mjs';

export class MemberBase {
  /**
   * @param {object} spec
   * @param {string} spec.id
   * @param {string} spec.kind
   * @param {string[]|object} [spec.capabilities] 能力清单；字符串数组或 {能力: 等级} 表
   * @param {string} [spec.permissionLevel]
   * @param {number} [spec.cost] 相对成本指数，用于路由打分（默认 1）
   */
  constructor(spec) {
    if (!spec || !spec.id) throw new Error('driver 必须有 id');
    this.id = spec.id;
    this.kind = spec.kind ?? 'unknown';
    this.capabilities = spec.capabilities ?? [];
    this.permissionLevel = spec.permissionLevel ?? 'write';
    this.cost = Number.isFinite(Number(spec.cost)) && Number(spec.cost) > 0 ? Number(spec.cost) : 1;
    /** @type {Map<string, object>} */
    this._jobs = new Map();
  }

  // eslint-disable-next-line no-unused-vars
  async health() { throw new Error(`${this.id}.health() 未实现`); }
  // eslint-disable-next-line no-unused-vars
  async assign(task) { throw new Error(`${this.id}.assign() 未实现`); }
  // eslint-disable-next-line no-unused-vars
  async readResult(handle) { throw new Error(`${this.id}.readResult() 未实现`); }
  // eslint-disable-next-line no-unused-vars
  async abort(handle) { throw new Error(`${this.id}.abort() 未实现`); }

  /**
   * 快聊快通道：发一段精简 prompt 进绑定会话，读聊天回复文本（不等产物文件）。
   * 返回 { ok, text, elapsedMs, reason? }；text 是发送后新增的页面文本（含提示词回显+回复）。
   * 默认不支持——QuickAgent 会据此把该席跳过，不影响走任务通道的形式。
   */
  // eslint-disable-next-line no-unused-vars
  async inlineCapture(opts) { return { ok: false, reason: `${this.id} 不支持 inline-capture` }; }
}

const REQUIRED = ['health', 'assign', 'readResult', 'abort'];

/**
 * 校验一个对象是否满足 driver 契约。控制器在接管前调用，早失败早报错。
 * @param {unknown} driver
 * @returns {{ok: boolean, errors: string[]}}
 */
export function assertDriver(driver) {
  const errors = [];
  if (!driver || typeof driver !== 'object') {
    return { ok: false, errors: ['driver 不是对象'] };
  }
  for (const key of ['id', 'kind']) {
    if (typeof driver[key] !== 'string' || !driver[key]) errors.push(`缺少字符串字段 ${key}`);
  }
  for (const method of REQUIRED) {
    if (typeof driver[method] !== 'function') errors.push(`缺少方法 ${method}()`);
  }
  return { ok: errors.length === 0, errors };
}

/** 控制器轮询 readResult 时的状态归一化（容忍 driver 返回别名）。 */
export function normalizeStatus(raw) {
  const s = String(raw ?? '').toLowerCase();
  if (['done', 'success', 'succeeded', 'completed', 'finished'].includes(s)) return 'done';
  if (['failed', 'error', 'timeout', 'cancelled', 'canceled', 'aborted'].includes(s)) return 'failed';
  if (['running', 'pending', 'assigned', 'working', 'in_progress'].includes(s)) return 'running';
  return 'running';
}

/** 把任务状态映射到 TASK_STATUS，供账本记录。 */
export function toTaskStatus(driverStatus) {
  switch (normalizeStatus(driverStatus)) {
    case 'done': return TASK_STATUS.DONE;
    case 'failed': return TASK_STATUS.FAILED;
    default: return TASK_STATUS.RUNNING;
  }
}

/**
 * 轮询直到完成或超时。控制器统一用它，避免每个 driver 各写一套等待逻辑。
 * @param {MemberBase} driver
 * @param {object} handle
 * @param {{timeoutMs?: number, intervalMs?: number, onTick?: (r: object, elapsed: number) => void}} opts
 */
export async function waitForResult(driver, handle, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
  const intervalMs = opts.intervalMs ?? 500;
  const started = Date.now();
  let last = null;

  while (Date.now() - started < timeoutMs) {
    last = await driver.readResult(handle);
    if (opts.onTick) opts.onTick(last, Date.now() - started);
    if (normalizeStatus(last?.status) !== 'running') return last;
    await sleep(intervalMs);
  }
  return {
    status: 'failed',
    message: `轮询超时（${Math.round(timeoutMs / 1000)}s）`,
    timeout: true,
    last,
  };
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
