/**
 * 轻量插件注册表（PluginRegistry）—— Core 与 Plugin 的显式最小契约边界。
 *
 * 只提供 4 类最小扩展槽，拒绝重型 DI 容器或过度抽象：
 *  1. driver   —— 外部执行成员/模型/A2A Agent 接入（kind -> factory）
 *  2. ruleset  —— 会议厅/协作规则集接入（id -> { ruleset, formatMeta }）
 *  3. notify   —— 外部通知通道接入（type -> send(envelope, channelConfig)）
 *  4. verifier —— 产物校验扩展（id -> verify(task, baseResult)）
 *
 * 故障隔离原则：插件校验失败或运行抛错只记录隔离，绝不拖垮 Core 与其他插件。
 */

export const PLUGIN_SLOTS = ['driver', 'ruleset', 'notify', 'verifier'];

export class PluginRegistryError extends Error {
  constructor(message, code = 'plugin_invalid') {
    super(message);
    this.name = 'PluginRegistryError';
    this.code = code;
  }
}

export class PluginRegistry {
  constructor() {
    this.#drivers = new Map();
    this.#rulesets = new Map();
    this.#notifiers = new Map();
    this.#verifiers = new Map();
  }

  #drivers;
  #rulesets;
  #notifiers;
  #verifiers;

  // ---------------------------------------------------------------- Driver 插槽

  /**
   * 注册一个 DriverPlugin。
   * @param {object} plugin
   * @param {string} plugin.kind 唯一类型标识（如 mock / doubao / a2a-remote）
   * @param {(spec: object) => object} plugin.create 实例化函数
   * @param {object} [plugin.manifest] 可选元数据（version / description / protocol）
   */
  registerDriver(plugin) {
    const kind = String(plugin?.kind ?? '').trim();
    if (!kind) throw new PluginRegistryError('DriverPlugin 缺少 kind', 'driver_missing_kind');
    if (typeof plugin?.create !== 'function') {
      throw new PluginRegistryError(`DriverPlugin(${kind}) 缺少 create(spec) 函数`, 'driver_missing_create');
    }
    this.#drivers.set(kind, {
      slot: 'driver',
      kind,
      create: plugin.create,
      manifest: plugin.manifest && typeof plugin.manifest === 'object' ? { ...plugin.manifest } : {},
    });
    return this;
  }

  getDriver(kind) { return this.#drivers.get(kind) ?? null; }
  listDrivers() { return [...this.#drivers.values()]; }

  // ---------------------------------------------------------------- Ruleset 插槽

  /**
   * 注册一个 RulesetPlugin。
   * @param {object} plugin
   * @param {string} plugin.id 规则集唯一标识
   * @param {object} plugin.ruleset 满足 create/validate/apply 契约的规则集对象
   * @param {object} plugin.formatMeta 面板建房与展示元数据
   */
  registerRuleset(plugin) {
    const id = String(plugin?.id ?? plugin?.ruleset?.id ?? '').trim();
    if (!id) throw new PluginRegistryError('RulesetPlugin 缺少 id', 'ruleset_missing_id');
    const rs = plugin?.ruleset;
    if (!rs || typeof rs.create !== 'function' || typeof rs.validate !== 'function' || typeof rs.apply !== 'function') {
      throw new PluginRegistryError(`RulesetPlugin(${id}) 必须提供 create/validate/apply`, 'ruleset_invalid');
    }
    this.#rulesets.set(id, {
      slot: 'ruleset',
      id,
      ruleset: rs,
      formatMeta: plugin.formatMeta ? { ...plugin.formatMeta, id } : { id, name: rs.name ?? id, panelCreate: false, fields: [] },
    });
    return this;
  }

  getRuleset(id) { return this.#rulesets.get(id) ?? null; }
  listRulesets() { return [...this.#rulesets.values()]; }
  listRoomFormats() { return this.listRulesets().map((x) => x.formatMeta); }

  // ---------------------------------------------------------------- Notify 插槽

  /**
   * 注册一个 NotifyPlugin。
   * @param {object} plugin
   * @param {string} plugin.type 通道类型标识（如 console / json / wecom / webhook）
   * @param {(envelope: object, channel: object, ctx: object) => Promise<object>} plugin.send
   */
  registerNotifier(plugin) {
    const type = String(plugin?.type ?? '').trim();
    if (!type) throw new PluginRegistryError('NotifyPlugin 缺少 type', 'notify_missing_type');
    if (typeof plugin?.send !== 'function') {
      throw new PluginRegistryError(`NotifyPlugin(${type}) 缺少 send() 函数`, 'notify_missing_send');
    }
    this.#notifiers.set(type, {
      slot: 'notify',
      type,
      send: plugin.send,
      manifest: plugin.manifest && typeof plugin.manifest === 'object' ? { ...plugin.manifest } : {},
    });
    return this;
  }

  getNotifier(type) { return this.#notifiers.get(type) ?? null; }
  listNotifiers() { return [...this.#notifiers.values()]; }

  // ---------------------------------------------------------------- Verifier 插槽

  /**
   * 注册一个 VerifierPlugin（在基础文件验收之后按需追加检查项）。
   * @param {object} plugin
   * @param {string} plugin.id 校验器标识
   * @param {(task: object, ctx: {text: string, path: string, baseChecks: Array}) => Array<{name: string, ok: boolean, detail: string}>} plugin.verify
   */
  registerVerifier(plugin) {
    const id = String(plugin?.id ?? '').trim();
    if (!id) throw new PluginRegistryError('VerifierPlugin 缺少 id', 'verifier_missing_id');
    if (typeof plugin?.verify !== 'function') {
      throw new PluginRegistryError(`VerifierPlugin(${id}) 缺少 verify() 函数`, 'verifier_missing_verify');
    }
    this.#verifiers.set(id, {
      slot: 'verifier',
      id,
      verify: plugin.verify,
      manifest: plugin.manifest && typeof plugin.manifest === 'object' ? { ...plugin.manifest } : {},
    });
    return this;
  }

  getVerifier(id) { return this.#verifiers.get(id) ?? null; }
  listVerifiers() { return [...this.#verifiers.values()]; }

  /** 只读汇总当前所有插槽注册清单，供诊断与展示。 */
  summary() {
    return {
      drivers: this.listDrivers().map((x) => x.kind),
      rulesets: this.listRulesets().map((x) => x.id),
      notifiers: this.listNotifiers().map((x) => x.type),
      verifiers: this.listVerifiers().map((x) => x.id),
    };
  }

  /** 结构化只读描述快照（纯 JSON 可序列化，不含函数引用，供面板 /api/plugins 展示）。 */
  describe() {
    return {
      slots: [...PLUGIN_SLOTS],
      drivers: this.listDrivers().map((x) => ({
        kind: x.kind,
        manifest: { ...x.manifest },
      })),
      rulesets: this.listRulesets().map((x) => ({
        id: x.id,
        name: x.formatMeta?.name ?? x.id,
        tagline: x.formatMeta?.tagline ?? null,
        panelCreate: Boolean(x.formatMeta?.panelCreate),
        minPlayers: x.formatMeta?.minPlayers ?? null,
        maxPlayers: x.formatMeta?.maxPlayers ?? null,
      })),
      notifiers: this.listNotifiers().map((x) => ({
        type: x.type,
        manifest: { ...x.manifest },
      })),
      verifiers: this.listVerifiers().map((x) => ({
        id: x.id,
        manifest: { ...x.manifest },
      })),
    };
  }
}

/** 进程内默认注册表（由内置驱动/规则集/通知器自动注册，外部插件可按需追加）。 */
export const defaultRegistry = new PluginRegistry();
