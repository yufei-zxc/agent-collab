/**
 * 任务图调度器 —— 只做「什么时候能启动下一条」，执行仍然交给控制器。
 *
 * 规则（按顺序判断）：
 *  1. 依赖没全部结束 → 不启动；依赖里有「待批准」→ 继续等。
 *  2. 上游失败/验收不过/受阻/被跳过 → 下游默认跳过（onUpstreamFail=continue 才照跑）。
 *  3. 成员池容量：GUI 池默认 1（抢真人桌面），CLI 池可配。
 *  4. 同一个改动目录的写任务默认串行，避免两个成员同时改一个仓库。
 *
 * 结果数组按任务原顺序返回，完成先后不影响结果顺序。
 */

export const POOL = { GUI: 'gui', CLI: 'cli' };

/** 成员属于哪个池：显式 pool 优先；mock 与 CLI 子进程不占桌面，其余按 GUI 处理。 */
export function poolOfDriver(driver) {
  if (!driver) return null;
  if (driver.pool === POOL.GUI || driver.pool === POOL.CLI) return driver.pool;
  const kind = driver.kind;
  return kind === 'mock' || kind === 'workbuddy-cli' ? POOL.CLI : POOL.GUI;
}

/** 上游状态是否算「没通过」。待批准不算，它是还没定。 */
export function isFailedStatus(status) {
  return status === 'failed' || status === 'rejected' || status === 'aborted'
    || status === 'blocked' || status === 'skipped';
}

export class TaskScheduler {
  /**
   * @param {object} opts
   * @param {Array} opts.tasks 已规范化的任务
   * @param {(task: object, ctx: {driverId: string|null}) => Promise<object>} opts.execute
   * @param {(task: object) => ({driverId: string|null, pool: string}|null)} opts.preview 路由预览
   * @param {{parallel?: boolean, cliMax?: number, guiMax?: number}} [opts.limits]
   * @param {(task: object, reason: string, upstreamId: string) => object} opts.onSkip 生成 skipped 结果
   * @param {(task: object, waitingFor: string[]) => object} [opts.onWait] 生成「等上游批准」结果
   * @param {(result: object) => void} [opts.onSettled] 每条任务结束后的回调（不等待）
   * @param {(task: object) => boolean} [opts.isWrite] 是否写任务（决定同目录串行）
   * @param {(task: object) => string|null} [opts.workspaceOf]
   */
  constructor(opts) {
    this.tasks = opts.tasks;
    this.execute = opts.execute;
    this.preview = opts.preview;
    this.limits = {
      parallel: opts.limits?.parallel === true,
      cliMax: Math.max(1, Number(opts.limits?.cliMax) || 2),
      guiMax: Math.max(1, Number(opts.limits?.guiMax) || 1),
    };
    this.onSkip = opts.onSkip;
    this.onWait = opts.onWait ?? ((task, waitingFor) => ({
      task, status: 'pending', accepted: false,
      reason: `等上游批准：${waitingFor.join('、')}`,
    }));
    this.onSettled = opts.onSettled ?? (() => {});
    this.isWrite = opts.isWrite ?? ((task) => task.permissionNeeded !== 'read');
    this.workspaceOf = opts.workspaceOf ?? ((task) => task.workspace ?? null);
  }

