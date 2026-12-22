#!/usr/bin/env node
/**
 * V2.2 审批身份 B 方案（飞书消息确认码）回归：
 *  - 确认码生成/绑定进 approval.binding
 *  - 回复解析严格匹配「同意/拒绝 + 6 位码」
 *  - 模拟 lark-cli：发送请求、忽略请求消息本身、忽略非审批人/错码/多余文本
 *  - 正确回复批准/拒绝后写 feishu:<open_id>，approval.feishu 状态落盘
 *  - 重启恢复：已发送任务不重复发送，继续轮询
 */
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine } from '../src/formation/task-engine.mjs';
import { FeishuApprovalBridge, parseApprovalReply } from '../src/notify/feishu-approval.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok ${pass}. ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n[1] 回复解析');
ok('纯文本 同意', JSON.stringify(parseApprovalReply('同意 AB12CD')) === JSON.stringify({ decision: 'approve', code: 'AB12CD' }));
ok('JSON text 拒绝', JSON.stringify(parseApprovalReply('{"text":"拒绝 CD34EF"}')) === JSON.stringify({ decision: 'reject', code: 'CD34EF' }));
ok('允许 CLI 发送尾巴', JSON.stringify(parseApprovalReply('同意 AB12CD （由豆包工作发送）')) === JSON.stringify({ decision: 'approve', code: 'AB12CD' }));
ok('多余文字不匹配', parseApprovalReply('我同意 AB12CD') === null);
ok('错误码长度不匹配', parseApprovalReply('同意 ABC') === null);
ok('英文命令不匹配', parseApprovalReply('approve AB12CD') === null);

console.log('\n[2] TaskEngine 确认码与绑定');
const dir = mkdtempSync(join(tmpdir(), 'feishu-approval-'));
const outbox = join(dir, 'out');
const engine = new TaskEngine({
  path: join(dir, 'tasks.json'),
  resultsDir: join(dir, 'results'),
  auditPath: join(dir, 'tasks.jsonl'),
  dispatcher: async (task) => ({ output: `done:${task.taskId}`, summary: 'ok' }),
  defaultTimeoutMs: 5000,
});
const asked = engine.ask({ idempotencyKey: 'first', targetMemberId: 'm1', prompt: '做一个需要审批的修改', requiresApproval: true, requesterId: 'doubao' });
const t1 = asked.task;
ok('waiting_approval 带 6 位确认码', t1.status === 'waiting_approval' && /^[A-HJ-NP-Z2-9]{6}$/.test(t1.approval?.nonce || ''), JSON.stringify(t1.approval));
ok('binding 含 nonce 与 promptSha256', t1.approval?.binding?.nonce === t1.approval?.nonce && /^[0-9a-f]{64}$/.test(t1.approval?.binding?.promptSha256 || ''));

console.log('\n[3] 模拟 lark-cli：发送 + 轮询 + 批准');
const calls = [];
let sentText = '';
let chatMessages = [];
const runner = async (_cliPath, args) => {
  calls.push(args);
  if (args[0] === 'contact' && args[1] === '+get-user') {
    return { ok: true, data: { user: { open_id: 'ou_self' } } };
  }
  if (args[0] === 'im' && args[1] === '+messages-send') {
    const textIdx = args.indexOf('--text');
    sentText = textIdx >= 0 ? args[textIdx + 1] : '';
    chatMessages.push({ message_id: 'om_req', sender: { id: 'ou_self' }, content: sentText, deleted: false });
    return { ok: true, data: { message_id: 'om_req', chat_id: 'oc_test' } };
  }
  if (args[0] === 'im' && args[1] === '+chat-messages-list') {
    return { ok: true, data: { messages: [...chatMessages].reverse() } };
  }
  return { ok: false, error: `unexpected ${args.join(' ')}` };
};
const bridge = new FeishuApprovalBridge({
  engine,
  channels: [{ type: 'feishu', enabled: true, cliPath: 'mock-lark', pollIntervalMs: 1000 }],
  runCli: runner,
  log: () => {},
});
const req = await bridge.request(t1);
ok('发送成功并记录 messageId/chatId', req.ok === true && req.messageId === 'om_req' && req.chatId === 'oc_test', JSON.stringify(req));
ok('发送文本包含任务号与确认码', sentText.includes(t1.taskId) && sentText.includes(t1.approval.nonce) && sentText.includes('同意'));
const stored1 = engine.get(t1.taskId);
ok('approval.feishu 持久化 sent', stored1.approval?.feishu?.status === 'sent' && stored1.approval?.feishu?.messageId === 'om_req' && stored1.approval?.feishu?.chatId === 'oc_test');
ok('发送参数为 user 身份且带幂等键', calls.some((a) => a.includes('--as') && a[a.indexOf('--as') + 1] === 'user' && a.includes('--idempotency-key')));

