# agent-collab 工作台启动器（优化版：极速端口枚举 / 直连无代理 / 独占 URL 文件防竞态 / GUI 锁保护）
#
# 用法：
#   启动工作台.ps1                                   —— 控制台直接启动并开页（面板已在跑不动它）
#   启动工作台.ps1 -Restart [-Force]                 —— 结束旧面板再起新进程（默认 GUI 忙碌时不强杀，-Force 强制）
#   启动工作台.ps1 -NoBrowser                        —— 看护器用：仅确保面板在线，不触碰 URL 文件、不跑探活
#   启动工作台.ps1 -WriteUrl [-UrlFile <path>]       —— VBS 隐藏宿主用：写完地址即刻退出，交由 VBS 可见开页

param(
  [switch]$Restart,
  [switch]$Force,
  [switch]$NoBrowser,
  [switch]$WriteUrl,
  [string]$UrlFile = ''
)

$ErrorActionPreference = 'Continue'
$root     = $PSScriptRoot
$basePort = 7788
$log      = Join-Path $root 'workbench-launch.log'
$sharedUrlFile = Join-Path $root 'workbench-url.txt'
$isHeadless = [bool]($WriteUrl -or $NoBrowser)

function Write-Log([string]$msg) {
  try {
    $line = "[{0}] {1}" -f (Get-Date -Format 'MM-dd HH:mm:ss'), $msg
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
  } catch { }
}

function Fail-Exit([int]$Code, [string]$UiMessage) {
  if (-not $isHeadless -and $UiMessage) {
    Write-Host "  $UiMessage" -ForegroundColor Red
    Start-Sleep -Seconds 10
  }
  exit $Code
}

