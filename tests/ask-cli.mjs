#!/usr/bin/env node
/**
 * 求助命令（scripts/ask.mjs）：用一个假面板验证整条链路，不碰真 GUI、不耗额度。
 *
 * 只测会真出错的地方：
 *  - 正常路径：建的是「本人席位 + 被求助成员」两席房，问题经本人席位发出，对方的回答出现在标准输出；
 *  - 专用对话：配置里的 conversationId 会随建房带过去；
 *  - 三条硬规矩：不能问自己、深度只有一层、限额，这三条被拒时一个房间都不建；
 *  - 对方不可用时当场拒绝，不建一个注定卡住的房；
 *  - 等不到回答：退出码 2，台账记 timeout；
 *  - --dry-run 不建房、不记账。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ASK = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'ask.mjs');

// ------------------------------------------------------------------ 假面板

function startFakePanel(state) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = null;
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    }
    requests.push({ method: req.method, path: url.pathname, body });
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === '/api/health') return send(200, { ok: true, lock: {} });
    if (url.pathname === '/api/drivers') {
      return send(200, {
        drivers: [
          { id: 'doubao', ok: true },
          { id: 'qwenwork-ui', ok: state.helperOk, detail: '调试端口没开' },
        ],
      });
    }
    if (url.pathname === '/api/rooms' && req.method === 'POST') {
      state.created = true;
      return send(200, { roomId: 'room-test-1' });
    }
    if (url.pathname === '/api/room/manual') {
      return send(200, { pending: state.created && !state.spoke ? { actorId: 'p1', actionId: 'act-1', prompt: '' } : null });
    }
    if (url.pathname === '/api/room/speak') {
      state.spoke = true;
      state.spokenText = body.content;
      return send(200, { ok: true });
    }
    if (url.pathname === '/api/room') {
      const events = [];
      if (state.spoke) events.push({ type: 'speech', actorId: 'p1', payload: { content: state.spokenText } });
      if (state.spoke && state.answer) events.push({ type: 'speech', actorId: 'p2', payload: { content: state.answer } });
      return send(200, {
        room: { id: 'room-test-1', participants: [{ id: 'p1', name: '豆包' }, { id: 'p2', name: '千问' }] },
        events,
        run: { live: true },
      });
    }
    return send(404, { error: 'not found' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, requests, close: () => server.close() }));
  });
}

// ------------------------------------------------------------------ 运行命令

function runAsk(args, root) {
  return new Promise((resolve) => {
    execFile(process.execPath, [ASK, ...args], { env: { ...process.env, AGENT_COLLAB_ROOT: root }, timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
    });
  });
}

function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'ask-cli-'));
  mkdirSync(join(root, 'sessions'), { recursive: true });
  mkdirSync(join(root, 'config'), { recursive: true });
  return root;
}
const ledgerOf = (root) => {
  const f = join(root, 'sessions', '.ask-ledger.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const roomPosts = (panel) => panel.requests.filter((r) => r.path === '/api/rooms' && r.method === 'POST');
const nowIso = () => new Date().toISOString();

// ------------------------------------------------------------------ 用例

let passed = 0;
let failed = 0;
async function test(name, fn) {
  const root = freshRoot();
  const state = { helperOk: true, answer: '先检查 outputPath 是否带了盘符。', created: false, spoke: false };
  const panel = await startFakePanel(state);
  try {
    await fn({ root, state, panel, ask: (args) => runAsk([...args, '--port', String(panel.port)], root) });
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${e.message}`);
  } finally {
    panel.close();
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('ask-cli');

await test('正常路径：两席房、问题由本人席位发出、回答在输出里、台账记 ok', async ({ ask, panel, state, root }) => {
  const r = await ask(['千问', '为什么看不到产物', '--from', '豆包']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /【千问 的回答】/);
  assert.match(r.stdout, /先检查 outputPath/);
  const [post] = roomPosts(panel);
  assert.equal(post.body.format, 'direct');
  assert.equal(post.body.passes, 1);
  assert.deepEqual(post.body.members.map((m) => [m.name, m.driverId]), [['豆包', 'manual'], ['千问', 'qwenwork-ui']]);
  assert.match(state.spokenText, /【求助】来自 豆包/);
  assert.match(state.spokenText, /为什么看不到产物/);
  const ledger = ledgerOf(root);
  assert.equal(ledger.length, 2);
  assert.equal(ledger[1].status, 'ok');
});

await test('--json 输出可解析', async ({ ask }) => {
  const r = await ask(['千问', '问题', '--from', '豆包', '--json']);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.to, '千问');
  assert.equal(j.roomId, 'room-test-1');
});

await test('专用对话：配置里的 conversationId 随建房带过去', async ({ ask, panel, root }) => {
  writeFileSync(join(root, 'config', 'ask-helpers.json'), JSON.stringify({ helpers: { 千问: { driverId: 'qwenwork-ui', conversationId: 'conv-help-1' } } }));
  const r = await ask(['千问', '问题', '--from', '豆包']);
  assert.equal(r.code, 0, r.stderr);
  const [post] = roomPosts(panel);
  assert.equal(post.body.members[1].conversationId, 'conv-help-1');
  assert.equal('conversationId' in post.body.members[0], false, '本人席位不该带对话 id');
});

await test('补充材料拼进问题，并给出标注', async ({ ask, state, root }) => {
  const f = join(root, 'err.txt');
  writeFileSync(f, 'Error: ENOENT outputPath=C:\\x');
  const r = await ask(['千问', '问题', '--from', '豆包', '--context-file', f]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(state.spokenText, /【补充材料】\nError: ENOENT/);
});

await test('不能问自己：被拒，且一个房间都不建', async ({ ask, panel, root }) => {
  const r = await ask(['豆包', '问题', '--from', 'doubao']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /不能问自己/);
  assert.equal(roomPosts(panel).length, 0);
  assert.equal(ledgerOf(root).length, 0);
});

await test('深度只有一层：有人正在向我求助时，我不能再求助', async ({ ask, panel, root }) => {
  writeFileSync(join(root, 'sessions', '.ask-ledger.jsonl'), `${JSON.stringify({
    kind: 'start', id: 'ask-1', at: nowIso(), from: { name: '豆包', driverId: 'doubao' }, to: { name: '千问', driverId: 'qwenwork-ui' },
  })}\n`);
  const r = await ask(['豆包', '问题', '--from', '千问']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /深度只有一层/);
  assert.equal(roomPosts(panel).length, 0);
});

await test('深度：对方答完（台账有 end）之后就不再受限', async ({ ask, root }) => {
  const lines = [
    { kind: 'start', id: 'ask-1', at: nowIso(), from: { name: '豆包', driverId: 'doubao' }, to: { name: '千问', driverId: 'qwenwork-ui' } },
    { kind: 'end', id: 'ask-1', at: nowIso(), status: 'ok' },
  ];
  writeFileSync(join(root, 'sessions', '.ask-ledger.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  const r = await ask(['豆包', '问题', '--from', '千问']);
  assert.equal(r.code, 0, r.stderr);
});

await test('限额：窗口内达到上限就拒绝，不建房', async ({ ask, panel, root }) => {
  const lines = [];
  for (let i = 0; i < 5; i += 1) {
    lines.push({ kind: 'start', id: `ask-${i}`, at: nowIso(), from: { name: '豆包', driverId: 'doubao' }, to: { name: '千问', driverId: 'qwenwork-ui' } });
    lines.push({ kind: 'end', id: `ask-${i}`, at: nowIso(), status: 'ok' });
  }
  writeFileSync(join(root, 'sessions', '.ask-ledger.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  const r = await ask(['千问', '问题', '--from', '豆包']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /次数到上限/);
  assert.equal(roomPosts(panel).length, 0);
});

await test('对方不可用：当场拒绝，不建房，写明原因', async ({ ask, panel, state, root }) => {
  state.helperOk = false;
  const r = await ask(['千问', '问题', '--from', '豆包']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /现在不可用：调试端口没开/);
  assert.equal(roomPosts(panel).length, 0);
  assert.equal(ledgerOf(root).length, 0, '没发出去的求助不占限额');
});

await test('不认识的成员：列出可问的人', async ({ ask }) => {
  const r = await ask(['张三', '问题', '--from', '豆包']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /不认识的成员：张三.*千问/);
});

await test('--dry-run：检查通过但不建房、不记账', async ({ ask, panel, root }) => {
  const r = await ask(['千问', '问题', '--from', '豆包', '--dry-run']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /检查通过：豆包 → 千问/);
  assert.equal(roomPosts(panel).length, 0);
  assert.equal(ledgerOf(root).length, 0);
});

await test('等不到回答：退出码 2，台账记 timeout，提示房间号', async ({ ask, state, root }) => {
  state.answer = null;
  const r = await ask(['千问', '问题', '--from', '豆包', '--timeout', '5']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /room-test-1/);
  assert.equal(ledgerOf(root).at(-1).status, 'timeout');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
