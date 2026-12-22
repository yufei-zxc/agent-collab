/**
 * 极简 CDP 客户端 —— 只覆盖本项目需要的动作。
 *
 * 不引第三方依赖（Node 22 自带全局 WebSocket），避免 driver 层被 npm 包变动拖累。
 * 所有超时都显式处理，防止宿主里出现挂死。
 */

export class CdpError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'CdpError';
    this.detail = detail;
  }
}

/** 列出某个调试端口上的全部 target。 */
export async function listTargets(endpoint = 'http://127.0.0.1:9222', timeoutMs = 3000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${endpoint}/json`, { signal: ctrl.signal });
    if (!res.ok) throw new CdpError(`调试端口返回 HTTP ${res.status}`);
    return await res.json();
  } catch (error) {
    if (error.name === 'AbortError') throw new CdpError(`连接调试端口超时（${endpoint}）`);
    if (error instanceof CdpError) throw error;
    throw new CdpError(`无法连接调试端口 ${endpoint}：${error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 按条件挑 target。urlExcludes 用于排除设置窗、工具窗这类非任务页。 */
export function pickTarget(targets, matcher) {
  const { type = 'page', urlIncludes = [], urlExcludes = [] } = matcher ?? {};
  return targets.find((t) => {
    if (type && t.type !== type) return false;
    const url = t.url ?? '';
    if (urlExcludes.some((s) => url.includes(s))) return false;
    return urlIncludes.length === 0 || urlIncludes.some((s) => url.includes(s));
  }) ?? null;
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
  }

  static async connect(wsUrl, timeoutMs = 5000) {
    const session = new CdpSession(wsUrl);
    await session.#open(timeoutMs);
    return session;
  }

  #open(timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* 忽略 */ }
        reject(new CdpError(`WebSocket 连接超时（${this.wsUrl}）`));
      }, timeoutMs);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      };
      ws.onerror = (event) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new CdpError(`WebSocket 连接失败：${event?.message ?? 'unknown'}`));
      };
      ws.onclose = () => {
        this.closed = true;
        for (const [, resolver] of this.pending) {
          resolver({ error: { message: '连接已关闭' } });
        }
        this.pending.clear();
      };
      ws.onmessage = (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          this.pending.get(msg.id)(msg);
          this.pending.delete(msg.id);
        }
      };
    });
  }

  /** 发送 CDP 命令，带超时。 */
  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.closed) return Promise.reject(new CdpError('连接未就绪'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`CDP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new CdpError(`CDP ${method} 失败：${msg.error.message}`, msg.error));
        else resolve(msg.result);
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** 在页面上下文执行表达式，返回值直接给回（structured clone）。 */
  async evaluate(expression, { awaitPromise = false } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise,
    });
    if (result.exceptionDetails) {
      throw new CdpError(`页面脚本异常：${result.exceptionDetails.text}`,
        result.exceptionDetails.exception?.description);
    }
    return result.result?.value;
  }

  /** 聚焦元素并写入文本（contenteditable 必须走 insertText，直接设 innerText 不触发框架状态）。 */
  async insertTextInto(selector, text) {
    const focused = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false };
      el.focus();
      const r = el.getBoundingClientRect();
      return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (!focused?.ok) throw new CdpError(`未找到输入框 ${selector}`);

    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: focused.x, y: focused.y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: focused.x, y: focused.y, button: 'left', clickCount: 1 });
    await this.send('Input.insertText', { text });
  }

  /**
   * 按 testId / aria-label / 可见文字点击元素。
   * 匹配优先级：data-testid > aria-label 精确 > 文字精确 > 短文本包含。
   * 「短文本包含」限制了长度，防止点到包住整块侧边栏的父容器。
   */
  async clickByLabel({ ariaLabel, text, testId }, { exact = true } = {}) {
    const box = await this.evaluate(`(() => {
      const aria = ${JSON.stringify(ariaLabel ?? null)};
      const label = ${JSON.stringify(text ?? null)};
      const tid = ${JSON.stringify(testId ?? null)};
      const exact = ${exact};
      const els = [...document.querySelectorAll('button, a, [role="button"]')];
      const pick = () =>
        (tid && els.find((e) => e.getAttribute('data-testid') === tid)) ||
        (aria && els.find((e) => (e.getAttribute('aria-label') || '') === aria)) ||
        (aria && !exact && els.find((e) => (e.getAttribute('aria-label') || '').includes(aria))) ||
        (label && els.find((e) => (e.innerText || '').trim() === label)) ||
        (label && !exact && els.find((e) => {
          const t = (e.innerText || '').trim();
          return t.length <= 30 && t.includes(label);
        }));
      const match = pick();
      if (!match) return null;
      const r = match.getBoundingClientRect();
      return {
        x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
        w: Math.round(r.width), h: Math.round(r.height),
        disabled: Boolean(match.disabled) || match.getAttribute('aria-disabled') === 'true',
      };
    })()`);
    if (!box) return { ok: false, reason: 'not-found' };
    if (box.disabled) return { ok: false, reason: 'disabled' };
    if (box.w === 0 || box.h === 0) return { ok: false, reason: 'not-visible' };
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    return { ok: true, box };
  }

  /**
   * 探测元素是否存在及状态。
   * selected 判定三路兜底：aria-checked / aria-pressed / class 高亮。
   * （豆包的「本地电脑」无 aria 状态，只能靠 class 里的 highlight 标记）
   */
  async probe({ ariaLabel, text, testId }) {
    return this.evaluate(`(() => {
      const aria = ${JSON.stringify(ariaLabel ?? null)};
      const label = ${JSON.stringify(text ?? null)};
      const tid = ${JSON.stringify(testId ?? null)};
      const els = [...document.querySelectorAll('button, a, [role="button"]')];
      const match =
        (tid && els.find((e) => e.getAttribute('data-testid') === tid)) ||
        (aria && els.find((e) => (e.getAttribute('aria-label') || '') === aria)) ||
        (aria && els.find((e) => (e.getAttribute('aria-label') || '').includes(aria))) ||
        (label && els.find((e) => (e.innerText || '').trim() === label)) ||
        (label && els.find((e) => {
          const t = (e.innerText || '').trim();
          return t.length <= 30 && t.includes(label);
        }));
      if (!match) return { found: false };
      const cls = String(match.className || '');
      return {
        found: true,
        selected: match.getAttribute('aria-checked') === 'true'
          || match.getAttribute('aria-pressed') === 'true'
          || /highlight-weak-bg|is-selected|--active\\b/.test(cls),
        text: (match.innerText || '').trim().slice(0, 40),
        testId: match.getAttribute('data-testid'),
        expanded: match.getAttribute('aria-expanded'),
        hasPopup: match.getAttribute('aria-haspopup'),
      };
    })()`);
  }

  async screenshot() {
    const result = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    return Buffer.from(result.data, 'base64');
  }

  /**
   * 按键。用于「发送按钮在空输入时不在 DOM 里」的客户端（WorkBuddy 实测如此）：
   * 写入文本后按 Enter 提交，比等按钮出现再点更稳。
   * rawKeyDown + char + keyUp 三段是 TipTap/ProseMirror 认的组合，
   * 只发 keyDown 时部分编辑器不会触发提交。
   */
  async pressKey(key = 'Enter') {
    const vk = key === 'Enter' ? 13 : 0;
    const base = { key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...base });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async bodyText() {
    return this.evaluate(`document.body.innerText || ''`);
  }

  /**
   * 导航到指定 URL 并等页面加载完。
   *
   * 绑定会话要用它：Electron 里的对话切换是前端路由（URL 不变）还是真导航，
   * 各家不同；豆包是按 URL 分的（chrome://doubao-chat/chat/<id>），所以只能导航。
   * 返回最终 URL，调用方自己比对是不是真到了。
   */
  async navigate(url, { timeoutMs = 20000 } = {}) {
    await this.send('Page.navigate', { url }, timeoutMs);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate('document.readyState');
        if (state === 'complete') break;
      } catch {
        // 导航中执行上下文会短暂失效，等下一轮
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return this.url();
  }

  async url() {
    return this.evaluate(`location.href`);
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch { /* 忽略 */ }
  }
}
