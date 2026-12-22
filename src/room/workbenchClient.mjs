/**
 * Workbench HTTP 客户端：把「派一张发言单」变成一次可分类的调用。
 *
 * 房间桥不绕过 workbench 的任何闸门——409 GUI 锁、待批准、机器验收都照单全收。
 * 自己起一个「更快」的派单器只会让锁形同虚设。
 *
 * fetch 必须可注入：测试绝不能打真实网络。
 */

export const DEFAULT_BASE_URL = 'http://127.0.0.1:7788';

/** 单轮超时：GUI 成员一轮 30–60 秒，留足余量。 */
export const DEFAULT_TURN_TIMEOUT_MS = 600_000;

/**
 * 单次 HTTP 请求的上限。
 *
 * 只有轮次总超时是不够的：如果一个 fetch 卡住不回包，`now() - startedAt` 那个检查点
 * 永远执行不到，整场会就静默挂死（2026-12-08 复核会 r2 就是这样，ledger 只写到
 * `task.assigned`，连一次 poll 都没开始）。所以每个请求各自带 abort。
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** 409 GUI busy 的重试间隔：规格要求等 3 秒，不绕过锁。 */
export const GUI_BUSY_RETRY_MS = 3_000;
/** 轮询 job 的间隔。 */
export const JOB_POLL_MS = 1_000;

/** 带 code 与 retryable 的错误：调用方据此决定重试还是直接抛。 */
export class WorkbenchError extends Error {
  constructor(code, message, { retryable = false, detail = null } = {}) {
    super(message);
    this.name = 'WorkbenchError';
    this.code = code;
    this.retryable = retryable;
    this.detail = detail;
  }
}

