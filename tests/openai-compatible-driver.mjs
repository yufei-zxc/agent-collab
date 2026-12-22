#!/usr/bin/env node
/**
 * OpenAICompatibleDriver 单元测试（零外网依赖、零真实 API Key）。
 *
 * 使用 Node 内置 node:http 在 127.0.0.1:0 模拟 /v1/models 与 /v1/chat/completions，
 * 覆盖：契约/注册表/工牌、URL 规范化、正常回复与落盘、Ollama 无密钥、
 * 鉴权失败（401 不泄露 Key）、超时、主动中止、inlineCapture 及 configSchema。
 *
 * 跑法：node tests/openai-compatible-driver.mjs
 */
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAICompatibleDriver, resolveEndpointUrl } from '../src/drivers/OpenAICompatibleDriver.mjs';
import { createDrivers } from '../src/drivers/factory.mjs';
import { assertDriver, waitForResult } from '../src/drivers/MemberDriver.mjs';
import { defaultRegistry } from '../src/core/pluginRegistry.mjs';
import { poolOfDriver } from '../src/controller/Scheduler.mjs';
import { isGuiDriver } from '../src/shared/driverMeta.mjs';
import { AgentDirectory } from '../src/core/agentCard.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { validateConfig } from '../src/configSchema.mjs';
import { fingerprint } from '../src/drivers/credentials.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), `实际 ${JSON.stringify(a)}，预期 ${JSON.stringify(b)}`);

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-oai-'));
const FAKE_KEY = 'sk-mock-secret-value-for-unit-test-only';
const FAKE_KEY_FP = fingerprint(FAKE_KEY);

