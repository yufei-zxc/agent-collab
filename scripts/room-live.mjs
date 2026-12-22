#!/usr/bin/env node
/**
 * 跑一局真实 workbench 房间。
 *
 * --live 必填：不加只打印用法并 exit 1，一发请求都不发。
 * 真实 GUI 成员一轮 30–60 秒，误跑会抢桌面，所以必须显式确认。
 *
 * 用法：
 *   node scripts/room-live.mjs --live --ruleset roundtable --rounds 2 \
 *     --topic "会议厅桥接首跑" --members "p1:doubao,p2:workbuddy-ui"
 */
import { join } from 'node:path';
import {
  RoomRunner, RoomStore, WorkbenchHttpClient, WorkbenchTaskAgent, JsonlTurnLedger,
  ManualAgent,
  roundtable, direct, werewolf, seededRandom, DEFAULT_BASE_URL,
  parseMembers, makeRoomId, buildParticipants, DEFAULT_MAX_STEPS, isManualDriver,
} from '../src/room/index.mjs';
import { readFileSync, existsSync } from 'node:fs';

const USAGE = `用法：
  node scripts/room-live.mjs --live [选项]

必填：
  --live                      确认要跑真实 workbench 单（不加只打印本用法，退出码 1）
  --members "p1:doubao,p2:workbuddy-ui"
                              座位 → 驱动映射；同一驱动可扮演多个座位；
                              写 p3:manual 表示无调试口席位，由本人在面板读题提交

可选：
  --ruleset roundtable|werewolf   默认 roundtable
  --topic "议题"                  默认「会议厅真实运行」
  --seed N                        默认 7
  --rounds N                      圆桌讨论轮数，至少 2（默认 2）；
                                圆桌会自动追加复盘轮；狼人杀仍按上限
  --max-steps N                   最多派几张单（硬保险，不是目标值；
                                默认 roundtable 50 / werewolf 200）
  --root <目录>                   房间落盘根目录，默认 sessions/rooms
  --room <id>                     显式指定新房间 id（已存在会报错）；默认自动生成带毫秒时间戳的唯一 id
  --url <地址>                    workbench 地址，默认 ${DEFAULT_BASE_URL}

示例：
  node scripts/room-live.mjs --live --ruleset roundtable --rounds 2 \\
    --topic "会议厅桥接首跑" --members "p1:doubao,p2:workbuddy-ui"
`;

