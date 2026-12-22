/**
 * 人工批准队列 —— 把「不可逆任务」从「一个全局布尔开关」变成「一条可审计的待办」。
 *
 * P1 的做法是 run({approveIrreversible:true})：一句参数放行全部不可逆动作，太粗，
 * 也没法回答「谁在什么时候批准了哪一条」。
 *
 * P2 改成落盘记录：
 *  - 每条待批准任务带指纹（title+brief+outputPath+permission+taskId 的 sha256 前 16 位）；
 *  - 批准时必须回查该任务指纹是否仍一致 —— 防「先批无害任务、再换成删库任务」；
 *  - 状态只有 pending / approved / rejected，谁批的、什么时候、什么备注全部留痕；
 *  - 写盘用 tmp + rename，避免中途崩溃留下半截 JSON。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 任务指纹：只要内容有一处变化，值就变。 */
export function taskFingerprint(task) {
  const payload = [
    task?.taskId ?? '',
    task?.title ?? '',
    task?.brief ?? '',
    task?.outputPath ?? '',
    task?.permissionNeeded ?? '',
  ].join('\u0000');
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

export const APPROVAL_STATUS = {
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
};

export class ApprovalError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApprovalError';
    this.code = code;
  }
}

export class ApprovalStore {
  /** @param {string} sessionDir 会话目录，approvals.json 落在这里 */
  constructor(sessionDir) {
    this.sessionDir = sessionDir;
    this.file = join(sessionDir, 'approvals.json');
  }

  list() {
    if (!existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      throw new ApprovalError(`approvals.json 损坏：${error.message}`, 'corrupt');
    }
  }

  pending() {
    return this.list().filter((a) => a.status === APPROVAL_STATUS.PENDING);
  }

  get(taskId) {
    return this.list().find((a) => a.taskId === taskId) ?? null;
  }

  /**
   * 登记一条待批准任务。同一 taskId 已存在 pending 记录时幂等返回旧记录，
   * 避免重跑时刷出一堆重复待办。
   */
  open({ task, reason }) {
    const list = this.list();
    const existing = list.find((a) => a.taskId === task.taskId && a.status === APPROVAL_STATUS.PENDING);
    if (existing) return existing;

    const record = {
      approvalId: `ap-${taskFingerprint(task)}`,
      taskId: task.taskId,
      title: task.title,
      brief: task.brief,
      outputPath: task.outputPath,
      permissionNeeded: task.permissionNeeded,
      fingerprint: taskFingerprint(task),
      reason: reason ?? '不可逆动作，需人工批准',
      status: APPROVAL_STATUS.PENDING,
      requestedAt: new Date().toISOString(),
      decidedAt: null,
      decidedBy: null,
      note: null,
    };
    list.push(record);
    this.#write(list);
    return record;
  }

  /**
   * 做出批准/拒绝决定。
   * @param {string} taskId
   * @param {{decision: 'approve'|'reject', note?: string, decidedBy?: string, task?: object}} opts
   *        task 传入时校验指纹，防任务内容在批准后被替换
   */
  decide(taskId, opts) {
    const { decision, note = null, decidedBy = null, task = null } = opts ?? {};
    if (!['approve', 'reject'].includes(decision)) {
      throw new ApprovalError(`未知决定：${decision}（只能是 approve / reject）`, 'bad-decision');
    }
    const list = this.list();
    const record = list.find((a) => a.taskId === taskId);
    if (!record) {
      throw new ApprovalError(`会话里没有 taskId=${taskId} 的批准记录`, 'not-found');
    }
    if (record.status !== APPROVAL_STATUS.PENDING) {
      throw new ApprovalError(`taskId=${taskId} 已是 ${record.status}，不能重复决定`, 'already-decided');
    }
    if (task) {
      const actual = taskFingerprint(task);
      if (actual !== record.fingerprint) {
        throw new ApprovalError(
          `任务内容与待批准时不一致（指纹 ${record.fingerprint} → ${actual}），拒绝执行；请重新发起`,
          'fingerprint-mismatch',
        );
      }
    }

    record.status = decision === 'approve' ? APPROVAL_STATUS.APPROVED : APPROVAL_STATUS.REJECTED;
    record.decidedAt = new Date().toISOString();
    record.decidedBy = decidedBy;
    record.note = note;
    this.#write(list);
    return record;
  }

  #write(list) {
    // 目录可能尚未创建（例如只读查看后直接决定），这里兜底而不是让调用方保证
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    renameSync(tmp, this.file);
  }
}

/** 校验任务与待批准记录是否仍然一致（不写盘，供只读检查用）。 */
export function assertFingerprint(record, task) {
  const actual = taskFingerprint(task);
  if (actual !== record.fingerprint) {
    throw new ApprovalError(
      `任务内容已变化（${record.fingerprint} → ${actual}），批准失效`,
      'fingerprint-mismatch',
    );
  }
  return true;
}
