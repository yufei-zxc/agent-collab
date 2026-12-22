/**
 * 进程内轻量事件总线（EventBus）—— Core 统一通信枢纽。
 *
 * 设计约束：
 *  - 零第三方依赖，纯同步派发（不引入隐式并发竞态）；
 *  - 支持按具体事件类型（如 `ledger.append`、`task.verified`）或通配符 `*` 订阅；
 *  - 单订阅者抛错严格隔离，绝不阻断 Core 主流程或其他订阅者。
 */
export class EventBus {
  constructor({ onError = null } = {}) {
    this.#listeners = new Map();
    this.#onError = typeof onError === 'function' ? onError : null;
  }

  #listeners;
  #onError;

  /** 订阅事件，返回取消订阅函数。 */
  on(type, listener) {
    if (typeof type !== 'string' || !type) throw new Error('EventBus.on 需要事件类型');
    if (typeof listener !== 'function') throw new Error('EventBus.on 需要回调函数');
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
    return () => this.off(type, listener);
  }

  /** 取消订阅。 */
  off(type, listener) {
    const set = this.#listeners.get(type);
    if (!set) return false;
    const removed = set.delete(listener);
    if (set.size === 0) this.#listeners.delete(type);
    return removed;
  }

  /** 发射事件（同时触发精确类型订阅与 `*` 订阅）。 */
  emit(event) {
    if (!event || typeof event !== 'object') return;
    const type = typeof event.type === 'string' ? event.type : null;
    if (type) this.#dispatch(type, event);
    if (type !== '*') this.#dispatch('*', event);
  }

  #dispatch(key, event) {
    const set = this.#listeners.get(key);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch (error) {
        if (this.#onError) {
          try { this.#onError(error, event); } catch { /* 错上加错也不影响主流程 */ }
        }
      }
    }
  }

  listenerCount(type = null) {
    if (type) return this.#listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.#listeners.values()) total += set.size;
    return total;
  }

  clear() {
    this.#listeners.clear();
  }
}