  async run() {
    const tasks = this.tasks;
    const n = tasks.length;
    const results = new Array(n).fill(null);
    const indexById = new Map(tasks.map((t, i) => [t.taskId, i]));
    const running = new Map(); // index -> Promise
    const slots = { [POOL.CLI]: 0, [POOL.GUI]: 0 };
    const workspaceUsers = new Map(); // workspace -> 运行中的写任务数
    const busyDrivers = new Set(); // 已被本轮任务占住的成员
    const maxTotal = this.limits.parallel
      ? this.limits.cliMax + this.limits.guiMax
      : 1;

    // 增量维护已结算数，避免每轮调度都 O(n) 扫描整个结果数组。
    let settledTotal = 0;
    const depStatus = (id) => {
      const i = indexById.get(id);
      if (i === undefined) return 'missing';
      return results[i] ? results[i].status : 'waiting';
    };

    outer:
    while (settledTotal < n) {
      // 1) 传播跳过：反复扫，直到没有新的可跳过任务
      let changed = true;
      while (changed) {
        changed = false;
        for (let i = 0; i < n; i++) {
          if (results[i]) continue;
          const deps = Array.isArray(tasks[i].dependsOn) ? tasks[i].dependsOn : [];
          if (!deps.length) continue;
          const statuses = deps.map((d) => ({ id: d, status: depStatus(d) }));
          // 还有依赖没结束（含正在跑/还没轮到）→ 不动
          if (statuses.some((s) => s.status === 'waiting')) continue;
          const failed = statuses.find((s) => isFailedStatus(s.status));
          if (failed && tasks[i].onUpstreamFail !== 'continue') {
            results[i] = this.onSkip(tasks[i], `上游 ${failed.id} 未通过`, failed.id);
            if (results[i]) settledTotal += 1;
            this.onSettled(results[i]);
            changed = true;
          }
        }
      }

      // 2) 找出可启动的任务
      let started = 0;
      for (let i = 0; i < n; i++) {
        if (results[i] || running.has(i)) continue;
        if (running.size >= maxTotal) break;
        const deps = Array.isArray(tasks[i].dependsOn) ? tasks[i].dependsOn : [];
        const depStates = deps.map(depStatus);
        if (depStates.some((s) => s === 'waiting')) continue;
        const notDone = depStates.find((s) => s !== 'done');
        if (notDone === 'pending') continue; // 上游还没批，continue 也不能抢跑
        if (notDone && tasks[i].onUpstreamFail !== 'continue') continue; // 已在上面跳过，兜底

        const pv = this.preview ? this.preview(tasks[i], { busyDriverIds: [...busyDrivers] }) : null;
        // 预览无赢家：若无任何任务在跑，仍启动一次，让控制器给出「无人接单」的真实原因
        if (!pv && running.size > 0) continue;
        const pool = pv?.pool === POOL.GUI ? POOL.GUI : POOL.CLI;
        const cap = pool === POOL.GUI ? this.limits.guiMax : this.limits.cliMax;
        if (slots[pool] >= cap) continue;

        const ws = this.workspaceOf(tasks[i]);
        const write = this.isWrite(tasks[i]);
        if (write && ws && (workspaceUsers.get(ws) ?? 0) > 0) continue; // 同目录写任务串行

        // 3) 启动
        slots[pool] += 1;
        if (write && ws) workspaceUsers.set(ws, (workspaceUsers.get(ws) ?? 0) + 1);
        if (pv?.driverId) busyDrivers.add(pv.driverId);
        started += 1;
        const task = tasks[i];
        const p = Promise.resolve()
          .then(() => this.execute(task, { driverId: pv?.driverId ?? null }))
          .catch((error) => ({
            task, status: 'failed', accepted: false,
            reason: `执行异常：${error?.message ?? String(error)}`, driverId: null,
          }))
          .then((r) => {
            results[i] = r;
            if (r) settledTotal += 1;
            this.onSettled(r);
          })
          .finally(() => {
            slots[pool] -= 1;
            if (write && ws) workspaceUsers.set(ws, Math.max(0, (workspaceUsers.get(ws) ?? 1) - 1));
            if (pv?.driverId) busyDrivers.delete(pv.driverId);
            running.delete(i);
          });
        running.set(i, p);
      }

      if (running.size === 0) {
        if (started === 0) break outer; // 剩下的都在等上游批准
        continue;
      }
      await Promise.race([...running.values()]);
    }

    // 4) 收尾：仍未结束的任务只可能是「等上游批准」
    for (let i = 0; i < n; i++) {
      if (results[i]) continue;
      const deps = Array.isArray(tasks[i].dependsOn) ? tasks[i].dependsOn : [];
      const waitingFor = deps.filter((d) => depStatus(d) === 'pending');
      results[i] = this.onWait(tasks[i], waitingFor.length ? waitingFor : deps);
      if (results[i]) settledTotal += 1;
      this.onSettled(results[i]);
    }
    return results;
  }
}
