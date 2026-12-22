/**
 * Agent 身份工牌（Agent Identity Card）与只读自动发现目录（AgentDirectory）。
 *
 * 参考 A2A Agent Card 最小结构，但严格坚持【声明面与控制面分离】：
 *  - 工牌只回答「我是谁、我擅长什么、怎么联系我、支持哪些输入输出模式」，是只读声明；
 *  - 工牌**绝对不承载**执行权限、自动批准、角色授权或目录放行；任何提权字段在解析阶段一律剥离；
 *  - 实际执行权限完全由 Core 控制面（任务 permissionNeeded / ApprovalStore / validatePlanRoles / GuiLock / CircuitBreaker）独立裁决。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeCapabilities } from '../controller/router.mjs';
import { driverLabel, isGuiDriver } from '../shared/driverMeta.mjs';

export const AGENT_CARD_SCHEMA_VERSION = '1.0';

/** 绝不允许从工牌生效的提权/控制面字段（外部工牌携带时一律剥离并留痕）。 */
export const FORBIDDEN_CARD_FIELDS = new Set([
  'autoApprove',
  'bypassApproval',
  'grantRole',
  'trustedAdmin',
  'permissionOverride',
  'permissionNeeded',
  'allowedPaths',
  'bypassGuiLock',
  'bypassCircuit',
  'roles',
]);

function inferTransport(driver) {
  const kind = String(driver?.kind ?? 'custom');
  if (kind === 'mock') return { type: 'mock', endpoint: null };
  if (kind === 'workbuddy-cli' || kind === 'cli') return { type: 'cli', endpoint: null };
  if (kind === 'openai-compatible' || kind === 'openai') {
    return { type: 'http-openai', endpoint: driver?.baseUrl ?? driver?.endpoint ?? null };
  }
  if (kind === 'a2a' || kind.startsWith('a2a-')) {
    return { type: 'a2a', endpoint: driver?.endpoint ?? null };
  }
  if (isGuiDriver(driver)) {
    return { type: 'cdp', endpoint: driver?.endpoint ?? driver?.sel?.endpoint ?? null };
  }
  return { type: 'custom', endpoint: driver?.endpoint ?? null };
}

function normalizeCardCapabilities(raw) {
  const map = normalizeCapabilities(raw);
  return [...map.entries()].map(([id, level]) => ({ id, level }));
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  if (!Object.isFrozen(value)) Object.freeze(value);
  for (const v of Object.values(value)) {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
  }
  return value;
}

function stripForbiddenFields(raw) {
  const stripped = [];
  if (!raw || typeof raw !== 'object') return { clean: {}, stripped };
  const clean = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_CARD_FIELDS.has(k)) {
      stripped.push(k);
      continue;
    }
    clean[k] = v;
  }
  return { clean, stripped };
}

/**
 * 校验并清洗外部工牌 JSON：返回 { ok, card?, errors, strippedFields }。
 * 强制剥离所有提权字段，且深度冻结对象防止运行期被意外篡改。
 */
