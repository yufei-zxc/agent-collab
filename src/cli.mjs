#!/usr/bin/env node
/**
 * agent-collab CLI —— 可演示入口。
 *
 *   node src/cli.mjs drivers                      探活所有配置成员
 *   node src/cli.mjs route                        预览路由打分（不派单）
 *   node src/cli.mjs discuss "问题"                只跑一场讨论，看终稿
 *   node src/cli.mjs mock                         跑 mock 全链路（讨论→派单→执行→验收→汇总→通知）
 *   node src/cli.mjs mock --no-discussion         跳过讨论，用内置任务直接验证派单链路
 *   node src/cli.mjs mock --with-approval         额外加一个不可逆任务，验证批准闸门
 *   node src/cli.mjs mock --with-approval --approve   闸门演示后自动批准并续跑
 *   node src/cli.mjs approvals <会话目录>          列出待批准/已决定
 *   node src/cli.mjs approve <会话目录> <taskId...> [--by 名字] [--note 备注]
 *   node src/cli.mjs reject  <会话目录> <taskId...> [--by 名字] [--note 备注]
 *   node src/cli.mjs resume  <会话目录>            只执行「已批准但尚未执行」的任务
 *   node src/cli.mjs conversations list/switch/register  账号 epoch 与会话墓碑（switch 指被切走的旧账号）
 *   node src/cli.mjs panel  [--port 7788]         启动协作面板（待审批/路由预览/一键批准续跑）
 *   node src/cli.mjs demo   [--port 7788]         跑一次完整链路并打开面板
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDrivers } from './drivers/factory.mjs';
import { CollabController } from './controller/CollabController.mjs';
import { ConversationRegistry } from './controller/conversations.mjs';
import { ApprovalStore } from './controller/approvals.mjs';
import { normalizeRequirements } from './controller/router.mjs';
import { Notifier } from './notify/channels.mjs';
import { createPanelServer } from './panel/server.mjs';
import { validateConfig, formatConfigErrors } from './configSchema.mjs';
import { embeddedAsset } from './assets.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// 单文件产物位于项目根目录或任意分发目录，本身就是根；源码模式 src/cli.mjs 需上退一级
const IS_SINGLE = Boolean(globalThis.__COLLAB_ASSETS__);
const ROOT = IS_SINGLE ? HERE : resolve(HERE, '..');

function loadConfig() {
  // 配置来源优先级：环境变量 AGENT_COLLAB_CONFIG > 项目/cwd config/collab.json > 项目/cwd config/collab.example.json > 内嵌默认（单文件分发）
  const candidates = [
    process.env.AGENT_COLLAB_CONFIG,
    join(ROOT, 'config', 'collab.json'),
    join(process.cwd(), 'config', 'collab.json'),
  ].filter(Boolean);
  const exampleCandidates = [
    join(ROOT, 'config', 'collab.example.json'),
    join(process.cwd(), 'config', 'collab.example.json'),
  ];
  let rawText = null;
  let configDir = join(ROOT, 'config');
  let embedded = false;
  for (const p of candidates) {
    if (existsSync(p)) { rawText = readFileSync(p, 'utf8'); configDir = dirname(resolve(p)); break; }
  }
  if (rawText == null) {
    for (const p of exampleCandidates) {
      if (existsSync(p)) {
        rawText = readFileSync(p, 'utf8');
        configDir = dirname(resolve(p));
        console.warn(`[agent-collab] 未找到 config/collab.json，当前使用示例配置 ${p}。如需自定义，请复制为 config/collab.json 或设置 AGENT_COLLAB_CONFIG。`);
        break;
      }
    }
  }
  if (rawText == null) {
    rawText = embeddedAsset('config/collab.json');
    if (rawText == null) throw new Error(`找不到配置：${candidates.join(' / ')}，且无示例配置或内嵌默认`);
    configDir = ROOT;
    embedded = true;
  }
  const raw = JSON.parse(rawText);
  // 未知键静默忽略是踩过的坑（键名写错=配置没生效但没人知道），这里直接报错带行号
  const errs = validateConfig(raw, rawText);
  if (errs.length) throw new Error(`配置 schema 校验失败：\n${formatConfigErrors(errs)}`);
  const rawSessions = raw.sessionsRoot;
  // 内嵌配置来自 config/collab.json（默认相对 config/ 的 ../sessions）；单文件无外部配置时
  // configDir 就是产物所在目录，须将默认 ../sessions 收敛到同级 ./sessions，避免向上逃逸到父目录/根目录
  const defaultSessions = embedded
    ? resolve(configDir, !rawSessions || rawSessions === '../sessions' ? './sessions' : rawSessions)
    : resolve(configDir, rawSessions ?? '../sessions');
  return {
    ...raw,
    // 配置目录要带出来：方案/团队预设落在 config/presets.json，与 collab.json 同处，
    // 单文件分发时 configDir 就是产物所在目录，不会写到用户 cwd 里去。
    configDir,
    sessionsRoot: process.env.AGENT_COLLAB_SESSIONS ?? defaultSessions,
    panel: { port: 7788, host: '127.0.0.1', ...(raw.panel ?? {}) },
  };
}

function buildController(config, { verbose = true } = {}) {
  const { drivers, skipped } = createDrivers(config.drivers);
  if (skipped.length && verbose) {
    console.log('已跳过成员：');
    for (const s of skipped) console.log(`  - ${s.id}：${s.reason}`);
  }
  const outbox = join(config.sessionsRoot, 'outbox.jsonl');
  const panelUrl = config.panel?.enabled === false
    ? null
    : `http://${config.panel.host}:${config.panel.port}`;
  // enabled:false 的通道直接剔除：配置里留一行占位，不必为了关掉 wecom 去删配置
  const channels = (config.notify?.channels ?? [{ type: 'json' }])
    .filter((c) => c.enabled !== false)
    .map((c) => (c.type === 'json' ? { ...c, path: outbox } : c));
  const notifier = new Notifier({ channels, outboxPath: outbox, panelUrl });

  const controller = new CollabController({
    drivers,
    sessionsRoot: config.sessionsRoot,
    cardsDir: config.configDir ? join(config.configDir, 'agents') : null,
    notifier,
    routePolicy: config.routePolicy,
    // 调度开关：不配就是串行（与旧行为一致）
    scheduler: config.scheduler,
    onEvent: verbose
      ? (evt) => {
          if (evt.type === 'discussion.done') console.log(`  讨论完成：${evt.rounds} 轮`);
          if (evt.type === 'task.assigned') console.log(`  派单 → ${evt.driver}（${evt.taskId}，得分 ${evt.score}）`);
          if (evt.type === 'task.verified') console.log(`  验收 ${evt.ok ? '通过' : '不通过'}（${evt.taskId}）`);
          if (evt.type === 'task.failed') console.log(`  执行失败（${evt.taskId}）`);
          if (evt.type === 'task.pending') console.log(`  待批准（${evt.taskId}，${evt.approvalId}）`);
          if (evt.type === 'task.rejected') console.log(`  人工拒绝（${evt.taskId}）`);
        }
      : () => {},
  });
  return { controller, drivers, skipped, outbox };
}

const MOCK_TASKS = [
  {
    title: '生成方案要点清单',
    brief: '把讨论终稿的核心结论整理成 5 条以内的要点清单，供人工复核。',
    requiredCapabilities: ['file-write'],
    permissionNeeded: 'write',
    acceptance: { minBytes: 120, mustContain: ['要点'] },
  },
  {
    title: '生成风险与短板分析',
    brief: '列出本方案最可能失败的三个风险点及应对措施。',
    requiredCapabilities: ['file-write'],
    permissionNeeded: 'write',
    acceptance: { minBytes: 120, mustContain: ['风险'] },
  },
];

/** 不可逆任务：用来验证「默认挂起、批准后才跑」的闸门。 */
const APPROVAL_TASK = {
  taskId: 'task-archive',
  title: '归档并清理临时目录',
  brief: '把 <workspace>/tmp-demo 下的中间产物归档到 archive 子目录并删除原文件。',
  requiredCapabilities: ['file-write'],
  permissionNeeded: 'irreversible',
  acceptance: { minBytes: 40, mustContain: ['归档'] },
};

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      rest.push(a);
      continue;
    }
    const body = a.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    // 支持 `--by tester` 与 `--by=tester` 两种写法：
    // 只认 `=` 会让「--by 张三」里的姓名被当成 taskId（实测踩到）
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[body] = next;
      i++;
    } else {
      flags[body] = true;
    }
  }
  return { flags, rest };
}

