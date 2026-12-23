#!/usr/bin/env node
/**
 * 面板后端 —— 把 CLI 里那几个动作变成可点的东西。
 *
 * 为什么要有面板：P2 的批准队列落在 approvals.json 里，只能靠 `cli approvals <目录>`
 * 一处处翻。真正要人做决策的时候，「哪几条在等我、批了会发生什么、谁会接单」
 * 必须在一屏里看完，否则人工闸门会被绕过（大家都嫌麻烦直接 --approve）。
 *
 * 设计取舍：
 *  - 零依赖：只用 node:http，不引入 express/vite。这个项目的定位是「随手能跑起来的验证件」，
 *    多一个依赖就多一个装不上的理由；
 *  - 只读优先：除派单、批准、方案与进度的写接口之外全部是 GET，decide 必须显式带 sessionId + taskIds；
 *  - 来源校验：写请求只收 application/json；带 Origin 的请求，Origin 必须是本机面板地址（checkRequestSource）；
 *  - 路径防护：sessionId 只允许 [0-9A-Za-z_-]，解析后还要再校验落在 sessionsRoot 内，
 *    防止 /api/session?dir=../../ 把任意目录的 approvals.json 读出来；
 *  - 同一会话串行：resume 会真派单，双击按钮不能跑两遍，用一个 Promise 锁挡住；
 *  - 前端是同目录 index.html，同源 fetch，不需要 CORS。
 */
import { closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentProfileStore, buildAgentRegistry, RegistryError } from '../formation/agent-registry.mjs';
import { RoleManager, RoleError, CANONICAL_CAPABILITIES, PERMISSION_KEYS, PERMISSION_LABELS, PERMISSION_DESCRIPTIONS } from '../formation/role-manager.mjs';
import { TeamManager, TeamError, normalizeTeam } from '../formation/team-manager.mjs';
import { validateTeam } from '../formation/formation-validator.mjs';
import { recommendTeamMembers } from '../formation/collaborator-matcher.mjs';
import { createFormationSnapshot, readFormationSnapshot, readFormationHistory, listFormationSnapshots, SnapshotError } from '../formation/formation-snapshot.mjs';
import { TaskEngine, EngineError, ENGINE_STATUS } from '../formation/task-engine.mjs';
import { listCollabModes } from '../formation/collab-modes.mjs';
import { WorkflowManager, WorkflowError } from '../formation/workflow-manager.mjs';
import { DynamicCollaboration, DynamicCollabError } from '../formation/dynamic-collab.mjs';
import { runMachineChecks } from '../formation/machine-check.mjs';
import { createAcceptanceSnapshot } from '../formation/acceptance-sandbox.mjs';
import { computePerformance, suggestMembers, compareTeams, buildAcceptanceReport } from '../formation/stage6.mjs';
import { waitForResult, normalizeStatus as normalizeDriverStatus } from '../drivers/MemberDriver.mjs';
import { ResourceLockManager, resolveResourceKey, resolveAutoOutputPath, invokeAgent } from '../core/invoke.mjs';
import { isGuiDriver } from '../shared/driverMeta.mjs';
import { TASK_STATUS } from '../protocol/task.mjs';
import { ApprovalStore, APPROVAL_STATUS } from '../controller/approvals.mjs';
import { normalizeTask } from '../protocol/task.mjs';
import { embeddedAsset } from '../assets.mjs';
import { GuiLock, GUI_KINDS, SseHub, JobRegistry, dispatch, forwardEvent, listArtifacts, readArtifactFile, readArtifactRaw, readTaskDiff, rolePreferenceOfTask } from './workbench.mjs';
import { PresetStore, PresetError, expandPlan, evaluateGates, ROLES } from './presets.mjs';
import { AgentTaskStore } from './agentTasks.mjs';
import { MemberBindingStore } from './memberBindings.mjs';
import { ActivityTracker, appendActivity, readActivity, withSummary } from './activity.mjs';
import { AutoReviewer } from './autoReview.mjs';
import { FeishuApprovalBridge } from '../notify/feishu-approval.mjs';
import {
  RoomStore,
  RoomRunner,
  roundtable,
  direct,
  quick,
  seededRandom,
  makeRoomId,
  DEFAULT_MAX_STEPS,
  MANUAL_FORMAT_IDS,
  ROOM_FORMATS,
  getRoomFormat,
  submitAction,
  WorkbenchHttpClient,
  WorkbenchTaskAgent,
  InvokeRoomAgent,
  QuickAgent,
  JsonlTurnLedger,
  ManualAgent,
  isManualDriver,
  resolveRoomConversation,
} from '../room/index.mjs';
import { readFleet } from './fleet.mjs';
import { readConversationUsage } from './conversations-usage.mjs';
import { driverLabel } from '../shared/driverMeta.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
// 会话 id 允许中文：自动生成的 label 会进目录名（如「启动动效v12」「代码审查-1740」）。
// 只用 ASCII 白名单会让这些会话在列表、待审批队列里整条消失（实测 179 个目录只列出 176 个）。
// 路径穿越不靠这条正则兜底：读文件前还有 resolve + startsWith(root + sep) 的第二道校验。
const ID_PATTERN = /^[\p{L}\p{N}_-]{1,80}$/u;
const MAX_BODY = 1024 * 1024;

// ------------------------------------------------------------------ 接口清单与来源校验

/**
 * 接口自描述：`GET /api` 原样返回，给只会走接口的调用方（脚本、agent）自己找路用。
 * 新增或删除路由时同步改这里；tests/panel-api-index.mjs 会和实际路由逐条比对。
 */
const API_ROUTES = [
  { method: 'GET', path: '/api', desc: '接口清单（就是本响应）。query、body 列出该接口用到的参数名' },
  { method: 'GET', path: '/api/workbench-conversations', query: ['limit'], desc: '工作台专用对话用量（只读）：按 conversationId 聚合最近若干会话的 results.json，给出单数、累计产物字节与 first/last 时点，level 为 ok/warm/full（到线建议换新对话）' },
  { method: 'GET', path: '/api/fleet', query: ['limit'], desc: '编队视图数据（只读）：读最近若干会话的 ledger.jsonl，按成员归成泳道，给出每单的开始/结束/状态/耗时。不读 results.json。limit 默认 80，上限 300' },
  { method: 'GET', path: '/api/health', desc: '存活探测：进程号、会话根目录、桌面锁快照' },
  { method: 'GET', path: '/api/sessions', desc: '会话摘要列表。每条带 job：本面板进程登记过的执行阶段，没有则为 null' },
  { method: 'GET', path: '/api/session', query: ['id', 'tail'], desc: '单个会话：任务、结果、批准记录、账本尾部、总结、讨论终稿、动态 activity（谁分派、谁改了哪些文件、受阻或失败、留言、人工决定）、autoReview（执行通过后自动派审查单的状态，没有要求自动审查时为 null）' },
  { method: 'POST', path: '/api/session/notes', body: ['sessionId', 'text', 'by', 'taskId'], desc: '给会话写一条留言。人和 agent 都能写；署名只是提示，不代表身份。下一位成员接单时会在指令开头看到' },
  { method: 'GET', path: '/api/job', query: ['id'], desc: '一张单跑到哪一步。phase 取 running、done、failed、interrupted 之一；pendingApprovals 是等待人工批准的数量' },
  { method: 'GET', path: '/api/approvals', desc: '所有会话里等待批准的任务' },
  { method: 'GET', path: '/api/route', query: ['id', 'taskId'], desc: '路由预览：这张任务会派给谁，其他成员为什么被淘汰' },
  { method: 'GET', path: '/api/drivers', desc: '成员列表与实时探活结果（会触发 CDP 探活），每项带 circuit（是否熔断、何时恢复、是不是手动熔断）与只读身份工牌 card' },
  { method: 'GET', path: '/api/agent-cards', desc: '成员只读身份工牌与缓存运行态（零 CDP 探活）：返回 cards（card + 最近一次探活与熔断快照）、lock 与工牌发现/提权剥离诊断' },
  { method: 'GET', path: '/api/plugins', desc: 'Core 插件注册表只读快照：返回 driver / ruleset / notify / verifier 四类插槽已注册清单与工牌发现诊断' },
  { method: 'POST', path: '/api/drivers/circuit', body: ['driverId', 'action', 'reason', 'cooldownMs'], desc: '手动熔断或解除某个成员。action 取 trip（熔断）或 reset（解除）' },
  { method: 'GET', path: '/api/formation/agents', desc: 'V2 成员仓库（只读）：collab.json 真实 drivers + 现探活 + config/agents.json profile，给出真实在线/忙闲状态、结构化能力、擅长/不擅长描述、可担任职位、当前负载' },
  { method: 'POST', path: '/api/formation/agents/test', body: ['id'], desc: '对指定成员做真实探活（调用驱动 health() 检查连通性），返回 status/detail；不发送测试消息、不改配置' },
  { method: 'POST', path: '/api/formation/agents/profile', body: ['id', 'displayName', 'strengths', 'weaknesses', 'allowedRoles', 'interfaceNote'], desc: '保存成员的文字描述与可担任职位到 config/agents.json（只收白名单字段，不写回 collab.json，不改能力与状态）' },
  { method: 'GET', path: '/api/formation/roles', desc: 'V2 职位列表：11 个系统预设职位 + config/roles.json 里的自定义职位（含职责、调用时机、权限位）' },
  { method: 'POST', path: '/api/formation/roles', body: ['id', 'name', 'description', 'responsibilities', 'whenToUse', 'whenNotToUse', 'requiredCapabilities', 'forbiddenActions', 'permissions'], desc: '新建或更新自定义职位并落盘 config/roles.json；系统预设职位 id 不可覆盖' },
  { method: 'DELETE', path: '/api/formation/roles', query: ['id'], desc: '删除自定义职位；系统预设职位返回 403' },
  { method: 'GET', path: '/api/formation/teams', desc: 'V2 编队列表（长期模板/草稿，config/teams.json）：slots 职位槽（roleId/memberId/isCaptain/roleOverrides）、rules、version、history 历史版本' },
  { method: 'POST', path: '/api/formation/teams', body: ['id', 'name', 'description', 'status', 'slots', 'rules', 'strict'], desc: '新建或更新编队。先校验（职位存在、成员满足必需能力、可担任职位、不重复占槽、不自审、队长唯一），不通过 422 不落盘；通过后 version+1 并留档上一版。status=template 为长期模板，draft 为草稿' },
  { method: 'DELETE', path: '/api/formation/teams', query: ['id'], desc: '删除编队模板/草稿' },
  { method: 'POST', path: '/api/formation/teams/clone', body: ['srcId', 'name'], desc: '复制编队为新 id 的草稿副本（version=1）' },
  { method: 'POST', path: '/api/formation/teams/captain', body: ['teamId', 'slotId'], desc: '更换队长：只保留指定职位槽 isCaptain=true，并生成新版本' },
  { method: 'POST', path: '/api/formation/teams/validate', body: ['team', 'teamId', 'mode'], desc: '校验编队/草稿：返回 ok、errors（拦截级）、warnings（离线成员、空槽等提示），不落盘' },
  { method: 'POST', path: '/api/formation/teams/recommend', body: ['team', 'teamId', 'limit'], desc: 'V3 P3-06 智能配队推荐：复用 collaborator-matcher + validateTeam，按职位槽返回候选排序、匹配理由与淘汰原因；纯只读，不填草稿、不落盘、不自动派发' },
  { method: 'GET', path: '/api/formation/snapshots', query: ['sessionId', 'limit'], desc: '单次任务编队快照：带 sessionId 返回该会话 formation.json 与变更历史；不带则列出所有会话的编队记录' },
  { method: 'POST', path: '/api/formation/snapshots', body: ['sessionId', 'teamId', 'team', 'label', 'reason'], desc: '从模板或给定编队创建单次任务快照（严格校验，失败 422），固化到 sessions/{sessionId}/formation.json；再次创建生成新 revision 并留痕 history' },
  { method: 'GET', path: '/api/formation/engine/roster', query: ['sessionId'], desc: 'V2 任务引擎名册（list_agents 数据源）：成员真实状态/能力/可担任职位 + 职位 + 该会话编队快照（若已生成）' },
  { method: 'POST', path: '/api/formation/engine/ask', body: ['idempotencyKey', 'targetMemberId', 'prompt', 'title', 'context', 'requesterId', 'sessionId', 'targetRoleId', 'timeoutMs', 'maxAttempts', 'parentTaskId', 'requiresApproval', 'waitMs'], desc: 'V2 任务引擎：入队并调度一位成员执行（幂等键去重；入队固化成员/职位权限快照，子任务继承父任务权限边界；成员离线/禁用明确报错；受限二级求助：parentTaskId 计算层级/次数/环路；requiresApproval 进入 waiting_approval；可按 waitMs 同步等待并附结果）' },
  { method: 'POST', path: '/api/formation/engine/ask-batch', body: ['tasks', 'sessionId', 'requesterId', 'depth', 'parentTaskId', 'idempotencyKey'], desc: '核心一：向多个成员异步并发派发任务，按通用 resourceKey 自动并发或同资源排队，自动补 outputPath，立即返回 batch taskId；depth >= 1 直接拒绝' },
  { method: 'GET', path: '/api/formation/engine/batch-status', query: ['id', 'offset', 'limit'], desc: '核心一：按 batch taskId 查询批次与各子任务状态（pending/running/succeeded/failed/timeout）及输出' },
  { method: 'GET', path: '/api/formation/engine/locks', desc: '核心一：查询通用资源锁（resourceKey）快照与状态（idle / locked / unknown）' },
  { method: 'POST', path: '/api/formation/engine/locks/reset', body: ['resourceKey', 'mode', 'agentId', 'reason'], desc: '核心一：恢复 unknown 态资源锁（mode=probe 只读探活确认空闲恢复，mode=manual 人工显式解锁）' },
  { method: 'GET', path: '/api/formation/engine/tasks', query: ['status', 'sessionId', 'memberId', 'limit'], desc: 'V2 任务引擎：任务列表（持久化在 sessions/.formation/tasks.json）' },
  { method: 'GET', path: '/api/formation/engine/task', query: ['id'], desc: 'V2 任务引擎：单个任务详情（状态、尝试次数、错误、历史）' },
  { method: 'GET', path: '/api/formation/engine/result', query: ['id', 'offset', 'limit'], desc: 'V2 任务引擎：取结果（摘要 + 分页正文 + 全文路径，防止大结果撑爆上下文）' },
  { method: 'POST', path: '/api/formation/engine/quality-evidence', body: ['taskId', 'formatValid', 'contentMatchesGoal', 'reviewTrusted'], desc: 'V2.2/V2.3：人工回写结果质量证据（仅布尔白名单；by 固定 local-operator、source=panel:manual；无证据不写保持 null）' },
  { method: 'POST', path: '/api/formation/engine/cancel', body: ['id', 'expectedVersion'], desc: 'V2 任务引擎：取消排队中/执行中的任务（终态返回 409；by 由服务端固定为 local-operator，忽略请求体伪造；支持 expectedVersion 乐观锁）' },
  { method: 'POST', path: '/api/formation/engine/retry', body: ['id', 'expectedVersion', 'allowSideEffects'], desc: 'V2 任务引擎：重试失败/超时任务（不超过 maxAttempts；支持 expectedVersion 乐观锁；已实际派发过的任务重试必须 allowSideEffects=true，防止重复副作用）' },
  { method: 'GET', path: '/api/formation/engine/stats', desc: 'V2 任务引擎：成员忙闲与队列长度（每成员 busy/runningTaskId/queued/waitingApproval）、求助上限配置' },
  { method: 'POST', path: '/api/formation/engine/approve', body: ['id', 'decision', 'note', 'expectedVersion'], desc: 'V2 阶段 4：人工审批等待中的任务（approve 入队执行 / reject 取消）；by 由服务端固定为 local-operator 并记录 bindingDigest；支持 expectedVersion 乐观锁' },
  { method: 'GET', path: '/api/formation/workflows', query: ['sessionId', 'status', 'mode', 'limit'], desc: 'V2 阶段 4b/5：协作工作流列表（模式 A 中途求助 / B 聊天后派活 / C 先会议再执行 / D 开发-审查-返工），读取前先推进状态' },
  { method: 'POST', path: '/api/formation/workflows', body: ['mode', 'sessionId', 'objective', 'config', 'requesterId'], desc: '创建并启动协作工作流：A/B 用 config.steps[]；C 用 config.meeting.members[]+question 后等待人工确认；D 用 config.executor/reviewer/maxReworks/prompt/checks（执行者≠审查者）；config.lockedFiles 用于验收脚本哈希锁定' },
  { method: 'GET', path: '/api/formation/workflows/get', query: ['id'], desc: '获取单个工作流详情（节点、返工次数、机器验收结果、等待/失败原因）并推进状态' },
  { method: 'POST', path: '/api/formation/workflows/confirm', body: ['id', 'approved', 'note', 'executionSteps', 'expectedVersion'], desc: '模式 C 会议观点汇总后人工确认：approved=true 按 executionSteps 生成执行任务，false 停止工作流；by 由服务端固定' },
  { method: 'POST', path: '/api/formation/workflows/decide', body: ['id', 'action', 'expectedVersion'], desc: '工作流等待用户决定时（如超过最大返工次数 MAX_REWORKS_REACHED）：action=continue 允许再返工一次，stop 停止；by 由服务端固定' },
  { method: 'POST', path: '/api/formation/machine-check', body: ['checks', 'cwd', 'timeoutMs', 'lockedFiles', 'isolate', 'sourceRoot', 'runId'], desc: 'V2 阶段 5 机器验收：白名单命令、无 shell、cwd realpath 限工作区、逐条超时；lockedFiles 在执行前后校验 SHA-256 防验收脚本被改动；isolate=true 时先复制工作区快照到 sessions/.formation/acceptance/<runId>/workspace 并在快照内执行（目录隔离+哈希留证，非 OS 级只读隔离）' },
  { method: 'GET', path: '/api/lock', desc: '桌面占用情况' },
  { method: 'GET', path: '/api/stream', desc: '事件流（SSE）：ledger.append、job.phase、session.updated、agentTasks.updated、drivers.changed、memberBindings.changed、conversations.changed、presets.changed' },
  { method: 'GET', path: '/api/artifact', query: ['id', 'taskId', 'mode', 'raw', 'download'], desc: '读取任务产物：默认文本（256KB 截断）；raw=1 返回原始字节（图片/PDF 内联，其余附件），download=1 强制附件；mode=diff 时返回该任务改动相对 git HEAD 的统一 diff（非 git 目录明确返回无基线）' },
  { method: 'GET', path: '/api/artifacts', query: ['id'], desc: '本次会话 artifacts 目录的全部产物清单（文件名/大小/修改时间/关联任务号），按时间倒序；用于「一单跑完到底产出了什么」，不用再去 sessions 目录里翻' },
  { method: 'GET', path: '/api/formation/performance', desc: 'V2 阶段 6：按成员统计历史任务表现（总任务数/成功/失败/成功率/平均耗时），只统计终态任务' },
  { method: 'POST', path: '/api/formation/select-members', body: ['capabilities', 'keywords', 'roleId', 'limit', 'candidates'], desc: 'V2 阶段 6：智能选成员——只在授权候选（可用 candidates 限定）内按能力/优势关键词/历史成功率打分排序，离线与越权职位成员列入 excluded' },
  { method: 'POST', path: '/api/formation/teams/compare', body: ['teamA', 'teamB', 'teamAId', 'teamBId'], desc: 'V2 阶段 6：两个编队按真实任务表现对比（成功数/成功率/人均成功率/成员数差值）' },
  { method: 'GET', path: '/api/formation/acceptance-report', desc: 'V2 阶段 6：生成整体验收报告（Markdown，数字来自真实工作流/任务/编队记录），并落盘 sessions/.formation/acceptance-report.md' },
  { method: 'GET', path: '/api/formation/dynamic/overview', desc: 'V2.3 动态协作总览：功能开关、请求/邀请/临时编队/子任务真实持久化快照（开关默认关闭；关闭时仅返回 enabled=false）' },
  { method: 'GET', path: '/api/formation/dynamic/settings', desc: 'V2.3 动态协作策略设置读取（自动接受/禁止风险等级、人数/深度/预算/期限等）' },
  { method: 'POST', path: '/api/formation/dynamic/settings', body: ['invitationPolicy', 'policy', 'invitationTtlMs', 'subtaskTimeoutMs', 'maxAutoRequestsPerTask'], desc: 'V2.3 动态协作策略设置保存（白名单+范围校验；不通过此接口开启功能开关，enabled 由 config/v23.json 控制）' },
  { method: 'POST', path: '/api/formation/dynamic/request-help', body: ['parentTaskId', 'requesterId', 'reason', 'requiredCapabilities', 'requiredTools', 'taskDescription', 'expectedOutput', 'priority', 'deadline', 'requestedTempRole', 'by'], desc: 'V2.3：发起自主求助 → 服务端权限校验 → 成员匹配 → 邀请/策略自动接受 → 临时编队' },
  { method: 'POST', path: '/api/formation/dynamic/respond-invitation', body: ['invitationId', 'response', 'by', 'reason'], desc: 'V2.3：受邀成员响应邀请 ACCEPT/REJECT；接受建临时编队，拒绝切下一候选，无候选结束' },
  { method: 'POST', path: '/api/formation/dynamic/dispatch-subtask', body: ['formationId', 'assigneeId', 'objective', 'inputRefs', 'expectedOutput', 'allowedTools', 'forbiddenActions', 'idempotencyKey', 'timeoutMs', 'budgetUnits'], desc: 'V2.3：动态子任务派发（ACTIVE 编队 + 服务端权限/循环/预算校验 + 复用 TaskEngine 幂等执行）' },
  { method: 'POST', path: '/api/formation/dynamic/sync-subtask', body: ['subtaskId'], desc: 'V2.3：从 TaskEngine 同步子任务状态与结构化结果' },
  { method: 'POST', path: '/api/formation/dynamic/verify-subtask', body: ['subtaskId', 'accepted', 'by', 'reason', 'evidence'], desc: 'V2.3：父任务负责人验证子任务结果（禁止执行者自审；不通过 RETURNED 可返工）' },
  { method: 'POST', path: '/api/formation/dynamic/rework-subtask', body: ['subtaskId', 'by', 'reason', 'objective', 'expectedOutput', 'idempotencyKey'], desc: 'V2.3：退回返工创建新子任务（受 maxReworks 与预算限制）' },
  { method: 'POST', path: '/api/formation/dynamic/pause', body: ['requestId', 'by', 'note'], desc: 'V2.3：暂停协作请求与临时编队' },
  { method: 'POST', path: '/api/formation/dynamic/resume', body: ['requestId', 'by'], desc: 'V2.3：恢复协作（检查期限、授权未撤销、成员在线）' },
  { method: 'POST', path: '/api/formation/dynamic/complete', body: ['requestId', 'by', 'reason'], desc: 'V2.3：受控完成协作（要求无未验证/返工/在途子任务；撤销临时授权并留审计）' },
  { method: 'POST', path: '/api/formation/dynamic/cancel', body: ['requestId', 'by', 'reason', 'inFlight'], desc: 'V2.3：取消协作（inFlight=cancel 立即终止/ wait 等待在途完成；撤销临时授权失败返回 500 不宣称结束）' },
  { method: 'POST', path: '/api/formation/dynamic/fail', body: ['requestId', 'by', 'reason'], desc: 'V2.3：异常结束协作并撤销临时授权、保留审计' },
  { method: 'GET', path: '/api/formation/dynamic/audit', query: ['limit'], desc: 'V2.3：动态协作审计事件（只读真实 audit.jsonl）' },
  { method: 'GET', path: '/api/rooms', desc: '会议厅房间列表（只读）：sessions/rooms 下合法房间，按 createdAt 降序；坏目录跳过。不含 internal / driverId，带成员显示名与形式名（format.name）' },
  { method: 'POST', path: '/api/rooms', body: ['topic', 'format', 'members', 'rounds', 'reviewRounds', 'summarizer', 'passes'], desc: '按会议形式创建一个房间并立即在后台开跑。format 取 /api/room-formats 里的 id，默认 roundtable。圆桌：2–5 人，title 必填，rounds 讨论轮数 1–5，reviewRounds 总结轮数 1–3，summarizer 指定收尾人；直聊（direct）：2–6 人，无主席、无总结轮，passes 每人发言遍数 1–3，title 可留空；狼人杀在面板不可建房（要 6 个独立席位与夜间私密动作）。members 为 [{name, driverId, title?, conversationId?}]，conversationId 填了就整场复用该对话；manual 表示本人席位。会校验成员存在与可用，返回 roomId 与 form' },
  { method: 'GET', path: '/api/room-formats', desc: '会议形式清单：id / 名称 / 一句话定位 / 说明 / 人数区间 / 表单字段 / 是否可在面板建房（狼人杀 false，附命令行启动命令）' },
  { method: 'GET', path: '/api/room', query: ['id'], desc: '会议厅房间详情（只读）：只返回 audience=all 的事件，剥掉 internalPatch；participants 不含 driverId；turns 的 driverId 恒为 null。id 非法或越界返回 400，不存在返回 404' },
  { method: 'GET', path: '/api/room/manual', query: ['id'], desc: '无调试口席位当前待发言题面：返回 pending（actorId/actionId/round/phase/prompt）或 null。只读，不暴露 driverId' },
  { method: 'POST', path: '/api/room/speak', body: ['roomId', 'actorId', 'actionId', 'content'], desc: '本人席位提交一条发言。必须与当前 pending 的 actionId/actorId 匹配；不接 CDP、不派 workbench 单，直接写房间 manual/action.json' },
  { method: 'POST', path: '/api/room/chair', body: ['roomId', 'content'], desc: '主席（#0）越序插一句话：不排队、不占讨论轮、只认 p0；房间已结束或无主席位时 409' },
  { method: 'POST', path: '/api/dispatch', body: ['objective', 'tasks', 'planId', 'teamId', 'sessionLabel', 'driverId', 'excludeMocks', 'skipDiscussion', 'workspace', 'allowedPaths', 'autoReview'], desc: '派单。请求返回时执行已在后台开始，进度用 /api/job 查。默认不派给模拟成员，演练时传 excludeMocks:false。workspace 是要改的项目目录（绝对路径），allowedPaths 是允许改动的相对路径，两者都可写在单条任务里；任务结束后会记录改了哪些文件。单条任务可以写 role（由哪个位置做：decide、execute、review），位置对应的成员取自所选方案。选了方案且方案有审查成员时，执行全部通过后自动另发一张审查单；传 autoReview:false 关闭' },
  { method: 'POST', path: '/api/decide', body: ['sessionId', 'taskIds', 'decision', 'decidedBy', 'note', 'resume'], desc: '批准或拒绝任务。resume 不是 false 时，等后续跑结束才返回；同一会话已有续跑在执行时返回 409，code 为 resume-in-progress' },
  { method: 'GET', path: '/api/agent-tasks', query: ['id'], desc: '助手自己的任务拆解与进度' },
  { method: 'POST', path: '/api/agent-tasks', body: ['id', 'title', 'note', 'tasks'], desc: '新建或合并一个进度批次' },
  { method: 'POST', path: '/api/agent-tasks/status', body: ['runId', 'taskId', 'status', 'detail'], desc: '更新一条进度的状态' },
  { method: 'GET', path: '/api/presets', desc: '方案、团队、角色位和已注册的成员' },
  { method: 'GET', path: '/api/teams', desc: '团队列表' },
  { method: 'POST', path: '/api/teams', body: ['id', 'name', 'members'], desc: '新建或修改团队' },
  { method: 'DELETE', path: '/api/teams', query: ['id'], desc: '删除团队' },
  { method: 'GET', path: '/api/plans', desc: '方案列表' },
  { method: 'POST', path: '/api/plans', body: ['id', 'name', 'objective', 'teamId', 'roles', 'rules', 'handoff', 'tasks'], desc: '新建或修改方案' },
  { method: 'DELETE', path: '/api/plans', query: ['id'], desc: '删除方案' },
  { method: 'POST', path: '/api/plans/clone', body: ['srcId', 'id', 'name'], desc: '复制方案' },
  { method: 'GET', path: '/api/plan-preview', query: ['id'], desc: '方案展开预览：会下发成哪些任务，不建会话。gates 给出每条就绪门槛是否通过' },
  { method: 'GET', path: '/api/conversations', query: ['driver'], desc: '读取指定成员当前账号的可见会话，并合并本地会话注册表的 epoch/状态。只读：不新建、不点击、不切账号。driver 必填，例如 workbuddy-ui' },
  { method: 'GET', path: '/api/member-bindings', desc: '成员 ↔ 对话绑定（服务端持久化，浏览器 localStorage 只当缓存）。返回 bindings 数组，每项 { driverId, conversationId, title, accountKey, updatedAt }' },
  { method: 'POST', path: '/api/member-bindings', body: ['driverId', 'conversationId', 'title', 'accountKey'], desc: '绑定或改绑一个成员的对话。单条写，不做整表覆盖（两个标签页各绑一个成员不会互相抹掉）' },
  { method: 'DELETE', path: '/api/member-bindings', query: ['driver'], desc: '取消一个成员的绑定' },
  { method: 'POST', path: '/api/conversations/switch', body: ['accountKey', 'reason'], desc: '显式标记一个账号已切走：epoch+1，该账号下的旧会话全部标记失效（保留墓碑）。accountKey 是被切走的旧账号，不是新账号' },
  { method: 'POST', path: '/api/gates/confirm', body: ['planId', 'gateId', 'by'], desc: '确认方案的一条就绪门槛已满足（用于系统查不出来的项目，例如积分余额）' },
  { method: 'DELETE', path: '/api/gates/confirm', query: ['planId', 'gateId'], desc: '取消一条门槛确认' },
];

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/;

