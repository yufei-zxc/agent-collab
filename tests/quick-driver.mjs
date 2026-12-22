#!/usr/bin/env node
/**
 * WorkBuddyDriver / DoubaoDriver inlineCapture 离线验收（假 CDP 会话，不打真实 GUI）。
 *
 * 只测会真出错的地方：
 *  - 发送后轮询页面标记，done 压过 working，抓到新增文本（提示词回显+回复）；
 *  - 写入失败/发送未生效/超时 → ok:false 带原因；
 *  - 绑定会话打不开 → ok:false；
 *  - 返回的新增文本能被 lastActionObject 取出助手回复（跳过示例）；
 *  - Doubao：SPA 导航后输入框延迟挂载 → 轮询等待而不是误判失败（2026-12-14 真机复测回归）。
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkBuddyDriver } from '../src/drivers/WorkBuddyDriver.mjs';
import { DoubaoDriver } from '../src/drivers/DoubaoDriver.mjs';
import { lastActionObject } from '../src/room/index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)} ≠ 期望 ${JSON.stringify(expected)}`);
}

const TMP = mkdtempSync(join(tmpdir(), 'quick-driver-'));
const SEL = join(TMP, 'sel.json');
writeFileSync(SEL, JSON.stringify({
  _status: 'calibrated',
  name: 'FakeWB',
  endpoint: 'http://127.0.0.1:9999',
  target: { type: 'page', urlIncludes: [] },
  ui: { composer: '#composer', sendKey: 'Enter', sendButton: { ariaLabel: '发送' }, conversationCard: '.card', conversationSelectedClass: '_sel_' },
  markers: { working: ['正在生成'], done: ['已完成'] },
  timing: { afterClickMs: 5, afterInsertMs: 5, afterSendMs: 5, pollIntervalMs: 5, hardTimeoutMs: 60000 },
}, null, 2), 'utf8');

const PROMPT = '议题：测试\n你是 甲（座位 1），第 1 轮。快聊。\n形状：{"action":"speak","content":"你的发言"}\n只输出一个 JSON 对象。';
const REPLY = '{"action":"speak","content":"甲的真实回复"}';

// 假会话：发送后正文先回显提示词+working，第 2 次轮询起追加回复+done
function makeSession({ sendWorks = true, writeWorks = true, replyMode = 'done' } = {}) {
  const state = { composer: '', body: '历史正文', sent: false, polls: 0 };
  return {
    state,
    evaluate: async (expr) => {
      if (expr.includes('Boolean(')) return true;
      if (expr.includes('innerText')) return state.composer;
      return null;
    },
    insertTextInto: async (_sel, text) => { state.composer = writeWorks ? text : ''; },
    pressKey: async () => {
      if (!sendWorks) return; // 发送未生效：指令仍留在输入框
      state.body += state.composer;
      state.composer = '';
      state.sent = true;
    },
    clickByLabel: async () => ({ ok: sendWorks }),
    bodyText: async () => {
      if (state.sent) {
        state.polls += 1;
        if (state.polls >= 2) {
          if (replyMode === 'done') state.body = `历史正文${PROMPT}\n${REPLY}\n已完成`;
          else if (replyMode === 'stable') state.body = `历史正文${PROMPT}\n${REPLY}`; // 无 done 标记，靠稳定+长度
          // replyMode==='hang'：永远只有 working，不追加回复
          else state.body = `历史正文${PROMPT}\n正在生成`;
        } else {
          state.body = `历史正文${PROMPT}\n正在生成`;
        }
      }
      return state.body;
    },
    url: async () => 'file:///fake',
    navigate: async (u) => u,
    close: () => {},
  };
}

function driverWith(session) {
  return new WorkBuddyDriver({ selectorsPath: SEL, connect: async (sel) => ({ session, sel, target: {} }) });
}

console.log('\n[1] done 标记 → 抓到新增文本，lastActionObject 取出真实回复');
{
  const session = makeSession({ replyMode: 'done' });
  const d = driverWith(session);
  const r = await d.inlineCapture({ prompt: PROMPT, timeoutMs: 5000, pollMs: 5 });
  ok('ok', r.ok === true, r.reason);
  ok('新增文本含回复', (r.text ?? '').includes(REPLY));
  ok('新增文本不含历史正文前缀', !(r.text ?? '').startsWith('历史正文'));
  const a = lastActionObject(r.text);
  ok('提取命中', a.ok);
  eq('取真实回复而非示例', a.action.content, '甲的真实回复');
  ok('elapsedMs 有值', r.elapsedMs >= 0);
}

console.log('\n[2] 无 done 标记但 working 消失+文本稳定 → 也判完成');
{
  const session = makeSession({ replyMode: 'stable' });
  const d = driverWith(session);
  const r = await d.inlineCapture({ prompt: PROMPT, timeoutMs: 5000, pollMs: 5 });
  ok('ok（稳定+长度兜底）', r.ok === true, r.reason);
  ok('含回复', (r.text ?? '').includes(REPLY));
}

console.log('\n[3] 写入失败 → ok:false');
{
  const session = makeSession({ writeWorks: false });
  const d = driverWith(session);
  const r = await d.inlineCapture({ prompt: PROMPT, timeoutMs: 2000, pollMs: 5 });
  ok('not ok', r.ok === false);
  ok('原因含写入失败', /写入失败/.test(r.reason ?? ''), r.reason);
}

console.log('\n[4] 发送未生效（指令仍在输入框、无 working）→ ok:false');
{
  const session = makeSession({ sendWorks: false });
  const d = driverWith(session);
  const r = await d.inlineCapture({ prompt: PROMPT, timeoutMs: 2000, pollMs: 5 });
  ok('not ok', r.ok === false);
  ok('原因含发送未生效', /发送未生效/.test(r.reason ?? ''), r.reason);
}

console.log('\n[5] 一直 working 不回复 → 超时 ok:false');
{
  const session = makeSession({ replyMode: 'hang' });
  const d = driverWith(session);
  const r = await d.inlineCapture({ prompt: PROMPT, timeoutMs: 120, pollMs: 10 });
  ok('not ok（超时）', r.ok === false);
  ok('原因含超时', /超时/.test(r.reason ?? ''), r.reason);
}

// ---- DoubaoDriver：导航后输入框延迟挂载的回归（真机复测 2026-12-14 踩到的竞态） ----
const SEL_DB = join(TMP, 'sel-doubao.json');
writeFileSync(SEL_DB, JSON.stringify({
  endpoint: 'http://127.0.0.1:9998',
  target: { type: 'page', urlIncludes: ['doubao-chat/chat'] },
  chat: { inputSelector: '.ProseMirror', sendButton: { ariaLabel: '发送' }, workingMarkers: ['正在工作中'], doneMarkers: ['已完成'] },
  timing: { afterInsertMs: 5, afterSendMs: 5, pollIntervalMs: 5, inputWaitMs: 1000, inputPollMs: 10 },
}, null, 2), 'utf8');

// 假豆包会话：导航后输入框过 inputDelayMs 才挂载；发送后第 2 次轮询追加回复+done
function makeDoubaoSession({ inputDelayMs = 0, neverInput = false, startUrl = 'chrome://doubao-chat/chat/aaa' } = {}) {
  const state = { url: startUrl, inputReadyAt: Date.now() + inputDelayMs, composer: '', body: '历史正文', sent: false, polls: 0 };
  return {
    state,
    url: async () => state.url,
    navigate: async (u) => { state.url = u; state.inputReadyAt = Date.now() + inputDelayMs; return u; },
    evaluate: async (expr) => {
      if (expr.includes('Boolean(')) return !neverInput && Date.now() >= state.inputReadyAt;
      if (expr.includes('innerText')) return state.composer;
      return null;
    },
    insertTextInto: async (_sel, text) => { state.composer = text; },
    clickByLabel: async () => { state.body += state.composer; state.composer = ''; state.sent = true; return { ok: true }; },
    bodyText: async () => {
      if (state.sent) {
        state.polls += 1;
        state.body = state.polls >= 2 ? `历史正文${PROMPT}\n${REPLY}\n已完成` : `历史正文${PROMPT}\n正在工作中`;
      }
      return state.body;
    },
    close: () => {},
  };
}
function doubaoWith(session) {
  return new DoubaoDriver({ selectorsPath: SEL_DB, connect: async (sel) => ({ session, sel, target: {} }) });
}
const REF = { driverId: 'doubao', accountKey: 'doubao', conversationId: 'bbb' };

console.log('\n[6] Doubao：导航后输入框延迟 120ms 挂载 → 轮询等到，快聊成功（修复前必失败）');
{
  const session = makeDoubaoSession({ inputDelayMs: 120 });
  const d = doubaoWith(session);
  const r = await d.inlineCapture({ prompt: PROMPT, conversationRef: REF, timeoutMs: 5000, pollMs: 5 });
  ok('ok（等到输入框）', r.ok === true, r.reason);
  ok('含回复', (r.text ?? '').includes(REPLY));
  const a = lastActionObject(r.text ?? '');
  ok('提取命中', a.ok);
  eq('取真实回复', a.action?.content, '甲的真实回复');
}

console.log('\n[7] Doubao：输入框始终不出现 → 等到超时才判失败，原因明确');
{
  const session = makeDoubaoSession({ neverInput: true });
  const d = doubaoWith(session);
  const r = await d.inlineCapture({ prompt: PROMPT, timeoutMs: 2000, pollMs: 5 });
  ok('not ok', r.ok === false);
  ok('原因含输入框', /输入框/.test(r.reason ?? ''), r.reason);
}

console.log('\n[8] Doubao：已在绑定对话（already 路径）但输入框还在渲染 → 也等到');
{
  const session = makeDoubaoSession({ inputDelayMs: 120, startUrl: 'chrome://doubao-chat/chat/bbb' });
  const d = doubaoWith(session);
  const r = await d.inlineCapture({ prompt: PROMPT, conversationRef: REF, timeoutMs: 5000, pollMs: 5 });
  ok('ok（already 路径也等）', r.ok === true, r.reason);
  ok('含回复', (r.text ?? '').includes(REPLY));
}

console.log(`\n${fail === 0 ? 'PASS 全部通过' : 'FAIL 有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);