function Write-TextNoBom([string]$Path, [string]$Text) {
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Write-TargetUrl([string]$Url) {
  $wrote = $false
  if ($UrlFile) {
    try {
      Write-TextNoBom -Path $UrlFile -Text $Url
      $wrote = $true
    } catch {
      Write-Log "url write failed (private): $($_.Exception.Message)"
    }
  }
  try {
    Write-TextNoBom -Path $sharedUrlFile -Text $Url
    if (-not $UrlFile) { $wrote = $true }
  } catch {
    Write-Log "url write failed (shared): $($_.Exception.Message)"
  }
  if ($wrote) { Write-Log "url written $Url" }
  return $wrote
}

function Read-HintPort {
  $pf = Join-Path $root 'sessions\.panel-port.json'
  if (-not (Test-Path -LiteralPath $pf)) { return 0 }
  try {
    $j = (Get-Content -LiteralPath $pf -Raw -Encoding UTF8) | ConvertFrom-Json
    $p = 0
    if ($j -and $j.port -and [int]::TryParse([string]$j.port, [ref]$p)) {
      if ($p -ge $basePort -and $p -lt ($basePort + 10)) { return $p }
    }
  } catch { }
  return 0
}

# 毫秒级获取本机 7788..7797 内实际在监听的端口（替代 10×200ms 顺序 TCP 超时盲扫）
function Get-ListeningPanelPorts {
  $active = New-Object System.Collections.Generic.HashSet[int]
  try {
    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    foreach ($ep in $listeners) {
      if ($ep.Port -ge $basePort -and $ep.Port -lt ($basePort + 10)) {
        [void]$active.Add([int]$ep.Port)
      }
    }
  } catch {
    # 极端环境回退：只检 hintPort 和 basePort
    $hp = Read-HintPort
    if ($hp -gt 0) { [void]$active.Add($hp) }
    [void]$active.Add($basePort)
  }
  $ordered = New-Object System.Collections.Generic.List[int]
  $hint = Read-HintPort
  if ($hint -gt 0 -and $active.Contains($hint)) { [void]$ordered.Add($hint) }
  if ($active.Contains($basePort) -and -not $ordered.Contains($basePort)) { [void]$ordered.Add($basePort) }
  foreach ($p in ($active | Sort-Object)) {
    if (-not $ordered.Contains($p)) { [void]$ordered.Add($p) }
  }
  return $ordered
}

# 直连 127.0.0.1（Proxy = $null 跳过 Windows 系统代理/WPAD 探测，避免偶发数秒卡顿）
function Invoke-LocalGetJson([string]$Uri, [int]$TimeoutMs = 1000) {
  $req = $null
  $resp = $null
  $reader = $null
  try {
    $req = [System.Net.HttpWebRequest]::Create($Uri)
    $req.Method = 'GET'
    $req.Proxy = $null
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.KeepAlive = $false
    $resp = $req.GetResponse()
    if ([int]$resp.StatusCode -ne 200) { return $null }
    $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
    $body = $reader.ReadToEnd()
    if (-not $body) { return $null }
    return ($body | ConvertFrom-Json)
  } catch {
    return $null
  } finally {
    if ($reader) { try { $reader.Dispose() } catch { } }
    if ($resp)   { try { $resp.Close() }   catch { } }
  }
}

function Get-PanelHealth([int]$Port, [int]$TimeoutMs = 900) {
  $j = Invoke-LocalGetJson -Uri "http://127.0.0.1:$Port/api/health" -TimeoutMs $TimeoutMs
  if (-not $j) { return $null }
  if ($null -eq $j.PSObject.Properties['lock']) { return $null }
  return $j
}

function Test-PanelAlive($Health) {
  if (-not $Health) { return $false }
  $pidProp = $Health.PSObject.Properties['pid']
  if ($null -eq $pidProp -or -not $pidProp.Value) { return $true }
  return [bool](Get-Process -Id ([int]$pidProp.Value) -ErrorAction SilentlyContinue)
}

function Find-PanelPort {
  param([switch]$Confirm, [switch]$Alive, [int]$ExpectedPid = 0)
  $ports = Get-ListeningPanelPorts
  foreach ($p in $ports) {
    $h = Get-PanelHealth -Port $p -TimeoutMs 900
    if (-not $h) { continue }
    if ($Alive -and -not (Test-PanelAlive $h)) { continue }
    if ($ExpectedPid -and $h.pid -and ([int]$h.pid -ne $ExpectedPid)) {
      Write-Log "poll pid mismatch port=$p got=$($h.pid) want=$ExpectedPid"
    }
    if (-not $Confirm) { return $p }
    if (Test-PanelAlive $h) { return $p }
    # 若 PID 刚退出，短等 150ms 复核一次避免咬住将死进程
    Start-Sleep -Milliseconds 150
    $h2 = Get-PanelHealth -Port $p -TimeoutMs 600
    if ($h2 -and (Test-PanelAlive $h2)) { return $p }
  }
  return $null
}

function Resolve-Node {
  $stable = 'C:\Program Files\nodejs\node.exe'
  if (Test-Path -LiteralPath $stable) { return $stable }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Stop-PanelForRestart {
  $stopped = 0
  $deferredPort = 0
  $ports = Get-ListeningPanelPorts
  foreach ($p in $ports) {
    $h = Get-PanelHealth -Port $p -TimeoutMs 900
    if (-not $h) { continue }
    $procId = 0
    if ($h.PSObject.Properties['pid'] -and $h.pid) { [void][int]::TryParse([string]$h.pid, [ref]$procId) }
    if ($procId -le 0) { continue }

    # 保护正在执行桌面任务的面板：非 -Force 时绝不中途强杀
    if (-not $Force -and $h.lock -and $h.lock.busy -eq $true) {
      $drv = if ($h.lock.PSObject.Properties['driverId']) { [string]$h.lock.driverId } else { 'unknown' }
      Write-Log "restart deferred: gui lock busy port=$p pid=$procId driver=$drv"
      if (-not $isHeadless) {
        Write-Host "  [保护] 面板正在执行桌面任务（$drv），跳过强杀直接打开页面。" -ForegroundColor Yellow
      }
      $deferredPort = $p
      continue
    }

    $cmd = ''
    try { $cmd = [string](Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue).CommandLine } catch { }
    if ($cmd -notmatch 'cli\.mjs' -or $cmd -notmatch 'panel') {
      Write-Log "restart skip non-panel port=$p pid=$procId"
      continue
    }
    try {
      Stop-Process -Id $procId -Force -ErrorAction Stop
      $stopped++
      Write-Log "restart stop pid=$procId port=$p"
      if (-not $isHeadless) { Write-Host "  已结束旧面板（端口 $p，pid $procId）" -ForegroundColor Gray }
    } catch {
      Write-Log "restart stop failed pid=$procId err=$($_.Exception.Message)"
    }
    # 100ms 步进等进程与监听彻底退出（通常 100–200ms 完成）
    for ($w = 0; $w -lt 40; $w++) {
      $stillProc = Get-Process -Id $procId -ErrorAction SilentlyContinue
      $stillPort = (@(Get-ListeningPanelPorts) -contains $p)
      if (-not $stillProc -and -not $stillPort) { break }
      Start-Sleep -Milliseconds 100
    }
  }
  return @{ stopped = $stopped; deferredPort = $deferredPort }
}

if (-not $isHeadless) {
  try { Clear-Host } catch { }
  Write-Host ''
  Write-Host '  ==========================================' -ForegroundColor DarkGray
  Write-Host '   agent-collab 工作台' -ForegroundColor Cyan
  Write-Host '  ==========================================' -ForegroundColor DarkGray
  Write-Host ''
}

if (-not (Test-Path -LiteralPath $root)) {
  Write-Log 'project root missing'
  Fail-Exit 1 "[错误] 找不到项目目录：$root"
}

# 并发保护：统一在 try/finally 中释放互斥锁；绝不在 -NoBrowser 中删除共享 workbench-url.txt
$script:IsDuplicateLaunch = $false
$script:LauncherMutex = New-Object System.Threading.Mutex($false, 'AgentCollabWorkbenchLauncher')
$script:GotMutex = $false
try {
  try {
    $script:GotMutex = $script:LauncherMutex.WaitOne(0)
  } catch [System.Threading.AbandonedMutexException] {
    $script:GotMutex = $true
  }
  if (-not $script:GotMutex) {
    Write-Log 'launcher duplicate: waiting for active launcher'
    try {
      $script:GotMutex = $script:LauncherMutex.WaitOne(20000)
    } catch [System.Threading.AbandonedMutexException] {
      $script:GotMutex = $true
    }
    if (-not $script:GotMutex) {
      Write-Log 'launcher duplicate: wait timeout'
      Fail-Exit 1 '[错误] 等待前一次启动超时'
    }
    $script:IsDuplicateLaunch = $true
    Write-Log 'launcher duplicate: acquired, skip restart'
  }

  # 仅清理本次独占的私有 UrlFile（不动全局 workbench-url.txt，根除与看护器/并发双击的删文件竞态）
  if ($UrlFile -and (Test-Path -LiteralPath $UrlFile)) {
    try { Remove-Item -LiteralPath $UrlFile -Force -ErrorAction SilentlyContinue } catch { }
  }

  $port = $null
  if ($Restart -and -not $script:IsDuplicateLaunch) {
    if (-not $isHeadless) { Write-Host '  重启模式：正在切换至最新面板进程…' -ForegroundColor Gray }
    $stopRes = Stop-PanelForRestart
    Write-Log "restart requested stopped=$($stopRes.stopped) deferred=$($stopRes.deferredPort)"
    if ($stopRes.deferredPort -gt 0) {
      $port = $stopRes.deferredPort
    } else {
      $still = Find-PanelPort -Confirm
      if ($still) {
        Write-Log "restart aborted port=$still still alive"
        Fail-Exit 1 "[失败] 端口 $still 仍有面板在跑，重启未完成。"
      }
    }
  } elseif ($Restart -and $script:IsDuplicateLaunch) {
    Write-Log 'restart skipped for duplicate launcher'
  }

  if (-not $port) {
    $port = Find-PanelPort -Confirm
  }

  if ($port) {
    if (-not $isHeadless) { Write-Host "  [就绪] 面板已在运行（端口 $port）。" -ForegroundColor Green }
    Write-Log "already live port=$port"
  } else {
    $node = Resolve-Node
    if (-not $node) {
      Write-Log 'node not found'
      Fail-Exit 1 '[错误] 找不到 node.exe（需要 v22 以上）'
    }
    if (-not $isHeadless) { Write-Host "  正在启动面板（首选端口 $basePort）..." -ForegroundColor Gray }

    $spawner  = Join-Path $root 'sessions\spawn-panel.mjs'
    $panelLog = Join-Path $root 'sessions\panel.log'
    try {
      # 不使用 -Wait 与 -RedirectStandardOutput：默认 ShellExecute 无句柄继承，
      # 彻底避免 detached 后台面板继承调用方管道或文件句柄导致挂起。
      $cliPath = Join-Path $root 'src\cli.mjs'
      $spArgList = @(
        "`"$spawner`"",
        "`"$node`"",
        "`"$cliPath`"",
        "`"$root`"",
        "$basePort",
        "`"$panelLog`""
      )
      $sp = Start-Process -FilePath $node -ArgumentList $spArgList -WindowStyle Hidden -PassThru
      $exited = $sp.WaitForExit(5000)
      $code = if ($exited) { $sp.ExitCode } else { -1 }
      if (-not $exited -or $code -ne 0) {
        Write-Log "spawn failed exited=$exited exit=$code"
        Fail-Exit 1 "[错误] 启动失败（exited=$exited, 退出码=$code）"
      }
      Write-Log "launch (no-window) spawnerPid=$($sp.Id) node=$node"
    } catch {
      Write-Log "spawn threw: $($_.Exception.Message)"
      Fail-Exit 1 "[错误] 无法启动：$($_.Exception.Message)"
    }

    # 150ms 高频轮询就绪（无需预先依赖 spawner stdout PID，直接通过 /api/health 拿真实 PID）
    $swBoot = [System.Diagnostics.Stopwatch]::StartNew()
    $liveHealth = $null
    for ($i = 1; $i -le 120; $i++) {
      Start-Sleep -Milliseconds 150
      $port = Find-PanelPort -Alive
      if ($port) {
        $liveHealth = Get-PanelHealth -Port $port -TimeoutMs 600
        break
      }
    }
    $swBoot.Stop()
    if (-not $port) {
      Write-Log "panel never came up after $($swBoot.ElapsedMilliseconds)ms"
      Fail-Exit 1 "[失败] 面板未能在预期时间内就绪，请检查日志：$panelLog"
    }
    $sec = [math]::Round($swBoot.ElapsedMilliseconds / 1000.0, 2)
    $livePid = if ($liveHealth -and $liveHealth.pid) { $liveHealth.pid } else { 0 }
    Write-Log "panel live port=$port pid=$livePid after ${sec}s"
    if (-not $isHeadless) { Write-Host "  [成功] 面板已就绪（端口 $port，pid $livePid，${sec} 秒）" -ForegroundColor Green }
  }

  $url = "http://127.0.0.1:$port"
  $openUrl = "$url/?boot=$([DateTimeOffset]::Now.ToUnixTimeMilliseconds())"

  if ($WriteUrl) {
    if (-not (Write-TargetUrl $openUrl)) { exit 1 }
    # 隐藏 VBS 模式：写完 URL 立刻退出让 VBS 弹浏览器，不再阻塞做 3s CDP 探活和 1s 休眠
    exit 0
  } elseif ($NoBrowser) {
    Write-Log "browser skipped (-NoBrowser) $url"
    exit 0
  } else {
    Write-Host ''
    Write-Host "  正在打开 $openUrl" -ForegroundColor Cyan
    Start-Process $openUrl
    Write-Log "browser opened $openUrl (direct)"

    # 仅交互式可见控制台打印桌面成员状态（最多等 2 秒，直连无代理）
    Write-Host ''
    Write-Host '  桌面成员状态（只读探活，最多 2 秒）：' -ForegroundColor Gray
    $drivers = Invoke-LocalGetJson -Uri "$url/api/drivers" -TimeoutMs 2000
    if ($drivers -and $drivers.drivers) {
      foreach ($d in $drivers.drivers) {
        if ($d.kind -eq 'mock') { continue }
        if ($d.ok) { Write-Host ("    {0,-14} 可用"   -f $d.id) -ForegroundColor Green }
        else       { Write-Host ("    {0,-14} 不可用" -f $d.id) -ForegroundColor Yellow }
      }
    } else {
      Write-Host '    （探活跳过，面板页里有实时成员状态）' -ForegroundColor DarkGray
    }
    Write-Host ''
    Write-Host '  面板在后台无窗口运行：没有黑窗口可误关，关浏览器不影响它。' -ForegroundColor DarkGray
    Start-Sleep -Milliseconds 600
    exit 0
  }
} catch {
  Write-Log "unhandled error: $($_.Exception.Message)"
  Fail-Exit 1 "[错误] 启动器异常：$($_.Exception.Message)"
} finally {
  if ($script:GotMutex) {
    try { $script:LauncherMutex.ReleaseMutex() } catch { }
  }
  try { $script:LauncherMutex.Dispose() } catch { }
}
