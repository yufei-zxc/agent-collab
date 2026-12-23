/**
 * 核心一共享薄适配层：
 *  1. ResourceLockManager —— 按 resourceKey 排队的无厂商资源锁（idle / locked / unknown）；
 *     超时未确认停止不得直接放锁，必须转入 unknown，仅支持确定性恢复（探活空闲 / 人工解锁 / 死 PID 清理）。
 *  2. invokeAgent —— 包装现有 MemberDriver 四方法（health / assign / readResult / abort）及可选 inlineCapture，
 *     不修改任何驱动实现，不引入厂商假设，自动补齐缺省 outputPath。
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { waitForResult, normalizeStatus } from '../drivers/MemberDriver.mjs';
import { isGuiDriver } from '../shared/driverMeta.mjs';

export const LOCK_STATE = Object.freeze({
  IDLE: 'idle',
  LOCKED: 'locked',
  UNKNOWN: 'unknown',
});

/**
 * 通用 resourceKey 推导（零厂商硬编码）：
 *  1. 显式配置 spec.resourceKey / driver.resourceKey 优先（null / '' / 'none' 表示无锁并发）；
 *  2. 非 GUI 成员默认 null（无锁真并发）；
 *  3. GUI 窗口成员默认按各自独立窗口分锁 window:<agentId>（同窗串行、跨窗并发）；
 *     需要共享全局桌面锁的驱动只需在配置中声明 resourceKey: 'desktop:global'。
 */
export function resolveResourceKey(driver, { spec = null, card = null } = {}) {
  const hasExplicit = (spec && Object.prototype.hasOwnProperty.call(spec, 'resourceKey'))
    || (driver && Object.prototype.hasOwnProperty.call(driver, 'resourceKey'));
  if (hasExplicit) {
    const raw = (spec && Object.prototype.hasOwnProperty.call(spec, 'resourceKey'))
      ? spec.resourceKey
      : driver.resourceKey;
    if (raw === null || raw === undefined) return null;
    const text = String(raw).trim();
    if (!text || text.toLowerCase() === 'none') return null;
    return text;
  }
  const gui = card?.execution?.pool === 'gui' || isGuiDriver(driver);
  if (!gui) return null;
  const id = String(driver?.id ?? card?.agentId ?? spec?.id ?? 'gui').trim() || 'gui';
  return `window:${id}`;
}

const UNCERTAIN_ABORT_RE = /可能仍在运行|未点击停止|停止操作失败|未知句柄/;

function nowIso() {
  return new Date().toISOString();
}

function defaultPidAlive(pid, currentPid = process.pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === currentPid) return false; // 同 pid 不可能活两世，视为重启残留
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function safeEmit(events, evt) {
  if (!events || typeof events.emit !== 'function') return;
  try {
    events.emit(evt);
  } catch {
    /* 事件通知失败不得影响核心调用链 */
  }
}

/**
 * 与具体厂商解耦的资源锁管理器。
 * resourceKey === null/空字符串 表示无需互斥（例如 mock / HTTP API / 无桌面 CLI 成员）。
 */
export class ResourceLockManager {
  constructor({ pid = process.pid, events = null } = {}) {
    this.pid = pid;
    this.events = events;
    /** @type {Map<string, object>} */
    this.#locks = new Map();
    this.audit = [];
  }

  #locks;