/**
 * 请求来源校验。目的只有一个：浏览器里的其他网页不能对本机面板发写请求。
 * 本机脚本（curl、Node、PowerShell）不受影响。三条规则：
 *  1. Host 必须是本机地址。别的网站把域名解析到 127.0.0.1 再来请求时，Host 是它自己的域名；
 *  2. 带 Origin 的请求，Origin 必须等于本机面板地址。浏览器发的跨站请求一定带 Origin，
 *     本机脚本不带，所以「不带就放行」放行的只有脚本；
 *  3. 写请求只收 application/json。网页表单不经预检就能发出的类型里没有它。
 * 通过返回 null；不通过返回 {status, payload}。
 */
export function checkRequestSource(req) {
  const host = String(req.headers.host ?? '');
  if (!LOCAL_HOST.test(host)) {
    return { status: 403, payload: { error: `Host 不是本机地址：${host}`, code: 'host-not-local' } };
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) {
    return { status: 403, payload: { error: '请求来源不是本机面板', code: 'origin-mismatch', origin: String(origin).slice(0, 200) } };
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return { status: 403, payload: { error: '不接受跨站请求', code: 'cross-site' } };
  }
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
    const type = String(req.headers['content-type'] ?? '').trim();
    if (!/^application\/json(\s*;|$)/i.test(type)) {
      return {
        status: 415,
        payload: { error: '写请求只接受 application/json', code: 'content-type', received: type.slice(0, 100) || '(未带 content-type)' },
      };
    }
  }
  return null;
}

// ------------------------------------------------------------------ 会话读取

/** 安全解析会话目录：id 白名单 + 落在 root 内，双重校验。 */
export function resolveSessionDir(sessionsRoot, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    const err = new Error(`非法会话 id：${id}`);
    err.status = 400;
    err.code = 'bad-session-id';
    throw err;
  }
  const root = resolve(sessionsRoot);
  const dir = resolve(root, id);
  if (dir !== root && !dir.startsWith(root + sep)) {
    const err = new Error(`会话目录越界：${id}`);
    err.status = 400;
    err.code = 'path-escape';
    throw err;
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    const err = new Error(`会话不存在：${id}`);
    err.status = 404;
    err.code = 'not-found';
    throw err;
  }
  return dir;
}

function readJsonSafe(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 从文件末尾分块读取最多 limit 条非空行，避免大日志/账本全量加载到内存。 */
function readFileTailLines(filePath, limit) {
  if (!existsSync(filePath)) return [];
  const maxLines = Math.trunc(Number(limit));
  let text;
  if (maxLines > 0) {
    const fd = openSync(filePath, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size === 0) return [];
      let position = size;
      let remaining = maxLines;
      let lineHasContent = false;
      let start = 0;
      const chunkSize = 64 * 1024;

      // 从末尾向前找第 N 条非空行的起点。换行符是单字节，扫描不会破坏 UTF-8 边界。
      while (position > 0 && remaining > 0) {
        const length = Math.min(chunkSize, position);
        const chunkStart = position - length;
        const chunk = Buffer.allocUnsafe(length);
        const bytesRead = readSync(fd, chunk, 0, length, chunkStart);
        if (bytesRead <= 0) break;
        for (let i = bytesRead - 1; i >= 0; i--) {
          if (chunk[i] === 0x0A) {
            if (lineHasContent) {
              remaining -= 1;
              lineHasContent = false;
            }
            if (remaining === 0) {
              start = chunkStart + i + 1;
              break;
            }
          } else {
            lineHasContent = true;
          }
        }
        if (remaining === 0) break;
        position = chunkStart;
      }

      // 若文件总行数不足 N，或第 N 条延伸到文件开头，则从开头读取。
      if (remaining > 0) start = 0;
      const byteLength = size - start;
      const tail = Buffer.allocUnsafe(byteLength);
      let offset = 0;
      while (offset < byteLength) {
        const count = readSync(fd, tail, offset, byteLength - offset, start + offset);
        if (count <= 0) break;
        offset += count;
      }
      text = tail.subarray(0, offset).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } else {
    // 保持旧版 Array.slice(-limit) 对 0、负数等非正 limit 的行为兼容。
    text = readFileSync(filePath, 'utf8');
  }
  const lines = text.split('\n').filter(Boolean);
  return lines.slice(-limit);
}

/** 读账本尾部 N 行：正数 limit 从文件末尾分块读取，避免加载整个历史账本。 */
export function readLedgerTail(dir, limit = 80) {
  const path = join(dir, 'ledger.jsonl');
  return readFileTailLines(path, limit).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { step: 'unparsable', raw: line.slice(0, 200) };
    }
  });
}

// 基于 stat (mtimeMs + size) 的有界只读缓存，避免列表轮询反复全量读盘和 JSON.parse。
const STAT_CACHE_MAX = 500;
const sessionSummaryCache = new Map();
const roomEventsSummaryCache = new Map();

function statSig(p) {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

function setBoundedCache(map, key, val) {
  if (map.size >= STAT_CACHE_MAX && !map.has(key)) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, val);
}

function summarizeRoomEvents(file) {
  const sig = statSig(file);
  if (sig === '-') {
    roomEventsSummaryCache.delete(file);
    return { count: 0, lastType: null, lastAt: null };
  }
  const cached = roomEventsSummaryCache.get(file);
  if (cached && cached.sig === sig) return cached.val;
  const events = readJsonlSafe(file);
  const last = events.length ? events[events.length - 1] : null;
  const val = { count: events.length, lastType: last?.type ?? null, lastAt: last?.at ?? null };
  setBoundedCache(roomEventsSummaryCache, file, { sig, val });
  return val;
}

/** 会话摘要：列表页要的字段，避免为每一行读全量 results。 */
export function summarizeSession(dir) {
  const metaPath = join(dir, 'meta.json');
  const resultsPath = join(dir, 'results.json');
  const approvalsPath = join(dir, 'approvals.json');
  const summaryPath = join(dir, 'summary.md');
  const sig = `${statSig(metaPath)}|${statSig(resultsPath)}|${statSig(approvalsPath)}|${statSig(summaryPath)}`;
  const cached = sessionSummaryCache.get(dir);
  if (cached && cached.sig === sig) {
    return { ...cached.val, counts: { ...cached.val.counts } };
  }

  const meta = readJsonSafe(metaPath) ?? {};
  const results = readJsonSafe(resultsPath) ?? [];
  const approvals = readJsonSafe(approvalsPath) ?? [];
  let accepted = 0;
  let pendingCount = 0;
  let blocked = 0;
  let failed = 0;
  for (const r of results) {
    if (r.accepted) accepted += 1;
    if (r.status === TASK_STATUS.PENDING) pendingCount += 1;
    else if (r.status === TASK_STATUS.BLOCKED) blocked += 1;
    else if (!r.accepted) failed += 1;
  }
  const counts = { total: results.length, accepted, pending: pendingCount, blocked, failed };
  let pendingApprovals = 0;
  for (const a of approvals) {
    if (a.status === APPROVAL_STATUS.PENDING) pendingApprovals += 1;
  }
  const val = {
    id: dir.split(/[\\/]/).pop(),
    dir,
    objective: meta.objective ?? null,
    templateId: meta.templateId ?? null,
    startedAt: meta.startedAt ?? null,
    discussion: meta.discussion ?? null,
    counts,
    pendingApprovals,
    hasSummary: existsSync(summaryPath),
    // 有产物但没 results.json 说明还在跑（或中断），前端据此显示「运行中/未完成」
    running: results.length === 0,
  };
  setBoundedCache(sessionSummaryCache, dir, { sig, val });
  return { ...val, counts: { ...counts } };
}

/**
 * 一张单的执行阶段。
 * 面板进程没重启过时，阶段来自内存里的登记；重启后登记会丢，
 * 只能按会话文件和桌面锁推断，这时 source 写 inferred，让调用方知道是推断的。
 */
export function describeJob(sessionsRoot, jobs, lock, id) {
  const dir = resolveSessionDir(sessionsRoot, id);
  const sessionId = dir.split(/[\\/]/).pop();
  const rec = jobs.get(sessionId);
  if (rec) {
    const { dir: _dir, ...rest } = rec;
    return { ...rest, source: 'memory' };
  }
  const meta = readJsonSafe(join(dir, 'meta.json')) ?? {};
  const tasks = readJsonSafe(join(dir, 'tasks.json')) ?? [];
  const results = readJsonSafe(join(dir, 'results.json'));
  const approvals = readJsonSafe(join(dir, 'approvals.json')) ?? [];
  const snap = lock.snapshot();
  const lockedHere = Boolean(snap.busy && snap.sessionId === sessionId);
  const settled = Array.isArray(results) && results.length > 0;
  return {
    sessionId,
    phase: settled ? (results.every((r) => r.accepted) ? 'done' : 'failed') : (lockedHere ? 'running' : 'interrupted'),
    source: 'inferred',
    startedAt: meta.startedAt ?? null,
    endedAt: null,
    error: null,
    pendingApprovals: approvals.filter((a) => a.status === APPROVAL_STATUS.PENDING).length,
    taskCount: tasks.length,
    gui: null,
    driverId: lockedHere ? snap.driverId : null,
    note: '面板重启后执行登记会丢失，这里的阶段是按会话文件推断的',
  };
}

/**
 * 把派单会话的账本事件翻译成进度批次里对应任务的状态。
 * 批次 id 与 workbench.dispatch 生成批次时用的规则一致：`dispatch-<会话号>`。
 */
export function syncProgressFromLedger(agentTasks, sessionId, entry) {
  if (!agentTasks || !entry || typeof entry.taskId !== 'string' || !entry.taskId) return false;
  let status;
  let detail;
  switch (entry.step) {
    case 'task.assigned': status = 'in_progress'; detail = `成员 ${entry.driver}`; break;
    case 'task.pending': status = 'in_progress'; detail = '等待人工批准'; break;
    case 'task.unroutable':
      status = 'blocked';
      detail = `无人接单：${(entry.rejected ?? []).map((r) => `${r.driverId}（${r.reason}）`).join('；') || '没有可用成员'}`;
      break;
    case 'task.assign-failed': status = 'blocked'; detail = `派单失败：${entry.error ?? ''}`; break;
    case 'task.failed': status = 'blocked'; detail = entry.timeout ? '执行超时' : `执行失败：${entry.detail ?? ''}`; break;
    case 'task.blocked': status = 'blocked'; detail = `成员声明受阻：${entry.reason ?? ''}`; break;
    case 'task.verified':
      if (entry.ok) { status = 'completed'; detail = entry.verdict ?? '验收通过'; }
      else { status = 'blocked'; detail = `验收不通过：${entry.verdict ?? ''}`; }
      break;
    default: return false;
  }
  agentTasks.setStatus(`dispatch-${sessionId}`, entry.taskId, status, String(detail).slice(0, 300));
  return true;
}

export function listSessions(sessionsRoot) {
  if (!existsSync(sessionsRoot)) return [];
  return readdirSync(sessionsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && ID_PATTERN.test(d.name))
    .map((d) => join(sessionsRoot, d.name))
    .map(summarizeSession)
    .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));
}

/** 跨会话待审批队列：面板首屏就是这一坨。 */
export function listPendingApprovals(sessionsRoot) {
  const out = [];
  for (const s of listSessions(sessionsRoot)) {
    const store = new ApprovalStore(s.dir);
    for (const a of store.pending()) {
      out.push({
        sessionId: s.id,
        sessionDir: s.dir,
        objective: s.objective,
        ...a,
      });
    }
  }
  return out.sort((a, b) => String(a.requestedAt ?? '').localeCompare(String(b.requestedAt ?? '')));
}

// ------------------------------------------------------------------ HTTP 工具

/**
 * 会议厅只读 API。
 *
 * 公开面绝不能带 internal / private / driverId：
 * 房间事件里有女巫药水、验人表、狼队互认，meta 里有「哪个座位由哪个成员扮演」，
 * 这些一旦进公开 API，隐藏身份就形同虚设。所以过滤写在这里而不是靠页面自觉。
 */

/** 房间 id 白名单：与 sessionId 同口径，解析后还要再校验落在 roomsRoot 内。 */
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/;

/** 解析房间目录并防穿越。越界一律 400，不透露「文件存不存在」。 */
function resolveRoomDir(sessionsRoot, id) {
  if (typeof id !== 'string' || !ROOM_ID_PATTERN.test(id)) {
    const err = new Error(`非法房间 id：${id}`);
    err.status = 400;
    err.code = 'bad-room-id';
    throw err;
  }
  const root = resolve(join(sessionsRoot, 'rooms'));
  const dir = resolve(root, id);
  if (dir !== root && !dir.startsWith(root + sep)) {
    const err = new Error(`房间目录越界：${id}`);
    err.status = 400;
    err.code = 'path-escape';
    throw err;
  }
  return dir;
}

/** 读 jsonl：损坏行跳过，不能让整个列表或时间线挂掉。 */
function readJsonlSafe(file) {
  if (!existsSync(file)) return [];
  let raw = '';
  try { raw = readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* 坏行跳过：一行坏掉不该让整页白屏 */ }
  }
  return out;
}

