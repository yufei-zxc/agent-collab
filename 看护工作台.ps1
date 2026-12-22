# agent-collab 工作台看护器
# 目的：面板进程自己消失时（今天已经发生两次），30 秒内自动把它拉回来，并留下死亡时间点。
#
# 为什么需要它：
#   14:48 起来的面板（pid 17980）在 15:08 前无声消失，应用日志里没有崩溃记录，
#   启动器也没把面板的 stdout/stderr 落地，所以「为什么死」现在查不到。
#   与其等下次再猜，不如先让「打不开」变成「最多 30 秒后自己回来」，
#   并在 watchdog 日志里记下每次消失的准确时刻，供事后比对系统事件。
#
# 约束：
#   · 只读探测 + 调官方 启动工作台.ps1（它自己会扫 7788..7797、绝不杀在跑的面板），
#     本脚本不直接起 node、不改任何配置。
#   · 同一时刻只允许一个看护器（命名互斥体），重复登录不会叠出多份。
#   · 用 WMI 把看护器挂到 WmiPrvSE 下，退出豆包不会把它带走。

param([int]$IntervalSec = 30)

$root = 'C:\Users\<user>\.dsh\agent-collab'
$log  = Join-Path $root 'workbench-watchdog.log'
$basePort = 7788

function Write-Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'MM-dd HH:mm:ss'), $msg
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

# 单实例：拿不到互斥体说明已有一份在跑，直接退出
$mutex = New-Object System.Threading.Mutex($false, 'Local\agent-collab-watchdog')
if (-not $mutex.WaitOne(0)) { exit 0 }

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

function Test-PanelAlive($Health) {
  if (-not $Health) { return $false }
  $pidProp = $Health.PSObject.Properties['pid']
  if ($null -eq $pidProp -or -not $pidProp.Value) { return $true }
  return [bool](Get-Process -Id ([int]$pidProp.Value) -ErrorAction SilentlyContinue)
}

function Find-PanelPort {
  for ($p = $basePort; $p -lt ($basePort + 10); $p++) {
    if (-not (Test-PortOpen $p)) { continue }
    $h = Get-PanelHealth $p
    if ($h -and (Test-PanelAlive $h)) { return $p }
  }
  return 0
}

Write-Log "watchdog start pid=$PID interval=${IntervalSec}s"
$downSince = $null

# 用哪个宿主跑官方启动器。
# ⚠️ 原来写死 powershell.exe（5.1），且把输出 `*> $null` 全吞掉：
#    启动器在无控制台环境崩掉时（Clear-Host 句柄无效），看护器只看到「命令跑完了」，
#    于是日志里永远只有 'relaunch failed'，没有任何原因。现在把输出抓下来写日志。
# 为什么仍优先 5.1 而不是 pwsh 7：这台机器只有 WindowsApps 商店版 pwsh（App Execution Alias），
# 在无窗口/WMI 环境里按路径直接执行并不可靠；系统自带 5.1 实测能跑（已修 Clear-Host，中文输出正常）。
function Resolve-Shell {
  $sys = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (Test-Path -LiteralPath $sys) { return $sys }
  $cmd = Get-Command pwsh.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return 'powershell.exe'
}

$shell = Resolve-Shell
$launcher = Join-Path $root '启动工作台.ps1'
# 心跳：每 1 小时写一行。
# 为什么要：上一份看护器（pid 31160，15:30:47 起）之后日志里再没有一条记录，
# 而面板在 16:15 前就已经没人管了 —— 看护器是什么时候、怎么死的，完全查不到。
# 有心跳就能把死亡时间夹到 1 小时内，再拿去和系统事件/睡眠记录比对。
$heartbeatEvery = [Math]::Max(1, [int](3600 / [Math]::Max(1, $IntervalSec)))
$tick = 0

try {
  while ($true) {
    $tick++
    $port = Find-PanelPort
    if ($port) {
      if ($downSince) { Write-Log "panel back port=$port (down since $downSince)"; $downSince = $null }
    } else {
      if (-not $downSince) { $downSince = (Get-Date -Format 'MM-dd HH:mm:ss'); Write-Log 'panel down detected' }
      try {
        # 不用管道收集输出：面板进程会继承管道写端，导致看护器一直卡在 Out-String 里，
        # 面板存活期间无法继续巡检/写 relaunch ok 日志。改为重定向到文件并只等待启动器进程退出。
        $launchOut = Join-Path $root 'workbench-watchdog-launch.log'
        $launchErr = Join-Path $root 'workbench-watchdog-launch.err.log'
        $p = Start-Process -FilePath $shell -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-NoBrowser') -WindowStyle Hidden -PassThru -RedirectStandardOutput $launchOut -RedirectStandardError $launchErr
        $p.WaitForExit()
        $code = $p.ExitCode
        if ($code -ne 0) {
          $out = if (Test-Path -LiteralPath $launchOut) { Get-Content -LiteralPath $launchOut -Raw -ErrorAction SilentlyContinue } else { '' }
          $tail = (@([string]$out -split "\r?\n") | Where-Object { $_.Trim() } | Select-Object -Last 8) -join ' | '
          Write-Log "launcher exit=$code shell=$shell out=$tail"
        }
        $port = Find-PanelPort
        if ($port) { Write-Log "relaunch ok port=$port"; $downSince = $null }
        else { Write-Log "relaunch failed (will retry next tick) exit=$code" }
      } catch {
        Write-Log ("launch threw: " + $_.Exception.Message)
      }
    }
    if ($tick % $heartbeatEvery -eq 0) { Write-Log "watchdog alive tick=$tick port=$port" }
    Start-Sleep -Seconds $IntervalSec
  }
} finally {
  # 脚本异常 / Ctrl+C 会走到这里；被 Stop-Process 强杀不会（那种情况靠上面的心跳夹时间）
  Write-Log "watchdog exit pid=$PID tick=$tick"
}
