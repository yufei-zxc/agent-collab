#!/usr/bin/env node
/**
 * 回报段（需求 A）与 BLOCKED 阻塞态（需求 B）验收。
 *
 * 要证明的是：
 *  A. brief 里真的下发了回报要求；产物缺回报段只记 warning，**验收判定一个字都没变**；
 *  B. 产物含 BLOCKED: 判为 blocked 而非 failed/rejected，reason 取原文，
 *     **不触发额度熔断**，账本有 task.blocked，/api/session 与 summary 看得到；
 *  C. done/failed/pending/rejected 语义不变。
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verify, detectBlocked, hasReportSection, BLOCKED_RE } from '../src/protocol/verifier.mjs';
import { buildPrompt, REPORT_PROMPT_LINES } from '../src/drivers/driverUtils.mjs';
import { TASK_STATUS } from '../src/protocol/task.mjs';
import { CollabController, serializeResult } from '../src/controller/CollabController.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { summarizeSession } from '../src/panel/server.mjs';

let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const TMP = mkdtempSync(join(tmpdir(), 'blocked-'));
const w = (name, text) => { const p = join(TMP, name); writeFileSync(p, text, 'utf8'); return p; };

console.log('\n[1] 需求A：brief 下发回报要求');
{
  const p = buildPrompt({ brief: '写点东西', outputPath: 'C:/x/a.md', acceptance: { minBytes: 20 } });
  ok('brief 含「## 回报」', p.includes('## 回报'), p);
  ok('brief 含「结论：」', p.includes('结论：'));
  ok('brief 含「遗留：」', p.includes('遗留：'));
  ok('brief 含「无」的兜底说法', p.includes('没有就写 无'));
  ok('brief 告知 BLOCKED 出口', p.includes('BLOCKED:'));
  ok('原有产物要求未被挤掉', p.includes('必须真实创建该文件') && p.includes('20 字节'));
  ok('回报段在 brief 末尾', p.trimEnd().endsWith(REPORT_PROMPT_LINES.at(-1)));
  const doubaoSrc = readFileSync(new URL('../src/drivers/DoubaoDriver.mjs', import.meta.url), 'utf8');
  ok('豆包 driver 复用同一份文案', doubaoSrc.includes('REPORT_PROMPT_LINES'));
}

console.log('\n[2] BLOCKED 识别（大小写/行首空白/原因取原文）');
for (const [text, want] of [
  ['BLOCKED: 缺少输入文件', '缺少输入文件'],
  ['blocked: 小写也认', '小写也认'],
  ['BlOcKeD: 混合大小写', '混合大小写'],
  ['   BLOCKED: 前面有空白', '前面有空白'],
  ['\tBLOCKED:\t制表符空白', '制表符空白'],
  ['前言\n\nBLOCKED: 不在首行\n后记', '不在首行'],
]) ok(`识别「${text.split('\n').filter(Boolean).at(-1)}」`, detectBlocked(text).reason === want, JSON.stringify(detectBlocked(text)));
ok('冒号后为空时取下一非空行', detectBlocked('BLOCKED:\n\n真正的原因在这').reason === '真正的原因在这');
ok('完全没原因时给兜底', detectBlocked('BLOCKED:').reason === '成员声明阻塞（未写原因）');
for (const s of ['', '没有阻塞', 'BLOCKED 没有冒号', 'xBLOCKED: 前缀粘连', '正文提到 BLOCKED: 但不在行首']) {
  ok(`不误判「${s || '(空)'}」`, detectBlocked(s).blocked === false, JSON.stringify(detectBlocked(s)));
}
ok('BLOCKED_RE 带 i 与 m 标志', BLOCKED_RE.flags.includes('i') && BLOCKED_RE.flags.includes('m'));

console.log('\n[3] 回报段识别');
ok('认「## 回报」', hasReportSection('正文\n\n## 回报\n结论：好了\n遗留：无'));
ok('认缩进与多级标题', hasReportSection('  ### 回报\n'));
ok('缺段判为缺失', !hasReportSection('正文\n结论：好了'));
ok('正文里提到不算一节', !hasReportSection('我们要写 ## 回报 这一节'));

console.log('\n[4] 需求A硬要求：缺回报段不动验收判定');
{
  const good = w('ok.md', '足够长的正文内容用于通过体积检查啊啊啊');
  const task = { outputPath: good, acceptance: { minBytes: 10 } };
  const r = verify(task);
  ok('缺回报段仍然验收通过', r.ok === true, r.verdict);
  ok('缺回报段被标记 reportMissing', r.reportMissing === true);
  ok('checks 里没有混入回报检查', !r.checks.some((c) => /回报/.test(c.name)), JSON.stringify(r.checks.map((c) => c.name)));
  const withReport = w('ok2.md', '足够长的正文内容用于通过体积检查啊啊啊\n\n## 回报\n结论：好了\n遗留：无');
  const r2 = verify({ ...task, outputPath: withReport });
  ok('带回报段也通过', r2.ok === true);
  ok('带回报段 reportMissing=false', r2.reportMissing === false);
  // 只比「检查项名 + 通过与否」：detail 里带字节数，两个文件长度不同本来就不该相等。
  const verdictShape = (r) => JSON.stringify(r.checks.map((c) => [c.name, c.ok]));
  ok('两者判定项完全一致（判定没被动过）',
    verdictShape(r) === verdictShape(r2), `${verdictShape(r)} vs ${verdictShape(r2)}`);
  const short = w('short.md', '短');
  const r3 = verify({ outputPath: short, acceptance: { minBytes: 100 } });
  ok('该失败的照样失败', r3.ok === false);
  ok('失败时仍标 reportMissing', r3.reportMissing === true);
}

console.log('\n[5] verifier 层：BLOCKED 不污染 acceptance');
{
  const p = w('b.md', '干到一半\nBLOCKED: 输入文件不存在\n');
  const r = verify({ outputPath: p, acceptance: { minBytes: 5 } });
  ok('blocked=true', r.blocked === true);
  ok('blockedReason 取原文', r.blockedReason === '输入文件不存在', r.blockedReason);
  ok('acceptance 本身仍按原判据通过', r.ok === true, r.verdict);
  ok('checks 里没有 BLOCKED 项', !r.checks.some((c) => /BLOCKED/i.test(c.name)));
  const miss = verify({ outputPath: join(TMP, 'nope.md'), acceptance: {} });
  ok('产物不存在时 blocked=false', miss.blocked === false);
  ok('产物不存在时字段齐全', miss.blockedReason === null && miss.reportMissing === false);
}

console.log('\n[6] 端到端：真 CollabController 判 blocked 且不熔断');
const mkDriver = (id, text, caps = { 'file-write': 0.9 }) => ({
  id, kind: 'mock', cost: 1, capabilities: caps,
  async health() { return { ok: true }; },
  async assign(task) { writeFileSync(task.outputPath, text, 'utf8'); return { taskId: task.taskId, driverId: id }; },
  async readResult() { return { status: 'done' }; },
  async abort() {},
});
{
  const dir = join(TMP, 'e2e');
  const events = [];
  const drv = mkDriver('blocked-mock', '做了一半做不下去\nBLOCKED: 依赖的接口还没上线\n');
  const ctl = new CollabController({
    drivers: [drv], sessionsRoot: dir,
    notifier: new Notifier({ channels: [{ type: 'json', path: join(dir, 'outbox.jsonl') }], outboxPath: join(dir, 'outbox.jsonl') }),
    onEvent: (e) => events.push(e),
  });
  const mkTask = (id) => ({ taskId: id, title: '接口联调', brief: '联调', requiredCapabilities: ['file-write'], acceptance: { minBytes: 5 } });
  const out = await ctl.run({ objective: '阻塞验收', sessionLabel: 'b1', skipDiscussion: true, tasks: [mkTask('t1')] });
  const r = out.results[0];
  ok('status = blocked', r.status === 'blocked', r.status);
  ok('accepted = false', r.accepted === false);
  ok('reason 取 BLOCKED 原文', r.reason === '依赖的接口还没上线', r.reason);
  ok('TASK_STATUS.BLOCKED 常量存在', TASK_STATUS.BLOCKED === 'blocked');
  ok('**没有触发熔断**', ctl.circuit.isTripped('blocked-mock') === false);
  ok('没有 circuit-tripped 事件', !events.some((e) => e.type === 'driver.circuit-tripped'));
  ok('发出了 task.blocked 事件', events.some((e) => e.type === 'task.blocked'));
  ok('task.blocked 事件带 reason', events.find((e) => e.type === 'task.blocked')?.reason === '依赖的接口还没上线');

  const ledger = readFileSync(join(out.session.dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok('账本有 task.blocked', ledger.some((e) => e.step === 'task.blocked'));
  ok('账本 task.blocked 带 reason', ledger.find((e) => e.step === 'task.blocked')?.reason === '依赖的接口还没上线');
  ok('账本有回报缺失 warning', ledger.some((e) => e.step === 'artifact.report-format-missing' && e.level === 'warning'));
  ok('账本没有 driver.circuit-tripped', !ledger.some((e) => e.step === 'driver.circuit-tripped'));

  const results = JSON.parse(readFileSync(join(out.session.dir, 'results.json'), 'utf8'));
  ok('results.json 里 status=blocked', results[0].status === 'blocked');
  ok('results.json 里 reason 可见', results[0].reason === '依赖的接口还没上线');
  ok('serializeResult 保留 blocked', serializeResult(r).status === 'blocked');

  const api = summarizeSession(out.session.dir);
  ok('/api/session 数据源 counts.blocked=1', api.counts.blocked === 1, JSON.stringify(api.counts));
  ok('blocked 不混进 failed', api.counts.failed === 0, JSON.stringify(api.counts));
  ok('blocked 不算 accepted', api.counts.accepted === 0);
  const summary = readFileSync(join(out.session.dir, 'summary.md'), 'utf8');
  ok('summary 表格里有 blocked', summary.includes('| blocked |'), summary.slice(0, 400));
  ok('summary 有阻塞小节', summary.includes('## 阻塞'));
  ok('summary 里能看到原因原文', summary.includes('依赖的接口还没上线'));

  // 阻塞之后，同一个成员仍可被路由选中（证明真没被罚）
  ok('阻塞后预览仍选中该成员', ctl.previewRoute(mkTask('t2')).picked?.driver.id === 'blocked-mock');
}

console.log('\n[7] 既有状态语义不变');
{
  const dir = join(TMP, 'regress');
  const cases = [
    ['done-mock', '正常完成的正文内容足够长\n\n## 回报\n结论：好了\n遗留：无', 'done', true],
    ['reject-mock', '短', 'rejected', false],
  ];
  for (const [id, text, wantStatus, wantAccepted] of cases) {
    const ctl = new CollabController({
      drivers: [mkDriver(id, text)], sessionsRoot: join(dir, id),
      notifier: new Notifier({ channels: [{ type: 'json', path: join(dir, id, 'o.jsonl') }], outboxPath: join(dir, id, 'o.jsonl') }),
      onEvent: () => {},
    });
    const out = await ctl.run({
      objective: '回归', sessionLabel: id, skipDiscussion: true,
      tasks: [{ taskId: 't', title: 'T', brief: 'B', requiredCapabilities: ['file-write'], acceptance: { minBytes: 20 } }],
    });
    const r = out.results[0];
    ok(`${id} → ${wantStatus}`, r.status === wantStatus, `${r.status} / ${r.reason}`);
    ok(`${id} accepted=${wantAccepted}`, r.accepted === wantAccepted);
  }
  // 失败态仍然照常熔断（额度类），证明 B 没有把熔断整体关掉
  const brokeDir = join(dir, 'broke');
  const ctl = new CollabController({
    drivers: [{
      id: 'broke', kind: 'mock', cost: 1, capabilities: { 'file-write': 0.9 },
      async health() { return { ok: true }; },
      async assign() { throw new Error('积分不足'); },
      async readResult() { return { status: 'failed' }; },
      async abort() {},
    }],
    sessionsRoot: brokeDir,
    notifier: new Notifier({ channels: [{ type: 'json', path: join(brokeDir, 'o.jsonl') }], outboxPath: join(brokeDir, 'o.jsonl') }),
    onEvent: () => {},
  });
  await ctl.run({ objective: '熔断回归', sessionLabel: 'bk', skipDiscussion: true, tasks: [{ taskId: 't', title: 'T', brief: 'B', requiredCapabilities: ['file-write'], acceptance: { minBytes: 1 } }] });
  ok('额度失败仍然熔断（B 没关掉熔断）', ctl.circuit.isTripped('broke'));
}

console.log('\n[8] BLOCKED 优先于验收结果，但不改写 acceptance');
{
  const dir = join(TMP, 'prec');
  // 产物同时含 BLOCKED 且体积不达标：应判 blocked，而不是 rejected
  const ctl = new CollabController({
    drivers: [mkDriver('prec-mock', 'BLOCKED: 权限不够')],
    sessionsRoot: dir,
    notifier: new Notifier({ channels: [{ type: 'json', path: join(dir, 'o.jsonl') }], outboxPath: join(dir, 'o.jsonl') }),
    onEvent: () => {},
  });
  const out = await ctl.run({
    objective: '优先级', sessionLabel: 'p1', skipDiscussion: true,
    tasks: [{ taskId: 't', title: 'T', brief: 'B', requiredCapabilities: ['file-write'], acceptance: { minBytes: 9999 } }],
  });
  const r = out.results[0];
  ok('验收不达标 + BLOCKED → blocked', r.status === 'blocked', r.status);
  ok('reason 仍是 BLOCKED 原文', r.reason === '权限不够', r.reason);
  ok('verification.ok 仍如实为 false', r.verification?.ok === false);
  ok('仍不熔断', !ctl.circuit.isTripped('prec-mock'));
}

rmSync(TMP, { recursive: true, force: true });
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：${failures.join(' / ')}`);
  console.log(`通过 ${pass} 项`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
process.exit(0);