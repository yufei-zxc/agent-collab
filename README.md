# agent-collab

> **第一次用请读 [`USER-GUIDE.md`](./USER-GUIDE.md)**：这是什么、两条上手路线、三个成员怎么启动、界面怎么用、常见问题、分享给别人要改哪几处路径。不需要懂代码。
> **接手开发请读 [`HANDOVER-TO-DOUBAO.md`](./HANDOVER-TO-DOUBAO.md)**：当前真实状态、60 秒上手命令、待办优先级与验收标准、禁区清单、已踩过的坑。
> 需要历史背景与完整风险清单再读 [`HANDOVER.md`](./HANDOVER.md)。

把「讨论结论」变成「可验收的真任务」。当前进度：**P0 探针 → P1 统一接口 + Mock 全链路 → P2 能力路由 + 人工批准闸门 → P3 协作面板 + 企业微信通知 → 真实成员接通（豆包 + WorkBuddy UI + 千问办公 UI，均通过真机验证）→ P0-A 会话锁定 + P0-B 跨成员择优真机验证 → V2 权限/质量/验收补齐 → V2.3 Agent 自主求助与动态编队（生产灰度 + 真实三 Agent 闭环 + P1 9/9 完成；邀请与审批通知走企业微信机器人，飞书通道已禁用）**。5 个成员可用；核心命题按「链路 + 配置择优」口径已验证（2/5 成员为 mock），稳态「便宜干粗活」存在反例，见 [`docs/P0B-VERIFICATION.md`](./docs/P0B-VERIFICATION.md) 与 [`docs/REVIEW-RESPONSE-20261204.md`](./docs/REVIEW-RESPONSE-20261204.md)。最新状态与验收结论见 [`docs/工作台项目进度.md`](./docs/工作台项目进度.md) 及 [`docs/V2.3/final-acceptance-report.md`](./docs/V2.3/final-acceptance-report.md)（分支 `v2.3-dynamic`，V2.3 代码最终提交 `331301b`，当前 HEAD 见 `git log`，未 push）。

## 边界

- **不重写编排**：讨论仍由 `dsh-debate` 的 core 跑（通过 `debateBridge.mjs` 薄调，core 零改动）。
- **不碰 DSH 本体**：独立目录、独立进程，可脱离宿主单跑。
- **只信产物**：任务必须带 `outputPath + acceptance`，验收由机器判定，不看「我做好了」这类回报。
- **批准不靠布尔开关**：不可逆动作落成待办记录，带任务指纹，批准后才执行。

## 形态级限制（派单前必读）

- **三个真成员都是 GUI 附着**：豆包走 CDP 9222、WorkBuddy 走 CDP 9223、千问办公走 CDP 9225，共用同一块真人桌面。这不是 bug，是形态——它决定了这个团队**只能在你不用电脑的时候干活**，否则派单会和你抢界面。
- **派单期间不要切会话**：WorkBuddy 所有会话共用一个渲染进程，切走即读串。P0-A 会话锁定会检测到切换并显式报 `failed`（`sessionSwitched: true`），但任务本身仍被打断——锁是止损，不是免死。
- **CLI 路线为何搁置**：WorkBuddy 安装包只有 lite 构建（无 TUI、无 `login` 子命令），且账号非标准版取不到 API Key，两条自助路都已证伪（详见下文 WorkBuddy 成员节）。不要再去扫码或索要 Key。
- **Mock 产物无实质内容**：文件头自标「由 MockDriver 生成」。验证报告里 mock 命中必须单列，不能拿 mock 证据当真实能力或省钱证据。

## 目录

