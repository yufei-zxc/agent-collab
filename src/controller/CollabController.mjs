/**
 * CollabController —— 把「讨论结论」变成「真执行的活」，并验收回传。
 *
 * 链路：讨论 → 拆解任务 → 三因子路由派单 → driver 执行 → 机器验收 → 汇总 → 通知
 *
 * 设计约束：
 *  - 只依赖 MemberDriver 四方法，不认识任何具体客户端 → 换真 driver 不改编排层；
 *  - 每个任务必须带 outputPath + acceptance，验收由 verifier 机器判定，不看口头汇报；
 *  - 派单打分交给 router.mjs（纯函数），账本记录每个候选的分数与淘汰原因，
 *    这样「为什么派给他」永远可以复盘，而不是一句「按策略」；
 *  - 不可逆动作落成 approvals.json 待办，批准后可 resume 续跑，而不是重跑整场。
 *
 * 目录结构（每个会话自包含）：
 *   meta.json      运行元信息（目标、模板、时间）
 *   plan.md        讨论终稿
 *   transcript.json 讨论逐轮记录
 *   tasks.json     规范化后的任务
 *   results.json   每个任务的结果（resume 时与旧结果合并）
 *   approvals.json 待批准/已决定记录（带任务指纹）
 *   ledger.jsonl   全量事件账本
 *   summary.md     人读的总结
 *   artifacts/     产物
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { normalizeTask, needsHumanApproval, TASK_STATUS, validateTaskGraph } from '../protocol/task.mjs';
import { verify } from '../protocol/verifier.mjs';
import { assertDriver, waitForResult, normalizeStatus } from '../drivers/MemberDriver.mjs';
import { runDiscussion } from '../debateBridge.mjs';
import { Notifier } from '../notify/channels.mjs';
import { rankCandidates } from './router.mjs';
import { CircuitBreaker } from './circuitBreaker.mjs';
import { ApprovalStore, ApprovalError, APPROVAL_STATUS } from './approvals.mjs';
import { TaskScheduler, poolOfDriver, isFailedStatus } from './Scheduler.mjs';
import { ConversationRegistry, ConversationError } from './conversations.mjs';
import { EventBus } from '../core/eventBus.mjs';
import { defaultRegistry } from '../core/pluginRegistry.mjs';
import { AgentDirectory } from '../core/agentCard.mjs';

export class CollabController {
  /**
   * @param {object} opts
   * @param {Array} opts.drivers  已实例化的 driver 列表
   * @param {string} opts.sessionsRoot 会话根目录（自包含）
   * @param {Notifier} [opts.notifier]
   * @param {(evt: object) => void} [opts.onEvent] 进度回调（CLI/面板用）
   * @param {{maxConcurrent?: number, weights?: {fit?: number, availability?: number, cost?: number}}} [opts.routePolicy]
   */
  constructor(opts) {
    const problems = [];
    for (const d of opts.drivers ?? []) {
      const check = assertDriver(d);
      if (!check.ok) problems.push(`${d?.id ?? '(未知)'}: ${check.errors.join('; ')}`);
    }
    if (problems.length) throw new Error(`driver 契约不满足：\n${problems.join('\n')}`);

    this.drivers = opts.drivers ?? [];
    this.sessionsRoot = opts.sessionsRoot;
    this.notifier = opts.notifier ?? new Notifier({ channels: [{ type: 'console' }] });
    this.registry = opts.registry ?? defaultRegistry;
    this.events = opts.events ?? new EventBus();
    this.#primaryEventListener = typeof opts.onEvent === 'function' ? opts.onEvent : (() => {});
    this.agentDirectory = opts.agentDirectory ?? new AgentDirectory({
      drivers: this.drivers,
      cardsDir: opts.cardsDir ?? null,
    });
    // 会话注册表：账号 epoch 与会话墓碑。落在会话根下，不进 config。
    this.conversations = opts.conversations ?? ConversationRegistry.under(this.sessionsRoot);
    // maxConcurrent 默认 1：同一成员同时只接一单。顺序执行时不会卡住（执行完即释放），
    // 但为将来的并行执行预留了硬上限。
    this.routePolicy = { maxConcurrent: 1, ...(opts.routePolicy ?? {}) };
    // 调度：默认串行（与旧行为一致）；parallel=true 才按成员池并发。
    this.schedulerLimits = {
      parallel: opts.scheduler?.parallel === true,
      cliMax: Math.max(1, Number(opts.scheduler?.cliMax) || 2),
      guiMax: Math.max(1, Number(opts.scheduler?.guiMax) || 1),
    };
    // 失败熔断：纯内存，进程重启即清空；不写 config、不做持久化禁用。
    // 冷却可配：routePolicy.circuitCooldownMs > 环境变量 AGENT_COLLAB_CIRCUIT_COOLDOWN_MS > 默认 30 分钟。
    this.circuit = opts.circuit ?? new CircuitBreaker({
      cooldownMs: this.routePolicy.circuitCooldownMs ?? opts.circuitCooldownMs,
    });
    mkdirSync(this.sessionsRoot, { recursive: true });
  }

  #primaryEventListener;

  /** 向后兼容的 onEvent 出口：读取返回统一发射函数，写入只替换主监听位、不冲掉 EventBus 订阅。 */
  get onEvent() {
    return (evt) => this.#emitEvent(evt);
  }

  set onEvent(fn) {
    this.#primaryEventListener = typeof fn === 'function' ? fn : (() => {});
  }

  #emitEvent(evt) {
    try { this.#primaryEventListener(evt); } catch { /* 保持与 EventBus 一致的隔离边界 */ }
    this.events.emit(evt);
  }

  /** 只读列出所有成员身份工牌（声明面，不含执行权限）。 */
  listAgentCards() {
    return this.agentDirectory.list();
  }

  /** 只读返回工牌与运行态（探活+熔断）的融合视图。 */
  describeAgents() {
    return this.agentDirectory.listWithRuntime({
      healthOf: (id) => this.#healthFor(id),
      circuitOf: (id) => this.circuit.describe(id),
    });
  }

  // ---------------------------------------------------------------- 会话注册表

  /** 列出账号下的会话；revoked 的以墓碑形式保留，不从列表消失。 */
  listConversations(accountKey) {
    return this.conversations.listConversations(accountKey);
  }

  /** 显式登记一个已选中的会话。真正打开它的动作由 driver 负责（M3）。 */
  registerConversation(input) {
    return this.conversations.registerConversation(input);
  }

  /** 显式账号切换：epoch + 1，旧会话全部标 revoked；不自动回切、不复位 epoch。 */
  switchAccount(accountKey, reason = 'manual-switch') {
    return this.conversations.switchAccount(accountKey, { reason });
  }

  // ---------------------------------------------------------------- 讨论

  /**
   * 跑讨论。mock 模式无需密钥，P1 默认走这条。
   * @param {object} opts {objective, templateId, members, maxRounds, workspace}
   */
  async discuss(opts) {
    const result = await runDiscussion({
      objective: opts.objective,
      templateId: opts.templateId,
      members: opts.members,
      maxRounds: opts.maxRounds,
      workspace: opts.workspace ?? this.sessionsRoot,
      pluginRoot: opts.pluginRoot,
    });
    this.onEvent({ type: 'discussion', ok: result.ok, rounds: result.rounds, sessionId: result.sessionId });
    return result;
  }

  // ---------------------------------------------------------------- 主流程

  /**
   * 完整跑一次协作。
   * @param {object} input
   * @param {string} input.objective
   * @param {string} [input.templateId]
   * @param {Array} [input.members]
   * @param {number} [input.maxRounds]
   * @param {Array} [input.tasks] 显式任务清单；不给则从讨论终稿解析
   * @param {string} [input.sessionLabel]
   * @param {{id: string, dir: string, startedAt: string}} [input.session] 预建会话（S1 工作台钩子：
   *   派单接口要先同步返回 sessionId，故允许外部用 createSessionDir 建好目录再传入；不给则内部自建）
   * @param {boolean} [input.approveIrreversible] 粗粒度放行全部不可逆动作（建议改用 resume 逐条批准）
   * @param {string|Function} [input.driverId] 指定成员：整张单共用一个成员编号；也可以是「任务 → 成员编号或 null」的函数，按任务分别指定
   * @param {{beforeAssign?: Function, afterTask?: Function}} [input.hooks] 可选挂钩，默认不执行任何操作：
   *   beforeAssign({task, driver, session}) 在成员接单之前调用，可以返回一个替换后的任务（例如指令前面带上进度摘要）；
   *   afterTask({task, result, session}) 在每条任务结束后调用，不等待
   */
  async run(input) {
    const started = Date.now();
    const session = input.session ?? this.#createSession(input.sessionLabel);
    const ledger = (entry) => this.#ledger(session, entry);

    writeFileSync(join(session.dir, 'meta.json'), JSON.stringify({
      sessionId: session.id,
      objective: input.objective,
      templateId: input.templateId ?? null,
      startedAt: session.startedAt,
      app: 'agent-collab',
      version: 2,
    }, null, 2), 'utf8');

    ledger({ step: 'session.created', dir: session.dir });
    this.onEvent({ type: 'session', dir: session.dir });

    // 1) 讨论
    let discussion = null;
    if (input.skipDiscussion !== true) {
      discussion = await this.discuss({
        objective: input.objective,
        templateId: input.templateId,
        members: input.members,
        maxRounds: input.maxRounds,
        // core 内部固定写 <workspace>/.workbuddy/debate/sessions/<id>，
        // 这里传会话根即可，避免出现 debate/.workbuddy/debate 的重复嵌套
        workspace: session.dir,
        pluginRoot: input.pluginRoot,
      });
      if (!discussion.ok) {
        ledger({ step: 'discussion.failed', error: discussion.error });
        await this.notifier.send({
          kind: 'failed',
          title: '讨论阶段失败',
          text: discussion.error ?? '未知错误',
          meta: { session: session.id },
        });
        return { ok: false, stage: 'discussion', error: discussion.error, session };
      }
      writeFileSync(join(session.dir, 'plan.md'), discussion.plan ?? '', 'utf8');
      writeFileSync(join(session.dir, 'transcript.json'),
        JSON.stringify(discussion.transcript ?? [], null, 2), 'utf8');
      ledger({ step: 'discussion.done', rounds: discussion.rounds, decision: discussion.decision?.category });
      this.onEvent({ type: 'discussion.done', rounds: discussion.rounds });
      // 讨论元信息也落盘：否则 resume 重写 summary 时轮次会变成「-」
      writeFileSync(join(session.dir, 'meta.json'), JSON.stringify({
        sessionId: session.id,
        objective: input.objective,
        templateId: input.templateId ?? null,
        startedAt: session.startedAt,
        app: 'agent-collab',
        version: 2,
        discussion: {
          rounds: discussion.rounds ?? null,
          decision: discussion.decision?.category ?? null,
        },
      }, null, 2), 'utf8');
    }

    // 2) 拆解任务
    const rawTasks = input.tasks?.length ? input.tasks : planToTasks(discussion?.plan ?? '');
    if (!rawTasks.length) {
      const msg = '没有可执行任务（讨论终稿未解析出任务，也未显式提供 tasks）';
      ledger({ step: 'tasks.empty' });
      await this.notifier.send({ kind: 'info', title: '无事可做', text: msg, meta: { session: session.id } });
      return { ok: true, stage: 'no-tasks', session, discussion, tasks: [] };
    }

    let tasks;
    try {
      tasks = rawTasks.map((t, i) => {
        // 先定 taskId 再拼产物路径，否则账本记的 id 与文件名对不上
        const taskId = t.taskId ?? `task-${i + 1}`;
        const withPath = t.outputPath
          ? { ...t, taskId }
          : { ...t, taskId, outputPath: join(session.dir, 'artifacts', `${taskId}.md`) };
        return this.#freezeTaskConversation(normalizeTask(withPath, { workspaceRoot: session.dir, strictAbsolute: true }));
      });
    } catch (error) {
      if (error instanceof ConversationError || error?.code?.startsWith?.('conversation_')) {
        ledger({ step: 'conversation.stale', code: error.code, error: error.message });
        this.onEvent({ type: 'conversation.stale', sessionId: session.id, code: error.code, error: error.message });
        return {
          ok: false,
          stage: 'conversation',
          error: error.message,
          errorCode: error.code ?? 'conversation_stale',
          session,
        };
      }
      throw error;
    }
    // 坏图（编号重复/依赖不存在/自依赖/成环）在落盘前就挡住，不留半截会话
    validateTaskGraph(tasks);
    writeFileSync(join(session.dir, 'tasks.json'), JSON.stringify(tasks, null, 2), 'utf8');
    ledger({ step: 'tasks.decomposed', count: tasks.length });

    // 3) 执行：按依赖就绪 + 成员池容量调度（默认串行，配置开了才并行）
    const preferOf = (task) => (typeof input.driverId === 'function' ? input.driverId(task) : input.driverId) ?? null;
    const results = await new TaskScheduler({
      tasks,
      limits: this.schedulerLimits,
      preview: (task, ctx = {}) => {
        const d = this.previewRoute(task, input.excludeKinds, preferOf(task), ctx.busyDriverIds ?? []);
        return { driverId: d.picked?.driver?.id ?? null, pool: poolOfDriver(d.picked?.driver) ?? 'cli' };
      },
      execute: (task, ctx) => this.#executeOne(task, session, ledger, {
        ...input,
        // 预览已经算过会派给谁：锁住它，避免并行时同一成员被两条任务同时挑中
        driverId: ctx.driverId ?? preferOf(task),
      }),
      onSkip: (task, reason, upstreamId) => {
        ledger({ step: 'task.skipped', taskId: task.taskId, upstreamId, reason });
        this.onEvent({ type: 'task.skipped', taskId: task.taskId, upstreamId, reason, sessionId: session.id });
        return {
          task, status: TASK_STATUS.SKIPPED, accepted: false,
          reason, skippedReason: reason, driverId: null,
        };
      },
      onWait: (task, waitingFor) => ({
        task, status: TASK_STATUS.PENDING, accepted: false,
        reason: `等上游批准：${waitingFor.join('、')}`, driverId: null,
      }),
      onSettled: (r) => this.#afterTask(r, session, ledger, input),
    }).run();

    // 4) 落结果 + 汇总
    writeFileSync(join(session.dir, 'results.json'),
      JSON.stringify(results.map(serializeResult), null, 2), 'utf8');
    const summaryPath = this.#writeSummary(session, {
      objective: input.objective,
      discussion,
      results,
    });

    const okCount = results.filter((r) => r.accepted).length;
    // 跳过（上游未通过）不算通过、也不算失败：不进分母，单独报数
    const skipped = results.filter((r) => r.status === TASK_STATUS.SKIPPED);
    const effectiveTotal = results.length - skipped.length;
    // 等批准的才算「待你批准」；「等上游批准」是依赖没满足，不是等人
    const pending = results.filter((r) => r.status === TASK_STATUS.PENDING && r.approvalId);
    const allOk = pending.length === 0 && okCount === effectiveTotal;
    const kind = pending.length ? 'approval' : (allOk ? 'done' : 'partial');
    await this.notifier.send({
      kind,
      title: pending.length
        ? `有 ${pending.length} 个任务待你批准`
        : `协作完成（${okCount}/${effectiveTotal} 通过验收${skipped.length ? `，跳过 ${skipped.length}` : ''}）`,
      text: buildNoticeText({ objective: input.objective, results, summaryPath, session, panelUrl: this.notifier.panelUrl }),
      meta: { session: session.id, okCount, total: effectiveTotal, pending: pending.length, skipped: skipped.length },
    });
    ledger({ step: 'summary.written', path: summaryPath, okCount, total: effectiveTotal, skipped: skipped.length });

    return {
      ok: allOk,
      stage: 'done',
      session,
      discussion,
      tasks,
      results,
      summaryPath,
      pendingApprovals: this.#approvalStore(session).pending(),
      elapsedMs: Date.now() - started,
    };
  }

  // ---------------------------------------------------------------- 批准与续跑

  /** 只读列出某个会话的批准记录。 */
  listApprovals(sessionDir) {
    if (!sessionDir) throw new Error('listApprovals 需要 sessionDir');
    const store = new ApprovalStore(sessionDir);
    const all = store.list();
    return {
      pending: all.filter((a) => a.status === APPROVAL_STATUS.PENDING),
      decided: all.filter((a) => a.status !== APPROVAL_STATUS.PENDING),
      all,
    };
  }

  /**
   * 按人工决定续跑：只执行被批准的任务，被拒绝的记入结果，其余保持原状。
   *
   * @param {object} input
   * @param {string} input.sessionDir
   * @param {Array<{taskId: string, decision: 'approve'|'reject', note?: string, decidedBy?: string}>} input.decisions
   * @param {number} [input.pollIntervalMs]
   * @param {string[]} [input.excludeKinds] 同 run：要排除的成员类型。不传表示不排除（保持原来的行为）
   * @param {string|Function} [input.driverId] 同 run：指定成员，可以是「任务 → 成员编号」的函数
   */
  async resume(input = {}) {
    const { sessionDir, decisions = [], pollIntervalMs } = input;
    if (!sessionDir) throw new Error('resume 需要 sessionDir');
    const tasksPath = join(sessionDir, 'tasks.json');
    if (!existsSync(tasksPath)) throw new Error(`会话缺少 tasks.json：${sessionDir}`);

    const session = { id: basename(sessionDir), dir: sessionDir, startedAt: new Date().toISOString() };
    const ledger = (entry) => this.#ledger(session, entry);
    const tasks = JSON.parse(readFileSync(tasksPath, 'utf8'));
    const store = this.#approvalStore(session);

    const meta = readJson(join(sessionDir, 'meta.json')) ?? {};
    ledger({ step: 'resume.start', decisions: decisions.length });

    // 1) 先落决定：指纹校验通过才写，避免「批的是 A、跑的是 B」
    for (const d of decisions) {
      const task = tasks.find((t) => t.taskId === d.taskId);
      if (!task) throw new ApprovalError(`会话里没有任务 ${d.taskId}`, 'not-found');
      const rec = store.decide(d.taskId, {
        decision: d.decision,
        note: d.note,
        decidedBy: d.decidedBy,
        task,
      });
      ledger({
        step: `approval.${rec.status}`,
        taskId: rec.taskId,
        by: rec.decidedBy,
        note: rec.note,
        fingerprint: rec.fingerprint,
      });
      this.onEvent({ type: 'approval.decided', taskId: rec.taskId, status: rec.status, sessionId: session.id });
    }

    // 2) 载入既有结果，只补跑「仍是 pending 且已有决定」的任务
    const prevPath = join(sessionDir, 'results.json');
    const prev = readJson(prevPath) ?? [];
    const byId = new Map(prev.map((r) => [r.taskId, r]));

    const approvedIds = new Set();
    for (const task of tasks) {
      const rec = store.get(task.taskId);
      const old = byId.get(task.taskId);
      if (!rec) continue;
      if (old && old.status !== TASK_STATUS.PENDING) continue; // 已经执行过，不重复跑

      if (rec.status === APPROVAL_STATUS.REJECTED) {
        byId.set(task.taskId, {
          taskId: task.taskId,
          title: task.title,
          status: TASK_STATUS.ABORTED,
          accepted: false,
          reason: `人工拒绝${rec.note ? `：${rec.note}` : ''}`,
          driverId: null,
          approvalId: rec.approvalId,
          decidedBy: rec.decidedBy,
          settledAt: new Date().toISOString(),
        });
        ledger({ step: 'task.rejected-by-human', taskId: task.taskId, by: rec.decidedBy });
        this.onEvent({ type: 'task.rejected', taskId: task.taskId, sessionId: session.id });
        continue;
      }
      if (rec.status === APPROVAL_STATUS.APPROVED) approvedIds.add(task.taskId);
    }

    // 3) 执行已批准的任务：仍按依赖就绪来，上游没通过就跳过而不是硬跑
    const statusOf = (id) => (byId.has(id) ? byId.get(id).status : 'waiting');
    const markSkipped = (task, reason, upstreamId) => {
      ledger({ step: 'task.skipped', taskId: task.taskId, upstreamId, reason });
      this.onEvent({ type: 'task.skipped', taskId: task.taskId, upstreamId, reason, sessionId: session.id });
      return {
        taskId: task.taskId, title: task.title,
        status: TASK_STATUS.SKIPPED, accepted: false,
        reason, skippedReason: reason, driverId: null,
      };
    };

    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const task of tasks) {
        const existing = byId.get(task.taskId);
        if (existing && existing.status !== TASK_STATUS.PENDING) continue; // 已有终态，不重复跑
        const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
        const depStatuses = deps.map(statusOf);
        if (depStatuses.some((s) => s === 'waiting')) continue; // 上游还没轮到
        const failed = deps.find((d, i) => isFailedStatus(depStatuses[i]));
        if (failed && task.onUpstreamFail !== 'continue') {
          byId.set(task.taskId, markSkipped(task, `上游 ${failed} 未通过`, failed));
          progressed = true;
          continue;
        }
        if (depStatuses.some((s) => s === 'pending')) continue; // 上游还在等批准
        if (!approvedIds.has(task.taskId)) continue;

        ledger({ step: 'task.approved-run', taskId: task.taskId });
        const r = await this.#executeOne(task, session, ledger, {
          approvedTaskIds: approvedIds,
          pollIntervalMs,
          hooks: input.hooks,
          // 续跑时沿用派单时的成员指定（含按任务的位置），否则批准后重跑的任务会换人
          excludeKinds: input.excludeKinds,
          driverId: input.driverId,
        });
        byId.set(task.taskId, serializeResult(r));
        this.#afterTask(r, session, ledger, input);
        progressed = true;
      }
    }

    // 4) 合并结果、重写汇总
    const results = tasks.map((task) => {
      const r = byId.get(task.taskId);
      if (r) return { ...r, task };
      const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
      const waiting = deps.filter((d) => statusOf(d) === 'pending');
      return {
        task, status: TASK_STATUS.PENDING, accepted: false, driverId: null,
        reason: waiting.length ? `等上游批准：${waiting.join('、')}` : '仍未批准',
      };
    });
    writeFileSync(prevPath, JSON.stringify(results.map(serializeResult), null, 2), 'utf8');

    const summaryPath = this.#writeSummary(session, {
      objective: meta.objective ?? '(未记录)',
      discussion: meta.discussion
        ? {
            rounds: meta.discussion.rounds,
            decision: meta.discussion.decision ? { category: meta.discussion.decision } : null,
            plan: readText(join(sessionDir, 'plan.md')),
          }
        : (meta.templateId ? { plan: readText(join(sessionDir, 'plan.md')) } : null),
      results,
    });

    const okCount = results.filter((r) => r.accepted).length;
    const skipped = results.filter((r) => r.status === TASK_STATUS.SKIPPED);
    const effectiveTotal = results.length - skipped.length;
    const stillPending = results.filter((r) => r.status === TASK_STATUS.PENDING && r.approvalId);
    const allOk = stillPending.length === 0 && okCount === effectiveTotal;
    await this.notifier.send({
      kind: stillPending.length ? 'approval' : (allOk ? 'done' : 'partial'),
      title: `续跑完成（${okCount}/${effectiveTotal} 通过验收${skipped.length ? `，跳过 ${skipped.length}` : ''}）`,
      text: buildNoticeText({ objective: meta.objective ?? '', results, summaryPath, session, panelUrl: this.notifier.panelUrl }),
      meta: { session: session.id, okCount, total: effectiveTotal, pending: stillPending.length, skipped: skipped.length },
    });
    ledger({ step: 'resume.done', okCount, total: effectiveTotal, pending: stillPending.length, skipped: skipped.length });

    return {
      ok: allOk,
      stage: 'resumed',
      session,
      tasks,
      results,
      summaryPath,
      pendingApprovals: store.pending(),
    };
  }

  // ---------------------------------------------------------------- 单个任务

  /**
   * 任务启动时冻结会话：校验 accountKey + epoch，未登记的会话按当前 epoch 登记。
   * 运行期不再读“当前会话指针”，也不按标题自动换会话。
   */
  #freezeTaskConversation(task) {
    if (!task.conversationRef) return task;
    return { ...task, conversationRef: this.conversations.freezeRef(task.conversationRef) };
  }

  async #executeOne(task, session, ledger, input = {}) {
    // 账号在讨论/排队期间被切换：任务已冻结的 epoch 失效，直接失败，不自动换新会话。
    if (task.conversationRef) {
      const check = this.conversations.validateRef(task.conversationRef);
      if (!check.ok) {
        ledger({ step: 'conversation.stale', taskId: task.taskId, code: check.code, reason: check.reason });
        this.onEvent({ type: 'conversation.stale', taskId: task.taskId, sessionId: session.id, code: check.code, reason: check.reason });
        return {
          task,
          status: TASK_STATUS.FAILED,
          accepted: false,
          reason: `会话已失效：${check.reason}`,
          errorCode: check.code,
          driverId: null,
        };
      }
    }

    // 权限闸门：不可逆动作必须人工批准
    const preApproved = input.approveIrreversible === true
      || (input.approvedTaskIds instanceof Set && input.approvedTaskIds.has(task.taskId));
    if (needsHumanApproval(task) && !preApproved) {
      const rec = this.#approvalStore(session).open({
        task,
        reason: `权限级别 ${task.permissionNeeded}，需人工批准`,
      });
      ledger({
        step: 'task.pending-approval',
        taskId: task.taskId,
        permission: task.permissionNeeded,
        approvalId: rec.approvalId,
        fingerprint: rec.fingerprint,
      });
      this.onEvent({ type: 'task.pending', taskId: task.taskId, approvalId: rec.approvalId, sessionId: session.id });
      return {
        task,
        status: TASK_STATUS.PENDING,
        accepted: false,
        reason: '不可逆动作待人工批准',
        approvalId: rec.approvalId,
      };
    }

    // 指定成员：整张单共用一个成员编号；也可以按任务给（参数是任务，返回成员编号或 null），
    // 这样任务可以单独写「由哪个位置做」。指定只影响排序，能力、探活、并发三道硬约束照常生效。
    const prefer = typeof input.driverId === 'function' ? input.driverId(task) : input.driverId;
    const decision = this.#route(task, input.excludeKinds, prefer);
    if (!decision.picked) {
      const detail = decision.rejected.map((r) => `${r.driverId}: ${r.reason}`).join('；');
      ledger({
        step: 'task.unroutable',
        taskId: task.taskId,
        required: task.requiredCapabilities,
        rejected: decision.rejected,
      });
      return {
        task,
        status: TASK_STATUS.REJECTED,
        accepted: false,
        reason: `无成员可接单（${detail || '没有可用成员'}）`,
        routing: { rejected: decision.rejected },
      };
    }

    const { driver } = decision.picked;
    ledger({
      step: 'task.assigned',
      taskId: task.taskId,
      driver: driver.id,
      capabilities: task.requiredCapabilities,
      healthOk: decision.picked.health?.ok ?? null,
      score: decision.picked.score,
      fit: decision.picked.fit,
      availability: decision.picked.availability,
      cost: decision.picked.cost,
      ranked: decision.ranked,
      rejected: decision.rejected,
    });
    this.onEvent({ type: 'task.assigned', taskId: task.taskId, driver: driver.id, score: decision.picked.score, sessionId: session.id });

    const routing = {
      driverId: driver.id,
      score: decision.picked.score,
      fit: decision.picked.fit,
      availability: decision.picked.availability,
      cost: decision.picked.cost,
      candidates: decision.ranked,
      rejected: decision.rejected,
    };

    this.#inFlight.set(driver.id, (this.#inFlight.get(driver.id) ?? 0) + 1);
    try {
      let handle;
      try {
        handle = await driver.assign(await this.#beforeAssign(task, driver, session, ledger, input));
      } catch (error) {
        ledger({ step: 'task.assign-failed', taskId: task.taskId, error: error.message });
        const reason = `派单失败：${error.message}`;
        this.#noteCircuit(driver, reason, session, task);
        return {
          task, status: TASK_STATUS.FAILED, accepted: false,
          reason, driverId: driver.id, routing,
        };
      }

      const poll = await waitForResult(driver, handle, {
        timeoutMs: task.deadlineMs,
        intervalMs: input.pollIntervalMs ?? 500,
        onTick: (r, elapsed) => this.onEvent({ type: 'task.tick', taskId: task.taskId, elapsed, status: r?.status, sessionId: session.id }),
      });

      const status = normalizeStatus(poll?.status);
      if (status !== 'done') {
        ledger({ step: 'task.failed', taskId: task.taskId, detail: poll?.message, timeout: Boolean(poll?.timeout), ...costFields(driver, poll) });
        this.onEvent({ type: 'task.failed', taskId: task.taskId, sessionId: session.id });
        const reason = poll?.message ?? '执行失败';
        this.#noteCircuit(driver, reason, session, task);
        return {
          task, status: TASK_STATUS.FAILED, accepted: false,
          reason, handle, driverId: driver.id, routing,
        };
      }

      // 成员在聊天里回的那段话（CLI 驱动给解析出的正文，UI 驱动给页面尾部）。
      // 只作展示，不参与验收：验收仍然只看产物。
      const reply = String(poll?.text ?? poll?.pageTail ?? '').trim().slice(0, 4000);

      // 机器验收：不信「已完成」，只认产物
      const check = verify(task);
      ledger({
        step: 'task.verified', taskId: task.taskId, ok: check.ok,
        verdict: check.verdict, checks: check.checks,
        ...costFields(driver, poll),
      });
      this.onEvent({ type: 'task.verified', taskId: task.taskId, ok: check.ok, sessionId: session.id });

      // 回报段缺失只记 warning，绝不参与验收判定（需求 A 的硬要求）。
      if (check.reportMissing) {
        ledger({
          step: 'artifact.report-format-missing', level: 'warning',
          taskId: task.taskId, path: task.outputPath,
          detail: '产物缺少「## 回报」一节（结论/遗留），不影响验收',
        });
      }

      // BLOCKED 优先于 done/rejected：成员自己说卡住了，就别把它当成做坏了。
      // 关键：这条路径**不碰熔断**——阻塞不是额度问题，罚它没有道理。
      if (check.blocked) {
        const reason = check.blockedReason ?? '成员声明阻塞';
        ledger({
          step: 'task.blocked', taskId: task.taskId, reason,
          acceptanceOk: check.ok, ...costFields(driver, poll),
        });
        this.onEvent({ type: 'task.blocked', taskId: task.taskId, reason, sessionId: session.id });
        return {
          task,
          status: TASK_STATUS.BLOCKED,
          accepted: false,
          reason,
          reply: reply || null,
          verification: check,
          handle,
          driverId: driver.id,
          routing,
          driverMeta: poll?.driverMeta ?? null,
          elapsedMs: poll?.elapsedMs ?? null,
          ...costFields(driver, poll),
        };
      }

      if (check.ok) this.circuit.noteSuccess(driver.id);
      else this.#noteCircuit(driver, check.verdict, session, task);

      return {
        task,
        status: check.ok ? TASK_STATUS.DONE : TASK_STATUS.REJECTED,
        accepted: check.ok,
        reason: check.ok ? '验收通过' : check.verdict,
        reply: reply || null,
        verification: check,
        handle,
        driverId: driver.id,
        routing,
        driverMeta: poll?.driverMeta ?? null,
        elapsedMs: poll?.elapsedMs ?? null,
        ...costFields(driver, poll),
      };
    } finally {
      const current = this.#inFlight.get(driver.id) ?? 1;
      this.#inFlight.set(driver.id, Math.max(0, current - 1));
    }
  }

  /**
   * 成员接单之前的挂钩（可选）。面板用它把进度摘要放到指令前面。
   * 挂钩出错时照原任务派单并留痕：摘要只是辅助信息，不能因为拿不到就不派活。
   * 返回的只用于下发给成员，验收、账本、结果里记的仍是原任务。
   */
  async #beforeAssign(task, driver, session, ledger, input) {
    const hook = input?.hooks?.beforeAssign;
    if (typeof hook !== 'function') return task;
    try {
      const out = await hook({ task, driver, session });
      return out && typeof out === 'object' ? out : task;
    } catch (error) {
      ledger({ step: 'task.context-failed', level: 'warning', taskId: task.taskId, error: error?.message ?? String(error) });
      return task;
    }
  }

  /** 每条任务结束后的挂钩（可选）。不等待，出错只留痕。 */
  #afterTask(result, session, ledger, input) {
    const hook = input?.hooks?.afterTask;
    if (typeof hook !== 'function') return;
    try {
      const out = hook({ task: result.task, result, session });
      // 挂钩可能返回一个以后会失败的 Promise：不等待，但必须接住，否则会成为未处理拒绝
      if (out && typeof out.then === 'function') {
        out.then(undefined, (error) => {
          ledger({ step: 'task.after-hook-failed', level: 'warning', taskId: result?.task?.taskId, error: error?.message ?? String(error) });
        });
      }
    } catch (error) {
      ledger({ step: 'task.after-hook-failed', level: 'warning', taskId: result?.task?.taskId, error: error?.message ?? String(error) });
    }
  }

  /**
   * 三因子路由：能力匹配 → 可用性 → 成本。
   * 硬约束（缺能力/能力不足/探活失败/并发满）先行淘汰，分数只在合格者之间排序。
   * 打分逻辑在 router.mjs，这里只负责把运行时状态喂进去并记负载。
   */
  #route(task, excludeKinds = [], preferDriverId = null) {
    const decision = rankCandidates({
      task,
      drivers: this.drivers,
      healthOf: (id) => this.#healthFor(id),
      loadOf: (id) => this.#load.get(id) ?? 0,
      inFlightOf: (id) => this.#inFlight.get(id) ?? 0,
      policy: this.routePolicy,
      excludeKinds,
      preferDriverId,
      circuitOf: (id) => this.circuit.stateOf(id),
    });
    if (decision.picked) {
      const id = decision.picked.driver.id;
      this.#load.set(id, (this.#load.get(id) ?? 0) + 1);
    }
    return decision;
  }

  /** 只做打分不派单，供 CLI/面板预览「这次会派给谁」。 */
  previewRoute(task, excludeKinds = [], preferDriverId = null, excludeDriverIds = []) {
    return rankCandidates({
      task,
      drivers: this.drivers,
      healthOf: (id) => this.#healthFor(id),
      loadOf: (id) => this.#load.get(id) ?? 0,
      inFlightOf: (id) => this.#inFlight.get(id) ?? 0,
      policy: this.routePolicy,
      excludeKinds,
      excludeDriverIds,
      preferDriverId,
      circuitOf: (id) => this.circuit.stateOf(id),
    });
  }

  /**
   * 运行时负载快照（V2 阶段 1 成员仓库只读用）：累计派单数 load 与当前在跑数 inFlight。
   * 不改路由逻辑，只把本来只在内部用的两张表暴露成副本。
   */
  runtimeStats() {
    return {
      load: Object.fromEntries(this.#load),
      inFlight: Object.fromEntries(this.#inFlight),
    };
  }

  /** 探活所有 driver，供调用方提前判断可用性。 */
  async probeDrivers() {
    const out = [];
    for (const driver of this.drivers) {
      // 熔断状态与探活分开报：探活 ok 只代表「连得上」，不代表「有额度能干活」。
      const circuit = this.circuit.describe(driver.id);
      const card = this.agentDirectory.get(driver.id);
      try {
        const h = await driver.health();
        this.#healthCache.set(driver.id, h);
        // creditProbe 是「额度能不能只读探到」的能力声明，不是探活结果：
        //   none          → 不看额度（模拟成员 / 本地进程）
        //   ui-menu-only  → 只有打开头像菜单才看得到，只读探测拿不到 → 面板必须显示「额度未核」
        out.push({ id: driver.id, kind: driver.kind, cost: driver.cost, creditProbe: driver.creditProbe ?? 'none', card, ...h, circuit });
      } catch (error) {
        const h = { ok: false, detail: error.message };
        this.#healthCache.set(driver.id, h);
        out.push({ id: driver.id, kind: driver.kind, cost: driver.cost, creditProbe: driver.creditProbe ?? 'none', card, ...h, circuit });
      }
    }
    return out;
  }

  /**
   * 失败信息命中额度模式才熔断，并留痕（账本 + SSE）。
   * 只改内存状态，不写 config、不做持久化禁用。
   */
  #noteCircuit(driver, reason, session, task) {
    let r;
    try { r = this.circuit.noteFailure(driver.id, reason); }
    catch { return; }   // 熔断判定绝不能反过来影响任务结果的返回
    if (!r?.tripped) return;
    try {
      this.#ledger(session, {
        step: 'driver.circuit-tripped',
        taskId: task?.taskId,
        driverId: driver.id,
        reason: r.state?.reason,
        expiresAt: r.state?.expiresAt,
        cooldownMs: r.state?.cooldownMs,
      });
      this.onEvent({
        type: 'driver.circuit-tripped',
        sessionId: session?.id,
        driverId: driver.id,
        reason: r.state?.reason,
        expiresAt: r.state?.expiresAt,
      });
    } catch { /* 留痕失败不影响熔断本身 */ }
  }

  #healthCache = new Map();

  /**
   * 给路由看的探活：在 driver.health() 的结果上补一条能力声明。
   * 为什么不在 driver.health() 里返回：那是「探活结果」，creditProbe 是「这个成员能不能被探出额度」的
   * 静态事实，混在一起会让缓存里存进与时间无关的东西，也会让 health() 的返回形状随实现漂移。
   */
  #healthFor(id) {
    const h = this.#healthCache.get(id);
    if (!h) return null;
    const d = this.drivers.find((x) => x.id === id);
    return { ...h, creditProbe: d?.creditProbe ?? 'none' };
  }
  /** 累计派单数，用于公平性（避免全压在同一个成员身上）。 */
  #load = new Map();
  /** 当前在执行数，用于并发上限。 */
  #inFlight = new Map();
  /** 每个会话一个 ApprovalStore，避免重复读盘。 */
  #approvalStores = new Map();

  // ---------------------------------------------------------------- 落盘

  #approvalStore(session) {
    if (!this.#approvalStores.has(session.dir)) {
      this.#approvalStores.set(session.dir, new ApprovalStore(session.dir));
    }
    return this.#approvalStores.get(session.dir);
  }

  #writeSummary(session, { objective, discussion, results }) {
    const summaryPath = join(session.dir, 'summary.md');
    const summary = renderSummary({ objective, discussion, results, session });
    writeFileSync(summaryPath, summary, 'utf8');
    return summaryPath;
  }

  #createSession(label) {
    return createSessionDir(this.sessionsRoot, label);
  }

  #ledger(session, entry) {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    appendFileSync(join(session.dir, 'ledger.jsonl'), line + '\n', 'utf8');
    // S1 钩子：账本追加即广播，面板 SSE 据此推 ledger.append（只加事件，不改记账逻辑）
    this.onEvent({ type: 'ledger.append', sessionId: session.id, entry: { at: new Date().toISOString(), ...entry } });
  }
}

