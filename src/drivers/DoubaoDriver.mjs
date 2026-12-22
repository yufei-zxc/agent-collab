/**
 * DoubaoDriver —— 通过 CDP 驱动豆包「工作 + 本地电脑」模式执行任务。
 *
 * P0 实测结论（2026-12-04）：任务创建、环境选择、权限配置、结果回读的 UI 全在 web 层，
 * CDP 可全程触达；执行引擎在 native（agent_infra），对 driver 透明。
 *
 * 复用的三条实测要点：
 *  1. 输入框是 TipTap ProseMirror，必须 Input.insertText，直接改 innerText 无效；
 *  2. 发送按钮是 button[aria-label="发送"]，不能用位置启发式（会误点模型选择器）；
 *  3. 完成判定 = 产物文件落盘 + 页面不在「正在工作中」。
 *
 * 所有选择器来自 selectors.json，UI 改版只改配置。
 */
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MemberBase, sleep } from './MemberDriver.mjs';
import { REPORT_PROMPT_LINES } from './driverUtils.mjs';
import { CdpSession, CdpError, listTargets, pickTarget } from './cdp.mjs';
import { embeddedAsset } from '../assets.mjs';

const SELECTORS_PATH = fileURLToPath(new URL('./doubao-selectors.json', import.meta.url));

export class DoubaoDriver extends MemberBase {
  /**
   * @param {object} [spec]
   * @param {string} [spec.id]
   * @param {string} [spec.selectorsPath]
   * @param {boolean} [spec.autoGrantPermission] 是否允许自动点「本地电脑/全部允许」
   * @param {Function} [spec.connect] 离线测试注入：(sel) => { session, sel, target }，与 WorkBuddyDriver 同形
   */
  constructor(spec = {}) {
    super({
      id: spec.id ?? 'doubao',
      kind: 'doubao',
      capabilities: spec.capabilities ?? ['file-write', 'local-exec', 'gui-control'],
      permissionLevel: spec.permissionLevel ?? 'write',
      cost: spec.cost,
    });
    this.selectorsPath = spec.selectorsPath ?? SELECTORS_PATH;
    this.autoGrantPermission = spec.autoGrantPermission !== false;
    this._connectOverride = typeof spec.connect === 'function' ? spec.connect : null;
    this.sel = null;
    this._selLoaded = null;
  }