  #record(entry) {
    const rec = { at: nowIso(), ...entry };
    this.audit.push(rec);
    if (this.audit.length > 200) this.audit.shift();
    safeEmit(this.events, { type: 'resource.lock', ...rec });
    return rec;
  }

  get(resourceKey) {
    if (!resourceKey) return { resourceKey: null, state: LOCK_STATE.IDLE, ownerId: null, driverId: null, since: null, reason: null, pid: null };
    const cur = this.#locks.get(resourceKey);
    if (!cur) return { resourceKey, state: LOCK_STATE.IDLE, ownerId: null, driverId: null, since: null, reason: null, pid: null };
    return { ...cur };
  }

  snapshot() {
    const out = {};
    for (const [k, v] of this.#locks.entries()) out[k] = { ...v };
    return out;
  }

  acquire(resourceKey, { ownerId, driverId = null, pid = this.pid } = {}) {
    if (!resourceKey) return { ok: true, bypassed: true, state: LOCK_STATE.IDLE };
    const key = String(resourceKey).trim();
    if (!key) return { ok: true, bypassed: true, state: LOCK_STATE.IDLE };
    const cur = this.#locks.get(key);
    if (cur && cur.state === LOCK_STATE.UNKNOWN) {
      return {
        ok: false,
        code: 'RESOURCE_LOCK_UNKNOWN',
        state: LOCK_STATE.UNKNOWN,
        resourceKey: key,
        ownerId: cur.ownerId,
        since: cur.since,
        reason: cur.reason,
        message: `资源锁 ${key} 处于 unknown 状态（原因：${cur.reason ?? '上次超时未确认停止'}），请探活确认空闲或人工解锁后再派发`,
      };
    }
    if (cur && cur.state === LOCK_STATE.LOCKED) {
      return {
        ok: false,
        code: 'RESOURCE_LOCK_BUSY',
        state: LOCK_STATE.LOCKED,
        resourceKey: key,
        ownerId: cur.ownerId,
        since: cur.since,
        message: `资源锁 ${key} 正被 ${cur.ownerId} 占用`,
      };
    }
    const next = {
      resourceKey: key,
      state: LOCK_STATE.LOCKED,
      ownerId: String(ownerId ?? 'unknown'),
      driverId: driverId ? String(driverId) : null,
      since: nowIso(),
      reason: null,
      pid,
    };
    this.#locks.set(key, next);
    this.#record({ action: 'acquire', resourceKey: key, ownerId: next.ownerId, driverId: next.driverId, state: LOCK_STATE.LOCKED });
    return { ok: true, state: LOCK_STATE.LOCKED, resourceKey: key, ownerId: next.ownerId };
  }

  /**
   * 释放锁；若 confirmed === false（超时/中止未确认停稳），严禁放回 idle，必须转入 unknown。
   */
  release(resourceKey, { ownerId, confirmed = true, reason = null } = {}) {
    if (!resourceKey) return { ok: true, bypassed: true, state: LOCK_STATE.IDLE };
    const key = String(resourceKey).trim();
    const cur = this.#locks.get(key);
    if (!cur || cur.state === LOCK_STATE.IDLE) return { ok: true, state: LOCK_STATE.IDLE, resourceKey: key };
    if (ownerId && cur.ownerId && String(ownerId) !== String(cur.ownerId)) {
      return { ok: false, code: 'LOCK_OWNER_MISMATCH', state: cur.state, resourceKey: key, ownerId: cur.ownerId };
    }
    if (confirmed !== true) {
      const next = {
        ...cur,
        state: LOCK_STATE.UNKNOWN,
        since: nowIso(),
        reason: reason || 'abort_unconfirmed',
      };
      this.#locks.set(key, next);
      this.#record({ action: 'mark_unknown', resourceKey: key, ownerId: cur.ownerId, reason: next.reason, state: LOCK_STATE.UNKNOWN });
      return { ok: true, state: LOCK_STATE.UNKNOWN, resourceKey: key, reason: next.reason };
    }
    this.#locks.delete(key);
    this.#record({ action: 'release', resourceKey: key, ownerId: cur.ownerId, state: LOCK_STATE.IDLE });
    return { ok: true, state: LOCK_STATE.IDLE, resourceKey: key };
  }

  /** 恢复路径 1：只读健康探活确认目标空闲后复位 idle。 */
  async recoverByHealthProbe(resourceKey, probeFn, { by = 'health-probe' } = {}) {
    const key = String(resourceKey ?? '').trim();
    const cur = this.#locks.get(key);
    if (!cur || cur.state !== LOCK_STATE.UNKNOWN) {
      return { ok: true, recovered: false, state: cur?.state ?? LOCK_STATE.IDLE, resourceKey: key };
    }
    if (typeof probeFn !== 'function') {
      return { ok: false, recovered: false, state: LOCK_STATE.UNKNOWN, resourceKey: key, detail: '缺少只读探活函数' };
    }
    let res = null;
    try {
      res = await probeFn();
    } catch (error) {
      return { ok: false, recovered: false, state: LOCK_STATE.UNKNOWN, resourceKey: key, detail: error?.message ?? String(error) };
    }
    if (res?.idle === true) {
      this.#locks.delete(key);
      this.#record({ action: 'recover_probe', resourceKey: key, by, detail: res.detail ?? 'probe-idle', state: LOCK_STATE.IDLE });
      return { ok: true, recovered: true, state: LOCK_STATE.IDLE, resourceKey: key, detail: res.detail ?? null };
    }
    return { ok: false, recovered: false, state: LOCK_STATE.UNKNOWN, resourceKey: key, detail: res?.detail ?? '目标尚未确认空闲' };
  }

  /** 恢复路径 2：人工显式解锁。 */
  forceReset(resourceKey, { by = 'operator', reason = 'manual-reset' } = {}) {
    const key = String(resourceKey ?? '').trim();
    const prev = this.#locks.get(key) ?? null;
    this.#locks.delete(key);
    this.#record({ action: 'force_reset', resourceKey: key, by, reason, prevState: prev?.state ?? LOCK_STATE.IDLE, state: LOCK_STATE.IDLE });
    return { ok: true, state: LOCK_STATE.IDLE, resourceKey: key, by, reason };
  }

  /** 恢复路径 3：进程重启/死进程残留 PID 清理。 */
  clearStalePid(resourceKey, { currentPid = this.pid, isPidAlive = defaultPidAlive } = {}) {
    const key = String(resourceKey ?? '').trim();
    const cur = this.#locks.get(key);
    if (!cur) return { ok: true, cleared: false, state: LOCK_STATE.IDLE, resourceKey: key };
    const alive = Boolean(isPidAlive(cur.pid, currentPid));
    if (alive) return { ok: false, cleared: false, state: cur.state, resourceKey: key, pid: cur.pid };
    this.#locks.delete(key);
    this.#record({ action: 'clear_stale_pid', resourceKey: key, stalePid: cur.pid, state: LOCK_STATE.IDLE });
    return { ok: true, cleared: true, state: LOCK_STATE.IDLE, resourceKey: key, stalePid: cur.pid };
  }
}

