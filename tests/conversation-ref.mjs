#!/usr/bin/env node
/**
 * 会话绑定（M1）：任务协议字段与结果快照。
 *
 * 只测会真出错的地方：
 *  - 不填 conversationRef 时保持旧行为（null，新建会话）；
 *  - 填了必须完整，缺少 driverId/accountKey/conversationId 直接拒绝；
 *  - title 只用于展示，缺省回落到 conversationId，不能拿标题冒充 ID；
 *  - 结果序列化必须带上冻结后的 conversationRef。
 */
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeTask, TaskProtocolError } from '../src/protocol/task.mjs';
import { serializeResult } from '../src/controller/CollabController.mjs';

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
function throws(name, fn, field = 'conversationRef') {
  try {
    fn();
    ok(name, false, '没有抛错');
  } catch (error) {
    const hit = error instanceof TaskProtocolError && error.field === field;
    ok(name, hit, `实际抛：${error?.name}: ${error?.message}; field=${error?.field}`);
  }
}

const OUT = join(tmpdir(), 'conversation-ref-test', 'out.md');
const BASE = { title: '测试任务', brief: '写一句话', outputPath: OUT, acceptance: { minBytes: 1 } };
const REF = {
  driverId: 'workbuddy-ui',
  accountKey: 'work-account-a@example.com',
  conversationId: 'chat-20261207-001',
  title: '会议厅-账号A',
};

console.log('\n[1] 默认与合法形状');
{
  eq('不填 conversationRef 保持旧行为', normalizeTask(BASE).conversationRef, null);
  eq('空字符串按未填处理', normalizeTask({ ...BASE, conversationRef: '' }).conversationRef, null);
  eq('合法四元组保留（未给 epoch 时为 null）', normalizeTask({ ...BASE, conversationRef: REF }).conversationRef, {
    driverId: REF.driverId,
    accountKey: REF.accountKey,
    conversationId: REF.conversationId,
    accountEpoch: null,
    title: REF.title,
  });
  eq(
    'accountEpoch 保留',
    normalizeTask({ ...BASE, conversationRef: { ...REF, accountEpoch: 3 } }).conversationRef.accountEpoch,
    3,
  );
  eq(
    'title 缺省回落到 conversationId',
    normalizeTask({ ...BASE, conversationRef: { ...REF, title: undefined } }).conversationRef.title,
    REF.conversationId,
  );
  eq(
    '只保留白名单字段',
    Object.keys(normalizeTask({ ...BASE, conversationRef: { ...REF, extra: 'drop' } }).conversationRef).sort(),
    ['accountEpoch', 'accountKey', 'conversationId', 'driverId', 'title'],
  );
  eq(
    '中文标题允许空格',
    normalizeTask({ ...BASE, conversationRef: { ...REF, title: '账号 A · 会议厅' } }).conversationRef.title,
    '账号 A · 会议厅',
  );
  eq('preferredDriverId 保留', normalizeTask({ ...BASE, preferredDriverId: 'workbuddy-ui' }).preferredDriverId, 'workbuddy-ui');
  eq('preferredDriverId 空值归 null', normalizeTask(BASE).preferredDriverId, null);
}

console.log('\n[2] 坏形状必须拒绝');
{
  throws('数组不是对象', () => normalizeTask({ ...BASE, conversationRef: [] }));
  throws('缺 driverId', () => normalizeTask({ ...BASE, conversationRef: { ...REF, driverId: '' } }));
  throws('缺 accountKey', () => normalizeTask({ ...BASE, conversationRef: { ...REF, accountKey: '' } }));
  throws('缺 conversationId', () => normalizeTask({ ...BASE, conversationRef: { ...REF, conversationId: '  ' } }));
  throws('driverId 带空白', () => normalizeTask({ ...BASE, conversationRef: { ...REF, driverId: 'work buddy' } }));
  throws('conversationId 带换行', () => normalizeTask({ ...BASE, conversationRef: { ...REF, conversationId: 'chat\n001' } }));
  throws('title 带换行', () => normalizeTask({ ...BASE, conversationRef: { ...REF, title: '标题\n第二行' } }));
  throws('conversationId 超长', () => normalizeTask({ ...BASE, conversationRef: { ...REF, conversationId: 'x'.repeat(201) } }));
  throws('accountEpoch 为 0', () => normalizeTask({ ...BASE, conversationRef: { ...REF, accountEpoch: 0 } }));
  throws('accountEpoch 为小数', () => normalizeTask({ ...BASE, conversationRef: { ...REF, accountEpoch: 1.5 } }));
  throws('accountEpoch 为字符串', () => normalizeTask({ ...BASE, conversationRef: { ...REF, accountEpoch: '1' } }));
  throws('preferredDriverId 带空白', () => normalizeTask({ ...BASE, preferredDriverId: 'workbuddy ui' }), 'preferredDriverId');
  throws('preferredDriverId 不是字符串', () => normalizeTask({ ...BASE, preferredDriverId: 123 }), 'preferredDriverId');
}

console.log('\n[3] 结果快照');
{
  const task = normalizeTask({ ...BASE, conversationRef: REF });
  const result = serializeResult({ task, status: 'done', accepted: true, driverId: 'workbuddy-ui' });
  eq('结果带冻结后的 conversationRef', result.conversationRef, task.conversationRef);
  eq('没有会话时结果为 null', serializeResult({ task: normalizeTask(BASE), status: 'done' }).conversationRef, null);
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} 全部通过：${pass} 项通过，${fail} 项失败`);
if (fail) {
  console.log(`失败项：${failures.join('、')}`);
  process.exit(1);
}
