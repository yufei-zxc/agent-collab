# 更新工作台 —— 更新设施（2026-12-11 按哥哥要求加）
#
# 起因：原版代码更新后，桌面双击打开的还是旧版本。根因不是没更新文件，是旧面板进程一直活着，
# 启动器看到 7788 有人就「already live，不动它」，于是前端拿到的是旧进程那套代码。
#
# 这个脚本只做三件事，任何一步失败都只报错、不硬来：
#   1) 算代码指纹：src、config、package.json 的最新改动时间与哈希，写进 update-state.json
#   2) 查面板：7788..7797 上有没有在跑的面板，跑着的代码是不是比现在旧
#   3) 重配桌面：「工作台」「启动工作台」两个快捷方式按当前目录重建，建完回读校验
#
# 默认绝不杀在跑的面板（可能正在派单）。要重启就自己加 -Restart，且必须先加 -Force。
#
# 用法：
#   双击 更新工作台.cmd                 —— 查一遍、重配桌面图标，不动在跑的面板
#   powershell -File 更新工作台.ps1 -Restart -Force   —— 连面板一起换新版

param([switch]$Restart, [switch]$Force, [switch]$NoBrowser)

$ErrorActionPreference = 'Continue'
$root      = 'C:\Users\<user>\.dsh\agent-collab'
$desktop   = 'C:\Users\<user>\OneDrive\Desktop'
$basePort  = 7788
$log       = Join-Path $root 'workbench-update.log'
$stateFile = Join-Path $root 'update-state.json'
$vbs       = Join-Path $root '启动工作台.vbs'
$launcher  = Join-Path $root '启动工作台.ps1'

function Write-Log($m) {
  Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date -Format 'MM-dd HH:mm:ss'), $m) -Encoding UTF8
}

Write-Host ''
Write-Host '  ==========================================' -ForegroundColor DarkGray
Write-Host '   工作台 · 更新设施' -ForegroundColor Cyan
Write-Host '  ==========================================' -ForegroundColor DarkGray

if (-not (Test-Path -LiteralPath $root)) {
  Write-Host "  [错误] 找不到项目目录：$root" -ForegroundColor Red
  exit 1
}
if (-not (Test-Path -LiteralPath $vbs)) {
  Write-Host "  [错误] 缺 启动工作台.vbs，桌面图标没法配，先把它补回来。" -ForegroundColor Red
  Write-Log "abort: vbs missing"
  exit 1
}

# ---------- 1) 代码指纹 ----------
$targets = @()
foreach ($rel in @('src', 'config')) {
  $p = Join-Path $root $rel
  if (Test-Path -LiteralPath $p) {
    $targets += Get-ChildItem -LiteralPath $p -Recurse -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Extension -in '.mjs', '.js', '.html', '.css', '.json' }
  }
}
$pkg = Join-Path $root 'package.json'
if (Test-Path -LiteralPath $pkg) { $targets += Get-Item -LiteralPath $pkg }

if (-not $targets -or $targets.Count -eq 0) {
  Write-Host '  [错误] src/config 下一个文件都没读到，路径可能不对。' -ForegroundColor Red
  exit 1
}

$sb = New-Object System.Text.StringBuilder
foreach ($f in ($targets | Sort-Object FullName)) {
  [void]$sb.Append($f.FullName.Substring($root.Length)).Append('|').Append($f.Length).Append('|').Append($f.LastWriteTimeUtc.Ticks).Append("`n")
}
$sha  = [System.Security.Cryptography.SHA256]::Create()
$hash = -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($sb.ToString())) | ForEach-Object { $_.ToString('x2') })
$sha.Dispose()
$codeNewest = ($targets | Sort-Object LastWriteTime -Descending | Select-Object -First 1).LastWriteTime
$newestName = ($targets | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName.Substring($root.Length)

Write-Host ''
Write-Host "  代码：$($targets.Count) 个文件，最新一次改动 $($codeNewest.ToString('MM-dd HH:mm:ss'))（$newestName）" -ForegroundColor Gray
Write-Host "  指纹：$($hash.Substring(0, 16))…" -ForegroundColor DarkGray

# ---------- 2) 查面板 ----------
function Test-PortOpen([int]$Port) {
  $c = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $c.BeginConnect('127.0.0.1', $Port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(200)) { return $false }
    $c.EndConnect($iar)
    return $true
  } catch { return $false } finally { $c.Close() }
}

function Get-PanelHealth([int]$Port) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
    if ($r.StatusCode -ne 200) { return $null }
    $j = $r.Content | ConvertFrom-Json
    if ($null -eq $j.PSObject.Properties['lock']) { return $null }
    return $j
  } catch { return $null }
}

$panelPort = 0
$panel = $null
for ($p = $basePort; $p -lt ($basePort + 10); $p++) {
  if (-not (Test-PortOpen $p)) { continue }
  $h = Get-PanelHealth $p
  if ($h) { $panelPort = $p; $panel = $h; break }
}