export function sanitizeAgentCard(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, card: null, errors: ['工牌必须是对象'], strippedFields: [] };
  }
  const { clean, stripped } = stripForbiddenFields(raw);
  const agentId = String(clean.agentId ?? clean.id ?? '').trim();
  if (!agentId) errors.push('缺少 agentId');
  const kind = String(clean.kind ?? '').trim();
  if (!kind) errors.push('缺少 kind');
  if (errors.length) return { ok: false, card: null, errors, strippedFields: stripped };

  const card = {
    schemaVersion: String(clean.schemaVersion ?? AGENT_CARD_SCHEMA_VERSION),
    agentId,
    name: String(clean.name ?? driverLabel(agentId)).trim() || agentId,
    description: String(clean.description ?? clean.persona ?? '').trim().slice(0, 300),
    version: String(clean.version ?? '1.0.0').trim(),
    kind,
    transport: clean.transport && typeof clean.transport === 'object'
      ? { type: String(clean.transport.type ?? 'custom'), endpoint: clean.transport.endpoint ?? null }
      : { type: 'custom', endpoint: clean.endpoint ?? null },
    execution: {
      pool: clean.execution?.pool === 'gui' || clean.execution?.pool === 'cli'
        ? clean.execution.pool
        : (isGuiDriver({ kind, pool: clean.pool }) ? 'gui' : 'cli'),
      cost: Number.isFinite(Number(clean.execution?.cost ?? clean.cost)) && Number(clean.execution?.cost ?? clean.cost) > 0
        ? Number(clean.execution?.cost ?? clean.cost)
        : 1,
      creditProbe: String(clean.execution?.creditProbe ?? clean.creditProbe ?? 'none'),
      supports: {
        inlineCapture: Boolean(clean.execution?.supports?.inlineCapture),
        listConversations: Boolean(clean.execution?.supports?.listConversations),
      },
    },
    capabilities: normalizeCardCapabilities(clean.capabilities),
    ioModes: {
      input: Array.isArray(clean.ioModes?.input) ? clean.ioModes.input.map(String) : ['text/plain', 'text/markdown'],
      output: Array.isArray(clean.ioModes?.output) ? clean.ioModes.output.map(String) : ['text/markdown', 'application/json', 'file-artifact'],
    },
    tags: Array.isArray(clean.tags) ? clean.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 16) : [],
    // 明确标记声明面只读边界，提示任何消费方不得据此绕过 Core 权限策略
    authority: 'declaration-only',
  };
  return { ok: true, card: deepFreeze(card), errors: [], strippedFields: stripped };
}

/**
 * 从已实例化的 driver 自动合成最小只读工牌（零配置负担）。
 * 若 driver 自带静态 card/manifest 声明，只合并非提权展示字段。
 */
export function buildAgentCardFromDriver(driver, extraCard = null) {
  const { clean: safeExtra } = stripForbiddenFields(extraCard);
  const { clean: safeDriverCard } = stripForbiddenFields(driver?.card);
  const merged = { ...safeDriverCard, ...safeExtra };

  const transport = merged.transport && typeof merged.transport === 'object'
    ? { type: String(merged.transport.type ?? inferTransport(driver).type), endpoint: merged.transport.endpoint ?? inferTransport(driver).endpoint }
    : inferTransport(driver);

  const supports = {
    inlineCapture: typeof driver?.inlineCapture === 'function'
      && !/不支持 inline-capture/.test(driver.inlineCapture.toString()),
    listConversations: typeof driver?.listConversations === 'function',
  };

  const card = {
    schemaVersion: AGENT_CARD_SCHEMA_VERSION,
    agentId: driver.id,
    name: String(merged.name ?? driverLabel(driver.id, driver)).trim() || driver.id,
    description: String(merged.description ?? driver.persona ?? '').trim().slice(0, 300),
    version: String(merged.version ?? '1.0.0'),
    kind: driver.kind,
    transport,
    execution: {
      pool: isGuiDriver(driver) ? 'gui' : 'cli',
      cost: Number.isFinite(Number(driver.cost)) && Number(driver.cost) > 0 ? Number(driver.cost) : 1,
      creditProbe: driver.creditProbe ?? 'none',
      supports,
    },
    capabilities: normalizeCardCapabilities(driver.capabilities),
    ioModes: {
      input: Array.isArray(merged.ioModes?.input) ? merged.ioModes.input.map(String) : ['text/plain', 'text/markdown'],
      output: Array.isArray(merged.ioModes?.output) ? merged.ioModes.output.map(String) : ['text/markdown', 'application/json', 'file-artifact'],
    },
    tags: Array.isArray(merged.tags)
      ? merged.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 16)
      : [isGuiDriver(driver) ? 'desktop' : (driver.kind === 'mock' ? 'mock' : 'cli')],
    authority: 'declaration-only',
  };
  return deepFreeze(card);
}