```
agent-collab/
├─ config/collab.json          成员（能力表 + 成本）与路由权重（改这里，不改代码）
├─ src/
│  ├─ protocol/
│  │  ├─ task.mjs              任务协议：outputPath 绝对路径 + 越界拦截 + 能力需求归一化
│  │  └─ verifier.mjs          验收器：存在/体积/关键词/正则/JSON 键
│  ├─ drivers/
│  │  ├─ MemberDriver.mjs      四方法契约 + 契约校验 + 统一轮询
│  │  ├─ MockDriver.mjs        真写文件的模拟成员（含故障注入）
│  │  ├─ DoubaoDriver.mjs      CDP 驱动豆包「工作 + 本地电脑」
│  │  ├─ WorkBuddyCliDriver.mjs 内置 codebuddy CLI（-p 非交互，需注入凭据）
│  │  ├─ WorkBuddyDriver.mjs   CDP 驱动 WorkBuddy（带未校准闸门，回退用）
│  │  ├─ credentials.mjs       凭据解析：env > 文件，令牌只以指纹外露
│  │  ├─ driverUtils.mjs       指令拼接 / 产物检查 / 干活判定（driver 公共纯函数）
│  │  ├─ cdp.mjs               极简 CDP 客户端（零依赖）
│  │  ├─ doubao-selectors.json 选择器外置，UI 改版只改这里
│  │  ├─ workbuddy-selectors.json  同上，含校准步骤说明
│  │  ├─ qwenwork-selectors.json   千问办公选择器，URL 会话锁
│  │  └─ factory.mjs           按 kind 实例化成员
│  ├─ controller/
│  │  ├─ CollabController.mjs  讨论→拆解→路由→执行→验收→汇总→通知，含 resume
│  │  ├─ router.mjs            三因子路由（纯函数，可单测、可解释）
│  │  └─ approvals.mjs         批准队列（指纹绑定 + 原子落盘）
│  ├─ notify/channels.mjs      json / console / wecom 三种通道（带失败降级）
│  ├─ panel/
│  │  ├─ server.mjs            面板后端：零依赖 HTTP，接口清单见 GET /api，含目录穿越防护
│  │  ├─ workbench.mjs         派单入口、桌面锁、事件流、后台任务登记
│  │  ├─ presets.mjs           方案 / 团队预设与就绪门槛
│  │  ├─ agentTasks.mjs        助手自己的任务拆解与进度
│  │  ├─ activity.mjs          任务动态：快照、差分、进度摘要
│  │  ├─ autoReview.mjs        执行通过后自动派审查单：审查单内容、派与不派的判断、桌面被占用时重试
│  │  └─ index.html            单页面板（派单 / 看板 / 待审批 / 会话详情 / 方案）
│  ├─ debateBridge.mjs         复用 dsh-debate core（不做任何编排）
│  ├─ configSchema.mjs         配置 schema 校验：未知键报错带行号
│  ├─ assets.mjs               内嵌资产读取（单文件回退）
│  └─ cli.mjs                  命令行入口
├─ tests/
│  ├─ mock-e2e.mjs             21 项 P1 全链路 + 失败路径
│  ├─ p2-routing-approval.mjs  29 项 P2 路由打分 + 批准闸门
│  ├─ p3-panel-notify.mjs      54 项 P3 面板接口 + 并发锁 + 通知降级
│  ├─ workbuddy-driver.mjs     50 项 成员契约 + 校准闸门 + 路由淘汰 + 会话锁定
│  ├─ workbuddy-cli-driver.mjs 87 项 CLI 参数拼装 + 输出解析 + 中止/超时 + 路由淘汰
│  ├─ credentials.mjs          60 项 凭据优先级 + 多键解析 + 不泄露 token
│  ├─ config-schema.mjs        12 项 未知键带行号 + 自由键表 + 真实配置零误报
│  ├─ ledger-cost.mjs          14 项 成本账本三字段 + 批准不能覆盖验收
│  └─ cli-run.mjs              17 项 run 入口 + 批准续跑 + env 覆盖 + core 退化
│  ├─ panel-ops.mjs            34 项 手动熔断、就绪门槛、派单自动生成进度
│  ├─ activity.mjs             95 项 任务动态：契约、快照差分、摘要、挂钩、接口、命令行
│  └─ auto-review.mjs          64 项 任务归位置、执行通过后自动派审查单（判断、审查单内容、面板整条链路）
├─ scripts/
│  ├─ agent-tasks.mjs          把任务拆解与进度推到面板
│  ├─ activity.mjs             查看任务动态、写留言
│  ├─ probe-ui.mjs             通用 CDP 界面探测器（给没有选择器的 Electron 应用用）
│  ├─ diagnose-wb.mjs          WorkBuddy 成员诊断（构建产物/凭据/命令表/探活/端口）
│  ├─ set-token.mjs            凭据写入/查看/清除（不回显，不落 shell 历史）
│  ├─ verify-workbuddy-real.mjs 真任务验证（探活→派单→验收，一条命令）
│  ├─ build-single.mjs         单文件打包（esbuild，构建期依赖）
│  └─ _single-smoke.mjs        单文件五组冒烟（只读 + mock，不派真 GUI）
├─ agent-collab.single.mjs     单文件分发产物（build:single 生成）
└─ sessions/                   每次协作一个目录（自包含）
```

## 用法

```bash
node src/cli.mjs run tasks.json [--label 名] [--no-discussion] [--approve]
                                        # 派自定义任务（数组或 {objective,tasks,...}），机器验收
node src/cli.mjs demo                   # 一条命令看全部：跑链路 + 开面板（推荐）
node src/cli.mjs panel                  # 只开面板（默认 7788，占用自动顺延）
node src/cli.mjs drivers                # 探活所有配置成员（含成本）
node src/cli.mjs route                  # 预览路由打分：谁接单、为什么、谁被淘汰
node src/cli.mjs discuss "要评估的问题"   # 只跑讨论，看终稿
node src/cli.mjs mock                   # 全链路：讨论→路由→执行→验收→汇总→通知
node src/cli.mjs mock --no-discussion   # 跳过讨论，只验派单/验收
node src/cli.mjs mock --with-approval   # 追加一个不可逆任务，验证闸门挂起
node src/cli.mjs mock --with-approval --approve   # 闸门演示后自动批准并续跑

node scripts/diagnose-wb.mjs            # WorkBuddy 为什么不可用：构建/凭据/命令表/端口，一条查清
node scripts/set-token.mjs              # 写入 CodeBuddy 凭据（不回显，含中国版网络环境项）
node scripts/set-token.mjs --status     # 查看凭据来源与指纹（不显示 token）

node src/cli.mjs approvals <会话目录>              # 列出待批准/已决定
node src/cli.mjs approve <会话目录> <taskId...>   # 批准并执行（可 --by 名字 --note 备注）
node src/cli.mjs reject  <会话目录> <taskId...>   # 拒绝，记入结果，不执行
node src/cli.mjs resume  <会话目录>               # 只执行「已批准但未执行」的任务

node tests/mock-e2e.mjs               # P1：21 项
node tests/p2-routing-approval.mjs    # P2：29 项
node tests/p3-panel-notify.mjs        # P3：54 项

npm test                              # 1167 项验收（26 个测试文件）
npm run build:single                  # 产出单文件 agent-collab.single.mjs（需 esbuild）
npm run smoke:single                  # 单文件五组冒烟（含空目录内嵌回退）
```

会话产物：

```
sessions/<时间戳>-<标签>/
├─ meta.json         运行元信息（目标、模板、时间）
├─ plan.md           讨论终稿
├─ transcript.json   发言摘要
├─ tasks.json        拆解后的任务（含 outputPath 与验收标准）
├─ results.json      每个任务的结果（resume 时与旧结果合并）
├─ approvals.json    待批准/已决定记录（含任务指纹与批准人）
├─ ledger.jsonl      逐步账本：谁派给谁、各候选得分、淘汰原因、验收细节
├─ artifacts/        各任务产物
└─ summary.md        汇总
```