async function cmdDrivers() {
  const config = loadConfig();
  const { controller, outbox, skipped } = buildController(config, { verbose: false });
  const probes = await controller.probeDrivers();
  console.log('成员探活：');
  for (const p of probes) {
    console.log(`  ${p.ok ? '✓' : '✗'} ${p.id}${p.kind === 'mock' ? ' [模拟]' : ''}（${p.kind}，cost ${p.cost ?? 1}）— ${p.detail ?? ''}`);
  }
  if (!probes.length) console.log('  （配置里没有启用任何成员）');
  // 禁用/跳过显式告警：静默跳过曾被误判成「成员不存在」
  if (skipped.length) {
    console.log('\n已禁用/跳过的成员：');
    for (const s of skipped) console.log(`  - ${s.id}：${s.reason}`);
  }
  console.log(`\n会话目录：${config.sessionsRoot}`);
  console.log(`通知落盘：${outbox}`);
}

async function cmdRoute() {
  const config = loadConfig();
  const { controller } = buildController(config, { verbose: false });
  await controller.probeDrivers();
  console.log('\n路由预览（只打分，不派单）：\n');
  for (const t of [...MOCK_TASKS, APPROVAL_TASK]) {
    const d = controller.previewRoute(t);
    console.log(`▸ ${t.title}｜需要：${normalizeRequirements(t.requiredCapabilities).map((r) => r.id).join('、') || '（无）'}`);
    if (!d.picked) {
      console.log('  ✗ 无可接单成员');
    } else {
      console.log(`  → ${d.picked.driver.id}（得分 ${d.picked.score}）`);
    }
    for (const c of d.ranked) {
      console.log(`    ${c.driverId.padEnd(14)} score ${String(c.score).padEnd(7)} fit ${String(c.fit).padEnd(6)} avail ${String(c.availability).padEnd(6)} cost ${c.cost}`);
    }
    for (const r of d.rejected) {
      console.log(`    淘汰 ${r.driverId.padEnd(11)} ${r.reason}`);
    }
    console.log('');
  }
}