/**
 * 建会话目录（纯增量导出：S1 派单接口需要在 controller.run 之前拿到 sessionId）。
 * 与原先 #createSession 完全同一套 id 规则与目录形状。
 */
export function createSessionDir(sessionsRoot, label, { create = true } = {}) {
  // 精确到毫秒：同一秒内连续派两单不能共用一个目录，否则第二单会写进第一单的
  // tasks.json / results.json，出现「接口返回同一个 sessionId」的假象。
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 17);
  const base = `${stamp}-${(label ?? 'collab').slice(0, 20)}`;
  let id = base;
  let n = 1;
  while (existsSync(join(sessionsRoot, id))) {
    id = `${base}-${n}`;
    n += 1;
  }
  const dir = join(sessionsRoot, id);
  if (create) mkdirSync(join(dir, 'artifacts'), { recursive: true });
  return { id, dir, startedAt: new Date().toISOString() };
}

// ------------------------------------------------------------------ 纯函数

/** 结果落盘时只保留可序列化且有复盘价值的字段。 */
export function serializeResult(r) {
  return {
    taskId: r.task?.taskId ?? r.taskId,
    title: r.task?.title ?? r.title,
    status: r.status,
    accepted: Boolean(r.accepted),
    reason: r.reason ?? null,
    errorCode: r.errorCode ?? null,
    skippedReason: typeof r.skippedReason === 'string' && r.skippedReason ? r.skippedReason : null,
    reply: typeof r.reply === 'string' && r.reply ? r.reply : null,
    driverId: r.driverId ?? r.handle?.driverId ?? null,
    // 会话绑定随任务冻结；运行期不重新解析“当前会话指针”。
    conversationRef: r.task?.conversationRef ?? r.conversationRef ?? null,
    approvalId: r.approvalId ?? null,
    routing: r.routing ? {
      driverId: r.routing.driverId,
      score: r.routing.score,
      fit: r.routing.fit,
      availability: r.routing.availability,
      cost: r.routing.cost,
      candidates: r.routing.candidates,
      rejected: r.routing.rejected,
    } : null,
    verification: r.verification ?? null,
    elapsedMs: r.elapsedMs ?? null,
    driverCost: r.driverCost ?? null,
    wallMs: r.wallMs ?? null,
    desktopMs: r.desktopMs ?? null,
  };
}

