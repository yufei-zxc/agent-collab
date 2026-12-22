/**
 * 执行通过后自动派审查单。
 *
 * 做法（方案第 1 节第 6 条，审查意见 P7 的处理）：执行会话收尾、桌面锁释放之后，
 * 由面板另发一张审查单（新会话）。不在任务事件里直接派：那时桌面锁还没释放，会被 409 挡住。
 *
 * 派的前提，缺一不派：
 *  - 派单时带了审查约定（选了方案，方案的审查位置有成员，调用方没有关掉自动审查）；
 *  - 执行会话全部验收通过，没有待批准的任务；
 *  - 这个执行会话还没有派过审查单；
 *  - 审查位的成员现在能接单（路由预览选中的就是它，避免执行者给自己审查）。
 *
 * 桌面被别的会话占用时派单返回 409，按 RETRY_DELAYS_MS 的间隔重试；
 * 重试用完仍被占用就放弃，原因写进执行会话的动态。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractConclusion, formatChange } from './activity.mjs';

/** 审查报告必须有的三节。派审查单时写进指令，也作为机器验收的依据。 */
export const REVIEW_SECTIONS = ['## 结论', '## 问题', '## 复核方式'];
/** 桌面被占用时的重试间隔（毫秒）。第一个 0 表示先立刻试一次。 */
export const RETRY_DELAYS_MS = [0, 5000, 20000, 60000];
/** 审查指令里最多列多少个改动文件，超出的折叠成「等 N 个文件」。 */
const MAX_LIST = 40;

/**
 * 拼出审查单的派单请求。只用机器采集到的信息（任务清单、验收结果、改动记录），不替成员补写结论。
 *
 * @param {object} p
 * @param {string} p.execSessionId 执行会话号
 * @param {string} p.objective 执行会话的目标
 * @param {Array} [p.tasks] 执行会话的任务清单
 * @param {Array} [p.results] 执行会话的验收结果
 * @param {Array} [p.activity] 执行会话的动态记录
 * @param {{driverId: string, duty?: string, forbid?: string, handoff?: string[]}} p.autoReview 派单时记下的审查约定
 */
