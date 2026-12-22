/**
 * 成员 ↔ 对话绑定（落服务端，不再只活在浏览器 localStorage 里）。
 *
 * 为什么要有：
 *  原来绑定只写在 localStorage['collab.memberBindings']，而 localStorage 是按 origin 隔离的。
 *  面板端口一旦从 7788 顺延到 7789–7797（server 端口被占就会顺延，见 cli.mjs startPanel），
 *  或者启动脚本用系统默认浏览器打开（Chrome 换成 Edge）、或者清一次缓存，
 *  绑定就整份消失 —— 表现就是「绑定老是掉」。
 *
 * 设计取舍：
 *  - 服务端是唯一真相，浏览器 localStorage 只当启动加速缓存；
 *  - 单条读/写/删，不做整表覆盖 —— 两个标签页各绑一个成员时，整表 PUT 会互相抹掉；
 *  - 原子写 + .bak，与 presets / agentTasks 一致；
 *  - 不做「绑定是否还有效」的判断：对话在客户端里被删，只有驱动去读列表才知道，
 *    这层只管把绑定本身存住。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname } from 'node:path';

const VERSION = 1;
const MAX_DRIVER = 80;
const MAX_CONV = 200;
const MAX_TITLE = 200;
const MAX_ACCOUNT = 160;

export class MemberBindingError extends Error {
  constructor(message, code, field = 'driverId') {
    super(message);
    this.name = 'MemberBindingError';
    this.code = code;
    this.field = field;
    this.status = 400;
  }
}

function text(value, field, max, { required = true } = {}) {
  const out = String(value ?? '').trim();
  if (!out) {
    if (!required) return '';
    throw new MemberBindingError(`${field} 不能为空`, 'binding_invalid', field);
  }
  if (out.length > max) throw new MemberBindingError(`${field} 最长 ${max} 个字符`, 'binding_invalid', field);
  if (out.includes('\0') || /[\r\n]/.test(out) || /\s/.test(out)) {
    throw new MemberBindingError(`${field} 不能包含空白或控制字符`, 'binding_invalid', field);
  }
  return out;
}

export class MemberBindingStore {
  /**
   * @param {string} path 落盘路径，例如 <sessionsRoot>/.member-bindings.json
   * @param {{log?: Function}} [opts]
   */
  constructor(path, opts = {}) {
    this.path = path;
    this.log = opts.log ?? (() => {});
    this.data = { version: VERSION, bindings: {} };
    this.load();
  }

  load() {
    if (!existsSync(this.path)) return this.data;
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      const bindings = raw && typeof raw.bindings === 'object' && raw.bindings && !Array.isArray(raw.bindings)
        ? raw.bindings
        : {};
      // 只收形状正确的行；坏行整份不进内存，避免把 undefined 当绑定丢给派单
      const clean = {};
      for (const [driverId, row] of Object.entries(bindings)) {
        if (!driverId || !row || typeof row.conversationId !== 'string' || !row.conversationId) continue;
        clean[driverId] = {
          conversationId: String(row.conversationId).slice(0, MAX_CONV),
          title: String(row.title ?? row.conversationId).slice(0, MAX_TITLE),
          accountKey: row.accountKey == null ? null : String(row.accountKey).slice(0, MAX_ACCOUNT),
          updatedAt: row.updatedAt ?? null,
        };
      }
      this.data = { version: VERSION, bindings: clean };
    } catch (error) {
      try { copyFileSync(this.path, `${this.path}.corrupt-${Date.now()}`); } catch { /* 备份失败不阻断 */ }
      this.log({ at: new Date().toISOString(), action: 'member-bindings-load-failed', error: error.message });
      this.data = { version: VERSION, bindings: {} };
    }
    return this.data;
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    if (existsSync(this.path)) {
      try { copyFileSync(this.path, `${this.path}.bak`); } catch { /* 不阻断 */ }
    }
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  list() {
    return Object.entries(this.data.bindings).map(([driverId, row]) => ({ driverId, ...row }));
  }

  get(driverId) {
    const id = text(driverId, 'driverId', MAX_DRIVER);
    const row = this.data.bindings[id];
    return row ? { driverId: id, ...row } : null;
  }

  set({ driverId, conversationId, title, accountKey } = {}) {
    const id = text(driverId, 'driverId', MAX_DRIVER);
    const conv = text(conversationId, 'conversationId', MAX_CONV);
    const row = {
      conversationId: conv,
      title: title == null || String(title).trim() === '' ? conv : String(title).trim().slice(0, MAX_TITLE),
      accountKey: accountKey == null || String(accountKey).trim() === '' ? null : String(accountKey).trim().slice(0, MAX_ACCOUNT),
      updatedAt: new Date().toISOString(),
    };
    this.data.bindings[id] = row;
    this.save();
    return { driverId: id, ...row };
  }

  clear(driverId) {
    const id = text(driverId, 'driverId', MAX_DRIVER);
    const had = Boolean(this.data.bindings[id]);
    if (had) {
      delete this.data.bindings[id];
      this.save();
    }
    return had;
  }
}
