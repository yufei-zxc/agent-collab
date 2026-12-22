#!/usr/bin/env node
/**
 * 产物预览与 diff（M3）：git 基线、非 git 明确降级、截断、Markdown 转义。
 *
 * 只测会真出错的地方：
 *  - diff 是否真的按 git HEAD 取，改动行是否在；
 *  - 非 git / 没填改动目录 / 没改动记录，是否明确说原因而不是抛 500；
 *  - 页面里的 Markdown 渲染是否先转义（XSS 不能弹）；
 *  - 超大 diff 是否截断。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTaskDiff } from '../src/panel/workbench.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-diff-'));

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', windowsHide: true });
}
function makeSession(name, task, activity = []) {
  const dir = join(TMP, name);
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  writeFileSync(join(dir, 'tasks.json'), JSON.stringify([task], null, 2));
  writeFileSync(join(dir, 'activity.jsonl'), activity.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return dir;
}

console.log('\n[1] git 仓库：相对 HEAD 的统一 diff');
{
  const repo = join(TMP, 'repo');
  mkdirSync(repo);
  git(repo, ['init']);
  writeFileSync(join(repo, 'app.js'), 'const a = 1;\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  writeFileSync(join(repo, 'app.js'), 'const a = 2;\nconst b = 3;\n', 'utf8');

  const dir = makeSession('s1', {
    taskId: 't1', title: '改 app.js', brief: 'x',
    outputPath: join(TMP, 's1', 'artifacts', 't1.md'),
    workspace: repo, allowedPaths: ['app.js'],
  }, [{ at: new Date().toISOString(), kind: 'change', taskId: 't1', files: [{ path: 'app.js', status: 'modified', added: 2, deleted: 1 }] }]);

  const r = await readTaskDiff(dir, 't1');
  ok('返回 200', r.status === 200);
  ok('基线写明 git HEAD', r.payload.base === 'git HEAD');
  ok('有一个文件的 diff', r.payload.files.length === 1, JSON.stringify(r.payload));
  const diff = r.payload.files[0]?.diff ?? '';
  ok('路径正确', r.payload.files[0]?.path === 'app.js');
  ok('包含新增行', diff.includes('+const b = 3;'));
  ok('包含被替换的旧行', diff.includes('-const a = 1;'));
}

console.log('\n[2] 明确降级：非 git / 没改动目录 / 没记录');
{
  const plain = join(TMP, 'plain');
  mkdirSync(plain);
  writeFileSync(join(plain, 'a.txt'), 'x', 'utf8');
  const dir2 = makeSession('s2', {
    taskId: 't1', title: 'a', brief: 'x',
    outputPath: join(TMP, 's2', 'artifacts', 't1.md'),
    workspace: plain,
  }, [{ at: new Date().toISOString(), kind: 'change', taskId: 't1', files: [{ path: 'a.txt' }] }]);
  const r2 = await readTaskDiff(dir2, 't1');
  ok('非 git 返回 200 + 原因', r2.status === 200 && r2.payload.reason === 'not-a-git-repo', JSON.stringify(r2.payload));

  const dir3 = makeSession('s3', {
    taskId: 't1', title: 'a', brief: 'x',
    outputPath: join(TMP, 's3', 'artifacts', 't1.md'),
  }, []);
  const r3 = await readTaskDiff(dir3, 't1');
  ok('没改动目录：no-workspace', r3.payload.reason === 'no-workspace');

  const dir4 = makeSession('s4', {
    taskId: 't1', title: 'a', brief: 'x',
    outputPath: join(TMP, 's4', 'artifacts', 't1.md'),
    workspace: join(TMP, 'repo'),
  }, []);
  const r4 = await readTaskDiff(dir4, 't1');
  ok('没改动记录：no-changes', r4.payload.reason === 'no-changes');

  const r5 = await readTaskDiff(dir4, 'nope');
  ok('任务不存在：404', r5.status === 404);
}

console.log('\n[3] 超大 diff 截断');
{
  const repo = join(TMP, 'big');
  mkdirSync(repo);
  git(repo, ['init']);
  writeFileSync(join(repo, 'big.txt'), 'old\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  const lines = Array.from({ length: 20000 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
  writeFileSync(join(repo, 'big.txt'), lines + '\n', 'utf8');
  const dir = makeSession('s5', {
    taskId: 't1', title: 'big', brief: 'x',
    outputPath: join(TMP, 's5', 'artifacts', 't1.md'),
    workspace: repo,
  }, [{ at: new Date().toISOString(), kind: 'change', taskId: 't1', files: [{ path: 'big.txt' }] }]);
  const r = await readTaskDiff(dir, 't1');
  ok('标记截断', r.payload.truncated === true, JSON.stringify({ len: r.payload.files?.[0]?.diff?.length, truncated: r.payload.truncated }));
  ok('响应体积受控', (r.payload.files?.[0]?.diff?.length ?? 0) <= 200 * 1024 + 16);
}

console.log('\n[4] 页面渲染函数：先转义，禁原始 HTML');
{
  const html = readFileSync(join(process.cwd(), 'src/panel/index.html'), 'utf8');
  const mdSrc = /function renderMarkdown\(src\) \{[\s\S]*?\n\}/.exec(html)?.[0];
  const diffSrc = /function renderDiff\(payload\) \{[\s\S]*?\n\}/.exec(html)?.[0];
  ok('能取到 renderMarkdown', Boolean(mdSrc));
  ok('能取到 renderDiff', Boolean(diffSrc));
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  // eslint-disable-next-line no-new-func
  const renderMarkdown = new Function('esc', `${mdSrc}; return renderMarkdown;`)(esc);
  // eslint-disable-next-line no-new-func
  const renderDiff = new Function('esc', `${diffSrc}; return renderDiff;`)(esc);

  const xss = renderMarkdown('<img src=x onerror=alert(1)>');
  ok('原始 HTML 被转义', !xss.includes('<img') && xss.includes('&lt;img'));
  const md = renderMarkdown('# 标题\n\n- 一\n- 二\n\n```\n<b>code</b>\n```\n\n[链接](https://example.com)\n**粗**');
  ok('标题渲染', md.includes('<h3>标题</h3>'));
  ok('列表渲染', md.includes('<li>一</li>'));
  ok('代码块内也转义', md.includes('&lt;b&gt;code&lt;/b&gt;'));
  ok('链接带 noopener', md.includes('rel="noopener noreferrer"'));

  const d = renderDiff({ base: 'git HEAD', files: [{ path: '<x>.js', diff: '@@ -1 +1 @@\n-old\n+<script>bad</script>' }] });
  ok('diff 文件名转义', d.includes('&lt;x&gt;.js') && !d.includes('<x>.js'));
  ok('diff 内容转义', d.includes('&lt;script&gt;bad&lt;/script&gt;'));
  ok('新增/删除着色类', d.includes('class="add"') && d.includes('class="del"'));
  const none = renderDiff({ reason: 'no-workspace', message: '没有基线' });
  ok('无基线时显示原因', none.includes('没有基线'));
}

console.log(`\n==================================================`);
if (fail) {
  console.log(`有失败：${fail} 项`);
  console.log(failures.map((f) => `  - ${f}`).join('\n'));
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