  async #loadSelectors() {
    if (this.sel) return this.sel;
    if (!this._selLoaded) {
      this._selLoaded = readFile(this.selectorsPath, 'utf8')
        .catch(() => {
          const emb = embeddedAsset('doubao-selectors.json');
          if (emb == null) throw new CdpError(`选择器文件不存在：${this.selectorsPath}`);
          return emb;
        })
        .then((raw) => {
          this.sel = JSON.parse(raw);
          return this.sel;
        });
    }
    return this._selLoaded;
  }

  /** 连接目标页面（每次调用独立会话，避免长连接悬挂）。 */
  async #connect() {
    const sel = await this.#loadSelectors();
    if (this._connectOverride) return this._connectOverride(sel);
    const targets = await listTargets(sel.endpoint);
    const target = pickTarget(targets, sel.target);
    if (!target) {
      throw new CdpError(
        `未找到豆包聊天页 target（期望 url 含 ${sel.target.urlIncludes.join(' / ')}）。` +
        `当前 targets：${targets.map((t) => `${t.type}:${(t.url || '').slice(0, 50)}`).join(' | ') || '空'}`,
      );
    }
    const session = await CdpSession.connect(target.webSocketDebuggerUrl);
    await session.send('Page.enable');
    return { session, sel, target };
  }

  async health() {
    try {
      const { session, sel, target } = await this.#connect();
      try {
        const hasInput = await session.evaluate(
          `Boolean(document.querySelector(${JSON.stringify(sel.chat.inputSelector)}))`,
        );
        const url = await session.url();
        if (!hasInput) {
          return { ok: false, detail: '页面已连接但未找到输入框（可能不在工作模式）', meta: { url } };
        }
        const env = await session.probe(sel.chat.envButton);
        const perm = await session.probe(sel.chat.permissionButton);
        const envSelected = Boolean(env?.selected);
        return {
          ok: true,
          detail: `豆包可驱动（${envSelected ? '本地电脑已就绪' : '执行环境未确认'}）`,
          meta: {
            url,
            envFound: Boolean(env?.found),
            envSelected,
            permissionFound: Boolean(perm?.found),
            permissionText: perm?.text ?? null,
            permissionAll: /全部允许/.test(perm?.text ?? ''),
          },
        };
      } finally {
        session.close();
      }
    } catch (error) {
      return { ok: false, detail: error.message, meta: { kind: error.name } };
    }
  }

  /**
   * 列出可绑定的对话。
   *
   * 侧栏读得到：每行是 `[data-testid=conversation-list-v2-item][data-conversation-id]`，
   * 标题就是行内文字（「工作台豆包」这种）。之前只报 URL 上的当前对话，面板里就只能看到 id。
   * 当前对话万一没在侧栏渲染出来，也用 URL 补一条，保证刚开的能绑。
   */
  async listConversations() {
    try {
      const { session } = await this.#connect();
      try {
        const url = await session.url().catch(() => '');
        const curId = /\/chat\/([A-Za-z0-9_-]{4,})/.exec(String(url))?.[1] ?? '';
        const rows = await session.evaluate(`(() => {
          const out = [];
          for (const el of document.querySelectorAll('[data-testid="conversation-list-v2-item"][data-conversation-id]')) {
            const id = el.getAttribute('data-conversation-id');
            if (!id) continue;
            const title = (el.innerText || '').replace(/\\s+/g, ' ').trim();
            out.push({ conversationId: id, title: title.slice(0, 200) });
          }
          return out;
        })()`).catch(() => []);
        const seen = new Set();
        const conversations = [];
        for (const row of Array.isArray(rows) ? rows : []) {
          const id = String(row?.conversationId ?? '').trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          conversations.push({
            conversationId: id,
            title: String(row?.title ?? '').trim() || `对话（${id}）`,
            time: null,
            driverId: this.id,
          });
        }
        if (curId && !seen.has(curId)) {
          conversations.unshift({ conversationId: curId, title: `当前对话（${curId}）`, time: null, driverId: this.id });
        }
        return {
          ok: true,
          driverId: this.id,
          accountKey: this.id,
          accountName: null,
          conversations,
          note: conversations.length ? null : '侧栏里没读到对话：可能还没加载完，等一会儿再刷新',
        };
      } finally {
        session.close();
      }
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  /**
   * 等输入框渲染出来。SPA 导航后 .ProseMirror 要过一会儿才挂载，
   * 一次性检查会把「还在渲染」误判成「没有输入框」（2026-12-14 快聊真机复测实测）。
   * 轮询到超时为止；找到立即返回。
   */
  async #waitForInput(session, sel, timeoutMs) {
    const wait = timeoutMs ?? sel.timing?.inputWaitMs ?? 10_000;
    const interval = sel.timing?.inputPollMs ?? 500;
    const deadline = Date.now() + wait;
    for (;;) {
      const found = await session.evaluate(
        `Boolean(document.querySelector(${JSON.stringify(sel.chat.inputSelector)}))`,
      ).catch(() => false);
      if (found) return true;
      if (Date.now() >= deadline) return false;
      await sleep(interval);
    }
  }

  /**
   * 打开指定对话（会话绑定）。
   *
   * 豆包按 URL 分对话（chrome://doubao-chat/chat/<id>），绑定就是导航过去。
   * 已经在目标对话里就跳过，避免无谓重载把正在跑的对话打断。
   */
  async #openConversation(session, sel, ref) {
    const id = String(ref.conversationId ?? '').trim();
    if (!id) return { ok: false, reason: 'conversationRef 里没有 conversationId' };
    const cur = await session.url().catch(() => '');
    if (cur.includes(id)) return { ok: true, url: cur, already: true };
    const base = /^(.*\/chat\/)/.exec(cur)?.[1];
    if (!base) return { ok: false, reason: `当前页面不像豆包对话页，推不出对话前缀：${String(cur).slice(0, 80)}` };
    const target = base + encodeURIComponent(id);
    let finalUrl = '';
    try {
      finalUrl = await session.navigate(target);
    } catch (error) {
      return { ok: false, reason: `导航失败：${error.message}` };
    }
    if (!String(finalUrl).includes(id)) {
      return { ok: false, reason: `导航后不在目标对话（现在 ${String(finalUrl).slice(0, 80)}）` };
    }
    const hasInput = await this.#waitForInput(session, sel);
    return { ok: hasInput, url: finalUrl, hasInput, reason: hasInput ? null : '对话已打开但找不到输入框' };
  }

  async assign(task) {
    const sel = await this.#loadSelectors();
    const timing = sel.timing;
    const steps = [];
    const { session } = await this.#connect();

    try {
      // 0. 会话绑定：绑了对话就先切过去。绑定的会话里没有输入框时不许点「新工作任务」——
      //    那等于把绑定作废、又开一个新对话，正是绑定要解决的问题。
      if (task.conversationRef) {
        const opened = await this.#openConversation(session, sel, task.conversationRef);
        steps.push({ step: 'open-conversation', ...opened });
        if (!opened.ok) throw new CdpError(`绑定会话打不开：${opened.reason}`);
      }

      // 1. 确保在工作模式（找不到输入框时尝试点「新工作任务」）
      let hasInput = await session.evaluate(
        `Boolean(document.querySelector(${JSON.stringify(sel.chat.inputSelector)}))`,
      );
      if (!hasInput && !task.conversationRef) {
        const clicked = await session.clickByLabel(sel.chat.newTaskButton, { exact: false });
        steps.push({ step: 'open-work-mode', ok: clicked.ok, reason: clicked.reason });
        await sleep(timing.afterClickMs);
        hasInput = await session.evaluate(
          `Boolean(document.querySelector(${JSON.stringify(sel.chat.inputSelector)}))`,
        );
      }
      if (!hasInput) {
        throw new CdpError(task.conversationRef
          ? `绑定的会话里没有输入框，不能派单：${task.conversationRef.conversationId ?? ''}`
          : '无法进入工作模式：点「新工作任务」后仍未出现输入框');
      }
      steps.push({ step: 'input-ready', ok: true });

      // 2. 执行环境与权限
      //    「本地电脑」是环境切换按钮（data-testid=chat_input_action_mode，选中态靠 class 高亮）；
      //    「全部允许」是权限下拉触发器（菜单），盲目点击会弹菜单挡住输入框，因此只校验不自作主张切换。
      const env = await session.probe(sel.chat.envButton);
      if (!env?.found) {
        steps.push({ step: 'env-local', ok: false, note: '未找到「本地电脑」按钮' });
      } else if (env.selected) {
        steps.push({ step: 'env-local', ok: true, note: '已处于本地电脑' });
      } else if (!this.autoGrantPermission) {
        steps.push({ step: 'env-local', ok: false, note: '未选中本地电脑，且配置禁止自动切换' });
      } else {
        const clicked = await session.clickByLabel(sel.chat.envButton);
        await sleep(timing.afterClickMs);
        const after = await session.probe(sel.chat.envButton);
        const switched = Boolean(after?.selected);
        steps.push({
          step: 'env-local', ok: switched, clicked: clicked.ok,
          note: switched ? '已切到本地电脑' : '点击后仍未选中（可能是下拉菜单，需人工选择）',
        });
        if (!switched) {
          // 若因此弹出了菜单，按 Esc 收起，避免遮挡输入框导致后续写入失败
          await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
          await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
          await sleep(300);
        }
        if (!switched && env.selected !== true) {
          // 环境不确定时不硬发任务：宁可失败，也不要让任务跑到云端去
          throw new CdpError(`无法确认处于「本地电脑」执行环境（按钮状态未知），已中止派单`);
        }
      }

      const perm = await session.probe(sel.chat.permissionButton);
      const permText = perm?.text ?? '';
      steps.push({
        step: 'permission-check',
        ok: Boolean(perm?.found),
        permission: permText,
        note: /全部允许/.test(permText)
          ? '权限为「全部允许」'
          : `当前权限为「${permText || '未知'}」，未自动切换（该项是下拉菜单，需人工确认）`,
      });

      // 3. 组装指令：把产物路径与验收要求明确写进 prompt，减少歧义
      const prompt = buildPrompt(task);
      await session.insertTextInto(sel.chat.inputSelector, prompt);
      await sleep(timing.afterInsertMs);
      const filled = await session.evaluate(
        `(document.querySelector(${JSON.stringify(sel.chat.inputSelector)})?.innerText || '').trim()`,
      );
      if (!filled || filled.length < 10) {
        throw new CdpError('输入框写入失败（内容为空或过短）');
      }
      steps.push({ step: 'fill-prompt', ok: true, chars: filled.length });

      // 4. 发送
      const sent = await session.clickByLabel(sel.chat.sendButton, { exact: true });
      if (!sent.ok) throw new CdpError(`点击发送失败：${sent.reason}`);
      await sleep(timing.afterSendMs);

      const after = await session.evaluate(`(() => ({
        url: location.href,
        inputText: (document.querySelector(${JSON.stringify(sel.chat.inputSelector)})?.innerText || '').trim(),
        text: (document.body.innerText || '').slice(-1200),
      }))()`);

      const inputCleared = after.inputText.length === 0;
      const workingDetected = isWorking(after.text, sel.chat.workingMarkers);
      steps.push({
        step: 'send',
        ok: inputCleared || workingDetected,
        inputCleared,
        url: after.url,
        workingDetected,
      });

      const handle = {
        handleId: `doubao-${randomUUID().slice(0, 8)}`,
        taskId: task.taskId,
        driverId: this.id,
        assignedAt: Date.now(),
        steps,
        sentOk: inputCleared || workingDetected,
      };
      this._jobs.set(handle.handleId, { task, handle, aborted: false, deadline: Date.now() + (task.deadlineMs ?? timing.hardTimeoutMs) });
      return handle;
    } finally {
      session.close();
    }
  }

  async readResult(handle) {
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { status: 'failed', message: `未知句柄 ${handle?.handleId}` };
    if (job.aborted) return { status: 'failed', message: '已被中止', aborted: true };

    const task = job.task;
    const sel = await this.#loadSelectors();
    const elapsed = Date.now() - job.handle.assignedAt;
    const deadline = job.deadline ?? (job.handle.assignedAt + (task.deadlineMs ?? sel.timing.hardTimeoutMs));
    const artifact = inspectArtifact(task.outputPath);

    let working = false;
    let pageTail = '';
    let pageError = null;
    try {
      const conn = await this.#connect();
      try {
        const text = await conn.session.bodyText();
        pageTail = text.slice(-600);
        working = isWorking(text, sel.chat.workingMarkers);
        const done = sel.chat.doneMarkers?.some((m) => text.includes(m)) ?? false;
        if (done && working) working = false;
      } finally {
        conn.session.close();
      }
    } catch (error) {
      pageError = error.message;
    }

    // 产物落盘优先于页面文案：文件存在即视为有产出
    if (artifact.exists && !working) {
      return {
        status: 'done',
        message: `产物已落盘（${artifact.size} 字节）`,
        artifactPath: task.outputPath,
        elapsedMs: elapsed,
        pageTail,
      };
    }
    if (Date.now() > deadline) {
      return {
        status: 'failed',
        message: `超时（${Math.round(elapsed / 1000)}s）未完成`,
        artifactPath: artifact.exists ? task.outputPath : null,
        elapsedMs: elapsed,
        pageTail,
      };
    }
    return {
      status: 'running',
      elapsedMs: elapsed,
      artifactExists: artifact.exists,
      working,
      pageError,
    };
  }

  async abort(handle) {
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { ok: false, detail: '未知句柄' };
    job.aborted = true;
    // 诚实记录：豆包任务在客户端内无法通过 CDP 可靠终止，只能停止跟踪
    return { ok: true, detail: '已停止跟踪（豆包侧任务可能仍在运行，需人工确认）' };
  }

  /**
   * 快聊快通道：发精简 prompt 进绑定对话，读聊天回复文本，不等产物文件。
   * 返回 { ok, text, elapsedMs, reason? }；text 是发送后新增的页面文本，
   * 由 QuickAgent 用 lastActionObject 取最后一个动作 JSON。
   */
  async inlineCapture({ prompt, conversationRef = null, timeoutMs = 90_000, pollMs } = {}) {
    const sel = await this.#loadSelectors();
    const timing = sel.timing ?? {};
    const poll = pollMs ?? timing.pollIntervalMs ?? 2000;
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    const { session } = await this.#connect();
    try {
      if (conversationRef) {
        const opened = await this.#openConversation(session, sel, conversationRef);
        if (!opened.ok) return { ok: false, reason: `绑定会话打不开：${opened.reason}` };
      }
      const hasInput = await this.#waitForInput(session, sel);
      if (!hasInput) return { ok: false, reason: '输入框不存在，不能快聊' };

      const before = await session.bodyText();
      const beforeLen = before.length;

      await session.insertTextInto(sel.chat.inputSelector, prompt);
      await sleep(timing.afterInsertMs ?? 400);
      const filled = await session.evaluate(
        `(document.querySelector(${JSON.stringify(sel.chat.inputSelector)})?.innerText || '').trim()`,
      );
      if (!filled || filled.length < 5) return { ok: false, reason: '输入框写入失败' };

      const sent = await session.clickByLabel(sel.chat.sendButton, { exact: true });
      if (!sent.ok) return { ok: false, reason: `点击发送失败：${sent.reason}` };
      await sleep(timing.afterSendMs ?? 1200);

      let stable = 0;
      let lastLen = -1;
      let delta = '';
      while (Date.now() < deadline) {
        await sleep(poll);
        let text;
        try { text = await session.bodyText(); } catch { continue; }
        const working = isWorking(text, sel.chat.workingMarkers);
        const done = sel.chat.doneMarkers?.some((m) => text.includes(m)) ?? false;
        delta = text.length > beforeLen ? text.slice(beforeLen) : text;
        if (done && !working) return { ok: true, text: delta, elapsedMs: Date.now() - t0 };
        if (!working) {
          if (delta.length === lastLen) stable += 1; else { stable = 0; lastLen = delta.length; }
          if (stable >= 1 && delta.length > prompt.length + 10) {
            return { ok: true, text: delta, elapsedMs: Date.now() - t0 };
          }
        } else {
          stable = 0;
          lastLen = delta.length;
        }
      }
      return { ok: false, reason: `超时（${Math.round(timeoutMs / 1000)}s）未读到完成回复`, text: delta, elapsedMs: Date.now() - t0 };
    } finally {
      session.close();
    }
  }
}

function buildPrompt(task) {
  const lines = [
    task.brief,
    '',
    `【产物要求】`,
    `- 必须把结果写入这个绝对路径：${task.outputPath}`,
    `- 不要只回复文字说明，必须真实创建该文件`,
  ];
  const acc = task.acceptance ?? {};
  if (acc.minBytes > 1) lines.push(`- 文件不少于 ${acc.minBytes} 字节`);
  if (acc.mustContain?.length) lines.push(`- 内容需包含：${acc.mustContain.join('、')}`);
  // 回报约定与 driverUtils.buildPrompt 共用同一份文案，避免两个 driver 说法不一致。
  lines.push(...REPORT_PROMPT_LINES);
  return lines.join('\n');
}

function isWorking(text, markers = []) {
  return markers.some((m) => text.includes(m));
}

function inspectArtifact(path) {
  if (!path || !existsSync(path)) return { exists: false, size: 0 };
  try {
    const st = statSync(path);
    return { exists: st.isFile(), size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false, size: 0 };
  }
}