function roomJsonSafe(file) {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

/** 无调试口席位：读当前题面。pending 只含本人该看的题面，不含 driverId。 */
export function readManualPending(sessionsRoot, id) {
  const dir = resolveRoomDir(sessionsRoot, id);
  const meta = roomJsonSafe(join(dir, 'meta.json'));
  if (!meta) {
    const err = new Error(`房间不存在或缺少 meta.json：${id}`);
    err.status = 404;
    err.code = 'room-not-found';
    throw err;
  }
  // 本人席位只给「说话就够」的形式：圆桌与直聊。
  // 狼人杀题面含夜间私密身份与指认目标，不能经公开面板带出。
  if (!MANUAL_FORMAT_IDS.includes(meta.rulesetId)) return { pending: null };
  const p = roomJsonSafe(join(dir, 'manual', 'pending.json'));
  if (!p) return { pending: null };
  return {
    pending: {
      actionId: p.actionId ?? null,
      actorId: p.actorId ?? null,
      round: p.round ?? null,
      phase: p.phase ?? null,
      prompt: typeof p.prompt === 'string' ? p.prompt : '',
      createdAt: p.createdAt ?? null,
    },
  };
}

/** 本人席位提交：只接受当前 pending 的 actionId/actorId，防止旧页面覆盖新一轮。 */
export function submitManualSpeak(sessionsRoot, input = {}) {
  const roomId = input.roomId;
  const actorId = input.actorId;
  const actionId = input.actionId;
  const content = String(input.content ?? '').trim();
  if (!roomId || !actorId || !actionId) {
    const err = new Error('roomId、actorId、actionId 都必填');
    err.status = 400; err.code = 'bad-manual-action'; err.field = 'roomId';
    throw err;
  }
  if (!content) {
    const err = new Error('发言内容不能为空');
    err.status = 400; err.code = 'empty-speech'; err.field = 'content';
    throw err;
  }
  if (content.length > 8000) {
    const err = new Error('发言内容超过 8000 字');
    err.status = 400; err.code = 'speech-too-long'; err.field = 'content';
    throw err;
  }
  const dir = resolveRoomDir(sessionsRoot, roomId);
  const meta = roomJsonSafe(join(dir, 'meta.json'));
  if (!meta) {
    const err = new Error(`房间不存在或缺少 meta.json：${roomId}`);
    err.status = 404; err.code = 'room-not-found';
    throw err;
  }
  if (!MANUAL_FORMAT_IDS.includes(meta.rulesetId)) {
    const err = new Error('本人席位只支持圆桌与直聊');
    err.status = 400; err.code = 'manual-not-supported';
    throw err;
  }
  const pending = roomJsonSafe(join(dir, 'manual', 'pending.json'));
  if (!pending) {
    const err = new Error('当前没有轮到本人席位，或 pending 已被处理');
    err.status = 409; err.code = 'no-manual-pending';
    throw err;
  }
  if (pending.actionId !== actionId || pending.actorId !== actorId) {
    const err = new Error('这不是当前这一轮的题面，请刷新后再提交');
    err.status = 409; err.code = 'stale-manual-turn';
    throw err;
  }
  const manualDir = join(dir, 'manual');
  mkdirSync(manualDir, { recursive: true });
  // wx：两个标签页同时提交时只有一个能创建 action，另一个收到 409，不互相覆盖。
  try {
    writeFileSync(join(manualDir, 'action.json'), `${JSON.stringify({
      actionId,
      actorId,
      content,
      submittedAt: new Date().toISOString(),
    }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const err = new Error('这一轮已经有人提交过，请刷新等待房间推进');
      err.status = 409; err.code = 'manual-already-submitted';
      throw err;
    }
    throw error;
  }
  return { ok: true, actionId, actorId };
}

/** 公开事件投影：只保留 audience==='all'，且剥掉 internalPatch。 */
function publicEvent(e) {
  if (!e || typeof e !== 'object') return null;
  if (e.audience !== 'all') return null;
  const payload = { ...(e.payload ?? {}) };
  delete payload.internalPatch;
  return {
    seq: e.seq ?? null,
    at: e.at ?? null,
    type: e.type ?? null,
    actorId: e.actorId ?? null,
    round: e.round ?? null,
    phase: e.phase ?? null,
    payload,
  };
}

/** 列表：只认目录名合法、有 meta.json 的房间；坏目录跳过，不 500。 */
export function listRooms(sessionsRoot) {
  const root = join(sessionsRoot, 'rooms');
  if (!existsSync(root)) return [];
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const rooms = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (!ROOM_ID_PATTERN.test(ent.name)) continue;
    const meta = roomJsonSafe(join(root, ent.name, 'meta.json'));
    if (!meta) continue;
    const ev = summarizeRoomEvents(join(root, ent.name, 'events.jsonl'));
    const formMeta = getRoomFormat(meta.rulesetId);
    rooms.push({
      id: ent.name,
      topic: meta.topic ?? null,
      rulesetId: meta.rulesetId ?? null,
      // 形式名：列表要能一眼看出这是圆桌还是直聊，不用点进详情；旧房间查不到时退回 id
      format: formMeta
        ? { id: formMeta.id, name: formMeta.name, tagline: formMeta.tagline }
        : { id: meta.rulesetId ?? null, name: meta.rulesetId ?? null, tagline: null },
      createdAt: meta.createdAt ?? null,
      participants: Array.isArray(meta.participants) ? meta.participants.length : 0,
      // 只暴露座位显示名，不暴露 driverId
      participantNames: Array.isArray(meta.participants)
        ? meta.participants.map((p) => p?.name ?? p?.id ?? null).filter(Boolean)
        : [],
      events: ev.count,
      lastType: ev.lastType,
      lastAt: ev.lastAt,
    });
  }
  rooms.sort((a, b) => {
    const ta = a.createdAt ?? 0;
    const tb = b.createdAt ?? 0;
    if (tb !== ta) return tb - ta;
    return a.id < b.id ? 1 : (a.id > b.id ? -1 : 0);
  });
  return rooms;
}

/** 详情：公开事件 + 脱敏 meta + turns 元数据。 */
export function readRoom(sessionsRoot, id) {
  const dir = resolveRoomDir(sessionsRoot, id);
  const meta = roomJsonSafe(join(dir, 'meta.json'));
  if (!meta) {
    const err = new Error(`房间不存在或缺少 meta.json：${id}`);
    err.status = 404;
    err.code = 'room-not-found';
    throw err;
  }
  const eventsPath = join(dir, 'events.jsonl');
  if (!existsSync(eventsPath)) {
    const err = new Error(`房间缺少 events.jsonl：${id}`);
    err.status = 404;
    err.code = 'room-events-missing';
    throw err;
  }
  const events = readJsonlSafe(eventsPath).map(publicEvent).filter(Boolean);
  const turns = readJsonlSafe(join(dir, 'turns.jsonl')).map((t) => ({
    at: t.at ?? null,
    round: t.round ?? null,
    phase: t.phase ?? null,
    actorId: t.actorId ?? null,
    // 驱动映射属于主持人信息：公开 API 一律 null，避免把「谁扮演谁」公开
    driverId: null,
    sessionId: t.sessionId ?? null,
    taskId: t.taskId ?? null,
    accepted: t.accepted ?? false,
    actionType: t.actionType ?? null,
    attempt: t.attempt ?? null,
    error: t.error ?? null,
  }));
  const formMeta = getRoomFormat(meta.rulesetId);
  return {
    room: {
      id,
      topic: meta.topic ?? null,
      rulesetId: meta.rulesetId ?? null,
      // 形式名给页头用：标题旁边写清「这是直聊还是圆桌」
      format: formMeta
        ? { id: formMeta.id, name: formMeta.name, tagline: formMeta.tagline }
        : { id: meta.rulesetId ?? null, name: meta.rulesetId ?? null, tagline: null },
      createdAt: meta.createdAt ?? null,
      // 轮次配置：房间页显示「讨论 N 轮 + 复盘 M 轮」；旧房间没有就返回空对象
      config: meta.config && typeof meta.config === 'object' ? meta.config : {},
      // driverId 不返回：它是主持人信息
      participants: (Array.isArray(meta.participants) ? meta.participants : []).map((p) => ({
        id: p.id ?? null,
        name: p.name ?? null,
        seat: p.seat ?? null,
        persona: p.persona ?? null,
        // 职位是展示信息；旧房间没有这个字段就给空串，页面自己决定怎么显示
        title: p.title ?? '',
      })),
    },
    events,
    turns,
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      const err = new Error('请求体过大');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const err = new Error('请求体不是合法 JSON');
    err.status = 400;
    throw err;
  }
}

// ------------------------------------------------------------------ 服务

/**
 * @param {object} opts
 * @param {import('../controller/CollabController.mjs').CollabController} opts.controller
 * @param {string} opts.sessionsRoot
 * @param {(msg: object) => void} [opts.log]
 */
export function createPanelServer(opts) {
  const { controller, sessionsRoot } = opts;
  const log = opts.log ?? (() => {});
  /** 同一会话的 resume 串行锁：双击「批准并续跑」不能跑两遍。 */
  const locks = new Map();
  /** 正在续跑的会话目录。与 locks 的区别：locks 让后来的排队，这里让后来的直接 409。 */
  const resuming = new Set();
  /** 面板里创建并正在后台跑的房间；已结束的会从这里移除，历史仍在磁盘上。 */
  const roomRuns = new Map();

  /**
   * 单轮硬上限（毫秒）。默认 12 分钟：小于「10 分钟 × 2 次重试」的最坏情况，
   * 又大于一次正常生成。可用环境变量压短，联调现场卡住时用来快速验证跳过路径。
   */
  const readStepTimeoutMs = () => {
    const raw = Number(process.env.AGENT_COLLAB_STEP_TIMEOUT_MS);
    if (Number.isFinite(raw) && raw >= 1_000) return Math.min(raw, 60 * 60_000);
    return 12 * 60_000;
  };

  // ---- 方案 / 团队预设。落盘位置默认跟会话根走，CLI 会显式指到 config/presets.json。
  const driverKindOf = (id) => controller.drivers.find((d) => d.id === id)?.kind ?? null;
  const presets = new PresetStore(opts.presetsPath ?? join(sessionsRoot, '.presets.json'), { log, driverKindOf });

  // ---- V2 阶段 1：成员仓库（config/agents.json）与职位系统（config/roles.json）
  const configDir = opts.configDir ?? (opts.presetsPath ? dirname(opts.presetsPath) : null);
  const profileStore = new AgentProfileStore(opts.agentsPath ?? (configDir ? join(configDir, 'agents.json') : join(sessionsRoot, '.agents.json')));
  const roleManager = new RoleManager(opts.rolesPath ?? (configDir ? join(configDir, 'roles.json') : join(sessionsRoot, '.roles.json')));
  const teamManager = new TeamManager(opts.teamsPath ?? (configDir ? join(configDir, 'teams.json') : join(sessionsRoot, '.teams.json')));

  /**
   * V2 阶段 3a：真实驱动 dispatcher —— 把引擎任务交给指定成员的 driver.assign/waitForResult。
   * 成员不在 controller.drivers（被禁用/未接入）或 health 不通时，明确报 MEMBER_OFFLINE，不假装排队。
   */
  async function dispatchEngineTask(task, { signal, attemptId, markDelivered, markDeliveryUnknown } = {}) {
    const driver = (controller.drivers ?? []).find((d) => d.id === task.targetMemberId);
    const spec = (driverSpecs ?? []).find((d) => d.id === task.targetMemberId);
    if (!driver) {
      const why = spec?.enabled === false ? '配置中已禁用' : '未创建对应驱动器（客户端未接入或 kind 不受支持）';
      throw new EngineError(`成员 ${task.targetMemberId} 当前不可用：${why}`, { status: 503, code: 'MEMBER_OFFLINE' });
    }
    let h = null;
    try { h = await driver.health(); } catch (e) { h = { ok: false, detail: e.message }; }
    if (!h || h.ok !== true) {
      throw new EngineError(`成员 ${task.targetMemberId} 离线：${h?.detail ?? '探活失败'}`, { status: 503, code: 'MEMBER_OFFLINE' });
    }
    const sid = task.sessionId && /^[\p{L}\p{N}_-]{1,80}$/u.test(task.sessionId) ? task.sessionId : '_formation_engine';
    const outputPath = join(sessionsRoot, sid, 'artifacts', `${task.taskId}.md`);
    mkdirSync(dirname(outputPath), { recursive: true });
    const brief = task.context ? `${task.prompt}\n\n【任务背景与约束】\n${task.context}` : task.prompt;
    const driverTask = {
      taskId: task.taskId, title: task.title, brief, outputPath,
      acceptance: { minBytes: 1 }, deadlineMs: task.timeoutMs, requiredCapabilities: [],
    };
    // V2.2：GUI 成员派单必须与工作台共用全局桌面锁，跨进程互斥
    let guiLockHeld = false;
    const lockSid = `engine:${task.taskId}`;
    if (GUI_KINDS.has(driver.kind) && lock) {
      const deadline = Date.now() + Math.min(Number(task.timeoutMs) || 60000, 120000);
      for (;;) {
        if (signal?.aborted) throw new EngineError('任务已取消（等待 GUI 锁期间）', { status: 409, code: 'TASK_CANCELLED' });
        const acq = lock.acquire({ driverId: driver.id, sessionId: lockSid });
        if (acq.ok) { guiLockHeld = true; break; }
        if (Date.now() >= deadline) {
          throw new EngineError(`桌面 GUI 正被 ${acq.blockedBy} 占用（session=${acq.sessionId ?? '-'}），等待超时`, { status: 409, code: 'GUI_LOCK_BUSY' });
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    try {
      let handle;
      try {
        handle = await driver.assign(driverTask);
      } catch (e) {
        if (e?.code === 'DELIVERY_UNKNOWN') {
          try { markDeliveryUnknown?.('ASSIGN_DELIVERY_UNKNOWN'); } catch { /* ignore */ }
        }
        throw e;
      }
      // P2-08：driver.assign 已返回 handle，记录“已送达”；后续超时/断连可由此判断未知态。
      try { markDelivered?.(String(handle?.handleId ?? handle?.id ?? 'assigned').slice(0, 120)); } catch { /* ignore */ }
      if (signal?.aborted) { try { await driver.abort(handle); } catch { /* ignore */ } }
      const poll = await waitForResult(driver, handle, {
        timeoutMs: task.timeoutMs, intervalMs: 200,
        onTick: () => { if (signal?.aborted) { try { driver.abort(handle); } catch { /* ignore */ } } },
      });
      // P2-08：GUI 成员超时后无法确认是否已输入/产生副作用，标记 DELIVERY_UNKNOWN，不自动重发 prompt。
      if (GUI_KINDS.has(driver.kind) && (poll?.timeout === true || (signal?.aborted && signal?.reason === 'timeout'))) {
        try { markDeliveryUnknown?.(poll?.timeout === true ? 'GUI_POLL_TIMEOUT' : 'GUI_ENGINE_TIMEOUT'); } catch { /* ignore */ }
        throw new EngineError('GUI 成员执行超时，无法确认任务是否已送达或产生副作用', { status: 504, code: 'DELIVERY_UNKNOWN' });
      }
      if (normalizeDriverStatus(poll?.status) !== 'done') {
        throw new EngineError(poll?.message ?? '成员执行失败', { status: 502, code: 'MEMBER_FAILED' });
      }
      let artifactText = '';
      const artifactPath = poll?.artifactPath ?? outputPath;
      try { artifactText = readFileSync(artifactPath, 'utf8'); } catch { /* 无产物也可以返回聊天文本 */ }
      const text = String(poll?.text ?? poll?.message ?? '').trim();
      const output = [text, artifactText].filter(Boolean).join('\n\n---\n\n') || '（成员未返回内容）';
      return { output, artifacts: [artifactPath], meta: { driverId: driver.id, elapsedMs: poll?.elapsedMs ?? null } };
    } finally {
      if (guiLockHeld) { try { lock.release(lockSid); } catch { /* ignore */ } }
    }
  }

  let feishuApprovals = null;
  const taskEngine = new TaskEngine({
    path: opts.enginePath ?? join(sessionsRoot, '.formation', 'tasks.json'),
    dispatcher: dispatchEngineTask,
    defaultTimeoutMs: opts.engineTimeoutMs ?? 300000,
    maxHelpDepth: opts.maxHelpDepth,
    maxHelpCount: opts.maxHelpCount,
    approvalTimeoutMs: opts.approvalTimeoutMs,
    onEvent: (ev) => {
      try { hub.broadcast('formation.task', ev); } catch { /* SSE 失败不影响任务 */ }
      try { workflowManager?.tick().catch(() => {}); } catch { /* 工作流推进失败不影响任务 */ }
      if (ev.type === 'task.approval_requested') {
        try {
          const task = taskEngine.get(ev.taskId);
          if (task) Promise.resolve(feishuApprovals?.request(task)).catch((error) => log({ at: new Date().toISOString(), action: 'feishu-approval-request-failed', taskId: ev.taskId, error: error?.message ?? String(error) }));
        } catch { /* 飞书通知失败不影响审批任务创建 */ }
      }
      try { dynamicCollab?.tick().catch(() => {}); } catch { /* 动态协作推进失败不影响任务 */ }
      if (ev.type === 'task.transition' && ['cancelled', 'failed', 'timeout'].includes(ev.to)) {
        // P2-09：父任务取消/失败/超时 → 结束挂在它下面的动态协作，级联取消未完结子任务，避免孤儿子任务。
        try {
          Promise.resolve(dynamicCollab?.onParentTaskEnded?.(ev.taskId, ev.to, { by: ev.by ?? 'system' }))
            .catch((error) => log({ at: new Date().toISOString(), action: 'dynamic-parent-cascade-failed', taskId: ev.taskId, status: ev.to, error: error?.message ?? String(error) }));
        } catch { /* dynamicCollab 尚未初始化时由恢复后的显式操作兜底 */ }
      }
      if (ev.type === 'task.transition' && ['failed', 'timeout'].includes(ev.to)) {
        try {
          Promise.resolve(controller.notifier?.send?.({
            kind: 'failed', title: `求助任务失败：${ev.title || ev.taskId}`,
            text: `成员 ${ev.targetMemberId} 执行未成功（${ev.error || ev.to}）`,
            meta: { taskId: ev.taskId, sessionId: ev.sessionId },
          })).catch(() => {});
        } catch { /* 通知失败不影响任务 */ }
      }
    },
  });
  // 成员清单以 collab.json 原始 drivers 为准（含 enabled:false 的成员，面板要能看到「已禁用/离线」）。
  // 测试里没传 driverSpecs 时退回 controller.drivers 反推，不新造 ID。
  const driverSpecs = Array.isArray(opts.driverSpecs)
    ? opts.driverSpecs
    : controller.drivers.map((d) => ({ id: d.id, kind: d.kind, cost: d.cost, capabilities: d.capabilities ?? {}, enabled: true }));

  // ---- 核心一：ask_agents 专用并发派发引擎（不改动既有 taskEngine 全局默认 concurrency=1）
  const batchResourceLocks = new ResourceLockManager({ events: controller.events });
  const askBatches = new Map();
  const batchSubtaskIndex = new Map();
  const batchSubtaskMeta = new Map();
  const batchIdemIndex = new Map();

  async function dispatchBatchSubtask(task, { signal } = {}) {
    const driver = (controller.drivers ?? []).find((d) => d.id === task.targetMemberId);
    const spec = (driverSpecs ?? []).find((d) => d.id === task.targetMemberId);
    if (!driver) {
      const why = spec?.enabled === false ? '配置中已禁用' : '未创建对应驱动器（成员未接入或不可用）';
      throw new EngineError(`成员 ${task.targetMemberId} 当前不可用：${why}`, { status: 503, code: 'MEMBER_OFFLINE' });
    }
    const card = controller.agentDirectory?.get?.(driver.id) ?? null;
    const resourceKey = resolveResourceKey(driver, { spec, card });
    const meta = batchSubtaskMeta.get(task.taskId) ?? {};
    const res = await invokeAgent(
      driver,
      {
        agentId: driver.id,
        taskId: task.taskId,
        prompt: task.prompt,
        title: task.title,
        context: task.context,
        outputPath: meta.outputPath ?? null,
        timeoutMs: task.timeoutMs,
        signal,
      },
      {
        sessionsRoot,
        sessionId: task.sessionId,
        resourceKey,
        locks: batchResourceLocks,
        lockWaitMs: Math.min(Number(task.timeoutMs) || 60000, 120000),
        pollIntervalMs: 40,
        events: controller.events,
      },
    );
    if (res.status === 'succeeded') {
      return {
        output: res.text,
        artifacts: res.artifacts,
        meta: { driverId: driver.id, resourceKey, outputPath: res.outputPath, elapsedMs: res.elapsedMs },
      };
    }
    if (res.status === 'timeout') {
      throw new EngineError(res.error?.message || '任务超时', { status: 408, code: 'TASK_TIMEOUT' });
    }
    if (res.status === 'unknown') {
      throw new EngineError(res.error?.message || '任务超时且未确认停止', { status: 504, code: 'DELIVERY_UNKNOWN' });
    }
    throw new EngineError(res.error?.message || '成员执行失败', { status: 502, code: res.error?.code || 'MEMBER_FAILED' });
  }

  const batchTaskEngine = new TaskEngine({
    path: opts.batchEnginePath ?? join(sessionsRoot, '.formation', 'ask-agents-tasks.json'),
    dispatcher: dispatchBatchSubtask,
    concurrency: Math.max(2, Number(opts.batchConcurrency) || 8),
    defaultTimeoutMs: opts.engineTimeoutMs ?? 300000,
    pollIntervalMs: 25,
    onEvent: (ev) => {
      try { controller.events?.emit?.({ type: 'ask_agents.task', ...ev }); } catch { /* 隔离事件监听器异常 */ }
    },
  });

  function mapBatchSubtaskStatus(rawStatus) {
    if (rawStatus === ENGINE_STATUS.QUEUED || rawStatus === ENGINE_STATUS.WAITING_APPROVAL) return 'pending';
    if (rawStatus === ENGINE_STATUS.RUNNING) return 'running';
    if (rawStatus === ENGINE_STATUS.SUCCEEDED) return 'succeeded';
    if (rawStatus === ENGINE_STATUS.TIMEOUT) return 'timeout';
    return 'failed';
  }

  function buildBatchStatusPayload(batch, { offset = 0, limit = 4000 } = {}) {
    const counts = { pending: 0, running: 0, succeeded: 0, failed: 0, timeout: 0 };
    const subtasks = batch.subtasks.map((item) => {
      const live = batchTaskEngine.get(item.subtaskId);
      const status = live ? mapBatchSubtaskStatus(live.status) : 'failed';
      counts[status] = (counts[status] ?? 0) + 1;
      let res = null;
      if (live) {
        try { res = batchTaskEngine.getResult(item.subtaskId, { offset, limit }); } catch { res = null; }
      }
      const startedMs = live?.startedAt ? Date.parse(live.startedAt) : NaN;
      const finishedMs = live?.finishedAt ? Date.parse(live.finishedAt) : NaN;
      const elapsedMs = res?.meta?.elapsedMs
        ?? (Number.isFinite(startedMs) && Number.isFinite(finishedMs) ? Math.max(0, finishedMs - startedMs) : null);
      return {
        subtaskId: item.subtaskId,
        agentId: item.agentId,
        depth: item.depth,
        resourceKey: res?.meta?.resourceKey ?? item.resourceKey ?? null,
        status,
        outputPath: res?.meta?.outputPath ?? item.outputPath ?? null,
        output: res?.output ?? null,
        summary: res?.summary ?? null,
        artifacts: res?.artifacts ?? [],
        error: live?.error ?? null,
        startedAt: live?.startedAt ?? null,
        finishedAt: live?.finishedAt ?? null,
        elapsedMs,
      };
    });
    const done = counts.pending === 0 && counts.running === 0;
    let status = 'pending';
    if (!done) {
      status = counts.running > 0 || (counts.succeeded + counts.failed + counts.timeout) > 0 ? 'running' : 'pending';
    } else if (counts.succeeded === subtasks.length) {
      status = 'succeeded';
    } else if (counts.succeeded > 0) {
      status = 'partial';
    } else if (counts.timeout === subtasks.length) {
      status = 'timeout';
    } else {
      status = 'failed';
    }
    return {
      ok: true,
      taskId: batch.taskId,
      status,
      done,
      depth: batch.depth,
      childDepth: batch.childDepth,
      requesterId: batch.requesterId,
      sessionId: batch.sessionId,
      createdAt: batch.createdAt,
      counts,
      subtasks,
    };
  }
  // V2.2 审批身份（B 方案）：notify.channels 里 enabled 的 feishu 通道启用消息确认码审批
  feishuApprovals = new FeishuApprovalBridge({
    engine: taskEngine,
    channels: opts.notifyChannels ?? [],
    log,
    ...(opts.feishuApprovalRunner ? { runCli: opts.feishuApprovalRunner } : {}),
  });
  feishuApprovals.start();
  /** 本进程内真实探活成功过的最近时间（ISO），只增不编。 */
  const lastConnectedAt = new Map();

  // ---- S1 工作台：GUI 派单锁 / SSE bus / 后台任务登记（编排核心零改动）
  const hub = new SseHub({ pingMs: opts.ssePingMs ?? 15000, log });
  const lock = new GuiLock(join(sessionsRoot, '.gui-lock.json'), {
    log,
    onChange: (snap) => hub.broadcast('job.phase', { sessionId: snap.sessionId ?? null, phase: snap.busy ? 'lock' : 'unlock', lock: snap }),
  });
  lock.init();
  const jobs = new JobRegistry(hub, { log });
  hub.start();
  // 豆包自己的执行步骤进度（与派给成员的 session 任务是两回事，分开存）
  const agentTasks = new AgentTaskStore(opts.agentTasksPath ?? join(sessionsRoot, '.agent-tasks.json'), {
    log,
    onChange: (run) => hub.broadcast('agentTasks.updated', { runId: run.id, progress: run.progress }),
  });
  // 成员 ↔ 对话绑定：落服务端，浏览器 localStorage 只当缓存（端口顺延/换浏览器都不该掉）
  const memberBindings = new MemberBindingStore(opts.memberBindingsPath ?? join(sessionsRoot, '.member-bindings.json'), { log });
  // 订阅控制器事件（优先 EventBus 多播订阅，兼容旧式 onEvent 链式包装）
  const onControllerEvent = (evt) => {
    forwardEvent(evt, { controller, jobs, hub, lock, log });
    // 进度只是给人看的附属信息：同步失败只记日志，不能影响上面两步
    if (evt?.type === 'ledger.append' && typeof evt.sessionId === 'string') {
      try { syncProgressFromLedger(agentTasks, evt.sessionId, evt.entry); }
      catch (error) { log({ at: new Date().toISOString(), action: 'progress-sync-failed', sessionId: evt.sessionId, error: error?.message ?? String(error) }); }
    }
  };
  if (typeof controller.events?.on === 'function') {
    controller.events.on('*', onControllerEvent);
  } else {
    const prevEvent = controller.onEvent;
    controller.onEvent = (evt) => {
      prevEvent(evt);
      onControllerEvent(evt);
    };
  }

  function withLock(key, fn) {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    // 记住结果链条但不让异常冒泡成未处理拒绝
    locks.set(key, next.catch(() => {}));
    return next;
  }

  /**
   * 任务动态的挂钩：成员接单前把进度摘要放到指令前面，任务结束后采集改动。
   * 每次派单或续跑各建一个采集器，互不串状态。
   */
  function activityHooks() {
    const tracker = new ActivityTracker({ log });
    const hooks = {
      beforeAssign: async (ctx) => withSummary(ctx.task, await tracker.beforeAssign(ctx)),
      // 控制核心不等待这个挂钩，这里的拒绝必须在内部接住，不能变成未处理拒绝
      afterTask: (ctx) => { tracker.settle(ctx).catch((error) => log({ at: new Date().toISOString(), action: 'activity-settle-failed', error: error?.message ?? String(error) })); },
    };
    // 采集器挂在挂钩上：收尾后要读改动记录的调用方（自动派审查单）用它等快照做完
    hooks.tracker = tracker;
    return hooks;
  }

  /**
   * 执行通过后自动派审查单。审查单是另一个会话，在执行会话收尾、桌面锁释放之后才派，
   * 所以挂在 dispatch 的 onSettled 上，不在任务事件里派（那时桌面锁还没释放，会被 409 挡住）。
   */
  const autoReview = new AutoReviewer({
    dispatch: async (body) => {
      await controller.probeDrivers();
      return dispatch({ controller, sessionsRoot, lock, jobs, hub, log, agentTasks }, body, activityHooks());
    },
    pickPreview: (task, driverId) => controller.previewRoute(task, ['mock'], driverId)?.picked?.driver?.id ?? null,
    readSession: (sessionId) => {
      const dir = resolveSessionDir(sessionsRoot, sessionId);
      if (!existsSync(join(dir, 'tasks.json'))) return null;
      const file = join(dir, 'auto-review.json');
      let config = null;
      try { config = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 没有要求自动审查 */ }
      return {
        dir,
        objective: (readJsonSafe(join(dir, 'meta.json')) ?? {}).objective ?? '',
        tasks: readJsonSafe(join(dir, 'tasks.json')) ?? [],
        results: readJsonSafe(join(dir, 'results.json')) ?? [],
        activity: readActivity(dir),
        autoReview: config,
      };
    },
    note: (dir, record) => appendActivity(dir, record),
    log,
  });

  /**
   * 面板建房：按会议形式创建（圆桌 / 直聊），建房后立即在后台跑。
   * 驱动映射只留在 meta 与内部事件里；返回给页面的 participants 不带 driverId。
   */
  async function startRoomFromPanel(input, req) {
    const fail = (message, code = 'bad-room-request', field = null) => {
      const err = new Error(message);
      err.status = 400;
      err.code = code;
      if (field) err.field = field;
      return err;
    };
    const topic = String(input?.topic ?? '').trim();
    if (!topic) throw fail('议题不能为空', 'empty-topic', 'topic');
    if (topic.length > 2000) throw fail('议题超过 2000 字', 'topic-too-long', 'topic');

    // 形式先定下来：人数上下限、必填字段、有没有主席和收尾，全部跟着形式走。
    // 不写死圆桌，是因为直聊（direct）就是「去掉主席、去掉总结轮」的那一版。
    const rawFormat = String(input?.format ?? input?.rulesetId ?? 'roundtable').trim() || 'roundtable';
    const form = getRoomFormat(rawFormat);
    if (!form) throw fail(`不认识的会议形式：${rawFormat}`, 'unknown-format', 'format');
    if (!form.panelCreate) {
      throw fail(`${form.name}不能在面板建房${form.cliNote ? `：${form.cliNote}` : ''}`, 'format-not-creatable', 'format');
    }
    const ruleset = form.id === 'direct' ? direct : form.id === 'quick' ? quick : roundtable;

    const rawMembers = input?.members;
    if (!Array.isArray(rawMembers)) throw fail('members 必须是数组', 'bad-members', 'members');
    if (rawMembers.length < form.minPlayers || rawMembers.length > form.maxPlayers) {
      throw fail(
        `${form.name}人数必须是 ${form.minPlayers}–${form.maxPlayers} 人：现在 ${rawMembers.length} 人`,
        'bad-member-count',
        'members',
      );
    }
    const names = new Set();
    const members = rawMembers.map((m, i) => {
      const name = String(m?.name ?? '').trim();
      const driverId = String(m?.driverId ?? '').trim();
      const title = String(m?.title ?? '').trim();
      if (!name) throw fail(`第 ${i + 1} 位成员缺名字`, 'empty-member-name', `members[${i}].name`);
      if (name.length > 40) throw fail(`第 ${i + 1} 位成员名字超过 40 字`, 'member-name-too-long', `members[${i}].name`);
      if (names.has(name)) throw fail(`成员名字重复：${name}`, 'duplicate-member-name', `members[${i}].name`);
      names.add(name);
      if (!driverId) throw fail(`第 ${i + 1} 位成员没有选执行者`, 'empty-driver', `members[${i}].driverId`);
      if (driverId.length > 80) throw fail(`第 ${i + 1} 位成员的执行者 id 过长`, 'driver-too-long', `members[${i}].driverId`);
      // 职位：圆桌必填（席位卡上得能看出这个人在这张桌前负责什么）；
      // 直聊没有主席、也不排收尾，职位只是可填可不填的说明，不强求。
      // 双职位用「·」隔开写在同一格（例如「审查·出方案」），不拆成两个座位。
      if (form.requiresTitle && !title) {
        throw fail(`第 ${i + 1} 位成员缺职位（例如：主席、审查、出方案）`, 'empty-title', `members[${i}].title`);
      }
      if (title.length > 40) throw fail(`第 ${i + 1} 位成员职位超过 40 字`, 'member-title-too-long', `members[${i}].title`);
      // 绑定对话：填了就一直用这个对话，不再每轮新开一个。
      // 只做形状校验；能不能真打开由 driver 在派单时判，开着会不改结论。
      const conversationId = String(m?.conversationId ?? '').trim();
      if (conversationId.length > 200) {
        throw fail(`第 ${i + 1} 位成员的对话 id 过长`, 'conversation-too-long', `members[${i}].conversationId`);
      }
      if (conversationId && /[\s\0]/.test(conversationId)) {
        throw fail(`第 ${i + 1} 位成员的对话 id 不能含空白`, 'bad-conversation-id', `members[${i}].conversationId`);
      }
      return { name, driverId, title, conversationId };
    });

    // 主席位只在有主席的形式里存在，最多一位，且只能坐本人席位。
    // 主席可选：讨论本身不需要主席也能开（2026-12-07 21:10 定）。
    let chairIndex = -1;
    if (form.chair) {
      const chairIndexes = members.map((m, i) => (m.title === '主席' ? i : -1)).filter((i) => i >= 0);
      if (chairIndexes.length > 1) {
        throw fail('主席只能有一位', 'double-chair', 'members');
      }
      chairIndex = chairIndexes.length ? chairIndexes[0] : -1;
      if (chairIndex >= 0 && !isManualDriver(members[chairIndex].driverId)) {
        throw fail('主席只由本人席位坐（driverId 用 manual），不能挂在其他成员身上', 'chair-not-manual', 'members');
      }
    }

    // 字段按形式取：圆桌读 rounds/reviewRounds，直聊只读 passes。
    let rounds = 2;
    let reviewRounds = 1;
    let passes = 1;
    if (form.id === 'roundtable') {
      rounds = Number(input?.rounds ?? 2);
      if (!Number.isInteger(rounds) || rounds < 1 || rounds > 5) {
        throw fail('讨论轮数必须是 1–5 的整数', 'bad-rounds', 'rounds');
      }
      reviewRounds = Number(input?.reviewRounds ?? 1);
      if (!Number.isInteger(reviewRounds) || reviewRounds < 1 || reviewRounds > 3) {
        throw fail('总结轮数必须是 1–3 的整数', 'bad-review-rounds', 'reviewRounds');
      }
    } else if (form.id === 'direct') {
      passes = Number(input?.passes ?? 1);
      if (!Number.isInteger(passes) || passes < 1 || passes > 3) {
        throw fail('每人发言遍数必须是 1–3 的整数', 'bad-passes', 'passes');
      }
    }


    // 先探活：建房后第一个成员就不可用会让整局卡死在第一步，不如在入口拒绝。
    const probes = await controller.probeDrivers();
    const probeById = new Map(probes.map((p) => [p.id, p]));
    const known = new Set(controller.drivers.map((d) => d.id));
    for (const m of members) {
      if (isManualDriver(m.driverId)) continue;
      if (!known.has(m.driverId)) {
        throw fail(`执行者不存在或未启用：${m.driverId}`, 'unknown-driver', 'members');
      }
      const p = probeById.get(m.driverId);
      if (p && p.ok === false) {
        throw fail(`成员「${m.name}」的执行者当前不可用：${m.driverId}（${String(p.detail ?? '').slice(0, 160)}）`, 'member-unavailable', 'members');
      }
    }

    const seed = Number.isInteger(input?.seed) ? (input.seed >>> 0) : (Date.now() % 1000000007);
    const roomId = makeRoomId({ ruleset: form.id, seed, now: Date.now() });
    const store = new RoomStore(join(sessionsRoot, 'rooms'));
    let tick = Date.now();
    const clock = () => { tick += 1000; return tick; };
    // 座位编号：主席固定 p0，不占别人的 1..N；其余成员按顺序 p1..pN。
    // 这样主席不是「第一个座位」，而是桌外的一个位置——他不排进任何一轮讨论，却能随时插话。
    // 直聊没有主席，所有人就是 1..N。
    let nextSeat = 1;
    const participants = members.map((m, i) => {
      const isChair = i === chairIndex;
      const seatNo = isChair ? 0 : nextSeat;
      if (!isChair) nextSeat += 1;
      return {
        id: isChair ? 'p0' : `p${seatNo}`,
        name: m.name,
        seat: seatNo,
        persona: `你是 ${m.name}。你只扮演这一个角色，不要替其他成员发言。`,
        title: m.title,
        driverId: m.driverId,
      };
    });
    // 圆桌才有总结人：默认主席收尾（p0）；没主席就最后入座的那位。也可显式指定（名字或座位号）。
    let summarizer = null;
    if (form.id === 'roundtable') {
      summarizer = chairIndex >= 0 ? 'p0' : `p${nextSeat - 1}`;
      const rawSummarizer = input?.summarizer;
      if (rawSummarizer !== undefined && rawSummarizer !== null && String(rawSummarizer).trim() !== '') {
        const wanted = String(rawSummarizer).trim();
        const byName = participants.find((x) => x.name === wanted);
        if (byName) {
          summarizer = byName.id;
        } else {
          const asSeat = Number(wanted);
          const bySeat = Number.isInteger(asSeat) ? participants.find((x) => x.seat === asSeat) : null;
          if (!bySeat) throw fail(`总结人不是本房间成员：${wanted}`, 'bad-summarizer', 'summarizer');
          summarizer = bySeat.id;
        }
      }
    }
    // 配置也按形式写：直聊只认 passes（多发一遍就是补缺口），圆桌才写轮次与收尾人。
    const roomConfig = form.id === 'roundtable'
      ? { seed, discussionRounds: rounds, reviewRounds, ...(summarizer ? { summarizer } : {}) }
      : { seed, passes };
    const runner = new RoomRunner({
      store,
      ruleset,
      agents: new Map(),
      clock,
      eventBus: controller.events,
      random: seededRandom(seed),
      roomId,
      // 单轮墙钟上限：请求层已经各自带 abort，这里是最后一道「房间必须往下走」的保险
      stepTimeoutMs: readStepTimeoutMs(),
      onHeartbeat: (beat) => {
        const rec = roomRuns.get(roomId);
        if (!rec) return;
        rec.lastBeatAt = Date.now();
        rec.actorId = beat?.actorId ?? rec.actorId;
        rec.beatKind = beat?.kind ?? null;
        if (beat?.kind === 'turn.timeout') {
          rec.timeouts.push({ actorId: beat.actorId ?? null, at: beat.at ?? null, round: beat.round ?? null, phase: beat.phase ?? null });
        }
        log({ at: new Date().toISOString(), action: 'room-beat', roomId, ...beat });
      },
    });
    try {
      runner.start({
        topic,
        participants,
        config: roomConfig,
      });
    } catch (error) {
      if (error?.name === 'RoomEngineError') throw fail(error.message, 'room-create-invalid');
      throw error;
    }

    // 房间跑在面板进程里；每个座位一张 workbench 单，manual 座位等本人提交。
    const roomDir = store.dirOf(roomId);
    const ledger = new JsonlTurnLedger(roomDir);
    const host = String(req.headers.host ?? '').trim();
    const baseUrl = /^[A-Za-z0-9.\-:\[\]]{1,80}$/.test(host) ? `http://${host}` : 'http://127.0.0.1:7788';
    const client = new WorkbenchHttpClient({ baseUrl });
    // 没显式指定对话时，按 driver 复用一条已登记的老对话。
    // 不这么做的话，每轮派单都会在成员的 UI 里新开一个对话：三人三轮的会能开出 9 个
    // （2026-12-08 那场会就是这样，成员端多开了一堆新对话）。
    const autoConversation = (driverId) => {
      try {
        const list = controller.conversations?.listConversations?.(driverId)?.conversations ?? [];
        const row = list.find((c) => c.status !== 'revoked');
        return row?.conversationId ?? null;
      } catch {
        return null;
      }
    };
    // 多账号：WorkBuddy 这类成员本机登录多个账号，「当前账号」由 GUI 决定、随时切走。
    // 建房时探活每个真成员的当前登录账号 + 可见会话，按当前账号解析归属（用户选定 A）：
    // 绑定会话还在当前账号就用它，不在就复用当前账号一条可见会话；探活失败退回绑定值。
    // 并行探活，单驱动 8 秒上限，避免建房被某个 GUI 卡住。
    const resolved = await Promise.all(participants.map(async (p) => {
      if (isManualDriver(p.driverId)) return { p, conversationId: null, accountKey: null };
      const member = members[Number(String(p.id).slice(1)) - 1] ?? null;
      const binding = memberBindings.list().find((b) => b.driverId === p.driverId) ?? null;
      const driver = controller.drivers.find((d) => d.id === p.driverId) ?? null;
      const r = await resolveRoomConversation({
        driver,
        wantedConversationId: member?.conversationId || binding?.conversationId || null,
        bindingAccountKey: binding?.accountKey ?? null,
        fallbackConversationId: autoConversation(p.driverId),
        probeTimeoutMs: 8000,
      });
      return { p, conversationId: r.conversationId, accountKey: r.accountKey, driver };
    }));
    const isQuick = form.id === 'quick';
    for (const { p, conversationId, accountKey, driver } of resolved) {
      let agent;
      if (isManualDriver(p.driverId)) {
        agent = new ManualAgent({ id: p.id, roomDir, ledger, now: clock });
      } else {
        const spec = (driverSpecs ?? []).find((d) => d.id === p.driverId) ?? null;
        const card = controller.agentDirectory?.get?.(p.driverId) ?? null;
        const resourceKey = resolveResourceKey(driver, { spec, card });
        const conversationRef = conversationId
          ? { driverId: p.driverId, accountKey: accountKey || p.driverId, conversationId }
          : null;
        // 统一经由核心共享底座 invokeAgent + ResourceLockManager + EventBus 调度发言：
        // quick 走 inline-capture 快通道，direct/roundtable 走 task 通道并自动补齐 outputPath。
        agent = new InvokeRoomAgent({
          id: p.id,
          driver,
          driverId: p.driverId,
          ruleset,
          sessionsRoot,
          locks: batchResourceLocks,
          resourceKey,
          eventBus: controller.events,
          mode: isQuick ? 'inline' : 'task',
          conversationRef,
          ledger,
          now: clock,
          timeoutMs: isQuick ? 90_000 : readStepTimeoutMs(),
        });
      }
      runner.agents.set(p.id, agent);
    }
    const job = runner.run({ maxSteps: DEFAULT_MAX_STEPS[form.id] ?? DEFAULT_MAX_STEPS.roundtable })
      .then((result) => {
        log({ at: new Date().toISOString(), action: 'room-finished', roomId, ...result });
        return result;
      })
      .catch((error) => {
        log({ at: new Date().toISOString(), action: 'room-run-failed', roomId, error: error?.message ?? String(error), code: error?.code ?? null });
      })
      .finally(() => { roomRuns.delete(roomId); });
    roomRuns.set(roomId, {
      runner,
      job,
      startedAt: Date.now(),
      lastBeatAt: Date.now(),
      actorId: null,
      beatKind: null,
      timeouts: [],
    });

    return {
      ok: true,
      roomId,
      topic,
      rulesetId: form.id,
      // 形式元数据随建房结果回一次：页面不用再单独拉一遍才知道自己刚建的是哪种会
      format: { id: form.id, name: form.name, tagline: form.tagline },
      config: roomConfig,
      participants: participants.map((p) => ({ id: p.id, name: p.name, seat: p.seat, persona: p.persona, title: p.title, bound: Boolean(members[p.seat - 1]?.conversationId) })),
    };
  }

  /**
   * V2 阶段 1：成员仓库实时视图 = collab.json 原始 drivers + 真实探活 + 可选 profile + 控制器运行时负载。
   * 每次读取都现探活（与 /api/drivers 同源），不用缓存冒充在线。
   */
  let agentRosterCache = null; // 最近一次探活名册缓存：供工作流同步建节点时固化权限快照

  async function formationAgentList() {
    const probes = await controller.probeDrivers();
    const now = new Date().toISOString();
    for (const p of probes) if (p.ok) lastConnectedAt.set(p.id, now);
    const stats = typeof controller.runtimeStats === 'function' ? controller.runtimeStats() : null;
    const runtime = stats
      ? { loadOf: (id) => stats.load[id] ?? 0, inFlightOf: (id) => stats.inFlight[id] ?? 0 }
      : null;
    const agents = buildAgentRegistry({ driverSpecs, probes, profileStore, runtime, lastConnectedAt });
    agentRosterCache = { agents, at: now };
    return { agents, probedAt: now, profilesPath: profileStore.path, profileLoadError: profileStore.loadError ?? null, profileLoadErrorCode: profileStore.loadErrorCode ?? null, profileCorruptBackupPath: profileStore.corruptBackupPath ?? null };
  }

  /** 阶段 2 校验/快照共用上下文：当前职位表 + 现探活的成员表（校验时离线成员会出现在 warnings） */
  async function formationContext() {
    const { agents } = await formationAgentList();
    return { roles: roleManager.list(), agents };
  }

  function composeTaskPermissionSnapshot(agent, targetMemberId, { targetRoleId = null, sessionId = null } = {}) {
    let roleId = targetRoleId ? String(targetRoleId) : null;
    if (!roleId && sessionId) {
      try {
        const snap = readFormationSnapshot(sessionsRoot, sessionId);
        const slot = (snap?.slots ?? []).find((s) => s.memberId === targetMemberId);
        if (slot?.roleId) roleId = slot.roleId;
      } catch { /* 没有编队快照就不推断职位 */ }
    }
    const role = roleId ? roleManager.get(roleId) : null;
    return {
      capturedAt: new Date().toISOString(),
      memberId: agent?.id ?? targetMemberId,
      memberName: agent?.name ?? null,
      roleId: role?.id ?? roleId,
      roleName: role?.name ?? null,
      capabilities: agent?.capabilities ?? null,
      allowedRoles: agent?.allowedRoles ?? null,
      permissions: role?.permissions ? { ...role.permissions } : null,
    };
  }

  /** V2.2：入队时固化成员能力与职位权限快照（只读现探活名册 + 职位表，不写配置文件） */
  async function buildTaskPermissionSnapshot(targetMemberId, { targetRoleId = null, sessionId = null } = {}) {
    try {
      const { agents } = await formationAgentList();
      const agent = (agents ?? []).find((a) => a.id === targetMemberId || a.memberId === targetMemberId) ?? null;
      return composeTaskPermissionSnapshot(agent, targetMemberId, { targetRoleId, sessionId });
    } catch {
      return null;
    }
  }

  /** V2.2：工作流同步建节点时用最近一次探活名册缓存 + 职位表固化快照（不阻塞同步 create/confirm） */
  function buildTaskPermissionSnapshotSync(targetMemberId, { targetRoleId = null, sessionId = null } = {}) {
    try {
      const agent = (agentRosterCache?.agents ?? []).find((a) => a.id === targetMemberId || a.memberId === targetMemberId) ?? null;
      return composeTaskPermissionSnapshot(agent, targetMemberId, { targetRoleId, sessionId });
    } catch {
      return null;
    }
  }

  const workspaceRoot = opts.workspaceRoot ?? resolve(HERE, '..', '..');
  const workflowManager = new WorkflowManager({
    path: opts.workflowsPath ?? join(sessionsRoot, '.formation', 'workflows.json'),
    engine: taskEngine,
    workspaceRoot,
    permissionSnapshotProvider: (memberId, meta = {}) => buildTaskPermissionSnapshotSync(memberId, { targetRoleId: meta.roleId ?? null, sessionId: meta.sessionId ?? null }),
  });

  // ---- V2.3 动态协作：功能开关默认关闭（config/v23.json 的 enabled=false），关闭时旧系统保持原行为
  const v23ConfigPath = opts.v23ConfigPath ?? (configDir ? join(configDir, 'v23.json') : join(sessionsRoot, '.formation', 'v23.json'));
  const dynamicDir = opts.dynamicDir ?? join(sessionsRoot, '.formation', 'dynamic');
  const DEFAULT_V23_CONFIG = {
    enabled: false,
    invitationPolicy: { autoAccept: false, autoAcceptRiskLevels: ['low'], forbiddenRiskLevels: [] },
    policy: { maxCollaboratorsPerRequest: 1, maxCollaboratorsPerParent: 3, maxRecruitmentsPerParent: 3, maxDepth: 2, maxBudgetUnits: 20, defaultTtlMs: 30 * 60 * 1000 },
    invitationTtlMs: 60000,
    subtaskTimeoutMs: 300000,
    maxAutoRequestsPerTask: 2,
  };
  const RISK_LEVELS = ['low', 'medium', 'high'];
  function readV23Raw() {
    try { if (existsSync(v23ConfigPath)) return JSON.parse(readFileSync(v23ConfigPath, 'utf8')) ?? {}; } catch { /* 配置损坏按默认关闭处理，不抛出 */ }
    return {};
  }
  function readV23Config() {
    const raw = readV23Raw();
    return {
      enabled: typeof opts.v23Enabled === 'boolean' ? opts.v23Enabled : raw.enabled === true,
      invitationPolicy: { ...DEFAULT_V23_CONFIG.invitationPolicy, ...(raw.invitationPolicy && typeof raw.invitationPolicy === 'object' ? raw.invitationPolicy : {}) },
      policy: { ...DEFAULT_V23_CONFIG.policy, ...(raw.policy && typeof raw.policy === 'object' ? raw.policy : {}) },
      invitationTtlMs: Math.max(1000, Number(raw.invitationTtlMs) || DEFAULT_V23_CONFIG.invitationTtlMs),
      subtaskTimeoutMs: Math.max(1000, Number(raw.subtaskTimeoutMs) || DEFAULT_V23_CONFIG.subtaskTimeoutMs),
      maxAutoRequestsPerTask: Math.max(1, Math.min(10, Number(raw.maxAutoRequestsPerTask) || DEFAULT_V23_CONFIG.maxAutoRequestsPerTask)),
      configPath: v23ConfigPath,
    };
  }
  let dynamicCollab = null;
  function getDynamicCollab() {
    const cfg = readV23Config();
    if (!cfg.enabled) {
      const err = new Error(`V2.3 动态协作功能开关未开启（${v23ConfigPath} 的 enabled 不是 true）`);
      err.status = 403; err.code = 'FEATURE_DISABLED'; err.field = 'enabled';
      throw err;
    }
    if (!dynamicCollab) {
      dynamicCollab = new DynamicCollaboration({
        dir: dynamicDir,
        engine: taskEngine,
        workspaceRoot,
        agentsProvider: async () => (await formationAgentList()).agents,
        policy: cfg.policy,
        invitationPolicy: cfg.invitationPolicy,
        invitationTtlMs: cfg.invitationTtlMs,
        subtaskTimeoutMs: cfg.subtaskTimeoutMs,
        maxAutoRequestsPerTask: cfg.maxAutoRequestsPerTask,
        snapshotProvider: (task) => {
          try { return task?.sessionId ? readFormationSnapshot(sessionsRoot, task.sessionId) : null; } catch { return null; }
        },
        transport: async (inv) => {
          log({ at: new Date().toISOString(), action: 'v23-invitation-queued', invitationId: inv.invitationId, inviteeId: inv.inviteeId, requestId: inv.requestId });
          try { hub.broadcast('formation.dynamic', { type: 'invitation', invitationId: inv.invitationId, inviteeId: inv.inviteeId }); } catch { /* ignore */ }
          // P1-1：面板待响应队列 + SSE 之外，尝试通过飞书消息通道真实推送邀请；
          // 无凭据/失败时如实记录并回退队列（不阻塞邀请创建、不伪造已推送）。
          let push = null;
          try {
            if (feishuApprovals && typeof feishuApprovals.sendText === 'function' && feishuApprovals.enabled) {
              const text = [
                '【Agent 工作台协作邀请】',
                `邀请：${inv.invitationId}`,
                `受邀成员：${inv.inviteeId}`,
                `发起成员：${inv.requesterId ?? '-'}`,
                `请求：${inv.requestId ?? '-'}`,
                `说明：${String(inv.note ?? inv.taskDescription ?? '请在面板「动态协作」页或通过 respond_invitation 接受/拒绝').slice(0, 300)}`,
              ].join('\n');
              const res = await feishuApprovals.sendText(text, { idempotencyKey: `invite-${inv.invitationId}` });
              push = { ...res, channel: res?.ok ? 'feishu' : null };
              log({ at: new Date().toISOString(), action: 'v23-invitation-pushed', invitationId: inv.invitationId, inviteeId: inv.inviteeId, ok: Boolean(res?.ok), channel: res?.ok ? 'feishu' : null, error: res?.error ?? null });
            }
          } catch (e) {
            push = { ok: false, error: e?.message ?? String(e) };
            log({ at: new Date().toISOString(), action: 'v23-invitation-push-failed', invitationId: inv.invitationId, error: push.error });
          }
          // P1-1：飞书不可用/失败时，尝试通过 Notifier 配置的真实消息通道（企业微信机器人等）推送邀请
          if (!push?.ok) {
            try {
              const notifyRes = await controller.notifier?.send?.({
                kind: 'invitation',
                title: 'Agent 工作台协作邀请',
                text: [
                  `邀请：${inv.invitationId}`,
                  `受邀成员：${inv.inviteeId}`,
                  `发起成员：${inv.requesterId ?? '-'}`,
                  `请求：${inv.requestId ?? '-'}`,
                  `说明：${String(inv.note ?? inv.taskDescription ?? '请在面板「动态协作」页或通过 respond_invitation 接受/拒绝').slice(0, 300)}`,
                ].join('\n'),
                meta: { invitationId: inv.invitationId, requestId: inv.requestId, inviteeId: inv.inviteeId },
              });
              const ext = (notifyRes?.results ?? []).filter((r) => r.ok && ['wecom-cli', 'wecom'].includes(r.channel));
              if (ext.length) {
                push = { ok: true, channel: ext.map((r) => r.channel).join('+') };
                log({ at: new Date().toISOString(), action: 'v23-invitation-pushed', invitationId: inv.invitationId, inviteeId: inv.inviteeId, ok: true, channel: push.channel });
              } else {
                const failed = (notifyRes?.results ?? []).filter((r) => !r.ok && !r.skipped);
                if (failed.length) log({ at: new Date().toISOString(), action: 'v23-invitation-push-failed', invitationId: inv.invitationId, error: failed.map((r) => `${r.channel}:${r.error}`).join('; ').slice(0, 300) });
              }
            } catch (e) {
              log({ at: new Date().toISOString(), action: 'v23-invitation-push-failed', invitationId: inv.invitationId, error: e?.message ?? String(e) });
            }
          }
          const pushChannel = push?.ok ? push.channel : null;
          return {
            ok: true,
            channel: pushChannel ? `panel-invitation-queue+${pushChannel}` : 'panel-invitation-queue',
            detail: pushChannel ? `邀请已写入待响应队列并通过 ${pushChannel} 推送` : '邀请已写入待响应队列，需受邀成员通过响应接口明确接受或拒绝',
          };
        },
        autoRecover: false,
      });
      dynamicCollab.recover();
    } else {
      // 配置热更新：只刷新策略，不重建状态、不误伤在途任务
      dynamicCollab.invitationPolicy = { ...cfg.invitationPolicy };
      dynamicCollab.invitations.defaultTtlMs = Math.max(1000, cfg.invitationTtlMs);
      dynamicCollab.formations.policy = { ...dynamicCollab.formations.policy, ...cfg.policy };
    }
    return dynamicCollab;
  }
  function sanitizeV23Settings(body = {}) {
    const out = {};
    const ip = body.invitationPolicy && typeof body.invitationPolicy === 'object' ? body.invitationPolicy : null;
    if (ip) {
      const pick = (arr) => (Array.isArray(arr) ? [...new Set(arr.map((x) => String(x).toLowerCase()).filter((x) => RISK_LEVELS.includes(x)))] : []);
      out.invitationPolicy = {
        ...(ip.autoAccept !== undefined ? { autoAccept: ip.autoAccept === true } : {}),
        ...(ip.autoAcceptRiskLevels !== undefined ? { autoAcceptRiskLevels: pick(ip.autoAcceptRiskLevels) } : {}),
        ...(ip.forbiddenRiskLevels !== undefined ? { forbiddenRiskLevels: pick(ip.forbiddenRiskLevels) } : {}),
      };
    }
    const p = body.policy && typeof body.policy === 'object' ? body.policy : null;
    if (p) {
      const clampInt = (v, min, max) => Math.max(min, Math.min(max, Math.floor(Number(v) || min)));
      out.policy = {};
      if (p.maxCollaboratorsPerRequest !== undefined) out.policy.maxCollaboratorsPerRequest = clampInt(p.maxCollaboratorsPerRequest, 1, 5);
      if (p.maxCollaboratorsPerParent !== undefined) out.policy.maxCollaboratorsPerParent = clampInt(p.maxCollaboratorsPerParent, 1, 10);
      if (p.maxRecruitmentsPerParent !== undefined) out.policy.maxRecruitmentsPerParent = clampInt(p.maxRecruitmentsPerParent, 1, 10);
      if (p.maxDepth !== undefined) out.policy.maxDepth = clampInt(p.maxDepth, 1, 3);
      if (p.maxBudgetUnits !== undefined) out.policy.maxBudgetUnits = clampInt(p.maxBudgetUnits, 1, 100);
      if (p.defaultTtlMs !== undefined) out.policy.defaultTtlMs = clampInt(p.defaultTtlMs, 1000, 24 * 3600 * 1000);
    }
    if (body.invitationTtlMs !== undefined) out.invitationTtlMs = Math.max(1000, Math.min(3600000, Math.floor(Number(body.invitationTtlMs) || 1000)));
    if (body.subtaskTimeoutMs !== undefined) out.subtaskTimeoutMs = Math.max(1000, Math.min(3600000, Math.floor(Number(body.subtaskTimeoutMs) || 1000)));
    if (body.maxAutoRequestsPerTask !== undefined) out.maxAutoRequestsPerTask = Math.max(1, Math.min(10, Math.floor(Number(body.maxAutoRequestsPerTask) || 1)));
    return out;
  }

  async function handleApi(req, res, url) {
    const { pathname } = url;
    const q = url.searchParams;

    // ---- 会议厅：建房写接口 + 只读公开面（不带 internal / private / driverId）
    if (req.method === 'POST' && pathname === '/api/rooms') {
      const body = await readBody(req);
      return sendJson(res, 200, await startRoomFromPanel(body, req));
    }
    if (req.method === 'GET' && pathname === '/api/rooms') {
      return sendJson(res, 200, { rooms: listRooms(sessionsRoot) });
    }
    if (req.method === 'GET' && pathname === '/api/room-formats') {
      // 形式清单优先读 Core PluginRegistry，页面不写死规则集
      const fromReg = controller.registry?.listRoomFormats?.();
      return sendJson(res, 200, { formats: fromReg?.length ? fromReg : ROOM_FORMATS });
    }
    if (req.method === 'GET' && pathname === '/api/room') {
      const roomId = String(q.get('id') ?? '');
      const detail = readRoom(sessionsRoot, roomId);
      // 进程内运行态：页面靠它区分「真在生成」和「早就挂了只是文件还停在 running」
      const live = roomRuns.get(roomId);
      detail.run = live
        ? {
          live: true,
          startedAt: live.startedAt,
          ms: Date.now() - live.startedAt,
          lastBeatAt: live.lastBeatAt ?? null,
          idleMs: live.lastBeatAt ? Date.now() - live.lastBeatAt : null,
          actorId: live.actorId ?? null,
          beatKind: live.beatKind ?? null,
          timeouts: Array.isArray(live.timeouts) ? live.timeouts.slice() : [],
        }
        : { live: false };
      return sendJson(res, 200, detail);
    }
    if (req.method === 'GET' && pathname === '/api/room/manual') {
      return sendJson(res, 200, readManualPending(sessionsRoot, q.get('id')));
    }
    if (req.method === 'POST' && pathname === '/api/room/chair') {
      // 主席插话：不排队、不占轮次，随时能说一句。只认 p0，别人走这个口一律拒。
      const body = await readBody(req);
      const roomId = String(body?.roomId ?? '').trim();
      const content = String(body?.content ?? '').trim();
      if (!roomId) return sendJson(res, 400, { error: 'roomId 必填', code: 'bad-room', field: 'roomId' });
      if (!content) return sendJson(res, 400, { error: '插话内容不能为空', code: 'empty-content', field: 'content' });
      if (content.length > 4000) return sendJson(res, 400, { error: '插话超过 4000 字', code: 'content-too-long', field: 'content' });
      const rec = roomRuns.get(roomId);
      if (!rec) return sendJson(res, 409, { error: '这个房间没在跑（可能已经结束）', code: 'room-not-running' });
      const chair = rec.runner.state?.internal?.chair ?? null;
      if (!chair) return sendJson(res, 409, { error: '这个房间没有主席位', code: 'no-chair' });
      // 用房间自己的规则集提交：圆桌认「主席插话」，直聊没有主席（这里本来也进不来）
      const ruleset = rec.runner?.ruleset ?? roundtable;
      const result = submitAction(rec.runner.state, ruleset, chair, { action: 'speak', content }, { now: Date.now(), seq: rec.runner.seq });
      if (!result.ok) return sendJson(res, 400, { error: result.error ?? '插话被拒', code: result.code ?? 'chair-speak-rejected' });
      rec.runner.state = result.state;
      rec.runner.seq = result.nextSeq;
      if (rec.runner.store) rec.runner.store.append(roomId, result.events);
      for (const e of result.events) {
        try { rec.runner.onEvent(e); } catch { /* 隔离回调异常 */ }
        try {
          controller.events?.emit?.({
            type: `room.${e.type}`,
            roomId,
            round: e.round ?? 0,
            seq: e.seq,
            phase: e.phase ?? null,
            actorId: e.actorId ?? null,
            at: e.at,
            payload: e.payload,
          });
        } catch { /* 隔离 EventBus 异常 */ }
      }
      return sendJson(res, 200, { ok: true, roomId, chair, seq: rec.runner.seq });
    }
    if (req.method === 'POST' && pathname === '/api/room/speak') {
      const body = await readBody(req);
      return sendJson(res, 200, submitManualSpeak(sessionsRoot, body));
    }

    if (req.method === 'GET' && pathname === '/api/workbench-conversations') {
      const limit = Number(q.get('limit') ?? 300);
      const labelOf = (id) => controller.agentDirectory?.get(id)?.name ?? null;
      return sendJson(res, 200, readConversationUsage(sessionsRoot, { limit, labelOf }));
    }
    if (req.method === 'GET' && pathname === '/api/fleet') {
      const limit = Number(q.get('limit') ?? 80);
      const labelOf = (id) => controller.agentDirectory?.get(id)?.name ?? null;
      return sendJson(res, 200, readFleet(sessionsRoot, { limit, labelOf }));
    }
    if (req.method === 'GET' && pathname === '/api/health') {      // pid 供启动器做存活校验：只认端口指纹会在进程将死时误判（复审 Q6）。
      return sendJson(res, 200, { ok: true, pid: process.pid, sessionsRoot, at: new Date().toISOString(), lock: lock.snapshot() });
    }

    if (req.method === 'GET' && pathname === '/api/lock') {
      return sendJson(res, 200, lock.snapshot());
    }

    if (req.method === 'GET' && pathname === '/api/job') {
      return sendJson(res, 200, describeJob(sessionsRoot, jobs, lock, q.get('id')));
    }

    if (req.method === 'GET' && pathname === '/api/stream') {
      hub.add(req, res);
      return;
    }

    // ---- 本次会话的全部产物（v10：不用再去 sessions 目录里翻） ----------------
    if (req.method === 'GET' && pathname === '/api/artifacts') {
      const dir = resolveSessionDir(sessionsRoot, q.get('id'));
      const r = listArtifacts(dir);
      return sendJson(res, r.status, r.payload);
    }

    if (req.method === 'GET' && pathname === '/api/artifact') {
      const dir = resolveSessionDir(sessionsRoot, q.get('id'));
      // raw/download 走字节流：图片/PDF 内联，其余附件。文本预览仍走 readArtifactFile。
      if (q.get('raw') === '1' || q.get('download') === '1') {
        const rr = readArtifactRaw(dir, q.get('taskId'), { download: q.get('download') === '1', name: q.get('name') });
        if (rr.headers) {
          res.writeHead(rr.status, rr.headers);
          return res.end(rr.body);
        }
        return sendJson(res, rr.status, rr.payload);
      }
      if (q.get('mode') === 'diff') {
        const r = await readTaskDiff(dir, q.get('taskId'));
        return sendJson(res, r.status, r.payload);
      }
      const r = readArtifactFile(dir, q.get('taskId'));
      if (r.headers) {
        res.writeHead(r.status, r.headers);
        return res.end(r.body);
      }
      return sendJson(res, r.status, r.payload);
    }

    // ---- 任务执行进度（豆包自己的拆解与完成状态） -------------------------
    if (req.method === 'GET' && pathname === '/api/agent-tasks') {
      const id = q.get('id');
      if (id) {
        const run = agentTasks.getRun(id);
        if (!run) return sendJson(res, 404, { error: `批次不存在：${id}` });
        return sendJson(res, 200, { run });
      }
      return sendJson(res, 200, { runs: agentTasks.listRuns(), current: agentTasks.currentRun() });
    }
    if (req.method === 'POST' && pathname === '/api/agent-tasks') {
      const body = await readBody(req);
      const run = agentTasks.push(body);
      log({ at: new Date().toISOString(), action: 'agent-tasks-push', runId: run.id, percent: run.progress.percent });
      return sendJson(res, 200, { ok: true, run });
    }
    if (req.method === 'POST' && pathname === '/api/agent-tasks/status') {
      const body = await readBody(req);
      const run = agentTasks.setStatus(String(body.runId ?? ''), String(body.taskId ?? ''), body.status, body.detail);
      return sendJson(res, 200, { ok: true, run });
    }

    if (req.method === 'GET' && pathname === '/api/member-bindings') {
      return sendJson(res, 200, { bindings: memberBindings.list(), path: memberBindings.path });
    }
    if (req.method === 'POST' && pathname === '/api/member-bindings') {
      const body = await readBody(req);
      const row = memberBindings.set(body);
      log({ at: new Date().toISOString(), action: 'member-binding-saved', driverId: row.driverId, conversationId: row.conversationId });
      try { hub.broadcast('memberBindings.changed', { driverId: row.driverId }); } catch { /* 通知失败不影响结果 */ }
      return sendJson(res, 200, { ok: true, binding: row });
    }
    if (req.method === 'DELETE' && pathname === '/api/member-bindings') {
      const driverId = q.get('driver') ?? '';
      const gone = memberBindings.clear(driverId);
      log({ at: new Date().toISOString(), action: 'member-binding-cleared', driverId, existed: gone });
      try { hub.broadcast('memberBindings.changed', { driverId }); } catch { /* 同上 */ }
      return sendJson(res, 200, { ok: true, existed: gone });
    }

    // ---- V2 阶段 1：成员仓库 / 职位系统 ---------------------------------------
    if (req.method === 'GET' && pathname === '/api/formation/agents') {
      const view = await formationAgentList();
      return sendJson(res, 200, { ok: true, ...view });
    }
    if (req.method === 'POST' && pathname === '/api/formation/agents/test') {
      const body = await readBody(req);
      const id = String(body.id ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '成员 id 必填', field: 'id' });
      if (!driverSpecs.some((d) => d.id === id)) return sendJson(res, 404, { error: `没有这个成员：${id}`, field: 'id' });
      const view = await formationAgentList();
      const agent = view.agents.find((a) => a.id === id);
      const reachable = Boolean(agent && (agent.status === 'connected' || agent.status === 'busy'));
      log({ at: new Date().toISOString(), action: 'formation-agent-test', driverId: id, reachable, status: agent?.status ?? null });
      return sendJson(res, 200, {
        ok: reachable, id, status: agent?.status ?? 'unknown', detail: agent?.healthDetail ?? null, probedAt: view.probedAt,
        note: '探活=真实调用成员驱动的 health() 检查连通性，不等于发送测试消息；不修改成员配置',
      });
    }
    if (req.method === 'POST' && pathname === '/api/formation/agents/profile') {
      const body = await readBody(req);
      const id = String(body.id ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '成员 id 必填', field: 'id' });
      if (!driverSpecs.some((d) => d.id === id)) return sendJson(res, 404, { error: `没有这个成员：${id}`, field: 'id' });
      const profile = profileStore.set(id, body);
      log({ at: new Date().toISOString(), action: 'formation-agent-profile-saved', driverId: id });
      try { hub.broadcast('formation.changed', { kind: 'agent', id }); } catch { /* 通知失败不影响保存 */ }
      return sendJson(res, 200, { ok: true, id, profile });
    }
    if (req.method === 'GET' && pathname === '/api/formation/roles') {
      return sendJson(res, 200, {
        ok: true, roles: roleManager.list(), rolesPath: roleManager.path,
        meta: {
          capabilities: [...CANONICAL_CAPABILITIES],
          permissionKeys: [...PERMISSION_KEYS],
          permissionLabels: { ...PERMISSION_LABELS },
          permissionDescriptions: { ...PERMISSION_DESCRIPTIONS },
        },
      });
    }
    if (req.method === 'POST' && pathname === '/api/formation/roles') {
      const body = await readBody(req);
      const role = roleManager.upsert(body);
      log({ at: new Date().toISOString(), action: 'formation-role-saved', roleId: role.id });
      try { hub.broadcast('formation.changed', { kind: 'role', id: role.id }); } catch { /* 同上 */ }
      return sendJson(res, 200, { ok: true, role });
    }
    if (req.method === 'DELETE' && pathname === '/api/formation/roles') {
      const id = String(q.get('id') ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '职位 id 必填', field: 'id' });
      const gone = roleManager.remove(id);
      if (!gone) return sendJson(res, 404, { error: `职位不存在：${id}`, field: 'id' });
      log({ at: new Date().toISOString(), action: 'formation-role-deleted', roleId: id });
      try { hub.broadcast('formation.changed', { kind: 'role', id }); } catch { /* 同上 */ }
      return sendJson(res, 200, { ok: true, id });
    }

    // ---- V2 阶段 2：编队模板/草稿、合法性校验、单次任务快照 -----------------------
    if (req.method === 'GET' && pathname === '/api/formation/teams') {
      return sendJson(res, 200, { ok: true, teams: teamManager.list(), teamsPath: teamManager.path });
    }
    if (req.method === 'POST' && pathname === '/api/formation/teams') {
      const body = await readBody(req);
      const prev = body.id ? teamManager.get(String(body.id).toLowerCase()) : null;
      const candidate = normalizeTeam(body, prev);
      const strict = body.status === 'template' || body.strict === true;
      const ctx = await formationContext();
      const validation = validateTeam(candidate, { ...ctx, mode: strict ? 'template' : 'draft' });
      if (!validation.ok) {
        return sendJson(res, 422, { ok: false, error: `编队校验未通过：${validation.errors.map((e) => e.message).join('；')}`, code: 'formation-invalid', validation });
      }
      const team = teamManager.upsert(body);
      log({ at: new Date().toISOString(), action: 'formation-team-saved', teamId: team.id, version: team.version, status: team.status });
      try { hub.broadcast('formation.changed', { kind: 'team', id: team.id }); } catch { /* 同上 */ }
      return sendJson(res, 200, { ok: true, team, validation });
    }
    if (req.method === 'DELETE' && pathname === '/api/formation/teams') {
      const id = String(q.get('id') ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '编队 id 必填', field: 'id' });
      const gone = teamManager.remove(id);
      if (!gone) return sendJson(res, 404, { error: `编队不存在：${id}`, field: 'id' });
      log({ at: new Date().toISOString(), action: 'formation-team-deleted', teamId: id });
      try { hub.broadcast('formation.changed', { kind: 'team', id }); } catch { /* 同上 */ }
      return sendJson(res, 200, { ok: true, id });
    }
    if (req.method === 'POST' && pathname === '/api/formation/teams/clone') {
      const body = await readBody(req);
      const copy = teamManager.cloneTeam(String(body.srcId ?? '').trim(), { name: body.name });
      log({ at: new Date().toISOString(), action: 'formation-team-cloned', srcId: String(body.srcId ?? ''), teamId: copy.id });
      try { hub.broadcast('formation.changed', { kind: 'team', id: copy.id }); } catch { /* 同上 */ }
      return sendJson(res, 200, { ok: true, team: copy });
    }
    if (req.method === 'POST' && pathname === '/api/formation/teams/captain') {
      const body = await readBody(req);
      const team = teamManager.setCaptain(String(body.teamId ?? body.id ?? '').trim(), String(body.slotId ?? '').trim());
      log({ at: new Date().toISOString(), action: 'formation-team-captain', teamId: team.id, slotId: String(body.slotId ?? '') });
      try { hub.broadcast('formation.changed', { kind: 'team', id: team.id }); } catch { /* 同上 */ }
      return sendJson(res, 200, { ok: true, team });
    }
    if (req.method === 'POST' && pathname === '/api/formation/teams/validate') {
      const body = await readBody(req);
      const prev = body.team?.id || body.teamId ? teamManager.get(String(body.team?.id ?? body.teamId).toLowerCase()) : null;
      const target = body.team ? normalizeTeam(body.team, prev) : prev ?? teamManager.get(String(body.teamId ?? '').toLowerCase());
      if (!target) return sendJson(res, 404, { error: `编队不存在：${body.teamId ?? body.team?.id ?? '(空)'}`, field: 'teamId' });
      const ctx = await formationContext();
      const mode = body.mode === 'snapshot' || body.mode === 'template' ? 'snapshot' : target.status === 'template' ? 'template' : 'draft';
      const validation = validateTeam(target, { ...ctx, mode });
      return sendJson(res, 200, { ok: validation.ok, validation, mode });
    }
    if (req.method === 'POST' && pathname === '/api/formation/teams/recommend') {
      const body = await readBody(req);
      const baseTeam = body.team && typeof body.team === 'object' ? body.team : (body.teamId ? teamManager.get(String(body.teamId).trim()) : null);
      if (!baseTeam) return sendJson(res, 400, { error: 'team 或 teamId 必填', field: 'team' });
      const ctx = await formationContext();
      const recommendation = recommendTeamMembers({
        team: baseTeam, roles: ctx.roles, agents: ctx.agents,
        maxPerSlot: Number(body.limit) || 3,
      });
      return sendJson(res, 200, { ok: true, recommendation });
    }
    if (req.method === 'GET' && pathname === '/api/formation/snapshots') {
      const sessionId = String(q.get('sessionId') ?? '').trim();
      if (sessionId) {
        const snapshot = readFormationSnapshot(sessionsRoot, sessionId);
        if (!snapshot) return sendJson(res, 404, { error: `该会话没有编队快照：${sessionId}`, field: 'sessionId' });
        return sendJson(res, 200, { ok: true, snapshot, history: readFormationHistory(sessionsRoot, sessionId) });
      }
      return sendJson(res, 200, { ok: true, snapshots: listFormationSnapshots(sessionsRoot, Number(q.get('limit') ?? 60)) });
    }
    if (req.method === 'POST' && pathname === '/api/formation/snapshots') {
      const body = await readBody(req);
      const sessionId = String(body.sessionId ?? '').trim();
      if (!sessionId) return sendJson(res, 400, { error: 'sessionId 必填', field: 'sessionId' });
      let team = null;
      if (body.team && typeof body.team === 'object') {
        team = normalizeTeam(body.team, body.team.id ? teamManager.get(String(body.team.id).toLowerCase()) : null);
      } else if (body.teamId) {
        team = teamManager.get(String(body.teamId).trim());
        if (!team) return sendJson(res, 404, { error: `编队不存在：${body.teamId}`, field: 'teamId' });
      } else {
        return sendJson(res, 400, { error: 'teamId 或 team 必填', field: 'teamId' });
      }
      const ctx = await formationContext();
      const validation = validateTeam(team, { ...ctx, mode: 'snapshot' });
      if (!validation.ok) {
        return sendJson(res, 422, { ok: false, error: `任务编队校验未通过：${validation.errors.map((e) => e.message).join('；')}`, code: 'formation-invalid', validation });
      }
      const created = createFormationSnapshot({
        sessionsRoot, sessionId, team, roles: ctx.roles, agents: ctx.agents, label: body.label, reason: body.reason ?? 'panel',
        metadata: { source: body.team ? 'inline-team' : 'team-id', teamStatus: team.status ?? null, teamOrigin: team.origin ?? 'manual', createdBy: String(body.createdBy ?? 'panel').slice(0, 80) },
      });
      log({ at: new Date().toISOString(), action: 'formation-snapshot-created', sessionId, teamId: team.id, revision: created.revision, schemaVersion: created.snapshot?.schemaVersion ?? null });
      return sendJson(res, 200, { ok: true, ...created, validation });
    }

    // ---- V2 阶段 3a：任务引擎（MCP 求助闭环后端）---------------------------------
    if (req.method === 'GET' && pathname === '/api/formation/engine/roster') {
      const sessionId = String(q.get('sessionId') ?? '').trim();
      const view = await formationAgentList();
      let snapshot = null;
      if (sessionId) { try { snapshot = readFormationSnapshot(sessionsRoot, sessionId); } catch { snapshot = null; } }
      return sendJson(res, 200, {
        ok: true,
        snapshot: snapshot ? { revision: snapshot.revision, captainSlotId: snapshot.captainSlotId, formationName: snapshot.formationName, slots: snapshot.slots.map((s) => ({ slotId: s.slotId, roleId: s.roleId, roleName: s.roleName, memberId: s.memberId, memberName: s.member?.name ?? null, isCaptain: Boolean(s.isCaptain) })) } : null,
        agents: view.agents.map((a) => ({ id: a.id, name: a.name, kind: a.kind, status: a.status, statusLabel: a.statusLabel, capabilities: a.capabilities, allowedRoles: a.allowedRoles, healthDetail: a.healthDetail })),
        roles: roleManager.list().map((r) => ({ id: r.id, name: r.name, preset: Boolean(r.preset), requiredCapabilities: r.requiredCapabilities })),
        modes: listCollabModes(),
        stats: taskEngine.stats(),
      });
    }
    if (req.method === 'GET' && pathname === '/api/formation/engine/stats') {
      return sendJson(res, 200, { ok: true, ...taskEngine.stats() });
    }
    if (req.method === 'POST' && pathname === '/api/formation/engine/approve') {
      const body = await readBody(req);
      const id = String(body.id ?? body.taskId ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '任务 id 必填', field: 'id' });
      const actor = 'local-operator';
      const r = taskEngine.approve(id, { decision: body.decision, by: actor, note: body.note ?? null, expectedVersion: body.expectedVersion });
      log({ at: new Date().toISOString(), action: 'engine-approve', taskId: id, approved: r.approved, by: actor, ...(body.by !== undefined ? { claimedBy: String(body.by).slice(0, 120) } : {}) });
      return sendJson(res, 200, { ok: true, ...r });
    }
    if (req.method === 'POST' && pathname === '/api/formation/engine/ask') {
      const body = await readBody(req);
      const targetMemberId = String(body.targetMemberId ?? '').trim();
      const permissionSnapshot = targetMemberId
        ? await buildTaskPermissionSnapshot(targetMemberId, { targetRoleId: body.targetRoleId, sessionId: body.sessionId })
        : null;
      const r = taskEngine.ask({
        idempotencyKey: body.idempotencyKey, requesterId: body.requesterId, sessionId: body.sessionId,
        targetMemberId: body.targetMemberId, targetRoleId: body.targetRoleId,
        title: body.title, prompt: body.prompt, context: body.context,
        timeoutMs: body.timeoutMs, maxAttempts: body.maxAttempts,
        parentTaskId: body.parentTaskId, requiresApproval: body.requiresApproval, approvalTimeoutMs: body.approvalTimeoutMs,
        permissionSnapshot,
      });
      log({ at: new Date().toISOString(), action: 'engine-ask', taskId: r.task.taskId, deduplicated: r.deduplicated, target: r.task.targetMemberId });
      if (body.waitMs !== undefined) {
        const waitMs = Math.max(0, Math.min(Number(body.waitMs) || 0, 600000));
        await taskEngine.waitFor(r.task.taskId, { timeoutMs: waitMs });
        return sendJson(res, 200, { ok: true, deduplicated: r.deduplicated, task: taskEngine.get(r.task.taskId), result: { ok: true, ...taskEngine.getResult(r.task.taskId, { limit: body.limit ?? 4000 }) } });
      }
      return sendJson(res, 200, { ok: true, deduplicated: r.deduplicated, task: r.task });
    }
    if (req.method === 'POST' && pathname === '/api/formation/engine/ask-batch') {
      const body = await readBody(req);
      const rawDepth = body.depth === undefined || body.depth === null ? 0 : Number(body.depth);
      if (!Number.isFinite(rawDepth) || rawDepth < 0) {
        return sendJson(res, 400, { ok: false, code: 'BAD_DEPTH', error: 'depth 必须是非负整数', field: 'depth' });
      }
      let derivedParentDepth = 0;
      const parentTaskId = body.parentTaskId ? String(body.parentTaskId).trim() : null;
      if (parentTaskId) {
        const subRef = batchSubtaskIndex.get(parentTaskId);
        if (subRef) derivedParentDepth = Math.max(derivedParentDepth, Number(subRef.depth) || 1);
        else if (askBatches.has(parentTaskId)) derivedParentDepth = Math.max(derivedParentDepth, 1);
        else {
          const prevTask = batchTaskEngine.get(parentTaskId) ?? taskEngine.get(parentTaskId);
          if (prevTask) derivedParentDepth = Math.max(derivedParentDepth, (Number(prevTask.helpDepth) || 0) + 1);
        }
      }
      const effectiveDepth = Math.max(Math.floor(rawDepth), derivedParentDepth);
      if (effectiveDepth >= 1) {
        return sendJson(res, 409, {
          ok: false,
          code: 'HELP_DEPTH_EXCEEDED',
          depth: effectiveDepth,
          error: `求助深度超限（depth=${effectiveDepth}）：仅允许 depth=0 发起并发求助（子任务携带 depth=1），禁止在 depth>=1 时再次调用 ask_agents`,
        });
      }
      const idemKey = body.idempotencyKey ? String(body.idempotencyKey).trim() : null;
      if (idemKey && batchIdemIndex.has(idemKey)) {
        const existingBatch = askBatches.get(batchIdemIndex.get(idemKey));
        if (existingBatch) {
          return sendJson(res, 200, { ...buildBatchStatusPayload(existingBatch), deduplicated: true });
        }
      }
      if (!Array.isArray(body.tasks) || body.tasks.length === 0) {
        return sendJson(res, 400, { ok: false, code: 'MISSING_TASKS', error: 'tasks 必须是非空数组', field: 'tasks' });
      }
      const sessionId = body.sessionId ? String(body.sessionId).trim().slice(0, 80) : null;
      const requesterId = body.requesterId ? String(body.requesterId).trim().slice(0, 120) : 'caller';
      const normalized = [];
      for (let i = 0; i < body.tasks.length; i += 1) {
        const item = body.tasks[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return sendJson(res, 400, { ok: false, code: 'BAD_TASK_ITEM', error: `tasks[${i}] 必须是对象`, field: 'tasks' });
        }
        const agentId = String(item.agentId ?? item.targetMemberId ?? '').trim();
        const prompt = String(item.prompt ?? item.brief ?? '').trim();
        if (!agentId) return sendJson(res, 400, { ok: false, code: 'MISSING_AGENT_ID', error: `tasks[${i}] 缺少 agentId`, field: 'tasks' });
        if (!prompt) return sendJson(res, 400, { ok: false, code: 'MISSING_PROMPT', error: `tasks[${i}] 缺少 prompt`, field: 'tasks' });
        const driver = (controller.drivers ?? []).find((d) => d.id === agentId);
        const spec = (driverSpecs ?? []).find((d) => d.id === agentId);
        const card = controller.agentDirectory?.get?.(agentId) ?? null;
        const resourceKey = (driver || spec || card) ? resolveResourceKey(driver, { spec, card }) : null;
        normalized.push({
          agentId,
          prompt,
          resourceKey,
          title: item.title ? String(item.title).trim().slice(0, 200) : prompt.slice(0, 60),
          context: item.context != null ? String(item.context) : undefined,
          timeoutMs: Number(item.timeoutMs) > 0 ? Number(item.timeoutMs) : undefined,
          rawOutputPath: item.outputPath != null ? String(item.outputPath).trim() : null,
        });
      }

      const batchId = `batch-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
      const createdAt = new Date().toISOString();
      const planned = [];
      for (let i = 0; i < normalized.length; i += 1) {
        const item = normalized[i];
        let outputPath;
        try {
          outputPath = resolveAutoOutputPath({
            sessionsRoot,
            sessionId: sessionId || batchId,
            taskId: `${batchId}-s${i + 1}-${item.agentId}`,
            outputPath: item.rawOutputPath,
          });
        } catch (err) {
          return sendJson(res, 400, { ok: false, code: 'BAD_OUTPUT_PATH', error: err.message, field: 'outputPath' });
        }
        planned.push({ ...item, outputPath });
      }

      const subtasks = [];
      for (let i = 0; i < planned.length; i += 1) {
        const item = planned[i];
        const r = batchTaskEngine.ask({
          idempotencyKey: `${batchId}:${i}:${item.agentId}`,
          requesterId,
          sessionId: sessionId || batchId,
          targetMemberId: item.agentId,
          title: item.title,
          prompt: item.prompt,
          context: item.context,
          timeoutMs: item.timeoutMs,
          maxAttempts: 1,
        });
        batchSubtaskMeta.set(r.task.taskId, { outputPath: item.outputPath });
        batchSubtaskIndex.set(r.task.taskId, { batchId, depth: 1, agentId: item.agentId });
        subtasks.push({
          subtaskId: r.task.taskId,
          agentId: item.agentId,
          depth: 1,
          resourceKey: item.resourceKey ?? null,
          outputPath: item.outputPath,
          status: mapBatchSubtaskStatus(r.task.status),
        });
      }

      const batch = {
        taskId: batchId,
        depth: 0,
        childDepth: 1,
        requesterId,
        sessionId: sessionId || batchId,
        createdAt,
        subtasks,
      };
      askBatches.set(batchId, batch);
      if (idemKey) batchIdemIndex.set(idemKey, batchId);
      log({ at: createdAt, action: 'engine-ask-batch', taskId: batchId, count: subtasks.length, requesterId });
      return sendJson(res, 200, {
        ok: true,
        deduplicated: false,
        taskId: batchId,
        status: subtasks.some((s) => s.status === 'running') ? 'running' : 'pending',
        done: false,
        depth: 0,
        childDepth: 1,
        requesterId,
        sessionId: batch.sessionId,
        createdAt,
        subtasks,
      });
    }
    if (req.method === 'GET' && pathname === '/api/formation/engine/batch-status') {
      const id = String(q.get('id') ?? q.get('taskId') ?? '').trim();
      if (!id) return sendJson(res, 400, { ok: false, code: 'MISSING_TASK_ID', error: 'taskId 必填', field: 'id' });
      const batch = askBatches.get(id);
      if (!batch) return sendJson(res, 404, { ok: false, code: 'BATCH_NOT_FOUND', error: `并发批次不存在：${id}`, field: 'id' });
      return sendJson(res, 200, buildBatchStatusPayload(batch, { offset: q.get('offset') ?? 0, limit: q.get('limit') ?? 4000 }));
    }
    if (req.method === 'GET' && pathname === '/api/formation/engine/locks') {
      return sendJson(res, 200, {
        ok: true,
        locks: batchResourceLocks.snapshot(),
        audit: batchResourceLocks.audit.slice(-50),
      });
    }
    if (req.method === 'POST' && pathname === '/api/formation/engine/locks/reset') {
      const body = await readBody(req);
      const resourceKey = String(body.resourceKey ?? '').trim();
      if (!resourceKey) return sendJson(res, 400, { ok: false, code: 'MISSING_RESOURCE_KEY', error: 'resourceKey 必填', field: 'resourceKey' });
      const mode = String(body.mode ?? 'manual').trim().toLowerCase();
      if (mode === 'manual') {
        const reason = body.reason ? String(body.reason).trim().slice(0, 200) : 'manual-reset';
        const r = batchResourceLocks.forceReset(resourceKey, { by: 'local-operator', reason });
        log({ at: new Date().toISOString(), action: 'engine-lock-reset', resourceKey, mode: 'manual', reason });
        return sendJson(res, 200, { ok: true, mode: 'manual', ...r });
      }
      if (mode === 'probe') {
        const cur = batchResourceLocks.get(resourceKey);
        const targetId = String(body.agentId ?? cur.driverId ?? '').trim();
        const driver = targetId ? (controller.drivers ?? []).find((d) => d.id === targetId) : null;
        if (!driver) {
          return sendJson(res, 404, { ok: false, code: 'DRIVER_NOT_FOUND', error: `找不到用于探活恢复的成员：${targetId || '(未指定)'}`, field: 'agentId' });
        }
        const r = await batchResourceLocks.recoverByHealthProbe(
          resourceKey,
          async () => {
            const h = await driver.health();
            const idle = h?.ok === true && h?.meta?.working !== true;
            return { idle, detail: h?.detail ?? (idle ? 'health ok' : 'not idle') };
          },
          { by: `health-probe:${driver.id}` },
        );
        log({ at: new Date().toISOString(), action: 'engine-lock-reset', resourceKey, mode: 'probe', agentId: driver.id, recovered: r.recovered });
        return sendJson(res, r.ok ? 200 : 409, { ok: r.ok, mode: 'probe', ...r });
      }
      return sendJson(res, 400, { ok: false, code: 'BAD_RESET_MODE', error: 'mode 只能是 manual 或 probe', field: 'mode' });
    }
    if (req.method === 'GET' && pathname === '/api/formation/engine/tasks') {
      return sendJson(res, 200, { ok: true, tasks: taskEngine.list({ status: q.get('status') || undefined, sessionId: q.get('sessionId') || undefined, memberId: q.get('memberId') || undefined, limit: q.get('limit') || undefined }) });
    }
    if (req.method === 'GET' && pathname === '/api/formation/engine/task') {
      const id = String(q.get('id') ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '任务 id 必填', field: 'id' });
      const task = taskEngine.get(id);
      if (!task) return sendJson(res, 404, { error: `任务不存在：${id}`, field: 'id' });
      return sendJson(res, 200, { ok: true, task });
    }
    if (req.method === 'GET' && pathname === '/api/formation/engine/result') {
      const id = String(q.get('id') ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '任务 id 必填', field: 'id' });
      return sendJson(res, 200, { ok: true, ...taskEngine.getResult(id, { offset: q.get('offset') ?? 0, limit: q.get('limit') ?? 4000 }) });
    }
    if (req.method === 'POST' && pathname === '/api/formation/engine/quality-evidence') {
      const body = await readBody(req);
      const id = String(body.taskId ?? body.id ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '任务 id 必填', field: 'taskId' });
      const patch = {};
      for (const k of ['formatValid', 'contentMatchesGoal', 'reviewTrusted']) if (typeof body[k] === 'boolean') patch[k] = body[k];
      if (!Object.keys(patch).length) return sendJson(res, 400, { error: '至少提供一个布尔证据项（formatValid/contentMatchesGoal/reviewTrusted）', code: 'NO_QUALITY_EVIDENCE', field: 'patch' });
      const r = taskEngine.recordQualityEvidence(id, patch, { by: 'local-operator', source: 'panel:manual' });
      log({ at: new Date().toISOString(), action: 'engine-quality-evidence', taskId: id, updated: r.updated });
      return sendJson(res, 200, { ok: true, updated: r.updated, quality: taskEngine.getResult(id, { limit: 200 }).quality });
    }
    if (req.method === 'POST' && pathname === '/api/formation/engine/cancel') {
      const body = await readBody(req);
      const id = String(body.id ?? body.taskId ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '任务 id 必填', field: 'id' });
      const actor = 'local-operator';
      const r = taskEngine.cancel(id, { by: actor, expectedVersion: body.expectedVersion });
      return sendJson(res, 200, { ok: true, ...r });
    }
    if (req.method === 'POST' && pathname === '/api/formation/engine/retry') {
      const body = await readBody(req);
      const id = String(body.id ?? body.taskId ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '任务 id 必填', field: 'id' });
      const r = taskEngine.retry(id, { by: 'local-operator', expectedVersion: body.expectedVersion, allowSideEffects: body.allowSideEffects === true });
      return sendJson(res, 200, { ok: true, ...r });
    }

    // ---- V2 阶段 4b/5：协作工作流（模式 A–D）+ 独立审查/返工 + 机器验收 ---------------
    if (req.method === 'GET' && pathname === '/api/formation/workflows') {
      await workflowManager.tick().catch(() => {});
      return sendJson(res, 200, { ok: true, workflows: workflowManager.list({ sessionId: q.get('sessionId') || undefined, status: q.get('status') || undefined, mode: q.get('mode') || undefined, limit: q.get('limit') || undefined }) });
    }
    if (req.method === 'POST' && pathname === '/api/formation/workflows') {
      const body = await readBody(req);
      await formationAgentList().catch(() => {}); // 刷新名册缓存，供节点固化权限快照
      const wf = workflowManager.create({ mode: body.mode, sessionId: body.sessionId, objective: body.objective, config: body.config, requesterId: body.requesterId });
      log({ at: new Date().toISOString(), action: 'workflow-created', workflowId: wf.workflowId, mode: wf.mode });
      return sendJson(res, 200, { ok: true, workflow: wf });
    }
    if (req.method === 'GET' && pathname === '/api/formation/workflows/get') {
      const id = String(q.get('id') ?? '').trim();
      if (!id) return sendJson(res, 400, { error: '工作流 id 必填', field: 'id' });
      await workflowManager.tick(id).catch(() => {});
      const wf = workflowManager.get(id);
      if (!wf) return sendJson(res, 404, { error: `工作流不存在：${id}`, field: 'id' });
      return sendJson(res, 200, { ok: true, workflow: wf });
    }
    if (req.method === 'POST' && pathname === '/api/formation/workflows/confirm') {
      const body = await readBody(req);
      await formationAgentList().catch(() => {}); // 刷新名册缓存，供执行节点固化权限快照
      const wf = workflowManager.confirm(String(body.id ?? body.workflowId ?? '').trim(), { approved: typeof body.approved === 'boolean' ? body.approved : undefined, by: 'local-operator', note: body.note ?? null, executionSteps: body.executionSteps, expectedVersion: body.expectedVersion });
      log({ at: new Date().toISOString(), action: 'workflow-confirmed', workflowId: wf.workflowId, approved: Boolean(body.approved) });
      return sendJson(res, 200, { ok: true, workflow: wf });
    }
    if (req.method === 'POST' && pathname === '/api/formation/workflows/decide') {
      const body = await readBody(req);
      const r = workflowManager.decide(String(body.id ?? body.workflowId ?? '').trim(), { action: body.action, by: 'local-operator', expectedVersion: body.expectedVersion });
      log({ at: new Date().toISOString(), action: 'workflow-decided', workflowId: r.workflow.workflowId, decision: body.action });
      return sendJson(res, 200, { ok: true, ...r });
    }
    if (req.method === 'POST' && pathname === '/api/formation/machine-check') {
      const body = await readBody(req);
      let checkWorkspace = workspaceRoot;
      let checkCwd = body.cwd || workspaceRoot;
      let acceptance = null;
      if (body.isolate === true) {
        const sourceRoot = String(body.sourceRoot || workspaceRoot);
        const snap = createAcceptanceSnapshot({ sourceRoot, acceptanceRoot: join(sessionsRoot, '.formation', 'acceptance'), runId: body.runId });
        checkWorkspace = snap.workspaceRoot;
        checkCwd = body.cwd ? resolve(snap.workspaceRoot, String(body.cwd)) : snap.workspaceRoot;
        acceptance = { runId: snap.runId, snapshotRoot: snap.snapshotRoot, workspaceRoot: snap.workspaceRoot, manifestPath: snap.manifestPath, sourceRoot: snap.manifest.sourceRoot, fileCount: snap.manifest.fileCount, totalBytes: snap.manifest.totalBytes, note: snap.manifest.note };
        log({ at: new Date().toISOString(), action: 'machine-check-isolated', runId: snap.runId, sourceRoot: snap.manifest.sourceRoot, fileCount: snap.manifest.fileCount, totalBytes: snap.manifest.totalBytes });
      }
      const checkRes = await runMachineChecks(body.checks ?? [], { cwd: checkCwd, workspaceRoot: checkWorkspace, timeoutMs: body.timeoutMs, lockedFiles: body.lockedFiles });
      log({ at: new Date().toISOString(), action: 'machine-check', count: Array.isArray(body.checks) ? body.checks.length : 0, ok: checkRes.ok, commands: (body.checks ?? []).map((c) => (typeof c === 'string' ? c : c?.command)).slice(0, 10), ...(acceptance ? { isolatedRunId: acceptance.runId } : {}) });
      return sendJson(res, 200, { ok: true, check: checkRes, ...(acceptance ? { acceptance } : {}) });
    }
    // ---- V2 阶段 6：表现统计 / 智能选成员 / 编队对比 / 整体验收报告 --------------
    if (req.method === 'GET' && pathname === '/api/formation/performance') {
      const perf = computePerformance(taskEngine.list({ limit: 200 }));
      return sendJson(res, 200, { ok: true, performance: perf });
    }
    if (req.method === 'POST' && pathname === '/api/formation/select-members') {
      const body = await readBody(req);
      const allowed = Array.isArray(body.candidates) ? body.candidates.map(String) : null;
      const { agents: allAgents } = await formationAgentList();
      const candidates = (allAgents ?? []).filter((a) => (allowed ? allowed.includes(a.memberId ?? a.id) : true));
      const pickRes = suggestMembers({ capabilities: body.capabilities, keywords: body.keywords, roleId: body.roleId, limit: body.limit }, candidates, computePerformance(taskEngine.list({ limit: 200 })));
      return sendJson(res, 200, { ok: true, ...pickRes });
    }
    if (req.method === 'POST' && pathname === '/api/formation/teams/compare') {
      const body = await readBody(req);
      const a = body.teamA ?? (body.teamAId ? teamManager.get(String(body.teamAId).toLowerCase()) : null);
      const b = body.teamB ?? (body.teamBId ? teamManager.get(String(body.teamBId).toLowerCase()) : null);
      if (!a || !b) return sendJson(res, 400, { ok: false, error: '需要 teamA/teamB 或 teamAId/teamBId', code: 'BAD_COMPARE_INPUT' });
      const result = compareTeams(a, b, computePerformance(taskEngine.list({ limit: 200 })));
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'GET' && pathname === '/api/formation/acceptance-report') {
      await workflowManager.tick().catch(() => {});
      const report = buildAcceptanceReport({ workflows: workflowManager.list({ limit: 200 }), tasks: taskEngine.list({ limit: 200 }), teams: teamManager.list() });
      const reportPath = join(sessionsRoot, '.formation', 'acceptance-report.md');
      let reportSaved = false; let saveError = null;
      try { const { mkdirSync: _mk, writeFileSync: _wf } = await import('node:fs'); _mk(join(sessionsRoot, '.formation'), { recursive: true }); _wf(reportPath, report, 'utf8'); reportSaved = true; } catch (e) {
        saveError = e?.message ?? String(e);
        log({ at: new Date().toISOString(), action: 'acceptance-report-save-failed', error: saveError });
      }
      return sendJson(res, 200, { ok: true, report, reportPath: reportSaved ? reportPath : null, reportSaved, ...(saveError ? { saveError } : {}) });
    }

    // ---- V2.3 动态协作（Agent 自主求助与动态编队）功能开关默认关闭，关闭时只返回真实关闭状态、不写任何动态数据 ----
    if (req.method === 'GET' && pathname === '/api/formation/dynamic/overview') {
      const cfg = readV23Config();
      if (!cfg.enabled) {
        return sendJson(res, 200, { ok: true, enabled: false, configPath: v23ConfigPath, reason: 'V2.3 动态协作功能开关未开启（config/v23.json enabled=false）', snapshot: null });
      }
      const col = getDynamicCollab();
      await col.tick().catch(() => {});
      return sendJson(res, 200, {
        ok: true, enabled: true, configPath: v23ConfigPath,
        ...col.snapshot({
          limit: Math.max(1, Math.min(200, Number(q.get('limit')) || 50)),
          parentTaskId: q.get('parentTaskId') || null,
          requestId: q.get('requestId') || null,
          subtaskId: q.get('subtaskId') || null,
        }),
      });
    }
    if (req.method === 'GET' && pathname === '/api/formation/dynamic/settings') {
      const cfg = readV23Config();
      return sendJson(res, 200, { ok: true, enabled: cfg.enabled, configPath: cfg.configPath, invitationPolicy: cfg.invitationPolicy, policy: cfg.policy, invitationTtlMs: cfg.invitationTtlMs, subtaskTimeoutMs: cfg.subtaskTimeoutMs, maxAutoRequestsPerTask: cfg.maxAutoRequestsPerTask });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/settings') {
      const body = await readBody(req);
      const raw = readV23Raw();
      const patch = sanitizeV23Settings(body);
      const next = {
        ...raw,
        enabled: raw.enabled === true, // 开关只由配置文件控制，不在设置接口里被顺手打开
        invitationPolicy: { ...(raw.invitationPolicy ?? {}), ...(patch.invitationPolicy ?? {}) },
        policy: { ...(raw.policy ?? {}), ...(patch.policy ?? {}) },
        ...(patch.invitationTtlMs !== undefined ? { invitationTtlMs: patch.invitationTtlMs } : {}),
        ...(patch.subtaskTimeoutMs !== undefined ? { subtaskTimeoutMs: patch.subtaskTimeoutMs } : {}),
        ...(patch.maxAutoRequestsPerTask !== undefined ? { maxAutoRequestsPerTask: patch.maxAutoRequestsPerTask } : {}),
      };
      try {
        mkdirSync(dirname(v23ConfigPath), { recursive: true });
        writeFileSync(v23ConfigPath, JSON.stringify(next, null, 2), 'utf8');
      } catch (e) {
        const err = new Error(`保存 V2.3 设置失败：${e?.message ?? e}`);
        err.status = 500; err.code = 'SETTINGS_WRITE_FAILED';
        throw err;
      }
      log({ at: new Date().toISOString(), action: 'v23-settings-saved', configPath: v23ConfigPath });
      const cfg = readV23Config();
      return sendJson(res, 200, { ok: true, enabled: cfg.enabled, configPath: cfg.configPath, invitationPolicy: cfg.invitationPolicy, policy: cfg.policy, invitationTtlMs: cfg.invitationTtlMs, subtaskTimeoutMs: cfg.subtaskTimeoutMs, maxAutoRequestsPerTask: cfg.maxAutoRequestsPerTask });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/request-help') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      const result = await col.requestHelp(body, { by: body.by ?? body.requesterId });
      try { hub.broadcast('formation.dynamic', { type: 'request', requestId: result?.request?.requestId ?? null }); } catch { /* ignore */ }
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/respond-invitation') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      const invitationId = String(body.invitationId ?? '').trim();
      if (!invitationId) return sendJson(res, 400, { ok: false, error: 'invitationId 必填', code: 'MISSING_INVITATION_ID' });
      const result = await col.respondInvitation(invitationId, body.response, { by: body.by, reason: body.reason, now: body.now });
      try { hub.broadcast('formation.dynamic', { type: 'invitation-responded', invitationId }); } catch { /* ignore */ }
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/dispatch-subtask') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      const result = col.dispatchSubtask(body);
      try { hub.broadcast('formation.dynamic', { type: 'subtask', subtaskId: result?.subtask?.subtaskId ?? null }); } catch { /* ignore */ }
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/sync-subtask') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      if (!body.subtaskId) return sendJson(res, 400, { ok: false, error: 'subtaskId 必填', code: 'MISSING_SUBTASK_ID' });
      const subtask = col.syncSubtask(String(body.subtaskId));
      try { hub.broadcast('formation.dynamic', { type: 'subtask-synced', subtaskId: subtask.subtaskId, parentTaskId: subtask.parentTaskId, status: subtask.status, attemptId: subtask.engineAttemptId ?? null }); } catch { /* ignore */ }
      return sendJson(res, 200, { ok: true, subtask });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/verify-subtask') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      if (!body.subtaskId) return sendJson(res, 400, { ok: false, error: 'subtaskId 必填', code: 'MISSING_SUBTASK_ID' });
      const result = col.verifySubtask(String(body.subtaskId), { accepted: body.accepted === true, by: body.by ? String(body.by) : 'local-operator', reason: body.reason ?? null, evidence: body.evidence ?? null });
      try { hub.broadcast('formation.dynamic', { type: 'subtask-verified', subtaskId: result.subtaskId, parentTaskId: result.parentTaskId, status: result.status, accepted: result.verification?.accepted === true }); } catch { /* ignore */ }
      return sendJson(res, 200, { ok: true, subtask: result });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/rework-subtask') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      if (!body.subtaskId) return sendJson(res, 400, { ok: false, error: 'subtaskId 必填', code: 'MISSING_SUBTASK_ID' });
      const result = col.reworkSubtask(String(body.subtaskId), { by: body.by ? String(body.by) : 'local-operator', reason: body.reason ?? null, objective: body.objective ?? null, expectedOutput: body.expectedOutput ?? null, idempotencyKey: body.idempotencyKey ?? null });
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/pause') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      if (!body.requestId) return sendJson(res, 400, { ok: false, error: 'requestId 必填', code: 'MISSING_REQUEST_ID' });
      return sendJson(res, 200, { ok: true, ...col.pause(String(body.requestId), { by: body.by ? String(body.by) : 'local-operator', note: body.note ?? null }) });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/resume') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      if (!body.requestId) return sendJson(res, 400, { ok: false, error: 'requestId 必填', code: 'MISSING_REQUEST_ID' });
      return sendJson(res, 200, { ok: true, ...(await col.resume(String(body.requestId), { by: body.by ? String(body.by) : 'local-operator' })) });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/complete') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      if (!body.requestId) return sendJson(res, 400, { ok: false, error: 'requestId 必填', code: 'MISSING_REQUEST_ID' });
      return sendJson(res, 200, { ok: true, ...(await col.complete(String(body.requestId), { by: body.by ? String(body.by) : 'local-operator', reason: body.reason ?? null })) });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/cancel') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      if (!body.requestId) return sendJson(res, 400, { ok: false, error: 'requestId 必填', code: 'MISSING_REQUEST_ID' });
      return sendJson(res, 200, { ok: true, ...(await col.cancel(String(body.requestId), { by: body.by ? String(body.by) : 'local-operator', reason: body.reason ?? null, inFlight: body.inFlight === 'wait' ? 'wait' : 'cancel' })) });
    }
    if (req.method === 'POST' && pathname === '/api/formation/dynamic/fail') {
      const body = await readBody(req);
      const col = getDynamicCollab();
      if (!body.requestId) return sendJson(res, 400, { ok: false, error: 'requestId 必填', code: 'MISSING_REQUEST_ID' });
      return sendJson(res, 200, { ok: true, ...(await col.fail(String(body.requestId), { by: body.by ? String(body.by) : 'local-operator', reason: body.reason ?? null })) });
    }
    if (req.method === 'GET' && pathname === '/api/formation/dynamic/audit') {
      getDynamicCollab(); // 关闭时返回 403 FEATURE_DISABLED
      const auditFile = join(dynamicDir, 'audit.jsonl');
      const limit = Math.max(1, Math.min(300, Number(q.get('limit')) || 100));
      const lines = readFileTailLines(auditFile, limit);
      const events = [];
      for (const line of lines) { try { events.push(JSON.parse(line)); } catch { /* 跳过损坏行 */ } }
      return sendJson(res, 200, { ok: true, auditPath: auditFile, events });
    }

    // ---- 方案 / 团队预设 -------------------------------------------------
    if (req.method === 'GET' && pathname === '/api/presets') {
      return sendJson(res, 200, {
        teams: presets.listTeams(),
        plans: presets.listPlans(),
        roles: ROLES,
        // 前端「选产品」下拉的可选项：只列真实注册进来的成员，并附带只读工牌 name/card
        products: controller.drivers.map((d) => {
          const card = controller.agentDirectory?.get(d.id) ?? null;
          return { id: d.id, kind: d.kind, name: card?.name ?? driverLabel(d.id, d), card };
        }),
        presetsPath: presets.path,
        // 就绪门槛的人工确认记录：{ 方案 id: { 门槛 id: { by, at } } }
        gateConfirms: presets.gateConfirms(),
      });
    }

    // ---- 就绪门槛的人工确认 -----------------------------------------------
    if (req.method === 'POST' && pathname === '/api/gates/confirm') {
      const body = await readBody(req);
      const confirm = presets.confirmGate(String(body.planId ?? ''), String(body.gateId ?? ''), body.by);
      log({ at: new Date().toISOString(), action: 'gate-confirmed', planId: String(body.planId), gateId: String(body.gateId), by: confirm.by });
      try { hub.broadcast('presets.changed', { reason: 'gate-confirmed' }); } catch { /* 通知失败不影响结果 */ }
      return sendJson(res, 200, { ok: true, confirm });
    }
    if (req.method === 'DELETE' && pathname === '/api/gates/confirm') {
      presets.unconfirmGate(String(q.get('planId') ?? ''), String(q.get('gateId') ?? ''));
      try { hub.broadcast('presets.changed', { reason: 'gate-unconfirmed' }); } catch { /* 同上 */ }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/teams') {
      return sendJson(res, 200, { teams: presets.listTeams() });
    }
    if (req.method === 'POST' && pathname === '/api/teams') {
      const body = await readBody(req);
      const team = presets.upsertTeam(body);
      log({ at: new Date().toISOString(), action: 'team-saved', teamId: team.id });
      return sendJson(res, 200, { ok: true, team });
    }
    if (req.method === 'DELETE' && pathname === '/api/teams') {
      const gone = presets.deleteTeam(q.get('id'));
      if (!gone) return sendJson(res, 404, { error: `团队不存在：${q.get('id')}` });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/plans') {
      return sendJson(res, 200, { plans: presets.listPlans() });
    }
    if (req.method === 'POST' && pathname === '/api/plans') {
      const body = await readBody(req);
      const plan = presets.upsertPlan(body);
      log({ at: new Date().toISOString(), action: 'plan-saved', planId: plan.id });
      return sendJson(res, 200, { ok: true, plan });
    }
    if (req.method === 'DELETE' && pathname === '/api/plans') {
      const gone = presets.deletePlan(q.get('id'));
      if (!gone) return sendJson(res, 404, { error: `方案不存在：${q.get('id')}` });
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/api/plans/clone') {
      const body = await readBody(req);
      const plan = presets.clonePlan(String(body.srcId ?? ''), String(body.id ?? ''), body.name);
      return sendJson(res, 200, { ok: true, plan });
    }

    /** 展开预览：让人在派单前看清「这份方案会下发成什么」，不建会话、不派单。 */
    if (req.method === 'GET' && pathname === '/api/plan-preview') {
      const plan = presets.getPlan(q.get('id'));
      if (!plan) return sendJson(res, 404, { error: `方案不存在：${q.get('id')}` });
      const team = plan.teamId ? presets.getTeam(plan.teamId) : null;
      // 没有模板任务时也要能预览：用户点预览就是想看「会注入什么」，
      // 这时候报错等于把唯一想看的东西藏起来。用一条示例任务兜底并显式标注。
      const sample = !plan.tasks?.length;
      const seed = sample
        ? { tasks: [{ title: '（示例任务）', brief: '（这里换成你派单时填的指令）' }] }
        : {};
      const out = expandPlan(plan, team, seed, { driverKindOf });
      // 就绪门槛：探活类看成员当前能不能连上，人工确认类看有没有人确认过
      const probes = Object.fromEntries((await controller.probeDrivers()).map((p) => [p.id, p]));
      const gates = evaluateGates(plan, { health: probes, confirms: presets.gateConfirms() });
      return sendJson(res, 200, { planId: plan.id, teamId: team?.id ?? null, sample, gates, ...out });
    }

    if (req.method === 'GET' && pathname === '/api/conversations') {
      const driverId = String(q.get('driver') ?? '').trim();
      if (!driverId) return sendJson(res, 400, { error: 'driver 必填（例如 workbuddy-ui）', field: 'driver' });
      const driver = controller.drivers.find((d) => d.id === driverId);
      if (!driver) return sendJson(res, 404, { error: `没有这个成员：${driverId}`, field: 'driver' });
      if (typeof driver.listConversations !== 'function') {
        return sendJson(res, 400, { error: `${driverId} 不支持读取会话列表`, field: 'driver' });
      }
      try {
        const live = await driver.listConversations();
        if (!live?.ok) return sendJson(res, 200, { ok: false, error: live?.error ?? '读取会话列表失败' });
        const snapshot = controller.listConversations(live.accountKey);
        const registered = new Map(snapshot.conversations.map((c) => [c.conversationId, c]));
        const conversations = (live.conversations ?? []).map((c) => {
          const row = registered.get(c.conversationId);
          return {
            ...c,
            accountKey: live.accountKey,
            accountEpoch: snapshot.epoch,
            status: row?.status ?? 'active',
            registered: Boolean(row),
          };
        });
        return sendJson(res, 200, {
          ok: true,
          driverId,
          accountKey: live.accountKey,
          accountName: live.accountName ?? null,
          epoch: snapshot.epoch,
          // 驱动可以说明「为什么只列出这几条」（例如千问只能读当前对话）
          ...(live.note ? { note: live.note } : {}),
          conversations,
        });
      } catch (error) {
        return sendJson(res, 502, { ok: false, error: error?.message ?? String(error) });
      }
    }

    if (req.method === 'POST' && pathname === '/api/conversations/switch') {
      const body = await readBody(req);
      const accountKey = String(body.accountKey ?? '').trim();
      if (!accountKey) return sendJson(res, 400, { error: 'accountKey 必填', field: 'accountKey' });
      try {
        const result = controller.switchAccount(accountKey, body.reason);
        try { hub.broadcast('conversations.changed', { accountKey: result.accountKey, epoch: result.epoch }); } catch { /* 通知失败不影响切号 */ }
        return sendJson(res, 200, { ok: true, ...result });
      } catch (error) {
        return sendJson(res, 400, { error: error?.message ?? String(error), field: error?.field ?? 'accountKey' });
      }
    }

    if (req.method === 'POST' && pathname === '/api/dispatch') {
      let body = await readBody(req);
      // 选了方案就先展开成任务契约，再走原有派单链路。
      // 展开在这里做而不是塞进 workbench.dispatch：派单核心一行不改，减少与待合并修复的冲突面。
      if (body && typeof body === 'object' && body.planId) {
        const plan = presets.getPlan(String(body.planId));
        if (!plan) return sendJson(res, 404, { error: `方案不存在：${body.planId}`, field: 'planId' });
        const teamId = body.teamId ?? plan.teamId;
        const team = teamId ? presets.getTeam(String(teamId)) : null;
        if (teamId && !team) return sendJson(res, 404, { error: `团队不存在：${teamId}`, field: 'teamId' });
        try {
          body = { ...expandPlan(plan, team, body, { driverKindOf }), sessionLabel: body.sessionLabel };
        } catch (error) {
          if (error instanceof PresetError) return sendJson(res, 400, { error: error.message, field: error.field });
          throw error;
        }
        log({ at: new Date().toISOString(), action: 'dispatch-plan', planId: plan.id, teamId: team?.id ?? null });
      }
      // 派单前强制探活一轮：health 缓存为空时路由按「未探活可用」只降权 0.75，
      // cost 最低的未校准成员仍会胜出（2026-12-06 实测 dsh 跑一半报选择器未校准）。
      // 这里先探活，让不合格成员落到「探活失败」硬约束上被真淘汰。
      await controller.probeDrivers();
      const hooks = activityHooks();
      const r = dispatch({ controller, sessionsRoot, lock, jobs, hub, log, agentTasks }, body, {
        ...hooks,
        onSettled: (sessionId, opts) => { autoReview.onSettled(sessionId, opts, { tracker: hooks.tracker }); },
      });
      return sendJson(res, r.status, r.payload);
    }

    if (req.method === 'GET' && pathname === '/api/sessions') {
      const sessions = listSessions(sessionsRoot).map((s) => ({
        ...s,
        // 文件推不出的「现在是否在跑」由执行登记补上；登记只在本次面板进程内有效
        job: jobs.get(s.id) ? { phase: jobs.get(s.id).phase, pendingApprovals: jobs.get(s.id).pendingApprovals } : null,
      }));
      return sendJson(res, 200, { sessions });
    }

    if (req.method === 'GET' && pathname === '/api/approvals') {
      return sendJson(res, 200, { pending: listPendingApprovals(sessionsRoot) });
    }

    if (req.method === 'GET' && pathname === '/api/drivers') {
      const probes = await controller.probeDrivers();
      return sendJson(res, 200, { drivers: probes });
    }
    if (req.method === 'GET' && pathname === '/api/agent-cards') {
      return sendJson(res, 200, {
        cards: typeof controller.describeAgents === 'function' ? controller.describeAgents() : [],
        lock: lock.snapshot(),
        diagnostics: controller.agentDirectory?.diagnostics?.() ?? null,
      });
    }
    if (req.method === 'GET' && pathname === '/api/plugins') {
      const registry = controller.registry?.describe?.() ?? null;
      return sendJson(res, 200, {
        slots: registry?.slots ?? [],
        registry,
        cards: controller.agentDirectory?.diagnostics?.() ?? null,
      });
    }

    // ---- 手动熔断 / 解除 ---------------------------------------------------
    if (req.method === 'POST' && pathname === '/api/drivers/circuit') {
      const body = await readBody(req);
      const driverId = String(body.driverId ?? '');
      if (!controller.drivers.some((d) => d.id === driverId)) {
        return sendJson(res, 400, { error: `没有这个成员：${driverId || '(空)'}`, field: 'driverId' });
      }
      const action = body.action === 'trip' || body.action === 'reset' ? body.action : null;
      // 动作写错时不能默认成熔断：一个拼写错误不该把成员挡掉
      if (!action) return sendJson(res, 400, { error: 'action 只能是 trip（熔断）或 reset（解除）', field: 'action' });
      let circuit;
      if (action === 'reset') {
        controller.circuit.reset(driverId);
        circuit = controller.circuit.describe(driverId);
      } else {
        circuit = controller.circuit.trip(driverId, body.reason, body.cooldownMs);
      }
      log({
        at: new Date().toISOString(), action: action === 'reset' ? 'circuit-reset' : 'circuit-trip',
        driverId, by: String(body.by ?? '').slice(0, 80) || null, reason: body.reason ?? null,
      });
      try { hub.broadcast('drivers.changed', { driverId, action, circuit }); } catch { /* 通知失败不影响操作结果 */ }
      return sendJson(res, 200, { ok: true, action, driverId, circuit });
    }

    if (req.method === 'GET' && pathname === '/api/session') {
      const dir = resolveSessionDir(sessionsRoot, q.get('id'));
      const meta = readJsonSafe(join(dir, 'meta.json')) ?? {};
      const store = new ApprovalStore(dir);
      const approvals = store.list();
      const tasks = readJsonSafe(join(dir, 'tasks.json')) ?? [];
      return sendJson(res, 200, {
        ...summarizeSession(dir),
        meta,
        tasks,
        // 依赖边由 tasks.json 现算，不另存文件：老会话没有 dependsOn 就是空数组
        dependencies: tasks.flatMap((t) => (Array.isArray(t.dependsOn) ? t.dependsOn : [])
          .map((from) => ({ from, to: t.taskId }))),
        results: readJsonSafe(join(dir, 'results.json')) ?? [],
        approvals,
        pending: approvals.filter((a) => a.status === APPROVAL_STATUS.PENDING),
        ledger: readLedgerTail(dir, Number(q.get('tail') ?? 80)),
        summary: readTextSafe(join(dir, 'summary.md')),
        plan: readTextSafe(join(dir, 'plan.md')),
        activity: readActivity(dir),
        autoReview: readJsonSafe(join(dir, 'auto-review.json')),
      });
    }

    // ---- 任务动态：留言 ------------------------------------------------------
    if (req.method === 'POST' && pathname === '/api/session/notes') {
      const body = await readBody(req);
      const text = String(body.text ?? '').trim();
      if (!text) return sendJson(res, 400, { error: '留言内容不能为空', field: 'text' });
      if (text.length > 2000) return sendJson(res, 400, { error: '留言最多 2000 字', field: 'text' });
      const dir = resolveSessionDir(sessionsRoot, body.sessionId);
      const taskId = typeof body.taskId === 'string' ? body.taskId.slice(0, 80) : null;
      if (taskId) {
        const tasks = readJsonSafe(join(dir, 'tasks.json')) ?? [];
        if (!tasks.some((t) => t.taskId === taskId)) return sendJson(res, 404, { error: `会话里没有任务 ${taskId}`, field: 'taskId' });
      }
      const note = appendActivity(dir, {
        kind: 'note',
        taskId: taskId || null,
        // 署名只作提示：本机的调用方共用一个面板，面板分不出是谁写的
        actor: String(body.by ?? '').trim().slice(0, 40) || '未署名',
        summary: text,
      });
      log({ at: new Date().toISOString(), action: 'session-note', sessionId: body.sessionId, taskId: note.taskId, by: note.actor });
      try { hub.broadcast('session.updated', { sessionId: body.sessionId }); } catch { /* 通知失败不影响结果 */ }
      return sendJson(res, 200, { ok: true, note });
    }

    if (req.method === 'GET' && pathname === '/api/route') {
      const dir = resolveSessionDir(sessionsRoot, q.get('id'));
      const taskId = q.get('taskId');
      const tasks = readJsonSafe(join(dir, 'tasks.json')) ?? [];
      const raw = tasks.find((t) => t.taskId === taskId);
      if (!raw) return sendJson(res, 404, { error: `会话里没有任务 ${taskId}` });
      const task = normalizeTask(raw, { workspaceRoot: dir, strictAbsolute: true });
      const decision = controller.previewRoute(task);
      return sendJson(res, 200, {
        taskId,
        picked: decision.picked
          ? {
              driverId: decision.picked.driver.id,
              score: decision.picked.score,
              fit: decision.picked.fit,
              availability: decision.picked.availability,
              cost: decision.picked.cost,
              healthOk: decision.picked.health?.ok ?? null,
              healthDetail: decision.picked.health?.detail ?? null,
            }
          : null,
        ranked: decision.ranked,
        rejected: decision.rejected,
      });
    }

    if (req.method === 'POST' && pathname === '/api/decide') {
      const body = await readBody(req);
      const dir = resolveSessionDir(sessionsRoot, body.sessionId);
      const taskIds = Array.isArray(body.taskIds) ? body.taskIds.filter((t) => typeof t === 'string') : [];
      const decision = body.decision === 'reject' ? 'reject' : 'approve';
      if (!taskIds.length) return sendJson(res, 400, { error: '需要至少一个 taskId' });

      // 只批准、不续跑：给「我不想现在跑，先把决定记下来」留个出口
      if (body.resume === false) {
        const store = new ApprovalStore(dir);
        const tasks = readJsonSafe(join(dir, 'tasks.json')) ?? [];
        const applied = [];
        for (const taskId of taskIds) {
          const task = tasks.find((t) => t.taskId === taskId);
          applied.push(store.decide(taskId, {
            decision,
            note: body.note ?? null,
            decidedBy: body.decidedBy ?? 'panel',
            task,
          }));
        }
        log({ at: new Date().toISOString(), action: 'decide-only', dir, taskIds, decision });
        for (const taskId of taskIds) {
          appendActivity(dir, {
            kind: 'decision', taskId, decision,
            actor: String(body.decidedBy ?? 'panel').slice(0, 40),
            summary: typeof body.note === 'string' && body.note ? body.note.slice(0, 500) : '',
          });
        }
        return sendJson(res, 200, { ok: true, resumed: false, applied });
      }

      // 同一会话同一时刻只允许一次续跑。以前后来的请求会排队，调用方超时后重试，
      // 就会在第一轮结束后再跑一轮；现在直接 409，进度让调用方用 /api/job 查。
      // 检查与登记之间没有 await，两个同时到达的请求不会都通过。
      if (resuming.has(dir)) {
        return sendJson(res, 409, {
          error: '这个会话已有一次续跑在执行，等它结束再提交；进度用 GET /api/job 查询',
          code: 'resume-in-progress',
          sessionId: body.sessionId,
        });
      }
      resuming.add(dir);
      const resumeSessionId = dir.split(/[\\/]/).pop();
      try {
        // 续跑也登记为一次执行，/api/job 才看得到「批准之后又在跑」
        jobs.start({ sessionId: resumeSessionId, dir, taskCount: taskIds.length, taskIds, gui: null, driverId: null });
        // 任务写了「由哪个位置做」或显式指定成员时，续跑沿用派单时的对应关系，批准后重跑不换人
        const sessionTasks = readJsonSafe(join(dir, 'tasks.json')) ?? [];
        const hasPreference = sessionTasks.some((t) => t?.role || t?.preferredDriverId);
        const resumeHooks = activityHooks();
        const result = await withLock(dir, () => controller.resume({
          sessionDir: dir,
          decisions: taskIds.map((taskId) => ({
            taskId,
            decision,
            decidedBy: body.decidedBy ?? 'panel',
            note: body.note ?? null,
          })),
          hooks: resumeHooks,
          ...(hasPreference ? { driverId: rolePreferenceOfTask } : {}),
        }));
        // 决定落定之后再记：续跑抛错时有没有生效说不清，不能先记成「已批准」
        for (const taskId of taskIds) {
          appendActivity(dir, {
            kind: 'decision', taskId, decision,
            actor: String(body.decidedBy ?? 'panel').slice(0, 40),
            summary: typeof body.note === 'string' && body.note ? body.note.slice(0, 500) : '',
          });
        }
        log({ at: new Date().toISOString(), action: 'decide+resume', dir, taskIds, decision });

        const pendingApprovals = result.pendingApprovals?.length ?? 0;
        jobs.finish(resumeSessionId, { ok: result.ok, pendingApprovals });
        // 续跑后全部通过的，同样走「自动派审查单」。不等待：它的重试可能要一分钟
        autoReview.onSettled(resumeSessionId, { ok: result.ok, pendingApprovals }, { tracker: resumeHooks.tracker });
        return sendJson(res, 200, {
          ok: result.ok,
          resumed: true,
          session: { id: result.session.id, dir: result.session.dir },
          results: (result.results ?? []).map((r) => ({
            taskId: r.task.taskId,
            title: r.task.title,
            status: r.status,
            accepted: r.accepted,
            reason: r.reason,
            driverId: r.driverId ?? null,
            routing: r.routing ?? null,
          })),
          pendingApprovals,
          summaryPath: result.summaryPath,
        });
      } catch (error) {
        try { jobs.abort(resumeSessionId, { error: error?.message ?? String(error) }); }
        catch (e) { log({ at: new Date().toISOString(), action: 'resume-abort-failed', error: e?.message ?? String(e) }); }
        throw error;
      } finally {
        resuming.delete(dir);
      }
    }

    return sendJson(res, 404, { error: `未知接口 ${req.method} ${pathname}` });
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const blocked = checkRequestSource(req);
        if (blocked) return sendJson(res, blocked.status, blocked.payload);
      }
      if (req.method === 'GET' && url.pathname === '/api') {
        return sendJson(res, 200, {
          ok: true,
          note: '写请求只接受 application/json；带 Origin 的请求，Origin 必须是本机面板地址',
          routes: API_ROUTES,
        });
      }
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      return await serveStatic(req, res, url);
    } catch (error) {
      const status = error.status ?? 500;
      if (status >= 500) log({ at: new Date().toISOString(), error: error.message, path: url.pathname });
      return sendJson(res, status, { error: error.message, code: error.code ?? null, field: error.field ?? null });
    }
  });

  async function serveStatic(req, res, url) {
    const name = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    // 静态文件同样做白名单：只允许 panel 目录下的已知文件
    if (!/^[\w.-]+$/.test(name)) {
      return sendJson(res, 400, { error: '非法路径' });
    }
    const file = join(HERE, name);
    const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }[extname(name)] ?? 'application/octet-stream';
    if (!file.startsWith(resolve(HERE)) || !existsSync(file) || !statSync(file).isFile()) {
      // 单文件分发时磁盘上没有 panel 目录，回退内嵌页（白名单校验已在上面做过）
      const emb = embeddedAsset(`panel/${name}`);
      if (emb == null) return sendJson(res, 404, { error: `未找到 ${name}` });
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      return res.end(emb);
    }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    createReadStream(file).pipe(res);
  }

  // P1-2：动态协作周期推进（在途成员健康轮询/超时/过期）。仅在动态协作已初始化后运行；
  // unref 不阻塞进程退出，close() 时清理。
  const dynamicTickMs = Number.isFinite(Number(opts.dynamicTickIntervalMs)) ? Number(opts.dynamicTickIntervalMs) : 15000;
  let dynamicTickTimer = null;
  if (dynamicTickMs > 0) {
    dynamicTickTimer = setInterval(() => {
      if (!dynamicCollab) return;
      try { dynamicCollab.tick().catch(() => {}); } catch { /* ignore */ }
    }, Math.max(1000, dynamicTickMs));
    if (typeof dynamicTickTimer.unref === 'function') dynamicTickTimer.unref();
  }

  return {
    server,
    sessionsRoot,
    /** S1 工作台组件暴露给测试/冒烟：锁快照、SSE 连接数、后台任务登记。 */
    workbench: { hub, lock, jobs, presets, agentTasks },
    /** @param {number} [port] 0 表示随机端口（测试用） */
    listen(port = 7788, host = '127.0.0.1') {
      return new Promise((ok, fail) => {
        server.once('error', fail);
        server.listen(port, host, () => {
          server.removeListener('error', fail);
          const { port: actual } = server.address();
          ok({ port: actual, url: `http://${host}:${actual}` });
        });
      });
    },
    close() {
      return new Promise((ok) => {
        try { if (dynamicTickTimer) clearInterval(dynamicTickTimer); } catch { /* ignore */ }
        try { feishuApprovals?.close(); } catch { /* ignore */ }
        try { taskEngine?.close(); } catch { /* ignore */ }
        try { batchTaskEngine?.close(); } catch { /* ignore */ }
        hub.close();
        lock.releaseProcess();
        server.close(() => ok());
      });
    },
  };
}

function readTextSafe(path) {
  if (!existsSync(path)) return '';
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}
