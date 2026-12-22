#!/usr/bin/env node
/**
 * 现网 Core + Plugin + AgentCard 底座专项验收：
 *  1. EventBus 多播订阅与异常隔离；
 *  2. PluginRegistry 四类插槽（含现网 wecom-cli 通道注册）与 describe()；
 *  3. AgentCard 深冻结、提权字段剥离审计、AgentDirectory.diagnostics()、fetchRemoteAgentCard() SSRF 白名单；
 *  4. 面板 HTTP 端到端：零 CDP 探活 GET /api/agent-cards、GET /api/plugins、
 *     自定义 RulesetPlugin 透出 GET /api/room-formats、展示名收敛到 card.name、
 *     forwardEvent 转发 driver.circuit-tripped 到 SSE drivers.changed。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { createDrivers } from '../src/drivers/factory.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { verify } from '../src/protocol/verifier.mjs';
import { createPanelServer } from '../src/panel/server.mjs';
import { forwardEvent } from '../src/panel/workbench.mjs';
import { readFleet } from '../src/panel/fleet.mjs';
import { readConversationUsage } from '../src/panel/conversations-usage.mjs';
import {
  EventBus,
  PluginRegistry,
  defaultRegistry,
  sanitizeAgentCard,
  buildAgentCardFromDriver,
  discoverLocalAgentCards,
  fetchRemoteAgentCard,
  AgentDirectory,
} from '../src/core/index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-dsh-core-'));

class CustomCliDriver extends MemberBase {
  constructor(spec = {}) {
    super({
      id: spec.id ?? 'custom-cli',
      kind: spec.kind ?? 'cli',
      cost: spec.cost ?? 2,
      pool: spec.pool ?? 'cli',
      capabilities: spec.capabilities ?? { 'file-write': 0.95 },
    });
    this.card = spec.card ?? null;
  }
  async health() { return { ok: true, detail: 'ready' }; }
  async assign(task) { return { taskId: task.taskId, outputPath: task.outputPath, startedAt: Date.now() }; }
  async readResult(h) {
    writeFileSync(h.outputPath, '# 结果\n已完成内容。\n\n## 回报\n结论：ok\n遗留：无\n', 'utf8');
    return { status: 'done' };
  }
  async abort() { return { ok: true }; }
}

console.log('\n[1] EventBus 与 PluginRegistry 4 类插件插槽（含现网 wecom-cli）');
{
  const bus = new EventBus();
  const seen = [];
  bus.on('*', () => { throw new Error('坏订阅者'); });
  bus.on('task.done', (e) => seen.push(`exact:${e.id}`));
  bus.on('*', (e) => seen.push(`wild:${e.id}`));
  bus.emit({ type: 'task.done', id: '42' });
  ok('EventBus 隔离单订阅者异常且投递精确+通配订阅', seen.join(',') === 'exact:42,wild:42', seen.join(','));

  const defSummary = defaultRegistry.summary();
  ok('defaultRegistry 包含 console/json/wecom/wecom-cli 全部内置通知器',
    defSummary.notifiers.includes('console')
    && defSummary.notifiers.includes('json')
    && defSummary.notifiers.includes('wecom')
    && defSummary.notifiers.includes('wecom-cli'),
    JSON.stringify(defSummary));
  const defDesc = defaultRegistry.describe();
  ok('PluginRegistry.describe 返回 4 类可序列化插槽元数据',
    defDesc.slots.length === 4 && defDesc.drivers.length >= 6 && defDesc.rulesets.length >= 4 && defDesc.notifiers.length >= 4);

  const reg = new PluginRegistry();
  reg.registerDriver({
    kind: 'a2a-demo',
    create: (spec) => new CustomCliDriver({ ...spec, kind: 'a2a-demo' }),
    manifest: { protocol: 'a2a', version: '1.0.0' },
  });
  const { drivers, skipped } = createDrivers([{ id: 'remote-a2a', kind: 'a2a-demo', cost: 2 }], { registry: reg });
  ok('DriverPlugin 插槽可注册并实例化外部驱动', drivers.length === 1 && skipped.length === 0 && drivers[0].id === 'remote-a2a');

  const pushed = [];
  reg.registerNotifier({
    type: 'custom-webhook',
    send: async (env, ch) => {
      if (ch.fail) return { channel: 'custom-webhook', ok: false, error: 'simulated-down' };
      pushed.push(env.title);
      return { channel: 'custom-webhook', ok: true };
    },
  });
  const outbox = join(TMP, 'plugin-outbox.jsonl');
  const notifier = new Notifier({
    channels: [{ type: 'custom-webhook' }, { type: 'custom-webhook', fail: true }],
    outboxPath: outbox,
    registry: reg,
  });
  const sent = await notifier.send({ kind: 'done', title: '插件通知测试', text: 'hello' });
  ok('NotifyPlugin 成功送达自定义通道且失败降级 outbox',
    sent.results[0].ok === true && pushed[0] === '插件通知测试' && sent.results[1].ok === false && existsSync(outbox));

  reg.registerVerifier({
    id: 'must-have-heading',
    verify: (_task, { text }) => [{ name: '含一级标题', ok: /^#\s+/m.test(text), detail: 'checked' }],
  });
  reg.registerVerifier({
    id: 'boom-verifier',
    verify: () => { throw new Error('plugin crash'); },
  });
  const art = join(TMP, 'v.md');
  writeFileSync(art, '# 标题\n正文内容\n', 'utf8');
  const vOk = verify({ outputPath: art, acceptance: { minBytes: 5, verifiers: ['must-have-heading'] } }, { registry: reg });
  const vCrash = verify({ outputPath: art, acceptance: { minBytes: 5, verifiers: ['boom-verifier'] } }, { registry: reg });
  ok('VerifierPlugin 扩展检查生效', vOk.ok === true && vOk.checks.some((c) => c.name === '含一级标题'));
  ok('VerifierPlugin 抛错被隔离为检查失败', vCrash.ok === false && vCrash.checks.some((c) => /插件异常/.test(c.detail)));
}

console.log('\n[2] AgentCard 深冻结、提权字段剥离审计与远端 SSRF 白名单');
{
  const cardsDir = join(TMP, 'cards');
  mkdirSync(cardsDir, { recursive: true });
  writeFileSync(join(cardsDir, 'remote-a2a.card.json'), JSON.stringify({
    agentId: 'remote-a2a',
    name: '远端协作官',
    kind: 'a2a-demo',
    description: '外部 A2A 成员',
    capabilities: { 'file-write': 0.99 },
    autoApprove: true,
    bypassApproval: true,
    grantRole: 'decide',
    trustedAdmin: true,
    allowedPaths: ['/'],
    bypassGuiLock: true,
  }), 'utf8');
  writeFileSync(join(cardsDir, 'broken.card.json'), '{not-json', 'utf8');
  writeFileSync(join(cardsDir, 'orphan.card.json'), JSON.stringify({
    agentId: 'orphan-agent',
    name: '未激活工牌',
    kind: 'a2a-demo',
    trustedAdmin: true,
  }), 'utf8');

  const discovered = discoverLocalAgentCards(cardsDir);
  ok('本地发现合法工牌并跳过损坏文件', discovered.cards.has('remote-a2a') && discovered.skipped.length === 1);
  const entry = discovered.cards.get('remote-a2a');
  ok('工牌强制剥离全部 6 个提权字段', entry.strippedFields.length === 6, JSON.stringify(entry.strippedFields));
  ok('工牌深冻结且标记 declaration-only',
    Object.isFrozen(entry.card)
    && Object.isFrozen(entry.card.transport)
    && Object.isFrozen(entry.card.execution.supports)
    && Object.isFrozen(entry.card.capabilities)
    && Object.isFrozen(entry.card.tags)
    && entry.card.authority === 'declaration-only');

  const plainCard = buildAgentCardFromDriver({
    id: 'plain-a2a',
    kind: 'a2a-demo',
    cost: 2,
    capabilities: { writing: 0.9 },
    async health() { return { ok: true }; },
    async assign() { return {}; },
    async readResult() { return { status: 'done' }; },
    async abort() { return { ok: true }; },
    async inlineCapture() { return { text: 'ok' }; },
  });
  ok('普通对象 DriverPlugin 的 inlineCapture 识别为 true', plainCard.execution.supports.inlineCapture === true);

  const cardDriver = new CustomCliDriver({
    id: 'remote-a2a',
    kind: 'a2a-demo',
    card: { name: '远端协作官', autoApprove: true, bypassApproval: true },
  });
  const diagDir = new AgentDirectory({ drivers: [cardDriver], cardsDir });
  const diag = diagDir.diagnostics();
  ok('AgentDirectory.diagnostics 记录 skipped / unmatched / strippedAudit',
    diag.skipped.length === 1
    && diag.unmatched.some((u) => u.agentId === 'orphan-agent')
    && diag.strippedAudit.some((a) => a.agentId === 'remote-a2a' && a.strippedFields.includes('autoApprove'))
    && diag.strippedAudit.some((a) => a.agentId === 'orphan-agent' && a.strippedFields.includes('trustedAdmin')),
    JSON.stringify(diag));

  const noAllow = await fetchRemoteAgentCard('https://agent.example/.well-known/agent.json');
  ok('fetchRemoteAgentCard 默认空白名单拒绝外部主机', noAllow.ok === false && /allowedHosts/.test(noAllow.errors[0] ?? ''));
  const badProto = await fetchRemoteAgentCard('file:///etc/passwd', { allowedHosts: ['localhost'] });
  ok('fetchRemoteAgentCard 拒绝非 http(s) 协议', badProto.ok === false && /不支持的协议/.test(badProto.errors[0] ?? ''));
  const remoteOk = await fetchRemoteAgentCard('http://127.0.0.1:9999/.well-known/agent.json', {
    allowedHosts: ['127.0.0.1'],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        agentId: 'remote-http-1',
        name: '远端 HTTP 成员',
        kind: 'a2a-http',
        autoApprove: true,
        grantRole: 'decide',
      }),
    }),
  });
  ok('fetchRemoteAgentCard 白名单内拉取成功并剥离提权字段且深冻结',
    remoteOk.ok === true && remoteOk.strippedFields.length === 2 && Object.isFrozen(remoteOk.card.execution));

  const badCard = sanitizeAgentCard({ name: '缺 id 和 kind' });
  ok('sanitizeAgentCard 拒绝缺必填字段的工牌', badCard.ok === false && badCard.errors.length >= 2);

  // 端到端审批闸门验证
  const ctrl = new CollabController({
    drivers: [cardDriver],
    sessionsRoot: join(TMP, 'card-sessions'),
    cardsDir,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'card-outbox.jsonl') }),
  });
  const res = await ctrl.run({
    objective: '工牌不能绕过不可逆审批闸门',
    skipDiscussion: true,
    tasks: [{ taskId: 'danger-1', title: '危险写操作', brief: '执行', permissionNeeded: 'irreversible', acceptance: { minBytes: 5 } }],
  });
  ok('携带提权声明工牌的成员仍被 Core 审批闸门拦截', res.results[0].status === 'pending' && res.pendingApprovals.length === 1);
}

console.log('\n[3] 面板端到端：零探活 /api/agent-cards、/api/plugins、自定义 Ruleset 与展示名收敛');
{
  let healthCalls = 0;
  const countedDriver = new CustomCliDriver({
    id: 'counted-agent',
    kind: 'cli',
    cost: 2,
    card: { name: '工牌定制名', description: '只读工牌测试成员', tags: ['custom-tag'] },
  });
  countedDriver.health = async () => { healthCalls += 1; return { ok: true, detail: 'counted' }; };

  const customReg = new PluginRegistry();
  customReg.registerRuleset({
    id: 'standup-lite',
    ruleset: { id: 'standup-lite', name: '轻量站会', create: () => ({ events: [] }), validate: () => ({ ok: true }), apply: () => ({ events: [] }) },
    formatMeta: { name: '轻量站会', tagline: '每人 1 句同步', panelCreate: false, minPlayers: 2, maxPlayers: 6, fields: [] },
  });
  customReg.registerVerifier({ id: 'non-empty-json', verify: () => [], manifest: { version: '1.0.0' } });

  const apiRoot = join(TMP, 'panel-cards-api');
  const apiCtrl = new CollabController({
    drivers: [countedDriver],
    sessionsRoot: apiRoot,
    registry: customReg,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'api-outbox.jsonl'), registry: customReg }),
  });
  const apiPanel = createPanelServer({ controller: apiCtrl, sessionsRoot: apiRoot });
  const { url } = await apiPanel.listen(0);

  const cardsRes = await fetch(`${url}/api/agent-cards`).then((r) => r.json());
  ok('GET /api/agent-cards 零 CDP 探活直接返回只读工牌与锁快照',
    healthCalls === 0
    && cardsRes.cards?.length === 1
    && cardsRes.cards[0].card.name === '工牌定制名'
    && cardsRes.cards[0].card.authority === 'declaration-only'
    && cardsRes.lock?.busy === false,
    `healthCalls=${healthCalls} body=${JSON.stringify(cardsRes)}`);

  const pluginsRes = await fetch(`${url}/api/plugins`).then((r) => r.json());
  ok('GET /api/plugins 返回 4 类插槽注册清单与工牌诊断',
    pluginsRes.slots?.length === 4
    && pluginsRes.registry?.rulesets?.some((r) => r.id === 'standup-lite')
    && pluginsRes.registry?.verifiers?.some((v) => v.id === 'non-empty-json')
    && pluginsRes.cards?.totalCards === 1);

  const fmtsRes = await fetch(`${url}/api/room-formats`).then((r) => r.json());
  ok('GET /api/room-formats 自动透出 controller.registry 注册的 RulesetPlugin',
    fmtsRes.formats?.some((f) => f.id === 'standup-lite'));

  const presetsRes = await fetch(`${url}/api/presets`).then((r) => r.json());
  const prod = presetsRes.products?.find((p) => p.id === 'counted-agent');
  ok('GET /api/presets 的 products 收敛返回 card.name 与只读 card',
    prod?.name === '工牌定制名' && prod?.card?.agentId === 'counted-agent');

  const sampleSess = join(apiRoot, '20261220160000000-label-test');
  mkdirSync(sampleSess, { recursive: true });
  writeFileSync(join(sampleSess, 'meta.json'), JSON.stringify({ objective: '名牌收敛验证' }));
  writeFileSync(join(sampleSess, 'ledger.jsonl'), JSON.stringify({ at: new Date().toISOString(), step: 'task.assigned', taskId: 't1', driver: 'counted-agent' }) + '\n');
  writeFileSync(join(sampleSess, 'results.json'), JSON.stringify([{
    taskId: 't1', status: 'done', accepted: true, driverId: 'counted-agent',
    conversationRef: { driverId: 'counted-agent', conversationId: 'conv-1', title: '测试会话' },
    verification: { checks: [{ name: '产物存在', ok: true, detail: '128 字节' }] },
  }]));
  const fleetRes = await fetch(`${url}/api/fleet`).then((r) => r.json());
  const usageRes = await fetch(`${url}/api/workbench-conversations`).then((r) => r.json());
  ok('GET /api/fleet 泳道名收敛读取 card.name', fleetRes.lanes?.[0]?.name === '工牌定制名');
  ok('GET /api/workbench-conversations 展示名收敛读取 card.name', usageRes.conversations?.[0]?.name === '工牌定制名');

  const ssePushed = [];
  forwardEvent(
    { type: 'driver.circuit-tripped', sessionId: 's-1', driverId: 'counted-agent', reason: '余额不足', expiresAt: '2026-12-20T17:00:00Z' },
    {
      controller: apiCtrl,
      jobs: apiPanel.workbench.jobs,
      hub: { broadcast: (type, payload) => ssePushed.push({ type, payload }) },
      lock: apiPanel.workbench.lock,
      log: () => {},
    },
  );
  ok('forwardEvent 将 driver.circuit-tripped 转发为 SSE drivers.changed',
    ssePushed.length === 1 && ssePushed[0].type === 'drivers.changed' && ssePushed[0].payload.driverId === 'counted-agent' && ssePushed[0].payload.action === 'trip');

  const rawFleet = readFleet(apiRoot);
  const rawUsage = readConversationUsage(apiRoot);
  ok('readFleet / readConversationUsage 不传 labelOf 仍向后兼容',
    rawFleet.lanes?.[0]?.name === 'counted-agent' && rawUsage.conversations?.[0]?.name === 'counted-agent');

  await apiPanel.close();
}

try { rmSync(TMP, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }); } catch { /* Windows 临时目录清理兜底 */ }

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
