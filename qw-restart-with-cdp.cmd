@echo off
setlocal EnableDelayedExpansion
rem 重启千问办公并带远程调试端口，随后自检端口。
rem 为什么必须杀进程：--remote-debugging-port 只在进程启动时读取；
rem 已经有一个实例在跑时，单实例锁会静默丢掉这个参数。
rem 日志写到 qw-restart.log，方便事后核对结果。
rem
rem 2026-12-10 改动：
rem   [1] 不再硬编码版本目录，自动挑版本号最大的那个（按 [version] 比较，
rem       否则 2.10 会排在 2.9 后面）。旧版写死 2.4.4，千问升到 2.5.0 后
rem       双击这里会把旧版本重新拉起来，工作台就一直在跟老版本对话。
rem   [2] 目标版本已经在跑且端口通，直接退出成功、不杀进程。
rem       双击不该以丢掉一个开着的对话为代价。
rem
rem 编码约束：本文件必须 UTF-8 with BOM + CRLF。实测 UTF-8 无 BOM 或纯 LF
rem 都会让 rem 行被截断、后续中文串被当成命令执行（code page 65001）。

if not defined QWENWORK_DIR set "QWENWORK_DIR=<PATH_TO_QWENWORK_DIR>"
set "BASE=%QWENWORK_DIR%"
set "PORT=9225"
set "LOG=%~dp0qw-restart.log"

call :log "=== restart requested ==="

if not exist "%BASE%" (
  call :log "[X] base dir not found: %BASE%"
  exit /b 1
)

rem --- [1] 挑最新版本目录（必须有 QwenWorkCN.exe）---
set "EXE="
for /f "usebackq delims=" %%d in (`powershell -NoProfile -Command "Get-ChildItem -LiteralPath '' -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'QwenWorkCN.exe') } | Sort-Object { try { [version](($_.Name -split '-')[0]) } catch { [version]'0.0.0' } } -Descending | Select-Object -First 1 -ExpandProperty FullName"`) do set "EXE=%%d\QwenWorkCN.exe"

if not defined EXE (
  call :log "[X] no version dir with QwenWorkCN.exe under %BASE%"
  exit /b 1
)
call :log "target exe: %EXE%"

rem --- [2] 同版本已在跑 + 端口通 -> 什么都不做 ---
set "RUNPATH="
for /f "usebackq delims=" %%p in (`powershell -NoProfile -Command "(Get-Process QwenWorkCN -ErrorAction SilentlyContinue | Select-Object -First 1).Path"`) do set "RUNPATH=%%p"

rem 不用嵌套 if(...) 块：块内 %EXE% / %RUNPATH% 在解析阶段就地展开，
rem 实测会判成不等，SKIP 分支永远走不到（19:27 那次白白杀了一次进程）。
set "SAMEBUILD=0"
if defined RUNPATH if /I "%RUNPATH%"=="%EXE%" set "SAMEBUILD=1"
if "%SAMEBUILD%"=="1" (
  call :checkport
  if "!PORTOK!"=="1" (
    call :log "[SKIP] already running %EXE% with port %PORT% live; nothing to do"
    goto done
  )
)
if defined RUNPATH if not defined SAMEBUILD call :log "checking running build"
if defined RUNPATH if /I not "%RUNPATH%"=="%EXE%" call :log "running build differs from target: %RUNPATH%"

call :log "killing QwenWorkCN.exe in 3s"
ping -n 4 127.0.0.1 >nul

for /f "tokens=2 delims=," %%p in ('tasklist /FI "IMAGENAME eq QwenWorkCN.exe" /FO CSV /NH 2^>nul') do (
  taskkill /PID %%~p /T /F >nul 2>&1
)

set /a n=0
:waitgone
ping -n 2 127.0.0.1 >nul
tasklist /FI "IMAGENAME eq QwenWorkCN.exe" 2>nul | find /I "QwenWorkCN.exe" >nul
if not errorlevel 1 (
  set /a n+=1
  if !n! lss 20 goto waitgone
)
call :log "processes cleared after ~!n!s"

start "" "%EXE%" --remote-debugging-port=%PORT%
call :log "launched with --remote-debugging-port=%PORT%"

set /a k=0
:poll
ping -n 3 127.0.0.1 >nul
set /a k+=1
call :checkport
if "!PORTOK!"=="1" (
  call :log "[OK] port %PORT% live after ~!k! polls"
  goto done
)
if !k! lss 15 goto poll

call :log "[X] port %PORT% never came up; relaunching without the flag so the app still works"
start "" "%EXE%"

:done
call :log "=== done ==="
exit /b 0

:checkport
set "PORTOK=0"
powershell -NoProfile -Command "try{$r=Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:%PORT%/json/version' -TimeoutSec 3; exit 0}catch{exit 1}" >nul 2>&1
if not errorlevel 1 set "PORTOK=1"
exit /b 0

:log
>>"%LOG%" echo [%date% %time%] %~1
exit /b 0