/**
 * 默认 sleep。
 * 定时器必须是活句柄：unref 之后，job 轮询进入 await sleep 时进程没有其它活跃句柄，
 * 事件循环空掉，Node 会以 unsettled top-level await 直接退出——任务其实还在跑。
 * 测试注入 sleepImpl 时不受影响。
 */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export class WorkbenchHttpClient {
  constructor({
    baseUrl = DEFAULT_BASE_URL,
    fetchImpl = null,
    sleepImpl = sleep,
    nowImpl = () => Date.now(),
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    guiBusyRetryMs = GUI_BUSY_RETRY_MS,
    jobPollMs = JOB_POLL_MS,
  } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    // 不给 fetchImpl 就用全局 fetch；测试一律注入假的
    this.fetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.sleep = sleepImpl;
    this.now = nowImpl;
    this.turnTimeoutMs = turnTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.guiBusyRetryMs = guiBusyRetryMs;
    this.jobPollMs = jobPollMs;
  }

  /**
   * 给单个请求套 abort。
   *
   * 不用 AbortSignal.timeout()：它内部的定时期是 unref 的，事件循环一空闲就不触发，
   * 测试里表现为「promise 永远不 settle」。这里自己拿 AbortController + 普通 setTimeout，
   * 行为确定，且请求结束能显式 clearTimeout。
   * 返回 init 原样 + done()，done 必须在响应 body 读完之后调用。
   */
  #abortable(init) {
    const ms = this.requestTimeoutMs;
    const noop = { init, done: () => {} };
    if (!ms || ms <= 0 || typeof AbortController === 'undefined') return noop;
    const ac = new AbortController();
    const timer = setTimeout(() => {
      try { ac.abort(); } catch { /* 已经结束就忽略 */ }
    }, ms);
    return {
      init: { ...(init ?? {}), signal: ac.signal },
      done: () => clearTimeout(timer),
    };
  }

  /** 把 abort 造成的异常翻译成可重试的 WorkbenchError，别让上层看到裸的 AbortError。 */
  #asRequestError(error, path) {
    const aborted = error?.name === 'AbortError' || error?.name === 'TimeoutError';
    if (aborted) {
      return new WorkbenchError('request_timeout', `请求超时（${this.requestTimeoutMs}ms）：${path}`, {
        retryable: true,
        detail: { path, requestTimeoutMs: this.requestTimeoutMs },
      });
    }
    if (error instanceof WorkbenchError) return error;
    // 连接被拒/中断同样属于「这一次没拿到响应」，可以再试一次
    return new WorkbenchError('request_failed', `请求失败：${path} ${error?.message ?? error}`, {
      retryable: true,
      detail: { path },
    });
  }

  async #json(path, init) {
    const url = `${this.baseUrl}${path}`;
    const gate = this.#abortable(init);
    try {
      let res;
      let text;
      try {
        res = await this.fetch(url, gate.init);
        // 响应头回来了、body 卡住也算超时：abort 会让这次读取抛 AbortError
        text = await res.text();
      } catch (error) {
        throw this.#asRequestError(error, path);
      }
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      return { status: res.status, data, text, headers: res.headers };
    } finally {
      gate.done();
    }
  }

  /** 直连产物端点（不走 JSON 包装）：同样带单请求超时。 */
  async #raw(path) {
    const gate = this.#abortable(undefined);
    try {
      return await this.fetch(`${this.baseUrl}${path}`, gate.init);
    } catch (error) {
      throw this.#asRequestError(error, path);
    } finally {
      gate.done();
    }
  }

  /** 成员探活：room-live 用它确认每个 driver 存在且 ok。 */
  async listDrivers() {
    const r = await this.#json('/api/drivers');
    if (r.status !== 200) throw new WorkbenchError('drivers_unavailable', `读取成员失败：${r.status} ${r.text?.slice(0, 200)}`);
    return r.data?.drivers ?? [];
  }

  /**
   * 派一张发言单并等它跑完。
   * 409 GUI busy 按规格等 3 秒重试，直到单轮超时——不绕过锁。
   */
  async runTurn(payload, { taskIdHint = 'task-1' } = {}) {
    const startedAt = this.now();
    let dispatched = null;

    while (true) {
      const r = await this.#json('/api/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (r.status === 200) {
        dispatched = r.data;
        break;
      }
      if (r.status === 409 && r.data?.code === 'gui-busy') {
        if (this.now() - startedAt >= this.turnTimeoutMs) {
          throw new WorkbenchError('timeout', `桌面一直被占用（${r.data?.blockedBy ?? '?'}），超过单轮超时`, { retryable: true, detail: r.data });
        }
        await this.sleep(this.guiBusyRetryMs);
        continue;
      }
      if (r.status === 400) {
        throw new WorkbenchError('dispatch_rejected', `派单被拒：${r.data?.error ?? r.text}`, { retryable: false, detail: r.data });
      }
      throw new WorkbenchError('task_failed', `派单失败：${r.status} ${r.data?.error ?? r.text?.slice(0, 200)}`, { retryable: false, detail: r.data });
    }

    const sessionId = dispatched?.sessionId;
    if (!sessionId) throw new WorkbenchError('task_failed', '派单成功但没返回 sessionId', { retryable: false, detail: dispatched });

    // 等 job 结束
    let job = null;
    while (true) {
      const r = await this.#json(`/api/job?id=${encodeURIComponent(sessionId)}`);
      if (r.status !== 200) throw new WorkbenchError('task_failed', `查询阶段失败：${r.status}`, { retryable: false, detail: r.data });
      job = r.data;
      if (job?.phase === 'done' || job?.phase === 'failed' || job?.phase === 'interrupted') break;
      if (this.now() - startedAt >= this.turnTimeoutMs) {
        throw new WorkbenchError('timeout', `任务超过单轮超时仍在 ${job?.phase}`, { retryable: true, detail: job });
      }
      await this.sleep(this.jobPollMs);
    }

    if (job.pendingApprovals > 0) {
      throw new WorkbenchError('needs_approval', `有 ${job.pendingApprovals} 条待批准，不自动批准`, { retryable: false, detail: job });
    }
    if (job.phase === 'failed' || job.phase === 'interrupted') {
      throw new WorkbenchError('task_failed', `任务${job.phase === 'failed' ? '失败' : '被中断'}：${job.error ?? '无详情'}`, { retryable: false, detail: job });
    }

    // 取 taskId / accepted / reason
    const sr = await this.#json(`/api/session?id=${encodeURIComponent(sessionId)}`);
    if (sr.status !== 200) throw new WorkbenchError('task_failed', `读取会话失败：${sr.status}`, { retryable: false, detail: sr.data });
    const results = sr.data?.results ?? [];
    const result = results[0] ?? null;
    if (!result) {
      throw new WorkbenchError('artifact_missing', '会话里没有结果记录', { retryable: true, detail: sr.data });
    }
    // 先看 status 再看 accepted：blocked 是成员明确报阻塞，桥应停下而不是再派一次；
    // pending 是等人工批准，也不能自动重试。只有其余的 accepted=false 才算验收失败。
    if (result.status === 'blocked') {
      throw new WorkbenchError('blocked', `成员声明阻塞：${result.reason ?? '无原因'}`, { retryable: false, detail: result });
    }
    if (result.status === 'pending') {
      throw new WorkbenchError('needs_approval', `任务仍在等待批准：${result.reason ?? '无原因'}`, { retryable: false, detail: result });
    }
    if (result.accepted !== true) {
      throw new WorkbenchError('acceptance_failed', `机器验收不通过：${result.reason ?? '无原因'}`, { retryable: true, detail: result });
    }

    const taskId = result.taskId ?? taskIdHint;
    const ar = await this.#raw(`/api/artifact?id=${encodeURIComponent(sessionId)}&taskId=${encodeURIComponent(taskId)}`);
    if (ar.status === 404 || ar.status === 415) {
      throw new WorkbenchError('artifact_missing', `产物不可读：${ar.status}`, { retryable: true, detail: { status: ar.status } });
    }
    if (ar.status !== 200) {
      throw new WorkbenchError('artifact_missing', `产物读取失败：${ar.status}`, { retryable: true, detail: { status: ar.status } });
    }
    const text = (await ar.text()).trim();
    if (!text) {
      throw new WorkbenchError('artifact_missing', '产物为空', { retryable: true, detail: { status: 200, empty: true } });
    }

    return {
      sessionId,
      taskId,
      accepted: true,
      reason: result.reason ?? null,
      driverId: result.driverId ?? null,
      text,
    };
  }
}
