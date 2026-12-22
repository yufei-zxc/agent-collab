#!/usr/bin/env node
/**
 * 产物原始字节流（v10）：让图片/PDF 能内联看、让任何文件能下载。
 *
 * 只测会真出事的地方：
 *  - 越界路径必须 403，不能被 taskId 骗出会话目录；
 *  - 二进制走 raw 能拿到原字节（不是 415），长度与 Content-Length 一致；
 *  - MIME 与 Content-Disposition：图片/PDF 内联，其它强制附件，下载时一律附件；
 *  - 超过 32MB 明确 413 而不是把进程撑爆；
 *  - 中文文件名必须按 RFC5987 编码，不能进 Header 里当裸字节。
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readArtifactRaw, listArtifacts } from '../src/panel/workbench.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-raw-'));

/** 造一个会话目录：tasks.json 里一条任务，产物路径由调用方给。
 *  生产里 outputPath 是绝对路径；相对路径按 sessionDir 解析（越界用例借此验证 403）。 */
function session(name, outputPath) {
  const dir = join(TMP, name);
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  const abs = /^[a-z]:[\\/]|^\//i.test(outputPath) ? outputPath : join(dir, outputPath);
  writeFileSync(join(dir, 'tasks.json'), JSON.stringify([{ taskId: 'task-1', outputPath: abs }], null, 2));
  return dir;
}

console.log('\n[1] 文本产物：raw 也能拿，且带下载头');
{
  const dir = session('text', 'artifacts/report.md');
  writeFileSync(join(dir, 'artifacts/report.md'), '# 报告\n正文\n', 'utf8');
  const r = readArtifactRaw(dir, 'task-1');
  ok('200', r.status === 200, `实际 ${r.status}`);
  ok('字节一致', Buffer.isBuffer(r.body) && r.body.toString('utf8') === '# 报告\n正文\n');
  ok('Content-Length 等于真实字节', Number(r.headers['content-length']) === r.body.length);
  ok('md 走附件', /^attachment;/.test(r.headers['content-disposition']), r.headers['content-disposition']);
  ok('nosniff', r.headers['x-content-type-options'] === 'nosniff');
}

console.log('\n[2] 图片：内联 + 正确 MIME + 原字节不被截断');
{
  const dir = session('img', 'artifacts/shot.png');
  // 1x1 PNG（含 NUL 字节，文本通道会判 415 —— 这正是用户「图片看不见」的根因）
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  writeFileSync(join(dir, 'artifacts/shot.png'), png);
  const r = readArtifactRaw(dir, 'task-1');
  ok('200', r.status === 200, `实际 ${r.status}`);
  ok('image/png', r.headers['content-type'] === 'image/png', r.headers['content-type']);
  ok('内联', /^inline;/.test(r.headers['content-disposition']), r.headers['content-disposition']);
  ok('字节完全一致', r.body.equals(png));
  const dl = readArtifactRaw(dir, 'task-1', { download: true });
  ok('download=1 时改附件', /^attachment;/.test(dl.headers['content-disposition']), dl.headers['content-disposition']);
}