/**
 * 成本账本字段（proxy 口径：cost 是相对指数不是金额；desktopMs 只计 GUI 附着成员
 * 占用真人桌面的时长，mock/CLI 子进程不占桌面记 0）。成功与失败都记账——
 * 「a cheap run that fails is not a saving」。
 */
export function costFields(driver, poll) {
  const wallMs = poll?.elapsedMs ?? null;
  const gui = driver?.kind === 'doubao' || driver?.kind === 'workbuddy' || driver?.kind === 'qwenwork';
  return { driverCost: driver?.cost ?? null, wallMs, desktopMs: gui ? wallMs : 0 };
}

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function readText(path) {
  if (!existsSync(path)) return '';
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * 从讨论终稿解析任务清单。
 * 支持形如：
 *   - [ ] 生成方案要点
 *   TASK: 标题 | 指令
 * 解析不出返回空数组（由调用方决定退化策略）。
 */
export function planToTasks(plan) {
  if (!plan) return [];
  const tasks = [];
  const lines = String(plan).split(/\r?\n/);

  for (const line of lines) {
    const checkbox = line.match(/^\s*[-*]\s*\[\s*\]\s*(.+)$/);
    if (checkbox) {
      const title = checkbox[1].trim();
      if (title.length < 2) continue;
      tasks.push({
        taskId: `task-${tasks.length + 1}`,
        title,
        brief: title,
        requiredCapabilities: ['file-write'],
        permissionNeeded: 'write',
        acceptance: { minBytes: 80, mustContain: [] },
      });
      continue;
    }
    const tagged = line.match(/^\s*TASK\s*[:：]\s*(.+)$/i);
    if (tagged) {
      const [title, brief] = tagged[1].split('|').map((s) => s?.trim());
      tasks.push({
        taskId: `task-${tasks.length + 1}`,
        title: title || brief,
        brief: brief || title,
        requiredCapabilities: ['file-write'],
        permissionNeeded: 'write',
        acceptance: { minBytes: 80 },
      });
    }
  }
  return tasks;
}

function renderSummary({ objective, discussion, results, session }) {
  const lines = [
    `# 协作总结`,
    '',
    `- 目标：${objective}`,
    `- 会话：${session.id}`,
    `- 时间：${new Date().toISOString()}`,
    discussion ? `- 讨论轮次：${discussion.rounds ?? '-'}，终止：${discussion.decision?.category ?? '-'}` : '- 讨论：跳过',
    '',
    '## 任务与验收',
    '',
    '| # | 任务 | 执行成员 | 路由分 | 状态 | 验收 |',
    '|---|---|---|---|---|---|',
  ];
  results.forEach((r, i) => {
    const member = r.driverId ?? r.handle?.driverId ?? '-';
    const score = r.routing?.score != null ? r.routing.score.toFixed(2) : '-';
    const accepted = r.accepted ? '通过' : (r.reason ?? '未通过');
    lines.push(`| ${i + 1} | ${r.task.title} | ${member} | ${score} | ${r.status} | ${accepted} |`);
  });

  const pending = results.filter((r) => r.status === TASK_STATUS.PENDING && r.approvalId);
  if (pending.length) {
    lines.push('', '## 待人工批准', '',
      '以下任务涉及不可逆动作，未批准前不会执行：', '');
    for (const p of pending) {
      lines.push(`- \`${p.task.taskId}\` ${p.task.title}（权限：${p.task.permissionNeeded}）`);
    }
    lines.push('',
      '批准：`node src/cli.mjs approve <会话目录> <taskId>`',
      '拒绝：`node src/cli.mjs reject <会话目录> <taskId>`');
  }

  const skipped = results.filter((r) => r.status === TASK_STATUS.SKIPPED);
  if (skipped.length) {
    lines.push('', '## 跳过（上游未通过）', '',
      '这些任务没有执行，也不算失败：', '');
    for (const s of skipped) {
      lines.push(`- \`${s.task.taskId}\` ${s.task.title} — ${s.skippedReason ?? s.reason ?? '上游未通过'}`);
    }
  }

  const blocked = results.filter((r) => r.status === TASK_STATUS.BLOCKED);
  if (blocked.length) {
    lines.push('', '## 阻塞（成员自述卡住，非失败）', '',
      '这些任务的成员主动声明了 BLOCKED，需要人工看一眼原因，不是把活做坏了：', '');
    for (const b of blocked) {
      lines.push(`- \`${b.task.taskId}\` ${b.task.title} — ${b.reason ?? '未写原因'}`);
    }
  }

  lines.push('', '## 产物', '');
  for (const r of results) {
    const note = r.accepted ? ''
      : (r.status === TASK_STATUS.SKIPPED ? '（跳过，未执行）'
        : r.status === TASK_STATUS.BLOCKED ? '（阻塞）' : '（未通过验收）');
    lines.push(`- \`${r.task.outputPath}\`${note}`);
  }

  if (discussion?.plan) {
    lines.push('', '## 讨论终稿', '', discussion.plan);
  }
  return lines.join('\n');
}

function buildNoticeText({ objective, results, summaryPath, session, panelUrl }) {
  const ok = results.filter((r) => r.accepted).length;
  const skipped = results.filter((r) => r.status === TASK_STATUS.SKIPPED);
  const total = results.length - skipped.length;
  const pending = results.filter((r) => r.status === TASK_STATUS.PENDING && r.approvalId);
  const lines = [`目标：${objective}`, `验收通过：${ok}/${total}${skipped.length ? `，跳过 ${skipped.length}` : ''}`];
  if (pending.length) {
    lines.push(`待批准（${pending.length}）：${pending.map((p) => p.task.title).join('、')}`);
    // 有面板就给能点的入口，没有才退化成命令行 —— 通知的第一用途是让人立刻动手
    if (panelUrl) {
      const link = session?.id ? `${panelUrl.replace(/\/+$/, '')}/#session=${session.id}` : panelUrl;
      lines.push(`批准入口：${link}`);
    } else if (session) {
      lines.push(`批准入口：${session.dir}（cli approve / reject）`);
    }
  }
  const failed = results.filter((r) => !r.accepted
    && r.status !== TASK_STATUS.PENDING && r.status !== TASK_STATUS.SKIPPED);
  if (failed.length) lines.push(`未通过：${failed.map((f) => `${f.task.title}（${f.reason}）`).join('、')}`);
  if (skipped.length) lines.push(`跳过：${skipped.map((s) => s.task.title).join('、')}`);
  lines.push(`总结：${summaryPath}`);
  return lines.join('\n');
}