/**
 * 复用面板/任务引擎既有路径规则自动补齐 outputPath（sessions/<sid>/artifacts/<taskId>.md）。
 * 调用方未传时自动生成；传了相对路径时限定落在 artifacts 目录内防止越界。
 */
export function resolveAutoOutputPath({ sessionsRoot, sessionId = null, taskId, outputPath = null }) {
  const sid = sessionId && /^[\p{L}\p{N}_-]{1,80}$/u.test(String(sessionId)) ? String(sessionId) : '_ask_agents';
  const safeTaskId = String(taskId ?? 'task').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'task';
  const artifactsDir = join(sessionsRoot, sid, 'artifacts');
  const raw = outputPath == null ? '' : String(outputPath).trim();
  let finalPath;
  if (!raw) {
    finalPath = join(artifactsDir, `${safeTaskId}.md`);
  } else if (isAbsolute(raw)) {
    finalPath = raw;
  } else {
    if (raw.includes(':')) {
      throw new Error(`outputPath 相对路径不能包含盘符：${raw}`);
    }
    const resolved = resolve(artifactsDir, raw);
    const rootResolved = resolve(artifactsDir);
    if (resolved !== rootResolved && !resolved.startsWith(rootResolved + sep)) {
      throw new Error(`outputPath 相对路径越界：${raw}`);
    }
    finalPath = resolved;
  }
  mkdirSync(dirname(finalPath), { recursive: true });
  return finalPath;
}