## 单文件分发

`agent-collab.single.mjs`（仓库根，约 197 KB）把全部源码与四份资产
（`config/collab.json`、两份 selectors、`panel/index.html`）打成一个 ESM 文件，
拷到任何有 Node ≥22 的机器即可跑，**不需要仓库其余文件**：

```bash
node agent-collab.single.mjs drivers          # 无配置时回退内嵌默认配置（mock 成员）
AGENT_COLLAB_CONFIG=/path/collab.json node agent-collab.single.mjs run tasks.json
node agent-collab.single.mjs panel            # 面板页走内嵌 HTML
```

- **路径环境变量化（P1-A）**：`AGENT_COLLAB_CONFIG`（配置）、`AGENT_COLLAB_SESSIONS`（会话根）、
  `WORKBUDDY_CLI_PATH`（CLI）、`DSH_DEBATE_PLUGIN`（讨论插件根）。磁盘资产优先，缺失回退内嵌。
- **讨论退化**：目标机器没装 dsh-debate 时，讨论桥退化为内置 mock 终稿并显式标注
  `fallback:'builtin-mock'`；`allowBuiltinMock:false` 可关闭退化改为如实报失败。不假装真讨论。
- **构建**：`scripts/build-single.mjs` 用 esbuild（仅构建期依赖，不进项目 package.json）。
  本机 esbuild 装在工作区 scratch 目录时用 `ESBUILD_PACKAGE=<包目录>` 指定；否则 `require('esbuild')` 自解析。
- 真成员派单仍需对应桌面端开着调试端口；单文件只解决「代码与资产的分发」，不解决「对端在线」。

## 依赖与调度

任务可以声明「等谁做完」，调度器按依赖就绪 + 成员池容量启动。

| 字段 / 配置 | 说明 |
|---|---|
| `tasks[].dependsOn` | 同批次内的 taskId 数组（最多 20 条）。派单时做存在性、自依赖、成环校验，坏图直接 400 |
| `tasks[].onUpstreamFail` | `skip`（默认）：上游失败/验收不过/受阻/跳过 → 下游 `skipped`；`continue`：照跑（收尾类任务用） |
| 上游 `pending` | 下游保持 `pending` 并写明「等上游批准」，不跳过；批准后续跑会放行 |
| `scheduler.parallel` | `false`（默认）逐条串行；`true` 按池并发 |
| `scheduler.cliMax` / `guiMax` | CLI 成员并发上限（默认 2）/ GUI 成员上限（固定 1，抢真人桌面） |
| 同 workspace 写任务 | 即使开了并行也串行，避免两个成员同时改一个目录；只读任务不受限 |

被跳过的任务不计入通过率分母，summary 与通知里单独报「跳过 N」。

## 三因子路由

派单不再只看「有没有这个能力」，而是三个因子加权：

| 因子 | 计算 | 默认权重 |
|---|---|---|
| 能力匹配 `fit` | 声明能力的加权覆盖度（等级 0..1，按需求 weight 加权） | 0.60 |
| 可用性 `availability` | 探活状态 × 并发余量 × 近期负载（`1/(1+已接单数)`） | 0.25 |
| 成本 `cost` | `最便宜者成本 / 本方成本`，越便宜分越高 | 0.15 |

**硬约束先行，分数只用于「都合格的候选之间排序」**——分数再高也不能掩盖这四类硬伤：

1. 缺能力（`缺能力：gui-control`）
2. 能力等级低于任务门槛（`能力不足：file-write 0.5<0.8`）
3. 探活失败（`探活失败：连不上`）
4. 并发已满（`并发已满（1/1）`）

成员能力在配置里写成表，可带等级：

```json
{ "id": "mock-writer", "kind": "mock", "cost": 1.2,
  "capabilities": { "text": 0.95, "file-write": 0.95, "writing": 0.95 } }
```

老写法 `"capabilities": ["file-write"]` 仍然有效，等价于全部 1.0。

`node src/cli.mjs route` 会打印每个任务的候选得分、淘汰原因和算式的可读形式；
账本的 `task.assigned` 事件同样记录 `ranked`（全部候选分数）与 `rejected`（淘汰原因），
所以「为什么派给他」永远可以复盘。

## 人工批准闸门

`permissionNeeded: 'irreversible'` 的任务默认**不会执行**，而是落成 `approvals.json` 待办：

```json
{
  "approvalId": "ap-a08dfa7490a1875b",
  "taskId": "task-archive",
  "fingerprint": "a08dfa7490a1875b",
  "status": "pending",
  "decidedBy": null,
  "decidedAt": null,
  "note": null
}
```

- **指纹绑定**：`fingerprint = sha256(taskId|title|brief|outputPath|permission)` 前 16 位。
  批准时回查该任务内容是否仍一致——防「批的是归档、跑的是删库」。
- **不可重复决定**：已 `approved` 的记录再决一次会被拒。
- **续跑而非重跑**：`resume` 只执行被批准的任务，其余结果（含已完成的）从 `results.json` 合并，
  不会把整场协作重做一遍。
- **拒绝也留痕**：拒绝的任务状态为 `aborted`，`reason` 写明「人工拒绝：备注」，且不产生产物。

## 协作面板

```bash
node src/cli.mjs demo                      # 跑一次链路 + 直接打开到该会话
node src/cli.mjs panel --port 7788         # 只开面板
```

