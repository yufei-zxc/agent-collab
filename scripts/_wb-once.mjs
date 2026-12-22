/**
 * 一次性真机验证：WorkBuddy CDP 成员能否真的接单并写出产物。
 * 有真实副作用：会在 WorkBuddy 里新建一个任务会话并消耗额度。
 * 全过程写 wb-once.log 并截图，便于中途失去终端时复盘。
 */
import { mkdirSync, existsSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WorkBuddyDriver } from '../src/drivers/WorkBuddyDriver.mjs';
import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';

const LOG = 'wb-once.log';
const SHOT_DIR = '.driver-shots';
const OUTPUT = process.env.WB_ONCE_OUTPUT || join(tmpdir(), 'agent-collab-wb-check2.md');
mkdirSync(dirname(OUTPUT), { recursive: true });
mkdirSync(SHOT_DIR, { recursive: true });
writeFileSync(LOG, '');

const log = (...a) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${a.map(String).join(' ')}`;
  console.log(line);
  appendFileSync(LOG, `${line}\n`);
};

async function shot(name) {
  try {
    const t = pickTarget(await listTargets('http://127.0.0.1:9223'), {
      type: 'page',
      urlIncludes: ['renderer/index'],
    });
    const s = await CdpSession.connect(t.webSocketDebuggerUrl);
    await s.send('Page.enable');
    const { data } = await s.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(`${SHOT_DIR}/${name}.png`, Buffer.from(data, 'base64'));
    s.close();
    log(`截图 ${name}.png`);
  } catch (e) {
    log(`截图失败 ${name}: ${e.message}`);
  }
}

const driver = new WorkBuddyDriver({ id: 'workbuddy-ui', endpoint: 'http://127.0.0.1:9223' });
const health = await driver.health();
log('探活:', health.ok, health.detail);
if (!health.ok) process.exit(1);

const task = {
  taskId: 'wb-check',
  title: '机器验收说明',
  brief: '请写一段说明：为什么任务验收必须由机器校验而不是执行者自我汇报。要求 150 字以上，中文，条理清楚。',
  outputPath: OUTPUT,
  acceptance: { minBytes: 200, mustContain: ['验收'] },
  requiredCapabilities: ['file-write'],
};

log('派单中（会新建会话）...');
let handle;
try {
  handle = await driver.assign(task);
} catch (e) {
  log('派单抛错:', e.name, '|', e.message);
  if (e.stack) log('堆栈:', e.stack.split('\n').slice(0, 6).join(' / '));
  await shot('00-assign-failed');
  process.exit(2);
}
log('派单步骤:', JSON.stringify(handle.steps).replace(/"url":"[^"]*"/g, '"url":"<省略，含会话种子参数>"'));
await shot('01-after-send');

const deadline = Date.now() + 360000;
let last = null;
let i = 0;
while (Date.now() < deadline) {
  const r = await driver.readResult(handle);
  if (r.status !== 'running') {
    last = r;
    break;
  }
  if (++i % 3 === 0) {
    log(
      `轮询 ${Math.round((Date.now() - handle.assignedAt) / 1000)}s 产物=${r.artifactExists} 干活中=${r.working}`,
    );
    if (i % 6 === 0) await shot(`poll-${i}`);
  }
  await new Promise((res) => setTimeout(res, 3000));
  last = r;
}
log('最终:', JSON.stringify(last));
await shot('99-final');

if (last?.status === 'done' && existsSync(OUTPUT)) {
  const body = readFileSync(OUTPUT, 'utf8');
  log('产物字节:', Buffer.byteLength(body), '含「验收」:', body.includes('验收'));
  log('产物预览:', body.slice(0, 160).replace(/\n/g, ' '));
} else {
  log('未完成，产物存在:', existsSync(OUTPUT));
}
process.exit(0);
