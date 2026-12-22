/**
 * WorkBuddyDriver —— 通过 CDP 驱动 WorkBuddy 桌面端（Electron）执行本地任务。
 *
 * 为什么走 CDP：WorkBuddy 没有 CLI、没有本地 HTTP API（2026-12-04 实测：
 * 安装目录无 bin、`which workbuddy` 为空、官方文档无 headless 说明、
 * 运行实例的 /json/version 全部不通）。它是纯 GUI 的 Electron 应用，
 * 唯一可编程入口就是渲染层的调试协议。
 *
 * 与 DoubaoDriver 的关键差异：
 *  1. WorkBuddy 是**任务制**：一次任务一个会话，产物落到工作目录（不是聊天窗口里贴文字）；
 *  2. WorkBuddy 有更强的本地能力（skill / 连接器 / 资料库），适合做「产物整理者」，
 *     但也因为它会自主决定怎么做，prompt 里的产物路径必须写死；
 *  3. WorkBuddy 的工作目录可能限制写入范围——如果 agent 拒绝写到 outputPath，
 *     验收会失败，这是**可见的失败**，不做静默兜底。
 *
 * 选择器全部来自 workbuddy-selectors.json，且必须先校准：
 * 未校准时 health() 返回失败、assign() 抛错，路由会把它淘汰掉，不会误发任务。
 * 校准流程见该文件的 _howToCalibrate。
 */
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MemberBase, sleep } from './MemberDriver.mjs';
import { CdpSession, CdpError, listTargets, pickTarget } from './cdp.mjs';
import { buildPrompt, inspectArtifact, isWorking, isDone, checkSelectors } from './driverUtils.mjs';
import { readTextAsset } from '../assets.mjs';

const SELECTORS_PATH = fileURLToPath(new URL('./workbuddy-selectors.json', import.meta.url));

/**
 * 页面跟踪码消失后的产物宽限期。
 *
 * 实测 WorkBuddy / 千问在发送后、产物落盘前，正文可能暂时读不到跟踪码：
 * 会话还在新建、消息列表在重挂载，或者用户切走。此时不能立刻判任务失败，
 * 因为产物路径是本次任务独有的，真正的结果文件往往晚十几秒才出现。
 * 宽限期内继续等产物；超过宽限期仍没有本次任务的新产物，才按会话切走失败。
 */
const DEFAULT_SESSION_SWITCH_GRACE_MS = 120_000;

/**
 * P0-A 会话锁定的纯函数判定（导出供测试直接打真实逻辑）。
 *
 * 背景：WorkBuddy 的 CDP 目标只有 1 个 renderer，所有会话共用渲染进程，
 * 切会话是前端路由，URL 不变（实测 wbSeedToken 是启动种子，不是会话 ID）。
 * 所以会话身份只能靠「我们注入指令里的一次性跟踪码是否还在页面正文里」。
 *
 * state 取值：
 *   match    —— 跟踪码在页面里，确认是当前任务会话
 *   switched —— 曾确认过跟踪码、现在不在了：用户切走了，必须显式失败
 *   unknown  —— 页面读不到，或跟踪码从未被确认过（渲染延迟），不能妄断
 *   unlocked —— 没有锁（旧句柄兼容），保持原行为
 */
export function sessionLockVerdict(text, lock, currentUrl = null) {
  if (!lock) return { state: 'unlocked' };
  // URL 模式：会话切换会改 hash 里的 chat id，不依赖正文是否还在渲染
  if (lock.mode === 'url') {
    if (!lock.url || typeof currentUrl !== 'string') return { state: 'unknown' };
    if (currentUrl === lock.url) return { state: 'match' };
    return { state: lock.confirmed ? 'switched' : 'unknown' };
  }
  if (!lock.trackId) return { state: 'unlocked' };
  if (typeof text !== 'string') return { state: 'unknown' };
  if (text.includes(lock.trackId)) return { state: 'match' };
  return { state: lock.confirmed ? 'switched' : 'unknown' };
}

/**
 * 从 WorkBuddy 渲染页 URL 的 accountSnapshot 里取当前账号。
 * URL 里是 URL-encoded JSON，可能套两层；解析失败返回 null，不猜账号。
 */
