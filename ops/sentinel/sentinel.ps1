<#
账本哨兵的启停脚本。

  .\sentinel.ps1 -Action start     后台常驻（外层带崩溃重启），写 pid
  .\sentinel.ps1 -Action stop      按 pid 停
  .\sentinel.ps1 -Action status    看 pid、游标更新时间、最近发送
  .\sentinel.ps1 -Action flush     补发 pending
  .\sentinel.ps1 -Action init      首次用：把游标推到每个账本末尾，不喊历史

dsl 的路径默认取 agent-collab 的 sessions 目录，可用 -Root 覆盖。
#>
param(
  [ValidateSet('start', 'stop', 'status', 'flush', 'init')]
  [string]$Action = 'status',
  [string]$Root = 'C:\Users\<user>\.dsh\agent-collab\sessions',
  [string]$Channel = ''
)

$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Script = Join-Path $Here 'watch-ledger.mjs'
$StateDir = Join-Path $Here 'state'
$PidFile = Join-Path $StateDir 'sentinel.pid'
$CursorFile = Join-Path $StateDir 'cursor.json'
$SentFile = Join-Path $StateDir 'sent.jsonl'
$OutboxDir = Join-Path $Here 'outbox'

$node = (Get-Command node -ErrorAction SilentlyContinue)?.Source
if (-not $node) {
  $cand = 'C:\Users\<user>\AppData\Local\Doubao\User Data\sandbox_runtime\bases\ca52cca8393ceb2a8741a52854fa7fa0\node\node.exe'
  if (Test-Path $cand) { $node = $cand } else { Write-Host '找不到 node（PATH 里没有）'; exit 2 }
}

New-Item -ItemType Directory -Force -Path $StateDir, $OutboxDir | Out-Null

function Get-RunningPid {
  if (-not (Test-Path $PidFile)) { return 0 }
  $raw = Get-Content $PidFile -Raw -ErrorAction SilentlyContinue
  $n = 0
  if ([int]::TryParse(($raw -replace '\s', ''), [ref]$n)) {
    try { Get-Process -Id $n -ErrorAction Stop | Out-Null; return $n } catch { return 0 }
  }
  return 0
}

switch ($Action) {
  'init' {
    $args = @($Script, '--root', $Root, '--init')
    if ($Channel) { $args += @('--channel', $Channel) }
    & $node @args
    exit $LASTEXITCODE
  }
  'flush' {
    $args = @($Script, '--root', $Root, '--flush', '--once')
    if ($Channel) { $args += @('--channel', $Channel) }
    & $node @args
    exit $LASTEXITCODE
  }
  'status' {
    $pidValue = Get-RunningPid
    if ($pidValue) { Write-Host "哨兵：running（pid $pidValue）" } else { Write-Host '哨兵：没在跑' }
    if (Test-Path $CursorFile) {
      Write-Host ("游标更新：{0}" -f (Get-Item $CursorFile).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))
    }
    if (Test-Path $SentFile) {
      $last = Get-Content $SentFile -Tail 1 -ErrorAction SilentlyContinue
      Write-Host ("已喊事件数：{0}；最近一条：{1}" -f (Get-Content $SentFile | Measure-Object -Line).Lines, $last)
    } else {
      Write-Host '还没喊过任何事件（没有 sent.jsonl）'
    }
    if (Test-Path (Join-Path $OutboxDir 'pending.jsonl')) {
      Write-Host ("待补发：{0} 条" -f (Get-Content (Join-Path $OutboxDir 'pending.jsonl') | Measure-Object -Line).Lines)
    }
    exit 0
  }
  'stop' {
    $pidValue = Get-RunningPid
    if (-not $pidValue) { Write-Host '没在跑，不用停'; Remove-Item $PidFile -ErrorAction SilentlyContinue; exit 0 }
    Stop-Process -Id $pidValue -Force
    Remove-Item $PidFile -ErrorAction SilentlyContinue
    Write-Host "已停（pid $pidValue）"
    exit 0
  }
  'start' {
    $pidValue = Get-RunningPid
    if ($pidValue) { Write-Host "已经在跑（pid $pidValue）"; exit 0 }
    # 外层包一层 while：node 崩了 2 秒后自己起来，直到有人 stop
    $chanArg = if ($Channel) { " --channel '$Channel'" } else { '' }
    $inner = @"
`$ErrorActionPreference='Continue'
while (`$true) {
  & '$node' '$Script' --root '$Root'$chanArg
  Start-Sleep -Seconds 2
}
"@
    $tmp = Join-Path $StateDir 'run-loop.ps1'
    Set-Content -Path $tmp -Value $inner -Encoding UTF8
    $p = Start-Process -FilePath 'pwsh' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-File', $tmp) -WindowStyle Hidden -PassThru
    Set-Content -Path $PidFile -Value $p.Id -Encoding UTF8
    Start-Sleep -Seconds 2
    if (Get-RunningPid) { Write-Host "已启动（pid $($p.Id)），root=$Root" } else { Write-Host '启动后没探到进程，看 state\run-loop.ps1 手动跑一次'; exit 1 }
    exit 0
  }
}
