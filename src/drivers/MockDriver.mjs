/**
 * MockDriver —— 离线打通全链路用的假成员。
 *
 * 关键设计：它**真的把文件写到 outputPath**，不是假装成功。
 * 否则验收器就成了自欺——只有真产物被真校验，才能证明「派单 → 执行 → 验收」这条链在工作。
 *
 * 同时提供故障注入，用来验证异常分支（执行失败、无产物、内容太短、超时）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemberBase, sleep } from './MemberDriver.mjs';

/** @typedef {'none'|'fail'|'no-artifact'|'short-content'|'timeout'} FaultMode */

export class MockDriver extends MemberBase {
  /**
   * @param {object} spec
   * @param {string} spec.id
   * @param {number} [spec.latencyMs] 模拟执行耗时
   * @param {FaultMode} [spec.faultMode]
   * @param {string} [spec.persona]
   */
  constructor(spec) {
    super({
      id: spec.id,
      kind: 'mock',
      capabilities: spec.capabilities ?? ['text', 'file-write'],
      permissionLevel: spec.permissionLevel ?? 'write',
      cost: spec.cost,
    });
    this.latencyMs = Number.isFinite(spec.latencyMs) ? spec.latencyMs : 300;
    this.faultMode = spec.faultMode ?? 'none';
    this.persona = spec.persona ?? '模拟执行成员';
    this.calls = { health: 0, assign: 0, readResult: 0, abort: 0 };
  }

  async health() {
    this.calls.health++;
    if (this.faultMode === 'fail') {
      return { ok: false, detail: '内置故障：探活失败', meta: { faultMode: this.faultMode } };
    }
    return { ok: true, detail: `mock 就绪（延迟 ${this.latencyMs}ms）`, meta: { persona: this.persona } };
  }

  async assign(task) {
    this.calls.assign++;
    const handle = {
      handleId: `mock-${randomUUID().slice(0, 8)}`,
      taskId: task.taskId,
      driverId: this.id,
      assignedAt: Date.now(),
      faultMode: this.faultMode,
    };
    this._jobs.set(handle.handleId, {
      handle,
      task,
      doneAt: Date.now() + this.latencyMs,
      artifactWritten: false,
      aborted: false,
    });
    return handle;
  }

  async readResult(handle) {
    this.calls.readResult++;
    const job = this._jobs.get(handle?.handleId);
    if (!job) {
      return { status: 'failed', message: `未知句柄 ${handle?.handleId}` };
    }
    if (job.aborted) {
      return { status: 'failed', message: '已被中止', aborted: true };
    }

    const elapsed = Date.now() - job.handle.assignedAt;
    if (job.handle.faultMode === 'timeout' && elapsed < 2000) {
      return { status: 'running', elapsedMs: elapsed };
    }
    if (job.handle.faultMode === 'timeout') {
      return { status: 'failed', message: '模拟超时：始终未完成', elapsedMs: elapsed };
    }
    if (Date.now() < job.doneAt) {
      return { status: 'running', elapsedMs: elapsed, progress: Math.min(0.99, elapsed / this.latencyMs) };
    }
    if (job.handle.faultMode === 'fail') {
      return { status: 'failed', message: '模拟执行失败：无法访问目标目录', elapsedMs: elapsed };
    }
    if (job.handle.faultMode === 'no-artifact') {
      return { status: 'done', message: '已完成（但没有写任何文件）', elapsedMs: elapsed, artifactPath: null };
    }

    if (!job.artifactWritten) {
      const content = job.handle.faultMode === 'short-content'
        ? '短'
        : renderMockArtifact(job.task);
      mkdirSync(dirname(job.task.outputPath), { recursive: true });
      writeFileSync(job.task.outputPath, content, 'utf8');
      job.artifactWritten = true;
    }

    return {
      status: 'done',
      message: `已生成 ${job.task.outputPath}`,
      artifactPath: job.task.outputPath,
      elapsedMs: elapsed,
      driverMeta: { persona: this.persona, faultMode: job.handle.faultMode },
    };
  }

  async abort(handle) {
    this.calls.abort++;
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { ok: false, detail: '未知句柄' };
    job.aborted = true;
    return { ok: true, detail: '已中止' };
  }
}

/**
 * 生成能通过 acceptance 的产物：把 mustContain 全部写进去，避开 mustNotContain，
 * 并按 minBytes 补足长度。这样 Mock 走的是真实验收，不是自己给自己发合格证。
 */
function renderMockArtifact(task) {
  const acc = task.acceptance ?? {};
  const lines = [
    `# ${task.title}`,
    '',
    `> ${task.brief}`,
    '',
    '> ⚠️ 本文件由 MockDriver 生成，仅用于验证「派单 → 执行 → 验收」链路，不含真实分析内容。',
    '',
  ];
  const forbidden = acc.mustNotContain ?? [];

  for (const needle of acc.mustContain ?? []) {
    if (forbidden.some((f) => needle.includes(f))) continue;
    lines.push(`- ${needle}`);
  }
  for (const pattern of acc.mustMatch ?? []) {
    // 正则类验收无法凭空构造，写入模式文本本身以尽力命中简单模式
    lines.push(`- 模式示例：${pattern.replace(/[\\^$.*+?()[\]{}|]/g, '')}`);
  }

  lines.push('', `生成者：MockDriver`, `时间：${new Date().toISOString()}`, '');

  const requiredKeys = acc.requiredKeys ?? [];
  if (requiredKeys.length) {
    const obj = {};
    for (const k of requiredKeys) obj[k] = `mock-${k}`;
    return JSON.stringify(obj, null, 2) + '\n';
  }

  let text = lines.join('\n');
  const minBytes = Number.isFinite(acc.minBytes) ? acc.minBytes : 1;
  if (Buffer.byteLength(text, 'utf8') < minBytes) {
    const filler = '本段为满足最小体积要求而补充的占位说明，不含实质结论。\n';
    while (Buffer.byteLength(text, 'utf8') < minBytes) text += filler;
  }
  return text;
}