// 轻量模拟 OpenAI 兼容服务端
const requests = [];
let nextBehavior = { mode: 'ok' };
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const rawBody = Buffer.concat(chunks).toString('utf8');
  let jsonBody = null;
  try { jsonBody = rawBody ? JSON.parse(rawBody) : null; } catch { /* ignore */ }
  requests.push({ method: req.method, url: req.url, headers: req.headers, body: jsonBody });

  const mode = nextBehavior.mode;
  const delayMs = nextBehavior.delayMs ?? 0;

  if (mode === 'hang') {
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'late reply' } }] }));
      }
    }, delayMs || 5000);
    req.on('close', () => clearTimeout(timer));
    return;
  }

  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
    if (res.writableEnded || req.destroyed) return;
  }

  if (mode === 'auth-401') {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Invalid API key: ${FAKE_KEY}` } }));
    return;
  }

  if (mode === 'error-500') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'upstream overloaded' } }));
    return;
  }

  if (mode === 'empty-content') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'mock-gpt', choices: [{ message: { content: '   ' } }] }));
    return;
  }

  if (mode === 'require-key') {
    if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'missing or wrong bearer token' } }));
      return;
    }
  }

  if (req.method === 'GET' && req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      object: 'list',
      data: [{ id: 'mock-model' }, { id: 'qwen2.5:7b' }],
    }));
    return;
  }

  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    const content = nextBehavior.replyText ?? '# 模拟输出\n\n这是来自 OpenAI 兼容接口的测试正文，满足长度与关键词要求。';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: jsonBody?.model ?? 'mock-model',
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 24, total_tokens: 36 },
    }));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: `not found: ${req.url}` } }));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  console.log('\n[1] 契约、PluginRegistry 注册、池归属与 AgentCard');
  {
    ok('PluginRegistry 已注册 openai-compatible', Boolean(defaultRegistry.getDriver('openai-compatible')));
    const { drivers, skipped } = createDrivers([{
      id: 'deepseek',
      kind: 'openai-compatible',
      baseUrl,
      model: 'mock-model',
      apiKeyEnv: 'TEST_OAI_KEY',
      cost: 1.5,
      capabilities: { text: 0.9, 'file-write': 0.9 },
    }]);
    eq('工厂实例化 1 个驱动', drivers.length, 1);
    eq('无跳过项', skipped.length, 0);
    const d = drivers[0];
    ok('满足 MemberDriver 四方法契约', assertDriver(d).ok);
    eq('poolOfDriver 归入 cli 池', poolOfDriver(d), 'cli');
    eq('isGuiDriver 为 false（不占桌面锁）', isGuiDriver(d), false);

    const dir = new AgentDirectory({ drivers });
    const cards = dir.list();
    eq('AgentCard 传输类型 http-openai', cards[0]?.transport?.type, 'http-openai');
    eq('AgentCard 端点保留', cards[0]?.transport?.endpoint, baseUrl);
  }

  console.log('\n[2] URL 规范化（避免重复 /v1）');
  {
    eq('根地址补 /v1/models', resolveEndpointUrl('http://127.0.0.1:11434', 'models').url, 'http://127.0.0.1:11434/v1/models');
    eq('带 /v1/ 不重复', resolveEndpointUrl('http://127.0.0.1:11434/v1/', 'chat/completions').url, 'http://127.0.0.1:11434/v1/chat/completions');
    eq('OpenRouter /api/v1', resolveEndpointUrl('https://openrouter.ai/api/v1', 'models').url, 'https://openrouter.ai/api/v1/models');
    eq('智谱 /api/paas/v4', resolveEndpointUrl('https://open.bigmodel.cn/api/paas/v4', 'chat/completions').url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');
    eq('非法协议报错', resolveEndpointUrl('ftp://example.com', 'models').ok, false);
    eq('空地址报错', resolveEndpointUrl('', 'models').ok, false);
  }

  console.log('\n[3] health() 探活（零 Token、鉴权失败不泄露 Key、超时、非法配置）');
  {
    const badCfg = new OpenAICompatibleDriver({ id: 'bad', baseUrl: '', model: 'mock-model' });
    eq('缺 baseUrl 探活失败', (await badCfg.health()).ok, false);
    const noModel = new OpenAICompatibleDriver({ id: 'nom', baseUrl, model: '' });
    eq('缺 model 探活失败', (await noModel.health()).ok, false);

    requests.length = 0;
    nextBehavior = { mode: 'require-key' };
    const d = new OpenAICompatibleDriver({
      id: 'ds',
      baseUrl: `${baseUrl}/v1/`,
      model: 'mock-model',
      apiKeyEnv: 'TEST_OAI_KEY',
      env: { TEST_OAI_KEY: FAKE_KEY },
    });
    const h = await d.health();
    eq('带正确 Key 探活成功', h.ok, true);
    eq('请求方法为 GET /v1/models', [requests[0].method, requests[0].url], ['GET', '/v1/models']);
    eq('携带 Bearer 头', requests[0].headers.authorization, `Bearer ${FAKE_KEY}`);
    eq('返回模型数', h.meta.modelCount, 2);
    eq('返回 key 指纹而非明文', h.meta.keyFingerprint, FAKE_KEY_FP);
    ok('detail 不含明文 key', !h.detail.includes(FAKE_KEY));

    // 401 且上游回显明文 key → 必须脱敏
    nextBehavior = { mode: 'auth-401' };
    const h401 = await d.health();
    eq('401 探活失败', h401.ok, false);
    eq('401 错误码 auth-failed', h401.meta.code, 'auth-failed');
    ok('401 detail 含指纹', h401.detail.includes(FAKE_KEY_FP));
    ok('401 detail 抹除明文 key', !h401.detail.includes(FAKE_KEY) && h401.detail.includes('[REDACTED]'));

    // 超时
    nextBehavior = { mode: 'hang', delayMs: 5000 };
    const dTimeout = new OpenAICompatibleDriver({
      id: 'slow',
      baseUrl,
      model: 'mock-model',
      healthTimeoutMs: 120,
    });
    const ht = await dTimeout.health();
    eq('探活超时失败', ht.ok, false);
    eq('超时错误码 timeout', ht.meta.code, 'timeout');
  }

  console.log('\n[4] 正常 assign → readResult 落盘与端到端控制器验收');
  {
    requests.length = 0;
    nextBehavior = { mode: 'require-key', replyText: '# 报告\n\n关键词命中：OPEN_AI_OK。这是一段满足最小字节要求的测试结果正文。' };
    const d = new OpenAICompatibleDriver({
      id: 'ds-run',
      baseUrl,
      model: 'mock-model',
      apiKey: FAKE_KEY,
      temperature: 0.2,
      maxTokens: 256,
      headers: { 'x-test-header': '1' },
      capabilities: { 'file-write': 0.95, text: 0.95 },
      cost: 1,
    });
    const outPath = join(TMP, 'sub', 'result.md');
    const handle = await d.assign({
      taskId: 't-oai',
      title: '生成测试报告',
      brief: '输出包含关键词 OPEN_AI_OK 的正文。',
      outputPath: outPath,
      acceptance: { minBytes: 20, mustContain: ['OPEN_AI_OK'] },
    });
    ok('assign 立即返回句柄', typeof handle.handleId === 'string');
    const done = await waitForResult(d, handle, { timeoutMs: 5000, intervalMs: 20 });
    eq('轮询完成状态 done', done.status, 'done');
    ok('产物文件已创建', existsSync(outPath));
    ok('产物含预期内容', readFileSync(outPath, 'utf8').includes('OPEN_AI_OK'));
    eq('responseText 捕获正文', done.responseText.includes('OPEN_AI_OK'), true);
    eq('usage 已记录', done.driverMeta.usage.total_tokens, 36);
    eq('自定义 header 生效', requests[0].headers['x-test-header'], '1');
    eq('temperature/max_tokens 已传', [requests[0].body.temperature, requests[0].body.max_tokens], [0.2, 256]);
    ok('driverMeta 不含明文 key', !JSON.stringify(done).includes(FAKE_KEY));

    // CollabController 全链路真验收
    nextBehavior = { mode: 'require-key', replyText: '# 结论\n\nCTRL_VERIFIED：由 OpenAICompatibleDriver 真实落盘并通过机器验收。' };
    const ctrl = new CollabController({
      drivers: [d],
      sessionsRoot: join(TMP, 'sessions'),
      notifier: new Notifier({ channels: [] }),
    });
    const run = await ctrl.run({
      objective: '验证 OpenAICompatibleDriver 端到端链路',
      skipDiscussion: true,
      tasks: [{
        taskId: 'ctrl-1',
        title: '链路验证',
        brief: '输出 CTRL_VERIFIED',
        requiredCapabilities: ['file-write'],
        permissionNeeded: 'write',
        acceptance: { minBytes: 20, mustContain: ['CTRL_VERIFIED'] },
      }],
    });
    eq('控制器验收通过', run.results[0]?.accepted, true);
  }

  console.log('\n[5] Ollama 本地无密钥模式');
  {
    requests.length = 0;
    nextBehavior = { mode: 'ok', replyText: 'Hello from local Ollama without API key!' };
    const ollama = new OpenAICompatibleDriver({
      id: 'ollama',
      baseUrl: `${baseUrl}/v1`,
      model: 'qwen2.5:7b',
      apiKey: '',
    });
    const h = await ollama.health();
    eq('Ollama 无密钥探活成功', h.ok, true);
    eq('GET /models 不带 Authorization 头', requests[0].headers.authorization, undefined);
    const outPath = join(TMP, 'ollama.txt');
    const handle = await ollama.assign({ taskId: 'ol-1', title: 'local', brief: 'hi', outputPath: outPath });
    const res = await waitForResult(ollama, handle, { timeoutMs: 5000, intervalMs: 20 });
    eq('Ollama 无密钥执行成功', res.status, 'done');
    eq('POST /chat/completions 不带 Authorization 头', requests[1].headers.authorization, undefined);
  }

  console.log('\n[6] assign 异常分支：401 / 500 / 空回复');
  {
    const d = new OpenAICompatibleDriver({ id: 'err-drv', baseUrl, model: 'mock-model', apiKey: FAKE_KEY });

    nextBehavior = { mode: 'auth-401' };
    const r401 = await waitForResult(d, await d.assign({ taskId: 'e1', title: 'x', brief: 'y' }), { timeoutMs: 5000, intervalMs: 20 });
    eq('401 判 failed', r401.status, 'failed');
    eq('401 code=auth-failed', r401.driverMeta.code, 'auth-failed');
    ok('401 返回结果不含明文 key', !JSON.stringify(r401).includes(FAKE_KEY));

    nextBehavior = { mode: 'error-500' };
    const r500 = await waitForResult(d, await d.assign({ taskId: 'e2', title: 'x', brief: 'y' }), { timeoutMs: 5000, intervalMs: 20 });
    eq('500 判 failed', r500.status, 'failed');
    eq('500 code=http-500', r500.driverMeta.code, 'http-500');

    nextBehavior = { mode: 'empty-content' };
    const rEmpty = await waitForResult(d, await d.assign({ taskId: 'e3', title: 'x', brief: 'y' }), { timeoutMs: 5000, intervalMs: 20 });
    eq('空回复判 failed', rEmpty.status, 'failed');
    eq('空回复 code=empty-response', rEmpty.driverMeta.code, 'empty-response');
  }

  console.log('\n[7] 请求超时与主动 abort');
  {
    nextBehavior = { mode: 'hang', delayMs: 5000 };
    const dTimeout = new OpenAICompatibleDriver({ id: 'to', baseUrl, model: 'mock-model', timeoutMs: 120 });
    const rt = await waitForResult(dTimeout, await dTimeout.assign({ taskId: 't-to', title: 'x', brief: 'y' }), { timeoutMs: 5000, intervalMs: 20 });
    eq('请求超时判 failed', rt.status, 'failed');
    eq('带 timeout:true 标记', rt.timeout, true);

    nextBehavior = { mode: 'hang', delayMs: 5000 };
    const dAbort = new OpenAICompatibleDriver({ id: 'ab', baseUrl, model: 'mock-model', timeoutMs: 10000 });
    const hAb = await dAbort.assign({ taskId: 't-ab', title: 'x', brief: 'y' });
    const abRes = await dAbort.abort(hAb);
    eq('abort 返回 ok:true', abRes.ok, true);
    const after = await dAbort.readResult(hAb);
    eq('abort 后 readResult 判 failed', after.status, 'failed');
    eq('带 aborted:true 标记', after.aborted, true);
  }

  console.log('\n[8] inlineCapture 与 configSchema 校验');
  {
    nextBehavior = { mode: 'ok', replyText: '短答 OK' };
    const d = new OpenAICompatibleDriver({ id: 'ic', baseUrl, model: 'mock-model' });
    const ic = await d.inlineCapture({ prompt: '说一句 OK' });
    eq('inlineCapture 成功', ic.ok, true);
    eq('inlineCapture 返回正文', ic.text, '短答 OK');

    const cfg = {
      version: 2,
      drivers: [{
        id: 'deepseek',
        kind: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        apiKey: '',
        model: 'deepseek-chat',
        timeoutMs: 60000,
        healthTimeoutMs: 5000,
        systemPrompt: '你是助手',
        temperature: 0.3,
        maxTokens: 2048,
        headers: { 'X-Custom': 'yes' },
        cost: 1.5,
        capabilities: { text: 0.9 },
      }],
    };
    const errs = validateConfig(cfg, JSON.stringify(cfg, null, 2));
    eq('configSchema 接受全部新字段', errs.length, 0);
  }
} finally {
  server.close();
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${'='.repeat(50)}`);
if (fail) {
  console.log(`失败 ${fail} 项 / 通过 ${pass} 项：${failures.join(', ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