// 请求消息本身即使内容是「同意 CODE」也不能触发批准
chatMessages = [{ message_id: 'om_req', sender: { id: 'ou_self' }, content: `同意 ${t1.approval.nonce}`, deleted: false }];
let p = await bridge.pollOnce();
ok('忽略请求消息自身', p.decisions === 0 && engine.get(t1.taskId).status === 'waiting_approval', JSON.stringify(p));

// 非审批人
chatMessages.push({ message_id: 'om_evil', sender: { id: 'ou_other' }, content: `同意 ${t1.approval.nonce}`, deleted: false });
p = await bridge.pollOnce();
ok('忽略非审批人回复', p.decisions === 0 && engine.get(t1.taskId).status === 'waiting_approval');

// 错码
chatMessages.push({ message_id: 'om_badcode', sender: { id: 'ou_self' }, content: '同意 ZZZZZZ', deleted: false });
p = await bridge.pollOnce();
ok('忽略错误确认码', p.decisions === 0 && engine.get(t1.taskId).status === 'waiting_approval');

// 正确回复
chatMessages.push({ message_id: 'om_yes', sender: { id: 'ou_self' }, content: `同意 ${t1.approval.nonce}`, deleted: false });
p = await bridge.pollOnce();
await sleep(80);
const done1 = engine.get(t1.taskId);
ok('正确回复后批准并执行成功', p.decisions === 1 && done1.status === 'succeeded' && done1.approval?.status === 'approved', JSON.stringify({ p, status: done1.status, approval: done1.approval }));
ok('审批人记为 feishu:<open_id> 且带版本锁绑定摘要', done1.approval?.by === 'feishu:ou_self' && /^[0-9a-f]{64}$/.test(done1.approval?.bindingDigest || ''), JSON.stringify(done1.approval));
ok('approval.feishu 记录 confirmed', done1.approval?.feishu?.status === 'confirmed' && done1.approval?.feishu?.confirmMessageId === 'om_yes');
ok('同一消息重复轮询不再重复审批', (await bridge.pollOnce()).decisions === 0);

console.log('\n[4] 拒绝路径');
const asked2 = engine.ask({ idempotencyKey: 'second', targetMemberId: 'm1', prompt: '需要拒绝的任务', requiresApproval: true, requesterId: 'doubao' });
const t2 = asked2.task;
await bridge.request(t2);
chatMessages.push({ message_id: 'om_no', sender: { id: 'ou_self' }, content: `拒绝 ${t2.approval.nonce}`, deleted: false });
p = await bridge.pollOnce();
const done2 = engine.get(t2.taskId);
ok('拒绝回复 → cancelled / APPROVAL_REJECTED', p.decisions === 1 && done2.status === 'cancelled' && done2.error?.code === 'APPROVAL_REJECTED' && done2.approval?.by === 'feishu:ou_self', JSON.stringify({ p, status: done2.status, err: done2.error, approval: done2.approval }));

console.log('\n[5] 重启恢复：已发送任务不重复发消息');
const asked3 = engine.ask({ idempotencyKey: 'third', targetMemberId: 'm1', prompt: '重启恢复测试', requiresApproval: true, requesterId: 'doubao' });
const t3 = asked3.task;
await bridge.request(t3);
engine.recordApprovalChannel(t3.taskId, { channel: 'feishu', status: 'sent', messageId: 'om_req3', chatId: 'oc_test', sentAt: new Date().toISOString() });
let sends = 0;
const runner2 = async (_cli, args) => {
  if (args[0] === 'im' && args[1] === '+messages-send') { sends++; return { ok: true, data: { message_id: 'om_should_not', chat_id: 'oc_test' } }; }
  if (args[0] === 'im' && args[1] === '+chat-messages-list') { return { ok: true, data: { messages: [{ message_id: 'om_yes3', sender: { id: 'ou_self' }, content: `同意 ${t3.approval.nonce}`, deleted: false }] } }; }
  if (args[0] === 'contact') return { ok: true, data: { user: { open_id: 'ou_self' } } };
  return { ok: false, error: 'unexpected' };
};
const bridge2 = new FeishuApprovalBridge({
  engine,
  channels: [{ type: 'feishu', enabled: true, cliPath: 'mock-lark', pollIntervalMs: 1000 }],
  runCli: runner2,
  log: () => {},
});
bridge2.start();
await sleep(30);
const p3 = await bridge2.pollOnce();
await sleep(60);
const done3 = engine.get(t3.taskId);
bridge2.close();
bridge.close();
ok('start 不重复发送已投递任务', sends === 0);
ok('恢复后能通过轮询批准', p3.decisions === 1 && done3.status === 'succeeded' && done3.approval?.by === 'feishu:ou_self', JSON.stringify({ p3, status: done3.status, approval: done3.approval }));

