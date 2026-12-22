# WorkBuddy 协作模式启动器
# 目标：确保 WorkBuddy 带 --remote-debugging-port=9223 运行，让 agent-collab 能派单。
# 与 wb-restart-with-cdp.cmd 的区别：那个每次都先杀；这个先检测，能不动就不动。

$ErrorActionPreference = 'Continue'
$root = 'C:\Users\<user>\AppData\Local\Programs\WorkBuddy'
$port = 9223
$log  = 'C:\Users\<user>\.dsh\agent-collab\wb-launch.log'

# 5.12.3 起顶层 WorkBuddy.exe 只是启动壳，不会把 --remote-debugging-port 转发给应用；
# 真正的 Electron 主程序在 versions\<版本>\WorkBuddy-app.exe。必须直接启动它。
function Resolve-WbExe {
  $verDir = Join-Path $root 'versions'
  if (Test-Path -LiteralPath $verDir) {
    $cand = Get-ChildItem -LiteralPath $verDir -Directory -ErrorAction SilentlyContinue |
      Sort-Object { try { [version]$_.Name } catch { [version]'0.0.0' } } -Descending |
      ForEach-Object { Join-Path $_.FullName 'WorkBuddy-app.exe' } |
      Where-Object { Test-Path -LiteralPath $_ } |
      Select-Object -First 1
    if ($cand) { return $cand }
  }
  $legacy = Join-Path $root 'WorkBuddy.exe'
  if (Test-Path -LiteralPath $legacy) { return $legacy }
  return $null
}
$exe = Resolve-WbExe

function Write-Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $msg
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

function Test-Port {
  try {
    $null = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/json/version" -TimeoutSec 3
    return $true
  } catch { return $false }
}

function Get-WbProcesses {
  # 5.12.3 起主进程名是 WorkBuddy-app，旧版是 WorkBuddy。
  # 两个都认：只认旧名会把「正在运行」误判成「没在跑」，从而跳过下面的重启确认。
  return @(Get-Process -Name 'WorkBuddy-app', 'WorkBuddy' -ErrorAction SilentlyContinue)
}

Write-Host ''
Write-Host '  ==========================================' -ForegroundColor DarkGray
Write-Host '   WorkBuddy - 协作模式（开调试端口）' -ForegroundColor Cyan
Write-Host '  ==========================================' -ForegroundColor DarkGray
Write-Host ''

if (-not $exe) {
  Write-Host '  [错误] 找不到 WorkBuddy 主程序' -ForegroundColor Red
  Write-Host "         找过：$root\versions\*\WorkBuddy-app.exe 和 $root\WorkBuddy.exe" -ForegroundColor DarkGray
  Write-Log 'exe not found'
  Start-Sleep -Seconds 25
  exit 1
}
Write-Host "  主程序：$exe" -ForegroundColor DarkGray

# 1) 端口已经在，什么都不做
if (Test-Port) {
  Write-Host "  [就绪] 端口 $port 已在监听，无需重启，直接可用。" -ForegroundColor Green
  Write-Log 'already live'
  Start-Sleep -Seconds 6
  exit 0
}

# 2) 正在运行但没端口 —— 需要用户点头才重启
$procs = Get-WbProcesses
if ($procs.Count -gt 0) {
  Write-Host '  WorkBuddy 正在运行，但没有开调试端口。' -ForegroundColor Yellow
  Write-Host '  要开端口必须重启一次（工作区保留，重开还在侧边栏）。' -ForegroundColor Gray
  Write-Host ''
  $answer = Read-Host '  现在重启？输入 y 回车确认，直接回车取消'
  if ($answer -notmatch '^[yY]') {
    Write-Host ''
    Write-Host '  已取消，WorkBuddy 保持原样。' -ForegroundColor Gray
    Write-Log 'cancelled by user'
    Start-Sleep -Seconds 5
    exit 0
  }

  Write-Host ''
  Write-Host '  正在关闭 WorkBuddy ...' -ForegroundColor Gray
  Write-Log 'killing'
  foreach ($p in $procs) {
    & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null
  }

  $waited = 0
  while ((Get-WbProcesses).Count -gt 0 -and $waited -lt 20) {
    Start-Sleep -Milliseconds 500
    $waited++
    foreach ($p in (Get-WbProcesses)) { & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null }
  }
  Write-Log "processes cleared (~$([math]::Round($waited * 0.5, 1))s)"
}

# 3) 带端口启动并自检
# 用 WMI 创建而非 Start-Process：父进程为 WmiPrvSE，脱离调用方进程树。
# 否则由「豆包内的 shell」启动时，WorkBuddy 是豆包的后代，用户退出豆包会被一起带走
# （2026-12-05 实测踩过：WorkBuddy 与面板同时消失）。用户从资源管理器双击则本就无此问题。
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
for ($i = 1; $i -le 15; $i++) {
  Start-Sleep -Seconds 2
  if (Test-Port) { $ok = $true; break }
}

Write-Host ''
if ($ok) {
  Write-Host "  [成功] 端口 $port 已监听，协作成员 workbuddy-ui 可用。" -ForegroundColor Green
  Write-Log "port live after ~$($i * 2)s"
  Start-Sleep -Seconds 6
  exit 0
} else {
  Write-Host '  [失败] 等了 30 秒端口没起来。' -ForegroundColor Red
  Write-Host '         可能被单实例锁吃掉了，或该版本已不支持调试端口。' -ForegroundColor DarkGray
  Write-Host "         日志：$log" -ForegroundColor DarkGray
  Write-Log 'port never came up'
  Start-Sleep -Seconds 25
  exit 1
}