async function cmdDiscuss(objective) {
  const config = loadConfig();
  const { controller } = buildController(config);
  const r = await controller.discuss({ objective, workspace: config.sessionsRoot });
  if (!r.ok) {
    console.error('讨论失败：', r.error);
    process.exitCode = 1;
    return;
  }
  console.log(`\n会话：${r.sessionId}｜轮次：${r.rounds}｜终止：${r.decision?.category ?? '-'}`);
  console.log('\n--- 终稿 ---\n');
  console.log(r.plan?.slice(0, 2000) || '(空)');
}

async function cmdMock(argv) {
  const { flags } = parseFlags(argv);
  const config = loadConfig();
  const { controller, outbox } = buildController(config);
  const skipDiscussion = Boolean(flags['no-discussion']);
  const tasks = flags['with-approval'] ? [...MOCK_TASKS, APPROVAL_TASK] : [...MOCK_TASKS];

  console.log(`\n=== mock 全链路（${skipDiscussion ? '跳过讨论' : '含讨论'}${flags['with-approval'] ? '，含批准闸门' : ''}）===\n`);
  const result = await controller.run({
    objective: '评估把讨论结论转化为可执行任务的协作方案',
    templateId: 'tech-selection',
    maxRounds: 2,
    tasks,
    sessionLabel: 'mock-demo',
    skipDiscussion,
  });

  if (!result.ok && result.stage === 'discussion') {
    console.error('失败：', result.error);
    process.exitCode = 1;
    return;
  }

  printResults(result);

  if (result.pendingApprovals?.length) {
    console.log(`\n待批准 ${result.pendingApprovals.length} 条：`);
    for (const p of result.pendingApprovals) {
      console.log(`  · ${p.taskId}｜${p.title}｜${p.permissionNeeded}｜指纹 ${p.fingerprint}`);
    }
    console.log(`\n批准：node src/cli.mjs approve ${result.session.dir} ${result.pendingApprovals.map((p) => p.taskId).join(' ')}`);
  }

  if (flags.approve && result.pendingApprovals?.length) {
    console.log('\n=== 自动批准并续跑（演示用）===\n');
    const resumed = await controller.resume({
      sessionDir: result.session.dir,
      decisions: result.pendingApprovals.map((p) => ({
        taskId: p.taskId,
        decision: 'approve',
        decidedBy: 'cli-demo',
        note: 'mock 演示自动批准',
      })),
    });
    printResults(resumed);
  }

  console.log(`通知：${outbox}`);
}