/**
 * 远端 A2A 只读工牌发现（如 /.well-known/agent.json）：
 *  - 强制协议白名单（仅 http/https）+ 主机白名单（allowedHosts，默认空，防止 SSRF）；
 *  - 强制超时与体积上限，返回结果一律经 sanitizeAgentCard 剥离提权字段并深度冻结；
 *  - 永不向外抛未捕获异常，失败以 { ok: false, errors } 返回。
 */
export async function fetchRemoteAgentCard(url, {
  allowedHosts = [],
  timeoutMs = 5000,
  maxBytes = 128 * 1024,
  fetchImpl = fetch,
} = {}) {
  let parsed;
  try {
    parsed = new URL(String(url ?? ''));
  } catch {
    return { ok: false, card: null, errors: ['远端工牌 URL 非法'], strippedFields: [], url: String(url ?? '') };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, card: null, errors: [`不支持的协议：${parsed.protocol}`], strippedFields: [], url: parsed.toString() };
  }
  const allow = new Set((Array.isArray(allowedHosts) ? allowedHosts : []).map((h) => String(h).trim().toLowerCase()).filter(Boolean));
  const host = parsed.hostname.toLowerCase();
  if (!allow.size || !allow.has(host)) {
    return { ok: false, card: null, errors: [`主机 ${host} 不在白名单 allowedHosts 中`], strippedFields: [], url: parsed.toString() };
  }
  let res;
  try {
    res = await fetchImpl(parsed.toString(), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const msg = error?.name === 'TimeoutError' ? `拉取超时（${timeoutMs}ms）` : (error?.message ?? String(error));
    return { ok: false, card: null, errors: [msg], strippedFields: [], url: parsed.toString() };
  }
  if (!res?.ok) {
    return { ok: false, card: null, errors: [`远端返回 HTTP ${res?.status ?? 'unknown'}`], strippedFields: [], url: parsed.toString() };
  }
  let text;
  try {
    text = await res.text();
  } catch (error) {
    return { ok: false, card: null, errors: [`读取响应失败：${error?.message ?? String(error)}`], strippedFields: [], url: parsed.toString() };
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, card: null, errors: [`工牌体积超过上限 ${maxBytes} 字节`], strippedFields: [], url: parsed.toString() };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, card: null, errors: [`工牌 JSON 解析失败：${error?.message ?? String(error)}`], strippedFields: [], url: parsed.toString() };
  }
  const sanitized = sanitizeAgentCard(raw);
  return { ...sanitized, url: parsed.toString() };
}

/**
 * 本地目录自动发现只读工牌（*.card.json / agent-card.json）。
 * 损坏文件与非法工牌只记入 skipped，绝不阻塞启动。
 */
export function discoverLocalAgentCards(dir) {
  const cards = new Map();
  const skipped = [];
  if (dir && existsSync(dir)) {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { entries = []; }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!/(^agent-card\.json$|\.card\.json$)/i.test(ent.name)) continue;
      const file = join(dir, ent.name);
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        const res = sanitizeAgentCard(raw);
        if (!res.ok) {
          skipped.push({ file, errors: res.errors });
          continue;
        }
        cards.set(res.card.agentId, { card: res.card, source: file, strippedFields: res.strippedFields });
      } catch (error) {
        skipped.push({ file, errors: [error?.message ?? String(error)] });
      }
    }
  }
  // 单文件分发回退：磁盘优先，缺失时从内嵌 __COLLAB_ASSETS__ 补齐只读工牌
  const embeddedMap = globalThis.__COLLAB_ASSETS__;
  if (embeddedMap && typeof embeddedMap === 'object') {
    for (const [key, text] of Object.entries(embeddedMap)) {
      if (typeof text !== 'string' || !/^config\/agents\/(?:agent-card\.json|[^/]+\.card\.json)$/i.test(key)) continue;
      try {
        const raw = JSON.parse(text);
        const res = sanitizeAgentCard(raw);
        if (!res.ok) {
          skipped.push({ file: `embedded:${key}`, errors: res.errors });
          continue;
        }
        if (!cards.has(res.card.agentId)) {
          cards.set(res.card.agentId, { card: res.card, source: `embedded:${key}`, strippedFields: res.strippedFields });
        }
      } catch (error) {
        skipped.push({ file: `embedded:${key}`, errors: [error?.message ?? String(error)] });
      }
    }
  }
  return { cards, skipped };
}