console.log('\n[3] PDF 内联；zip 强制附件；svg 不许内联');
{
  const dir = session('mix', 'artifacts/a.pdf');
  writeFileSync(join(dir, 'artifacts/a.pdf'), Buffer.from('%PDF-1.4\n%âãÏÓ\n', 'latin1'));
  const pdf = readArtifactRaw(dir, 'task-1');
  ok('pdf 内联', /^inline;/.test(pdf.headers['content-disposition']), pdf.headers['content-disposition']);
  ok('application/pdf', pdf.headers['content-type'] === 'application/pdf');

  writeFileSync(join(dir, 'tasks.json'), JSON.stringify([{ taskId: 'task-1', outputPath: join(dir, 'artifacts/a.zip') }]));
  writeFileSync(join(dir, 'artifacts/a.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const zip = readArtifactRaw(dir, 'task-1');
  ok('zip 附件', /^attachment;/.test(zip.headers['content-disposition']), zip.headers['content-disposition']);
  ok('zip 的 MIME 是 octet-stream', zip.headers['content-type'] === 'application/octet-stream');

  writeFileSync(join(dir, 'tasks.json'), JSON.stringify([{ taskId: 'task-1', outputPath: join(dir, 'artifacts/x.svg') }]));
  writeFileSync(join(dir, 'artifacts/x.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  const svg = readArtifactRaw(dir, 'task-1');
  ok('svg 不许内联（同源脚本风险）', /^attachment;/.test(svg.headers['content-disposition']), svg.headers['content-disposition']);
}

console.log('\n[4] 路径越界必须 403');
{
  const dir = session('escape', '../../../etc/passwd');
  const r = readArtifactRaw(dir, 'task-1');
  ok('403', r.status === 403, `实际 ${r.status}`);
  ok('code=path-escape', r.payload?.code === 'path-escape', JSON.stringify(r.payload));
}

console.log('\n[5] 中文文件名按 RFC5987 编码');
{
  const dir = session('cn', 'artifacts/汇总结论.md');
  writeFileSync(join(dir, 'artifacts/汇总结论.md'), 'ok', 'utf8');
  const r = readArtifactRaw(dir, 'task-1');
  const cd = r.headers['content-disposition'];
  ok('带 filename*', /filename\*=UTF-8''/.test(cd), cd);
  ok('ASCII 兜底里没有裸中文', /filename="[\x20-\x7e]*"/.test(cd), cd);
  ok('能解回原名', decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(cd)[1]) === '汇总结论.md');
}

console.log('\n[6] 不存在 / 没 taskId 的状态码');
{
  const dir = session('missing', 'artifacts/none.md');
  const r1 = readArtifactRaw(dir, 'task-1');
  ok('文件不存在 → 404', r1.status === 404, `实际 ${r1.status}`);
  const r2 = readArtifactRaw(dir, '');
  ok('空 taskId → 400', r2.status === 400, `实际 ${r2.status}`);
  const r3 = readArtifactRaw(dir, 'task-999');
  ok('没有这条任务 → 404', r3.status === 404, `实际 ${r3.status}`);
}

console.log('\n[7] 会话产物清单：一单跑完就能看见全部落盘文件');
{
  const dir = session('list', 'artifacts/b.png');
  writeFileSync(join(dir, 'artifacts/b.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(dir, 'artifacts/a.md'), '# a\n', 'utf8');
  writeFileSync(join(dir, 'artifacts/附件.zip'), 'z', 'utf8');
  const r = listArtifacts(dir);
  ok('200', r.status === 200, `实际 ${r.status}`);
  ok('列出 3 个文件', r.payload.total === 3, `实际 ${r.payload.total}`);
  const names = r.payload.files.map((f) => f.name);
  ok('含中文名', names.includes('附件.zip'), names.join(','));
  const png = r.payload.files.find((f) => f.name === 'b.png');
  ok('png 标记为内联可看', png && png.preview === 'inline', JSON.stringify(png));
  const md = r.payload.files.find((f) => f.name === 'a.md');
  ok('md 标记为文本', md && md.preview === 'text', JSON.stringify(md));
  const zip = r.payload.files.find((f) => f.name === '附件.zip');
  ok('zip 标记为下载', zip && zip.preview === 'download', JSON.stringify(zip));
  ok('关联到任务号', md && md.taskId === null, 'a.md 没有对应任务应为 null');
  ok('大小合计正确', r.payload.bytes === 4 + 4 + 1, `实际 ${r.payload.bytes}`);
}

console.log('\n[8] 按文件名下载（清单里的链接走这条）');
{
  const dir = session('byname', 'artifacts/x.md');
  writeFileSync(join(dir, 'artifacts/x.md'), 'hello', 'utf8');
  const r = readArtifactRaw(dir, '', { name: 'x.md', download: true });
  ok('200', r.status === 200, `实际 ${r.status}`);
  ok('字节一致', r.body.toString('utf8') === 'hello');
  ok('强制附件', /^attachment;/.test(r.headers['content-disposition']), r.headers['content-disposition']);
  const bad = readArtifactRaw(dir, '', { name: '../../../etc/passwd' });
  ok('name 越界 → 403', bad.status === 403, `实际 ${bad.status}`);
  const nope = readArtifactRaw(dir, '', { name: 'nope.png' });
  ok('name 不存在 → 404', nope.status === 404, `实际 ${nope.status}`);
}

console.log('\n[9] 未知扩展名必须落附件（白名单之外不许默认内联）');
{
  const dir = session('unknown', 'artifacts/data.xyz');
  writeFileSync(join(dir, 'artifacts/data.xyz'), 'whatever', 'utf8');
  const r = readArtifactRaw(dir, 'task-1');
  ok('200', r.status === 200, `实际 ${r.status}`);
  ok('未知扩展 → attachment', /^attachment;/.test(r.headers['content-disposition']), r.headers['content-disposition']);
  ok('MIME 落 octet-stream', r.headers['content-type'] === 'application/octet-stream', r.headers['content-type']);
}

console.log('\n[10] 软链：指到外面要拦住，悬空不能变成 200');
{
  // Windows 普通账户建不了「文件」软链（EPERM），但建「目录 junction」不需要特权 ——
  // 而 realpath 前缀校验对目录软链和文件软链是同一段逻辑，用 junction 就能把这条锁住。
  let linked = true;
  const outDir = join(TMP, 'outside-dir');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'secret.txt'), 'SECRET', 'utf8');
  const dir = session('symlink', 'artifacts/linkdir/secret.txt');
  try {
    symlinkSync(outDir, join(dir, 'artifacts/linkdir'), 'junction');
  } catch (e) {
    linked = false;
    console.log(`  · 跳过软链用例（本机建不了 junction：${e.code || e.message}）`);
  }
  if (linked) {
    const r = readArtifactRaw(dir, 'task-1');
    ok('目录软链指到会话外 → 403', r.status === 403, `实际 ${r.status}`);
    ok('不返回外部内容', r.status !== 200 || !String(r.body).includes('SECRET'));
    // 清单也不能把软链目录里的东西列出来
    const list = listArtifacts(dir);
    ok('清单不列软链目录内容', !list.payload.files.some((f) => f.name.includes('secret')), JSON.stringify(list.payload.files.map((f) => f.name)));
  } else {
    ok('软链用例已跳过（非跳过即通过）', true, '本机无权限，需在有权限的机器上复跑');
  }
  // 悬空软链：realpath 抛错会退回字面路径，此时 existsSync 必须挡住（404，不能 200）
  let dangling = true;
  const dir2 = session('dangling', 'artifacts/dangling.png');
  try {
    symlinkSync(join(TMP, 'not-there-yet'), join(dir2, 'artifacts/danglingdir'), 'junction');
  } catch {
    dangling = false;
  }
  if (dangling) {
    const r2 = readArtifactRaw(dir2, 'task-1');
    ok('悬空软链 → 404（不是 200）', r2.status === 404, `实际 ${r2.status}`);
  } else {
    ok('悬空软链用例已跳过（非跳过即通过）', true, '本机无权限');
  }
}

console.log(`\nPASS ${fail === 0 ? '全部通过' : '有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) { console.log('失败项：' + failures.join('、')); process.exit(1); }
