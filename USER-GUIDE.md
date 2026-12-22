# 使用说明

> 面向第一次接触这个工作台的人。不需要读代码，照着做就能跑起来。
> 面向开发者的实现细节在 [`README.md`](./README.md)。

---

## 1. 这是什么

一句话：**把任务派给桌面上的 AI，由机器验收产物，它说「做好了」不算数。**

它接三个已经装在电脑上的 AI 客户端当「成员」：

| 成员 | 怎么接 | 需要什么 |
|---|---|---|
| 豆包 | CDP 9222 | 豆包客户端带调试端口启动 |
| WorkBuddy | CDP 9223 | WorkBuddy 带调试端口启动 |
| 千问办公 | CDP 9225 | QwenWorkCN 带调试端口启动（**不能用 Launcher.exe**） |

工作台做的事：拆任务 → 路由给合适的成员 → 盯执行 → 验收产物（存在？够大？含关键词？）→ 不通过就打回。

**它不是聊天框。** 每个任务必须带 `outputPath`，验收由机器判定。产物不落盘，任务就是失败。

---

## 2. 两条上手路线

### 路线 A：先看看长什么样（5 分钟，不需要三个 AI）

只要装了 Node.js ≥ 22：

```bash
node agent-collab.single.mjs panel
```

浏览器打开 `http://127.0.0.1:7788/`。这条路线用内置 mock 成员跑，能看完整界面和链路，但产物是空的（文件头会自标「由 MockDriver 生成」）。

适合：先判断这东西值不值得用。

### 路线 B：完整接入（三个 AI 都装好的机器）

1. 按需复制 `config/collab.example.json` 为 `config/collab.json`（不复制也会自动回退使用示例配置）
2. 三个客户端都带调试端口启动（见第 4 节）
3. `node src/cli.mjs drivers` 确认三个成员都「连得上」
4. `node src/cli.mjs panel`，浏览器打开面板
5. 顶栏成员胶囊都是绿点（带 `未核` 标记的成员需人工确认积分余额）→ 可以派单

---

## 3. 启动

### 本机（Windows，已配好）

双击桌面 **「启动工作台」**。

它做三件事：检查 7788 是否已经有面板在跑 → 没有就后台拉起 → 打开浏览器到面板页。

> 如果双击后浏览器窗口没出现但任务栏有图标，是窗口被继承了隐藏属性，直接点任务栏那个窗口即可。这个坑已在 2026-12-08 修过，当前版本默认正常。

### 命令行（任何平台）

```bash
node src/cli.mjs panel              # 只开面板，默认 7788，占用自动顺延
node src/cli.mjs demo               # 跑一次完整链路 + 打开到该会话（推荐第一次用）
```

面板端口会写进 `sessions/.panel-port.json`。端口被占用时会顺延到 7789、7790……

---

## 4. 三个成员的启动方式（关键）

三个都是「附着在真人桌面上」的 GUI 成员 —— 它们会真的操作鼠标键盘。**派单期间不要动电脑，也不要切会话**，否则任务会被打断。

### 豆包

```powershell
# 关掉已开的豆包，然后：
& "C:\Users\<你>\AppData\Local\Doubao\Application\app\Doubao.exe" --remote-debugging-port=9222
```

豆包默认界面要在「工作」模式。

### WorkBuddy

双击 `wb-restart-with-cdp.cmd`。它会先杀进程、再带 9223 启动、自检端口。

> 注意：WorkBuddy 5.12.3 起，顶层 `WorkBuddy.exe` 只是启动壳，不转发调试参数。真实主程序在 `versions/<版本>/WorkBuddy-app.exe`。

### 千问办公

双击 `qw-restart-with-cdp.cmd`。

它会自动挑 `%QWENWORK_DIR%`（千问办公安装目录）下**版本号最大**的目录启动，并带 9225。**同一版本已经在跑且端口通时会直接跳过，不会杀掉你正在用的对话。**

> 千问的 `Launcher.exe` 不转发调试参数，必须直接启动版本目录里的 `QwenWorkCN.exe`。桌面快捷方式指向的是 Launcher，所以不能用它。

**这三个端口任何一个没开，对应成员在面板里就是灰的，派单会被路由给别的成员或直接失败。**

---

## 5. 界面怎么用

界面按双态自适应组织：