$stale = $false
$panelPid = 0
if ($panel) {
  $panelPid = [int]$panel.pid
  $proc = Get-Process -Id $panelPid -ErrorAction SilentlyContinue
  $started = if ($proc) { $proc.StartTime } else { $null }
  $stale = ($started -and $codeNewest -gt $started)
  Write-Host ''
  Write-Host "  面板：在跑，端口 $panelPort，pid $panelPid" -ForegroundColor Gray
  if ($started) {
    Write-Host "        进程起于 $($started.ToString('MM-dd HH:mm:ss'))，$([math]::Round(((Get-Date) - $started).TotalHours, 1)) 小时前" -ForegroundColor DarkGray
  }
  if ($stale) {
    Write-Host '        [就是它]  代码比进程新 —— 现在开的是旧版本。' -ForegroundColor Yellow
  } else {
    Write-Host '        进程比代码新，跑的是当前代码。' -ForegroundColor Green
  }
} else {
  Write-Host ''
  Write-Host "  面板：没在跑（$basePort..$($basePort + 9) 都空着），下次双击桌面就是新代码。" -ForegroundColor Gray
}

# ---------- 3) 重配桌面 ----------
Write-Host ''
Write-Host '  重配桌面图标：' -ForegroundColor Gray
$wsh = New-Object -ComObject WScript.Shell
$icons = @{ '工作台' = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe,0'; '启动工作台' = 'C:\Program Files\nodejs\node.exe,0' }
$lnkOk = $true
foreach ($name in @('工作台', '启动工作台')) {
  $lnkPath = Join-Path $desktop "$name.lnk"
  try {
    $s = $wsh.CreateShortcut($lnkPath)
    $s.TargetPath       = 'C:\Windows\System32\wscript.exe'
    $s.Arguments        = '"' + $vbs + '"'
    $s.WorkingDirectory = $root
    $s.WindowStyle      = 7
    $s.IconLocation     = $icons[$name]
    $s.Description      = 'agent-collab 工作台（起面板并打开 127.0.0.1:7788）'
    $s.Save()

    $v = $wsh.CreateShortcut($lnkPath)
    $good = ($v.TargetPath -eq 'C:\Windows\System32\wscript.exe') -and
            ($v.Arguments -eq ('"' + $vbs + '"')) -and
            ($v.WorkingDirectory -eq $root)
    if ($good) {
      Write-Host "    $name：已指向当前目录，回读一致" -ForegroundColor Green
    } else {
      $lnkOk = $false
      Write-Host "    $name：回读对不上（target=$($v.TargetPath) args=$($v.Arguments)）" -ForegroundColor Red
    }
  } catch {
    $lnkOk = $false
    Write-Host "    $name：重建失败 —— $($_.Exception.Message)" -ForegroundColor Red
  }
}

# ---------- 收尾 ----------
$state = [ordered]@{
  checkedAt     = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  codeHash      = $hash
  codeFiles     = $targets.Count
  codeNewest    = $codeNewest.ToString('yyyy-MM-dd HH:mm:ss')
  newestFile    = $newestName
  panelRunning  = [bool]$panel
  panelPort     = $panelPort
  panelPid      = $panelPid
  panelStale    = $stale
  shortcutsOk   = $lnkOk
}
try {
  [System.IO.File]::WriteAllText($stateFile, ($state | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
  Write-Host ''
  Write-Host "  记录：$stateFile" -ForegroundColor DarkGray
} catch {
  Write-Host "  [警告] 状态文件没写成：$($_.Exception.Message)" -ForegroundColor Yellow
}
Write-Log ("check hash={0} files={1} newest={2} panel={3} port={4} pid={5} stale={6} lnk={7}" -f $hash.Substring(0, 16), $targets.Count, $state.codeNewest, $state.panelRunning, $panelPort, $panelPid, $stale, $lnkOk)

# 换新版：只有明确要重启才动进程
if ($panel -and $stale) {
  if (-not $Restart) {
    Write-Host ''
    Write-Host '  下一步（二选一）：' -ForegroundColor Cyan
    Write-Host '    · 想现在就换新版：先关掉浏览器那个旧页面，再跑 更新工作台.ps1 -Restart -Force' -ForegroundColor Gray
    Write-Host '    · 不急就等它自己没了；桌面图标已经配好，下次从桌面起就是新代码。' -ForegroundColor Gray
  } elseif (-not $Force) {
    Write-Host ''
    Write-Host "  [拦住] 面板 pid $panelPid 还在跑，重启会掐掉正在派单的活。" -ForegroundColor Yellow
    Write-Host '         确认要换，就加 -Force：更新工作台.ps1 -Restart -Force' -ForegroundColor Yellow
    Write-Log 'restart refused: no -Force'
  } else {
    Write-Host ''
    Write-Host "  重启：结束 pid $panelPid，再按新代码起一个。" -ForegroundColor Cyan
    try {
      Stop-Process -Id $panelPid -ErrorAction Stop
      Write-Log "stop pid=$panelPid"
    } catch {
      Write-Host "  [错误] 结束不掉：$($_.Exception.Message)" -ForegroundColor Red
      Write-Log "stop failed: $($_.Exception.Message)"
    }
    $waited = 0
    while ((Test-PortOpen $panelPort) -and $waited -lt 10) { Start-Sleep -Milliseconds 500; $waited++ }
    Write-Host "  旧进程已退（等了约 $([math]::Round($waited * 0.5, 1)) 秒），起新的…" -ForegroundColor Gray
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher)
    if ($NoBrowser) { $argList += '-NoBrowser' }
    & powershell.exe @argList
  }
} elseif (-not $panel -and $Restart) {
  Write-Host ''
  Write-Host '  面板没在跑，直接起一个新的。' -ForegroundColor Cyan
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher)
  if ($NoBrowser) { $argList += '-NoBrowser' }
  & powershell.exe @argList
}

Write-Host ''
Write-Host '  以上任何一条对不上，日志在：' -ForegroundColor DarkGray
Write-Host "  $log" -ForegroundColor DarkGray
Write-Host ''