面板是零依赖的 `node:http` 服务 + 一个静态页，默认只监听 `127.0.0.1`。
它解决的是一个具体问题：批准队列落在 `approvals.json` 里，靠 `cli approvals <目录>` 一处处翻，
真正要人拍板时没人愿意翻——结果就是绕过闸门直接 `--approve`。

四个区域：

| 区域 | 内容 | 能做什么 |
|---|---|---|
| 待审批队列 | 跨会话汇总所有 `pending`，含指令原文、产物路径、任务指纹 | 批准并续跑 / 拒绝 / 路由预览 / 跳到会话 |
| 会话列表 | 每个会话的通过数、待批数、失败数 | 点开看详情 |
| 会话详情 | 任务与验收（含每条校验明细）、动态（时间线，可留言）、账本、批准记录、讨论终稿 | 切 tab 看 |
| 路由预览 | 该任务会派给谁、各候选三因子分数、谁被硬约束淘汰 | 批准前先确认「批了会发生什么」 |

接口（全部同源，前端 `fetch` 即可）。完整清单以 `GET /api` 的返回为准，下面的表是给人读的摘要：

```
GET  /api                               接口清单（程序可读）
GET  /api/health                        存活 + 会话根目录
GET  /api/sessions                      会话摘要列表
GET  /api/session?id=<id>&tail=80       单会话：任务/结果/批准/账本/总结/终稿/动态 activity/自动审查状态 autoReview
GET  /api/job?id=<id>                   一张单跑到哪一步：running / done / failed / interrupted
GET  /api/approvals                     跨会话待审批队列
GET  /api/route?id=<id>&taskId=<tid>    路由预览（只打分不派单）
GET  /api/drivers                       成员探活，带熔断状态
POST /api/drivers/circuit               手动熔断或解除成员：{driverId, action: trip|reset, reason}
GET  /api/lock                          桌面占用情况
GET  /api/stream                        事件流（SSE）
GET  /api/artifact?id=<id>&taskId=<tid> 读取任务产物
POST /api/dispatch                      派单，同步返回 sessionId，执行在后台进行；任务可带 role，autoReview:false 关闭自动派审查
POST /api/decide                        {sessionId, taskIds[], decision, decidedBy, note, resume?}
POST /api/session/notes                 给会话写留言：{sessionId, text, by, taskId?}
GET|POST /api/agent-tasks               助手的任务拆解与进度
POST /api/agent-tasks/status            更新一条进度
GET  /api/presets                       方案、团队、角色位、已注册成员
GET|POST|DELETE /api/teams              团队
GET|POST|DELETE /api/plans              方案
POST /api/plans/clone                   复制方案
GET  /api/plan-preview?id=<id>          方案展开预览，带就绪门槛是否通过
POST|DELETE /api/gates/confirm          确认或取消确认一条就绪门槛（用于系统查不出来的项目）
```

面板启动后把实际端口写进 `sessions/.panel-port.json`。端口被占用顺延到 7789 之后，脚本先读这个文件，读不到再逐个端口试探。

四个安全设计，都有测试覆盖：

1. **目录穿越防护**：`sessionId` 只允许 `[0-9A-Za-z_-]`，解析后还要再校验落在 `sessionsRoot` 内。
   面板能批准不可逆动作，`?id=../../` 读到别人的 `approvals.json` 就等于绕过闸门。
2. **同会话串行锁**：双击「批准并续跑」只会真派单一次。第二次点击发生在续跑还没结束时，入口直接返回 409（`code: resume-in-progress`），
   不排队，调用方超时重试也不会多跑一轮；续跑结束后再批同一个任务，报 `already-decided`。
   P3 测试断言 `driver.calls.assign` 增量为 1。续跑同样登记为一次执行，`GET /api/job` 能看到它。
3. **端口先探后绑**：先 `net` 探测可用端口再建 controller，否则端口顺延后通知里的深链指向旧端口，
   变成死链接。这类错在日志里看不出来，只能在顺序上避开。
4. **请求来源校验**：写请求只收 `application/json`（否则 415）；带 `Origin` 的请求，`Origin` 必须是本机面板地址，
   `Host` 必须是本机地址（否则 403）。浏览器里别的网页因此不能对本机面板发写请求；本机脚本不带 `Origin`，不受影响。

`POST /api/decide` 带 `resume: false` 时只记决定不执行——给「先批下来，等会儿再跑」留出口。

### S1 工作台（2026-12-04）

面板之上叠派单闭环：浏览器里派单、看进度、读产物，全程不敲终端。

| 区块 | 内容 |
|---|---|
| 页面布局 | 三栏（v3 设计稿）：左栏会话列表，中栏「任务执行」进度 + 任务看板 + 会话详情，右栏成员状态 + 待审批；顶栏固定 48px；窗口窄于 1200px 时三栏横向滚动。派单表单与「方案 / 团队」改成占满内容区的面板，右上角「返回看板」退出 |
| 派单表单 | 表单 / JSON 双模式；校验失败 400 带 `field/index`，前端高亮对应字段。每条任务可选「位置」，选了方案才生效；「执行通过后自动派审查单」可取消勾选 |
| 任务看板 | 待派 / 执行中 / 待批准 / 已结束四列（`approval` 独立成列，「待验收」中间态取消）；运行态由 SSE 实时推；卡片上显示这条任务改了几个文件，改了范围之外的文件时加黄色标记；有依赖的卡片带「依赖 N」，未就绪时写「等 t1」，被跳过的是灰色「已跳过」 |
| 产物抽屉 | 点看板卡片：验收明细、成员回复原文（CLI 驱动取解析正文、UI 驱动取页面尾部，最多 4000 字，只展示不参与验收）、上下游任务跳转、这条任务的动态时间线、「正文 / 改动 diff」两个标签（Markdown 渲染、git HEAD 统一 diff，非 git 明确说无基线）、派单当时冻结的路由算式 |
| 顶栏 | 连接模式（SSE 实时 / 轮询兜底）+ 桌面占用横幅（成员、会话、起始时间） |