/**
 * 只读工牌目录（AgentDirectory）：
 *  - 汇聚静态 driver 合成工牌 + 本地目录发现工牌；
 *  - 留存提权字段剥离审计与未匹配工牌诊断；
 *  - 运行期动态融合 health / circuit 视图而不污染只读工牌本身。
 */
export class AgentDirectory {
  constructor({ drivers = [], cardsDir = null } = {}) {
    this.#cards = new Map();
    this.cardsDir = cardsDir ?? null;
    this.discoveredSkipped = [];
    this.discoveredUnmatched = [];
    this.strippedAudit = [];
    this.refresh({ drivers, cardsDir });
  }

  #cards;

  refresh({ drivers = [], cardsDir = null } = {}) {
    this.#cards.clear();
    this.cardsDir = cardsDir ?? null;
    const discovered = discoverLocalAgentCards(cardsDir);
    this.discoveredSkipped = discovered.skipped;
    this.discoveredUnmatched = [];
    this.strippedAudit = [];

    const matchedIds = new Set();
    for (const driver of drivers) {
      const found = discovered.cards.get(driver.id) ?? null;
      if (found) {
        matchedIds.add(driver.id);
        if (found.strippedFields.length) {
          this.strippedAudit.push({ agentId: driver.id, source: found.source, strippedFields: [...found.strippedFields] });
        }
      }
      const { stripped: driverStripped } = stripForbiddenFields(driver?.card);
      if (driverStripped.length) {
        this.strippedAudit.push({ agentId: driver.id, source: 'driver.card', strippedFields: driverStripped });
      }
      const card = buildAgentCardFromDriver(driver, found?.card ?? null);
      this.#cards.set(driver.id, card);
    }

    for (const [agentId, item] of discovered.cards.entries()) {
      if (matchedIds.has(agentId)) continue;
      this.discoveredUnmatched.push({
        agentId,
        name: item.card.name,
        kind: item.card.kind,
        source: item.source,
      });
      if (item.strippedFields.length) {
        this.strippedAudit.push({ agentId, source: item.source, strippedFields: [...item.strippedFields] });
      }
    }
    return this;
  }

  /** 注册一张额外只读工牌（例如远端 A2A 发现回来的声明）。自动剥离任何提权字段并留审计痕。 */
  registerCard(raw, source = 'registerCard') {
    const res = sanitizeAgentCard(raw);
    if (!res.ok) throw new Error(`工牌校验失败：${res.errors.join('；')}`);
    if (res.strippedFields.length) {
      this.strippedAudit.push({ agentId: res.card.agentId, source, strippedFields: [...res.strippedFields] });
    }
    this.#cards.set(res.card.agentId, res.card);
    return res;
  }

  get(agentId) { return this.#cards.get(agentId) ?? null; }
  list() { return [...this.#cards.values()]; }

  /** 只读发现与安全审计诊断（供面板 /api/agent-cards 与 /api/plugins 展示）。 */
  diagnostics() {
    return {
      totalCards: this.#cards.size,
      cardsDir: this.cardsDir,
      skipped: this.discoveredSkipped.map((x) => ({ file: x.file, errors: [...(x.errors ?? [])] })),
      unmatched: this.discoveredUnmatched.map((x) => ({ ...x })),
      strippedAudit: this.strippedAudit.map((x) => ({ ...x, strippedFields: [...x.strippedFields] })),
    };
  }

  /** 只读运行态融合视图（不修改工牌对象本身）。 */
  listWithRuntime({ healthOf = () => null, circuitOf = () => ({ tripped: false }) } = {}) {
    return this.list().map((card) => ({
      card,
      runtime: {
        health: healthOf(card.agentId) ?? null,
        circuit: circuitOf(card.agentId) ?? { tripped: false },
      },
    }));
  }
}