export function buildReviewBody({ execSessionId, objective, tasks = [], results = [], activity = [], autoReview }) {
  const resultOf = new Map(results.map((r) => [r.taskId, r]));
  const changeOf = new Map(activity.filter((r) => r.kind === 'change').map((r) => [r.taskId, r]));
  // 审查和执行盯同一个目录：审查方如果动了文件，任务动态同样会记下来
  const scope = tasks.find((t) => t.workspace) ?? null;
  const deliver = [];
  let commit = null;
  for (const t of tasks) {
    const r = resultOf.get(t.taskId) ?? {};
    const c = changeOf.get(t.taskId) ?? null;
    const state = r.accepted ? '验收通过'
      : (r.status === 'pending' ? '待批准' : (r.status ? `没有通过（${r.status}）` : '没有执行'));
    deliver.push(`- ${t.taskId} ${t.title}（${r.driverId ?? '没有派给成员'}，${state}）`);
    // 结论只认报告里成员自己写的「结论」那一行。动态记录的说明在报告没有结论时存的是验收原因，不能当成结论转述
    const conclusion = t.outputPath && existsSync(t.outputPath) ? extractConclusion(readFileSync(t.outputPath, 'utf8')) : '';
    if (conclusion) deliver.push(`  结论：${conclusion}`);
    if (c?.collectError) deliver.push(`  改动：采集失败：${c.collectError}`);
    else if (c?.files?.length) {
      deliver.push(`  改动：${c.files.slice(0, MAX_LIST).map(formatChange).join('、')}${c.files.length > MAX_LIST ? ` 等 ${c.files.length} 个文件` : ''}`);
    }
    if (c?.outOfScope?.length) deliver.push(`  范围外的改动：${c.outOfScope.slice(0, MAX_LIST).join('、')}`);
    if (c?.commit?.after) commit = c.commit.after;
    if (t.outputPath) deliver.push(`  报告：${t.outputPath}`);
  }
  const handoff = (autoReview?.handoff ?? []).map((s, i) => `${i + 1}. ${s}`).join('\n');

  const brief = [
    '你是本次任务的审查方。只读不改：不要修改任何项目文件，只产出一份审查报告。',
    autoReview?.forbid ? `你的禁止事项：${autoReview.forbid}` : '',
    autoReview?.duty ? `你的职责：${autoReview.duty}` : '',
    '\n【审查对象】',
    `执行会话：${execSessionId}`,
    `目标：${objective}`,
    scope
      ? `改动目录：${scope.workspace}${scope.allowedPaths?.length ? `（允许改动：${scope.allowedPaths.join('、')}）` : ''}`
      : '改动目录：执行时没有填写，请以各任务报告里给出的路径为准',
    commit
      ? `执行结束时的提交号：${commit}。先看 git status 和 git diff；没有未提交的改动，就对比这个提交号之前的变化。`
      : '',
    '\n【执行方交付】',
    ...deliver,
    '\n请逐条打开报告核对：报告里应有 diff 原文、测试命令和原始输出、没验证的部分。上面列出的改动是面板自动采集的，和报告对不上时以实际文件为准，并写进问题。',
    handoff ? `\n【审查方回复必须包含】\n${handoff}` : '',
    '\n【请回答】',
    '1. 结论：可合 / 需修改 / 打回，三选一，并用一句话说明理由。',
    '2. 每条问题：位置 + 证据 + 最小改法。没有问题就写「无」。',
    '3. 复核方式：别人怎样自己验证你的主要意见。',
    '\n【回复格式】报告必须包含下面三节，标题文字原样保留：',
    ...REVIEW_SECTIONS,
  ].filter(Boolean).join('\n');

  return {
    objective: `审查：${objective}`,
    sessionLabel: 'review',
    skipDiscussion: true,
    // 审查不能交给模拟成员
    excludeMocks: true,
    driverId: autoReview.driverId,
    tasks: [{
      taskId: 'review',
      title: `审查：${String(objective).slice(0, 40)}`,
      brief,
      requiredCapabilities: [],
      // 审查方只读不改。权限级别只用于「要不要人工批准」，不会限制成员能做什么，这里如实写成只读
      permissionNeeded: 'read',
      ...(scope ? { workspace: scope.workspace, allowedPaths: scope.allowedPaths ?? [] } : {}),
      outputPath: 'review.md',
      acceptance: { minBytes: 200, mustContain: REVIEW_SECTIONS.slice() },
      deadlineMs: 20 * 60 * 1000,
      meta: { kind: 'review', ofSession: execSessionId },
    }],
  };
}

// 定时器不阻止进程退出：面板常驻不受影响；命令行调用时不会因为等待重试而多挂一分钟
const sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

export class AutoReviewer {
  /**
   * @param {object} deps
   * @param {(body: object) => ({status: number, payload: object})|Promise<object>} deps.dispatch 派单函数，返回同 workbench.dispatch
   * @param {(task: object, driverId: string) => string|null} deps.pickPreview 路由预览：这条任务现在会派给谁
   * @param {(sessionId: string) => object|null} deps.readSession 读执行会话：{dir, objective, tasks, results, activity, autoReview}
   * @param {(dir: string, record: object) => void} deps.note 往执行会话的动态里追加一条记录
   * @param {(entry: object) => void} [deps.log]
   * @param {(ms: number) => Promise<void>} [deps.delay] 等待函数，测试时替换
   */
  constructor({ dispatch, pickPreview, readSession, note, log = () => {}, delay = sleep }) {
    this.dispatch = dispatch;
    this.pickPreview = pickPreview;
    this.readSession = readSession;
    this.note = note;
    this.log = log;
    this.delay = delay;
  }