页面结构以 `docs/WORKBENCH-UI-DESIGN.md`（v3）为准。两处与设计稿的差异：中栏顶部的「任务执行」进度区默认收起成一行；「新建协作」与「方案 / 团队」占满内容区、不叠在看板上。

新增接口：

```
POST /api/dispatch                 同步返回 {sessionId,...}，后台 run 不 await；校验 400 {error,field,index}
GET  /api/stream                   SSE：ledger.append / job.phase / session.updated + 15s ping，断开清理
GET  /api/artifact?id=&taskId=     越界 403 / 二进制 415 / >256KB 截断带 X-Truncated: 1
```

全局 GUI 派单锁：`kind ∈ {doubao, workbuddy}` 串行；占用中第二单 409 `{code:'gui-busy', blockedBy, busySince}`，
不建会话目录；mock 不受限；锁落盘 `sessionsRoot/.gui-lock.json`，死进程锁启动即清理；`/api/health` 带 `lock`。

派单默认不派给模拟成员：模拟成员成本最低，能力够的话会在排序里赢过真实成员。只走链路的演练请求显式传 `excludeMocks: false`。

`outputPath` 口径：表单收文件名 / 相对子路径，服务端落 `sessions/<id>/artifacts/`；绝对路径必须在会话目录内否则 400（任务协议硬约束）。

真机验收与失败修复记录见 `docs/S1-REPORT.md`。

### 任务动态（进度共享）

让正在执行的成员知道：这个会话里之前谁做了什么、改了哪些文件、还剩什么没做。设计与风险见 `docs/工作台优化与任务动态方案-20261206.md` 第 2 节。

**怎么用。** 派单时可以填两个可选字段，整张单填一次，或写在单条任务里：

```json
{
  "objective": "给派单表单加紧急开关",
  "workspace": "C:\\proj",
  "allowedPaths": ["src/", "docs/"],
  "tasks": [{ "title": "改代码", "brief": "……" }]
}
```

- `workspace`：要改的项目目录，必须是绝对路径。不填时只记录会话里新写的产物。
- `allowedPaths`：允许改动的相对路径。改了范围之外的文件，记录里会单独列出来。

**记了什么。** 每个会话目录下有一份 `activity.jsonl`，一条记录对应一件事：分派、改动、受阻、失败、留言、人工决定。
改动记录里有成员、时间、改动的文件清单（新增、修改、删除和增删行数）、任务前后的提交号、报告路径、验收结论、范围外的改动。
成员自己写的「结论」只取产物「## 回报」一节的第一行，用来说明为什么改；改了什么以机器采集为准。

**成员怎么看到。** 成员接单之前，面板把进度摘要放在指令开头（最多 4000 字）：已完成任务的结论和文件清单、受阻或失败的原因、
还没做的任务里哪条是本次派给它的、人工留言、本次允许改动的范围。没有可共享的内容时，指令和原来一字不差。

**人和 agent 怎么查、怎么留言。**

```bash
node scripts/activity.mjs show <会话号> [--json]         # 查看动态
node scripts/activity.mjs note <会话号> --text "开关默认关闭，不要改路由逻辑" --by 小鱼儿
```

也可以直接调接口：`GET /api/session?id=` 的返回里有 `activity`；`POST /api/session/notes` 写留言。
留言的署名只是提示，不代表身份：本机的调用方共用一个面板，面板分不出是谁写的。

**限制。**

- 改动目录是 git 仓库时读 `git status` 和 `git diff --numstat`，不暂存、不提交；不是仓库时对目录下的文件算哈希。
  两种方式最多记 2000 个文件。
- 每条任务在成员接单前拍一次快照、结束后再拍一次。成员开始改动比第一次快照完成还早，或任务结束后还在继续改，这部分改动会漏记或记到下一条任务里。
- 同一会话里如果两个成员同时改同一个目录，前后两次快照分不清是谁改的。现在桌面类成员同一时刻只允许一个派单。
- 改动目录不存在、git 出错时，记录里写「采集失败」和原因，不影响验收和派单。
- 派单时记下的结论不会被面板改写：报告里没有「结论」那一行时，动态记录的说明存的是验收原因，时间线上照原样显示，不冠以「结论」。

### 任务归位置与执行后自动派审查

一张单里的任务可以各归各的位置，执行通过后由面板另派一张审查单。设计与取舍见 `docs/工作台优化与任务动态方案-20261206.md` 第 1 节第 6 条和第 2.3 节第四节。

**怎么用。** 派单时选一个方案，再给每条任务选「位置」（裁决 / 执行 / 审查），不选按执行算。方案的任务模板里也能写位置。

```json
{
  "objective": "给派单表单加紧急开关",
  "planId": "builtin-three-roles",
  "tasks": [
    { "title": "改代码", "brief": "……", "role": "execute" },
    { "title": "出审查意见", "brief": "……", "role": "review" }
  ]
}
```

- 位置对应的成员取自所选方案（方案里该位置填的成员）。它只影响排序，不绕过能力、探活、并发三道硬约束。
  那个位置没有填成员时，用整张单指定的成员；整张单也没指定，就按原来的路由打分。
- 没选方案时不要写位置，写了会返回 400（`field: role`）。批准后续跑沿用派单时的位置，不换人。