console.log('\n[6] lark-cli 不可用时的降级与限频');
const dir2 = mkdtempSync(join(tmpdir(), 'feishu-approval-degraded-'));
const engine2 = new TaskEngine({
  path: join(dir2, 'tasks.json'),
  resultsDir: join(dir2, 'results'),
  auditPath: join(dir2, 'tasks.jsonl'),
  dispatcher: async (task) => ({ output: `done:${task.taskId}`, summary: 'ok' }),
  defaultTimeoutMs: 5000,
});
let lookupCalls = 0;
const logs = [];
const bridge3 = new FeishuApprovalBridge({
  engine: engine2,
  channels: [{ type: 'feishu', enabled: true, cliPath: 'mock-lark', pollIntervalMs: 1000 }],
  runCli: async (_cli, args) => {
    if (args[0] === 'contact') { lookupCalls++; return { ok: false, error: 'lark-cli config not_configured' }; }
    return { ok: false, error: 'unexpected' };
  },
  log: (e) => logs.push(e),
});
const idle = await bridge3.pollOnce();
ok('空闲轮询不调用 lark-cli', idle.checked === 0 && lookupCalls === 0, JSON.stringify({ idle, lookupCalls }));
const a4 = engine2.ask({ idempotencyKey: 'd4', targetMemberId: 'm1', prompt: '降级一', requiresApproval: true, requesterId: 'doubao' });
const a5 = engine2.ask({ idempotencyKey: 'd5', targetMemberId: 'm1', prompt: '降级二', requiresApproval: true, requesterId: 'doubao' });
const r4 = await bridge3.request(a4.task);
const r5 = await bridge3.request(a5.task);
const failedLogs = logs.filter((e) => e.action === 'feishu-approval-self-lookup-failed');
ok('凭据缺失时请求明确失败但不崩', r4.ok === false && r5.ok === false);
ok('自查找失败后退避，不重复调用/刷日志', lookupCalls === 1 && failedLogs.length === 1, JSON.stringify({ lookupCalls, logCount: failedLogs.length }));

console.log('\n[7] P1-1 飞书通道推送任意文本（协作邀请）');
const beforeCalls = calls.length;
const pushed = await bridge.sendText('【Agent 工作台协作邀请】邀请 inv-test-1', { idempotencyKey: 'invite-inv-test-1' });
const sendArgs = calls.slice(beforeCalls).find((a) => a[0] === 'im' && a[1] === '+messages-send') || [];
ok('sendText 通过 lark-cli im +messages-send 发送并返回 messageId/chatId', pushed.ok === true && pushed.messageId === 'om_req' && pushed.chatId === 'oc_test', JSON.stringify(pushed));
ok('sendText 带 --text 与 --idempotency-key', sendArgs.includes('--text') && sendArgs[sendArgs.indexOf('--text') + 1].includes('协作邀请') && sendArgs.includes('--idempotency-key') && sendArgs[sendArgs.indexOf('--idempotency-key') + 1] === 'invite-inv-test-1', JSON.stringify(sendArgs));
const pushedFail = await bridge3.sendText('邀请失败用例', { idempotencyKey: 'invite-fail-1' });
ok('凭据缺失时 sendText 明确失败不崩、不伪造成功', pushedFail.ok === false && /not_configured|无法解析飞书用户 open_id/.test(String(pushedFail.error || '')), JSON.stringify(pushedFail));

console.log('\n[8] P1-5 桌面启动长期凭据：channel.envFile 解析并传给 lark-cli 子进程');
{
  const envDir = mkdtempSync(join(tmpdir(), 'feishu-env-'));
  const envFile = join(envDir, 'lark.env');
  writeFileSync(envFile, '# comment\nLARK_APP_ID="app_test_123"\nLARK_APP_SECRET=secret_xyz\nINVALID LINE\n', 'utf8');
  let seenOpts = null;
  const envBridge = new FeishuApprovalBridge({
    engine: engine2,
    channels: [{ type: 'feishu', enabled: true, cliPath: 'mock-lark', userId: 'ou_env', envFile }],
    runCli: async (_cli, args, opts) => { seenOpts = opts; return { ok: true, data: { message_id: 'om_env', chat_id: 'oc_env' } }; },
  });
  const envRes = await envBridge.sendText('env test', { idempotencyKey: 'env-1' });
  ok('P1-5 envFile 解析为子进程 env，且结果不回显凭据值', envRes.ok === true && seenOpts?.env?.LARK_APP_ID === 'app_test_123' && seenOpts?.env?.LARK_APP_SECRET === 'secret_xyz' && !JSON.stringify(envRes).includes('secret_xyz'), JSON.stringify({ env: seenOpts?.env, res: envRes }));
  envBridge.close();
}

console.log(`\nFEISHU_APPROVAL_RESULT pass=${pass} fail=${fail}`);
if (fail) { console.log('FAILED:', failures.join(' | ')); process.exit(1); }