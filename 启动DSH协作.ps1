# DeepSeek Harness 协作模式启动器（开调试端口 9224）
#
# 用法：先自己退出 DSH（托盘也退掉），再双击本快捷方式。
#
# 安全约束：绝不结束 DSH 进程。DSH 是插件宿主，杀它会打断正在跑的任务，
# 所以「已在运行」时只提示、不动手。
#
# 沿用 启动DSH.ps1 的既有教训：启动前清一遍 dsh-auth-* 启动票据。
# 2026-11-29 事故：71 条票据堆满，启动报 Web authentication failed。
# 清理出任何问题都不拦着启动。

$ErrorActionPreference = 'Continue'
$exe    = if ($env:DSH_EXE) { $env:DSH_EXE } else { '<PATH_TO_DSH_EXE>' }
$port   = 9224
$py     = if ($env:PYTHON_EXE) { $env:PYTHON_EXE } else { 'python' }
$clean  = Join-Path $env:USERPROFILE '.dsh\tools\clean-dsh-auth-cookies.py'
$log    = Join-Path $PSScriptRoot 'dsh-launch.log'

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

function Get-DshProcs { return @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) }

Write-Host ''
Write-Host '  ==========================================' -ForegroundColor DarkGray
Write-Host '   DSH - 协作模式（开调试端口 9224）' -ForegroundColor Cyan
Write-Host '  ==========================================' -ForegroundColor DarkGray
Write-Host ''

if (-not (Test-Path -LiteralPath $exe)) {
  Write-Host "  [错误] 找不到 DSH：$exe" -ForegroundColor Red
  Write-Log 'exe not found'
  Start-Sleep -Seconds 25
  exit 1
}

# 1) 端口已通
if (Test-Port) {
  Write-Host "  [就绪] 端口 $port 已在监听，DSH 可被工作台派单。" -ForegroundColor Green
  Write-Log 'already live'
  Start-Sleep -Seconds 8
  exit 0
}

# 2) 还在跑 —— 只提示，绝不动手
$procs = Get-DshProcs
if ($procs.Count -gt 0) {
  Write-Host '  [不能启动] DSH 还在运行，但没有开调试端口。' -ForegroundColor Yellow
  Write-Host ''
  Write-Host '  本脚本不会替你关掉 DSH —— 那会打断插件里正在跑的任务。' -ForegroundColor Gray
  Write-Host ''
  Write-Host '  请你手动操作：' -ForegroundColor Cyan
  Write-Host '    1. 关闭 DSH 窗口，并在右下角托盘图标上右键退出' -ForegroundColor Gray
  Write-Host '    2. 确认托盘里已经没有 DSH 图标' -ForegroundColor Gray
  Write-Host '    3. 再双击本快捷方式' -ForegroundColor Gray
  Write-Host ''
  Write-Host "  （当前检测到 $($procs.Count) 个 DSH 进程）" -ForegroundColor DarkGray
  Write-Log "still running, refused to kill (procs=$($procs.Count))"
  Start-Sleep -Seconds 30
  exit 0
}

# 3) 清启动票据（失败不拦启动）
if ((Test-Path -LiteralPath $py) -and (Test-Path -LiteralPath $clean)) {
  Write-Host '  正在清理启动票据...' -ForegroundColor Gray
  try {
    $o = "$env:TEMP\dsh-collab-clean.out"
    $e = "$env:TEMP\dsh-collab-clean.err"
    $p = Start-Process -FilePath $py -ArgumentList @($clean) -NoNewWindow -PassThru `
          -RedirectStandardOutput $o -RedirectStandardError $e
    if ($p.WaitForExit(15000)) {
      $out = ((Get-Content $o -Raw -ErrorAction SilentlyContinue) + (Get-Content $e -Raw -ErrorAction SilentlyContinue))
      Write-Log "clean: $($out.Trim())"
    } else { $p.Kill(); Write-Log 'clean timeout 15s, skipped' }
  } catch { Write-Log "clean failed: $($_.Exception.Message)" }
} else {
  Write-Log 'python or clean script missing, skipped'
}

# 4) 带端口启动（WMI 创建，脱离本脚本进程树）
Write-Host "  正在启动（端口 $port）..." -ForegroundColor Gray
$cmdline = '"{0}" --remote-debugging-port={1}' -f $exe, $port
$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine      = $cmdline
  CurrentDirectory = (Split-Path -Parent $exe)
}
if ($res.ReturnValue -ne 0) {
  Write-Host "  [错误] 启动失败，WMI 返回码 $($res.ReturnValue)" -ForegroundColor Red
  Write-Log "wmi create failed rc=$($res.ReturnValue)"
  Start-Sleep -Seconds 25
  exit 1
}
Write-Log "launch (detached) port=$port pid=$($res.ProcessId)"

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
  } catch { Write-Host "  [成功] 端口 $port 已监听" -ForegroundColor Green }
  Write-Host ''
  Write-Host '  下一步需要校准选择器（只做一次）：' -ForegroundColor Cyan
  Write-Host '    cd C:\Users\<user>\.dsh\agent-collab' -ForegroundColor Gray
  Write-Host '    node scripts/probe-ui.mjs --port 9224 --shot probe-dsh.png' -ForegroundColor Gray
  Write-Host '  未校准前 dsh 成员探活为 false，路由会自动跳过，不会误派。' -ForegroundColor DarkGray
  Write-Log "port live after ~$($i * 2)s"
  Start-Sleep -Seconds 15
  exit 0
}

$now = Get-DshProcs
if ($now.Count -gt 0) {
  Write-Host '  [不支持] DSH 已启动，但等了 40 秒端口没开。' -ForegroundColor Yellow
  Write-Host '         可能该版本不透传调试参数，或被单实例锁吃掉。' -ForegroundColor Gray
  Write-Host "         日志：$log" -ForegroundColor DarkGray
  Write-Log 'launched but port never came up'
} else {
  Write-Host '  [失败] DSH 进程没起来。' -ForegroundColor Red
  Write-Log 'process did not start'
}
Start-Sleep -Seconds 30
exit 1