**自动派审查单。** 选了方案、方案的审查位置有成员、这张单里有执行类任务、调用方没有写 `autoReview: false` 时，
面板把一份审查约定记在会话目录的 `auto-review.json` 里，会话详情（`GET /api/session`）的返回里也能看到（字段 `autoReview`，此时状态是 `pending`）。
执行会话结束、桌面占用解除之后，面板按下面的规则决定派不派：

| 情况 | 结果 |
|---|---|
| 执行全部验收通过，没有待批准的任务 | 另发一张审查单（新会话，标签 `review`），派给方案里的审查成员 |
| 有任务待批准，或执行没有全部通过 | 不派，原因写进会话目录的 `auto-review.json` 和动态记录；批准续跑后全部通过时会再判断一次 |
| 这张执行会话已经派过审查单 | 不派第二张 |
| 审查成员现在接不了单 | 不换人派（换了可能变成执行者审查自己），原因写进动态 |
| 桌面被别的会话占用（409） | 按 0、5、20、60 秒的间隔重试，仍被占用就放弃，原因写进动态 |

审查单的内容只用机器采集到的信息：执行会话号、目标、改动目录、每条任务的成员和验收结论、报告里成员自己写的结论、
改动文件清单、范围外的改动、任务结束时的提交号、报告路径，再加上方案里审查位置的职责、禁止事项和回复格式要求。
审查单要求报告含 `## 结论`、`## 问题`、`## 复核方式` 三节，按只读任务派发，不交给模拟成员。

审查单是另一张普通的单：它的报告、验收结果都在自己的会话目录里。审查会话自己不会再触发审查。
执行会话的详情头部显示「已派审查单」并可直接跳过去；没派时显示原因。

## 通知

三种通道：`json`（落 `sessions/outbox.jsonl`，离线演示用）、`console`、`wecom`（企业微信群机器人）。

```json
{
  "type": "wecom",
  "enabled": true,
  "mentionOnApproval": ["zhangsan"],
  "timeoutMs": 8000
}
```

webhook 地址只从 `WECOM_WEBHOOK_URL` 环境变量或配置读，不写进代码。
`enabled: false` 的通道会被直接剔除，不必为了关掉它去删配置。

三个实现细节：

- **深链**：待批准通知里带 `http://<host>:<port>/#session=<id>`，点开就是那个会话；
- **只 @ 该 @ 的**：只有 `kind: 'approval'` 的消息会 @ 人，完成类通知不打扰；
- **失败不静默**：webhook 超时（默认 8s）或返回 `errcode != 0`（最常见是 `45009` 限频）
  会判为失败，消息降级写入 `outbox.jsonl` 并标注 `meta.deliveryFailed`，
  调用方也能从返回值拿到具体原因——否则「通知发了」就是一句谎话。
  消息按 UTF-8 字节截断到 3800 字节以内（企微 markdown 上限 4096），并保证不切出半个汉字。

## 加一个新成员

只需实现四个方法，控制器不用改一行：

```js
import { MemberBase } from '../src/drivers/MemberDriver.mjs';

export class MyDriver extends MemberBase {
  constructor() {
    super({
      id: 'my', kind: 'custom', cost: 1,
      capabilities: { 'file-write': 0.9 },   // 或 ['file-write']
    });
  }
  async health() { return { ok: true, detail: '就绪' }; }
  async assign(task) { /* 返回 handle，不等待完成 */ }
  async readResult(handle) { return { status: 'running' | 'done' | 'failed' }; }
  async abort(handle) { return { ok: true }; }
}
```

然后在 `factory.mjs` 的 `REGISTRY` 里加一行，在 `config/collab.json` 的 `drivers` 里加一条配置。
`tests/mock-e2e.mjs` 第 8 组验证了「自定义 driver 无需改编排层即可接入」。

## 任务协议要点

- `outputPath` **必须绝对路径**，且必须落在会话目录内（防路径穿越）。
- `workspace`（可选）：要改的项目目录，必须是绝对路径。`allowedPaths`（可选）：允许改动的相对路径，不能是绝对路径、不能带 `..`。
  这两项用于任务动态，见「协作面板 → 任务动态」。
- `role`（可选）：这条任务由方案里的哪个位置做，取 `decide`、`execute`、`review`，不写按 `execute` 算。只在选了方案的派单里生效，见「协作面板 → 任务归位置与执行后自动派审查」。
- `acceptance` 支持：`minBytes / mustContain / mustMatch / mustNotContain / requiredKeys`。
- `requiredCapabilities` 支持两种写法：
  - `['file-write']` —— 有这项能力即可（等价于 weight 1 / minLevel 0）
  - `[{ id: 'file-write', weight: 3, minLevel: 0.8 }]` —— 加权 + 硬门槛
- `permissionNeeded: 'irreversible'` 默认挂起待批准；`approveIrreversible: true` 只是粗粒度放行，
  正式流程应走 `approve` / `reject` + `resume`。

## 验收为何不可省

MockDriver 会**真的把文件写到 outputPath**。如果它只返回「done」而不产生产物，
验收器会判不通过——P1 测试第 4 组专门验证：
「driver 说完成但没产物 → 验收不通过」。

## WorkBuddy 成员（两条路线，默认走 CLI）

桌面版把**完整的 CLI 打在安装包里**（2026-12-04 实测发现，版本 2.176.0）：

```
C:/Users/<user>/AppData/Local/Programs/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy
```

它支持 `-p/--print`、`--output-format json`、`--permission-mode`、`--add-dir`、`--model`，
是比 CDP 稳得多的入口：不开调试端口、不占用真人桌面、不用校准选择器，一次调用一个产物。

### 路线 A：`workbuddy-cli`（需外部注入凭据，不能自助登录）

**实测结论（2026-12-04）：这个安装包没有可以输 `/login` 的界面。**