function isAbortConfirmed(driver, abortRes) {
  if (!abortRes || abortRes.ok !== true) return false;
  if (abortRes.confirmed === false) return false;
  if (abortRes.confirmed === true) return true;
  if (UNCERTAIN_ABORT_RE.test(String(abortRes.detail ?? ''))) return false;
  // GUI 驱动未显式确认停止时保守按未确认处理，防止释放锁后撞车
  if (isGuiDriver(driver)) return false;
  return true;
}

function isSignalAborted(signal) {
  return Boolean(signal && signal.aborted);
}

/**
 * 最小统一调用薄适配层：不修改驱动四方法（health / assign / readResult / abort）。
 */
export async function invokeAgent(driver, request, ctx = {}) {
  const startedAt = Date.now();
  const taskId = String(request?.taskId ?? `inv-${startedAt.toString(36)}`);
  const agentId = String(request?.agentId ?? driver?.id ?? 'unknown');
  const prompt = String(request?.prompt ?? '').trim();
  const mode = request?.mode === 'inline' ? 'inline' : 'task';
  const timeoutMs = Number(request?.timeoutMs) > 0 ? Number(request.timeoutMs) : 120_000;
  const signal = request?.signal ?? null;
  const locks = ctx.locks ?? null;
  const resourceKey = ctx.resourceKey ?? null;
  const events = ctx.events ?? null;

  if (!driver) {
    return {
      status: 'failed',
      text: '',
      artifacts: [],
      outputPath: null,
      elapsedMs: Date.now() - startedAt,
      abortConfirmed: true,
      error: { code: 'MEMBER_OFFLINE', message: `成员 ${agentId} 不可用（未创建对应驱动器）` },
    };
  }
  if (!prompt) {
    return {
      status: 'failed',
      text: '',
      artifacts: [],
      outputPath: null,
      elapsedMs: Date.now() - startedAt,
      abortConfirmed: true,
      error: { code: 'MISSING_PROMPT', message: 'prompt 必填' },
    };
  }

  let lockHeld = false;
  if (locks && resourceKey) {
    const lockWaitMs = Number(ctx.lockWaitMs) > 0 ? Number(ctx.lockWaitMs) : 0;
    const lockPollMs = Math.max(15, Number(ctx.lockPollMs) || 30);
    const lockDeadline = Date.now() + lockWaitMs;
    for (;;) {
      if (isSignalAborted(signal)) {
        return {
          status: signal.reason === 'timeout' ? 'timeout' : 'failed',
          text: '',
          artifacts: [],
          outputPath: null,
          elapsedMs: Date.now() - startedAt,
          abortConfirmed: true,
          error: { code: signal.reason === 'timeout' ? 'TASK_TIMEOUT' : 'TASK_CANCELLED', message: '等待资源锁期间任务已中止' },
        };
      }
      const acq = locks.acquire(resourceKey, { ownerId: taskId, driverId: driver.id });
      if (acq.ok) {
        lockHeld = true;
        break;
      }
      // unknown 态绝不排队等待也不抢占，立即拒绝
      if (acq.code === 'RESOURCE_LOCK_UNKNOWN' || Date.now() >= lockDeadline) {
        return {
          status: 'failed',
          text: '',
          artifacts: [],
          outputPath: null,
          elapsedMs: Date.now() - startedAt,
          abortConfirmed: true,
          error: { code: acq.code, message: acq.message },
        };
      }
      await new Promise((r) => setTimeout(r, Math.min(lockPollMs, Math.max(1, lockDeadline - Date.now()))));
    }
  }

  const releaseLock = (confirmed, reason = null) => {
    if (!lockHeld || !locks || !resourceKey) return;
    lockHeld = false;
    try {
      locks.release(resourceKey, { ownerId: taskId, confirmed, reason });
    } catch {
      /* 锁释放异常不掩盖主结果 */
    }
  };

  try {
    let h = null;
    try {
      h = await driver.health();
    } catch (error) {
      h = { ok: false, detail: error?.message ?? String(error) };
    }
    if (!h || h.ok !== true) {
      releaseLock(true);
      return {
        status: 'failed',
        text: '',
        artifacts: [],
        outputPath: null,
        elapsedMs: Date.now() - startedAt,
        abortConfirmed: true,
        error: { code: 'MEMBER_OFFLINE', message: `成员 ${agentId} 离线：${h?.detail ?? '探活失败'}` },
      };
    }

    if (mode === 'inline') {
      if (typeof driver.inlineCapture !== 'function') {
        releaseLock(true);
        return {
          status: 'failed',
          text: '',
          artifacts: [],
          outputPath: null,
          elapsedMs: Date.now() - startedAt,
          abortConfirmed: true,
          error: { code: 'INLINE_UNSUPPORTED', message: `成员 ${agentId} 不支持 inline-capture` },
        };
      }
      const cap = await driver.inlineCapture({
        prompt,
        conversationRef: request.conversationRef ?? null,
        timeoutMs,
      });
      if (cap?.ok === true) {
        releaseLock(true);
        return {
          status: 'succeeded',
          text: String(cap.text ?? '').trim(),
          artifacts: [],
          outputPath: null,
          elapsedMs: Date.now() - startedAt,
          abortConfirmed: true,
          error: null,
        };
      }
      const timedOut = /超时/.test(String(cap?.reason ?? ''));
      const confirmed = !isGuiDriver(driver) || !timedOut;
      releaseLock(confirmed, confirmed ? null : 'inline_timeout_unconfirmed');
      return {
        status: timedOut ? (confirmed ? 'timeout' : 'unknown') : 'failed',
        text: String(cap?.text ?? '').trim(),
        artifacts: [],
        outputPath: null,
        elapsedMs: Date.now() - startedAt,
        abortConfirmed: confirmed,
        error: {
          code: timedOut ? (confirmed ? 'TASK_TIMEOUT' : 'DELIVERY_UNKNOWN') : 'MEMBER_FAILED',
          message: cap?.reason ?? 'inline-capture 失败',
        },
      };
    }

    const outputPath = resolveAutoOutputPath({
      sessionsRoot: ctx.sessionsRoot ?? process.cwd(),
      sessionId: ctx.sessionId ?? request.sessionId ?? null,
      taskId,
      outputPath: request.outputPath ?? null,
    });
    const brief = request.context ? `${prompt}\n\n【任务背景与约束】\n${request.context}` : prompt;
    const driverTask = {
      taskId,
      title: String(request.title ?? '').trim() || prompt.slice(0, 60),
      brief,
      outputPath,
      acceptance: { minBytes: 1 },
      deadlineMs: timeoutMs,
      requiredCapabilities: [],
      ...(request.conversationRef ? { conversationRef: request.conversationRef } : {}),
    };

    safeEmit(events, { type: 'invoke.started', taskId, agentId, outputPath, at: nowIso() });

    let handle;
    try {
      handle = await driver.assign(driverTask);
    } catch (error) {
      const unknown = error?.code === 'DELIVERY_UNKNOWN';
      releaseLock(!unknown, unknown ? 'assign_delivery_unknown' : null);
      return {
        status: unknown ? 'unknown' : 'failed',
        text: '',
        artifacts: [],
        outputPath,
        elapsedMs: Date.now() - startedAt,
        abortConfirmed: !unknown,
        error: { code: error?.code ?? 'ASSIGN_FAILED', message: error?.message ?? String(error) },
      };
    }

    let abortedBySignal = false;
    let signalReason = null;
    let poll;
    const pollIntervalMs = Math.max(20, Number(ctx.pollIntervalMs) || 80);

    if (isSignalAborted(signal)) {
      abortedBySignal = true;
      signalReason = signal.reason ?? 'aborted';
      poll = { status: 'failed', timeout: signalReason === 'timeout', message: String(signalReason) };
    } else {
      let onAbort = null;
      const abortRace = signal
        ? new Promise((resolveRace) => {
            onAbort = () => {
              abortedBySignal = true;
              signalReason = signal.reason ?? 'aborted';
              resolveRace({
                status: 'failed',
                timeout: signalReason === 'timeout',
                aborted: true,
                message: signalReason === 'timeout' ? `任务超时（${Math.round(timeoutMs / 1000)}s）` : '任务已取消',
              });
            };
            signal.addEventListener('abort', onAbort, { once: true });
          })
        : null;

      try {
        const waitPromise = waitForResult(driver, handle, {
          timeoutMs,
          intervalMs: pollIntervalMs,
        });
        poll = abortRace ? await Promise.race([waitPromise, abortRace]) : await waitPromise;
      } finally {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
      }
    }

    const timedOut = poll?.timeout === true || (abortedBySignal && signalReason === 'timeout');
    if (timedOut || abortedBySignal) {
      let abortRes = null;
      try {
        abortRes = await driver.abort(handle);
      } catch (error) {
        abortRes = { ok: false, detail: error?.message ?? String(error) };
      }
      const confirmed = isAbortConfirmed(driver, abortRes);
      releaseLock(confirmed, confirmed ? null : 'timeout_abort_unconfirmed');
      const status = confirmed ? (timedOut ? 'timeout' : 'failed') : 'unknown';
      const code = confirmed ? (timedOut ? 'TASK_TIMEOUT' : 'TASK_CANCELLED') : 'DELIVERY_UNKNOWN';
      const out = {
        status,
        text: '',
        artifacts: [],
        outputPath,
        elapsedMs: Date.now() - startedAt,
        abortConfirmed: confirmed,
        error: {
          code,
          message: poll?.message ?? (timedOut ? `任务超时（${timeoutMs}ms）` : '任务已中止'),
        },
      };
      safeEmit(events, { type: 'invoke.finished', taskId, agentId, status, elapsedMs: out.elapsedMs, at: nowIso() });
      return out;
    }

    if (normalizeStatus(poll?.status) !== 'done') {
      releaseLock(true);
      const out = {
        status: 'failed',
        text: '',
        artifacts: [],
        outputPath,
        elapsedMs: Date.now() - startedAt,
        abortConfirmed: true,
        error: { code: 'MEMBER_FAILED', message: poll?.message ?? '成员执行失败' },
      };
      safeEmit(events, { type: 'invoke.finished', taskId, agentId, status: 'failed', elapsedMs: out.elapsedMs, at: nowIso() });
      return out;
    }

    const artifactPath = poll?.artifactPath ?? outputPath;
    let artifactText = '';
    if (artifactPath) {
      try { artifactText = readFileSync(artifactPath, 'utf8'); } catch { /* 允许无文件仅文本输出 */ }
    }
    const msgText = String(poll?.text ?? poll?.message ?? '').trim();
    const text = [msgText, artifactText].filter(Boolean).join('\n\n---\n\n') || '（成员未返回内容）';
    releaseLock(true);
    const out = {
      status: 'succeeded',
      text,
      artifacts: artifactPath ? [artifactPath] : [],
      outputPath: artifactPath ?? outputPath,
      elapsedMs: Date.now() - startedAt,
      abortConfirmed: true,
      error: null,
    };
    safeEmit(events, { type: 'invoke.finished', taskId, agentId, status: 'succeeded', elapsedMs: out.elapsedMs, at: nowIso() });
    return out;
  } catch (error) {
    releaseLock(true);
    return {
      status: 'failed',
      text: '',
      artifacts: [],
      outputPath: null,
      elapsedMs: Date.now() - startedAt,
      abortConfirmed: true,
      error: { code: error?.code ?? 'INVOKE_ERROR', message: error?.message ?? String(error) },
    };
  }
}