export function accountFromUrl(url) {
  try {
    const raw = new URL(url).searchParams.get('accountSnapshot');
    if (!raw) return null;
    let value = raw;
    let parsed = null;
    for (let i = 0; i < 3; i += 1) {
      try {
        const next = JSON.parse(value);
        if (next && typeof next === 'object') { parsed = next; break; }
        if (typeof next === 'string') { value = next; continue; }
      } catch { /* 还不是 JSON，继续尝试 URL 解码 */ }
      try {
        const decoded = decodeURIComponent(value);
        if (decoded === value) break;
        value = decoded;
      } catch { break; }
    }
    if (!parsed) return null;
    const uid = String(parsed.uid ?? '').trim();
    if (!uid) return null;
    return {
      accountKey: `workbuddy:${uid}`,
      uid,
      name: String(parsed.nickname ?? '').trim() || null,
      editionType: parsed.editionType ?? null,
    };
  } catch {
    return null;
  }
}

export class WorkBuddyDriver extends MemberBase {
  /**
   * @param {object} [spec]
   * @param {string} [spec.id]
   * @param {string} [spec.selectorsPath]
   * @param {string} [spec.endpoint] 覆盖调试端口，便于换端口时不用改文件
   */
  constructor(spec = {}) {
    super({
      id: spec.id ?? 'workbuddy',
      // kind 可覆盖：同一套 CDP 驱动逻辑也用于其它 Electron 应用（如 dsh），
      // 换的是选择器文件与端口，不是驱动实现。
      kind: spec.kind ?? 'workbuddy',
      capabilities: spec.capabilities ?? {
        'file-write': 0.95, 'local-exec': 0.95, 'doc-gen': 0.9, 'gui-control': 0.8,
      },
      permissionLevel: spec.permissionLevel ?? 'write',
      // 默认比豆包便宜：同样占桌面，但能产出文档/表格，不只是跑命令
      cost: spec.cost ?? 2.5,
    });
    this.selectorsPath = spec.selectorsPath ?? SELECTORS_PATH;
    this.endpointOverride = spec.endpoint ?? null;
    // 额度能力声明：WorkBuddy/千问的积分余额只画在头像菜单里，只读探测拿不到。
    // 这里如实声明，让面板能把「连得上」和「有额度」分开表达，而不是让一个绿点冒充两件事。
    this.creditProbe = spec.creditProbe ?? 'ui-menu-only';
    // 测试接缝：注入假的 CDP 连接（返回 {session, sel, target}），
    // 让单测能不打真实 UI 就跑 assign/readResult/abort 的完整逻辑。
    this._connectOverride = typeof spec.connect === 'function' ? spec.connect : null;
    this.sel = null;
  }