`cli/dist/` 里只有 `codebuddy-lite-wb.mjs` 一个构建——`codebuddy.js`（TUI）、
`codebuddy-headless.js`、`lazy/`、`lazy-headless/` 全部缺失，命令表里也没有 `login` 子命令。后果：

| 动作 | 实际结果 |
|---|---|
| 裸跑 `codebuddy` | `Cannot find module '../dist/codebuddy'`，进程直接退出，窗口掉回 cmd 提示符 |
| 带 `-p` 跑 | 能跑，但固定返回 `Authentication required. Please use /login` |
| 输入 `/login` | 打在 cmd 提示符上，报 `not recognized as an internal or external command` |
| `~/.credentials.json` | 不存在（CLI 只认这一个文件 + 两个环境变量） |

所以「扫码登录」在本机不成立：没有界面。桌面端那份 token 由 Electron safeStorage 加密存着，
不去拆（解一次、刷一次就失效，成本高且越界）。

一条命令看清当前状态（只读，不启动任何东西）：

```bash
npm run wb:diagnose        # 或双击 wb-diagnose.cmd
```

**启用分三步，全程不需要界面。**

**第 1 步：拿 API Key。** 本机凭据域是 `www.workbuddy.cn`，属中国版：

```
https://copilot.tencent.com/profile/
```

**第 2 步：存进凭据文件**（不回显、不进 shell 历史）：

```bash
npm run wb:set-token     # 粘贴 key，回车
npm run wb:check         # 真实探活，确认这把 key 能用
```

`set-token` 会连同 `CODEBUDDY_INTERNET_ENVIRONMENT=internal` 一起写入。
**这一项不能漏**——官方文档称之为「用户最常遗漏的配置项」，
不设或设错会连到错误端点，表现就是「key 明明是对的却认证失败」。
文件落在 `.credentials/codebuddy-token`，已排除在 `.gitignore` 外。

**第 3 步：** 把 `config/collab.json` 里 `workbuddy` 的 `enabled` 改成 `true`。

也支持临时覆盖（优先级高于文件，适合 CI 或一次性验证）：

```bash
CODEBUDDY_API_KEY=<key> CODEBUDDY_INTERNET_ENVIRONMENT=internal npm run verify:wb
```

**安全边界**：token 只以 sha256 前 8 位指纹形式出现在任何输出里（detail / meta / 账本 / 面板）；
`npm run wb:status` 随时查看来源与指纹，`--clear` 一句话清除。
凭据被拒时文案是「凭据无效（来源：… 指纹 …）」而不是「没配置」，
所以不会出现「反复重设同一个坏 token」这种事。

派单时实际执行的命令形态：

```
node <cli> -p "<任务指令>" --output-format json --permission-mode acceptEdits --add-dir <产物目录>
```

- `cwd` 与 `--add-dir` 都指向产物目录，写入范围被框住；
- 指令里写死绝对产物路径，并声明「无交互、不要提问」；
- 原始输出落在 `<产物目录>/.driver/<taskId>.<时间>.log`，解析失败或退出码非 0 时这是唯一线索；
- **退出码 0 但没写文件仍报 done + `artifactExists:false`**，交给验收层判死——不把「agent 说做完了」当成「做对了」。

需要更强的本地能力（跑命令、装包）时，把 `permissionMode` 改成 `bypassPermissions`；
需要限定工具时用 `extraArgs: ["--allowedTools", "Read,Write,Edit,Glob,Grep"]`。

### 路线 B：`workbuddy-ui`（CDP 点界面，当前唯一免凭据的路径）

WorkBuddy 是纯 GUI 的 Electron 应用，没有本地 HTTP API。CLI 那条缺凭据入口，
于是 CDP 成了**现在唯一不需要任何凭据就能走通的路**——它复用桌面端已经登录的会话。

**为什么默认关闭**：选择器没校准之前，用猜出来的选择器去点真实界面，
可能点在「删除任务」上——比不工作更糟。所以 driver 里有一道硬闸门：
`workbuddy-selectors.json` 的 `_status` 不是 `calibrated` 时，`health()` 返回失败、`assign()` 直接抛错，
路由会自动把它淘汰，**不会误发任务**（`tests/workbuddy-driver.mjs` 第 5 组专门验证这一点）。

**两步启用**：

```bash
# 1. 右键托盘图标退出 WorkBuddy（不是关窗口：单实例锁会让新参数静默失效），
#    然后双击 wb-debug-restart.cmd —— 它会先确认进程真的退干净了，再带端口启动，并自检端口。
#    端口通了会打印 [OK]，没通会说明是被单实例锁丢了参数。

# 2. 校准选择器（应用起来后）
node scripts/probe-ui.mjs --port 9223 --shot probe-workbuddy.png
```

`probe-ui.mjs` 是通用探测器，对任何 Electron 应用都能用：它列出 targets、
页面里的可编辑元素、带 `data-testid` 的元素、有名字的按钮，并按关键词给出建议选择器。
把确认后的值填进 `workbuddy-selectors.json` 的 `ui.*` 与 `markers.*`，
把 `_status` 改成 `calibrated`，再把 `config/collab.json` 里 `workbuddy-ui` 的 `enabled` 改成 `true`。

调试端口的安全含义：任何本机进程都能通过它控制该应用界面。用完可以改回不带参数启动。

能力与成本：CLI 路线 `cost: 2`，CDP 路线 `cost: 3`（要占用真人桌面）。

## 千问办公成员（QwenWorkDriver）

千问办公是 Electron 应用（实测 2.4.4-26120201），复用 `WorkBuddyDriver` 的 CDP 代码，只换选择器、端口和会话锁模式。

