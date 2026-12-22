// V2 阶段 0-B：hello_workspace MCP server 的本地 STDIO 协议自测（不碰真实豆包客户端）
// 验证：initialize / tools/list / tools/call（含 echo、delay_ms）/ 连续两次调用随机码不同 / 未知工具报错。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(__dirname, '..', 'src', 'mcp', 'mcp-server.mjs');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${detail}`); }
}

const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, AGENT_COLLAB_MCP_AUDIT_LOG: path.join(mkdtempSync(path.join(tmpdir(), 'mcp-stdio-')), 'mcp-audit.jsonl') } });
const rl = createInterface({ input: child.stdout });
const pending = new Map();
let nextId = 1;
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
const stderr = [];
child.stderr.on('data', (d) => stderr.push(String(d)));

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 15000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
}

const main = async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mcp-stdio-test', version: '0' } });
  check('initialize 返回 serverInfo', init.result?.serverInfo?.name === 'agent-collab-workspace');
  check('initialize 返回 protocolVersion', typeof init.result?.protocolVersion === 'string' && init.result.protocolVersion.length > 0);
  check('initialize 声明 tools 能力', !!init.result?.capabilities?.tools);
  notify('notifications/initialized');

  const list = await rpc('tools/list', {});
  const tools = list.result?.tools || [];
  const hello = tools.find((t) => t.name === 'hello_workspace');
  check('tools/list 含 hello_workspace（阶段 3 起另有 list_agents/ask_agent/get_result/cancel_task）', Boolean(hello) && ['list_agents', 'ask_agent', 'get_result', 'cancel_task'].every((n) => tools.some((t) => t.name === n)));
  check('hello_workspace 带 inputSchema', hello?.inputSchema?.type === 'object');

  const c1 = await rpc('tools/call', { name: 'hello_workspace', arguments: { echo: 'ping-测试' } });
  const d1 = JSON.parse(c1.result?.content?.[0]?.text || '{}');
  check('tools/call ok=true', c1.result?.isError === false && d1.ok === true);
  check('返回 workspace=agent-collab', d1.workspace === 'agent-collab');
  check('返回 time 为 ISO 时间', typeof d1.time === 'string' && !Number.isNaN(Date.parse(d1.time)));
  check('test_id 存在且 8 位', typeof d1.test_id === 'string' && d1.test_id.length === 8);
  check('echo 原样回传', d1.echo === 'ping-测试');

  const c2 = await rpc('tools/call', { name: 'hello_workspace', arguments: {} });
  const d2 = JSON.parse(c2.result?.content?.[0]?.text || '{}');
  check('连续第二次调用 test_id 不同', d2.test_id && d2.test_id !== d1.test_id, `${d1.test_id} vs ${d2.test_id}`);

  const t0 = Date.now();
  const c3 = await rpc('tools/call', { name: 'hello_workspace', arguments: { delay_ms: 300 } });
  const elapsed = Date.now() - t0;
  check('delay_ms=300 生效（≥300ms）', elapsed >= 280 && c3.result?.isError === false, `elapsed=${elapsed}ms`);

  const c4 = await rpc('tools/call', { name: 'no_such_tool', arguments: {} });
  check('未知工具返回 isError=true', c4.result?.isError === true);

  const bad = await rpc('no/such/method', {});
  check('未知方法返回 JSON-RPC 错误 -32601', bad.error?.code === -32601);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败${stderr.length ? '；stderr: ' + stderr.join('').slice(0, 300) : ''}`);
  child.kill();
  process.exit(fail ? 1 : 0);
};

main().catch((e) => { console.error('测试异常:', e); child.kill(); process.exit(1); });