### 顶栏（自适应单行）

| 元素 | 作用 |
|---|---|
| `已连接 / SSE 实时` | 实时事件流是否通。断了会自动降级成轮询，不影响功能 |
| 成员胶囊（如 `豆包` `WorkBuddy` `千问办公`） | 点击胶囊查看只读工牌（能力、协议、诊断与熔断）；点右侧 `绑` 绑定专属对话 |
| 导航组：`会议厅` / `编队` / `配队中心` / `工作流` | 切换到多模型圆桌、泳道时间线、编队配置与工作流页面 |
| `新建协作` | 主派单入口 |
| 工具组：`方案 / 团队` / `底座 / 插件` / `配色` / `刷新` | 预设管理、PluginRegistry 四槽位与工牌诊断视图、主题切换与实时探活 |

### 未选会话：总览墙

- 顶部提供 `全部` / `需关注` / `运行中` / `已通过` 状态筛选胶囊与实时搜索框。
- 需关注会话以大卡前置展示；已通过会话收紧为紧凑单行卡；底部显示简洁时间与模式/轮次标签（如 `圆桌讨论 · 第 3 轮`），悬停可看完整原文与原始 ID。

### 选中会话：侧栏 + 看板 + 详情（有待审批时自动展开三栏）

- **左栏**：会话列表与筛选，支持 `← 总览` 与收起侧栏。
- **中栏**：任务看板四列（**待派 / 执行中 / 待批准 / 已结束**，支持折叠给详情让位）。点任务卡打开抽屉查看验收明细、成员回复原文、改动 diff 与动态时间线。
- **待审批区**：无待审批时压成底部精简条；有待审批时自动展开完整审批卡片（宽屏升为真三栏），批准并续跑前校验任务指纹。

---

## 6. 派一次单（完整流程）

1. 点顶栏 **「新建协作」**
2. 填 **目标**（一句话说清要什么）
3. 加任务，每条填：
   - **标题**
   - **指令**（越具体越好，明确「写到哪个文件」）
   - **产物路径**（相对路径，落在 `sessions/<会话号>/artifacts/`）
   - **验收**：最少字节数 / 关键词 / 正则 / JSON 键
4. 点派单

派单后中栏会实时推进度。任务完成后机器验收，通过就绿，不通过会写明哪条校验挂了。

### JSON 模式

表单右上角可以切 JSON，适合批量：

```json
{
  "objective": "给登录页加一个忘记密码入口",
  "tasks": [
    {
      "title": "改登录页",
      "brief": "在登录表单下方加「忘记密码」链接，指向 /reset",
      "outputPath": "login-page.md",
      "acceptance": { "minBytes": 200, "mustInclude": ["忘记密码", "/reset"] }
    }
  ]
}
```

**`outputPath` 不要写绝对路径**。绝对路径必须在会话目录内，否则直接 400 —— 这是防止成员写到系统别处去的硬约束。

### 依赖与并行

```json
{ "tasks": [
  { "id": "t1", "title": "出方案", "outputPath": "plan.md" },
  { "id": "t2", "title": "按方案改代码", "dependsOn": ["t1"], "outputPath": "code.md" }
] }
```

`t2` 会等 `t1` 验收通过才启动。上游失败时下游默认 `skipped`（不计入通过率分母）。

---

## 7. 会议厅（多模型讨论）

```bash
node src/cli.mjs discuss "要不要把缓存层从内存换成 Redis"
```

或者在面板里点「会议厅 → ＋ 创建房间」。建房时先选**会议形式**，表单会跟着变：

| 形式 | 人数 | 怎么开 | 适合 |
|---|---|---|---|
| 圆桌讨论 | 2–5 | 面板建房 | 要结论的难题：有主席、有讨论轮、最后由一人收尾 |
| 直聊 | 2–6 | 面板建房 | 快速对齐：没有主席、不总结、不投票，一人一段说完就散 |
| 狼人杀 | 6（默认局） | 命令行（面板暂不开放） | 带身份的局：狼人/预言家/女巫/村民，夜间私密动作 |

狼人杀每个席位要独立的执行者、还有夜间私密动作，面板建房会串角色信息，所以只留命令行入口：

```bash
node scripts/room-live.mjs --live --ruleset werewolf --members "p1:driver,p2:driver,…"
```

