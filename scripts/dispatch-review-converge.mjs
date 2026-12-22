// 一次性派单脚本：把本轮修复派给 WorkBuddy 做收敛复审。
// 用 doc-gen 能力锚点路由到 workbuddy-ui（doubao 无此能力）。
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const brief = `你是审查方。只出意见，绝对不要改任何一行代码，也不要改配置。

【背景】
项目 C:\\Users\\<user>\\.dsh\\agent-collab。你上一轮复审（报告见 sessions/20261206071609-review-merge/artifacts/review-merge.md）判【需修改】。
豆包已按你的意见修完，提交 a7814f2（代码）与 519a99e（报告）。本轮请你做**收敛复审**：只判断「必改项是否真的修好了、有没有修出新问题」，不要重开上一轮已结案的话题。

【本轮改动清单（只看这些）】
1. src/panel/workbench.mjs
   - 新增 settleSafe(compute)：把异步收尾的**参数求值**纳入 try/catch，失败记 dispatch-settle-prepare-failed 并仍然 settle。
   - 异步 onOk/onErr 改用 settleSafe；error.message 一律改 error?.message ?? String(error)。
   - 尾部 .catch(() => {}) 改为 .catch(err => safeLog('dispatch-tail-failed', err))。
   - safeLog 上移到同步 try 之前，同步段 catch 里 abort/release 的二次异常改为记 dispatch-abort-failed / dispatch-release-failed（原来是空 catch）。
   - #notify：error?.message ?? String(error)，日志补 sessionId/driverId（取自 catch 内再调一次 this.snapshot()）。#persist 同样改取值。
   - 默认 taskId：仅当 jobs.taskIndex 里该 id 属于**另一个 phase==='running' 的会话**时，才改成 \`\${session.id}-t\${i+1}\`；否则仍是 task-N。产物文件名恒为 task-N.md。
   - JobRegistry 构造函数新增可选 { log }；start 里显式 taskId 跨会话重名时记 job-taskid-collision（带 from/to），不改归属。
2. src/panel/server.mjs：/api/health 增加 pid: process.pid。
3. 启动工作台.ps1：拆出 Get-PanelHealth / Test-PanelAlive；Find-PanelPort 新增 -Confirm 与 -Alive。
   -Confirm 改为「PID 存活 + 同端口重试(1500/1000/2000ms)」，PID 消失才换端口，PID 还在就认它、不另起实例。
   启动轮询改用 -Alive（不等待，但要求应答进程存活）。
4. tests/workbench-abort.mjs 组[10]：原靠 onChange 抛错注入已被 #notify 源头吞掉（空守卫），改为直接 stub lock.release 抛错，断言从「锁已释放」改为「release 失败被隔离并记日志」。
5. 新增 tests/workbench-review-fixes.mjs（51项）、scripts/probe-async-null.mjs。

【必须回答的问题】
R1 settleSafe 是否真的堵死了你上轮 Q7-A 的洞？还有没有**任何**路径能让 settle 不被调用（含 compute 抛非 Error、safeLog 自身抛、settle 内部两步都抛）？尾部 catch 现在记日志，够不够？
R2 #notify 的 catch 里再调一次 this.snapshot() 取 sessionId/driverId —— 这会不会引入新的抛错点或重入问题？取的字段对不对（acquire 失败时 snapshot 可能还没有 sessionId）？
R3 同步段 catch 新增的两条日志，会不会改变「原始错误不被顶替」的语义？safeLog 上移后有没有 TDZ / 重复定义 / 作用域问题？
R4 默认 taskId 的**条件式**加前缀：判据 jobs.get(owner)?.phase === 'running' 对不对？检查与写入之间有没有竞态？加了前缀之后，产物文件名仍是 task-N.md，artifact 接口按 taskId 查会不会对不上（第二个会话用 task-1 查不到自己的产物）？这是不是新引入的不一致？
R5 启动器：Test-PanelAlive 在**没有 pid 字段时返回 true**（兼容老面板），这是不是漏洞？「PID 还在但三次探测都失败就认它」的取舍会不会返回一个已经卡死的面板？Windows PID 复用会不会误判？-Alive 用在启动轮询上，WMI 创建的进程 pid 与真正应答的 node pid 是否一致？
R6 组[10] 改断言之后，这条守卫还有没有意义？原来「锁已释放」的覆盖是不是丢了、需不需要在别处补？
R7 新增的 51 项测试是不是**真守卫**？请做一次变异验证：在临时副本里把 settleSafe 退回成直接 settle，看测试是否真的变红。只在临时目录做，不要动项目文件。
R8 有没有你发现的、上面没列到的**本轮新引入**的真缺陷？

【方法要求】
- 不要照抄本 brief 的描述当结论，自己读源码核实；行号以你实际读到的为准。
- 能跑就跑：node 用 C:\\Program Files\\nodejs\\node.exe。
  tests/workbench-review-fixes.mjs(51) / tests/workbench-abort.mjs(39) / tests/workbench-async-settle.mjs(32) / tests/workbench-s1.mjs(46)
  scripts/probe-async-null.mjs / scripts/probe-async-leak.mjs
- 可在临时目录自建复核脚本或副本，但**不要改动项目里的任何文件**。
- 没验证的部分必须显式写「未验证」，不许用「应该没问题」代替证据。
- 上一轮已判「取舍成立/可接受」的项（Q2 双参 then、Q3 不调 abort、Q5 start 不隔离）不必重开，除非你发现本轮改动把它们破坏了。

【交付格式（三样，缺一不可）】
1. 结论：可合 / 需修改 / 打回
2. 每条问题：位置（文件+函数）+ 证据（原始输出或代码片段）+ 最小改法
3. 复核方式：别人怎么自己验一遍

把报告写进产物文件，不少于 800 字节。`;

const payload = {
  objective: '收敛复审：本轮按复审意见所做的必改项修复',
  sessionLabel: 'review-converge',
  skipDiscussion: true,
  tasks: [{
    title: '收敛复审 a7814f2 的必改项修复',
    brief,
    outputPath: 'review-converge.md',
    requiredCapabilities: ['doc-gen'],
    permissionNeeded: 'write',
    acceptance: { minBytes: 800, mustContain: ['结论', '证据'] },
    deadlineMs: 900000,
  }],
};

const res = await fetch('http://127.0.0.1:7788/api/dispatch', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
});
const data = await res.json();
console.log('status', res.status);
console.log(JSON.stringify(data, null, 2));