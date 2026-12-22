#!/usr/bin/env node
/**
 * 会话注册表（M2）：账号 epoch、会话墓碑、冻结校验。
 *
 * 只测会真出错的地方：
 *  - 不按标题匹配，只按 (accountKey, conversationId)；
 *  - 账号切换后旧引用必须 stale，不能悄悄绑到新账号；
 *  - revoked 会话保留墓碑，不能被重新登记复活；
 *  - 注册表坏了直接报错，不能静默重置 epoch。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConversationRegistry, ConversationError } from '../src/controller/conversations.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { Notifier } from '../src/notify/channels.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)}`);
}
function codeOf(fn) {
  try {
    fn();
    return 'no-error';
  } catch (error) {
    return error instanceof ConversationError ? error.code : `${error?.name}:${error?.message}`;
  }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-conv-'));
const PATH = join(TMP, 'conversations.json');
let clock = '2026-12-07T02:00:00.000Z';
const now = () => clock;
const registry = new ConversationRegistry({ path: PATH, now });

const REF = {
  driverId: 'workbuddy-ui',
  accountKey: 'workbuddy:account-a',
  conversationId: 'chat-a-001',
  title: '账号A-会议厅',
};

console.log('\n[1] 初始状态与首次冻结');
{
  eq('未知账号列表：epoch=1、无会话', registry.listConversations(REF.accountKey), {
    accountKey: REF.accountKey, epoch: 1, exists: false, conversations: [],
  });
  eq('没有会话引用时冻结为 null', registry.freezeRef(null), null);
  const frozen = registry.freezeRef(REF);
  eq('首次冻结补齐 accountEpoch=1', frozen.accountEpoch, 1);
  eq('首次冻结自动登记', registry.listConversations(REF.accountKey).conversations.length, 1);
  eq('登记状态 active', registry.listConversations(REF.accountKey).conversations[0].status, 'active');
}

console.log('\n[2] 持久化与重复登记');
{
  const reloaded = new ConversationRegistry({ path: PATH, now });
  eq('新实例能读到账号 epoch', reloaded.account(REF.accountKey).epoch, 1);
  eq('新实例能读到会话', reloaded.listConversations(REF.accountKey).conversations[0].conversationId, REF.conversationId);
  clock = '2026-12-07T02:01:00.000Z';
  const row = registry.registerConversation({ ...REF, title: '账号A-改名后' });
  eq('重复登记不增加行数', registry.listConversations(REF.accountKey).conversations.length, 1);
  eq('重复登记更新标题', row.title, '账号A-改名后');
  eq('重复登记保持 active', row.status, 'active');
  eq('driver 不一致时拒绝改绑', codeOf(() => registry.registerConversation({ ...REF, driverId: 'qwenwork-ui' })), 'conversation_driver_mismatch');
}

console.log('\n[3] 账号切换：epoch+1、旧会话全部墓碑');
{
  clock = '2026-12-07T02:02:00.000Z';
  const out = registry.switchAccount(REF.accountKey, { reason: 'WorkBuddy 切号' });
  eq('epoch 从 1 到 2', out.epoch, 2);
  eq('失效 1 个会话', out.revoked, 1);
  const snap = registry.listConversations(REF.accountKey);
  eq('列表仍保留墓碑', snap.conversations.length, 1);
  eq('墓碑状态 revoked', snap.conversations[0].status, 'revoked');
  eq('墓碑记录失效 epoch', snap.conversations[0].revokedEpoch, 2);
  eq('旧 epoch 校验 stale', registry.validateRef({ ...REF, accountEpoch: 1 }).code, 'conversation_stale');
  eq('缺 epoch 的旧引用也 stale', registry.validateRef(REF).code, 'conversation_stale');
  eq('旧引用不能再冻结', codeOf(() => registry.freezeRef(REF)), 'conversation_stale');
  eq('已失效会话不能重新登记复活', codeOf(() => registry.registerConversation(REF)), 'conversation_revoked');
}

console.log('\n[4] 新 epoch 下的新会话');
{
  const NEW_REF = { ...REF, conversationId: 'chat-a-002', title: '账号A-新会话' };
  clock = '2026-12-07T02:03:00.000Z';
  const row = registry.registerConversation(NEW_REF);
  eq('新会话按当前 epoch 登记', row.epoch, 2);
  eq('新会话可冻结', registry.freezeRef({ ...NEW_REF, accountEpoch: 2 }).accountEpoch, 2);
  eq('新会话带旧 epoch 仍 stale', registry.validateRef({ ...NEW_REF, accountEpoch: 1 }).code, 'conversation_stale');
  eq('同账号列表有两个墓碑/活跃会话', registry.listConversations(REF.accountKey).conversations.length, 2);
}

console.log('\n[5] 账号隔离与 driver 校验');
{
  const OTHER = {
    driverId: 'qwenwork-ui',
    accountKey: 'qwen:account-b',
    conversationId: 'chat-a-001',
    title: '账号B-同名会话',
  };
  const row = registry.registerConversation(OTHER);
  eq('不同账号可以复用同一个 conversationId', row.accountKey, OTHER.accountKey);
  eq('不同账号各自 epoch=1', registry.account(OTHER.accountKey).epoch, 1);
  eq('账号A 的会话不会被账号B 命中', registry.validateRef({ ...OTHER, accountEpoch: 1 }).conversation.accountKey, OTHER.accountKey);
  eq('driver 不一致时校验失败', registry.validateRef({ ...OTHER, accountEpoch: 1, driverId: 'workbuddy-ui' }).code, 'conversation_driver_mismatch');
}

console.log('\n[6] 回切不复位，epoch 单调');
{
  clock = '2026-12-07T02:04:00.000Z';
  registry.switchAccount(REF.accountKey, { reason: 'again' });
  eq('第二次切换 epoch=3', registry.account(REF.accountKey).epoch, 3);
  eq('新账号 epoch 不受影响', registry.account('qwen:account-b').epoch, 1);
  eq('同一账号切换两次后旧会话仍 revoked', registry.listConversations(REF.accountKey).conversations.filter((r) => r.status === 'revoked').length, 2);
}

console.log('\n[7] 损坏注册表不静默重置');
{
  const broken = join(TMP, 'broken.json');
  writeFileSync(broken, '{ not json', 'utf8');
  eq('坏 JSON 直接报 corrupt', codeOf(() => new ConversationRegistry({ path: broken, now })), 'conversation_registry_corrupt');
  const badShape = join(TMP, 'bad-shape.json');
  mkdirSync(TMP, { recursive: true });
  writeFileSync(badShape, JSON.stringify({ version: 1, accounts: {}, conversations: [{ accountKey: 'a' }] }), 'utf8');
  eq('坏行直接报 corrupt', codeOf(() => new ConversationRegistry({ path: badShape, now })), 'conversation_registry_corrupt');
}

console.log('\n[8] 控制器集成：冻结进 tasks/results，切换后拒绝旧引用');
{
  const sessionsRoot = join(TMP, 'controller-sessions');
  const notifier = new Notifier({
    channels: [{ type: 'json', path: join(sessionsRoot, 'outbox.jsonl') }],
    outboxPath: join(sessionsRoot, 'outbox.jsonl'),
  });
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'mock-planner', latencyMs: 0 })],
    sessionsRoot,
    notifier,
  });
  const accountKey = 'controller:account-a';
  const ref = {
    driverId: 'mock-planner',
    accountKey,
    conversationId: 'controller-chat-001',
    title: '控制器集成会话',
  };
  const task = {
    title: '冻结会话快照',
    brief: '写一段产物，验证 conversationRef 随任务落盘。',
    acceptance: { minBytes: 1 },
    conversationRef: ref,
  };
  const run = await controller.run({
    objective: 'M2 控制器集成',
    skipDiscussion: true,
    tasks: [task],
    driverId: 'mock-planner',
    pollIntervalMs: 20,
  });
  eq('首次派单成功', run.ok, true);
  eq('内存结果带冻结 epoch', run.results[0].task.conversationRef.accountEpoch, 1);
  const tasksFile = JSON.parse(readFileSync(join(run.session.dir, 'tasks.json'), 'utf8'));
  eq('tasks.json 带冻结 epoch', tasksFile[0].conversationRef.accountEpoch, 1);
  const resultsFile = JSON.parse(readFileSync(join(run.session.dir, 'results.json'), 'utf8'));
  eq('results.json 带冻结 epoch', resultsFile[0].conversationRef.accountEpoch, 1);
  eq('结果带 conversationRef', resultsFile[0].conversationRef.conversationId, ref.conversationId);

  const switched = controller.switchAccount(accountKey, '集成测试切号');
  eq('切换后 epoch=2', switched.epoch, 2);
  const stale = await controller.run({
    objective: 'M2 旧引用',
    skipDiscussion: true,
    tasks: [{ ...task, title: '旧引用任务' }],
    driverId: 'mock-planner',
    pollIntervalMs: 20,
  });
  eq('旧引用派单被拒绝', stale.ok, false);
  eq('阶段标为 conversation', stale.stage, 'conversation');
  eq('错误码为 conversation_stale', stale.errorCode, 'conversation_stale');
  eq('没有执行新任务', existsSync(join(stale.session.dir, 'results.json')), false);
}

try {
  rmSync(TMP, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch (error) {
  console.log(`  ! 临时目录清理失败（不影响断言）：${error?.message ?? error}`);
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} 全部通过：${pass} 项通过，${fail} 项失败`);
if (fail) {
  console.log(`失败项：${failures.join('、')}`);
  process.exit(1);
}