/**
 * 派自己的任务清单：node src/cli.mjs run <tasks.json> [--label 名] [--no-discussion] [--approve]
 * tasks.json 可以是任务数组，或 {objective, tasks, sessionLabel, skipDiscussion, maxRounds}。
 * 退出码：全部验收通过且无待批准 = 0，否则 1（方便脚本串联）。
 */
async function cmdRun(argv) {
  const { flags, rest } = parseFlags(argv);
  const tasksPath = rest[0] ?? flags.tasks;
  if (!tasksPath) {
    console.error('用法：node src/cli.mjs run <tasks.json> [--label 名] [--no-discussion] [--approve]');
    process.exitCode = 1;
    return;
  }
  let spec;
  try {
    spec = JSON.parse(readFileSync(resolve(tasksPath), 'utf8'));
  } catch (error) {
    console.error(`读取任务文件失败：${error.message}`);
    process.exitCode = 1;
    return;
  }
  const tasks = Array.isArray(spec) ? spec : spec.tasks;
  if (!Array.isArray(tasks) || !tasks.length) {
    console.error('tasks.json 必须是任务数组，或含非空 tasks 数组的对象');
    process.exitCode = 1;
    return;
  }
  const config = loadConfig();
  const { controller, outbox } = buildController(config);
  const result = await controller.run({
    objective: (Array.isArray(spec) ? null : spec.objective) ?? '显式任务清单派单',
    templateId: Array.isArray(spec) ? undefined : spec.templateId,
    maxRounds: Array.isArray(spec) ? undefined : spec.maxRounds,
    tasks,
    sessionLabel: flags.label ?? (Array.isArray(spec) ? null : spec.sessionLabel) ?? 'run',
    skipDiscussion: flags['no-discussion'] === true || (!Array.isArray(spec) && spec.skipDiscussion === true),
    approveIrreversible: flags.approve === true,
  });
  if (!result.ok && result.stage === 'discussion') {
    console.error('失败：', result.error);
    process.exitCode = 1;
    return;
  }
  printResults(result);
  console.log(`\n账本：${join(result.session.dir, 'ledger.jsonl')}`);
  console.log(`总结：${result.summaryPath}`);
  console.log(`通知：${outbox}`);
  if (result.pendingApprovals?.length) {
    console.log(`\n待批准 ${result.pendingApprovals.length} 条：`);
    for (const p of result.pendingApprovals) console.log(`  · ${p.taskId}｜${p.title}｜${p.permissionNeeded}`);
    console.log(`\n批准：node src/cli.mjs approve ${result.session.dir} ${result.pendingApprovals.map((p) => p.taskId).join(' ')}`);
  }
  if (!result.ok) process.exitCode = 1;
}

function printResults(result) {
  console.log(`\n=== 结果 ===`);
  console.log(`会话目录：${result.session?.dir}`);
  console.log(`任务数：${result.tasks?.length ?? 0}`);
  for (const r of result.results ?? []) {
    const score = r.routing?.score != null ? `，路线分 ${r.routing.score}` : '';
    console.log(`  ${r.accepted ? '✓' : '✗'} ${r.task.title} → ${r.status}（${r.reason}${score}）`);
    if (r.verification) {
      for (const c of r.verification.checks) {
        console.log(`      ${c.ok ? '·' : '×'} ${c.name}: ${c.detail}`);
      }
    }
  }
}