**启动**：`Launcher.exe` 不会把调试参数转给主进程，必须直接启动版本目录里的 `QwenWorkCN.exe`：

```powershell
<QwenWorkCN安装目录>\2.4.4-26120201\QwenWorkCN.exe --remote-debugging-port=9225
```

日常用 `qw-restart-with-cdp.cmd`（会先清进程、再带端口启动并自检），桌面上也放了「千问办公（工作台）」快捷方式，指向同一条命令。

**选择器与锁**：`qwenwork-selectors.json` 已 `calibrated`：
- 输入框 `div[contenteditable="true"][role="textbox"]`，aria-label「描述任务，输入 / 调用技能」；
- `Enter` 发送，按钮兜底 `aria-label="发送消息"`；
- `alwaysNewTask: true`，每单先点 `aria-label="新任务"`，避免写进用户正在看的会话；
- 会话锁用 `session.mode: "url"`：千问切任务会改 URL 里的 `chat=`，正文在切换动画里可能短暂读空，不能用一次正文缺失判切走；发送后等 URL 连续两次不变再锁，避免把草稿页当会话指纹。

成本 `cost: 3`（占桌面）；配置见 `config/collab.json` 的 `qwenwork-ui`。真机链路已验证：面板派单 → 千问执行 → 产物落盘 → 机器验收通过。

## 豆包成员（DoubaoDriver）

前置：豆包以 `--remote-debugging-port=9222` 启动，且当前页处于「工作」模式。

实测确认的关键锚点（2026-12-04）：
- 输入框是 TipTap ProseMirror，必须 `Input.insertText`，直接改 innerText 无效；
- 发送按钮 `button[aria-label="发送"]`，不可用位置启发式（会误点模型选择器）；
- 本地电脑按钮 `data-testid="chat_input_action_mode"`，选中态靠 class 高亮，无 aria 状态；
- 「全部允许」是**权限下拉菜单触发器**，其文字即当前权限值——自动点击会弹菜单挡住输入框，
  因此 driver 只校验不自动切换，不是「全部允许」时记录告警并继续。

启用方式：`config/collab.json` 里把 `doubao` 的 `enabled` 改为 `true`（默认 `cost: 3`，
因为它占用真人桌面，同等条件下路由会优先选便宜成员）。

## 已知限制

- **串行执行**：控制器逐条 `await`，`maxConcurrent` 目前只作为硬上限存在，还没有并行调度。
- **并发判定是进程内状态**：重启后 `load` / `inFlight` 清零，不跨进程共享。
- **豆包中止不可靠**：`abort()` 只能停止跟踪，客户端内任务可能仍在跑。
- **选择器依赖 UI**：豆包改版需更新 `doubao-selectors.json`。
- **Mock 产物无实质内容**：文件头已标注，用于验证链路而非验证分析质量。
- **讨论退化是 mock**：没装 dsh-debate 的机器上讨论桥退化为内置 mock 终稿，标注 `fallback:'builtin-mock'`；`allowBuiltinMock:false` 可关闭。
- **成本是相对指数而非真实计费**：`cost` 只用于排序，不代表实际花费。
- **成本账本是 proxy 口径**：账本 `driverCost / wallMs / desktopMs` 三字段中 cost 为相对指数；`desktopMs` 只计 GUI 附着成员占真人桌面的时长，mock 与 CLI 子进程记 0。
- **稳态负载可能把粗活推给贵成员**：公平性因子 `1/(1+已接单数)` 在当前权重下可压过成本因子（实测反例见 `docs/P0B-VERIFICATION.md` §3.1）；权重调整待拍板。
- **面板无鉴权**：只监听回环地址，靠「本机可信」这一假设。要放局域网必须先加鉴权。
- **面板主链路 SSE 实时（S1）**：`/api/stream` 推账本/阶段/会话事件 + 15s ping；5s 轮询仅作 SSE 断开兜底，页面不可见时自动停拉。
- **负载公平性是有界衰减，不是泄漏**：`fairness = 1 - 0.1 × load/(load+3)`，罚分上界 0.1×0.25=0.025，累计接单数不会把成员压死，也压不过能力差 0.03；2026-12-04 已修，旧结论作废（见 `docs/S1-REPORT.md` §3.5 注）。
- **企业微信只做群机器人**：没有应用号回执与消息卡片按钮，批准仍需点进面板。

## 安全与使用说明 (Security & Disclaimer)

本项目是一款面向本地开发与多 Agent 协作的轻量级工作台，在使用前请注意以下边界：

- **本地优先**：服务默认仅建议在本地回环地址（`127.0.0.1`）运行，**请勿直接暴露至公网**。如需远程访问，请自行配置反向代理与鉴权机制。
- **凭据隔离**：项目不包含任何内置 API Key 或第三方账号信息。请通过本地配置文件或环境变量注入密钥，并确保不要将包含真实凭据的文件提交至代码仓库。
- **执行风险**：多 Agent 协同可能涉及本地文件读写、命令行调用或外部接口请求。请在受控环境中运行，并对关键操作保留人工确认。因不当配置或越权调用导致的数据丢失或安全问题，由使用者自行承担。

## 开源协议 (License)

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-a78bfa.svg)](./LICENSE)

本项目采用 **[MIT + NO CLAUDE (MITNC-1.0)](./LICENSE)** 协议发布。

- **允许**：个人、社区及其他组织在保留版权声明的前提下，自由使用、复制、修改、合并、发布与分发本项目代码。
- **限制**：依据 `MITNC-1.0` 条款，明确排除 Anthropic 及 Claude 相关产品/服务对本项目的授权使用。

完整条款请查阅根目录下的 [LICENSE](./LICENSE) 文件。