  /**
   * 执行会话收尾后调用。不抛错：出错只记日志，返回 null。
   * 返回的 promise 在重试结束后才完成，调用方不必等待。
   *
   * @param {string} sessionId 执行会话号
   * @param {{ok: boolean, error?: string, pendingApprovals?: number}} opts 收尾结果
   * @param {{tracker?: {idle(): Promise<void>}, waitLimitMs?: number}} [extra]
   *   tracker 是这一单的任务动态采集器：先等它把排队的改动快照做完，再读改动记录；最多等 waitLimitMs
   */
  onSettled(sessionId, opts = {}, { tracker = null, waitLimitMs = 15000 } = {}) {
    return this.#handle(String(sessionId), opts, { tracker, waitLimitMs }).catch((error) => {
      this.log({ at: new Date().toISOString(), action: 'auto-review-failed', sessionId, error: error?.message ?? String(error) });
      return null;
    });
  }

  async #handle(sessionId, opts, { tracker, waitLimitMs }) {
    // 改动记录是任务结束后在后台补的：先等它写完，审查单里才有完整的文件清单
    if (tracker?.idle) await Promise.race([tracker.idle(), this.delay(waitLimitMs)]);
    const info = this.readSession(sessionId);
    const config = info?.autoReview;
    // 这一单没有要求自动审查，或者已经派过：什么都不做，也不留记录
    if (!info || !config?.driverId) return null;
    if (config.state === 'dispatched') return null;

    // 先看待批准的数量：有任务等人批准时，收尾结果同样是「没全部通过」，这样说得更准确
    if (opts.pendingApprovals > 0) {
      this.#skip(info, `还有 ${opts.pendingApprovals} 条任务待批准`);
      return null;
    }
    if (!opts.ok) {
      this.#skip(info, `执行没有全部通过${opts.error ? `：${String(opts.error).slice(0, 200)}` : ''}`);
      return null;
    }

    const body = buildReviewBody({
      execSessionId: sessionId,
      objective: info.objective || sessionId,
      tasks: info.tasks ?? [],
      results: info.results ?? [],
      activity: info.activity ?? [],
      autoReview: config,
    });
    const task = body.tasks[0];

    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt++) {
      const wait = RETRY_DELAYS_MS[attempt];
      if (wait > 0) await this.delay(wait);
      // 审查位的成员接不了单时不换人派：换人就可能变成执行者审查自己
      const picked = this.pickPreview(task, config.driverId);
      if (picked !== config.driverId) {
        this.#skip(info, `审查位成员 ${config.driverId} 现在接不了单（会派给 ${picked ?? '没有可选的成员'}），没有自动派审查单`);
        return null;
      }
      const r = await this.dispatch(body);
      if (r.status === 200) {
        this.#save(info.dir, { state: 'dispatched', reviewSessionId: r.payload?.sessionId ?? null, dispatchedAt: new Date().toISOString() });
        this.#note(info.dir, `执行全部通过，已自动派审查单：会话 ${r.payload?.sessionId ?? '?'}（审查成员 ${config.driverId}）`);
        this.log({ at: new Date().toISOString(), action: 'auto-review-dispatched', sessionId, reviewSessionId: r.payload?.sessionId ?? null });
        return r.payload;
      }
      // 409 表示桌面被占用：稍后再试。其他错误重试也没有意义
      if (r.status !== 409) {
        this.#save(info.dir, { state: 'failed', error: String(r.payload?.error ?? r.status).slice(0, 300), failedAt: new Date().toISOString() });
        this.#note(info.dir, `自动派审查单没有成功：${String(r.payload?.error ?? r.status).slice(0, 200)}`);
        return null;
      }
    }
    const why = `桌面一直被占用，重试 ${RETRY_DELAYS_MS.length} 次后放弃`;
    this.#save(info.dir, { state: 'failed', error: why, failedAt: new Date().toISOString() });
    this.#note(info.dir, `自动派审查单没有成功：${why}`);
    return null;
  }

  /** 没有派审查单的原因写进会话目录和动态，之后批准续跑再通过时还会再试。 */
  #skip(info, why) {
    this.#save(info.dir, { state: 'skipped', reason: why, skippedAt: new Date().toISOString() });
    this.#note(info.dir, `没有自动派审查单：${why}`);
  }

  #save(dir, patch) {
    const file = join(dir, 'auto-review.json');
    let prev = {};
    try { prev = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 文件不存在或已损坏时从空白开始 */ }
    writeFileSync(file, JSON.stringify({ ...prev, ...patch }, null, 2), 'utf8');
  }

  #note(dir, summary) {
    try {
      this.note(dir, { kind: 'note', taskId: null, actor: '面板', summary });
    } catch (error) {
      this.log({ at: new Date().toISOString(), action: 'auto-review-note-failed', dir, error: error?.message ?? String(error) });
    }
  }
}