async function cmdApprovals(dir) {
  if (!dir) {
    console.error('用法：node src/cli.mjs approvals <会话目录>');
    process.exitCode = 1;
    return;
  }
  const store = new ApprovalStore(dir);
  const all = store.list();
  if (!all.length) {
    console.log('该会话没有批准记录（可能没有不可逆任务）');
    return;
  }
  for (const a of all) {
    const decided = a.status === 'pending'
      ? ''
      : `（${a.decidedBy ?? '未知'}，${a.decidedAt}${a.note ? `，${a.note}` : ''}）`;
    console.log(`[${a.status}] ${a.taskId}｜${a.title}｜权限 ${a.permissionNeeded}${decided}`);
    console.log(`          指纹 ${a.fingerprint}｜产物 ${a.outputPath}`);
  }
}

async function cmdResume(dir, flags) {
  if (!dir) {
    console.error('用法：node src/cli.mjs resume <会话目录>');
    process.exitCode = 1;
    return;
  }
  const config = loadConfig();
  const { controller } = buildController(config);
  const resumed = await controller.resume({ sessionDir: dir, decisions: [] });
  printResults(resumed);
  if (resumed.pendingApprovals?.length) {
    console.log(`\n仍有 ${resumed.pendingApprovals.length} 条待批准`);
  }
}

async function cmdDecide(dir, ids, decision, flags) {
  if (!dir || !ids.length) {
    console.error(`用法：node src/cli.mjs ${decision} <会话目录> <taskId...> [--by 名字] [--note 备注]`);
    process.exitCode = 1;
    return;
  }
  const config = loadConfig();
  const { controller } = buildController(config);
  const decidedBy = typeof flags.by === 'string' ? flags.by : (process.env.USERNAME ?? 'human');
  const note = typeof flags.note === 'string' ? flags.note : null;

  const resumed = await controller.resume({
    sessionDir: dir,
    decisions: ids.map((taskId) => ({ taskId, decision, decidedBy, note })),
  });
  printResults(resumed);
  if (resumed.pendingApprovals?.length) {
    console.log(`\n仍有 ${resumed.pendingApprovals.length} 条待批准`);
  }
}

// ------------------------------------------------------------------ 会话注册表

function printConversations(accountKey, snapshot) {
  console.log(`账号：${accountKey}`);
  console.log(`epoch：${snapshot.epoch}${snapshot.exists ? '' : '（未登记，首次派单会建立）'}`);
  console.log(`会话：${snapshot.conversations.length} 个`);
  for (const row of snapshot.conversations) {
    const mark = row.status === 'revoked' ? '失效' : '可用';
    console.log(`  - [${mark}] ${row.title}（${row.conversationId}）driver=${row.driverId} epoch=${row.epoch}`);
  }
}

function cmdConversations(action, flags) {
  const config = loadConfig();
  const registry = ConversationRegistry.under(config.sessionsRoot);
  const accountKey = typeof flags.account === 'string' ? flags.account.trim() : '';
  if (!accountKey) {
    console.error('用法：node src/cli.mjs conversations <list|switch|register> --account <账号标识>');    process.exitCode = 1;
    return;
  }

  if (action === 'list' || action === undefined) {
    printConversations(accountKey, registry.listConversations(accountKey));
    return;
  }
  if (action === 'switch') {
    const reason = typeof flags.reason === 'string' ? flags.reason : 'manual-switch';
    const result = registry.switchAccount(accountKey, { reason });
    console.log(`已标记账号 ${result.accountKey} 切走：epoch ${result.epoch}，失效会话 ${result.revoked} 个`);
    console.log('（accountKey 指被切走的旧账号；新账号首次用 conversations register 建立新绑定）');
    return;
  }
  if (action === 'register') {
    const driverId = typeof flags.driver === 'string' ? flags.driver : '';
    const conversationId = typeof flags.id === 'string' ? flags.id : '';
    if (!driverId || !conversationId) {
      console.error('用法：node src/cli.mjs conversations register --account <账号> --driver <driverId> --id <conversationId> [--title 标题]');
      process.exitCode = 1;
      return;
    }
    const row = registry.registerConversation({
      accountKey,
      driverId,
      conversationId,
      title: typeof flags.title === 'string' ? flags.title : undefined,
    });
    console.log(`已登记：${row.title}（${row.conversationId}）epoch=${row.epoch}`);
    return;
  }
  console.error(`未知动作：${action}；只支持 list / switch / register`);
  process.exitCode = 1;
}