形式的元数据集中在 `src/room/formats.mjs`（名字、一句话定位、人数区间、表单字段）。
以后加第四种形式：写一个规则集实现同一套接口（`create / rehydrate / pending / validate / apply / checkEnd / advance / publicBrief`），
在 `src/room/index.mjs` 的 `RULESETS` 注册，再往 `ROOM_FORMATS` 里加一条元数据——页面不用改。

适合：拿不准的方案，先让几个模型吵一轮；或者只是想让它们快速通个气。

---

## 8. 常见问题

### 面板打不开 / 白屏

先查端口有没有起来：

```powershell
Get-NetTCPConnection -LocalPort 7788 -State Listen
```

没输出说明进程没起。手动拉：

```powershell
cd C:\Users\<你>\.dsh\agent-collab
node src/cli.mjs panel
```

看它报什么错。

### 派单后一直「待派」不动

按顺序查：

1. `node src/cli.mjs drivers` —— 成员是不是都灰的
2. 灰的那个客户端有没有带调试端口启动（`Get-NetTCPConnection -LocalPort 922x`）
3. 桌面是不是被别的任务占着（面板顶栏会有一条占用横幅）

### 千问/WorkBuddy 升级后不认了

它们改了界面，`aria-label` 或文案变了，选择器要重新校准。

在浏览器 DevTools 或任意 CDP 调试工具里检查当前界面真实 DOM，对着改 `src/drivers/qwenwork-selectors.json`（或 `workbuddy-selectors.json`）。重点看四个：`composer`、`sendButton.ariaLabel`、`newTaskButton.ariaLabel`、`stopButton.ariaLabel`，以及 `markers.working` / `markers.done`。

> 实测记录：千问 2.4.4 → 2.5.0 时，停止按钮从「停止」改成了「停止生成」，working 标记里「正在执行命令」「正在生成」消失、新增「正在准备」「正在理解需求」。这类改动不会报错，只会让任务静默卡住。

### 「验收不通过」，但产物明明有内容

看抽屉里的验收明细。常见原因：
- 字节数没到 `minBytes`
- 关键词大小写/标点不一致
- 成员写到了别的文件（任务卡上会有黄色「范围外」标记）

### 中文标题的会话不显示

2026-12-09 已修。如果你的版本还是旧的，看 `src/panel/server.mjs` 的 `ID_PATTERN` 是不是 `/^[0-9A-Za-z_-]{1,80}$/` —— 是的话就是没更新。

---

## 9. 配置成员（agent）

成员（也就是「agent」）全在 **`config/collab.json`** 里配，不用改代码。

> **改完必须重启面板才生效。** 配置是面板启动时读一次的。

### 一个成员条目长什么样

```json
{
  "id": "qwenwork-ui",
  "kind": "qwenwork",
  "enabled": true,
  "cost": 3,
  "endpoint": "http://127.0.0.1:9225",
  "capabilities": { "file-write": 0.92, "local-exec": 0.9, "doc-gen": 0.9, "gui-control": 0.85 },
  "$comment": "千问办公。前置：QwenWorkCN.exe --remote-debugging-port=9225"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 唯一标识。面板、账本、路由结果里都显示这个名字 |
| `kind` | 是 | 用哪个驱动。可选：`mock`、`doubao`、`workbuddy`、`workbuddy-cli`、`qwenwork`、`dsh` |
| `enabled` | 否 | 写 `false` 等于停用，路由直接跳过（默认启用） |
| `cost` | 否 | 相对成本指数，**越小越便宜**，默认 1。不是钱 |
| `capabilities` | 是 | 能力表 `{能力名: 等级0..1}`，决定这单能不能派给它 |
| `endpoint` | 否 | CDP 地址，如 `http://127.0.0.1:9225` |
| `selectorsPath` | 否 | 不写就按 kind 自动取 `drivers/<kind>-selectors.json`（推荐不写，这样目录拷走能跑） |
| `permissionMode` | 否 | 仅 CLI 路线，如 `acceptEdits` |
| `timeoutMs` | 否 | 单任务超时毫秒数 |
| `latencyMs` / `persona` / `faultMode` | 否 | 仅 mock 用（模拟延迟、人设、故障注入） |

### capabilities 怎么填（最容易踩的坑）

