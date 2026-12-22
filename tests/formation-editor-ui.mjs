#!/usr/bin/env node
/**
 * V3.0 P3-03/06/08 配队编辑器真实 UI 回归（headless Chrome + CDP，隔离 config/sessions/MockDriver）。
 * 验证：手动自由搭配保留、游戏式皮肤已移除、键盘/按钮/拖拽排序、智能推荐只读→人工接受→填入同一草稿→保存同一 API、
 * 拒绝推荐不改草稿、独立开关关闭后手动配队可用、自定义职位权限表单中文标签与混合权限提示。
 * 跑法：node tests/formation-editor-ui.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import net from 'node:net';

import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';
import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = join(HERE, '..', 'docs', 'V3.0', 'evidence_stage3', 'screenshots');
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolvePort, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolvePort(port)); });
});
let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'v3-editor-ui-'));
const SESSIONS = join(TMP, 'sessions'); const CONFIG = join(TMP, 'config');
mkdirSync(join(CONFIG, 'dynamic'), { recursive: true }); mkdirSync(SESSIONS, { recursive: true });
const SPECS = [
  { id: 'mock-a', name: '开发主力 A', kind: 'mock', enabled: true, capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9, analysis: 0.85, planning: 0.8, 'code-review': 0.8, testing: 0.8, 'document-writing': 0.8 } },
  { id: 'mock-b', name: '执行助手 B', kind: 'mock', enabled: true, capabilities: { 'file-read': 0.85, 'file-write': 0.9, 'local-exec': 0.85, analysis: 0.7, testing: 0.75 } },
  { id: 'mock-c', name: '审查员 C', kind: 'mock', enabled: true, capabilities: { analysis: 0.9, 'file-read': 0.9, 'code-review': 0.9, testing: 0.6 } },
  { id: 'mock-d', name: '规划师 D', kind: 'mock', enabled: true, capabilities: { analysis: 0.8, planning: 0.85, 'document-writing': 0.8, 'file-read': 0.7 } },
];
writeFileSync(join(CONFIG, 'teams.json'), JSON.stringify({ version: 1, teams: [{
  id: 'team-dev', name: '开发交付队', description: '用于功能开发、测试与独立代码审查', status: 'template', origin: 'manual', version: 3,
  rules: { allowMultiPosition: false }, history: [], createdAt: '2026-12-17T10:00:00.000Z', updatedAt: '2026-12-18T10:00:00.000Z',
  slots: [
    { slotId: 'slot-captain', roleId: 'captain', memberId: 'mock-d', isCaptain: true, title: null },
    { slotId: 'slot-exec', roleId: 'executor', memberId: 'mock-a', isCaptain: false, title: null },
    { slotId: 'slot-review', roleId: 'code-reviewer', memberId: 'mock-c', isCaptain: false, title: null },
  ],
}], }, null, 2));

let chrome = null; let session = null; let panel = null;
try {
  panel = createPanelServer({
    controller: new CollabController({ drivers: SPECS.map((s) => new MockDriver({ id: s.id, latencyMs: 15, capabilities: s.capabilities })), sessionsRoot: SESSIONS, notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }) }),
    sessionsRoot: SESSIONS, configDir: CONFIG, driverSpecs: SPECS,
  });
  const { url: base } = await panel.listen(0);
  const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!chromePath) throw new Error('未找到 Chrome/Edge');
  const port = await freePort();
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${port}`, `--user-data-dir=${join(TMP, 'chrome-profile')}`, '--window-size=1440,1000', 'about:blank'], { stdio: 'ignore' });
  const deadline = Date.now() + 15000; let ready = false;
  while (Date.now() < deadline) { try { if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) { ready = true; break; } } catch { /* retry */ } await sleep(200); }
  if (!ready) throw new Error('Chrome 调试端口未就绪');
  const target = pickTarget(await listTargets(`http://127.0.0.1:${port}`), { type: 'page' });
  session = await CdpSession.connect(target.webSocketDebuggerUrl, 8000);
  await session.send('Page.enable'); await session.send('Runtime.enable');
  await session.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const ev = (expr, opts) => session.evaluate(expr, opts);
  const apiGet = async (path) => ev(`(async()=>{const r=await fetch(${JSON.stringify(path)});return await r.json();})()`, { awaitPromise: true });
  const shot = async (name) => {
    // 等提示 toast 自动消失，避免证据截图被历史提示遮挡
    for (let i = 0; i < 35; i += 1) {
      if ((await ev(`document.getElementById('toast').children.length`)) === 0) break;
      await sleep(200);
    }
    await sleep(300);
    const buf = await session.screenshot();
    writeFileSync(join(SHOT_DIR, name), buf);
    console.log(`  saved screenshots/${name} (${buf.length} bytes)`);
  };

  await session.navigate(`${base}/formation-center.html`);
  await sleep(700);

  console.log('\n[UI-1] 手动配队保留同一草稿与未保存标记');
  ok('页面已移除游戏式切换，团队列表已加载', (await ev(`!document.getElementById('ui-mode-game') && !document.getElementById('ui-mode-professional') && typeof S.uiMode==='undefined' && S.teams.length===1`)) === true);
  await ev(`openEditor('team-dev')`); await sleep(150);
  ok('打开已有编队：3 个职位槽，初始无未保存标记', (await ev(`S.editing.slots.length===3 && S.dirty===false && document.getElementById('editor-dirty').classList.contains('hidden')`)) === true);
  await ev(`(()=>{const el=document.getElementById('ed-name');el.value='开发交付队（未保存改名）';el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  ok('输入队名后进入未保存状态且显示标记', (await ev(`S.editing.name==='开发交付队（未保存改名）' && S.dirty===true && !document.getElementById('editor-dirty').classList.contains('hidden')`)) === true);
  await ev(`(()=>{const el=document.getElementById('ed-name');el.value='开发交付队';el.dispatchEvent(new Event('input',{bubbles:true}));})()`);

  console.log('\n[UI-2] 职位槽排序：按钮 + Alt+↑/↓ 键盘 + 拖拽');
  ok('排序前顺序为 captain → exec → review', (await ev(`S.editing.slots.map(s=>s.slotId).join(',')`)) === 'slot-captain,slot-exec,slot-review');
  await ev(`selectSlot('slot-review')`);
  await ev(`(()=>{const el=document.getElementById('slot-slot-review');el.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',altKey:true,bubbles:true,cancelable:true}));})()`);
  ok('Alt+↑ 将审查槽上移一位', (await ev(`S.editing.slots.map(s=>s.slotId).join(',')`)) === 'slot-captain,slot-review,slot-exec');
  await ev(`document.querySelector('#slot-slot-review button[aria-label="下移职位槽"]').click()`);
  ok('按钮 ↓ 将审查槽移回原位', (await ev(`S.editing.slots.map(s=>s.slotId).join(',')`)) === 'slot-captain,slot-exec,slot-review');
  await ev(`(()=>{const dt=new DataTransfer();const src=document.querySelector('#slot-slot-review .drag-handle');src.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:dt}));const target=document.getElementById('slot-slot-captain');target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));})()`);
  ok('拖拽审查槽到队长槽前 → 顺序变为 review → captain → exec', (await ev(`S.editing.slots.map(s=>s.slotId).join(',')`)) === 'slot-review,slot-captain,slot-exec');
  await ev(`(()=>{const dt=new DataTransfer();const src=document.querySelector('#slot-slot-review .drag-handle');src.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:dt}));const target=document.getElementById('slot-slot-exec');const y=target.getBoundingClientRect().bottom+5;target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt,clientY:y}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt,clientY:y}));})()`);
  ok('拖拽审查槽到执行槽下半区（之后）→ 恢复 captain → exec → review 且仍为未保存', (await ev(`S.editing.slots.map(s=>s.slotId).join(',')==='slot-captain,slot-exec,slot-review' && S.dirty===true`)) === true);

  console.log('\n[UI-3] 手动添加/拖入成员/移除仍可用');
  await ev(`(()=>{document.getElementById('add-role-select').value='code-reviewer';addSlot();})()`);
  ok('添加职位槽生成 slot-4，进入未保存状态', (await ev(`S.editing.slots.length===4 && S.editing.slots[3].slotId==='slot-4' && S.editing.slots[3].roleId==='code-reviewer' && S.dirty===true`)) === true);
  await ev(`(()=>{const dt=new DataTransfer();const src=document.querySelector('.member-item[draggable="true"]'); /* mock-a */ src.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:dt}));const target=document.getElementById('slot-slot-4');target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));})()`);
  ok('拖拽成员到新槽位可指派', (await ev(`S.editing.slots.find(s=>s.slotId==='slot-4').memberId==='mock-a'`)) === true);
  await ev(`removeSlot('slot-4')`);
  ok('移除职位槽后恢复 3 槽', (await ev(`S.editing.slots.length===3 && !S.editing.slots.some(s=>s.slotId==='slot-4')`)) === true);

  console.log('\n[UI-4] 智能推荐：只读候选 → 拒绝不改草稿 → 接受后填入同一草稿 → 关闭开关手动可用');
  await ev(`newTeam(); (()=>{const el=document.getElementById('ed-name');el.value='UI 推荐测试队';el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await ev(`(()=>{document.getElementById('add-role-select').value='executor';addSlot();document.getElementById('add-role-select').value='code-reviewer';addSlot();})()`);
  ok('新建空草稿含 3 个空槽且尚未保存', (await ev(`S.editing.slots.length===3 && S.editing.slots.every(s=>!s.memberId) && S.dirty===true && S.editing._isNew===true`)) === true);
  await ev(`requestRecommendations()`, { awaitPromise: true }); await sleep(200);
  const recInfo = await ev(`({ok:S.recommendation?.ok, slots:S.recommendation?.slots?.length, visible:!document.getElementById('editor-recommend').classList.contains('hidden'), assigned:S.editing.slots.filter(s=>s.memberId).length, topExec:(S.recommendation?.slots||[]).find(s=>s.slotId==='slot-2')?.candidates?.[0]?.memberId, hasReason:((S.recommendation?.slots||[]).find(s=>s.slotId==='slot-2')?.candidates?.[0]?.reasons||[]).length>0})`);
  ok('生成推荐：3 槽有候选/理由，草稿仍 0 人（不自动填入）', recInfo.ok === true && recInfo.slots === 3 && recInfo.visible === true && recInfo.assigned === 0 && recInfo.hasReason === true, JSON.stringify(recInfo));
  await shot('after-09-recommendation.png');
  const beforeReject = await ev(`JSON.stringify(S.editing.slots)`);
  await ev(`dismissRecommendations()`);
  ok('拒绝并关闭推荐：面板隐藏且草稿完全未变', await ev(`S.recommendation===null && document.getElementById('editor-recommend').classList.contains('hidden') && JSON.stringify(S.editing.slots)===${JSON.stringify(beforeReject)}`));
  await ev(`requestRecommendations()`, { awaitPromise: true }); await sleep(150);
  await ev(`acceptEmptyRecommendations()`, { awaitPromise: true }); await sleep(200);
  const afterAccept = await ev(`({assigned:S.editing.slots.filter(s=>s.memberId).length, origin:S.editing.origin, dirty:S.dirty, originBadge:!document.getElementById('editor-origin').classList.contains('hidden'), teamSaved:false})`);
  ok('接受空槽推荐：仅草稿填入、标记智能来源与未保存，不自动派发', afterAccept.assigned >= 2 && afterAccept.origin === 'smart' && afterAccept.dirty === true && afterAccept.originBadge === true, JSON.stringify(afterAccept));
  const teamsBeforeSave = await apiGet('/api/formation/teams');
  ok('接受推荐后尚未落盘（团队列表无新队）', !(teamsBeforeSave.teams || []).some((t) => t.name === 'UI 推荐测试队'));
  const stats1 = await apiGet('/api/formation/engine/stats');
  ok('推荐/接受过程不自动派发任务', Number(stats1.total ?? 0) === 0 || Number(stats1.queued ?? 0) === 0, JSON.stringify({ total: stats1.total, queued: stats1.queued }));
  await ev(`saveTeam('draft')`, { awaitPromise: true }); await sleep(200);
  const savedSmart = await apiGet('/api/formation/teams');
  const savedTeam = (savedSmart.teams || []).find((t) => t.name === 'UI 推荐测试队');
  ok('保存草稿走同一 Team API：origin=smart、v1、槽位成员已落盘', Boolean(savedTeam) && savedTeam.origin === 'smart' && savedTeam.version === 1 && savedTeam.slots.filter((s) => s.memberId).length >= 2);
  ok('保存后未保存标记清除，但“智能草稿”来源仍标识', await ev(`S.dirty===false && document.getElementById('editor-dirty').classList.contains('hidden') && !document.getElementById('editor-origin').classList.contains('hidden')`));
  await ev(`setSmartEnabled(false)`); await sleep(100);
  ok('智能推荐独立开关关闭：按钮/面板隐藏，手动编辑继续可用', await ev(`document.getElementById('btn-recommend').classList.contains('hidden') && document.getElementById('editor-recommend').classList.contains('hidden') && !S.recommendation`));
  await ev(`setSlotMember('slot-2','mock-b')`);
  ok('关闭推荐后仍可手动换人（进入未保存状态）', await ev(`S.editing.slots.find(s=>s.slotId==='slot-2').memberId==='mock-b' && S.dirty===true`));
  await ev(`saveTeam('draft')`, { awaitPromise: true }); await sleep(200);
  ok('关闭推荐后手动保存草稿成功 v2', (await apiGet('/api/formation/teams')).teams.find((t) => t.name === 'UI 推荐测试队')?.version === 2);
  await ev(`setSmartEnabled(true); backToList();`);

  console.log('\n[UI-5] 职位管理：中文权限标签 + 规范能力点选 + 混合权限拦截提示');
  await ev(`switchView('roles')`, { awaitPromise: true }); await sleep(300);
  await ev(`newRole()`);
  ok('角色表单渲染 6 项中文权限与 8 项规范能力快捷点选', await ev(`document.querySelectorAll('#rf-perms input[data-perm]').length===6 && document.getElementById('rf-perms').textContent.includes('可审查他人') && document.querySelectorAll('#rf-cap-picks .cap-pick').length===8`));
  await ev(`(()=>{document.getElementById('rf-id').value='ui-bad-role';document.getElementById('rf-name').value='界面混合权限';document.getElementById('rf-desc').value='测试用';document.getElementById('rf-resp').value='写并审';document.getElementById('rf-when').value='测试';document.getElementById('rf-caps').value='Analysis, File-Read';renderRoleCapPicks();document.querySelector('#rf-perms input[data-perm="canWriteFiles"]').checked=true;document.querySelector('#rf-perms input[data-perm="canReviewOthers"]').checked=true;updateRolePermHint();})()`);
  ok('同时勾选写文件+审查他人立即出现 ROLE_PERMISSION_CONFLICT 警告', await ev(`document.getElementById('rf-perm-hint').textContent.includes('ROLE_PERMISSION_CONFLICT') && document.getElementById('rf-perm-hint').textContent.includes('拦截') && document.querySelectorAll('#rf-cap-picks .cap-pick.on').length===2`));
  await shot('after-10-role-form.png');
  // 修正为仅审查权限并保存，验证自定义职位卡片用中文标签展示
  await ev(`(()=>{document.querySelector('#rf-perms input[data-perm="canWriteFiles"]').checked=false;updateRolePermHint();})()`);
  await ev(`saveRole()`, { awaitPromise: true }); await sleep(200);
  ok('保存自定义职位后卡片显示中文权限“可审查他人”，规范能力保留', await ev(`S.roles.some(r=>r.id==='ui-bad-role' && r.requiredCapabilities.includes('analysis') && r.requiredCapabilities.includes('file-read')) && document.getElementById('roles-cards').textContent.includes('可审查他人') && !document.getElementById('roles-cards').textContent.includes('canReviewOthers')`));

  console.log('\n[UI-6] 手动自由搭配保留，游戏式皮肤已移除');
  await ev(`switchView('center').then(()=>openEditor('team-dev'))`, { awaitPromise: true }); await sleep(200);
  ok('无游戏式皮肤，仍是同一编辑器/同一草稿对象，槽位数 3', await ev(`!document.body.classList.contains('mode-game') && !document.getElementById('ui-mode-game') && !document.querySelector('.slot-emblem, .agent-avatar') && S.editing.slots.length===3`));
} finally {
  try { session?.close(); } catch { /* ignore */ }
  try { chrome?.kill('SIGKILL'); } catch { /* ignore */ }
  try { await panel?.close?.(); } catch { /* ignore */ }
  await sleep(300);
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('\n' + '='.repeat(50));
if (fail) { console.log(`失败 ${fail} 项：\n  - ${failures.join('\n   - ')}`); process.exit(1); }
console.log(`全部通过：${pass} 项`);