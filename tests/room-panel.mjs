#!/usr/bin/env node
/**
 * 会议厅只读房间页验收（Phase 3）。
 *
 * 只测会真出事的地方：
 *  - 公开 API 绝不能带 internal / private / driverId（隐藏身份一旦公开就形同虚设）；
 *  - 房间 id 必须白名单 + 落点校验，路径穿越读不到根目录外；
 *  - 坏目录/坏行不能让列表 500 或整页白屏；
 *  - 静态页要能取到。
 */
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { get as httpGet, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer, listRooms, readRoom } from '../src/panel/server.mjs';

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
function throws(name, fn, wantStatus) {
  try { fn(); ok(name, false, '没有抛错'); }
  catch (e) { ok(name, e.status === wantStatus, `实际 status=${e.status} code=${e.code}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-room-panel-'));
const ROOT = join(TMP, 'sessions');
const ROOMS = join(ROOT, 'rooms');
mkdirSync(ROOMS, { recursive: true });

const ev = (seq, type, audience, payload = {}, extra = {}) => ({
  seq, at: 1_700_000_000_000 + seq, type, actorId: null, audience, round: 1, phase: 'discussion', payload, ...extra,
});

/** 房间 A：roundtable，含公开 speech + moderator internal + private 事件 */
function writeRoomA() {
  const dir = join(ROOMS, 'room-a');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    id: 'room-a',
    topic: '圆桌议题 A',
    rulesetId: 'roundtable',
    createdAt: 1_700_000_000_000,
    participants: [
      { id: 'p1', name: 'p1', seat: 1, persona: '你是 p1', title: '产品设计', driverId: 'workbuddy-ui' },
      { id: 'p2', name: 'p2', seat: 2, persona: '你是 p2', driverId: 'doubao' },
    ],
  }), 'utf8');
  const events = [
    ev(1, 'room.created', 'all', { roomId: 'room-a', topic: '圆桌议题 A', participants: [{ id: 'p1' }] }),
    ev(2, 'room.internal', 'moderator', { internal: { order: ['p1', 'p2'], potions: { save: 1 } } }),
    ev(3, 'role.assigned', ['p1'], { assignments: [{ id: 'p1', roleId: 'seer', team: 'village' }] }),
    ev(4, 'phase.changed', 'all', { round: 1, phase: 'discussion', internalPatch: { turnIndex: 1 } }),
    ev(5, 'speech', 'all', { content: '这是公开发言。' }, { actorId: 'p1' }),
    ev(6, 'night.action', ['p1'], { kind: 'seer', targetId: 'p2', team: 'wolf' }),
    ev(7, 'game.ended', 'all', { winner: null, reason: 'maxRounds' }),
  ];
  writeFileSync(join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  writeFileSync(join(dir, 'turns.jsonl'), JSON.stringify({
    at: 1_700_000_000_500, roomId: 'room-a', round: 1, phase: 'discussion', actorId: 'p1',
    driverId: 'workbuddy-ui', sessionId: 'S1', taskId: 'T1', accepted: true, actionType: 'speak', attempt: 1, error: null,
  }) + '\n', 'utf8');
}

/** 房间 B：werewolf，含 room.internal；createdAt 更晚，应排在前面 */
function writeRoomB() {
  const dir = join(ROOMS, 'room-b');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    id: 'room-b',
    topic: '狼人杀议题 B',
    rulesetId: 'werewolf',
    createdAt: 1_700_000_900_000,
    participants: [{ id: 'p1', name: 'p1', seat: 1, persona: 'x', driverId: 'doubao' }],
  }), 'utf8');
  const events = [
    ev(1, 'room.created', 'all', { roomId: 'room-b' }),
    ev(2, 'room.internal', 'moderator', { internal: { potions: { save: 1, poison: 1 }, known: { p1: { p2: 'wolf' } } } }),
    ev(3, 'speech', 'all', { content: '狼人杀的公开发言。' }, { actorId: 'p1' }),
  ];
  writeFileSync(join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
}

writeRoomA();
writeRoomB();

// 坏目录：名字非法 / 缺 meta.json / events 有坏行
mkdirSync(join(ROOMS, 'bad name!'), { recursive: true });
mkdirSync(join(ROOMS, 'no-meta'), { recursive: true });
{
  const dir = join(ROOMS, 'broken-lines');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id: 'broken-lines', topic: '坏行房间', rulesetId: 'roundtable', createdAt: 1_700_000_100_000, participants: [] }), 'utf8');
  writeFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(ev(1, 'room.created', 'all', {}))}\n这不是 JSON\n${JSON.stringify(ev(2, 'speech', 'all', { content: '坏行之后还能读。' }))}\n`, 'utf8');
}

// ================================================================ [1] 列表
console.log('\n[1] GET /api/rooms：只认合法房间，坏目录跳过，按 createdAt 降序');
{
  const rooms = listRooms(ROOT);
  const ids = rooms.map((r) => r.id);
  ok('不含非法名字目录', !ids.includes('bad name!'));
  ok('不含缺 meta 的目录', !ids.includes('no-meta'));
  ok('包含 room-a', ids.includes('room-a'));
  ok('包含 room-b', ids.includes('room-b'));
  ok('坏行房间仍在列表里', ids.includes('broken-lines'));
  ok('room-b 排在 room-a 前（createdAt 更晚）', ids.indexOf('room-b') < ids.indexOf('room-a'), JSON.stringify(ids));

  const a = rooms.find((r) => r.id === 'room-a');
  eq('room-a 事件计数', a.events, 7);
  eq('room-a 参与者数', a.participants, 2);
  eq('room-a lastType', a.lastType, 'game.ended');
  eq('room-a rulesetId', a.rulesetId, 'roundtable');

  const broken = rooms.find((r) => r.id === 'broken-lines');
  eq('坏行被跳过，计数只算好行', broken.events, 2);

  const s = JSON.stringify(rooms);
  ok('列表不含 internal', !s.includes('"internal"'));
  ok('列表不含 potions', !s.includes('potions'));
  ok('列表不含 driverId', !s.includes('driverId'));
  eq('空根目录返回空数组', listRooms(join(TMP, '不存在的目录')), []);
}

// ================================================================ [2] 详情脱敏
console.log('\n[2] GET /api/room：只返回公开事件，剥掉 internalPatch 与 driverId');
{
  const d = readRoom(ROOT, 'room-a');
  const types = d.events.map((e) => e.type);
  ok('含 room.created', types.includes('room.created'));
  ok('含 phase.changed', types.includes('phase.changed'));
  ok('含 speech', types.includes('speech'));
  ok('含 game.ended', types.includes('game.ended'));
  ok('不含 room.internal（moderator）', !types.includes('room.internal'));
  ok('不含 role.assigned（private）', !types.includes('role.assigned'));
  ok('不含 night.action（private）', !types.includes('night.action'));
  eq('公开事件数', d.events.length, 4);

  const s = JSON.stringify(d);
  ok('不含 internalPatch', !s.includes('internalPatch'));
  ok('不含 internal 块', !s.includes('"internal"'));
  ok('不含 potions', !s.includes('potions'));
  ok('不含 known 验人表', !s.includes('"known"'));
  ok('不含驱动名 workbuddy-ui', !s.includes('workbuddy-ui'));
  ok('不含驱动名 doubao', !s.includes('doubao'));

  eq('participants 只给五个字段', Object.keys(d.room.participants[0]), ['id', 'name', 'seat', 'persona', 'title']);
  eq('participants 职位原样带出', d.room.participants[0].title, '产品设计');
  eq('旧房间没有职位时给空串', d.room.participants[1].title, '');
  ok('participants 不含 driverId', !JSON.stringify(d.room.participants).includes('driverId'));

  eq('turns 有 1 条', d.turns.length, 1);
  eq('turns driverId 为 null', d.turns[0].driverId, null);
  eq('turns 保留 sessionId', d.turns[0].sessionId, 'S1');
  eq('turns 保留 accepted', d.turns[0].accepted, true);
  ok('turns 不含真实驱动名', !JSON.stringify(d.turns).includes('workbuddy-ui'));

  // werewolf 房间同理
  const b = readRoom(ROOT, 'room-b');
  ok('狼人房不含 room.internal', !b.events.some((e) => e.type === 'room.internal'));
  const bs = JSON.stringify(b);
  ok('狼人房不含 potions', !bs.includes('potions'));
  ok('狼人房不含 known', !bs.includes('"known"'));
  ok('狼人房不含 wolf 身份', !bs.includes('"wolf"'));
}

// ================================================================ [3] 路径穿越与 404
console.log('\n[3] 路径穿越必须 400，不存在房间 404');
{
  for (const bad of ['../', '..%2f', '../../etc/passwd', '/etc/passwd', '', 'a/b', '..', '.', 'room-a/../../x', 'room a']) {
    throws(`非法 id 被拒：${JSON.stringify(bad)}`, () => readRoom(ROOT, bad), 400);
  }
  throws('不存在房间 404', () => readRoom(ROOT, 'no-such-room'), 404);
  throws('缺 meta 404', () => readRoom(ROOT, 'no-meta'), 404);
  // 根目录外的文件读不到
  writeFileSync(join(TMP, 'secret.txt'), 'TOP-SECRET', 'utf8');
  throws('穿越到根目录外被拒', () => readRoom(ROOT, '../secret'), 400);
  throws('穿越到 TMP 被拒', () => readRoom(ROOT, '../../secret.txt'), 400);
}

// ================================================================ [4] HTTP 端到端
console.log('\n[4] HTTP：临时端口起 panel，验证 200 / 404 / 400 与静态页');
{
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'mock', kind: 'mock' }), new MemberBase({ id: 'base', kind: 'base' })],
    notifier: new Notifier({ channels: [] }),
    sessionsRoot: ROOT,
  });
  const { server } = createPanelServer({ controller, sessionsRoot: ROOT });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const get = (path) => new Promise((resolve, reject) => {
    httpGet(`${base}${path}`, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] ?? '' }));
    }).on('error', reject);
  });

  const post = (path, body) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    });
    req.on('error', reject);
    req.end(payload);
  });

  // 职位超过 40 字必须在探活/开房之前就拒掉：只走校验分支，不产生任何房间
  const longTitle = await post('/api/rooms', {
    topic: '职位校验',
    members: [
      { name: '甲', driverId: 'mock', title: '岗'.repeat(41) },
      { name: '乙', driverId: 'mock' },
    ],
    rounds: 2,
    reviewRounds: 1,
  });
  eq('职位超过 40 字返回 400', longTitle.status, 400);
  ok('职位超长错误码', longTitle.body.includes('member-title-too-long'), longTitle.body);

  const list = await get('/api/rooms');
  eq('/api/rooms 返回 200', list.status, 200);
  const listJson = JSON.parse(list.body);
  ok('/api/rooms 有 rooms 数组', Array.isArray(listJson.rooms));
  ok('/api/rooms 含 room-b', listJson.rooms.some((r) => r.id === 'room-b'));
  ok('/api/rooms 不含 driverId', !list.body.includes('driverId'));
  ok('/api/rooms 不含 internal', !list.body.includes('"internal"'));
  // 形式名：列表里直接能看出这是圆桌还是直聊
  eq('列表带形式名', listJson.rooms.find((r) => r.id === 'room-a')?.format?.name, '圆桌讨论');

  // ---- 会议形式：清单、按形式建房、按形式校验
  const fmts = await get('/api/room-formats');
  eq('/api/room-formats 200', fmts.status, 200);
  const fmtJson = JSON.parse(fmts.body);
  ok('三种形式都在', ['roundtable', 'direct', 'werewolf'].every((id) => fmtJson.formats.some((f) => f.id === id)));
  eq('直聊可在面板建房', fmtJson.formats.find((f) => f.id === 'direct')?.panelCreate, true);
  eq('狼人杀面板不可建房', fmtJson.formats.find((f) => f.id === 'werewolf')?.panelCreate, false);
  ok('狼人杀带命令行说明', String(fmtJson.formats.find((f) => f.id === 'werewolf')?.cliNote ?? '').includes('room-live'));
  eq('直聊字段是 passes', fmtJson.formats.find((f) => f.id === 'direct')?.fields?.[0]?.key, 'passes');

  const two = [{ name: '甲', driverId: 'mock', title: '' }, { name: '乙', driverId: 'mock', title: '' }];
  const unknownFmt = await post('/api/rooms', { topic: 'x', format: 'nope', members: two });
  eq('未知形式 400', unknownFmt.status, 400);
  ok('未知形式错误码', unknownFmt.body.includes('unknown-format'), unknownFmt.body);

  const ww = await post('/api/rooms', {
    topic: 'x', format: 'werewolf',
    members: Array.from({ length: 6 }, (_, i) => ({ name: `丙${i}`, driverId: 'mock', title: '' })),
  });
  eq('狼人杀在面板建房 400', ww.status, 400);
  ok('狼人杀错误码', ww.body.includes('format-not-creatable'), ww.body);

  const oneMember = await post('/api/rooms', { topic: 'x', format: 'direct', members: [two[0]] });
  eq('直聊 1 人 400', oneMember.status, 400);
  ok('直聊人数错误码', oneMember.body.includes('bad-member-count'), oneMember.body);

  const badPasses = await post('/api/rooms', { topic: 'x', format: 'direct', passes: 0, members: two });
  eq('直聊遍数 0 → 400', badPasses.status, 400);
  ok('遍数错误码', badPasses.body.includes('bad-passes'), badPasses.body);

  // 直聊不含主席与职位必填：两个人都不写职位也能建（这里用本人席位，不派 GUI 单）
  const direct = await post('/api/rooms', {
    topic: '直聊端到端', format: 'direct', passes: 1,
    members: [{ name: '甲', driverId: 'manual' }, { name: '乙', driverId: 'manual' }],
  });
  eq('直聊建房 200', direct.status, 200);
  const directJson = JSON.parse(direct.body);
  eq('建房返回形式 id', directJson.format?.id, 'direct');
  eq('直聊配置是 passes', directJson.config?.passes, 1);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const roomId = directJson.roomId;
  let spokeTurns = 0;
  let lastActor = null;
  for (let i = 0; i < 2; i += 1) {
    let pending = null;
    // 等「轮到下一位」：刚提交完时上一轮的 pending.json 还没被消费，直接读会读到旧题面
    for (let guard = 0; guard < 60 && !pending; guard += 1) {
      const body = JSON.parse((await get(`/api/room/manual?id=${roomId}`)).body);
      const p = body.pending ?? null;
      if (p && p.actorId !== lastActor) pending = p;
      else await sleep(60);
    }
    ok(`直聊第 ${i + 1} 位拿到题面`, Boolean(pending), JSON.stringify(pending));
    if (!pending) break;
    const sub = await post('/api/room/speak', {
      roomId, actorId: pending.actorId, actionId: pending.actionId, content: `第 ${i + 1} 段发言`,
    });
    eq(`直聊第 ${i + 1} 位提交 200`, sub.status, 200);
    if (sub.status !== 200) console.log('  提交被拒内容：', sub.body);
    lastActor = pending.actorId;
    spokeTurns += 1;
  }
  let directDetail = null;
  for (let guard = 0; guard < 60; guard += 1) {
    directDetail = JSON.parse((await get(`/api/room?id=${roomId}`)).body);
    if (directDetail.events.some((e) => e.type === 'game.ended')) break;
    await sleep(80);
  }
  ok('直聊房间跑到终局', directDetail?.events?.some((e) => e.type === 'game.ended'), JSON.stringify(directDetail?.events?.slice(-3)));
  eq('直聊发言条数', directDetail?.events?.filter((e) => e.type === 'speech').length, spokeTurns);
  eq('详情带形式名', directDetail?.room?.format?.name, '直聊');

  const detail = await get('/api/room?id=room-a');
  eq('/api/room 返回 200', detail.status, 200);
  ok('/api/room 不含 internalPatch', !detail.body.includes('internalPatch'));
  ok('/api/room 不含 potions', !detail.body.includes('potions'));
  ok('/api/room 不含驱动名', !detail.body.includes('workbuddy-ui'));
  ok('/api/room turns driverId 为 null', detail.body.includes('"driverId":null'));

  const nf = await get('/api/room?id=no-such');
  eq('不存在房间 404', nf.status, 404);

  const bad = await get('/api/room?id=' + encodeURIComponent('../'));
  eq('路径穿越 400', bad.status, 400);
  const bad2 = await get('/api/room?id=..%2f..%2fetc');
  eq('编码穿越 400', bad2.status, 400);
  const bad3 = await get('/api/room');
  eq('缺 id 400', bad3.status, 400);

  const page = await get('/room.html');
  eq('/room.html 返回 200', page.status, 200);
  ok('/room.html 是 HTML', page.type.includes('text/html'));
  ok('/room.html 含「会议厅」', page.body.includes('会议厅'));
  ok('/room.html 只读：无派单按钮', !page.body.includes('data-act="new-dispatch"'));
  ok('/room.html 无投票按钮', !page.body.includes('data-act="submit"'));
  ok('/room.html 含本人席位入口', page.body.includes('id="manual"'));
  ok('/room.html 含本人提交按钮', page.body.includes('id="manual-submit"'));
  ok('/room.html 标注不接调试口', page.body.includes('不接调试口'));

  // 现有路由行为不变
  const health = await get('/api/health');
  eq('/api/health 仍 200', health.status, 200);
  const apiIdx = await get('/api');
  eq('/api 接口清单仍 200', apiIdx.status, 200);

  await new Promise((r) => server.close(r));
  void port;
}

console.log(`\n${fail === 0 ? 'PASS 全部通过' : 'FAIL 有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);