**能力名是自由字符串，没有固定枚举。** 但必须和任务里要求的**字面完全一致** —— 写 `file-write` 而任务里要 `filewrite`，就会被判「缺能力」。

当前项目里实际在用的能力名：

| 能力名 | 含义 |
|---|---|
| `file-write` | 能写文件（最常用，几乎每个任务都要） |
| `local-exec` | 能跑本地命令 |
| `gui-control` | 能操作桌面界面 |
| `doc-gen` | 能产出文档 |
| `writing` | 写作 |
| `analysis` | 分析 |
| `text` | 纯文本生成 |
| `planning` | 规划拆解 |

等级 `0..1` 表示多擅长。任务侧可以设硬门槛：

```json
{ "requiredCapabilities": [{ "id": "file-write", "minLevel": 0.8, "weight": 3 }] }
```

低于 `minLevel` 直接淘汰，不参与打分。写成 `["file-write"]` 表示「有这能力就行」，等价于等级门槛 0。

### cost 怎么给

路由里 cost 因子算的是 `最便宜候选 / 本方成本`，越便宜分越高。

经验值：**GUI 成员给 3**（它抢真人桌面，代价最大）、**CLI 成员给 2**、**mock 给 1**。想让某类成员多接活，就调低它的 cost 或调高 `routePolicy.weights.cost`。

### 三种常见改法

**① 临时停用一个成员**

```json
"enabled": false
```

点击顶栏成员胶囊打开工牌弹层，或打开顶栏「底座 / 插件」视图，都能直接点「手动熔断」，不改文件就能停，冷却期满或手动解除后恢复。

**② 加一个已经支持的客户端**

复制一整条，改 `id` / `kind` / `endpoint` / `capabilities`。比如再开一个豆包实例（换端口）就是新成员。

**③ 接一个全新客户端**

要写代码，三步：

1. 写一个 driver 类，实现四个方法（`health` / `assign` / `readResult` / `abort`）
2. 在 `src/drivers/factory.mjs` 的 `REGISTRY` 里注册一行
3. 在 `config/collab.json` 的 `drivers` 里加一条

完整示例见 README 的「加一个新成员」。控制器不用改。

### 路由权重

```json
"routePolicy": {
  "maxConcurrent": 1,
  "weights": { "fit": 0.6, "availability": 0.25, "cost": 0.15 }
}
```

- `fit`：能力匹配度
- `availability`：可用性（探活 × 并发余量 × 近期负载）
- `cost`：便宜程度

三项加起来建议等于 1。想让「谁便宜谁上」更明显：`cost` 调到 0.3、`fit` 降到 0.45。

**注意：分数只在都合格的候选之间排序。** 缺能力、等级不够、探活失败、并发已满，这四种情况分数再高也直接淘汰。

### 并发

```json
"scheduler": { "parallel": false, "cliMax": 2, "guiMax": 1 }
```

- `parallel: false`：全部串行（默认，最安全）
- `parallel: true`：GUI 成员仍固定 1 个（抢桌面），CLI 最多 `cliMax` 个
- 同一个改动目录的写任务，即使开了并行也串行

### 改完怎么验证

```bash
node src/cli.mjs drivers     # 成员是否都出来了、是不是可驱动
node src/cli.mjs route       # 路由打分：这单给谁、为什么、谁被淘汰
```

配置错误不用猜，`drivers` 会直接报原因：

| 现象 | 原因 |
|---|---|
| 成员不出现也不报错 | `enabled: false` |
| 报「未知 kind」 | kind 拼错，或没在 `factory.mjs` 注册 |
| 一直「缺能力：xxx」 | 任务要求的键名和 `capabilities` 里的字面不一致 |
| 报「选择器文件不存在」 | `selectorsPath` 写错；删掉这行走默认最稳 |

---

## 10. 分享给别人要注意什么

这个项目**不是开箱即用的绿色包**，直接拷目录过去会有几处对不上。要给别人用，按这个清单改：

### 必须改的路径