function parseArgs(argv) {
  const out = { live: false, ruleset: 'roundtable', topic: '会议厅真实运行', seed: 7, rounds: null, members: null, maxSteps: null, root: 'sessions/rooms', url: DEFAULT_BASE_URL, room: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--live') out.live = true;
    else if (a === '--ruleset') out.ruleset = argv[++i];
    else if (a === '--topic') out.topic = argv[++i];
    else if (a === '--seed') out.seed = Number(argv[++i]);
    else if (a === '--rounds') out.rounds = Number(argv[++i]);
    else if (a === '--members') out.members = argv[++i];
    else if (a === '--max-steps') out.maxSteps = Number(argv[++i]);
    else if (a === '--root') out.root = argv[++i];
    else if (a === '--room') out.room = argv[++i];
    else if (a === '--url') out.url = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

// --help 先处理：帮助不该因为没加 --live 就报 exit 1
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

// 不加 --live：只打印用法，不发任何请求
if (!args.live) {
  console.log(USAGE);
  console.log('未加 --live，未发起任何请求。');
  process.exit(1);
}
const RULESETS = { roundtable, direct, werewolf };
const ruleset = RULESETS[args.ruleset];
if (!ruleset) {
  console.error(`未知规则集：${args.ruleset}`);
  process.exit(1);
}
if (!args.members) {
  console.error('缺 --members，例如 "p1:doubao,p2:workbuddy-ui"');
  process.exit(1);
}

let seats;
try { seats = parseMembers(args.members); }
catch (error) { console.error(error.message); process.exit(1); }

if (seats.some((s) => isManualDriver(s.driverId)) && !['roundtable', 'direct'].includes(ruleset.id)) {
  console.error('无调试口本人席位目前只支持圆桌与直聊；狼人杀有夜间私密动作，不走这个入口');
  process.exit(1);
}

// 圆桌人数固定为 2–5 人；狼人杀仍按自己的规则集校验。
if (ruleset.id === 'roundtable' && (seats.length < ruleset.minPlayers || seats.length > ruleset.maxPlayers)) {
  console.error(`圆桌人数必须是 ${ruleset.minPlayers}–${ruleset.maxPlayers} 人：现在 ${seats.length} 人`);
  process.exit(1);
}
if (ruleset.id === 'roundtable' && args.rounds != null
  && (!Number.isInteger(args.rounds) || args.rounds < 2 || args.rounds > 5)) {
  console.error(`圆桌讨论轮数必须是 2–5 的整数：现在 ${args.rounds}`);
  process.exit(1);
}
const driverOf = Object.fromEntries(seats.map((s) => [s.id, s.driverId]));

const client = new WorkbenchHttpClient({ baseUrl: args.url });

// 开始前检查成员：每个非本人 driver 必须存在且 ok。任一不可用直接退出，不偷偷换人。
// 全是本人席位时不碰 /api/drivers：这条路径要能完全离开调试口和面板独立跑。
const drivers = seats.some((s) => !isManualDriver(s.driverId))
  ? await client.listDrivers()
  : [];
const byId = new Map(drivers.map((d) => [d.id, d]));
const missing = [];
for (const s of seats) {
  if (isManualDriver(s.driverId)) continue;
  const d = byId.get(s.driverId);
  if (!d) missing.push(`${s.id} → ${s.driverId}（不存在）`);
  else if (!d.ok) missing.push(`${s.id} → ${s.driverId}（不可用：${d.detail ?? '无详情'}）`);
}
if (missing.length) {
  console.error('以下成员不可用，退出（不换人）：');
  for (const m of missing) console.error(`  - ${m}`);
  process.exit(1);
}
if (!drivers.length) console.log('全本人席位：跳过成员预检，不碰调试口。');
else console.log(`成员检查通过：${seats.map((s) => `${s.id}→${s.driverId}${isManualDriver(s.driverId) ? '（本人）' : ''}`).join(' ')}`);

const participants = buildParticipants(seats);
// 默认 id 带毫秒时间戳：固定 id 会让第二次运行必然撞目录
const roomId = makeRoomId({ ruleset: args.ruleset, seed: args.seed, room: args.room });
const roomDir = join(args.root, roomId);
const store = new RoomStore(args.root);

let clockT = Date.now();
const clock = () => { clockT += 1000; return clockT; };

const runner = new RoomRunner({
  ruleset,
  store,
  agents: new Map(),
  clock,
  random: seededRandom(args.seed),
  roomId,
});

runner.onEvent = (e) => {
  const tag = e.audience === 'all' ? '[公开]' : (e.audience === 'moderator' ? '[主持]' : '[私密]');
  const who = e.actorId ? ` ${e.actorId}` : '';
  let body = '';
  if (e.type === 'speech') body = `「${e.payload.content}」`;
  else if (e.type === 'phase.changed') body = `→ ${e.payload.phase}`;
  else if (e.type === 'vote.cast') body = `投 ${e.payload.targetId ?? '弃票'}`;
  else if (e.type === 'game.ended') body = `胜方 ${e.payload.winner ?? '无'}，原因 ${e.payload.reason}`;
  else if (e.type === 'action.rejected') body = `被拒：${e.payload.reason}`;
  console.log(`  ${tag} #${String(e.seq).padStart(3, '0')} ${e.type.padEnd(16)}${who}${body ? ' ' + body : ''}`);
};

const config = { seed: args.seed };
if (args.rounds != null) {
  if (ruleset.id === 'roundtable') config.discussionRounds = args.rounds;
  else config.maxRounds = args.rounds;
}
// 先 start 让 RoomStore.create 建目录，再建 ledger——ledger 构造器已不再建目录，
// 顺序错了会让 store 误报「房间已存在」。
runner.start({ topic: args.topic, participants, config });
const ledger = new JsonlTurnLedger(roomDir);

// maxSteps 是硬保险，不是目标值：默认按规则集给，6 人狼人杀一局约 22 步
const maxSteps = args.maxSteps ?? DEFAULT_MAX_STEPS[args.ruleset] ?? 200;

for (const s of seats) {
  if (isManualDriver(s.driverId)) {
    runner.agents.set(s.id, new ManualAgent({
      id: s.id,
      roomDir,
      ledger,
      now: clock,
      onPending: ({ actorId, round, phase, timeoutMs }) => {
        console.log(`  [本人席位] 轮到 ${actorId}（第 ${round} 轮 · ${phase}），等待本人在会议厅房间页或终端提交，最长 ${Math.round(timeoutMs / 60000)} 分钟。`);
      },
    }));
    continue;
  }
  runner.agents.set(s.id, new WorkbenchTaskAgent({
    id: s.id,
    driverId: driverOf[s.id],
    client,
    ruleset,
    ledger,
    now: clock,
  }));
}

console.log(`\n房间 ${roomId} 已建，开始派单（硬保险 ${maxSteps} 步）…`);
if (seats.some((s) => isManualDriver(s.driverId))) {
  console.log('本人席位：轮到它时，房间会写 manual/pending.json；在会议厅房间页读题并提交，或写 manual/action.json。');
}
const result = await runner.run({ maxSteps });

console.log('\n--- 结束 ---');
console.log(`  状态：${result.status}　步数：${result.steps}　胜方：${result.winner ?? '无'}　原因：${result.reason ?? '-'}`);
console.log(`  房间目录：${roomDir}`);
console.log(`  事件数：${runner.state.events.length}`);
// turns 数必须读 turns.jsonl：它含 vote/night 动作，拿 speech 条数冒充会让审计误读
const turnsPath = join(roomDir, 'turns.jsonl');
const turnLines = existsSync(turnsPath)
  ? readFileSync(turnsPath, 'utf8').split('\n').filter(Boolean).length
  : 0;
console.log(`  turns 数：${turnLines}（读自 turns.jsonl）`);
console.log(`  发言数：${runner.state.events.filter((e) => e.type === 'speech').length}`);
process.exit(0);


