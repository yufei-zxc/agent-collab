/**
 * 无调试口成员：由真人自己读题、自己提交发言。
 *
 * 它不接 CDP、不派 workbench 单，只做两件事：
 *  1. 把当前 pending 的完整题面写到房间目录的 manual/pending.json；
 *  2. 轮询 manual/action.json，拿到本人提交的内容后交给房间 runner。
 *
 * 面板和 CLI 都只是写 action.json 的入口，真正的提交权仍在房间目录里，
 * 所以不会因为“没有调试口”就绕过房间状态机。
 */
import {
  existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_POLL_MS = 300;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

function sleep(ms) {
  // 不能用 unref：房间进程要等真人，事件循环一空就会在等待中退出。
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    renameSync(tmp, file);
  } catch (error) {
    // Windows 上目标已存在时 rename 可能失败；先删再换，仍保持“整文件替换”。
    try { unlinkSync(file); } catch { /* 目标本来就不存在 */ }
    renameSync(tmp, file);
  }
}

function removeIfExists(file) {
  try { unlinkSync(file); } catch { /* 已经被另一端删掉 */ }
}

export class ManualAgent {
  constructor({
    id,
    roomDir,
    ledger = null,
    pollMs = DEFAULT_POLL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now = () => Date.now(),
    onPending = null,
  }) {
    if (!id) throw new Error('ManualAgent 缺 id');
    if (!roomDir) throw new Error('ManualAgent 缺 roomDir');
    this.id = id;
    this.roomDir = roomDir;
    this.ledger = ledger;
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.onPending = onPending;
    this.dir = join(roomDir, 'manual');
    this.pendingPath = join(this.dir, 'pending.json');
    this.actionPath = join(this.dir, 'action.json');
  }

  async act({ prompt, view }) {
    mkdirSync(this.dir, { recursive: true });
    const actionId = randomUUID();
    // 上一轮没清掉的 action 不能污染本轮；提交时必须带本轮 actionId。
    removeIfExists(this.actionPath);
    writeJsonAtomic(this.pendingPath, {
      actionId,
      actorId: this.id,
      round: view?.room?.round ?? null,
      phase: view?.room?.phase ?? null,
      prompt,
      createdAt: this.now(),
    });
    if (typeof this.onPending === 'function') {
      try {
        this.onPending({
          actionId,
          actorId: this.id,
          round: view?.room?.round ?? null,
          phase: view?.room?.phase ?? null,
          timeoutMs: this.timeoutMs,
        });
      } catch { /* 进度回调失败不能影响等待 */ }
    }

    const startedAt = Date.now();
    while (true) {
      if (Date.now() - startedAt > this.timeoutMs) {
        // 超时也不能把题面留在盘上：里面可能有本人视角的私密信息。
        removeIfExists(this.pendingPath);
        const error = new Error(`手动成员 ${this.id} 等待超时（${Math.round(this.timeoutMs / 1000)} 秒）`);
        error.code = 'manual_timeout';
        error.retryable = true;
        throw error;
      }
      await sleep(this.pollMs);
      if (!existsSync(this.actionPath)) continue;

      let action;
      try {
        action = JSON.parse(readFileSync(this.actionPath, 'utf8'));
      } catch {
        continue;
      }
      if (action?.actionId !== actionId || action?.actorId !== this.id) continue;

      const content = String(action.content ?? '').trim();
      if (!content) continue;

      removeIfExists(this.actionPath);
      removeIfExists(this.pendingPath);
      if (this.ledger) {
        this.ledger.append({
          at: this.now(),
          roomId: view?.room?.id ?? null,
          round: view?.room?.round ?? null,
          phase: view?.room?.phase ?? null,
          actorId: this.id,
          driverId: 'manual',
          sessionId: null,
          taskId: null,
          accepted: true,
          actionType: 'speak',
          attempt: 1,
          error: null,
        });
      }
      return { action: 'speak', content };
    }
  }
}