| 文件 | 要改什么 |
|---|---|
| `qw-restart-with-cdp.cmd` | `set "BASE=..."` 改成对方千问的安装目录 |
| `wb-restart-with-cdp.cmd` | `set "EXE=..."` 改成对方 WorkBuddy 的安装路径 |
| `启动豆包协作.ps1` | `$base` 改成对方豆包安装目录 |
| `启动工作台.ps1` | `$root` 改成对方项目所在目录 |
| `看护工作台.ps1` | `$root` 同上（不用看护可以不改） |
| `启动WorkBuddy.ps1` / `启动DSH协作.ps1` | 只在用这两个客户端时才需要改 |
| `src/debateBridge.mjs` | 默认讨论插件路径（没装 dsh-debate 会自动退化成内置 mock，不致命） |
| `src/drivers/WorkBuddyCliDriver.mjs` | 默认 codebuddy CLI 路径（走 CLI 路线才需要） |

**`config/collab.json` 不用改了** —— 2026-12-10 起，选择器路径按 kind 自动取 `drivers/` 下的同名文件，`sessionsRoot` 也是相对配置文件的相对路径。整个目录拷走就能直接用。

> 其余把绝对路径写成环境变量覆盖的位置：`AGENT_COLLAB_CONFIG`（配置）、`AGENT_COLLAB_SESSIONS`（会话根）、`DSH_DEBATE_PLUGIN`（讨论插件）、`WORKBUDDY_CLI_PATH`（CLI）。设了环境变量优先于文件里的默认值。

### 对方需要装什么

- **Node.js ≥ 22**
- 想接哪个成员，就装哪个客户端，并且**登录好账号**
- 不需要装数据库、不需要装 Python、不需要联网服务

### 三条现实提醒

1. **三个 GUI 成员会抢真人桌面。** 派单期间对方不能动电脑。这是形态决定的，不是 bug。
2. **选择器会随客户端升级失效。** 每次对方升级豆包/WorkBuddy/千问，可能要重新校准（见第 8 节）。
3. **`sessions/` 目录会越攒越大。** 每次协作一个目录，含产物和账本。定期清理旧的。

### 最省事的分享方式

只想让对方「看看是什么东西」：给 `agent-collab.single.mjs` 一个文件 + 一句 `node agent-collab.single.mjs panel`。自带 mock 成员，不需要任何客户端。

想让对方真的用起来：把整个目录打包，按上面表格改对应路径，再让对方按第 4 节启动三个客户端。

---

## 11. 命令速查

```bash
node src/cli.mjs panel                    # 开面板
node src/cli.mjs drivers                  # 探活所有成员
node src/cli.mjs route                    # 预览路由：这单会派给谁、为什么
node src/cli.mjs demo                     # 全链路演示
node src/cli.mjs discuss "问题"            # 只跑讨论
node src/cli.mjs mock                     # 全链路 mock（不碰真 GUI）
node src/cli.mjs approvals <会话目录>       # 列出待批准
node src/cli.mjs approve <会话目录> <id>    # 批准并执行
node src/cli.mjs resume  <会话目录>         # 只执行已批准未执行的

npm test                                  # 全量验收（59 套测试套件）
npm run build:single                      # 重新打单文件产物
npm run smoke:single                      # 单文件冒烟
```

---

## 附：目录结构速览

```
agent-collab/
├─ config/
│  ├─ collab.example.json    成员与路由示例配置（无 collab.json 时自动回退）
│  └─ agents/*.card.json     本地只读 AgentCard 工牌声明
├─ src/                      源码
│  ├─ core/                  EventBus、PluginRegistry、只读 AgentCard
│  ├─ drivers/               接入各家 AI 的驱动 + 选择器 JSON
│  ├─ panel/                 面板后端与前端页面
│  ├─ controller/            编排、路由、批准、调度、熔断
│  ├─ formation/             动态编队、自主求助与工作流
│  ├─ room/                  多 Agent 会议厅与规则集
│  ├─ mcp/                   MCP Stdio Server
│  ├─ notify/                通知通道
│  └─ store/                 原子 JSON 存储
├─ scripts/                  打包、冒烟、令牌与运行脚本
├─ tests/                    59 套自动化测试
├─ ops/sentinel/             可选账本哨兵脚本
├─ sessions/                 每次协作一个目录（产物 + 账本，已忽略）
├─ 启动工作台.vbs/.ps1        本机一键启动
├─ qw-restart-with-cdp.cmd   千问带端口重启
├─ wb-restart-with-cdp.cmd   WorkBuddy 带端口重启
└─ agent-collab.single.mjs   单文件分发产物（约 1.69 MB）
```
