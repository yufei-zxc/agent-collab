# 豆包桌面端 协作模式启动器（开调试端口 9222）
#
# 用法：先自己退出豆包（托盘也退掉），再双击本快捷方式。
#
# 安全约束：本脚本绝不结束豆包进程。豆包是 AI 会话的宿主，
# 杀它等于把正在进行的对话掐断，所以「已在运行」时只提示、不动手。
#
# 已核实的结构（2026-12-05）：
#   Application\Doubao.exe      = 外层启动壳（1.66MB），参数可能不透传
#   Application\app\Doubao.exe  = 真实主程序（5.19MB），当前实际在跑的就是它
# 豆包是 Chromium/CEF 客户端，不是 Electron（app\ 下无 app.asar）。
#
# 【已实测通过 2026-12-05 23:43】用户退净后双击本启动器，约 2 秒端口即通，
# /json/version 返回 Chrome/147.0.7727.149，主进程命令行确认带
# --remote-debugging-port=9222。结论：豆包透传该参数，9222 路线可用。
# （此前「CEF 可能不透传」只是推测，已被实测推翻，保留失败分支仅作兜底。）

$ErrorActionPreference = 'Continue'
$base = 'C:\Users\<user>\AppData\Local\Doubao\Application'
$port = 9222
$log  = 'C:\Users\<user>\.dsh\agent-collab\doubao-launch.log'

function Write-Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'MM-dd HH:mm:ss'), $msg
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

function Test-Port {
  try {
    $null = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 3
    return $true
  } catch { return $false }
}

function Get-DoubaoProcs {
  return @(Get-Process -Name 'Doubao' -ErrorAction SilentlyContinue)
}

function Resolve-DoubaoExe {
  $real = Join-Path $base 'app\Doubao.exe'
  if (Test-Path -LiteralPath $real) { return $real }
  $shell = Join-Path $base 'Doubao.exe'
  if (Test-Path -LiteralPath $shell) { return $shell }
  return $null
}

# 每次先清屏：窗口被复用时不至于把上次的旧文字和新文字叠在一起
Clear-Host
Write-Host ''
Write-Host '  ==========================================' -ForegroundColor DarkGray
Write-Host '   豆包 - 协作模式（开调试端口 9222）' -ForegroundColor Cyan
Write-Host '  ==========================================' -ForegroundColor DarkGray
Write-Host ''

$exe = Resolve-DoubaoExe
if (-not $exe) {
  Write-Host '  [错误] 找不到豆包主程序' -ForegroundColor Red
  Write-Host "         找过：$base\app\Doubao.exe 和 $base\Doubao.exe" -ForegroundColor DarkGray
  Write-Log 'exe not found'
  Start-Sleep -Seconds 30
  exit 1
}
Write-Host "  主程序：$exe" -ForegroundColor DarkGray
Write-Host ''

# 1) 端口已经通了 —— 什么都不用做
if (Test-Port) {
  Write-Host "  [就绪] 端口 $port 已在监听，豆包已可被工作台派单。" -ForegroundColor Green
  Write-Host '         无需重启，本窗口 3 秒后关闭。' -ForegroundColor Gray
  Write-Log 'already live'
  Start-Sleep -Seconds 3
  exit 0
}

# 2) 豆包还在跑 —— 只提示，绝不动手
$procs = Get-DoubaoProcs
if ($procs.Count -gt 0) {
  Write-Host '  [不能启动] 豆包还在运行，但没有开调试端口。' -ForegroundColor Yellow
  Write-Host ''
  Write-Host '  本脚本不会替你关掉豆包 —— 那会掐断正在进行的 AI 对话。' -ForegroundColor Gray
  Write-Host ''
  Write-Host '  请你手动操作：' -ForegroundColor Cyan
  Write-Host '    1. 在豆包窗口右上角关闭，并在右下角托盘图标上右键退出' -ForegroundColor Gray
  Write-Host '    2. 确认托盘里已经没有豆包图标' -ForegroundColor Gray
  Write-Host '    3. 再双击本快捷方式' -ForegroundColor Gray
  Write-Host ''
  Write-Host "  （当前检测到 $($procs.Count) 个豆包进程）" -ForegroundColor DarkGray
  Write-Log "still running, refused to kill (procs=$($procs.Count))"
  Start-Sleep -Seconds 30
  exit 0
}

# 3) 已退干净 —— 带参数启动真实主程序
Write-Host "  正在启动（端口 $port）..." -ForegroundColor Gray
Start-Process -FilePath $exe -ArgumentList "--remote-debugging-port=$port" -WorkingDirectory (Split-Path -Parent $exe)
Write-Log "launch port=$port exe=$exe"

$ok = $false
for ($i = 1; $i -le 20; $i++) {
  Start-Sleep -Seconds 2
  if (Test-Port) { $ok = $true; break }
}

Write-Host ''
if ($ok) {
  try {
    $v = (Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 5).Content | ConvertFrom-Json
    Write-Host "  [成功] 端口 $port 已监听：$($v.Browser)" -ForegroundColor Green
  } catch {
    Write-Host "  [成功] 端口 $port 已监听" -ForegroundColor Green
  }
  Write-Host ''
  Write-Host '  结论：豆包认这个参数。工作台成员 doubao 现在可用。' -ForegroundColor Cyan
  Write-Host '  下一步：双击桌面「启动工作台」即可派单。' -ForegroundColor Gray
  Write-Log "port live after ~$($i * 2)s"
  Start-Sleep -Seconds 5
  exit 0
}

# 4) 起来了但端口没通 —— 这就是「CEF 不透传」的实测结论
$now = Get-DoubaoProcs
if ($now.Count -gt 0) {
  Write-Host '  [不支持] 豆包已启动，但等了 40 秒端口没开。' -ForegroundColor Yellow
  Write-Host ''
  Write-Host '  实测结论：这个版本的豆包不透传 --remote-debugging-port。' -ForegroundColor Cyan
  Write-Host '  它是 CEF 客户端，不是 Electron，这条路走不通。' -ForegroundColor Gray
  Write-Host ''
  Write-Host '  不用反复试。豆包已正常启动，照常使用即可；' -ForegroundColor Gray
  Write-Host '  工作台派单继续走 WorkBuddy（桌面「启动 WorkBuddy」）。' -ForegroundColor Gray
  Write-Log 'launched but port never came up -> switch not honored'
} else {
  Write-Host '  [失败] 豆包进程没起来。' -ForegroundColor Red
  Write-Host "         可能被单实例锁或更新程序拦了。日志：$log" -ForegroundColor DarkGray
  Write-Log 'process did not start'
}
Start-Sleep -Seconds 35
exit 1