// ------------------------------------------------------------------ 面板

/** 探测端口是否可绑（关掉连接即释放，供随后的 listen 使用）。 */
function probePort(port, host) {
  return new Promise((resolve) => {
    const s = createNetServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

/**
 * 起面板。
 *
 * 端口先探后绑，是为了让「通知里的面板链接」和实际监听端口一致：
 * 如果先绑 7788 失败再顺延到 7789，controller 里早就算好的 panelUrl 仍然是 7788，
 * 企业微信里点进去是个死链接 —— 这类错很难在日志里发现，只能在设计上避开。
 *
 * @returns {Promise<{panel: object, url: string, port: number, controller: object}>}
 */
async function startPanel(config, port) {
  const base = Number(port) || config.panel.port;
  const host = config.panel.host;
  let actual = null;
  for (let i = 0; i < 10; i++) {
    if (await probePort(base + i, host)) { actual = base + i; break; }
  }
  if (!actual) throw new Error(`端口 ${base} 起连续 10 个都被占用，请用 --port 指定别的`);

  config.panel.port = actual; // 写回配置，之后 buildController 算出的 panelUrl 才是对的
  const { controller } = buildController(config, { verbose: false });
  const panel = createPanelServer({
    controller,
    sessionsRoot: config.sessionsRoot,
    presetsPath: join(config.configDir ?? join(ROOT, 'config'), 'presets.json'),
    // V2 阶段 1：成员仓库 / 职位系统落盘到 config 同目录，成员清单取 collab.json 原始 drivers（含已禁用）
    configDir: config.configDir ?? join(ROOT, 'config'),
    driverSpecs: config.drivers,
    notifyChannels: config.notify?.channels ?? [],
    log: (entry) => {
      // 只打 entry.error 会把「没有 error 字段的告警」整条丢掉，
      // 例如 job-taskid-collision —— 传了 log 也等于没传（收敛复审 R8-A 的实质）。
      // 除常规 dispatch 外一律输出，保证故障与告警在生产可见。
      if (!entry || entry.action === 'dispatch') return;
      const tail = entry.error ?? JSON.stringify(entry);
      console.error(`[panel] ${entry.action ?? 'event'} ${tail}`);
    },
  });
  const info = await panel.listen(actual, host);
  if (actual !== base) console.log(`端口 ${base} 被占用，面板改用 ${actual}`);
  // 把实际端口写进固定文件：端口顺延后，脚本和 agent 不必从 7788 开始逐个试探。
  // 写失败只影响「按文件找端口」这一条路，面板本身照常可用，所以不抛错。
  const portFile = join(config.sessionsRoot, '.panel-port.json');
  try {
    mkdirSync(config.sessionsRoot, { recursive: true });
    writeFileSync(portFile, JSON.stringify({
      port: actual, url: info.url, pid: process.pid, startedAt: new Date().toISOString(),
    }, null, 2));
  } catch (error) {
    console.error(`[panel] 端口文件写入失败（${portFile}）：${error?.message ?? error}`);
  }
  return { panel, url: info.url, port: actual, controller };
}

function banner(url) {
  console.log(`\n协作面板：${url}`);
  console.log('  待审批队列 / 路由预览 / 一键批准续跑，Ctrl+C 退出\n');
}

async function cmdPanel(flags) {
  const config = loadConfig();
  const { url } = await startPanel(config, flags.port);
  banner(url);
  await new Promise(() => {}); // 常驻，由 Ctrl+C 结束
}

async function cmdDemo(argv) {
  const { flags } = parseFlags(argv);
  const config = loadConfig();
  const skipDiscussion = Boolean(flags['no-discussion']);
  const withPanel = !flags['no-panel'];

  console.log('\n=== 完整演示 ===');
  console.log(`会话根目录：${config.sessionsRoot}\n`);

  // 面板先起：端口确定后 panelUrl 才准，跑链路时发出的待批准通知才能直接点进来
  const panelInfo = withPanel ? await startPanel(config, flags.port) : null;
  const controller = panelInfo
    ? panelInfo.controller
    : buildController(config, { verbose: false }).controller;

  // 面板展示 + 终端同时看进度
  controller.onEvent = (evt) => {
    if (evt.type === 'discussion.done') console.log(`  讨论完成：${evt.rounds} 轮`);
    if (evt.type === 'task.assigned') console.log(`  派单 → ${evt.driver}（${evt.taskId}，得分 ${evt.score}）`);
    if (evt.type === 'task.verified') console.log(`  验收 ${evt.ok ? '通过' : '不通过'}（${evt.taskId}）`);
    if (evt.type === 'task.pending') console.log(`  待批准（${evt.taskId}）`);
  };

  // 1) 探活
  const probes = await controller.probeDrivers();
  for (const p of probes) console.log(`  ${p.ok ? '✓' : '✗'} ${p.id}（${p.kind}）：${p.detail ?? ''}`);

  // 2) 跑链路（含一个不可逆任务，验证闸门）
  console.log(`\n--- 跑一次协作（${skipDiscussion ? '跳过讨论' : '含讨论'}，含不可逆任务）---`);
  const result = await controller.run({
    objective: '评估把讨论结论转化为可执行任务的协作方案',
    templateId: 'tech-selection',
    maxRounds: 2,
    tasks: [...MOCK_TASKS, APPROVAL_TASK],
    sessionLabel: 'demo',
    skipDiscussion,
  });
  printResults(result);
  console.log(`\n总结：${result.summaryPath}`);
  if (result.pendingApprovals?.length) {
    console.log(`待批准 ${result.pendingApprovals.length} 条 —— 面板里可一键批准续跑`);
  }

  if (panelInfo) {
    banner(`${panelInfo.url}/#session=${result.session.id}`);
    await new Promise(() => {});
  } else {
    console.log('\n（--no-panel：不起面板）');
  }
}

const [, , cmd, ...rest] = process.argv;
const { flags, rest: positional } = parseFlags(rest);

switch (cmd) {
  case 'drivers':
    await cmdDrivers();
    break;
  case 'route':
    await cmdRoute();
    break;
  case 'discuss':
    await cmdDiscuss(rest.join(' ') || '验证讨论链路');
    break;
  case 'mock':
    await cmdMock(rest);
    break;
  case 'run':
    await cmdRun(rest);
    break;
  case 'approvals':
    await cmdApprovals(positional[0]);
    break;
  case 'resume':
    await cmdResume(positional[0], flags);
    break;
  case 'approve':
    await cmdDecide(positional[0], positional.slice(1), 'approve', flags);
    break;
  case 'reject':
    await cmdDecide(positional[0], positional.slice(1), 'reject', flags);
    break;
  case 'conversations':
    cmdConversations(positional[0], flags);
    break;
  case 'panel':
    await cmdPanel(flags);
    break;
  case 'demo':
    await cmdDemo(rest);
    break;
  default:
    console.log(`用法：
  node src/cli.mjs drivers                          探活成员
  node src/cli.mjs route                            预览路由打分（不派单）
  node src/cli.mjs discuss "问题"                    跑一场讨论
  node src/cli.mjs mock                             跑 mock 全链路
  node src/cli.mjs run <tasks.json>                 派自己的任务清单（--label / --no-discussion / --approve）
  node src/cli.mjs mock --no-discussion             跳过讨论只验派单链路
  node src/cli.mjs mock --with-approval             含批准闸门演示
  node src/cli.mjs mock --with-approval --approve   闸门演示后自动批准续跑
  node src/cli.mjs approvals <会话目录>              列出批准记录
  node src/cli.mjs approve <会话目录> <taskId...>    批准并续跑
  node src/cli.mjs reject  <会话目录> <taskId...>    拒绝并记入结果
  node src/cli.mjs resume  <会话目录>                只执行已批准的任务
  node src/cli.mjs conversations list --account <账号>      列出账号下的会话与 tombstone
  node src/cli.mjs conversations switch --account <旧账号>    标记旧账号已切走：epoch+1，旧会话失效
  node src/cli.mjs conversations register --account <账号> --driver <driverId> --id <conversationId> [--title 标题]
  node src/cli.mjs panel  [--port 7788]             启动协作面板
  node src/cli.mjs demo   [--port 7788]             完整演示（跑链路 + 开面板）`);
    break;
}