  #loadSelectors() {
    if (this.sel) return this.sel;
    let text;
    try {
      text = readTextAsset(this.selectorsPath, 'workbuddy-selectors.json');
    } catch {
      throw new CdpError(`选择器文件不存在：${this.selectorsPath}`);
    }
    this.sel = JSON.parse(text);
    if (this.endpointOverride) this.sel.endpoint = this.endpointOverride;
    return this.sel;
  }

  /** 连上目标页；每次独立会话，避免长连接悬挂。 */
  async #connect() {
    const sel = this.#loadSelectors();
    if (this._connectOverride) return this._connectOverride(sel);
    const targets = await listTargets(sel.endpoint);
    const target = pickTarget(targets, sel.target);
    if (!target) {
      throw new CdpError(
        `未找到 ${sel.name ?? 'WorkBuddy'} 页面 target（期望 url 含 ${(sel.target.urlIncludes ?? []).join(' / ') || '任意'}）。` +
        `当前：${targets.map((t) => `${t.type}:${(t.url || '').slice(0, 50)}`).join(' | ') || '空'}`,
      );
    }
    const session = await CdpSession.connect(target.webSocketDebuggerUrl);
    await session.send('Page.enable');
    return { session, sel, target };
  }

  /** 轮询等输入框出现：新建任务会让输入区整块重挂载，不等就会撞在空档上。 */
  async #waitComposer(session, selector, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const ok = await session.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      if (ok) return true;
      if (Date.now() > deadline) return false;
      await sleep(300);
    }
  }

  /** 校准是硬前置：没校准就不许派单，否则等于在用猜的选择器改写用户界面。 */  #assertCalibrated(sel) {
    const check = checkSelectors(sel);
    if (!check.ok) {
      const err = new CdpError(`选择器未校准（${check.missing.join('；')}）。按 ${this.selectorsPath} 里的 _howToCalibrate 操作`);
      err.code = 'uncalibrated';
      throw err;
    }
  }

  async health() {
    try {
      const sel = this.#loadSelectors();
      try {
        this.#assertCalibrated(sel);
      } catch (error) {
        return { ok: false, detail: error.message, meta: { code: error.code } };
      }
      const { session } = await this.#connect();
      try {
        const hasComposer = await session.evaluate(
          `Boolean(document.querySelector(${JSON.stringify(sel.ui.composer)}))`,
        );
        const url = await session.url();
        if (!hasComposer) {
          return { ok: false, detail: '已连上页面但未找到输入框（可能停在了非任务页）', meta: { url } };
        }
        return {
          ok: true,
          detail: `${sel.name ?? 'WorkBuddy'} 可驱动`,
          meta: { url, composer: sel.ui.composer },
        };
      } finally {
        session.close();
      }
    } catch (error) {
      return { ok: false, detail: error.message, meta: { kind: error.name } };
    }
  }

  /**
   * 会话靠 URL 参数分家的应用（千问办公是 chat=<id>）走 URL 导航，
   * 不走 WorkBuddy 那套「点侧栏卡片 + 核账号快照」——那套依赖 accountSnapshot，
   * 千问的 URL 里没有，硬套只会报「读不到账号快照」。
   */
  #urlRouted() {
    return this.kind === 'qwenwork';
  }

  /** 千问当前的对话 id 在 URL 的 chat 参数上。 */
  #chatIdOf(url) {
    try {
      return new URL(url).searchParams.get('chat') ?? '';
    } catch {
      return '';
    }
  }

  /**
   * 读取当前 WorkBuddy 账号侧栏里可见的会话。
   * 只读 DOM，不点击、不改变用户当前页面。会话身份用 data-conversation-id，不用标题。
   */
  async listConversations() {
    try {
      const sel = this.#loadSelectors();
      this.#assertCalibrated(sel);
      const { session } = await this.#connect();
      try {
        // 千问没有账号快照，但侧栏读得到：每行带 data-chat-id，标题在 list-label-text 里。
        // 早先只报当前一条是保守，代价是面板里看不到对话名字、没法按名字挑。
        if (this.#urlRouted()) {
          const url = await session.url().catch(() => '');
          const curChat = this.#chatIdOf(url);
          const rows = await session.evaluate(`(() => {
            const out = [];
            for (const el of document.querySelectorAll('[data-chat-id]')) {
              const id = el.getAttribute('data-chat-id');
              if (!id) continue;
              const t = el.querySelector('[data-slot="list-label-text"]');
              const title = ((t?.innerText) || el.innerText || '').replace(/\\s+/g, ' ').trim();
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
          // 当前这条万一边栏还没渲染出来，也补上：刚开的对话至少要能绑
          if (curChat && !seen.has(curChat)) {
            conversations.unshift({ conversationId: curChat, title: `当前对话（${curChat}）`, time: null, driverId: this.id });
          }
          return {
            ok: true,
            driverId: this.id,
            accountKey: this.id,
            accountName: null,
            conversations,
            note: conversations.length ? null : '侧栏里没读到会话：可能还没加载完，等一会儿再刷新',
          };
        }
        const cardSelector = sel.ui.conversationCard ?? '.cb-agent-card[data-conversation-id]';
        const info = await session.evaluate(`(() => {
          const cards = [...document.querySelectorAll(${JSON.stringify(cardSelector)})].map((el) => {
            const id = el.getAttribute('data-conversation-id');
            const titleEl = el.querySelector('[class*="_titleStatic_"]');
            const text = (titleEl?.innerText || el.innerText || '').trim();
            return { conversationId: id, text: text.slice(0, 500) };
          });
          return { url: location.href, cards };
        })()`);
        const account = accountFromUrl(info.url);
        if (!account) {
          return { ok: false, error: '读不到 WorkBuddy 账号快照（accountSnapshot），不能安全绑定会话' };
        }
        const seen = new Set();
        const conversations = [];
        for (const card of info.cards ?? []) {
          const id = String(card.conversationId ?? '').trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const lines = String(card.text ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
          conversations.push({
            conversationId: id,
            title: lines[0] ?? id,
            time: lines[1] ?? null,
            driverId: this.id,
          });
        }
        return {
          ok: true,
          driverId: this.id,
          accountKey: account.accountKey,
          accountName: account.name,
          conversations,
        };
      } finally {
        session.close();
      }
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  /** 打开一个指定会话；供面板预检和测试直接调用。 */
  async openConversation(ref) {
    const sel = this.#loadSelectors();
    this.#assertCalibrated(sel);
    const { session } = await this.#connect();
    try {
      return await this.#openConversation(session, ref, sel);
    } finally {
      session.close();
    }
  }

  /**
   * 在同一 CDP session 内打开会话：只点带精确 data-conversation-id 的卡片，
   * 点不到就失败，绝不退回“往当前会话里发”。
   */
  async #openConversation(session, ref, sel) {
    const conversationId = String(ref?.conversationId ?? '').trim();
    if (!conversationId) return { ok: false, reason: '缺少 conversationId' };
    // 千问：对话 id 就在 URL 的 chat 参数上，换参数即换对话，不需要点卡片
    if (this.#urlRouted()) {
      const cur = await session.url().catch(() => '');
      if (this.#chatIdOf(cur) === conversationId) return { ok: true, url: cur, already: true };
      let target;
      try {
        const u = new URL(cur);
        u.searchParams.set('chat', conversationId);
        target = u.href;
      } catch {
        return { ok: false, reason: `当前页面 URL 解析不了，推不出绑定地址：${String(cur).slice(0, 80)}` };
      }
      let finalUrl = '';
      try {
        finalUrl = await session.navigate(target);
      } catch (error) {
        return { ok: false, reason: `导航失败：${error.message}` };
      }
      if (this.#chatIdOf(finalUrl) !== conversationId) {
        return { ok: false, reason: `导航后没进到目标对话（现在 ${String(finalUrl).slice(0, 80)}）` };
      }
      const hasComposer = await session.evaluate(
        `Boolean(document.querySelector(${JSON.stringify(sel.ui.composer)}))`,
      ).catch(() => false);
      return { ok: hasComposer, url: finalUrl, hasComposer, reason: hasComposer ? null : '对话已打开但输入框不在' };
    }
    const cardSelector = sel.ui.conversationCard ?? '.cb-agent-card[data-conversation-id]';
    const selectedClass = sel.ui.conversationSelectedClass ?? '_selected_';
    const url = await session.url().catch(() => null);
    const account = accountFromUrl(url);
    if (!account) return { ok: false, reason: '读不到当前 WorkBuddy 账号，不能安全绑定会话' };
    if (ref?.accountKey && ref.accountKey !== account.accountKey) {
      return {
        ok: false,
        reason: `当前账号 ${account.accountKey} 与绑定账号 ${ref.accountKey} 不一致；先切回账号或重新选会话`,
      };
    }

    const box = await session.evaluate(`(() => {
      const id = ${JSON.stringify(conversationId)};
      const el = [...document.querySelectorAll(${JSON.stringify(cardSelector)})]
        .find((x) => x.getAttribute('data-conversation-id') === id);
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
    if (!box || !(box.w > 0 && box.h > 0)) {
      return { ok: false, reason: '会话不在当前账号的可见侧栏里（可能需要先点「新建任务」回到会话列表）' };
    }
    await sleep(150);
    const fresh = await session.evaluate(`(() => {
      const id = ${JSON.stringify(conversationId)};
      const el = [...document.querySelectorAll(${JSON.stringify(cardSelector)})]
        .find((x) => x.getAttribute('data-conversation-id') === id);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`);
    if (!fresh || !(fresh.w > 0 && fresh.h > 0)) {
      return { ok: false, reason: '会话卡片在点击前消失' };
    }
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fresh.x, y: fresh.y });
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fresh.x, y: fresh.y, button: 'left', clickCount: 1 });
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fresh.x, y: fresh.y, button: 'left', clickCount: 1 });
    await sleep(1600);
    const state = await session.evaluate(`(() => {
      const id = ${JSON.stringify(conversationId)};
      const el = [...document.querySelectorAll(${JSON.stringify(cardSelector)})]
        .find((x) => x.getAttribute('data-conversation-id') === id);
      return {
        selected: Boolean(el && String(el.className || '').includes(${JSON.stringify(selectedClass)})),
        composer: Boolean(document.querySelector(${JSON.stringify(sel.ui.composer)})),
        url: location.href,
      };
    })()`);
    if (!state.selected) {
      return { ok: false, reason: '点击后会话未被选中（卡片可能已变化，重新刷新会话列表）' };
    }
    if (!state.composer) {
      return { ok: false, reason: '会话已打开但输入框不存在，不能发送任务' };
    }
    return { ok: true, conversationId, accountKey: account.accountKey, url: state.url };
  }

  async assign(task) {
    const sel = this.#loadSelectors();
    this.#assertCalibrated(sel);
    const timing = sel.timing ?? {};
    const steps = [];
    const { session } = await this.#connect();

    try {
      // 1) 确保处于可输入的任务页
      //    alwaysNewTask：WorkBuddy 的输入框在会话页里也一直存在，只判「有没有输入框」
      //    会把新任务写进当前正在看的对话（可能就是用户自己的会话）。所以校准后默认先点「新建任务」。
      //    点击会触发整块输入区重挂载，固定 sleep 会撞在 DOM 空档里 —— 必须轮询等它回来。
      let hasComposer = await this.#waitComposer(session, sel.ui.composer, 3000);
      steps.push({ step: 'composer-check', ok: hasComposer });

      if (task.conversationRef) {
        const opened = await this.#openConversation(session, task.conversationRef, sel);
        steps.push({ step: 'open-conversation', ...opened });
        if (!opened.ok) {
          throw new CdpError(`绑定会话打不开：${opened.reason}`);
        }
        hasComposer = await this.#waitComposer(session, sel.ui.composer, 10000);
        steps.push({ step: 'composer-after-open', ok: hasComposer });
      } else if ((sel.ui.alwaysNewTask || !hasComposer) && sel.ui.newTaskButton) {
        const clicked = await session.clickByLabel(sel.ui.newTaskButton, { exact: false });
        steps.push({ step: 'new-task', ok: clicked.ok, reason: clicked.reason });
        if (clicked.ok) {
          await sleep(timing.afterClickMs ?? 600);
          hasComposer = await this.#waitComposer(session, sel.ui.composer, 10000);
          steps.push({ step: 'composer-after-new-task', ok: hasComposer });
        }
      }
      if (!hasComposer) {
        throw new CdpError('无法进入任务输入页：输入框不存在，且新建入口不可用');
      }

      // 2) 写入指令
      //    P0-A 会话锁定：WorkBuddy 只有 1 个渲染进程，切会话是前端路由，URL 完全不变
      //    （实测 wbSeedToken 是启动种子，不是会话 ID）。唯一可靠的会话身份是消息正文。
      //    给指令注入一次性跟踪码，发送后以它为会话指纹；readResult 每轮比对，
      //    用户切到别的会话时立即判 failed，绝不把别人的会话当成本任务的结果。
      const trackId = `wb-${randomUUID().slice(0, 8)}`;
      const prompt = `${buildPrompt(task)}\n（系统跟踪码：${trackId}，仅用于会话校验，无需写入产物）`;
      await session.insertTextInto(sel.ui.composer, prompt);
      await sleep(timing.afterInsertMs ?? 400);
      const filled = await session.evaluate(
        `(document.querySelector(${JSON.stringify(sel.ui.composer)})?.innerText || '').trim()`,
      );
      if (!filled || filled.length < 10) {
        throw new CdpError('输入框写入失败（内容为空或过短）');
      }
      steps.push({ step: 'fill-prompt', ok: true, chars: filled.length });

      // 3) 发送：先按键，未清空再点按钮。
      //    不能反过来：按钮在输入为空时是 disabled，而「找到并点到」会返回 ok，
      //    于是永远走不到回车兜底，表现为「点了发送但没发出去」。
      //    判定「是否已发出」不能用 innerText 是否为空：首页/新会话的输入框里
      //    常驻占位文案（今天帮你做些什么？…），永远非空。改成看指令是否还在输入框里。
      const promptHead = prompt.slice(0, 24);
      const readComposer = async () =>
        session.evaluate(
          `(document.querySelector(${JSON.stringify(sel.ui.composer)})?.innerText || '').trim()`,
        );
      const stillHoldingPrompt = async () => (await readComposer()).includes(promptHead);

      const attempts = [];
      if (sel.ui.sendKey) {
        await session.pressKey(sel.ui.sendKey);
        await sleep(timing.afterSendMs ?? 1200);
        attempts.push({ via: 'key', holding: await stillHoldingPrompt() });
      }
      if (attempts.at(-1)?.holding && sel.ui.sendButton) {
        const clicked = await session.clickByLabel(sel.ui.sendButton, { exact: true });
        await sleep(timing.afterSendMs ?? 1200);
        attempts.push({
          via: 'button',
          clicked: clicked.ok,
          reason: clicked.reason,
          holding: await stillHoldingPrompt(),
        });
      }
      steps.push({ step: 'send-attempts', attempts });
      if (attempts.length === 0) {
        throw new CdpError('发送失败：既没有发送键也没有发送按钮');
      }

      const after = await session.evaluate(`(() => ({
        url: location.href,
        inputText: (document.querySelector(${JSON.stringify(sel.ui.composer)})?.innerText || '').trim(),
        tail: (document.body.innerText || '').slice(-1200),
      }))()`);
      const inputCleared = !after.inputText.includes(promptHead);
      const workingDetected = isWorking(after.tail, sel.markers?.working);
      steps.push({ step: 'send', ok: inputCleared || workingDetected, inputCleared, workingDetected, url: after.url });
      if (!inputCleared && !workingDetected) {
        // 指令还留在输入框里、页面也没有干活标记 —— 没发出去（按钮禁用/焦点丢失）
        throw new CdpError('发送未生效：指令仍在输入框里，且页面无执行标记');
      }

      // P0-A：布防会话锁。默认用正文跟踪码；URL 模式用 hash 里的 chat id
      // （千问办公切会话会改 URL，正文在切换动画里可能短暂读不到，不能一次读空就判切走）。
      const lockMode = sel.session?.mode === 'url' ? 'url' : 'text';
      let lockedUrl = after.url;
      if (lockMode === 'url') {
        // 发送后应用可能还在建会话：URL 会从草稿页跳到 chat=xxx。等它连续两次不变再锁，
        // 否则会把草稿页 URL 当会话指纹，下一次轮询就误判「会话被切换」。
        let last = after.url;
        let stable = 0;
        for (let i = 0; i < 12; i += 1) {
          await sleep(400);
          const current = await session.url().catch(() => last);
          if (current && current !== last) { last = current; stable = 0; }
          else { stable += 1; if (stable >= 2) break; }
        }
        lockedUrl = last;
      }
      const lockSeen = after.tail.includes(trackId);
      const sessionLock = lockMode === 'url'
        ? { mode: 'url', url: lockedUrl, confirmed: true }
        : { trackId, confirmed: lockSeen };
      steps.push({ step: 'session-lock', ok: lockMode === 'url' ? Boolean(lockedUrl) : lockSeen, trackId, mode: lockMode, url: lockMode === 'url' ? lockedUrl : undefined });

      const handle = {
        handleId: `wb-${randomUUID().slice(0, 8)}`,
        taskId: task.taskId,
        driverId: this.id,
        assignedAt: Date.now(),
        steps,
        url: lockedUrl,
        sessionLock,
      };
      this._jobs.set(handle.handleId, {
        task,
        handle,
        aborted: false,
        sessionLock,
        deadline: Date.now() + (task.deadlineMs ?? timing.hardTimeoutMs ?? 600000),
      });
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
    const sel = this.#loadSelectors();
    const timing = sel.timing ?? {};
    const elapsed = Date.now() - handle.assignedAt;
    const deadline = job.deadline ?? (handle.assignedAt + (task.deadlineMs ?? timing.hardTimeoutMs ?? 600000));
    const artifact = inspectArtifact(task.outputPath);

    let working = false;
    let pageTail = '';
    let pageError = null;
    let fullText = null;
    let currentUrl = null;
    try {
      const { session } = await this.#connect();
      try {
        currentUrl = await session.url().catch(() => null);
        const text = await session.bodyText();
        fullText = text;
        pageTail = text.slice(-600);
        working = isWorking(text, sel.markers?.working);
        if (isDone(text, sel.markers?.done)) working = false;
      } finally {
        session.close();
      }
    } catch (error) {
      pageError = error.message;
    }

    // P0-A 会话锁比对：它只用来提示「当前页面可能不是本任务」，
    // 不能单独当失败判决。WorkBuddy/千问在新建会话、消息重挂载或用户切走时，
    // 跟踪码都会暂时消失；此时本次任务的产物仍可能晚十几秒落盘（B-001 实测）。
    // 所以：跟踪码消失 → 先记 switched；宽限期内继续等本任务产物；
    // 产物出现且新鲜 → 按产物判 done；宽限期满仍无产物 → 才 failed。
    const verdict = sessionLockVerdict(fullText, job.sessionLock, currentUrl);
    if (verdict.state === 'match') {
      job.sessionLock.confirmed = true;
      job.sessionSwitchedAt = null;
    }
    const switched = verdict.state === 'switched';
    if (switched) {
      job.sessionSwitchedAt ??= Date.now();
    }

    // 产物优先：必须是「本次派单之后写的」新文件。
    // 只判 exists 会把上一轮遗留的旧产物当成本次结果——这是最容易骗过验收的一条假通过路径。
    const freshArtifact = artifact.exists && artifact.mtimeMs >= handle.assignedAt - 2000;
    if (freshArtifact) {
      const stable = job.lastMtime === artifact.mtimeMs ? (job.stableCount ?? 0) + 1 : 0;
      job.lastMtime = artifact.mtimeMs;
      job.stableCount = stable;
      // 页面标记可能滞后（刚写完还显示「思考中」）：文件连续两次轮询未变也判完成。
      // 页面已切走时不能再信 working，只能以产物为准（产物路径本次任务独有）；
      // 但仍要求连续两次看到同一 mtime，避免把半截写入当完成。
      const stableEnough = switched ? stable >= 1 : (!working || stable >= 2);
      if (stableEnough) {
        return {
          status: 'done',
          message: switched
            ? `产物已落盘（${artifact.size} 字节，页面跟踪码暂不可见，按产物判定）`
            : `产物已落盘（${artifact.size} 字节）`,
          artifactPath: task.outputPath,
          elapsedMs: elapsed,
          pageTail,
          sessionRebound: switched,
        };
      }
    }

    if (switched) {
      const graceMs = Number.isFinite(Number(timing.sessionSwitchGraceMs))
        ? Math.max(0, Number(timing.sessionSwitchGraceMs))
        : DEFAULT_SESSION_SWITCH_GRACE_MS;
      const failAt = Math.min(deadline, job.sessionSwitchedAt + graceMs);
      if (Date.now() > failAt) {
        return {
          status: 'failed',
          message: '会话已被切换，且宽限期内没有读到本次任务的产物',
          sessionSwitched: true,
          artifactPath: artifact.exists ? task.outputPath : null,
          elapsedMs: elapsed,
          pageTail,
        };
      }
      return {
        status: 'running',
        message: '页面跟踪码暂不可见，继续等待本次任务产物',
        sessionSwitched: true,
        artifactExists: artifact.exists,
        elapsedMs: elapsed,
        pageError,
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
    return { status: 'running', elapsedMs: elapsed, artifactExists: artifact.exists, working, pageError };
  }

  async abort(handle) {
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { ok: false, detail: '未知句柄' };
    job.aborted = true;
    const sel = this.#loadSelectors();
    if (!sel.ui?.stopButton) {
      return { ok: true, detail: '已停止跟踪（未配置停止按钮，WorkBuddy 侧任务可能仍在运行）' };
    }
    try {
      const { session } = await this.#connect();
      try {
        // P0-A：会话已切走时绝不能点「停止」——那个按钮属于屏幕上别人的会话，
        // 点了会停掉用户自己的任务。只停止跟踪，如实说明。
        const text = await session.bodyText();
        const verdict = sessionLockVerdict(text, job.sessionLock);
        if (verdict.state === 'match') job.sessionLock.confirmed = true;
        if (verdict.state === 'switched') {
          return { ok: true, detail: '会话已被切换，未点击停止（避免停掉其他会话的任务），已停止跟踪' };
        }
        const clicked = await session.clickByLabel(sel.ui.stopButton, { exact: false });
        return clicked.ok
          ? { ok: true, detail: '已点击停止并停止跟踪' }
          : { ok: true, detail: `未找到停止按钮（${clicked.reason}），已停止跟踪` };
      } finally {
        session.close();
      }
    } catch (error) {
      return { ok: true, detail: `停止操作失败（${error.message}），已停止跟踪` };
    }
  }

  /**
   * 快聊快通道：发精简 prompt 进绑定会话，读聊天回复文本，不等产物文件。
   * 返回 { ok, text, elapsedMs, reason? }；text 是发送后新增的页面文本（提示词回显+助手回复），
   * 由 QuickAgent 用 lastActionObject 取最后一个动作 JSON（跳过提示词里的示例）。
   * 复用 assign 的开会话/写输入/发送逻辑，但完成判定看页面标记而非产物落盘。
   */
  async inlineCapture({ prompt, conversationRef = null, timeoutMs = 90_000, pollMs } = {}) {
    const sel = this.#loadSelectors();
    this.#assertCalibrated(sel);
    const timing = sel.timing ?? {};
    const poll = pollMs ?? timing.pollIntervalMs ?? 2000;
    const t0 = Date.now();
    const deadline = t0 + timeoutMs;
    const { session } = await this.#connect();
    try {
      if (conversationRef) {
        const opened = await this.#openConversation(session, conversationRef, sel);
        if (!opened.ok) return { ok: false, reason: `绑定会话打不开：${opened.reason}` };
      }
      const hasComposer = await this.#waitComposer(session, sel.ui.composer, 8000);
      if (!hasComposer) return { ok: false, reason: '输入框不存在，不能快聊（不新开对话以免污染绑定）' };

      const before = await session.bodyText();
      const beforeLen = before.length;

      await session.insertTextInto(sel.ui.composer, prompt);
      await sleep(timing.afterInsertMs ?? 400);
      const filled = await session.evaluate(
        `(document.querySelector(${JSON.stringify(sel.ui.composer)})?.innerText || '').trim()`,
      );
      if (!filled || filled.length < 5) return { ok: false, reason: '输入框写入失败（内容为空或过短）' };

      const promptHead = prompt.slice(0, 24);
      const readComposer = async () => session.evaluate(
        `(document.querySelector(${JSON.stringify(sel.ui.composer)})?.innerText || '').trim()`,
      );
      const holding = async () => (await readComposer()).includes(promptHead);
      let sent = false;
      if (sel.ui.sendKey) {
        await session.pressKey(sel.ui.sendKey);
        await sleep(timing.afterSendMs ?? 1200);
        sent = !(await holding());
      }
      if (!sent && sel.ui.sendButton) {
        await session.clickByLabel(sel.ui.sendButton, { exact: true });
        await sleep(timing.afterSendMs ?? 1200);
        sent = !(await holding());
      }
      if (!sent) {
        const tail = (await session.bodyText()).slice(-600);
        if (!isWorking(tail, sel.markers?.working)) {
          return { ok: false, reason: '发送未生效：指令仍在输入框里，且页面无执行标记' };
        }
      }

      // 轮询等回复完成：done 标记压过 working；或 working 消失且新增文本稳定超出提示词长度。
      let stable = 0;
      let lastLen = -1;
      let delta = '';
      while (Date.now() < deadline) {
        await sleep(poll);
        let text;
        try { text = await session.bodyText(); } catch { continue; }
        const working = isWorking(text, sel.markers?.working);
        const done = isDone(text, sel.markers?.done);
        delta = text.length > beforeLen ? text.slice(beforeLen) : text;
        if (done) return { ok: true, text: delta, elapsedMs: Date.now() - t0 };
        if (!working) {
          if (delta.length === lastLen) stable += 1; else { stable = 0; lastLen = delta.length; }
          // 回复已超出提示词回显、且连续两次未变 → 视为完成（避免把半截当结果）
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
