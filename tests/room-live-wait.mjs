#!/usr/bin/env node
/**
 * 子进程探针：验证等待 job 时进程不会因事件循环空掉而退出。
 *
 * 必须独立进程跑：主测试进程有其他活跃句柄，unref 的定时器不会让它退出，
 * 只有进程里只剩这一个 sleep 时才会暴露「unsettled top-level await」。
 *
 * 用法：node tests/room-live-wait.mjs
 * 退出码 0 = 正常等到 done；非 0 = 进程提前退出或超时。
 */
import { WorkbenchHttpClient } from '../src/room/workbenchClient.mjs';

let jobCalls = 0;
const fakeFetch = async (url) => {
  const path = String(url).replace(/^https?:\/\/[^/]+/, '');
  const json = (data) => ({
    status: 200,
    headers: new Map(),
    text: async () => JSON.stringify(data),
    json: async () => data,
  });
  if (path === '/api/dispatch') return json({ sessionId: 'S1', taskCount: 1 });
  if (path.startsWith('/api/job')) {
    jobCalls += 1;
    // 前两次 running，第三次 done：确保真的进入过 sleep 等待
    return json({ phase: jobCalls < 3 ? 'running' : 'done', pendingApprovals: 0, error: null });
  }
  if (path.startsWith('/api/session')) {
    return json({ results: [{ taskId: 'task-1', accepted: true, reason: 'ok', driverId: 'doubao' }] });
  }
  return { status: 200, headers: new Map(), text: async () => '{"action":"speak","content":"等到了。"}', json: async () => null };
};

// 关键：不注入 sleepImpl，用真实默认 sleep；jobPollMs 设 5ms 让测试快
const client = new WorkbenchHttpClient({ fetchImpl: fakeFetch, jobPollMs: 5 });

const startedAt = Date.now();
const out = await client.runTurn({ tasks: [{ title: 't', brief: 'b' }] });
const elapsed = Date.now() - startedAt;

console.log(`OK runTurn 完成：session=${out.sessionId} jobCalls=${jobCalls} elapsed=${elapsed}ms`);
if (jobCalls < 3) {
  console.error(`FAIL job 轮询次数不足：${jobCalls}（应 >=3，说明没真正等待）`);
  process.exit(2);
}
if (elapsed > 2000) {
  console.error(`FAIL 耗时过长：${elapsed}ms（应 <2000ms）`);
  process.exit(3);
}
process.exit(0);
